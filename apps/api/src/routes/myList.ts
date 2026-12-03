import { Hono } from 'hono';
import { mapMyListRow, type MyListRow } from '../lib/db';
import { getAccessibleProfile } from '../lib/profilePin';
import { filterKidSafeItems, isTitleKidSafe } from '../lib/tmdb';
import { requireActiveUser } from '../middleware/auth';
import type { AppEnv } from '../types';

export const myListRoutes = new Hono<AppEnv>();

myListRoutes.use('/my-list/*', requireActiveUser);
myListRoutes.use('/my-list', requireActiveUser);

myListRoutes.get('/my-list', async (c) => {
  const user = c.get('user')!;
  const profileId = c.req.query('profileId')?.trim() || '';

  if (!profileId) {
    return c.json({ error: 'profileId query parameter is required.', code: 'INVALID_INPUT' }, 400);
  }

  const profile = await getAccessibleProfile(c.env.DB, profileId, user.id, c.req.header('X-Profile-Unlock'));
  if (!profile) {
    return c.json({ error: 'Profile not found.', code: 'NOT_FOUND' }, 404);
  }

  const rows = await c.env.DB.prepare(
    `SELECT id, profile_id, tmdb_id, media_type, added_at, title, poster_path, backdrop_path, vote_average, release_date
     FROM my_list
     WHERE profile_id = ?
     ORDER BY added_at DESC`,
  )
    .bind(profileId)
    .all<MyListRow>();

  const mapped = rows.results.map(mapMyListRow);
  if (profile.is_kids !== 1 || mapped.length === 0) {
    return c.json({ items: mapped });
  }

  const safeRefs = await filterKidSafeItems(
    c.env,
    mapped.map((item) => ({ id: item.tmdbId, mediaType: item.mediaType, item })),
  );
  return c.json({ items: safeRefs.map((entry) => entry.item) });
});

myListRoutes.post('/my-list', async (c) => {
  const user = c.get('user')!;
  const body = await c.req.json<{
    profileId?: string;
    tmdbId?: number;
    mediaType?: 'movie' | 'tv';
    title?: string | null;
    posterPath?: string | null;
    backdropPath?: string | null;
    voteAverage?: number | null;
    releaseDate?: string | null;
  }>();

  const profileId = body.profileId?.trim() || '';
  const tmdbId = Number(body.tmdbId);
  const mediaType = body.mediaType;

  if (!profileId || !Number.isInteger(tmdbId) || tmdbId <= 0 || (mediaType !== 'movie' && mediaType !== 'tv')) {
    return c.json({ error: 'Invalid my-list payload.', code: 'INVALID_INPUT' }, 400);
  }

  const profile = await getAccessibleProfile(c.env.DB, profileId, user.id, c.req.header('X-Profile-Unlock'));
  if (!profile) {
    return c.json({ error: 'Profile not found.', code: 'NOT_FOUND' }, 404);
  }

  if (profile.is_kids === 1 && !(await isTitleKidSafe(c.env, mediaType, tmdbId))) {
    return c.json(
      { error: 'This title is rated above what is allowed on Kids profiles.', code: 'KIDS_RESTRICTED' },
      403,
    );
  }

  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    `INSERT INTO my_list (
       id, profile_id, tmdb_id, media_type, added_at,
       title, poster_path, backdrop_path, vote_average, release_date
     ) VALUES (?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?)
     ON CONFLICT (profile_id, tmdb_id, media_type)
     DO UPDATE SET
       title = COALESCE(excluded.title, my_list.title),
       poster_path = COALESCE(excluded.poster_path, my_list.poster_path),
       backdrop_path = COALESCE(excluded.backdrop_path, my_list.backdrop_path),
       vote_average = COALESCE(excluded.vote_average, my_list.vote_average),
       release_date = COALESCE(excluded.release_date, my_list.release_date)`,
  )
    .bind(
      id,
      profileId,
      tmdbId,
      mediaType,
      body.title ?? null,
      body.posterPath ?? null,
      body.backdropPath ?? null,
      body.voteAverage ?? null,
      body.releaseDate ?? null,
    )
    .run();

  const saved = await c.env.DB.prepare(
    `SELECT id, profile_id, tmdb_id, media_type, added_at, title, poster_path, backdrop_path, vote_average, release_date
     FROM my_list
     WHERE profile_id = ? AND tmdb_id = ? AND media_type = ?`,
  )
    .bind(profileId, tmdbId, mediaType)
    .first<MyListRow>();

  return c.json({ item: mapMyListRow(saved!) }, 201);
});

myListRoutes.delete('/my-list/:mediaType/:tmdbId', async (c) => {
  const user = c.get('user')!;
  const profileId = c.req.query('profileId')?.trim() || '';
  const mediaType = c.req.param('mediaType');
  const tmdbId = Number.parseInt(c.req.param('tmdbId'), 10);

  if (!profileId || (mediaType !== 'movie' && mediaType !== 'tv') || !Number.isFinite(tmdbId)) {
    return c.json({ error: 'Invalid my-list deletion parameters.', code: 'INVALID_INPUT' }, 400);
  }

  const profile = await getAccessibleProfile(c.env.DB, profileId, user.id, c.req.header('X-Profile-Unlock'));
  if (!profile) {
    return c.json({ error: 'Profile not found.', code: 'NOT_FOUND' }, 404);
  }

  const res = await c.env.DB.prepare(
    'DELETE FROM my_list WHERE profile_id = ? AND media_type = ? AND tmdb_id = ?',
  )
    .bind(profileId, mediaType, tmdbId)
    .run();

  return c.json({ deleted: (res.meta.changes ?? 0) > 0, tmdbId, mediaType });
});
