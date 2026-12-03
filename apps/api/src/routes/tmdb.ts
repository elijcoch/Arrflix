import { Hono, type Context } from 'hono';
import type { MediaType } from '@arrflix/shared';
import { getExecutionContextSafe } from '../lib/edgeCache';
import { resolveRequestedProfileKidsMode } from '../lib/profilePin';
import {
  getAnimeCatalog,
  getHomeCatalog,
  getMediaDetails,
  getMoviesCatalog,
  getSeasonDetails,
  getTvCatalog,
  isTitleKidSafe,
  KidsRestrictedError,
  searchTmdb,
} from '../lib/tmdb';
import { requireActiveUser } from '../middleware/auth';
import type { AppEnv } from '../types';

export const tmdbRoutes = new Hono<AppEnv>();

const TMDB_BROWSER_CACHE_SECONDS = 1800;
const TMDB_SEARCH_BROWSER_CACHE_SECONDS = 600;

function applyTmdbCacheHeaders(c: Context<AppEnv>, maxAgeSeconds = TMDB_BROWSER_CACHE_SECONDS) {
  c.header('Cache-Control', `private, max-age=${maxAgeSeconds}`);
  c.header('Vary', 'X-Profile-Id, X-Profile-Unlock');
}

tmdbRoutes.use('/tmdb/*', requireActiveUser);

function resolveTmdbProfileMode(c: Context<AppEnv>) {
  const user = c.get('user')!;
  const profileId = c.req.query('profileId') || c.req.header('X-Profile-Id');
  return resolveRequestedProfileKidsMode(
    c.env.DB,
    user.id,
    profileId,
    c.req.header('X-Profile-Unlock'),
  );
}

tmdbRoutes.get('/tmdb/home', async (c) => {
  const mode = await resolveTmdbProfileMode(c);
  if (!mode.ok) return c.json({ error: 'Profile access denied.', code: 'FORBIDDEN' }, 403);
  const data = await getHomeCatalog(c.env, mode.kidsSafe, getExecutionContextSafe(c));
  applyTmdbCacheHeaders(c);
  return c.json(data);
});

tmdbRoutes.get('/tmdb/anime', async (c) => {
  const mode = await resolveTmdbProfileMode(c);
  if (!mode.ok) return c.json({ error: 'Profile access denied.', code: 'FORBIDDEN' }, 403);
  const data = await getAnimeCatalog(c.env, mode.kidsSafe, getExecutionContextSafe(c));
  applyTmdbCacheHeaders(c);
  return c.json(data);
});

tmdbRoutes.get('/tmdb/movies', async (c) => {
  const mode = await resolveTmdbProfileMode(c);
  if (!mode.ok) return c.json({ error: 'Profile access denied.', code: 'FORBIDDEN' }, 403);
  const data = await getMoviesCatalog(c.env, mode.kidsSafe, getExecutionContextSafe(c));
  applyTmdbCacheHeaders(c);
  return c.json(data);
});

tmdbRoutes.get('/tmdb/tv', async (c) => {
  const mode = await resolveTmdbProfileMode(c);
  if (!mode.ok) return c.json({ error: 'Profile access denied.', code: 'FORBIDDEN' }, 403);
  const data = await getTvCatalog(c.env, mode.kidsSafe, getExecutionContextSafe(c));
  applyTmdbCacheHeaders(c);
  return c.json(data);
});

tmdbRoutes.get('/tmdb/search', async (c) => {
  const mode = await resolveTmdbProfileMode(c);
  if (!mode.ok) return c.json({ error: 'Profile access denied.', code: 'FORBIDDEN' }, 403);
  const query = c.req.query('q') || '';
  const page = Math.max(1, Number.parseInt(c.req.query('page') || '1', 10) || 1);
  const data = await searchTmdb(c.env, query, page, mode.kidsSafe, getExecutionContextSafe(c));
  applyTmdbCacheHeaders(c, TMDB_SEARCH_BROWSER_CACHE_SECONDS);
  return c.json(data);
});

tmdbRoutes.get('/tmdb/details/:mediaType/:tmdbId', async (c) => {
  const mode = await resolveTmdbProfileMode(c);
  if (!mode.ok) return c.json({ error: 'Profile access denied.', code: 'FORBIDDEN' }, 403);
  const mediaType = c.req.param('mediaType') as MediaType;
  const tmdbId = Number.parseInt(c.req.param('tmdbId'), 10);

  if ((mediaType !== 'movie' && mediaType !== 'tv') || !Number.isInteger(tmdbId) || tmdbId <= 0) {
    return c.json({ error: 'Invalid mediaType or tmdbId.', code: 'INVALID_INPUT' }, 400);
  }

  try {
    const data = await getMediaDetails(c.env, mediaType, tmdbId, mode.kidsSafe, getExecutionContextSafe(c));
    applyTmdbCacheHeaders(c);
    return c.json(data);
  } catch (err) {
    if (err instanceof KidsRestrictedError) {
      return c.json({ error: err.message, code: 'KIDS_RESTRICTED' }, 403);
    }
    throw err;
  }
});

tmdbRoutes.get('/tmdb/tv/:tmdbId/season/:seasonNumber', async (c) => {
  const mode = await resolveTmdbProfileMode(c);
  if (!mode.ok) return c.json({ error: 'Profile access denied.', code: 'FORBIDDEN' }, 403);
  const tmdbId = Number.parseInt(c.req.param('tmdbId'), 10);
  const seasonNumber = Number.parseInt(c.req.param('seasonNumber'), 10);

  if (!Number.isInteger(tmdbId) || tmdbId <= 0 || !Number.isInteger(seasonNumber) || seasonNumber < 0) {
    return c.json({ error: 'Invalid tmdbId or seasonNumber.', code: 'INVALID_INPUT' }, 400);
  }

  const ctx = getExecutionContextSafe(c);
  if (mode.kidsSafe && !(await isTitleKidSafe(c.env, 'tv', tmdbId, ctx))) {
    return c.json(
      { error: 'This title is rated above what is allowed on Kids profiles.', code: 'KIDS_RESTRICTED' },
      403,
    );
  }

  const data = await getSeasonDetails(c.env, tmdbId, seasonNumber, ctx);
  applyTmdbCacheHeaders(c);
  return c.json(data);
});
