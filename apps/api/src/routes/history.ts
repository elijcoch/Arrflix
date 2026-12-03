import { Hono } from 'hono';
import { mapWatchHistoryRow, type WatchHistoryRow } from '../lib/db';
import { getAccessibleProfile } from '../lib/profilePin';
import { filterKidSafeItems, isTitleKidSafe } from '../lib/tmdb';
import { requireActiveUser } from '../middleware/auth';
import type { AppEnv } from '../types';

export const historyRoutes = new Hono<AppEnv>();

const MAX_MEDIA_SECONDS = 24 * 60 * 60;

/** Clamp client-reported playback positions to whole, finite seconds. */
function toWholeSeconds(value: unknown): number {
  const seconds = Number(value ?? 0);
  return Number.isFinite(seconds) ? Math.min(Math.max(0, Math.floor(seconds)), MAX_MEDIA_SECONDS) : 0;
}

function optionalText(value: unknown, maxLength: number): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, maxLength) : null;
}

/** TMDB image paths look like `/abc123.jpg`; anything else is dropped rather than stored. */
function optionalImagePath(value: unknown): string | null {
  return typeof value === 'string' && /^\/[A-Za-z0-9._-]{1,200}$/.test(value) ? value : null;
}

historyRoutes.use('/history/*', requireActiveUser);
historyRoutes.use('/history', requireActiveUser);

historyRoutes.get('/history', async (c) => {
  const user = c.get('user')!;
  const profileId = c.req.query('profileId')?.trim();

  if (!profileId) {
    return c.json({ error: 'profileId query parameter is required.', code: 'INVALID_INPUT' }, 400);
  }

  const profile = await getAccessibleProfile(c.env.DB, profileId, user.id, c.req.header('X-Profile-Unlock'));
  if (!profile) {
    return c.json({ error: 'Profile not found.', code: 'NOT_FOUND' }, 404);
  }

  const limitParam = Number.parseInt(c.req.query('limit') || '30', 10);
  const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 100) : 30;
  const continueOnly = c.req.query('continueWatching') === '1';

  const sql = continueOnly
    ? `SELECT id, profile_id, tmdb_id, media_type, season, episode, progress_seconds, duration_seconds, updated_at,
              title, poster_path, backdrop_path, episode_name
       FROM watch_history
       WHERE profile_id = ?
         AND progress_seconds >= 10
         AND (duration_seconds = 0 OR (progress_seconds * 1.0 / duration_seconds) < 0.95)
       ORDER BY updated_at DESC
       LIMIT ?`
    : `SELECT id, profile_id, tmdb_id, media_type, season, episode, progress_seconds, duration_seconds, updated_at,
              title, poster_path, backdrop_path, episode_name
       FROM watch_history
       WHERE profile_id = ?
       ORDER BY updated_at DESC
       LIMIT ?`;

  const rows = await c.env.DB.prepare(sql).bind(profileId, limit).all<WatchHistoryRow>();
  const mapped = rows.results.map(mapWatchHistoryRow);
  if (profile.is_kids !== 1 || mapped.length === 0) {
    return c.json({ items: mapped });
  }

  const safeRefs = await filterKidSafeItems(
    c.env,
    mapped.map((item) => ({ id: item.tmdbId, mediaType: item.mediaType, item })),
  );
  return c.json({ items: safeRefs.map((entry) => entry.item) });
});

historyRoutes.get('/history/title/:mediaType/:tmdbId', async (c) => {
  const user = c.get('user')!;
  const profileId = c.req.query('profileId')?.trim();
  const mediaType = c.req.param('mediaType');
  const tmdbId = Number.parseInt(c.req.param('tmdbId'), 10);

  if (!profileId || (mediaType !== 'movie' && mediaType !== 'tv') || !Number.isFinite(tmdbId)) {
    return c.json({ error: 'Invalid title or profile query.', code: 'INVALID_INPUT' }, 400);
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

  const rows = await c.env.DB.prepare(
    `SELECT id, profile_id, tmdb_id, media_type, season, episode, progress_seconds, duration_seconds, updated_at,
            title, poster_path, backdrop_path, episode_name
     FROM watch_history
     WHERE profile_id = ? AND media_type = ? AND tmdb_id = ?
     ORDER BY season ASC, episode ASC`,
  )
    .bind(profileId, mediaType, tmdbId)
    .all<WatchHistoryRow>();

  return c.json({ items: rows.results.map(mapWatchHistoryRow) });
});

historyRoutes.post('/history', async (c) => {
  const user = c.get('user')!;
  const body = await c.req.json<{
    profileId?: string;
    tmdbId?: number;
    mediaType?: 'movie' | 'tv';
    season?: number | null;
    episode?: number | null;
    progressSeconds?: number;
    durationSeconds?: number;
    title?: string | null;
    posterPath?: string | null;
    backdropPath?: string | null;
    episodeName?: string | null;
  }>();

  const profileId = body.profileId?.trim() || '';
  const tmdbId = Number(body.tmdbId);
  const mediaType = body.mediaType;

  if (!profileId || !Number.isInteger(tmdbId) || tmdbId <= 0 || (mediaType !== 'movie' && mediaType !== 'tv')) {
    return c.json({ error: 'Invalid watch history payload.', code: 'INVALID_INPUT' }, 400);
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

  const season = mediaType === 'tv' && Number.isInteger(body.season) ? body.season! : null;
  const episode = mediaType === 'tv' && Number.isInteger(body.episode) ? body.episode! : null;

  if (mediaType === 'tv' && (season === null || episode === null || season < 0 || episode <= 0)) {
    return c.json({ error: 'TV watch history requires valid season and episode.', code: 'INVALID_INPUT' }, 400);
  }

  const progressSeconds = toWholeSeconds(body.progressSeconds);
  const durationSeconds = toWholeSeconds(body.durationSeconds);
  const id = crypto.randomUUID();

  await c.env.DB.prepare(
    `INSERT INTO watch_history (
       id, profile_id, tmdb_id, media_type, season, episode,
       progress_seconds, duration_seconds, updated_at,
       title, poster_path, backdrop_path, episode_name
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, ?)
     ON CONFLICT (profile_id, tmdb_id, media_type, COALESCE(season, -1), COALESCE(episode, -1))
     DO UPDATE SET
       progress_seconds = excluded.progress_seconds,
       duration_seconds = CASE
         WHEN excluded.duration_seconds > 0 THEN excluded.duration_seconds
         ELSE watch_history.duration_seconds
       END,
       updated_at = datetime('now'),
       title = COALESCE(excluded.title, watch_history.title),
       poster_path = COALESCE(excluded.poster_path, watch_history.poster_path),
       backdrop_path = COALESCE(excluded.backdrop_path, watch_history.backdrop_path),
       episode_name = COALESCE(excluded.episode_name, watch_history.episode_name)`,
  )
    .bind(
      id,
      profileId,
      tmdbId,
      mediaType,
      season,
      episode,
      progressSeconds,
      durationSeconds,
      optionalText(body.title, 300),
      optionalImagePath(body.posterPath),
      optionalImagePath(body.backdropPath),
      optionalText(body.episodeName, 300),
    )
    .run();

  const saved = await c.env.DB.prepare(
    `SELECT id, profile_id, tmdb_id, media_type, season, episode, progress_seconds, duration_seconds, updated_at,
            title, poster_path, backdrop_path, episode_name
     FROM watch_history
     WHERE profile_id = ? AND tmdb_id = ? AND media_type = ?
       AND COALESCE(season, -1) = COALESCE(?, -1)
       AND COALESCE(episode, -1) = COALESCE(?, -1)`,
  )
    .bind(profileId, tmdbId, mediaType, season, episode)
    .first<WatchHistoryRow>();

  return c.json({ item: mapWatchHistoryRow(saved!) });
});

historyRoutes.delete('/history/:id', async (c) => {
  const user = c.get('user')!;
  const id = c.req.param('id');
  const profileId = c.req.query('profileId')?.trim() || '';

  if (!profileId) {
    return c.json({ error: 'profileId query parameter is required.', code: 'INVALID_INPUT' }, 400);
  }

  const profile = await getAccessibleProfile(c.env.DB, profileId, user.id, c.req.header('X-Profile-Unlock'));
  if (!profile) {
    return c.json({ error: 'Profile not found.', code: 'NOT_FOUND' }, 404);
  }

  const res = await c.env.DB.prepare('DELETE FROM watch_history WHERE id = ? AND profile_id = ?')
    .bind(id, profileId)
    .run();

  return c.json({ deleted: (res.meta.changes ?? 0) > 0, id });
});
