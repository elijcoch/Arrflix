import {
  hasUnsafeOrNonFeatureTags,
  type MediaType,
  type PlaybackPreferences,
  type StreamSource,
} from '@arrflix/shared';
import type { AppBindings } from '../types';
import { tryGetDebridProvider } from './debrid';
import {
  matchesRequestedEpisode,
  pickKitsuTargetsForEpisode,
  queryKnabenApi,
  queryNyaaAnime,
  querySubsPleaseAnime,
  queryTokyoToshoRss,
  queryTorrentsCsvApi,
  resolveAnimeMetadata,
} from './anime';
import { getEdgeCache, setEdgeCache } from './edgeCache';
import {
  extractHashFromMagnet,
  normalizeHash,
  parseSizeToBytes,
} from './hashUtils';
import {
  buildSpecialTitlePhrases,
  extractSpecialSearchQueries,
  MIN_FEATURE_MOVIE_BYTES,
  rankStreamSources,
  type RawCandidateSource,
} from './ranker';

const SCRAPER_CACHE_TTL_SECONDS = 1200; // 20 minutes
const SCRAPER_TIMEOUT_MS = 4500;
const MAX_CHECKCACHED_HASHES = 100;
/** Stremio addons list best quality first; keep enough rows that 1080p/720p options survive a long 4K list. */
const MAX_ADDON_STREAMS = 150;
const STREMTHRU_P2P_CONFIG = 'eyJzdG9yZXMiOlt7ImMiOiJwMnAifV19'; // {"stores":[{"c":"p2p"}]}
const RELEASE_YEAR_PATTERN = /^((?:18|19|20|21)\d{2})(?: |$)/;
const RELEASE_DETAILS = [
  String.raw`s\d{1,3}(?: ?e\d{1,4})*|\d{1,3}x\d{1,4}|(?:season|series|episode|ep?|specials?|sp|ova|oad) ?\d{1,4}|complete|batch`,
  String.raw`\d{3,4}[pi]|[48]k|[uf]?hd|sd|[hx] ?26[45]|hevc|av1|xvid|divx|aac|dual audio|multi`,
  'web(?: ?(?:dl|rip))?|blu ?ray|bd(?:rip|remux)?|dvd(?: ?rip)?|hdtv|hdrip|remux|vhsrip|pal|ntsc',
  'proper|repack|remastered|extended|unrated|criterion|imax|directors cut|theatrical cut',
];
const RELEASE_DETAIL_PATTERN = new RegExp(`(?:^| )(?:${RELEASE_DETAILS.join('|')})(?: |$)`);
const RELEASE_EXTENSION_PATTERN = /\.(?:mkv|mp4|avi|m4v|webm|mov|wmv|mpg|ts|m2ts|nzb|torrent)$/i;

export interface ScrapeQuery {
  tmdbId: number;
  imdbId?: string | null;
  mediaType: MediaType;
  season?: number;
  episode?: number;
  relativeEpisode?: number;
  absoluteEpisode?: number;
  episodeName?: string;
  episodeYear?: number | null;
  isRolling?: boolean;
  title?: string;
  originalTitle?: string | null;
  alternativeTitles?: string[];
  year?: number | null;
  seasonYear?: number | null;
  isAnime?: boolean;
  runtimeMinutes?: number | null;
  isUnreleased?: boolean;
  /** TMDB original language (ISO 639-1); untagged releases usually carry this audio track. */
  originalLanguage?: string | null;
}

function normalizeReleaseTitle(title: string): string {
  return title.normalize('NFKD')
    .toLowerCase()
    .replace(/[\p{M}'\u2019]/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function createReleaseMatcher(query: ScrapeQuery, searchTitles: string[]) {
  const isSpecial = query.mediaType === 'tv' && query.season === 0;
  const years = [query.year, query.seasonYear, query.episodeYear].filter(
    (year): year is number => typeof year === 'number' && Number.isInteger(year),
  );
  const minSpecialYear =
    isSpecial && query.episodeYear == null && years.length > 0 ? Math.min(...years) : null;
  const yearSuffix = ` ${query.year}`;
  const aliases = new Set<string>();
  const rawAliases = [
    query.title,
    query.originalTitle,
    ...(query.alternativeTitles ?? []),
    ...searchTitles,
    ...(isSpecial && query.episodeName
      ? [query.episodeName, ...buildSpecialTitlePhrases(query.episodeName, query.title)]
      : []),
  ];
  for (const title of rawAliases) {
    if (!title) continue;
    const normalized = normalizeReleaseTitle(title);
    if (!normalized) continue;
    aliases.add(normalized);
    if (query.year && normalized.endsWith(yearSuffix)) aliases.add(normalized.slice(0, -yearSuffix.length));
  }
  if (aliases.size === 0) return () => true;

  const titlePatterns = [...aliases]
    .sort((a, b) => b.length - a.length)
    .map((alias) => new RegExp(`^${alias.replaceAll(' ', ' *')}(?: |$)`, 'u'));

  function matchLabel(label: string): boolean | undefined {
    const stem = label.trim().replace(RELEASE_EXTENSION_PATTERN, '');
    const withoutGroup = stem.replace(/^(?:\[[^\]]+\]\s*)+/, '');
    let hasDifferentTitle = false;
    for (const variant of new Set([stem, withoutGroup])) {
      const normalized = normalizeReleaseTitle(variant);
      for (const titlePattern of titlePatterns) {
        const prefix = titlePattern.exec(normalized)?.[0];
        if (!prefix) continue;
        const suffix = normalized.slice(prefix.length);
        const year = RELEASE_YEAR_PATTERN.exec(suffix);
        if (year && years.length > 0) {
          const matchedYear = Number(year[1]);
          const validYear =
            years.includes(matchedYear) || (minSpecialYear !== null && matchedYear >= minSpecialYear);
          if (!validYear) {
            hasDifferentTitle = true;
            continue;
          }
        }
        const details = year ? suffix.slice(year[0].length) : suffix;
        if (!details || RELEASE_DETAIL_PATTERN.exec(details)?.index === 0) return true;
        if (isSpecial && /^(?:specials?|ovas?|oads?)(?: |$)/.test(details)) return true;
        if (
          query.isAnime && query.mediaType === 'tv' && !isSpecial && !year &&
          /^\d{1,4}(?:v\d+)?(?: |$)/.test(details) && matchesRequestedEpisode(variant, query)
        ) return true;
        hasDifferentTitle = true;
      }
    }

    // A filename such as S01E01.mkv can be paired with a named pack, even without its own title.
    const detailIndex = RELEASE_DETAIL_PATTERN.exec(normalizeReleaseTitle(withoutGroup))?.index ?? 0;
    return hasDifferentTitle || detailIndex > 0 ? false : undefined;
  }

  return (candidate: RawCandidateSource): boolean => {
    const releaseTitle = candidate.releaseTitle ?? (candidate.title === candidate.fileName ? undefined : candidate.title);
    const release = releaseTitle ? matchLabel(releaseTitle) : undefined;
    const filename = candidate.fileName?.split(/[\\/]/).pop();
    const file = filename ? matchLabel(filename) : undefined;
    return release !== false && file !== false && (release === true || file === true);
  };
}

interface TorBoxSearchRawItem {
  title?: string;
  raw_title?: string;
  name?: string;
  hash?: string;
  infoHash?: string;
  size?: number;
  seeders?: number;
  last_known_seeders?: number;
  cached?: boolean;
  magnet?: string;
  nzb?: string;
  link?: string;
  url?: string;
  type?: string;
  file_id?: number;
  file_name?: string;
}

interface StremioRawStream {
  name?: string;
  title?: string;
  description?: string;
  infoHash?: string;
  fileIdx?: number;
  url?: string;
  sources?: string[];
  behaviorHints?: {
    filename?: string;
    videoSize?: number;
  };
}

const PROVIDER_PRECEDENCE: Record<StreamSource['provider'], number> = {
  jellyfin: 20,
  torbox_usenet: 9,
  torbox_search: 8,
  torrentio: 7,
  stremthru: 6,
  comet: 5,
  mediafusion: 4,
  subsplease: 4,
  nyaa: 3,
  tokyotosho: 2,
  knaben: 2,
  torrentscsv: 1,
};

function parseStremioSeeders(labelText: string): number {
  const match = labelText.match(/(?:👤|🧑|seeds?:?)\s*(\d+)/i);
  return match ? Number.parseInt(match[1]!, 10) : 0;
}

function parseStremioSize(labelText: string): number {
  const match = labelText.match(/(?:💾|📦|size:?)\s*([\d.]+)\s*(TiB|GiB|MiB|KiB|TB|GB|MB|KB)/i);
  return match ? parseSizeToBytes(`${match[1]} ${match[2]}`) : 0;
}

function parseTorBoxRows(
  rows: TorBoxSearchRawItem[],
  kind: 'torrent' | 'usenet',
): RawCandidateSource[] {
  return rows
    .map((item, idx): RawCandidateSource | null => {
      const title = (item.raw_title || item.title || item.name || '').split('\n')[0]?.trim() || '';
      if (!title) return null;
      const magnetOrLink = item.magnet || item.nzb || item.link || item.url || null;
      const infoHash =
        normalizeHash(item.hash || item.infoHash) || extractHashFromMagnet(magnetOrLink);
      if (kind === 'torrent' && !infoHash && !magnetOrLink) return null;
      if (kind === 'usenet' && !magnetOrLink && !infoHash) return null;

      const labelBlob = `${item.name || ''} ${item.title || ''} ${item.raw_title || ''}`;
      const sizeBytes = Number(item.size || 0) || parseStremioSize(labelBlob);
      const seeders = Number(item.seeders ?? item.last_known_seeders ?? 0) || parseStremioSeeders(labelBlob);

      return {
        id: `tb_${kind}_${infoHash || `${idx}_${title.slice(0, 16)}`}`,
        provider: kind === 'torrent' ? 'torbox_search' : 'torbox_usenet',
        sourceType: kind,
        title,
        infoHash,
        magnetOrLink,
        fileId: item.file_id ?? null,
        fileName: item.file_name ?? null,
        sizeBytes,
        cached: Boolean(item.cached),
        seeders,
      };
    })
    .filter((x): x is RawCandidateSource => x !== null);
}

async function fetchTorBoxSearchEndpoint(
  apiKey: string,
  kind: 'torrent' | 'usenet',
  url: string,
): Promise<RawCandidateSource[]> {
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(SCRAPER_TIMEOUT_MS),
    });
    if (!res.ok) return [];

    const json = (await res.json()) as {
      success?: boolean;
      data?:
        | TorBoxSearchRawItem[]
        | {
            torrents?: TorBoxSearchRawItem[];
            nzbs?: TorBoxSearchRawItem[];
            streams?: TorBoxSearchRawItem[];
          };
    };

    const rows = Array.isArray(json.data)
      ? json.data
      : json.data?.torrents ?? json.data?.nzbs ?? json.data?.streams ?? [];

    return parseTorBoxRows(rows, kind);
  } catch {
    return [];
  }
}

async function queryTorBoxSearch(
  env: AppBindings,
  query: ScrapeQuery,
  searchTitles: string[],
): Promise<RawCandidateSource[]> {
  const apiKey = env.TORBOX_API_KEY?.trim();
  if (!apiKey || apiKey.startsWith('your_')) {
    return [];
  }

  const idSegment = query.imdbId ? `imdb:${query.imdbId}` : `tmdb:${query.tmdbId}`;
  const idParams = new URLSearchParams({
    check_cache: 'true',
    metadata: 'false',
  });
  if (query.mediaType === 'tv' && query.season !== undefined && query.episode !== undefined) {
    idParams.set('season', String(query.season));
    idParams.set('episode', String(query.relativeEpisode ?? query.episode));
  }

  const filterIdSpecials = query.mediaType === 'tv' && query.season === 0;
  const requests: Array<{ kind: 'torrent' | 'usenet'; url: string; filterEpisode: boolean }> = [
    {
      kind: 'torrent',
      url: `https://search-api.torbox.app/torrents/${idSegment}?${idParams.toString()}`,
      filterEpisode: filterIdSpecials,
    },
    {
      kind: 'usenet',
      url: `https://search-api.torbox.app/usenet/${idSegment}?${idParams.toString()}`,
      filterEpisode: filterIdSpecials,
    },
  ];

  const primarySearchTitle = searchTitles[0] || query.title;
  if (primarySearchTitle && (!query.imdbId || query.isAnime || query.season === 0)) {
    const epNumber = query.absoluteEpisode ?? query.episode;
    const textTokens: string[] = [];
    if (query.mediaType === 'tv' && query.season === 0 && query.episode !== undefined) {
      if (query.episodeName) {
        textTokens.push(...extractSpecialSearchQueries(primarySearchTitle, query.episodeName).slice(0, 1));
      }
      textTokens.push(`${primarySearchTitle} S00E${String(query.episode).padStart(2, '0')}`);
    } else if (query.mediaType === 'tv' && query.season !== undefined && epNumber !== undefined) {
      textTokens.push(
        query.isAnime && (query.isRolling || query.season > 1)
          ? `${primarySearchTitle} ${epNumber >= 100 ? epNumber : String(epNumber).padStart(2, '0')}`
          : `${primarySearchTitle} S${String(query.season).padStart(2, '0')}E${String(query.episode ?? epNumber).padStart(2, '0')}`,
      );
    } else {
      textTokens.push(primarySearchTitle);
    }
    const textParams = new URLSearchParams({ check_cache: 'true', metadata: 'false' });
    for (const token of textTokens) {
      requests.push({
        kind: 'torrent',
        url: `https://search-api.torbox.app/torrents/${encodeURIComponent(token)}?${textParams.toString()}`,
        filterEpisode: query.mediaType === 'tv',
      });
      requests.push({
        kind: 'usenet',
        url: `https://search-api.torbox.app/usenet/${encodeURIComponent(token)}?${textParams.toString()}`,
        filterEpisode: query.mediaType === 'tv',
      });
    }
  }

  const results = await Promise.allSettled(
    requests.map(async ({ kind, url, filterEpisode }) => {
      const rows = await fetchTorBoxSearchEndpoint(apiKey, kind, url);
      return filterEpisode ? rows.filter((item) => matchesRequestedEpisode(item.title, query)) : rows;
    }),
  );

  const combined: RawCandidateSource[] = [];
  for (const r of results) {
    if (r.status === 'fulfilled') {
      combined.push(...r.value);
    }
  }
  return combined;
}

async function queryPublicStremioAddon(
  provider: 'torrentio' | 'comet' | 'mediafusion' | 'stremthru',
  baseUrl: string,
  streamId: string,
  mediaType: MediaType,
  season?: number,
  episode?: number,
): Promise<RawCandidateSource[]> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const isAlreadyEpisodeId = streamId.startsWith('kitsu:') || streamId.includes(':');
  const streamTarget = isAlreadyEpisodeId
    ? `series/${streamId}.json`
    : mediaType === 'tv' && season !== undefined && episode !== undefined
      ? `series/${streamId}:${season}:${episode}.json`
      : `movie/${streamId}.json`;

  try {
    const res = await fetch(`${cleanBase}/stream/${streamTarget}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'Arrflix/1.0' },
      signal: AbortSignal.timeout(SCRAPER_TIMEOUT_MS),
    });
    if (!res.ok) return [];

    const payload = (await res.json()) as { streams?: StremioRawStream[] };
    const rawStreams = (payload.streams ?? []).slice(0, MAX_ADDON_STREAMS);

    return rawStreams
      .map((s, idx): RawCandidateSource | null => {
        const hash = normalizeHash(s.infoHash) || extractHashFromMagnet(s.url);
        if (!hash) return null;
        const bodyText = s.title || s.description || '';
        const fullTitle = `${s.name || ''} ${bodyText}`.replace(/\s+/g, ' ').trim();
        const releaseTitle = bodyText.split('\n')[0]?.trim();
        const firstLine =
          s.behaviorHints?.filename?.trim() ||
          releaseTitle ||
          s.name?.split('\n')[0]?.trim() ||
          fullTitle;

        const trackers = (s.sources ?? [])
          .filter((entry) => typeof entry === 'string' && entry.startsWith('tracker:'))
          .map((entry) => entry.slice('tracker:'.length))
          .slice(0, 8);

        return {
          id: `${provider}_${hash}_${s.fileIdx ?? idx}`,
          provider,
          sourceType: 'torrent',
          title: firstLine,
          releaseTitle,
          infoHash: hash,
          magnetOrLink: null,
          fileId: s.fileIdx ?? null,
          fileName: s.behaviorHints?.filename ?? null,
          sizeBytes: s.behaviorHints?.videoSize ?? parseStremioSize(fullTitle),
          cached: false,
          seeders: parseStremioSeeders(fullTitle),
          trackers: trackers.length > 0 ? trackers : undefined,
        };
      })
      .filter((x): x is RawCandidateSource => x !== null);
  } catch {
    return [];
  }
}

/**
 * Deduplicate raw candidates across all scrapers by lowercase `infoHash`
 * (or NZB link/title fallback), merging seeders, cache flags, and richest metadata.
 */
export function deduplicateCandidates(candidates: RawCandidateSource[]): RawCandidateSource[] {
  const byKey = new Map<string, RawCandidateSource>();

  for (const item of candidates) {
    const normHash = normalizeHash(item.infoHash) ?? item.infoHash?.toLowerCase() ?? null;
    const key = normHash
      ? `${item.sourceType}:${normHash}`
      : item.sourceType === 'usenet' && item.magnetOrLink
        ? `usenet:link:${item.magnetOrLink}`
        : `id:${item.id}`;

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        ...item,
        infoHash: normHash,
      });
      continue;
    }

    const preferIncoming =
      PROVIDER_PRECEDENCE[item.provider] > PROVIDER_PRECEDENCE[existing.provider] ||
      (item.provider === existing.provider && item.seeders > existing.seeders);

    const primary = preferIncoming ? item : existing;
    const secondary = preferIncoming ? existing : item;

    byKey.set(key, {
      ...primary,
      infoHash: normHash,
      cached: primary.cached || secondary.cached,
      seeders: Math.max(primary.seeders, secondary.seeders),
      sizeBytes: primary.sizeBytes || secondary.sizeBytes,
      magnetOrLink: primary.magnetOrLink || secondary.magnetOrLink || null,
      fileId: primary.fileId ?? secondary.fileId ?? null,
      fileName: primary.fileName || secondary.fileName || null,
    });
  }

  return Array.from(byKey.values());
}

/**
 * Discover and rank playable sources using parallel multi-scraper fan-out
 * (Torrentio, StremThru Torz, MediaFusion, Comet, TorBox Search, plus Nyaa/SubsPlease/TokyoTosho/Knaben/Torrents-CSV for Anime),
 * Kitsu + IMDb metadata resolution, infoHash deduplication, batch TorBox cache verification, and Edge Cache storage.
 */
/**
 * Rank cached/discovered candidates for one viewer. Discovery results are shared across profiles;
 * ranking applies each profile's quality, language, and bitrate preferences.
 */
export async function discoverRankedSources(
  env: AppBindings,
  query: ScrapeQuery,
  ctx?: ExecutionContext,
  preferences?: PlaybackPreferences,
): Promise<StreamSource[]> {
  const candidates = await discoverSourceCandidates(env, query, ctx);
  return rankStreamSources(candidates, {
    isAnime: query.isAnime,
    limit: 20,
    preferences,
    runtimeMinutes: query.runtimeMinutes,
    originalLanguage: query.originalLanguage,
    mediaType: query.mediaType,
  });
}

/** Query every scraper, filter to matching playable releases, and mark which ones the debrid service has cached. */
export async function discoverSourceCandidates(
  env: AppBindings,
  query: ScrapeQuery,
  ctx?: ExecutionContext,
): Promise<RawCandidateSource[]> {
  const provider = tryGetDebridProvider(env);
  const cacheKey = [
    'scrape:v9',
    provider?.id ?? 'none',
    query.mediaType,
    query.tmdbId,
    query.season ?? '-',
    query.episode ?? '-',
    query.isAnime ? 'anime' : 'std',
    query.imdbId ?? '-',
    query.title ? normalizeReleaseTitle(query.title) : '-',
    query.year ?? '-',
    query.seasonYear ?? '-',
  ].join(':');

  const cached = await getEdgeCache<RawCandidateSource[]>(cacheKey);
  if (cached && cached.length > 0) {
    return cached;
  }

  let searchTitles: string[] = [];
  let kitsuTargets: Array<{ kitsuId: number; episode: number }> = [];

  if (query.isAnime && query.title) {
    const animeMeta = await resolveAnimeMetadata(
      {
        tmdbId: query.tmdbId,
        mediaType: query.mediaType,
        title: query.title,
        originalTitle: query.originalTitle,
        alternativeTitles: query.alternativeTitles,
      },
      ctx,
    );
    searchTitles = animeMeta.searchTitles;
    kitsuTargets = pickKitsuTargetsForEpisode(animeMeta, {
      mediaType: query.mediaType,
      season: query.season,
      episode: query.episode,
      relativeEpisode: query.relativeEpisode,
      absoluteEpisode: query.absoluteEpisode,
    });
  } else if (query.title) {
    searchTitles = [query.title, ...(query.alternativeTitles ?? [])];
  }

  const publicStremioScrapers: Array<{
    provider: 'torrentio' | 'comet' | 'mediafusion' | 'stremthru';
    baseUrl: string;
  }> = [
    { provider: 'torrentio', baseUrl: env.TORRENTIO_BASE_URL || 'https://torrentio.strem.fun' },
    { provider: 'comet', baseUrl: 'https://comet.elfhosted.com' },
    { provider: 'mediafusion', baseUrl: 'https://mediafusion.elfhosted.com' },
    {
      provider: 'stremthru',
      baseUrl: `https://stremthru.elfhosted.com/stremio/torz/${STREMTHRU_P2P_CONFIG}`,
    },
  ];

  const scraperTasks: Array<Promise<RawCandidateSource[]>> = [
    queryTorBoxSearch(env, query, searchTitles),
  ];

  if (query.imdbId) {
    for (const scraper of publicStremioScrapers) {
      scraperTasks.push(
        queryPublicStremioAddon(
          scraper.provider,
          scraper.baseUrl,
          query.imdbId,
          query.mediaType,
          query.season,
          query.episode,
        ),
      );
    }
  }

  // For anime, query Torrentio & StremThru with exact Kitsu IDs (bypasses TMDB-vs-TVDB season drift, e.g. One Piece kitsu:12:1180)
  for (const target of kitsuTargets) {
    const kitsuStreamId = `kitsu:${target.kitsuId}:${target.episode}`;
    scraperTasks.push(
      queryPublicStremioAddon(
        'torrentio',
        env.TORRENTIO_BASE_URL || 'https://torrentio.strem.fun',
        kitsuStreamId,
        query.mediaType,
      ),
      queryPublicStremioAddon(
        'stremthru',
        `https://stremthru.elfhosted.com/stremio/torz/${STREMTHRU_P2P_CONFIG}`,
        kitsuStreamId,
        query.mediaType,
      ),
    );
  }

  if (query.isAnime && searchTitles.length > 0) {
    scraperTasks.push(
      queryNyaaAnime({
        mediaType: query.mediaType,
        searchTitles,
        season: query.season,
        episode: query.episode,
        relativeEpisode: query.relativeEpisode,
        absoluteEpisode: query.absoluteEpisode,
        episodeName: query.episodeName,
        title: query.title,
        isRolling: query.isRolling,
      }),
      querySubsPleaseAnime({
        mediaType: query.mediaType,
        searchTitles,
        season: query.season,
        episode: query.episode,
        relativeEpisode: query.relativeEpisode,
        absoluteEpisode: query.absoluteEpisode,
        episodeName: query.episodeName,
        title: query.title,
      }),
      queryTokyoToshoRss({
        mediaType: query.mediaType,
        searchTitles,
        season: query.season,
        episode: query.episode,
        relativeEpisode: query.relativeEpisode,
        absoluteEpisode: query.absoluteEpisode,
        episodeName: query.episodeName,
        title: query.title,
      }),
      queryKnabenApi({
        mediaType: query.mediaType,
        searchTitles,
        season: query.season,
        episode: query.episode,
        relativeEpisode: query.relativeEpisode,
        absoluteEpisode: query.absoluteEpisode,
        episodeName: query.episodeName,
        title: query.title,
        isAnime: true,
      }),
      queryTorrentsCsvApi({
        mediaType: query.mediaType,
        searchTitles,
        season: query.season,
        episode: query.episode,
        relativeEpisode: query.relativeEpisode,
        absoluteEpisode: query.absoluteEpisode,
        episodeName: query.episodeName,
        title: query.title,
        isAnime: true,
      }),
    );
  }

  const settled = await Promise.allSettled(scraperTasks);
  const isFeatureFilm =
    query.mediaType === 'movie' &&
    (query.runtimeMinutes == null || query.runtimeMinutes >= 45);
  const matchesRelease = createReleaseMatcher(query, searchTitles);
  const isPlayableCandidate = (candidate: RawCandidateSource) =>
    !hasUnsafeOrNonFeatureTags(candidate.title, candidate.fileName, candidate.magnetOrLink) &&
    (!isFeatureFilm || candidate.sizeBytes <= 0 || candidate.sizeBytes >= MIN_FEATURE_MOVIE_BYTES) &&
    matchesRelease(candidate) &&
    (query.mediaType !== 'tv' ||
      query.season !== 0 ||
      (candidate.fileName
        ? matchesRequestedEpisode(candidate.fileName, { ...query, allowSpecialPack: false })
        : matchesRequestedEpisode(candidate.title, { ...query, allowSpecialPack: true })));

  const candidates: RawCandidateSource[] = [];
  for (const entry of settled) {
    if (entry.status === 'fulfilled') {
      candidates.push(...entry.value.filter(isPlayableCandidate));
    }
  }

  // Fallback text search for released older/missing-IMDb non-anime titles when ID-based scrapers return zero hits
  // (Skipped for unreleased titles where keyword search mainly returns trailer clips & executable bait)
  if (!query.isAnime && !query.isUnreleased && candidates.length === 0 && searchTitles.length > 0) {
    const fallbackSettled = await Promise.allSettled([
      queryKnabenApi({
        mediaType: query.mediaType,
        searchTitles,
        season: query.season,
        episode: query.episode,
        relativeEpisode: query.relativeEpisode,
        absoluteEpisode: query.absoluteEpisode,
        episodeName: query.episodeName,
        title: query.title,
        isAnime: false,
      }),
      queryTorrentsCsvApi({
        mediaType: query.mediaType,
        searchTitles,
        season: query.season,
        episode: query.episode,
        relativeEpisode: query.relativeEpisode,
        absoluteEpisode: query.absoluteEpisode,
        episodeName: query.episodeName,
        title: query.title,
        isAnime: false,
      }),
    ]);
    for (const entry of fallbackSettled) {
      if (entry.status === 'fulfilled') {
        candidates.push(...entry.value.filter(isPlayableCandidate));
      }
    }
  }

  // Only keep sources the active debrid service can play, and only trust cache flags it reported.
  const playable = deduplicateCandidates(candidates)
    .filter((c) => c.sourceType === 'torrent' || provider?.supportsUsenet)
    .map((c) => (provider?.id === 'torbox' ? c : { ...c, cached: false }));

  // Check the releases most likely to be picked, not just the best-seeded ones.
  const uncheckedHashes = (kind: 'torrent' | 'usenet') => rankStreamSources(
    playable.filter((c) => c.sourceType === kind && !c.cached && Boolean(c.infoHash)),
    { isAnime: query.isAnime, limit: MAX_CHECKCACHED_HASHES, runtimeMinutes: query.runtimeMinutes, originalLanguage: query.originalLanguage, mediaType: query.mediaType },
  ).map((c) => c.infoHash!);

  const [torrentCache, usenetCache] = provider
    ? await Promise.all([
        provider.checkCached('torrent', uncheckedHashes('torrent')),
        provider.supportsUsenet ? provider.checkCached('usenet', uncheckedHashes('usenet')) : new Set<string>(),
      ])
    : [new Set<string>(), new Set<string>()];

  const enriched = playable.map((c) => {
    if (c.cached || !c.infoHash) return c;
    const hit = (c.sourceType === 'torrent' ? torrentCache : usenetCache).has(c.infoHash.toLowerCase());
    return hit ? { ...c, cached: true } : c;
  });

  if (enriched.length > 0) {
    await setEdgeCache(cacheKey, enriched, SCRAPER_CACHE_TTL_SECONDS, ctx);
  }

  return enriched;
}
