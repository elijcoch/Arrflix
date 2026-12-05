import {
  hasTheaterCaptureTags,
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
  type KitsuTarget,
  labelHasPhrase,
  otherCourPhrases,
  romajiTokens,
  targetCourPhrases,
  queryKnabenApi,
  queryNyaaAnime,
  querySubsPleaseAnime,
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
const THIN_RESULT_CACHE_TTL_SECONDS = 90;
const SCRAPER_TIMEOUT_MS = 4500;
const ADDON_RETRY_DELAY_MS = 700;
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
  /** Air date of the requested episode and its season's episode list, for placing anime cours. */
  episodeAirDate?: string | null;
  seasonEpisodes?: Array<{ episodeNumber: number; airDate?: string | null }>;
  /** Season numbers TMDB currently lists for the show. */
  tmdbSeasons?: number[];
  /** Length of the requested episode, for judging episode bitrates. */
  episodeRuntimeMinutes?: number | null;
  /** Episode titles of other shows with the same name for this episode (see getNamesakeEpisodeTitles). */
  namesakeEpisodeTitles?: string[];
}

/** Season/episode labels a release may carry and still be the requested episode. */
export interface EpisodeLabelRules {
  pairs: Array<[season: number, episode: number]>;
  seasons: Set<number>;
  absoluteEpisode?: number;
  isAnime?: boolean;
}

const SEASON_EPISODE_LABEL = /(?:^|[^a-z0-9])s(\d{1,3})[\s._-]*e(\d{1,4})(?:[\s._]*(?:-|~|to)[\s._]*(?:s\d{1,3})?[\s._-]*e?(\d{1,4})(?![\dpi]))?(?!\d)/i;
const CROSS_EPISODE_LABEL = /(?:^|[^a-z0-9])(\d{1,2})x(\d{2,3})(?![\dp])/i;
const EPISODE_WORD_LABEL = /(?:^|[^a-z0-9])(?:episode|ep)[\s._-]*0*(\d{1,4})(?![\d-~])/i;
const SEASON_RANGE_LABEL = /(?:^|[^a-z0-9])(?:s|seasons?[\s._-]*)(\d{1,2})[\s._]*(?:-|~|to|&)[\s._]*s?(\d{1,2})(?!\d)/gi;
const SEASON_ONLY_LABEL = /(?:^|[^a-z0-9])(?:s(\d{1,2})(?![\s._-]*e\d)|season[\s._-]*(\d{1,2}))(?!\d)/gi;

/**
 * True when a release name says it is a different episode or season than the one requested
 * (e.g. "JUJUTSU.KAISEN.S03E01" for TMDB S1E25, or a Season 2 pack for Season 1). Names without
 * season/episode markers are left to the file-level match.
 */
export function episodeLabelConflicts(label: string | null | undefined, rules: EpisodeLabelRules): boolean {
  if (!label) return false;
  const text = label.replace(/\b(?:19|20)\d{2}\b/g, ' ');
  // An explicit "Episode 34" / "Ep034" must be one of the numbers this episode goes by.
  const numbered = text.match(EPISODE_WORD_LABEL);
  if (numbered) {
    const allowed = new Set([...rules.pairs.map(([, e]) => e), ...(rules.absoluteEpisode !== undefined ? [rules.absoluteEpisode] : [])]);
    if (!allowed.has(Number(numbered[1]))) return true;
  }
  const episodeMatch = text.match(SEASON_EPISODE_LABEL) ?? text.match(CROSS_EPISODE_LABEL);
  if (episodeMatch) {
    const season = Number(episodeMatch[1]);
    const first = Number(episodeMatch[2]);
    const last = episodeMatch[3] !== undefined ? Number(episodeMatch[3]) : first;
    const covers = (episode: number) => episode >= first && episode <= Math.max(first, last);
    if (rules.pairs.some(([s, e]) => s === season && covers(e))) return false;
    const abs = rules.absoluteEpisode;
    // Anime is often numbered absolutely ("S01E48", or just the season's cour with absolute numbers).
    // A later season can't hold an earlier absolute episode ("S10E44" is episode 380, not 44).
    const latestSeason = Math.max(...rules.seasons);
    if (abs !== undefined && covers(abs) && (rules.isAnime || season === 1) && season <= latestSeason) return false;
    return true;
  }

  const seasonsNamed = new Set<number>();
  for (const match of text.matchAll(SEASON_RANGE_LABEL)) {
    const from = Number(match[1]);
    const to = Number(match[2]);
    if (to >= from && to - from < 40) for (let n = from; n <= to; n += 1) seasonsNamed.add(n);
  }
  for (const match of text.matchAll(SEASON_ONLY_LABEL)) seasonsNamed.add(Number(match[1] ?? match[2]));
  if (seasonsNamed.size === 0) return false;
  return ![...seasonsNamed].some((season) => rules.seasons.has(season));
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
  torrentsdb: 5,
  comet: 5,
  mediafusion: 4,
  subsplease: 4,
  nyaa: 3,
  tokyotosho: 2,
  knaben: 2,
  torrentscsv: 1,
  zilean: 1,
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

/** Counts ID-based addon lookups that failed, so a thin result isn't cached for long. */
interface AddonHealth {
  failed(): void;
}

async function queryPublicStremioAddon(
  provider: 'torrentio' | 'comet' | 'mediafusion' | 'stremthru' | 'torrentsdb',
  baseUrl: string,
  streamId: string,
  mediaType: MediaType,
  season?: number,
  episode?: number,
  health?: AddonHealth,
): Promise<RawCandidateSource[]> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const isAlreadyEpisodeId = streamId.startsWith('kitsu:') || streamId.includes(':');
  const streamTarget = isAlreadyEpisodeId
    ? `series/${streamId}.json`
    : mediaType === 'tv' && season !== undefined && episode !== undefined
      ? `series/${streamId}:${season}:${episode}.json`
      : `movie/${streamId}.json`;

  try {
    const deadline = performance.now() + SCRAPER_TIMEOUT_MS;
    const signal = AbortSignal.timeout(SCRAPER_TIMEOUT_MS);
    const request = () => fetch(`${cleanBase}/stream/${streamTarget}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'Arrflix/1.0' },
      signal,
    });
    let res = await request();
    // A retry gets the remainder of the original search window so one slow addon cannot double it.
    if ((res.status === 429 || res.status >= 500) && performance.now() + ADDON_RETRY_DELAY_MS < deadline) {
      await res.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, ADDON_RETRY_DELAY_MS));
      res = await request();
    }
    if (!res.ok) {
      await res.body?.cancel();
      health?.failed();
      return [];
    }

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
    health?.failed();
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
  const [candidates, identity] = await Promise.all([
    discoverSourceCandidates(env, query, ctx),
    resolveEpisodeIdentity(query, ctx),
  ]);
  const arcPhrases = identity.targetArcPhrases;
  const ranked = rankStreamSources(candidates, {
    // When TMDB files a later arc as "season 2", plain "S02E14" may be the original series; prefer arc-named releases.
    bonus: arcPhrases.length
      ? (candidate) => (labelHasPhrase(`${candidate.title} ${candidate.fileName ?? ''}`, arcPhrases) ? 3_000 : 0)
      : undefined,
    isAnime: query.isAnime,
    limit: RANK_POOL_SIZE,
    preferences,
    runtimeMinutes: query.runtimeMinutes ?? query.episodeRuntimeMinutes,
    originalLanguage: query.originalLanguage,
    mediaType: query.mediaType,
  });
  return withQualityVariety(ranked, MAX_LISTED_SOURCES);
}

/** Sources offered to the player: the best overall, plus the best of each quality that missed the cut. */
const MAX_LISTED_SOURCES = 40;
const RANK_POOL_SIZE = 200;

/**
 * Keep the ranked order, but make sure every resolution found (4K, 1080p, 720p, SD) is represented
 * by its best release, so the source picker offers a real choice instead of 40 near-identical copies.
 */
export function withQualityVariety(ranked: StreamSource[], limit: number): StreamSource[] {
  const listed = ranked.slice(0, limit);
  const present = new Set(listed.map((source) => source.quality));
  for (const source of ranked.slice(limit)) {
    if (present.has(source.quality)) continue;
    present.add(source.quality);
    listed.push(source);
  }
  return listed;
}

export interface EpisodeIdentity {
  searchTitles: string[];
  kitsuTargets: KitsuTarget[];
  /** Other season/episode labels release groups use for this episode (e.g. S02E01 for TMDB S1E25). */
  aliases: Array<[season: number, episode: number]>;
  /** Title phrases of the show's other arcs; a release or file naming one is the wrong arc. */
  otherArcPhrases: string[][];
  /** Phrases naming the requested arc when it isn't the first (preferred in ranking). */
  targetArcPhrases: string[][];
}

const MULTI_ARC_PACK = /\b(batch|complete|collection|seasons?\s*\d+\s*[-~&+]|s\d{1,2}\s*[-+~&]\s*s?\d{1,2})/i;

/** A single-arc release (or the specific file in a pack) named after one of the show's other arcs. */
function namesOtherArc(candidate: Pick<RawCandidateSource, 'title' | 'fileName'>, phrases: string[][]): boolean {
  if (phrases.length === 0) return false;
  if (candidate.fileName) return labelHasPhrase(candidate.fileName.split(/[\\/]/).slice(-2).join(' '), phrases);
  return !MULTI_ARC_PACK.test(candidate.title) && labelHasPhrase(candidate.title, phrases);
}

/** Work out how releases may label the requested episode, and which arc names rule a release out. */
export async function resolveEpisodeIdentity(query: ScrapeQuery, ctx?: ExecutionContext): Promise<EpisodeIdentity> {
  // A release naming a same-titled show's episode (e.g. the live-action One Piece's "Romance Dawn")
  // belongs to that show, so it's treated like another arc.
  const namesakePhrases = (query.namesakeEpisodeTitles ?? [])
    .map((title) => romajiTokens(title).filter((word) => word.length >= 3))
    .filter((words) => words.length >= 2);
  if (!query.isAnime || !query.title) {
    return {
      searchTitles: query.title ? [query.title, ...(query.alternativeTitles ?? [])] : [],
      kitsuTargets: [], aliases: [], otherArcPhrases: namesakePhrases, targetArcPhrases: [],
    };
  }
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
  const kitsuTargets = pickKitsuTargetsForEpisode(animeMeta, {
    mediaType: query.mediaType,
    season: query.season,
    episode: query.episode,
    relativeEpisode: query.relativeEpisode,
    absoluteEpisode: query.absoluteEpisode,
    airDate: query.episodeAirDate,
    seasonEpisodes: query.seasonEpisodes,
    tmdbSeasons: query.tmdbSeasons,
  });
  // Only TMDB's own titles define the show's name: AniList's search can return a later season's title.
  const showTitles = [query.title, query.originalTitle ?? ''];
  return {
    searchTitles: animeMeta.searchTitles,
    kitsuTargets,
    aliases: kitsuTargets.filter((t) => t.releaseSeason).map((t) => [t.releaseSeason!, t.episode]),
    otherArcPhrases: [...(kitsuTargets.length === 1 ? otherCourPhrases(animeMeta, kitsuTargets[0]!.kitsuId, showTitles) : []), ...namesakePhrases],
    targetArcPhrases: kitsuTargets.length === 1 ? targetCourPhrases(animeMeta, kitsuTargets[0]!.kitsuId, showTitles) : [],
  };
}

const RETAIL_SOURCE_LABEL = /\b(web[\s._-]?(?:dl|rip)|web|webdl|bluray|blu[\s._-]?ray|bdrip|brrip|bdremux|remux|amzn|dsnp|hmax|atvp|pcok|hulu|itunes)\b/i;

/**
 * Before a movie is out, WEB/Blu-ray copies can't exist: such "releases" are fakes, often a disguised
 * .exe. Theater captures are still allowed (the player warns before playing them).
 */
function claimsRetailBeforeRelease(query: ScrapeQuery, candidate: RawCandidateSource): boolean {
  if (!query.isUnreleased) return false;
  const label = `${candidate.title} ${candidate.fileName ?? ''}`;
  return RETAIL_SOURCE_LABEL.test(label) && !hasTheaterCaptureTags(candidate.title, candidate.fileName);
}

const ANIME_RELEASE_CUE = /\[[^\]]+\]|\b(jpn|jap|japanese|vostfr|subbed|subs|msubs|multi[\s._-]?subs?|crunchyroll|cr|funi|funimation|hidive|anime|bd(?:rip)?[\s._-]?jp)\b|(?:^|[\s._-])-[\s._]*\d{2,4}(?:v\d)?(?=[\s._\[(]|$)/i;

/**
 * When a live-action (or other) show shares an anime's name, a plain "Show.S01E01.1080p.WEB" release
 * could be either. Keep it only if something marks it as the anime: a fansub group, Japanese audio,
 * an anime source, absolute numbering, or the anime's own episode title.
 */
export function looksLikeNamesakeRelease(query: ScrapeQuery, candidate: RawCandidateSource): boolean {
  if (!query.isAnime || !query.namesakeEpisodeTitles?.length) return false;
  const label = `${candidate.title} ${candidate.fileName ?? ''}`;
  if (!SEASON_EPISODE_LABEL.test(label)) return false;
  if (ANIME_RELEASE_CUE.test(label)) return false;
  const ownTitle = query.episodeName ? romajiTokens(query.episodeName).filter((word) => word.length >= 4) : [];
  if (ownTitle.length >= 2 && labelHasPhrase(label, [ownTitle.slice(0, 3)])) return false;
  return true;
}

const DEFAULT_ZILEAN_URL = 'https://zileanfortheweebs.midnightignite.me';
const DEFAULT_TORRENTSDB_URL = 'https://torrentsdb.com';
const MAX_ZILEAN_RESULTS = 150;

/** An optional source's base URL: the default unless overridden, or none when set to "off". */
function optionalSourceUrl(configured: string | undefined, fallback: string): string | null {
  const value = configured?.trim();
  if (value && /^(off|false|0|none|disabled)$/i.test(value)) return null;
  const base = (value || fallback).replace(/\/manifest\.json$/i, '').replace(/\/+$/, '');
  return /^https:\/\//i.test(base) ? base : null;
}

interface ZileanTorrent {
  raw_title?: string;
  info_hash?: string;
  size?: string | number;
  trash?: boolean;
  adult?: boolean;
}

/**
 * Zilean indexes the hashes Debrid Media Manager users have shared, which are usually already cached on
 * debrid services. It knows nothing about seeders, so these releases matter most when the cache check
 * finds them ready.
 */
async function queryZilean(baseUrl: string, query: ScrapeQuery, health?: AddonHealth): Promise<RawCandidateSource[]> {
  if (!query.imdbId) return [];
  const params = new URLSearchParams({ ImdbId: query.imdbId });
  if (query.mediaType === 'tv') {
    if (typeof query.season !== 'number' || typeof query.episode !== 'number') return [];
    params.set('Season', String(query.season));
    params.set('Episode', String(query.episode));
  }
  try {
    const res = await fetch(`${baseUrl}/dmm/filtered?${params.toString()}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'Arrflix/1.0' },
      signal: AbortSignal.timeout(SCRAPER_TIMEOUT_MS),
    });
    if (!res.ok) {
      health?.failed();
      return [];
    }
    const rows = (await res.json()) as ZileanTorrent[];
    if (!Array.isArray(rows)) return [];
    return rows.slice(0, MAX_ZILEAN_RESULTS).flatMap((row): RawCandidateSource[] => {
      const hash = normalizeHash(row.info_hash);
      const title = row.raw_title?.trim();
      if (!hash || !title || row.trash || row.adult) return [];
      return [{
        id: `zilean_${hash}`,
        provider: 'zilean',
        sourceType: 'torrent',
        title,
        infoHash: hash,
        magnetOrLink: null,
        fileId: null,
        fileName: null,
        sizeBytes: Number(row.size || 0),
        cached: false,
        seeders: 0,
      }];
    });
  } catch {
    health?.failed();
    return [];
  }
}

/** A user-configured Stremio addon URL (with or without `/manifest.json`). */
function addonFromEnv<P extends 'comet' | 'mediafusion'>(provider: P, url?: string): Array<{ provider: P; baseUrl: string }> {
  const base = url?.trim().replace(/\/manifest\.json$/i, '').replace(/\/+$/, '');
  return base && /^https:\/\//i.test(base) ? [{ provider, baseUrl: base }] : [];
}

/** Query every scraper, filter to matching playable releases, and mark which ones the debrid service has cached. */
export async function discoverSourceCandidates(
  env: AppBindings,
  query: ScrapeQuery,
  ctx?: ExecutionContext,
): Promise<RawCandidateSource[]> {
  const provider = tryGetDebridProvider(env);
  const cacheKey = [
    'scrape:v12',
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
    query.isUnreleased ? 'unreleased' : 'std',
    (query.namesakeEpisodeTitles ?? []).join('|').slice(0, 80),
  ].join(':');

  const cached = await getEdgeCache<RawCandidateSource[]>(cacheKey);
  if (cached && cached.length > 0) {
    return cached;
  }

  const identity = await resolveEpisodeIdentity(query, ctx);
  const { searchTitles, kitsuTargets } = identity;

  // Torrentio and StremThru work without configuration. The public Comet and MediaFusion instances
  // refuse unconfigured requests, so they're only used when you set your own configured addon URL.
  const torrentsDbUrl = optionalSourceUrl(env.TORRENTSDB_URL, DEFAULT_TORRENTSDB_URL);
  const zileanUrl = optionalSourceUrl(env.ZILEAN_URL, DEFAULT_ZILEAN_URL);
  const publicStremioScrapers: Array<{
    provider: 'torrentio' | 'comet' | 'mediafusion' | 'stremthru' | 'torrentsdb';
    baseUrl: string;
  }> = [
    { provider: 'torrentio', baseUrl: env.TORRENTIO_BASE_URL || 'https://torrentio.strem.fun' },
    {
      provider: 'stremthru',
      baseUrl: `https://stremthru.elfhosted.com/stremio/torz/${STREMTHRU_P2P_CONFIG}`,
    },
    // TorrentsDB aggregates YTS, EZTV, 1337x, RARGB, TPB, LimeTorrents and more.
    ...(torrentsDbUrl ? [{ provider: 'torrentsdb' as const, baseUrl: torrentsDbUrl }] : []),
    ...addonFromEnv('comet', env.COMET_URL),
    ...addonFromEnv('mediafusion', env.MEDIAFUSION_URL),
  ];

  let addonFailures = 0;
  const health: AddonHealth = { failed: () => { addonFailures += 1; } };
  const scraperTasks: Array<Promise<RawCandidateSource[]>> = [
    queryTorBoxSearch(env, query, searchTitles),
  ];

  if (query.imdbId) {
    for (const scraper of publicStremioScrapers) {
      // Anime asks TorrentsDB by Kitsu ID below instead; the Workers subrequest budget is tight there.
      if (query.isAnime && scraper.provider === 'torrentsdb') continue;
      scraperTasks.push(
        queryPublicStremioAddon(
          scraper.provider,
          scraper.baseUrl,
          query.imdbId,
          query.mediaType,
          query.season,
          query.episode,
          health,
        ),
      );
    }
  }

  // Debrid Media Manager's shared hashes: mostly releases already cached on debrid services.
  // Anime is left out: its TMDB seasons rarely line up with the IMDb numbering Zilean uses.
  if (zileanUrl && query.imdbId && !query.isAnime) {
    scraperTasks.push(queryZilean(zileanUrl, query, health));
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
        undefined,
        undefined,
        health,
      ),
      queryPublicStremioAddon(
        'stremthru',
        `https://stremthru.elfhosted.com/stremio/torz/${STREMTHRU_P2P_CONFIG}`,
        kitsuStreamId,
        query.mediaType,
        undefined,
        undefined,
        health,
      ),
    );
  }
  if (torrentsDbUrl && kitsuTargets[0]) {
    const target = kitsuTargets[0];
    scraperTasks.push(queryPublicStremioAddon(
      'torrentsdb', torrentsDbUrl, `kitsu:${target.kitsuId}:${target.episode}`, query.mediaType, undefined, undefined, health,
    ));
  }

  // Broad torrent indexes (Knaben covers 1337x, TPB, YTS, EZTV and more) catch releases the
  // ID-based addons haven't indexed yet, e.g. new movies.
  if (!query.isAnime && searchTitles.length > 0) {
    const textQuery = {
      mediaType: query.mediaType,
      searchTitles,
      season: query.season,
      episode: query.episode,
      relativeEpisode: query.relativeEpisode,
      absoluteEpisode: query.absoluteEpisode,
      episodeName: query.episodeName,
      title: query.title,
      isAnime: false,
    };
    scraperTasks.push(queryKnabenApi(textQuery), queryTorrentsCsvApi(textQuery));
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
    );
  }

  const settled = await Promise.allSettled(scraperTasks);
  const isFeatureFilm =
    query.mediaType === 'movie' &&
    (query.runtimeMinutes == null || query.runtimeMinutes >= 45);
  const matchesRelease = createReleaseMatcher(query, searchTitles);
  const episodeRules: EpisodeLabelRules | null =
    query.mediaType === 'tv' && typeof query.season === 'number' && query.season > 0 && typeof query.episode === 'number'
      ? {
        pairs: [
          [query.season, query.episode],
          ...(query.relativeEpisode !== undefined ? [[query.season, query.relativeEpisode] as [number, number]] : []),
          ...identity.aliases,
        ],
        seasons: new Set([query.season, ...kitsuTargets.flatMap((t) => (t.releaseSeason ? [t.releaseSeason] : []))]),
        absoluteEpisode: query.absoluteEpisode,
        isAnime: query.isAnime,
      }
      : null;
  const isPlayableCandidate = (candidate: RawCandidateSource) =>
    !claimsRetailBeforeRelease(query, candidate) &&
    !looksLikeNamesakeRelease(query, candidate) &&
    !namesOtherArc(candidate, identity.otherArcPhrases) &&
    !(episodeRules && episodeLabelConflicts(candidate.fileName || candidate.title, episodeRules)) &&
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

  // Only keep sources the active debrid service can play, and only trust cache flags it reported.
  const playable = deduplicateCandidates(candidates)
    .filter((c) => c.sourceType === 'torrent' || provider?.supportsUsenet)
    .map((c) => (provider?.id === 'torbox' ? c : { ...c, cached: false }));

  // Check the releases most likely to be picked, not just the best-seeded ones.
  const uncheckedHashes = (kind: 'torrent' | 'usenet') => rankStreamSources(
    playable.filter((c) => c.sourceType === kind && !c.cached && Boolean(c.infoHash)),
    { isAnime: query.isAnime, limit: MAX_CHECKCACHED_HASHES, runtimeMinutes: query.runtimeMinutes, originalLanguage: query.originalLanguage, mediaType: query.mediaType },
  ).map((c) => c.infoHash!);

  // A second batch covers releases ranked below the first 100, and the seederless DMM hashes that
  // ranking leaves out, so a cached copy anywhere in the list is found.
  const firstTorrentBatch = provider ? uncheckedHashes('torrent') : [];
  const firstBatch = new Set(firstTorrentBatch);
  const secondTorrentBatch = provider?.id === 'torbox'
    ? rankStreamSources(
        playable
          .filter((c) => c.sourceType === 'torrent' && !c.cached && c.infoHash && !firstBatch.has(c.infoHash))
          .map((c) => ({ ...c, seeders: Math.max(c.seeders, 1) })),
        { isAnime: query.isAnime, limit: MAX_CHECKCACHED_HASHES, runtimeMinutes: query.runtimeMinutes, originalLanguage: query.originalLanguage, mediaType: query.mediaType },
      ).map((c) => c.infoHash!)
    : [];

  const [torrentCache, extraTorrentCache, usenetCache] = provider
    ? await Promise.all([
        provider.checkCached('torrent', firstTorrentBatch),
        secondTorrentBatch.length > 0 ? provider.checkCached('torrent', secondTorrentBatch) : new Set<string>(),
        provider.supportsUsenet ? provider.checkCached('usenet', uncheckedHashes('usenet')) : new Set<string>(),
      ])
    : [new Set<string>(), new Set<string>(), new Set<string>()];
  for (const hash of extraTorrentCache) torrentCache.add(hash);

  const enriched = playable.map((c) => {
    if (c.cached || !c.infoHash) return c;
    const hit = (c.sourceType === 'torrent' ? torrentCache : usenetCache).has(c.infoHash.toLowerCase());
    return hit ? { ...c, cached: true } : c;
  });

  const perProvider: Record<string, number> = {};
  for (const candidate of enriched) perProvider[candidate.provider] = (perProvider[candidate.provider] ?? 0) + 1;
  // One line per search in Workers logs, to see which sources answered (e.g. when a source list is thin).
  console.log(JSON.stringify({
    message: 'source search', tmdbId: query.tmdbId, season: query.season ?? null, episode: query.episode ?? null,
    releases: enriched.length, perProvider, addonFailures,
    scraperErrors: settled.filter((entry) => entry.status === 'rejected').map((entry) => String((entry as PromiseRejectedResult).reason).slice(0, 120)),
  }));

  if (enriched.length > 0) {
    // When the main addons failed or little was found, retry soon instead of serving it for 20 minutes.
    const thin = addonFailures > 0 || enriched.length < 3;
    await setEdgeCache(cacheKey, enriched, thin ? THIN_RESULT_CACHE_TTL_SECONDS : SCRAPER_CACHE_TTL_SECONDS, ctx);
  }

  return enriched;
}
