import type {
  CastMember,
  CatalogResponse,
  CatalogRow,
  EpisodeItem,
  Genre,
  MediaDetails,
  MediaItem,
  MediaType,
  SearchResponse,
  SeasonDetails,
  SeasonSummary,
  VideoItem,
} from '@arrflix/shared';
import type { AppBindings } from '../types';
import { getEdgeCache, setEdgeCache } from './edgeCache';

const TMDB_LIST_TTL_SECONDS = 1800; // 30 minutes
const TMDB_DETAIL_TTL_SECONDS = 21600; // 6 hours
const TMDB_SEARCH_TTL_SECONDS = 600; // 10 minutes
const TMDB_KIDS_RATING_TTL_SECONDS = 86400; // 24 hours
const MAX_UNCACHED_RATING_LOOKUPS = 28;

const ALLOWED_US_KIDS_MOVIE_RATINGS = new Set([
  'G',
  'PG',
  'TV-Y',
  'TV-Y7',
  'TV-Y7-FV',
  'TV-G',
  'TV-PG',
]);

const ALLOWED_US_KIDS_TV_RATINGS = new Set([
  'TV-Y',
  'TV-Y7',
  'TV-Y7-FV',
  'TV-G',
  'TV-PG',
  'G',
  'PG',
]);

const FALLBACK_KIDS_RATINGS: ReadonlyArray<{
  country: string;
  movie: ReadonlySet<string>;
  tv: ReadonlySet<string>;
}> = [
  { country: 'GB', movie: new Set(['U', 'PG']), tv: new Set(['U', 'PG', '0', '7']) },
  {
    country: 'CA',
    movie: new Set(['G', 'PG', 'C', 'C8']),
    tv: new Set(['G', 'PG', 'C', 'C8', 'TV-Y', 'TV-Y7', 'TV-Y7-FV', 'TV-G', 'TV-PG']),
  },
  { country: 'AU', movie: new Set(['G', 'PG']), tv: new Set(['G', 'PG', 'C', 'P']) },
];

export class KidsRestrictedError extends Error {
  constructor(message = 'This title is restricted on Kids profiles.') {
    super(message);
    this.name = 'KidsRestrictedError';
  }
}

interface TmdbRawMedia {
  id: number;
  media_type?: string;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  release_date?: string | null;
  first_air_date?: string | null;
  vote_average?: number;
  vote_count?: number;
  popularity?: number;
  genre_ids?: number[];
  genres?: Genre[];
  original_language?: string;
  adult?: boolean;
}

interface TmdbListEnvelope {
  page?: number;
  total_pages?: number;
  total_results?: number;
  results?: TmdbRawMedia[];
}

interface TmdbRawDetails extends TmdbRawMedia {
  tagline?: string | null;
  runtime?: number | null;
  episode_run_time?: number[];
  status?: string;
  number_of_seasons?: number;
  number_of_episodes?: number;
  imdb_id?: string | null;
  external_ids?: { imdb_id?: string | null };
  seasons?: Array<{
    id: number;
    season_number: number;
    name: string;
    overview: string;
    poster_path: string | null;
    episode_count: number;
    air_date: string | null;
  }>;
  credits?: {
    cast?: Array<{
      id: number;
      name: string;
      character?: string;
      profile_path?: string | null;
    }>;
  };
  videos?: {
    results?: Array<{
      id: string;
      key: string;
      name: string;
      site: string;
      type: string;
      official?: boolean;
    }>;
  };
  recommendations?: TmdbListEnvelope;
  release_dates?: {
    results?: Array<{
      iso_3166_1: string;
      release_dates?: Array<{ certification?: string }>;
    }>;
  };
  content_ratings?: {
    results?: Array<{
      iso_3166_1: string;
      rating?: string;
    }>;
  };
  alternative_titles?: {
    titles?: Array<{ title?: string; iso_3166_1?: string }>;
    results?: Array<{ title?: string; iso_3166_1?: string }>;
  };
}

interface TmdbRawSeason {
  id: number;
  season_number: number;
  name: string;
  overview?: string;
  episodes?: Array<{
    id: number;
    episode_number: number;
    season_number: number;
    name: string;
    overview?: string;
    still_path?: string | null;
    runtime?: number | null;
    air_date?: string | null;
    vote_average?: number;
  }>;
}

/** Detect anime based on TMDB Animation genre (16) and Japanese original language. */
export function detectIsAnime(genreIds: number[], originalLanguage: string): boolean {
  return genreIds.includes(16) && originalLanguage.toLowerCase() === 'ja';
}

function mapRawMedia(raw: TmdbRawMedia, forcedMediaType?: MediaType): MediaItem {
  const mediaType: MediaType =
    forcedMediaType ?? (raw.media_type === 'tv' || (!raw.title && Boolean(raw.name)) ? 'tv' : 'movie');
  const genreIds = raw.genre_ids ?? raw.genres?.map((g) => g.id) ?? [];
  const originalLanguage = raw.original_language || 'en';

  return {
    id: raw.id,
    mediaType,
    title: raw.title || raw.name || 'Untitled',
    originalTitle: raw.original_title || raw.original_name,
    overview: raw.overview || '',
    posterPath: raw.poster_path ?? null,
    backdropPath: raw.backdrop_path ?? null,
    releaseDate: raw.release_date || raw.first_air_date || null,
    voteAverage: Number(raw.vote_average ?? 0),
    voteCount: raw.vote_count,
    popularity: raw.popularity,
    genreIds,
    originalLanguage,
    adult: Boolean(raw.adult),
    isAnime: detectIsAnime(genreIds, originalLanguage),
  };
}

function normalizeRating(value?: string | null): string | null {
  const trimmed = value?.trim().toUpperCase();
  return trimmed ? trimmed : null;
}

function detailsAppendFor(mediaType: MediaType): string {
  return mediaType === 'movie'
    ? 'credits,videos,recommendations,external_ids,release_dates,alternative_titles'
    : 'credits,videos,recommendations,external_ids,content_ratings,alternative_titles';
}

function getCountryRatings(raw: TmdbRawDetails, mediaType: MediaType, country: string): string[] {
  if (mediaType === 'movie') {
    const entry = raw.release_dates?.results?.find((r) => r.iso_3166_1?.toUpperCase() === country);
    return (entry?.release_dates ?? [])
      .map((d) => normalizeRating(d.certification))
      .filter((c): c is string => Boolean(c));
  }
  return (raw.content_ratings?.results ?? [])
    .filter((r) => r.iso_3166_1?.toUpperCase() === country)
    .map((r) => normalizeRating(r.rating))
    .filter((r): r is string => Boolean(r));
}

/** Evaluate whether raw TMDB details strictly qualify under Kids content-rating limits (<= PG / TV-PG). */
export function evaluateRawDetailsKidSafe(
  raw: TmdbRawDetails,
  mediaType: MediaType,
): { safe: boolean; rating: string | null } {
  const displayRating = extractContentRating(raw, mediaType);
  if (raw.adult) {
    return { safe: false, rating: displayRating };
  }

  const usRatings = getCountryRatings(raw, mediaType, 'US');
  if (usRatings.length > 0) {
    const allowed = mediaType === 'movie' ? ALLOWED_US_KIDS_MOVIE_RATINGS : ALLOWED_US_KIDS_TV_RATINGS;
    return {
      safe: usRatings.every((cert) => allowed.has(cert)),
      rating: displayRating ?? usRatings[0]!,
    };
  }

  for (const fallback of FALLBACK_KIDS_RATINGS) {
    const ratings = getCountryRatings(raw, mediaType, fallback.country);
    if (ratings.length > 0) {
      const allowed = mediaType === 'movie' ? fallback.movie : fallback.tv;
      return {
        safe: ratings.every((cert) => allowed.has(cert)),
        rating: displayRating ?? ratings[0]!,
      };
    }
  }

  return { safe: false, rating: displayRating };
}

function extractContentRating(raw: TmdbRawDetails, mediaType: MediaType): string | null {
  const usRatings = getCountryRatings(raw, mediaType, 'US');
  if (usRatings.length > 0) {
    return usRatings[0]!;
  }
  for (const fallback of FALLBACK_KIDS_RATINGS) {
    const ratings = getCountryRatings(raw, mediaType, fallback.country);
    if (ratings.length > 0) {
      return ratings[0]!;
    }
  }
  return null;
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function tomorrowIso(): string {
  return new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
}

/** Not out yet: a movie before its release date, or a series before its first episode airs. */
export function isUpcomingItem(item: Pick<MediaItem, 'releaseDate'>, today = todayIso()): boolean {
  return Boolean(item.releaseDate && /^\d{4}-\d{2}-\d{2}/.test(item.releaseDate) && item.releaseDate.slice(0, 10) > today);
}

async function fetchUpcomingItems(env: AppBindings, tmdbPath: string, mediaType: MediaType, ctx?: ExecutionContext): Promise<MediaItem[]> {
  try {
    const row = await fetchRow(env, 'upcoming', 'Coming Soon', tmdbPath, mediaType, false, ctx, false);
    return row.items.filter((item) => item.posterPath);
  } catch {
    return [];
  }
}

/**
 * Titles that aren't out yet can't be played, so they're taken out of the regular rows (and the
 * featured spot) and shown together in a "Coming Soon" row, most anticipated first.
 */
export function withComingSoon(rows: CatalogRow[], extraUpcoming: MediaItem[][], today = todayIso()): CatalogResponse {
  const upcoming = new Map<string, MediaItem>();
  const released = rows.map((row) => ({
    ...row,
    items: row.items.filter((item) => {
      if (!isUpcomingItem(item, today)) return true;
      upcoming.set(`${item.mediaType}:${item.id}`, item);
      return false;
    }),
  })).filter((row) => row.items.length > 0);
  for (const item of extraUpcoming.flat()) {
    if (isUpcomingItem(item, today)) upcoming.set(`${item.mediaType}:${item.id}`, item);
  }
  // Most anticipated first; TMDB's upcoming lists are full of tiny releases with no audience yet.
  const soon = [...upcoming.values()]
    .filter((item) => item.posterPath)
    .sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0))
    .slice(0, 40);
  const outRows = soon.length > 0
    ? [...released.slice(0, 1), { id: 'coming-soon', title: 'Coming Soon', items: soon }, ...released.slice(1)]
    : released;
  return {
    hero: pickBestHero(released[0]?.items ?? []) ?? pickBestHero(released.flatMap((row) => row.items)),
    rows: outRows,
  };
}

function pickBestHero(items: MediaItem[]): MediaItem | null {
  return items.find((item) => Boolean(item.backdropPath && item.overview)) ?? items[0] ?? null;
}

interface KidsRatingLookupContext {
  inFlight: Map<string, Promise<boolean>>;
  uncachedRemaining: number;
  ctx?: ExecutionContext;
}

async function checkTitleKidSafeWithContext(
  env: AppBindings,
  mediaType: MediaType,
  tmdbId: number,
  context: KidsRatingLookupContext,
): Promise<boolean> {
  const key = `${mediaType}:${tmdbId}`;
  const existing = context.inFlight.get(key);
  if (existing) {
    return existing;
  }

  const lookup = (async () => {
    const ratingCacheKey = `tmdb:kids-safe:v1:${mediaType}:${tmdbId}`;
    const cachedVerdict = await getEdgeCache<{ safe: boolean }>(ratingCacheKey);
    if (cachedVerdict !== null && typeof cachedVerdict.safe === 'boolean') {
      return cachedVerdict.safe;
    }

    const detailPath = `/${mediaType}/${tmdbId}?append_to_response=${detailsAppendFor(mediaType)}`;
    const detailCacheKey = `tmdb:v1:${detailPath}`;
    let raw = await getEdgeCache<TmdbRawDetails>(detailCacheKey);

    if (!raw) {
      if (context.uncachedRemaining <= 0) {
        return false;
      }
      context.uncachedRemaining -= 1;
      try {
        raw = await fetchTmdbJson<TmdbRawDetails>(
          env,
          detailPath,
          TMDB_DETAIL_TTL_SECONDS,
          '',
          context.ctx,
        );
      } catch {
        return false;
      }
    }

    const { safe } = evaluateRawDetailsKidSafe(raw, mediaType);
    await setEdgeCache(ratingCacheKey, { safe }, TMDB_KIDS_RATING_TTL_SECONDS, context.ctx);
    return safe;
  })();

  context.inFlight.set(key, lookup);
  return lookup;
}

/** Determine whether a TMDB movie or TV show meets Kids content-rating limits (`<= PG` / `<= TV-PG`). */
export function isTitleKidSafe(
  env: AppBindings,
  mediaType: MediaType,
  tmdbId: number,
  ctx?: ExecutionContext,
): Promise<boolean> {
  return checkTitleKidSafeWithContext(env, mediaType, tmdbId, {
    inFlight: new Map(),
    uncachedRemaining: 1,
    ctx,
  });
}

/** Filter a list of titled references to only items verified kid-safe (`<= PG` / `<= TV-PG`). */
export async function filterKidSafeItems<T extends { id: number; mediaType: MediaType }>(
  env: AppBindings,
  items: T[],
  context: KidsRatingLookupContext = {
    inFlight: new Map(),
    uncachedRemaining: MAX_UNCACHED_RATING_LOOKUPS,
  },
): Promise<T[]> {
  if (items.length === 0) return [];
  const verdicts = await Promise.all(
    items.map((item) => checkTitleKidSafeWithContext(env, item.mediaType, item.id, context)),
  );
  return items.filter((_, idx) => verdicts[idx]);
}

/** Fetch JSON from TMDB with Workers Cache API (`caches.default`) caching (supports v3 API keys and v4 Bearer tokens). */
export async function fetchTmdbJson<T>(
  env: AppBindings,
  path: string,
  ttlSeconds: number,
  cacheSuffix = '',
  ctx?: ExecutionContext,
  useCache = true,
): Promise<T> {
  const apiKey = env.TMDB_API_KEY?.trim();
  if (!apiKey || apiKey.startsWith('your_')) {
    throw new Error('TMDB_API_KEY is not configured');
  }

  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const cacheKey = `tmdb:v1:${normalizedPath}${cacheSuffix}`;
  const cached = useCache ? await getEdgeCache<T>(cacheKey) : null;
  if (cached) {
    return cached;
  }

  const baseUrl = (env.TMDB_BASE_URL || 'https://api.themoviedb.org/3').replace(/\/+$/, '');
  const url = new URL(`${baseUrl}${normalizedPath}`);
  const headers: Record<string, string> = { Accept: 'application/json' };

  // Support both TMDB v4 JWT Read Access Tokens and classic v3 API keys
  if (apiKey.length > 40 || apiKey.startsWith('eyJ')) {
    headers.Authorization = `Bearer ${apiKey}`;
  } else {
    url.searchParams.set('api_key', apiKey);
  }

  const response = await fetch(url.toString(), {
    headers,
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    throw new Error(`TMDB request failed (${response.status}) for ${normalizedPath}`);
  }

  const data = (await response.json()) as T;
  if (useCache) await setEdgeCache(cacheKey, data, ttlSeconds, ctx);
  return data;
}

async function fetchRow(
  env: AppBindings,
  id: string,
  title: string,
  tmdbPath: string,
  forcedMediaType?: MediaType,
  kidsSafe = false,
  ctx?: ExecutionContext,
  useCache = true,
): Promise<CatalogRow> {
  const separator = tmdbPath.includes('?') ? '&' : '?';
  const hasExplicitCertification =
    tmdbPath.includes('certification_country=') && tmdbPath.includes('certification=');
  const safePath =
    kidsSafe && tmdbPath.startsWith('/discover/movie') && !hasExplicitCertification
      ? `${tmdbPath}${separator}include_adult=false&certification_country=US&certification=G|PG`
      : tmdbPath.includes('include_adult=')
        ? tmdbPath
        : `${tmdbPath}${separator}include_adult=false`;
  const envelope = await fetchTmdbJson<TmdbListEnvelope>(
    env,
    safePath,
    TMDB_LIST_TTL_SECONDS,
    '',
    ctx,
    useCache,
  );
  const items = (envelope.results ?? [])
    .filter((item) => item.media_type !== 'person' && !item.adult)
    .map((item) => mapRawMedia(item, forcedMediaType));

  return { id, title, items };
}

/** Fetch several catalog rows in parallel; a row that fails to load is left out instead of failing the page. */
async function fetchRows(
  env: AppBindings,
  specs: Array<[id: string, title: string, tmdbPath: string, mediaType?: MediaType]>,
  ctx?: ExecutionContext,
): Promise<CatalogRow[]> {
  const settled = await Promise.allSettled(
    // Whole catalog pages are cached instead (see cachedCatalog), which keeps a cold page load
    // well under the Workers subrequest limit.
    specs.map(([id, title, path, mediaType]) => fetchRow(env, id, title, path, mediaType, false, ctx, false)),
  );
  return settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
}

function yearsAgoIso(years: number): string {
  return new Date(Date.now() - years * 365 * 86_400_000).toISOString().slice(0, 10);
}

function weekAheadIso(): string {
  return new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
}

/** Start of the "new releases" window: three months back. */
function recentFrom(): string {
  return new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
}

interface CatalogRowSpec {
  id: string;
  title: string;
  tmdbPath: string;
  forcedMediaType?: MediaType;
  verifyKidsRatings?: boolean;
}

async function buildKidsSafeCatalog(
  env: AppBindings,
  tab: 'home' | 'anime' | 'movies' | 'tv',
  specs: CatalogRowSpec[],
  ctx?: ExecutionContext,
): Promise<CatalogResponse> {
  const cacheKey = `tmdb:catalog:kids:v2:${tab}`;
  const cached = await getEdgeCache<CatalogResponse>(cacheKey);
  if (cached) {
    return cached;
  }

  const rawRows = await Promise.all(
    specs.map((spec) =>
      fetchRow(env, spec.id, spec.title, spec.tmdbPath, spec.forcedMediaType, true, ctx),
    ),
  );

  // Interleave candidates across TV/anime rows that need per-title rating verification so
  // every row gets populated cleanly within a bounded subrequest budget on cold caches.
  const verifyRowIndices = specs
    .map((spec, idx) => (spec.verifyKidsRatings ? idx : -1))
    .filter((idx) => idx >= 0);

  if (verifyRowIndices.length > 0) {
    const context: KidsRatingLookupContext = {
      inFlight: new Map(),
      uncachedRemaining: MAX_UNCACHED_RATING_LOOKUPS,
      ctx,
    };

    const maxLen = Math.max(...verifyRowIndices.map((idx) => rawRows[idx]!.items.length), 0);
    const orderedCandidates: MediaItem[] = [];
    for (let pos = 0; pos < maxLen; pos += 1) {
      for (const rowIdx of verifyRowIndices) {
        const item = rawRows[rowIdx]!.items[pos];
        if (item) orderedCandidates.push(item);
      }
    }

    const verdicts = new Map<string, boolean>();
    const CONCURRENCY = 6;
    for (let i = 0; i < orderedCandidates.length; i += CONCURRENCY) {
      const batch = orderedCandidates.slice(i, i + CONCURRENCY);
      const batchResults = await Promise.all(
        batch.map(async (item) => ({
          key: `${item.mediaType}:${item.id}`,
          safe: await checkTitleKidSafeWithContext(env, item.mediaType, item.id, context),
        })),
      );
      for (const res of batchResults) {
        verdicts.set(res.key, res.safe);
      }
    }

    for (const rowIdx of verifyRowIndices) {
      const row = rawRows[rowIdx]!;
      row.items = row.items.filter((item) => verdicts.get(`${item.mediaType}:${item.id}`) === true);
    }
  }

  const response = withComingSoon(rawRows, []);
  const rows = response.rows;

  if (rows.length > 0) {
    await setEdgeCache(cacheKey, response, TMDB_LIST_TTL_SECONDS, ctx);
  }

  return response;
}

async function buildHomeCatalog(
  env: AppBindings,
  kidsSafe = false,
  ctx?: ExecutionContext,
): Promise<CatalogResponse> {
  if (kidsSafe) {
    return buildKidsSafeCatalog(env, 'home', [
      {
        id: 'trending',
        title: 'Trending for Kids',
        tmdbPath: '/discover/movie?with_genres=10751,16&without_genres=27,53,80&sort_by=popularity.desc',
        forcedMediaType: 'movie',
      },
      {
        id: 'popular-movies',
        title: 'Popular Family Movies',
        tmdbPath: '/discover/movie?without_genres=27,53,80&sort_by=popularity.desc',
        forcedMediaType: 'movie',
      },
      {
        id: 'top-tv',
        title: 'Popular Kids Shows',
        tmdbPath: '/discover/tv?with_genres=10762&without_genres=80,10768&sort_by=popularity.desc',
        forcedMediaType: 'tv',
        verifyKidsRatings: true,
      },
      {
        id: 'anime-hits',
        title: 'All-Ages Anime',
        tmdbPath: '/discover/tv?with_genres=16&with_original_language=ja&without_genres=80,10768&sort_by=popularity.desc',
        forcedMediaType: 'tv',
        verifyKidsRatings: true,
      },
      {
        id: 'kids-adventure',
        title: 'Adventure & Sci-Fi',
        tmdbPath: '/discover/movie?with_genres=12,878&without_genres=27,53,80&sort_by=popularity.desc',
        forcedMediaType: 'movie',
      },
      {
        id: 'family-shows',
        title: 'Animated Shows',
        tmdbPath: '/discover/tv?with_genres=16&without_genres=80,10768&sort_by=popularity.desc',
        forcedMediaType: 'tv',
        verifyKidsRatings: true,
      },
    ], ctx);
  }

  const rows = await fetchRows(env, [
    ['trending', 'Trending Now', `/trending/all/week`, undefined],
    ['new-movies', 'New on Digital', `/discover/movie?sort_by=popularity.desc&primary_release_date.gte=${recentFrom()}&primary_release_date.lte=${todayIso()}&with_release_type=4&vote_count.gte=20`, 'movie'],
    ['popular-movies', 'Popular Movies', `/movie/popular`, 'movie'],
    ['popular-tv', 'Popular Series', `/tv/popular`, 'tv'],
    ['anime-hits', 'Anime Airing Now', `/discover/tv?with_genres=16&with_original_language=ja&without_genres=10762&sort_by=popularity.desc&air_date.gte=${recentFrom()}&vote_count.gte=10&first_air_date.gte=${yearsAgoIso(8)}`, 'tv'],
    ['scifi-action', 'Action & Sci-Fi Blockbusters', `/discover/movie?with_genres=28,878&sort_by=popularity.desc&vote_count.gte=300`, 'movie'],
    ['top-tv', 'Top Rated Series', `/tv/top_rated`, 'tv'],
    ['comedy-movies', 'Laugh-Out-Loud Comedies', `/discover/movie?with_genres=35&sort_by=popularity.desc&vote_count.gte=300`, 'movie'],
    ['crime-tv', 'Crime & Mystery Series', `/discover/tv?with_genres=80|9648&sort_by=popularity.desc&vote_count.gte=200`, 'tv'],
    ['thrillers', 'Edge-of-Your-Seat Thrillers', `/discover/movie?with_genres=53&sort_by=popularity.desc&vote_count.gte=300`, 'movie'],
    ['family', 'Family Movie Night', `/discover/movie?with_genres=10751&sort_by=popularity.desc&vote_count.gte=200`, 'movie'],
    ['horror', 'Horror', `/discover/movie?with_genres=27&sort_by=popularity.desc&vote_count.gte=200`, 'movie'],
    ['binge-dramas', 'Critically Acclaimed Dramas', `/discover/tv?with_genres=18&sort_by=vote_average.desc&vote_count.gte=400`, 'tv'],
    ['hidden-gems', 'Hidden Gems', `/discover/movie?sort_by=vote_average.desc&vote_count.gte=300&vote_count.lte=1500&vote_average.gte=7.3&without_genres=16|99|10402`, 'movie'],
    ['documentaries', 'Documentaries', `/discover/movie?with_genres=99&sort_by=popularity.desc&vote_count.gte=100`, 'movie'],
    ['classics', 'Timeless Classics', `/discover/movie?sort_by=vote_average.desc&vote_count.gte=1500&primary_release_date.lte=1989-12-31`, 'movie'],
  ], ctx);

  return withComingSoon(rows, await Promise.all([fetchUpcomingItems(env, '/movie/upcoming?region=US', 'movie', ctx), fetchUpcomingItems(env, `/discover/movie?sort_by=popularity.desc&primary_release_date.gte=${tomorrowIso()}`, 'movie', ctx), fetchUpcomingItems(env, `/discover/movie?sort_by=popularity.desc&primary_release_date.gte=${tomorrowIso()}&page=2`, 'movie', ctx), fetchUpcomingItems(env, `/discover/tv?sort_by=popularity.desc&first_air_date.gte=${tomorrowIso()}`, 'tv', ctx)]));
}

async function buildAnimeCatalog(
  env: AppBindings,
  kidsSafe = false,
  ctx?: ExecutionContext,
): Promise<CatalogResponse> {
  if (kidsSafe) {
    return buildKidsSafeCatalog(env, 'anime', [
      {
        id: 'anime-movies',
        title: 'Family Anime Films',
        tmdbPath: '/discover/movie?with_genres=16&with_original_language=ja&without_genres=27,53&sort_by=popularity.desc',
        forcedMediaType: 'movie',
      },
      {
        id: 'anime-trending',
        title: 'All-Ages Anime Series',
        tmdbPath: '/discover/tv?with_genres=16&with_original_language=ja&without_genres=80,10768&sort_by=popularity.desc',
        forcedMediaType: 'tv',
        verifyKidsRatings: true,
      },
      {
        id: 'anime-top-rated',
        title: 'Top Rated All-Ages Anime',
        tmdbPath: '/discover/tv?with_genres=16&with_original_language=ja&without_genres=80,10768&sort_by=vote_average.desc&vote_count.gte=150',
        forcedMediaType: 'tv',
        verifyKidsRatings: true,
      },
      {
        id: 'anime-action',
        title: 'Adventure & Fantasy Anime',
        tmdbPath: '/discover/tv?with_genres=16,10759&with_original_language=ja&without_genres=80,10768&sort_by=popularity.desc',
        forcedMediaType: 'tv',
        verifyKidsRatings: true,
      },
    ], ctx);
  }

  const rows = await fetchRows(env, [
    ['anime-trending', 'Popular Anime Series', `/discover/tv?with_genres=16&with_original_language=ja&without_genres=10762&sort_by=popularity.desc&vote_count.gte=200&vote_average.gte=7.8`, 'tv'],
    ['anime-airing', 'Airing This Season', `/discover/tv?with_genres=16&with_original_language=ja&without_genres=10762&sort_by=popularity.desc&air_date.gte=${todayIso()}&air_date.lte=${weekAheadIso()}&vote_count.gte=10&first_air_date.gte=${yearsAgoIso(8)}`, 'tv'],
    ['anime-top-rated', 'Top Rated Anime', `/discover/tv?with_genres=16&with_original_language=ja&sort_by=vote_average.desc&vote_count.gte=300`, 'tv'],
    ['anime-movies', 'Anime Feature Films', `/discover/movie?with_genres=16&with_original_language=ja&sort_by=popularity.desc&vote_count.gte=100`, 'movie'],
    ['anime-action', 'Action & Fantasy Anime', `/discover/tv?with_genres=16,10759&with_original_language=ja&without_genres=10762&sort_by=popularity.desc&vote_count.gte=100&vote_average.gte=7.5`, 'tv'],
    ['anime-scifi', 'Sci-Fi & Mecha', `/discover/tv?with_genres=16,10765&with_original_language=ja&without_genres=10762&sort_by=popularity.desc&vote_count.gte=50`, 'tv'],
    ['anime-comedy', 'Comedy & Slice of Life', `/discover/tv?with_genres=16,35&with_original_language=ja&without_genres=10762&sort_by=popularity.desc&vote_count.gte=50`, 'tv'],
    ['anime-mystery', 'Mystery & Psychological', `/discover/tv?with_genres=16,9648&with_original_language=ja&without_genres=10762&sort_by=popularity.desc&vote_count.gte=30`, 'tv'],
    ['anime-drama', 'Drama & Romance', `/discover/tv?with_genres=16,18&with_original_language=ja&without_genres=10762&sort_by=popularity.desc&vote_count.gte=50`, 'tv'],
    ['anime-family', 'All-Ages Anime', `/discover/tv?with_genres=16,10762&with_original_language=ja&sort_by=popularity.desc`, 'tv'],
    ['anime-classics', 'Classic Anime', `/discover/tv?with_genres=16&with_original_language=ja&sort_by=vote_average.desc&vote_count.gte=150&first_air_date.lte=2009-12-31`, 'tv'],
    ['anime-masterpieces', 'Anime Movie Masterpieces', `/discover/movie?with_genres=16&with_original_language=ja&sort_by=vote_average.desc&vote_count.gte=500`, 'movie'],
  ], ctx);

  return withComingSoon(rows, await Promise.all([fetchUpcomingItems(env, `/discover/tv?with_genres=16&with_original_language=ja&sort_by=popularity.desc&first_air_date.gte=${tomorrowIso()}`, 'tv', ctx), fetchUpcomingItems(env, `/discover/movie?with_genres=16&with_original_language=ja&sort_by=popularity.desc&primary_release_date.gte=${tomorrowIso()}`, 'movie', ctx)]));
}

async function buildMoviesCatalog(
  env: AppBindings,
  kidsSafe = false,
  ctx?: ExecutionContext,
): Promise<CatalogResponse> {
  if (kidsSafe) {
    return buildKidsSafeCatalog(env, 'movies', [
      {
        id: 'movies-trending',
        title: 'Popular Kids & Family Movies',
        tmdbPath: '/discover/movie?without_genres=27,53,80&sort_by=popularity.desc',
        forcedMediaType: 'movie',
      },
      {
        id: 'movies-top',
        title: 'Top Rated G & PG Movies',
        tmdbPath: '/discover/movie?without_genres=27,53,80&sort_by=vote_average.desc&vote_count.gte=500',
        forcedMediaType: 'movie',
      },
      {
        id: 'movies-animated',
        title: 'Animated Adventures',
        tmdbPath: '/discover/movie?with_genres=16&without_genres=27,53,80&sort_by=popularity.desc',
        forcedMediaType: 'movie',
      },
      {
        id: 'movies-scifi',
        title: 'Fantasy & Sci-Fi',
        tmdbPath: '/discover/movie?with_genres=14|878&without_genres=27,53,80&sort_by=popularity.desc',
        forcedMediaType: 'movie',
      },
      {
        id: 'movies-comedy',
        title: 'Family Comedies',
        tmdbPath: '/discover/movie?with_genres=35&without_genres=27,53,80&sort_by=popularity.desc',
        forcedMediaType: 'movie',
      },
    ], ctx);
  }

  const rows = await fetchRows(env, [
    ['movies-trending', 'Trending Movies', `/trending/movie/week`, 'movie'],
    ['movies-new', 'New on Digital', `/discover/movie?sort_by=popularity.desc&primary_release_date.gte=${recentFrom()}&primary_release_date.lte=${todayIso()}&with_release_type=4&vote_count.gte=20`, 'movie'],
    ['movies-theaters', 'In Theaters Now', `/movie/now_playing?region=US`, 'movie'],
    ['movies-top', 'Top Rated Movies', `/movie/top_rated`, 'movie'],
    ['movies-action', 'High-Octane Action', `/discover/movie?with_genres=28&sort_by=popularity.desc&vote_count.gte=300`, 'movie'],
    ['movies-scifi', 'Sci-Fi & Cyberpunk', `/discover/movie?with_genres=878&sort_by=popularity.desc&vote_count.gte=300`, 'movie'],
    ['movies-comedy', 'Comedy Favorites', `/discover/movie?with_genres=35&sort_by=popularity.desc&vote_count.gte=300`, 'movie'],
    ['movies-thriller', 'Thrillers', `/discover/movie?with_genres=53&sort_by=popularity.desc&vote_count.gte=300`, 'movie'],
    ['movies-horror', 'Horror', `/discover/movie?with_genres=27&sort_by=popularity.desc&vote_count.gte=200`, 'movie'],
    ['movies-romance', 'Romance', `/discover/movie?with_genres=10749&sort_by=popularity.desc&vote_count.gte=200`, 'movie'],
    ['movies-animated', 'Animated Adventures', `/discover/movie?with_genres=16&sort_by=popularity.desc&vote_count.gte=200`, 'movie'],
    ['movies-family', 'Family Favorites', `/discover/movie?with_genres=10751&sort_by=popularity.desc&vote_count.gte=200`, 'movie'],
    ['movies-crime', 'Crime Stories', `/discover/movie?with_genres=80&sort_by=popularity.desc&vote_count.gte=300`, 'movie'],
    ['movies-fantasy', 'Fantasy Worlds', `/discover/movie?with_genres=14&sort_by=popularity.desc&vote_count.gte=300`, 'movie'],
    ['movies-war-history', 'War & History', `/discover/movie?with_genres=10752|36&sort_by=popularity.desc&vote_count.gte=200`, 'movie'],
    ['movies-docs', 'Documentaries', `/discover/movie?with_genres=99&sort_by=popularity.desc&vote_count.gte=100`, 'movie'],
    ['movies-gems', 'Hidden Gems', `/discover/movie?sort_by=vote_average.desc&vote_count.gte=300&vote_count.lte=1500&vote_average.gte=7.3&without_genres=16|99|10402`, 'movie'],
    ['movies-classics', 'Timeless Classics', `/discover/movie?sort_by=vote_average.desc&vote_count.gte=1500&primary_release_date.lte=1989-12-31`, 'movie'],
  ], ctx);

  return withComingSoon(rows, await Promise.all([fetchUpcomingItems(env, '/movie/upcoming?region=US', 'movie', ctx), fetchUpcomingItems(env, `/discover/movie?sort_by=popularity.desc&primary_release_date.gte=${tomorrowIso()}`, 'movie', ctx), fetchUpcomingItems(env, `/discover/movie?sort_by=popularity.desc&primary_release_date.gte=${tomorrowIso()}&page=2`, 'movie', ctx)]));
}

async function buildTvCatalog(
  env: AppBindings,
  kidsSafe = false,
  ctx?: ExecutionContext,
): Promise<CatalogResponse> {
  if (kidsSafe) {
    return buildKidsSafeCatalog(env, 'tv', [
      {
        id: 'tv-trending',
        title: 'Popular Kids Series',
        tmdbPath: '/discover/tv?with_genres=10762&without_genres=80,10768&sort_by=popularity.desc',
        forcedMediaType: 'tv',
        verifyKidsRatings: true,
      },
      {
        id: 'tv-top',
        title: 'Top Rated Kids Shows',
        tmdbPath: '/discover/tv?with_genres=10762&without_genres=80,10768&sort_by=vote_average.desc&vote_count.gte=40',
        forcedMediaType: 'tv',
        verifyKidsRatings: true,
      },
      {
        id: 'tv-animated',
        title: 'Animated Series',
        tmdbPath: '/discover/tv?with_genres=16&without_genres=80,10768&sort_by=popularity.desc',
        forcedMediaType: 'tv',
        verifyKidsRatings: true,
      },
      {
        id: 'tv-family',
        title: 'Family Favorites',
        tmdbPath: '/discover/tv?with_genres=10751&without_genres=80,10768&sort_by=popularity.desc',
        forcedMediaType: 'tv',
        verifyKidsRatings: true,
      },
      {
        id: 'tv-comedy',
        title: 'Kids Comedies',
        tmdbPath: '/discover/tv?with_genres=35,10762&without_genres=80,10768&sort_by=popularity.desc',
        forcedMediaType: 'tv',
        verifyKidsRatings: true,
      },
    ], ctx);
  }

  const rows = await fetchRows(env, [
    ['tv-trending', 'Trending TV Shows', `/trending/tv/week`, 'tv'],
    ['tv-airing', 'New Episodes This Week', `/tv/on_the_air`, 'tv'],
    ['tv-popular', 'Popular Series', `/tv/popular`, 'tv'],
    ['tv-top', 'Top Rated Series', `/tv/top_rated`, 'tv'],
    ['tv-scifi', 'Sci-Fi & Fantasy Worlds', `/discover/tv?with_genres=10765&sort_by=popularity.desc&vote_count.gte=200`, 'tv'],
    ['tv-crime', 'Crime & Mystery', `/discover/tv?with_genres=80|9648&sort_by=popularity.desc&vote_count.gte=200`, 'tv'],
    ['tv-comedy', 'Comedy Series', `/discover/tv?with_genres=35&sort_by=popularity.desc&vote_count.gte=200`, 'tv'],
    ['tv-drama', 'Gripping Dramas', `/discover/tv?with_genres=18&sort_by=popularity.desc&vote_count.gte=300`, 'tv'],
    ['tv-action', 'Action & Adventure', `/discover/tv?with_genres=10759&sort_by=popularity.desc&vote_count.gte=200`, 'tv'],
    ['tv-animation', 'Adult Animation', `/discover/tv?with_genres=16&with_original_language=en&without_genres=10762|10751&sort_by=popularity.desc&vote_count.gte=200`, 'tv'],
    ['tv-reality', 'Reality TV', `/discover/tv?with_genres=10764&sort_by=popularity.desc&vote_count.gte=30`, 'tv'],
    ['tv-docuseries', 'Docuseries', `/discover/tv?with_genres=99&sort_by=popularity.desc&vote_count.gte=50`, 'tv'],
    ['tv-kids', 'Kids & Family', `/discover/tv?with_genres=10762|10751&sort_by=popularity.desc&vote_count.gte=50`, 'tv'],
    ['tv-war-politics', 'War & Politics', `/discover/tv?with_genres=10768&sort_by=popularity.desc&vote_count.gte=50`, 'tv'],
    ['tv-acclaimed', 'Critically Acclaimed', `/discover/tv?sort_by=vote_average.desc&vote_count.gte=1000`, 'tv'],
  ], ctx);

  return withComingSoon(rows, await Promise.all([fetchUpcomingItems(env, `/discover/tv?sort_by=popularity.desc&first_air_date.gte=${tomorrowIso()}`, 'tv', ctx), fetchUpcomingItems(env, `/discover/tv?sort_by=popularity.desc&first_air_date.gte=${tomorrowIso()}&page=2`, 'tv', ctx)]));
}

export async function searchTmdb(
  env: AppBindings,
  query: string,
  page = 1,
  kidsSafe = false,
  ctx?: ExecutionContext,
): Promise<SearchResponse> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { page: 1, totalPages: 1, totalResults: 0, results: [] };
  }

  const encoded = encodeURIComponent(trimmed);
  const path = `/search/multi?query=${encoded}&page=${page}&include_adult=false`;
  const envelope = await fetchTmdbJson<TmdbListEnvelope>(
    env,
    path,
    TMDB_SEARCH_TTL_SECONDS,
    '',
    ctx,
  );

  const candidates = (envelope.results ?? [])
    .filter((item) => (item.media_type === 'movie' || item.media_type === 'tv') && !item.adult)
    .map((item) => mapRawMedia(item));

  if (!kidsSafe) {
    return {
      page: envelope.page ?? page,
      totalPages: envelope.total_pages ?? 1,
      totalResults: envelope.total_results ?? candidates.length,
      results: candidates,
    };
  }

  const results = await filterKidSafeItems(env, candidates, {
    inFlight: new Map(),
    uncachedRemaining: MAX_UNCACHED_RATING_LOOKUPS,
    ctx,
  });
  return {
    page: envelope.page ?? page,
    totalPages: results.length === 0 ? 1 : (envelope.total_pages ?? 1),
    totalResults: results.length,
    results,
  };
}

export async function getMediaDetails(
  env: AppBindings,
  mediaType: MediaType,
  tmdbId: number,
  kidsSafe = false,
  ctx?: ExecutionContext,
): Promise<MediaDetails> {
  const append = detailsAppendFor(mediaType);

  const raw = await fetchTmdbJson<TmdbRawDetails>(
    env,
    `/${mediaType}/${tmdbId}?append_to_response=${append}`,
    TMDB_DETAIL_TTL_SECONDS,
    '',
    ctx,
  );

  const ratingEvaluation = evaluateRawDetailsKidSafe(raw, mediaType);
  await setEdgeCache(
    `tmdb:kids-safe:v1:${mediaType}:${tmdbId}`,
    { safe: ratingEvaluation.safe },
    TMDB_KIDS_RATING_TTL_SECONDS,
    ctx,
  );

  if (kidsSafe && !ratingEvaluation.safe) {
    throw new KidsRestrictedError('This title is rated above what is allowed on Kids profiles.');
  }

  const base = mapRawMedia(raw, mediaType);
  const cast: CastMember[] = (raw.credits?.cast ?? []).slice(0, 14).map((member) => ({
    id: member.id,
    name: member.name,
    character: member.character || '',
    profilePath: member.profile_path ?? null,
  }));

  const videos: VideoItem[] = (raw.videos?.results ?? [])
    .filter((v) => v.site === 'YouTube' && Boolean(v.key))
    .sort((a, b) => {
      const aScore = (a.type === 'Trailer' ? 10 : a.type === 'Teaser' ? 5 : 0) + (a.official ? 3 : 0);
      const bScore = (b.type === 'Trailer' ? 10 : b.type === 'Teaser' ? 5 : 0) + (b.official ? 3 : 0);
      return bScore - aScore;
    })
    .map((v) => ({
      id: v.id,
      key: v.key,
      name: v.name,
      site: v.site,
      type: v.type,
      official: Boolean(v.official),
    }));

  const seasons: SeasonSummary[] | undefined =
    mediaType === 'tv'
      ? (raw.seasons ?? [])
          .filter((s) => s.season_number >= 0)
          .map((s) => ({
            id: s.id,
            seasonNumber: s.season_number,
            name: s.name,
            overview: s.overview || '',
            posterPath: s.poster_path,
            episodeCount: s.episode_count,
            airDate: s.air_date,
          }))
      : undefined;

  const rawAltEntries =
    mediaType === 'movie'
      ? (raw.alternative_titles?.titles ?? [])
      : (raw.alternative_titles?.results ?? []);
  const altSeen = new Set<string>([base.title.toLowerCase()]);
  if (base.originalTitle) altSeen.add(base.originalTitle.toLowerCase());
  const alternativeTitles: string[] = [];
  for (const entry of rawAltEntries) {
    const candidate = entry.title?.trim();
    if (!candidate) continue;
    const key = candidate.toLowerCase();
    if (altSeen.has(key)) continue;
    altSeen.add(key);
    alternativeTitles.push(candidate);
    if (alternativeTitles.length >= 12) break;
  }

  const rawRecommendations = (raw.recommendations?.results ?? [])
    .filter((r) => !r.adult)
    .slice(0, kidsSafe ? 20 : 12)
    .map((r) => mapRawMedia(r, mediaType));

  const recommendations = kidsSafe
    ? (
        await filterKidSafeItems(env, rawRecommendations, {
          inFlight: new Map(),
          uncachedRemaining: MAX_UNCACHED_RATING_LOOKUPS,
          ctx,
        })
      ).slice(0, 12)
    : rawRecommendations;

  return {
    ...base,
    tagline: raw.tagline ?? null,
    runtime: raw.runtime ?? raw.episode_run_time?.[0] ?? null,
    status: raw.status,
    genres: raw.genres ?? [],
    imdbId: raw.imdb_id ?? raw.external_ids?.imdb_id ?? null,
    alternativeTitles: alternativeTitles.length > 0 ? alternativeTitles : undefined,
    numberOfSeasons: raw.number_of_seasons,
    numberOfEpisodes: raw.number_of_episodes,
    seasons,
    cast,
    videos,
    recommendations,
    contentRating: ratingEvaluation.rating,
  };
}

export async function getSeasonDetails(
  env: AppBindings,
  tmdbId: number,
  seasonNumber: number,
  ctx?: ExecutionContext,
): Promise<SeasonDetails> {
  const raw = await fetchTmdbJson<TmdbRawSeason>(
    env,
    `/tv/${tmdbId}/season/${seasonNumber}`,
    TMDB_DETAIL_TTL_SECONDS,
    '',
    ctx,
  );

  const episodes: EpisodeItem[] = (raw.episodes ?? []).map((ep) => ({
    id: ep.id,
    episodeNumber: ep.episode_number,
    seasonNumber: ep.season_number,
    name: ep.name || `Episode ${ep.episode_number}`,
    overview: ep.overview || '',
    stillPath: ep.still_path ?? null,
    runtime: ep.runtime ?? null,
    airDate: ep.air_date ?? null,
    voteAverage: ep.vote_average,
  }));

  return {
    id: raw.id,
    seasonNumber: raw.season_number,
    name: raw.name,
    overview: raw.overview || '',
    episodes,
  };
}

export function getHomeCatalog(env: AppBindings, kidsSafe = false, ctx?: ExecutionContext): Promise<CatalogResponse> {
  return kidsSafe ? buildHomeCatalog(env, true, ctx) : cachedCatalog('home', ctx, () => buildHomeCatalog(env, false, ctx));
}

export function getAnimeCatalog(env: AppBindings, kidsSafe = false, ctx?: ExecutionContext): Promise<CatalogResponse> {
  return kidsSafe ? buildAnimeCatalog(env, true, ctx) : cachedCatalog('anime', ctx, () => buildAnimeCatalog(env, false, ctx));
}

export function getMoviesCatalog(env: AppBindings, kidsSafe = false, ctx?: ExecutionContext): Promise<CatalogResponse> {
  return kidsSafe ? buildMoviesCatalog(env, true, ctx) : cachedCatalog('movies', ctx, () => buildMoviesCatalog(env, false, ctx));
}

export function getTvCatalog(env: AppBindings, kidsSafe = false, ctx?: ExecutionContext): Promise<CatalogResponse> {
  return kidsSafe ? buildTvCatalog(env, true, ctx) : cachedCatalog('tv', ctx, () => buildTvCatalog(env, false, ctx));
}

const CATALOG_TTL_SECONDS = 30 * 60;

/** One cache entry per catalog page (and day, so Coming Soon moves titles out on release day). */
async function cachedCatalog(tab: string, ctx: ExecutionContext | undefined, build: () => Promise<CatalogResponse>): Promise<CatalogResponse> {
  const key = `tmdb:catalog:v3:${tab}:${todayIso()}`;
  const cached = await getEdgeCache<CatalogResponse>(key);
  if (cached) return cached;
  const catalog = await build();
  if (catalog.rows.length > 0) await setEdgeCache(key, catalog, CATALOG_TTL_SECONDS, ctx);
  return catalog;
}

function normalizeShowName(name: string): string {
  return name.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * Episode titles that other shows with the same name use for this season/episode (e.g. "Romance Dawn",
 * the live-action One Piece's first episode, when the anime's S01E01 is requested). Release names
 * rarely carry a year, so these titles are how a namesake's release is told apart.
 */
export async function getNamesakeEpisodeTitles(
  env: AppBindings,
  show: { tmdbId: number; title: string; season: number; episode: number; episodeName?: string | null },
  ctx?: ExecutionContext,
): Promise<string[]> {
  try {
    const target = normalizeShowName(show.title);
    const search = await fetchTmdbJson<{ results?: Array<{ id: number; name?: string; original_name?: string }> }>(
      env, `/search/tv?query=${encodeURIComponent(show.title)}`, TMDB_LIST_TTL_SECONDS, '', ctx,
    );
    const namesakes = (search.results ?? [])
      .filter((result) => result.id !== show.tmdbId &&
        [result.name, result.original_name].some((name) => name && normalizeShowName(name) === target))
      .slice(0, 3);
    const own = show.episodeName ? normalizeShowName(show.episodeName) : '';
    const titles = await Promise.all(namesakes.map(async (namesake) => {
      const season = await getSeasonDetails(env, namesake.id, show.season, ctx).catch(() => null);
      const name = season?.episodes?.find((ep) => ep.episodeNumber === show.episode)?.name?.trim();
      // Generic titles ("Episode 1", "Pilot") say nothing about which show a release belongs to.
      if (!name || /^(episode|chapter|part)\s*\d+$|^pilot$/i.test(name)) return null;
      return own && (own.includes(normalizeShowName(name)) || normalizeShowName(name).includes(own)) ? null : name;
    }));
    return titles.filter((title): title is string => Boolean(title));
  } catch {
    return [];
  }
}
