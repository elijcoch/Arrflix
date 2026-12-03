import type { LibraryStatus, MediaRequestResponse, MediaType } from '@arrflix/shared';
import { Hono } from 'hono';
import { isInLibrary, isJellyfinConfigured, proxyLibraryRequest, verifyLibraryHandle } from '../lib/library/jellyfin';
import { activeRequestProvider, isRequested, requestMedia } from '../lib/library/requests';
import { resolveRequestedProfileKidsMode } from '../lib/profilePin';
import { getMediaDetails, isTitleKidSafe } from '../lib/tmdb';
import { requireActiveUser } from '../middleware/auth';
import type { AppEnv } from '../types';

export const libraryRoutes = new Hono<AppEnv>();

libraryRoutes.use('/library/*', requireActiveUser);
libraryRoutes.use('/stream/hls/lib/*', requireActiveUser);

function parseTitle(mediaType: string, tmdbId: string) {
  const id = Number.parseInt(tmdbId, 10);
  return (mediaType === 'movie' || mediaType === 'tv') && Number.isInteger(id) && id > 0
    ? { mediaType: mediaType as MediaType, tmdbId: id }
    : null;
}

libraryRoutes.get('/library/status/:mediaType/:tmdbId', async (c) => {
  const title = parseTitle(c.req.param('mediaType'), c.req.param('tmdbId'));
  if (!title) return c.json({ error: 'Invalid title.', code: 'INVALID_INPUT' }, 400);
  const requestable = activeRequestProvider(c.env) !== null;
  let titleName: string | undefined;
  if (isJellyfinConfigured(c.env)) {
    titleName = await getMediaDetails(c.env, title.mediaType, title.tmdbId).then((d) => d.title).catch(() => undefined);
  }
  const [inLibrary, requested] = await Promise.all([
    isJellyfinConfigured(c.env) ? isInLibrary(c.env, title.mediaType, title.tmdbId, titleName).catch(() => false) : false,
    requestable ? isRequested(c.env, title.mediaType, title.tmdbId) : false,
  ]);
  c.header('Cache-Control', 'private, max-age=60');
  return c.json<LibraryStatus>({ inLibrary, requestable, requested });
});

libraryRoutes.post('/library/request', async (c) => {
  const body = await c.req.json<{ mediaType?: string; tmdbId?: number; season?: number }>().catch(() => null);
  const title = body ? parseTitle(String(body.mediaType), String(body.tmdbId)) : null;
  if (!title) return c.json({ error: 'Invalid title.', code: 'INVALID_INPUT' }, 400);
  if (!activeRequestProvider(c.env)) return c.json({ error: 'Requests aren’t set up on this server.', code: 'REQUESTS_DISABLED' }, 400);
  if (c.env.ALLOW_MEMBER_REQUESTS === 'false' && c.get('user')!.role !== 'admin') {
    return c.json({ error: 'Only the server owner can request titles.', code: 'FORBIDDEN' }, 403);
  }
  // Kids profiles can only request titles they'd be allowed to watch.
  const mode = await resolveRequestedProfileKidsMode(c.env.DB, c.get('user')!.id, c.req.header('X-Profile-Id'), c.req.header('X-Profile-Unlock'));
  if (!mode.ok) return c.json({ error: 'Profile access denied.', code: 'FORBIDDEN' }, 403);
  if (mode.kidsSafe && !(await isTitleKidSafe(c.env, title.mediaType, title.tmdbId))) {
    return c.json({ error: 'This title is rated above what is allowed on Kids profiles.', code: 'KIDS_RESTRICTED' }, 403);
  }
  const season = title.mediaType === 'tv' && Number.isInteger(body?.season) && body!.season! >= 0 ? body!.season : undefined;
  try {
    const message = await requestMedia(c.env, title.mediaType, title.tmdbId, season);
    return c.json<MediaRequestResponse>({ ok: true, message });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Request failed.', code: 'REQUEST_FAILED' }, 502);
  }
});

/** Signed Jellyfin playlist/segment proxy (path sits under /api/stream/hls/ so app cookies apply). */
libraryRoutes.get('/stream/hls/lib/:handle/*', async (c) => {
  if (!isJellyfinConfigured(c.env)) return c.json({ error: 'No media server configured.', code: 'NOT_FOUND' }, 404);
  const itemId = await verifyLibraryHandle(c.env, c.req.param('handle'));
  const url = new URL(c.req.url);
  const prefix = `/api/stream/hls/lib/${c.req.param('handle')}/`;
  const rest = url.pathname.slice(prefix.length);
  if (!itemId || !/^[A-Za-z0-9._/-]{1,200}$/.test(rest) || rest.includes('..')) {
    return c.json({ error: 'Invalid stream path.', code: 'INVALID_INPUT' }, 400);
  }
  return proxyLibraryRequest(c.env, itemId, rest, url.search, c.req.header('Range'));
});
