import type { EpisodeItem, MediaType, SeasonSummary } from '@arrflix/shared';
import { getEdgeCache, setEdgeCache } from './edgeCache';
import {
  extractHashFromMagnet,
  normalizeHash,
  parseSizeToBytes,
} from './hashUtils';
import {
  extractSpecialSearchQueries,
  matchesSpecialEpisodeLabel,
  type RawCandidateSource,
} from './ranker';

const ANIME_META_TTL_SECONDS = 21600; // 6 hours
const ANIME_META_RETRY_TTL_SECONDS = 600; // when the Kitsu mapping service was unreachable
const ANIME_INDEXER_TIMEOUT_MS = 4500;
const ANILIST_TIMEOUT_MS = 4000;

export interface ArmMappingEntry {
  kitsuId: number | null;
  anilistId: number | null;
  malId: number | null;
  tmdbSeason: number | null;
  media: string | null;
  episodeCount: number | null;
  /** Kitsu air dates (YYYY-MM-DD), used to place TMDB episodes in the right cour. */
  startDate?: string | null;
  endDate?: string | null;
  /** Latin titles Kitsu lists for this entry (canonical, English, romaji, abbreviations). */
  titles?: string[];
}

export interface AnimeMetadata {
  romajiTitle: string | null;
  englishTitle: string | null;
  synonyms: string[];
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  episodes: number | null;
  searchTitles: string[];
  kitsuEntries?: ArmMappingEntry[];
}

export interface EpisodeNumberingResolution {
  absoluteEpisode?: number;
  relativeEpisode?: number;
  isRolling: boolean;
}

export interface KitsuTarget {
  kitsuId: number;
  episode: number;
  /** Season number release groups usually give this cour (its order among the show's TV cours). */
  releaseSeason?: number;
}

const DAY_MS = 86_400_000;

const GENERIC_TITLE_WORDS = new Set([
  'the', 'a', 'an', 'of', 'no', 'to', 'and', 'season', 'seasons', 'part', 'cour', 'arc', 'hen', 'tv', 'movie', 'final',
  'nd', 'rd', 'th', 'st', 'special', 'specials', 'ova', 'ona', 'series', 'ii', 'iii', 'iv', 'vi', 'dai', 'ki', 'shou',
  '2nd', '3rd', '4th', '5th', '1st', 'new', 'edition',
]);

/** Lowercase romaji-tolerant tokens: macrons dropped and long vowels folded ("Kaiyū" = "Kaiyuu" = "kaiyu"). */
export function romajiTokens(text: string): string[] {
  return text.normalize('NFKD').toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/([aeiou])\1+/g, '$1')
    .replace(/ou/g, 'o')
    .split(' ')
    .filter(Boolean);
}

/**
 * Distinctive title phrases of the show's *other* cours/arcs (e.g. "shimetsu kaiyu zenpen" when the
 * requested episode belongs to the first season). A release or file naming one of them is a different
 * arc even when its episode number matches.
 */
export function otherCourPhrases(meta: AnimeMetadata, targetKitsuId: number | null | undefined, showTitles: string[]): string[][] {
  if (!targetKitsuId) return [];
  const series = (meta.kitsuEntries ?? []).filter((e) => e.kitsuId !== null && (e.media === 'TV' || e.media === 'ONA') && e.titles?.length);
  if (!series.some((e) => e.kitsuId === targetKitsuId) || series.length < 2) return [];
  const baseWords = new Set(showTitles.flatMap(romajiTokens));
  const phrasesFor = (entry: ArmMappingEntry) => (entry.titles ?? [])
    .flatMap((title) => title.split(/\s*(?:[:/|]|\s-\s)\s*/))
    .map((part) => romajiTokens(part).filter((word) => !baseWords.has(word) && !GENERIC_TITLE_WORDS.has(word) && !/^\d+$/.test(word)))
    .filter((words) => words.length > 0 && words.join('').length >= 5);
  const targetWords = new Set(series.filter((e) => e.kitsuId === targetKitsuId).flatMap(phrasesFor).flat());
  const owners = new Map<string, Set<number>>();
  const all: string[][] = [];
  for (const entry of series) {
    for (const words of phrasesFor(entry)) {
      const key = words.join(' ');
      if (!owners.has(key)) { owners.set(key, new Set()); if (entry.kitsuId !== targetKitsuId) all.push(words); }
      owners.get(key)!.add(entry.kitsuId!);
    }
  }
  return all.filter((words) => {
    const key = words.join(' ');
    return !owners.get(key)!.has(targetKitsuId) && !words.every((word) => targetWords.has(word));
  });
}

/**
 * Distinctive phrases of the requested cour itself, when it isn't the show's first one
 * (e.g. "thousand year blood war" for Bleach S2). Releases naming them are the right arc.
 */
export function targetCourPhrases(meta: AnimeMetadata, targetKitsuId: number | null | undefined, showTitles: string[]): string[][] {
  if (!targetKitsuId) return [];
  const series = (meta.kitsuEntries ?? [])
    .filter((e) => e.kitsuId !== null && e.media === 'TV' && e.titles?.length && e.startDate)
    .sort((a, b) => (a.startDate! < b.startDate! ? -1 : 1));
  const target = series.find((e) => e.kitsuId === targetKitsuId);
  if (!target || series[0] === target) return [];
  const baseWords = new Set(showTitles.flatMap(romajiTokens));
  const phrasesOf = (entry: ArmMappingEntry) => (entry.titles ?? [])
    .flatMap((title) => title.split(/\s*(?:[:/|]|\s-\s)\s*/))
    .map((part) => romajiTokens(part).filter((word) => !baseWords.has(word) && !GENERIC_TITLE_WORDS.has(word) && !/^\d+$/.test(word)))
    .filter((words) => words.length > 0 && words.join('').length >= 6);
  const firstWords = new Set(phrasesOf(series[0]!).flat());
  return phrasesOf(target).filter((words) => !words.every((word) => firstWords.has(word)));
}

/** True when the label contains every word of one of the phrases. */
export function labelHasPhrase(label: string | null | undefined, phrases: string[][]): boolean {
  if (!label || phrases.length === 0) return false;
  const words = new Set(romajiTokens(label));
  return phrases.some((phrase) => phrase.every((word) => words.has(word)));
}

function dateMs(value?: string | null): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const ms = Date.parse(value.slice(0, 10));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Place a TMDB episode in the Kitsu cour that was airing on its air date. TMDB regularly merges cours
 * into one season (Jujutsu Kaisen S1 = 59 episodes) after ARM's season mapping was written, so the
 * mapped season number alone can point at the wrong cour.
 */
function pickCourByAirDate(
  entries: ArmMappingEntry[],
  params: { season: number; episode: number; airDate?: string | null; seasonEpisodes?: Array<{ episodeNumber: number; airDate?: string | null }>; tmdbSeasons?: number[] },
): KitsuTarget | null {
  const aired = dateMs(params.airDate);
  if (aired === null || !params.seasonEpisodes?.length) return null;
  const knownSeasons = new Set(params.tmdbSeasons ?? []);
  const series = entries
    .filter((e) => e.kitsuId !== null && e.media === 'TV' && dateMs(e.startDate) !== null)
    .sort((a, b) => dateMs(a.startDate)! - dateMs(b.startDate)!);
  // Cours mapped to this season, plus ones whose mapped season no longer exists on TMDB.
  const pool = series.filter((e) => e.tmdbSeason === params.season ||
    (e.tmdbSeason !== null && knownSeasons.size > 0 && !knownSeasons.has(e.tmdbSeason)));
  if (pool.length < 2 && !pool.some((e) => e.episodeCount && params.episode > e.episodeCount)) return null;
  const cour = [...pool].reverse().find((e) => dateMs(e.startDate)! <= aired + 3 * DAY_MS);
  if (!cour) return null;
  const courStart = dateMs(cour.startDate)! - 3 * DAY_MS;
  const courEpisode = params.seasonEpisodes.filter((ep) => {
    const at = dateMs(ep.airDate);
    return at !== null && at >= courStart && ep.episodeNumber <= params.episode;
  }).length;
  if (courEpisode <= 0 || (cour.episodeCount && courEpisode > cour.episodeCount + 1)) return null;
  return { kitsuId: cour.kitsuId!, episode: courEpisode, releaseSeason: series.indexOf(cour) + 1 };
}

interface AniListResponse {
  data?: {
    Media?: {
      id?: number;
      idMal?: number | null;
      episodes?: number | null;
      title?: {
        romaji?: string | null;
        english?: string | null;
        native?: string | null;
      } | null;
      synonyms?: string[] | null;
    } | null;
  };
}

interface ArmRawEntry {
  anilist?: number | null;
  kitsu?: number | null;
  myanimelist?: number | null;
  media?: string | null;
  'themoviedb-season'?: number | null;
}

interface KitsuAnimeListResponse {
  data?: Array<{
    id?: string;
    attributes?: {
      episodeCount?: number | null;
      startDate?: string | null;
      endDate?: string | null;
      canonicalTitle?: string | null;
      titles?: Record<string, string | null> | null;
      abbreviatedTitles?: string[] | null;
    } | null;
  }>;
}

interface SubsPleaseSearchEntry {
  show?: string;
  episode?: string;
  downloads?: Array<{
    res?: string;
    magnet?: string;
  }>;
}

interface KnabenResponse {
  hits?: Array<{
    title?: string;
    hash?: string;
    id?: string;
    bytes?: number;
    seeders?: number;
    magnetUrl?: string | null;
  }>;
}

interface TorrentsCsvResponse {
  torrents?: Array<{
    infohash?: string;
    name?: string;
    size_bytes?: number;
    seeders?: number;
  }>;
}

function isReadableLatinTitle(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 2) return false;
  return /[a-z0-9]{2,}/i.test(trimmed);
}

function normalizeTitleKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function addUniqueTitle(target: string[], seen: Set<string>, candidate?: string | null): void {
  const trimmed = candidate?.trim();
  if (!trimmed || !isReadableLatinTitle(trimmed)) return;
  const key = normalizeTitleKey(trimmed);
  if (!key || seen.has(key)) return;
  seen.add(key);
  target.push(trimmed);
}

/**
 * Strip subtitle suffixes like "Frieren: Beyond Journey's End" -> "Frieren"
 * when generating fallback search queries for fansub/Usenet indexers.
 */
function extractShortAnimeBaseTitle(title: string): string | null {
  const splitMatch = title.match(/^([^:–—-]{3,40})\s*[:–—-]\s+.+$/);
  const candidate = splitMatch?.[1]?.trim();
  if (!candidate || candidate.length < 4) return null;
  return candidate;
}

/**
 * Resolve both absolute episode number and season-relative episode number, accurately detecting
 * TMDB series that use rolling cumulative episode numbering inside seasons (e.g., One Piece S22E1180).
 */
export function resolveEpisodeNumbering(
  seasons: SeasonSummary[] | undefined,
  season?: number,
  episode?: number,
  seasonEpisodes?: EpisodeItem[],
): EpisodeNumberingResolution {
  if (
    typeof season !== 'number' ||
    typeof episode !== 'number' ||
    !Number.isInteger(season) ||
    !Number.isInteger(episode) ||
    season <= 0 ||
    episode <= 0
  ) {
    return { isRolling: false };
  }

  if (season === 1) {
    return {
      absoluteEpisode: episode,
      relativeEpisode: episode,
      isRolling: false,
    };
  }

  const orderedSeasonEps = Array.isArray(seasonEpisodes)
    ? [...seasonEpisodes].sort((a, b) => a.episodeNumber - b.episodeNumber)
    : [];
  const firstSeasonEpNumber = orderedSeasonEps[0]?.episodeNumber;
  const episodeIndex = orderedSeasonEps.findIndex((ep) => ep.episodeNumber === episode);
  const currentSeason = seasons?.find((s) => s.seasonNumber === season);

  const priorSeasons = Array.isArray(seasons)
    ? seasons
      .filter((s) => s.seasonNumber > 0 && s.seasonNumber < season)
      .sort((a, b) => a.seasonNumber - b.seasonNumber)
    : [];

  let priorEpisodes: number | undefined;
  if (priorSeasons.length >= season - 1) {
    let sum = 0;
    let valid = true;
    for (const s of priorSeasons) {
      if (!Number.isFinite(s.episodeCount) || s.episodeCount <= 0) {
        valid = false;
        break;
      }
      sum += s.episodeCount;
    }
    if (valid) priorEpisodes = sum;
  }

  // Rolling/continuous numbering detection:
  // 1) TMDB season's first episode starts after 1 (e.g. Ep 1086 in One Piece S22), OR
  // 2) Selected episode exceeds current season's episode count (e.g. Ep 1180 > 95 episodes in S22).
  const isRolling =
    (typeof firstSeasonEpNumber === 'number' && firstSeasonEpNumber > 1) ||
    Boolean(currentSeason && currentSeason.episodeCount > 0 && episode > currentSeason.episodeCount);

  if (isRolling) {
    const relativeFromList = episodeIndex >= 0 ? episodeIndex + 1 : undefined;
    const relativeFromOffset =
      priorEpisodes !== undefined && episode > priorEpisodes ? episode - priorEpisodes : undefined;
    return {
      absoluteEpisode: episode,
      relativeEpisode: relativeFromList ?? relativeFromOffset,
      isRolling: true,
    };
  }

  return {
    absoluteEpisode: priorEpisodes !== undefined ? priorEpisodes + episode : undefined,
    relativeEpisode: episodeIndex >= 0 ? episodeIndex + 1 : episode,
    isRolling: false,
  };
}

/**
 * Calculate the 1-based absolute episode number across seasons for multi-season TV/anime
 * using TMDB `seasons` episode counts (skipping Season 0 Specials and preserving rolling episode numbers).
 */
export function calculateAbsoluteEpisode(
  seasons: SeasonSummary[] | undefined,
  season?: number,
  episode?: number,
  seasonEpisodes?: EpisodeItem[],
): number | undefined {
  return resolveEpisodeNumbering(seasons, season, episode, seasonEpisodes).absoluteEpisode;
}

/** ARM's TMDB → Kitsu mappings, asked twice before giving up; null when ARM couldn't be reached. */
async function fetchArmMappings(tmdbId: number): Promise<ArmMappingEntry[] | null> {
  let raw: ArmRawEntry[] | null = null;
  for (let attempt = 0; attempt < 2 && raw === null; attempt++) {
    try {
      const res = await fetch(`https://arm.haglund.dev/api/v2/themoviedb?id=${tmdbId}`, {
        headers: { Accept: 'application/json', 'User-Agent': 'Arrflix/1.0' },
        signal: AbortSignal.timeout(ANILIST_TIMEOUT_MS),
      });
      if (res.status === 404) return [];
      if (res.ok) {
        const json = await res.json() as unknown;
        raw = Array.isArray(json) ? json as ArmRawEntry[] : [];
      } else {
        void res.body?.cancel().catch(() => undefined);
      }
    } catch {
      // Timed out or refused; try once more.
    }
  }
  if (raw === null) return null;
  try {

    const mapped = raw
      .filter((entry) => typeof entry.kitsu === 'number' && entry.kitsu > 0)
      .map((entry): ArmMappingEntry => ({
        kitsuId: entry.kitsu ?? null,
        anilistId: entry.anilist ?? null,
        malId: entry.myanimelist ?? null,
        tmdbSeason: typeof entry['themoviedb-season'] === 'number' ? entry['themoviedb-season'] : null,
        media: entry.media?.toUpperCase() ?? null,
        episodeCount: null as number | null,
      }));

    // When multiple TV cours map to the same TMDB season (e.g., Bleach TYBW cours under S02),
    // fetch Kitsu episode counts once so split-cour episodes route to the exact Kitsu ID.
    const tvBySeason = new Map<number, ArmMappingEntry[]>();
    for (const item of mapped) {
      if (item.media === 'TV' && item.tmdbSeason !== null && item.kitsuId !== null) {
        const list = tvBySeason.get(item.tmdbSeason) ?? [];
        list.push(item);
        tvBySeason.set(item.tmdbSeason, list);
      }
    }

    // Episode counts and air dates for every series entry: TMDB often merges or re-splits seasons after
    // ARM's mapping was written, so cours are placed by air date rather than trusting the season number.
    const seriesKitsuIds = [...new Set(mapped
      .filter((item) => (item.media === 'TV' || item.media === 'ONA') && item.kitsuId !== null)
      .map((item) => item.kitsuId!))];
    void tvBySeason;

    if (seriesKitsuIds.length > 1 && seriesKitsuIds.length <= 20) {
      try {
        const kitsuRes = await fetch(
          `https://kitsu.io/api/edge/anime?filter[id]=${seriesKitsuIds.join(',')}&fields[anime]=episodeCount,startDate,endDate,canonicalTitle,titles,abbreviatedTitles&page[limit]=20`,
          {
            headers: {
              Accept: 'application/vnd.api+json',
              'User-Agent': 'Arrflix/1.0',
            },
            signal: AbortSignal.timeout(3000),
          },
        );
        if (kitsuRes.ok) {
          const kitsuJson = (await kitsuRes.json()) as KitsuAnimeListResponse;
          const attrs = new Map<number, NonNullable<NonNullable<KitsuAnimeListResponse['data']>[number]['attributes']>>();
          for (const item of kitsuJson.data ?? []) {
            const idNum = Number.parseInt(item.id || '', 10);
            if (Number.isFinite(idNum) && item.attributes) attrs.set(idNum, item.attributes);
          }
          for (const entry of mapped) {
            const found = entry.kitsuId !== null ? attrs.get(entry.kitsuId) : undefined;
            if (!found) continue;
            entry.episodeCount = found.episodeCount ?? null;
            entry.startDate = found.startDate ?? null;
            entry.endDate = found.endDate ?? null;
            entry.titles = [found.canonicalTitle, found.titles?.en, found.titles?.en_jp, ...(found.abbreviatedTitles ?? [])]
              .filter((t): t is string => typeof t === 'string' && t.length <= 90 && /^[\p{Script=Latin}\p{N}\p{P}\p{Zs}\p{M}]+$/u.test(t));
          }
        }
      } catch {
        // Non-fatal: still keep Kitsu IDs from ARM
      }
    }

    return mapped;
  } catch {
    return [];
  }
}

/**
 * When ARM can't be reached, find the series on Kitsu by title. Only an exact title match of a TV
 * series counts, so a movie or special with a similar name is never used.
 */
async function kitsuSeriesByTitle(titles: string[]): Promise<ArmMappingEntry[]> {
  const title = titles.find(isReadableLatinTitle);
  if (!title) return [];
  try {
    const res = await fetch(
      `https://kitsu.io/api/edge/anime?filter[text]=${encodeURIComponent(title)}&filter[subtype]=TV&fields[anime]=canonicalTitle,titles,episodeCount,startDate,endDate&page[limit]=5`,
      { headers: { Accept: 'application/vnd.api+json', 'User-Agent': 'Arrflix/1.0' }, signal: AbortSignal.timeout(3000) },
    );
    if (!res.ok) return [];
    const json = (await res.json()) as KitsuAnimeListResponse;
    const wanted = new Set(titles.map(normalizeTitleKey));
    const match = (json.data ?? []).find((item) => [item.attributes?.canonicalTitle, item.attributes?.titles?.en, item.attributes?.titles?.en_jp]
      .some((name) => typeof name === 'string' && wanted.has(normalizeTitleKey(name))));
    const id = Number.parseInt(match?.id ?? '', 10);
    if (!match || !Number.isFinite(id)) return [];
    return [{
      kitsuId: id, anilistId: null, malId: null, tmdbSeason: null, media: 'TV',
      episodeCount: match.attributes?.episodeCount ?? null, startDate: match.attributes?.startDate ?? null, endDate: match.attributes?.endDate ?? null,
    }];
  } catch {
    return [];
  }
}

/**
 * Pick the exact Kitsu `(kitsuId, episode)` targets for Stremio addons (`Torrentio`, `StremThru`),
 * supporting both continuous series (One Piece -> kitsu:12:1180) and split-season/split-cour shows.
 */
export function pickKitsuTargetsForEpisode(
  meta: AnimeMetadata,
  params: {
    mediaType: MediaType;
    season?: number;
    episode?: number;
    relativeEpisode?: number;
    absoluteEpisode?: number;
    airDate?: string | null;
    seasonEpisodes?: Array<{ episodeNumber: number; airDate?: string | null }>;
    tmdbSeasons?: number[];
  },
): KitsuTarget[] {
  const entries = meta.kitsuEntries ?? [];
  if (entries.length === 0) return [];

  if (params.mediaType === 'movie') {
    const movieEntry =
      entries.find((e) => e.media === 'MOVIE' && e.kitsuId) ?? entries.find((e) => e.kitsuId);
    return movieEntry?.kitsuId ? [{ kitsuId: movieEntry.kitsuId, episode: 1 }] : [];
  }

  const season = params.season;
  const targets: KitsuTarget[] = [];
  const seen = new Set<string>();
  const addTarget = (kitsuId: number | null, ep?: number) => {
    if (!kitsuId || typeof ep !== 'number' || !Number.isInteger(ep) || ep <= 0) return;
    const key = `${kitsuId}:${ep}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ kitsuId, episode: ep });
  };

  if (typeof season === 'number') {
    // TMDB Season 0 Specials are not sequentially indexed on Kitsu continuous entries (`kitsu:12:33` is main series Ep 33)
    if (season === 0) {
      return [];
    }

    if (typeof params.episode === 'number') {
      const byDate = pickCourByAirDate(entries, { ...params, season, episode: params.episode });
      if (byDate) return [byDate];
    }

    const seasonTvMatches = entries.filter(
      (e) => e.tmdbSeason === season && e.kitsuId !== null && (e.media === 'TV' || e.media === 'ONA'),
    );

    if (seasonTvMatches.length === 1) {
      addTarget(seasonTvMatches[0]!.kitsuId, params.relativeEpisode ?? params.episode);
    } else if (seasonTvMatches.length > 1) {
      const relEp = params.relativeEpisode ?? params.episode ?? 1;
      let offset = 0;
      let matchedCour = false;
      for (const cour of seasonTvMatches) {
        if (cour.episodeCount && cour.episodeCount > 0) {
          if (relEp <= offset + cour.episodeCount) {
            addTarget(cour.kitsuId, relEp - offset);
            matchedCour = true;
            break;
          }
          offset += cour.episodeCount;
        }
      }
      if (!matchedCour) {
        addTarget(seasonTvMatches[seasonTvMatches.length - 1]!.kitsuId, Math.max(1, relEp - offset));
        addTarget(seasonTvMatches[0]!.kitsuId, relEp);
      }
    }

    // Continuous / un-split TV entry (`themoviedb-season: null`, e.g., One Piece / Naruto Shippuden / Conan)
    const continuousMatches = entries.filter(
      (e) => e.tmdbSeason === null && e.media === 'TV' && e.kitsuId !== null,
    );
    for (const cont of continuousMatches) {
      addTarget(cont.kitsuId, params.absoluteEpisode ?? params.episode);
    }
  }

  return targets.slice(0, 2);
}

/**
 * Resolve Romaji / English / alternative titles + ARM/Kitsu mappings via TMDB aliases,
 * AniList GraphQL, and `arm.haglund.dev`, cached in Workers Cache API (`caches.default`).
 */
// Several parts of one playback request ask for the same show at once; share one lookup so the
// Worker doesn't spend its outgoing-request budget (50 on the free plan) on duplicates.
const metadataInFlight = new Map<string, Promise<AnimeMetadata>>();

export function resolveAnimeMetadata(
  params: Parameters<typeof loadAnimeMetadata>[0],
  ctx?: ExecutionContext,
): Promise<AnimeMetadata> {
  const key = `${params.mediaType}:${params.tmdbId}:${normalizeTitleKey(params.title)}`;
  const pending = metadataInFlight.get(key);
  if (pending) return pending;
  const lookup = loadAnimeMetadata(params, ctx).finally(() => metadataInFlight.delete(key));
  metadataInFlight.set(key, lookup);
  return lookup;
}

async function loadAnimeMetadata(
  params: {
    tmdbId: number;
    mediaType: MediaType;
    title: string;
    originalTitle?: string | null;
    alternativeTitles?: string[];
  },
  ctx?: ExecutionContext,
): Promise<AnimeMetadata> {
  const cacheKey = `anime:meta:v3:${params.mediaType}:${params.tmdbId}:${normalizeTitleKey(params.title)}`;
  const cached = await getEdgeCache<AnimeMetadata>(cacheKey);
  if (cached) {
    return cached;
  }

  let romajiTitle: string | null = null;
  let englishTitle: string | null = null;
  let synonyms: string[] = [];
  let anilistId: number | null = null;
  let malId: number | null = null;
  let episodes: number | null = null;

  const queryTitle = [params.title, ...(params.alternativeTitles ?? [])].find((t) =>
    isReadableLatinTitle(t),
  );

  const [anilistResult, armResult] = await Promise.allSettled([
    (async () => {
      if (!queryTitle) return null;
      const graphql = `
        query ($search: String) {
          Media(search: $search, type: ANIME, sort: SEARCH_MATCH) {
            id
            idMal
            episodes
            title { romaji english native }
            synonyms
          }
        }
      `;
      const res = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'Arrflix/1.0',
        },
        signal: AbortSignal.timeout(ANILIST_TIMEOUT_MS),
        body: JSON.stringify({
          query: graphql,
          variables: { search: queryTitle },
        }),
      });
      if (!res.ok) return null;
      return (await res.json()) as AniListResponse;
    })(),
    fetchArmMappings(params.tmdbId),
  ]);

  if (anilistResult.status === 'fulfilled') {
    const media = anilistResult.value?.data?.Media;
    if (media) {
      anilistId = media.id ?? null;
      malId = media.idMal ?? null;
      episodes = media.episodes ?? null;
      romajiTitle = media.title?.romaji?.trim() || null;
      englishTitle = media.title?.english?.trim() || null;
      synonyms = (media.synonyms ?? []).filter((s): s is string => typeof s === 'string');
    }
  }

  // ARM unreachable: fall back to a Kitsu title search, and keep the result only briefly so a
  // passing outage doesn't cost the show its Kitsu-based sources for hours.
  const armFailed = armResult.status !== 'fulfilled' || armResult.value === null;
  const kitsuEntries = !armFailed && armResult.status === 'fulfilled' && armResult.value
    ? armResult.value
    : await kitsuSeriesByTitle([params.title, ...(params.alternativeTitles ?? [])]);
  const primaryKitsu =
    kitsuEntries.find((e) => e.media === 'TV' && e.kitsuId !== null)?.kitsuId ??
    kitsuEntries[0]?.kitsuId ??
    null;

  if (!anilistId) anilistId = kitsuEntries[0]?.anilistId ?? null;
  if (!malId) malId = kitsuEntries[0]?.malId ?? null;

  const searchTitles: string[] = [];
  const seen = new Set<string>();
  addUniqueTitle(searchTitles, seen, params.title);
  addUniqueTitle(searchTitles, seen, romajiTitle);
  addUniqueTitle(searchTitles, seen, englishTitle);
  addUniqueTitle(searchTitles, seen, params.originalTitle);
  for (const alt of params.alternativeTitles ?? []) {
    addUniqueTitle(searchTitles, seen, alt);
  }
  for (const syn of synonyms) {
    addUniqueTitle(searchTitles, seen, syn);
  }
  addUniqueTitle(searchTitles, seen, extractShortAnimeBaseTitle(params.title));

  const metadata: AnimeMetadata = {
    romajiTitle,
    englishTitle,
    synonyms,
    anilistId,
    malId,
    kitsuId: primaryKitsu,
    episodes,
    searchTitles: searchTitles.slice(0, 4),
    kitsuEntries,
  };

  await setEdgeCache(cacheKey, metadata, armFailed ? ANIME_META_RETRY_TTL_SECONDS : ANIME_META_TTL_SECONDS, ctx);
  return metadata;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

function extractXmlTag(block: string, tagName: string): string | null {
  const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = block.match(new RegExp(`<${escapedTag}>([\\s\\S]*?)<\\/${escapedTag}>`, 'i'));
  return match?.[1] ? decodeXmlEntities(match[1]) : null;
}

/**
 * Filter text-search indexer results so clearly wrong single episodes (e.g., `S22E31` or `1179`
 * when looking for `1180`) do not pollute search candidates, while keeping valid batches/ranges.
 */
export function matchesRequestedEpisode(
  releaseTitle: string,
  params: {
    mediaType: MediaType;
    season?: number;
    episode?: number;
    relativeEpisode?: number;
    absoluteEpisode?: number;
    episodeName?: string;
    title?: string;
    allowSpecialPack?: boolean;
    isAnime?: boolean;
  },
): boolean {
  if (params.mediaType !== 'tv') return true;

  if (params.season === 0) {
    return matchesSpecialEpisodeLabel(releaseTitle, {
      episode: params.episode,
      episodeName: params.episodeName,
      showTitle: params.title,
      allowPackMatch: params.allowSpecialPack ?? true,
    });
  }

  const targets = new Set<number>();
  if (typeof params.episode === 'number' && params.episode > 0) targets.add(params.episode);
  if (typeof params.relativeEpisode === 'number' && params.relativeEpisode > 0) {
    targets.add(params.relativeEpisode);
  }
  if (typeof params.absoluteEpisode === 'number' && params.absoluteEpisode > 0) {
    targets.add(params.absoluteEpisode);
  }
  if (targets.size === 0) return true;

  // Strip resolution, codecs, bit-depth, CRC hex tags, audio channels, and years first
  const cleaned = releaseTitle
    .replace(/\[[a-f0-9]{6,8}\]/gi, ' ')
    .replace(/\((?:19|20)\d{2}\)|\b(?:19|20)\d{2}\b/g, ' ')
    .replace(/\b(2160p|1080p|1080i|720p|480p|576p|1920x1080|1280x720|x264|h\.?264|x265|h\.?265|hevc|av1|10bit|8bit|aac\d*(?:\.\d)?|ddp?\d*(?:\.\d)?|ac3|eac3|\d\.\d)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Check explicit batch ranges like "1169-1180" or "01~24"
  for (const rangeMatch of cleaned.matchAll(/(?:^|[\s._\[(-])(\d{1,4})\s*[-~–]\s*(\d{1,4})(?=$|[\s._\])-])/g)) {
    const start = Number.parseInt(rangeMatch[1]!, 10);
    const end = Number.parseInt(rangeMatch[2]!, 10);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      for (const t of targets) {
        if (t >= start && t <= end) return true;
      }
      // Range exists (and none of our target numbers sit inside it) -> wrong cour/range batch
      return false;
    }
  }

  // Check explicit episode markers (`SxxEyy`, `EP1180`, `- 1180`, trailing/delimited number)
  for (const t of targets) {
    const tStr = String(t);
    const tPatterns = [
      new RegExp(`s\\d{1,2}[\\s._-]*e0*${tStr}(?!\\d)`, 'i'),
      new RegExp(`(?:^|[\\s._\\[(-])(?:ep?|episode)[\\s._-]*0*${tStr}(?!\\d)`, 'i'),
      new RegExp(`(?:^|[\\s._-])0*${tStr}(?:v\\d+)?(?=[\\s._\\[(-]|$)`, 'i'),
    ];
    if (tPatterns.some((re) => re.test(cleaned))) {
      return true;
    }
  }

  // Allow explicit whole-season / complete packs when no conflicting single episode number is present
  const hasExplicitSingleEpisode =
    /\bs\d{1,2}[\s._-]*e\d{1,4}\b/i.test(cleaned) ||
    /(?:^|[\s._\[(-])(?:ep|episode)[\s._-]*\d{1,4}\b/i.test(cleaned) ||
    /\s-\s*\d{1,4}(?:v\d+)?(?=\s|$|[\[(])/i.test(cleaned);

  if (hasExplicitSingleEpisode) {
    return false;
  }

  return /\b(complete|batch|collection|season\s*\d+|s\d{1,2}(?:-\d{1,2})?)\b/i.test(cleaned);
}

/** Parse Nyaa.si RSS XML search responses into normalized torrent candidates. */
export function parseNyaaRssXml(xml: string): RawCandidateSource[] {
  const items: RawCandidateSource[] = [];
  const itemMatches = xml.matchAll(/<item>([\s\S]*?)<\/item>/gi);

  for (const match of itemMatches) {
    const block = match[1]!;
    const title = extractXmlTag(block, 'title');
    const rawHash = extractXmlTag(block, 'nyaa:infoHash');
    const hash = normalizeHash(rawHash);
    if (!title || !hash) {
      continue;
    }

    const seedersRaw = extractXmlTag(block, 'nyaa:seeders');
    const seeders = seedersRaw ? Math.max(0, Number.parseInt(seedersRaw, 10) || 0) : 0;
    const sizeBytes = parseSizeToBytes(extractXmlTag(block, 'nyaa:size'));

    items.push({
      id: `nyaa_${hash}`,
      provider: 'nyaa',
      sourceType: 'torrent',
      title,
      infoHash: hash,
      magnetOrLink: null,
      fileId: null,
      fileName: null,
      sizeBytes,
      cached: false,
      seeders,
    });
  }

  return items;
}

/** Parse TokyoTosho RSS XML search responses (extracting magnet & size from description). */
export function parseTokyoToshoRssXml(xml: string): RawCandidateSource[] {
  const items: RawCandidateSource[] = [];
  const itemMatches = xml.matchAll(/<item>([\s\S]*?)<\/item>/gi);

  for (const match of itemMatches) {
    const block = match[1]!;
    const title = extractXmlTag(block, 'title');
    const description = extractXmlTag(block, 'description') ?? '';
    const link = extractXmlTag(block, 'link') ?? '';
    if (!title) continue;

    const magnetMatch = `${description} ${link}`.match(/magnet:\?xt=urn:btih:[^"'\s<>]+/i);
    const magnet = magnetMatch?.[0] ?? null;
    const infoHash = extractHashFromMagnet(magnet);
    if (!infoHash) continue;

    const sizeMatch = description.match(/Size:\s*([\d.]+\s*(?:TiB|GiB|MiB|KiB|TB|GB|MB|KB))/i);
    const sizeBytes = parseSizeToBytes(sizeMatch?.[1]);

    items.push({
      id: `tt_${infoHash}`,
      provider: 'tokyotosho',
      sourceType: 'torrent',
      title,
      infoHash,
      magnetOrLink: magnet,
      fileId: null,
      fileName: null,
      sizeBytes,
      cached: false,
      seeders: 15, // TokyoTosho RSS omits live seeder counts; TorBox checkcached + ranker score it cleanly
    });
  }

  return items;
}

function buildAnimeSearchQueryStrings(params: {
  mediaType: MediaType;
  searchTitles: string[];
  season?: number;
  episode?: number;
  relativeEpisode?: number;
  absoluteEpisode?: number;
  episodeName?: string;
  isRolling?: boolean;
}): string[] {
  const titles = params.searchTitles.filter(isReadableLatinTitle);
  if (titles.length === 0) return [];

  const primary = titles[0]!;
  const altRomaji = titles.find((t) => normalizeTitleKey(t) !== normalizeTitleKey(primary)) ?? null;
  const queryStrings: string[] = [];
  const seenQueries = new Set<string>();
  const pushQuery = (q: string) => {
    const normalized = q.replace(/\s+/g, ' ').trim();
    if (!normalized || seenQueries.has(normalized.toLowerCase())) return;
    seenQueries.add(normalized.toLowerCase());
    queryStrings.push(normalized);
  };

  if (params.mediaType === 'tv' && params.season === 0 && typeof params.episode === 'number') {
    const ePad = String(params.episode).padStart(2, '0');
    for (const specialQuery of extractSpecialSearchQueries(primary, params.episodeName)) {
      pushQuery(specialQuery);
    }
    pushQuery(`${primary} S00E${ePad}`);
    pushQuery(`${altRomaji || primary} Special ${ePad}`);
  } else if (params.mediaType === 'tv' && typeof params.season === 'number' && typeof params.episode === 'number') {
    const abs = params.absoluteEpisode ?? params.episode;
    const absToken = abs >= 100 ? String(abs) : String(abs).padStart(2, '0');
    const rel = params.relativeEpisode ?? params.episode;
    const sPad = String(params.season).padStart(2, '0');
    const ePad = String(rel).padStart(2, '0');

    // 1. Primary/Romaji title + exact episode number (handles "One Piece 1180", "Vinland Saga 29", etc.)
    pushQuery(`${altRomaji || primary} ${absToken}`);

    if (params.isRolling) {
      // Long-running rolling series on TMDB: release groups tag "S01E1180" or Romaji + 1180, never "S22E1180"
      pushQuery(`${primary} S01E${absToken}`);
      pushQuery(`${primary} ${absToken}`);
    } else if (params.season > 1) {
      pushQuery(`${primary} S${sPad}E${ePad}`);
      pushQuery(`${altRomaji || primary} S${sPad}`);
    } else if (altRomaji) {
      pushQuery(`${primary} ${absToken}`);
    } else {
      pushQuery(`${primary} Batch`);
    }
  } else {
    pushQuery(primary);
    if (altRomaji) pushQuery(altRomaji);
  }

  return queryStrings.slice(0, 3);
}

/** Query Nyaa RSS using repaired rolling/relative episode queries and strict episode relevance filtering. */
export async function queryNyaaAnime(params: {
  mediaType: MediaType;
  searchTitles: string[];
  season?: number;
  episode?: number;
  relativeEpisode?: number;
  absoluteEpisode?: number;
  episodeName?: string;
  title?: string;
  isRolling?: boolean;
}): Promise<RawCandidateSource[]> {
  const queries = buildAnimeSearchQueryStrings(params);
  if (queries.length === 0) return [];

  const responses = await Promise.allSettled(
    queries.map(async (q) => {
      const url = `https://nyaa.si/?page=rss&c=1_2&f=0&s=seeders&o=desc&q=${encodeURIComponent(q)}`;
      const res = await fetch(url, {
        headers: {
          Accept: 'application/rss+xml, application/xml, text/xml',
          'User-Agent': 'Arrflix/1.0',
        },
        signal: AbortSignal.timeout(ANIME_INDEXER_TIMEOUT_MS),
      });
      if (!res.ok) return [] as RawCandidateSource[];
      const xml = await res.text();
      return parseNyaaRssXml(xml);
    }),
  );

  const combined: RawCandidateSource[] = [];
  for (const r of responses) {
    if (r.status === 'fulfilled') {
      const relevant = r.value.filter((item) =>
        matchesRequestedEpisode(item.title, { ...params, isAnime: true }),
      );
      combined.push(...relevant.slice(0, 20));
    }
  }
  return combined;
}

/** Query SubsPlease JSON API (reliable on Cloudflare Workers, direct magnets with Base32->Hex hashes). */
export async function querySubsPleaseAnime(params: {
  mediaType: MediaType;
  searchTitles: string[];
  season?: number;
  episode?: number;
  relativeEpisode?: number;
  absoluteEpisode?: number;
  episodeName?: string;
  title?: string;
}): Promise<RawCandidateSource[]> {
  if (params.mediaType !== 'tv') return [];
  const primary = params.searchTitles.find(isReadableLatinTitle);
  if (!primary) return [];

  let query = primary;
  if (params.season === 0) {
    const specialQuery = extractSpecialSearchQueries(primary, params.episodeName)[0];
    if (!specialQuery) return [];
    query = specialQuery;
  } else {
    const targetEp = params.absoluteEpisode ?? params.episode;
    const epStr = typeof targetEp === 'number' ? String(targetEp).padStart(2, '0') : '';
    query = epStr ? `${primary} ${epStr}` : primary;
  }

  try {
    const url = `https://subsplease.org/api/?f=search&tz=UTC&s=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'Arrflix/1.0' },
      signal: AbortSignal.timeout(ANIME_INDEXER_TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const payload = (await res.json()) as Record<string, SubsPleaseSearchEntry>;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];

    const out: RawCandidateSource[] = [];
    for (const [releaseName, entry] of Object.entries(payload)) {
      if (!entry || typeof entry !== 'object') continue;
      const label = entry.show && entry.episode ? `[SubsPlease] ${entry.show} - ${entry.episode}` : releaseName;
      if (!matchesRequestedEpisode(label, { ...params, isAnime: true })) continue;

      for (const dl of entry.downloads ?? []) {
        const resLabel = dl.res ? `${dl.res}p` : '1080p';
        const infoHash = extractHashFromMagnet(dl.magnet);
        if (!infoHash) continue;
        out.push({
          id: `sp_${infoHash}`,
          provider: 'subsplease',
          sourceType: 'torrent',
          title: `${label} (${resLabel})`,
          infoHash,
          magnetOrLink: dl.magnet ?? null,
          fileId: null,
          fileName: null,
          sizeBytes: 0,
          cached: false,
          seeders: resLabel === '1080p' ? 90 : 45,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Query TokyoTosho RSS XML search feed (mirrors Nyaa/fansub releases cleanly via magnet links). */
export async function queryTokyoToshoRss(params: {
  mediaType: MediaType;
  searchTitles: string[];
  season?: number;
  episode?: number;
  relativeEpisode?: number;
  absoluteEpisode?: number;
  episodeName?: string;
  title?: string;
}): Promise<RawCandidateSource[]> {
  const primary = params.searchTitles.find(isReadableLatinTitle);
  if (!primary) return [];

  let q = primary;
  if (params.mediaType === 'tv' && params.season === 0 && typeof params.episode === 'number') {
    q = extractSpecialSearchQueries(primary, params.episodeName)[0] ?? `${primary} S00E${String(params.episode).padStart(2, '0')}`;
  } else {
    const targetEp = params.absoluteEpisode ?? params.episode;
    if (params.mediaType === 'tv' && typeof targetEp === 'number') {
      q = `${primary} ${targetEp >= 100 ? targetEp : String(targetEp).padStart(2, '0')}`;
    }
  }

  try {
    const url = `https://www.tokyotosho.info/rss.php?terms=${encodeURIComponent(q)}`;
    const res = await fetch(url, {
      headers: { Accept: 'application/rss+xml, application/xml, text/xml', 'User-Agent': 'Arrflix/1.0' },
      signal: AbortSignal.timeout(ANIME_INDEXER_TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const xml = await res.text();
    return parseTokyoToshoRssXml(xml)
      .filter((item) => matchesRequestedEpisode(item.title, { ...params, isAnime: true }))
      .slice(0, 20);
  } catch {
    return [];
  }
}

/** Query Knaben JSON search API (fast multi-tracker index covering Anime + Movies + TV). */
export async function queryKnabenApi(params: {
  mediaType: MediaType;
  searchTitles: string[];
  season?: number;
  episode?: number;
  relativeEpisode?: number;
  absoluteEpisode?: number;
  episodeName?: string;
  title?: string;
  isAnime?: boolean;
}): Promise<RawCandidateSource[]> {
  const primary = params.searchTitles.find(isReadableLatinTitle);
  if (!primary) return [];

  let query = primary;
  if (params.mediaType === 'tv' && typeof params.episode === 'number') {
    if (params.season === 0) {
      query =
        extractSpecialSearchQueries(primary, params.episodeName)[0] ??
        `${primary} S00E${String(params.episode).padStart(2, '0')}`;
    } else if (params.isAnime) {
      const targetEp = params.absoluteEpisode ?? params.episode;
      query = `${primary} ${targetEp >= 100 ? targetEp : String(targetEp).padStart(2, '0')}`;
    } else if (typeof params.season === 'number') {
      query = `${primary} S${String(params.season).padStart(2, '0')}E${String(params.episode).padStart(2, '0')}`;
    }
  }

  try {
    const body: Record<string, unknown> = {
      query,
      size: 20,
      order_by: 'seeders',
      order_direction: 'desc',
      hide_unsafe: true,
    };
    if (params.isAnime) {
      body.categories = [6000000];
    }

    const res = await fetch('https://api.knaben.org/v1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Arrflix/1.0' },
      signal: AbortSignal.timeout(ANIME_INDEXER_TIMEOUT_MS),
      body: JSON.stringify(body),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as KnabenResponse;
    const out: RawCandidateSource[] = [];

    for (const hit of json.hits ?? []) {
      const title = hit.title?.trim();
      const infoHash =
        normalizeHash(hit.id) ||
        normalizeHash(hit.hash) ||
        extractHashFromMagnet(hit.magnetUrl);
      if (!title || !infoHash) continue;
      if (!matchesRequestedEpisode(title, params)) continue;

      out.push({
        id: `knaben_${infoHash}`,
        provider: 'knaben',
        sourceType: 'torrent',
        title,
        infoHash,
        magnetOrLink: hit.magnetUrl ?? null,
        fileId: null,
        fileName: null,
        sizeBytes: Number(hit.bytes || 0),
        cached: false,
        seeders: Math.max(0, Number(hit.seeders || 0)),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Query Torrents-CSV public JSON index for anime and niche/older shows. */
export async function queryTorrentsCsvApi(params: {
  mediaType: MediaType;
  searchTitles: string[];
  season?: number;
  episode?: number;
  relativeEpisode?: number;
  absoluteEpisode?: number;
  episodeName?: string;
  title?: string;
  isAnime?: boolean;
}): Promise<RawCandidateSource[]> {
  const primary = params.searchTitles.find(isReadableLatinTitle);
  if (!primary) return [];

  let query = primary;
  if (params.mediaType === 'tv' && typeof params.episode === 'number') {
    if (params.season === 0) {
      query =
        extractSpecialSearchQueries(primary, params.episodeName)[0] ??
        `${primary} S00E${String(params.episode).padStart(2, '0')}`;
    } else if (params.isAnime) {
      const targetEp = params.absoluteEpisode ?? params.episode;
      query = `${primary} ${targetEp >= 100 ? targetEp : String(targetEp).padStart(2, '0')}`;
    } else if (typeof params.season === 'number') {
      query = `${primary} S${String(params.season).padStart(2, '0')}E${String(params.episode).padStart(2, '0')}`;
    }
  }

  try {
    const url = `https://torrents-csv.com/service/search?q=${encodeURIComponent(query)}&size=15`;
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'Arrflix/1.0' },
      signal: AbortSignal.timeout(ANIME_INDEXER_TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as TorrentsCsvResponse;

    const out: RawCandidateSource[] = [];
    for (const row of json.torrents ?? []) {
      const title = row.name?.trim();
      const infoHash = normalizeHash(row.infohash);
      if (!title || !infoHash) continue;
      if (!matchesRequestedEpisode(title, params)) continue;

      out.push({
        id: `tcsv_${infoHash}`,
        provider: 'torrentscsv',
        sourceType: 'torrent',
        title,
        infoHash,
        magnetOrLink: null,
        fileId: null,
        fileName: null,
        sizeBytes: Number(row.size_bytes || 0),
        cached: false,
        seeders: Math.max(0, Number(row.seeders || 0)),
      });
    }
    return out;
  } catch {
    return [];
  }
}
