import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { CAST_MEDIA_PATH, castMediaTarget, verifyCastMediaToken } from '../lib/castPlayback';
import { proxyDirectDownload, proxyHlsManifest } from '../lib/debrid/torbox';
import { rewriteHlsUris } from '../lib/hls';
import { isJellyfinConfigured, proxyLibraryRequest, verifyLibraryHandle } from '../lib/library/jellyfin';
import type { AppEnv } from '../types';

export const castMediaRoutes = new Hono<AppEnv>();

castMediaRoutes.use(`${CAST_MEDIA_PATH}/*`, cors({
  origin: '*',
  allowMethods: ['GET', 'HEAD', 'OPTIONS'],
  allowHeaders: ['Range'],
  exposeHeaders: ['Accept-Ranges', 'Content-Length', 'Content-Range'],
}));

castMediaRoutes.get(`${CAST_MEDIA_PATH}/:token/*`, async (c) => {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');

  const token = c.req.param('token');
  const path = c.req.path.slice(`${CAST_MEDIA_PATH}/${token}/`.length);
  const target = castMediaTarget(path);
  if (!target || !(await verifyCastMediaToken(c.env, target, token))) {
    return c.json({ error: 'This Cast stream is invalid or has expired.', code: 'NOT_FOUND' }, 404);
  }

  const range = c.req.header('Range');
  try {
    if (target.kind === 'direct') return await proxyDirectDownload(c.env, target.handle, range);
    if (target.kind === 'hls') return await proxyHlsManifest(c.env, target.handle);

    const itemId = isJellyfinConfigured(c.env) && await verifyLibraryHandle(c.env, target.handle);
    if (!itemId) return c.json({ error: 'This Cast stream is no longer available.', code: 'NOT_FOUND' }, 404);

    const response = await proxyLibraryRequest(c.env, itemId, target.file, new URL(c.req.url).search, range);
    if (!response.ok) return c.json({ error: 'The media server could not load this Cast stream.', code: 'CAST_MEDIA_ERROR' }, 502);
    if (!target.file.endsWith('.m3u8')) return response;

    const jellyfinItem = new URL(`${c.env.JELLYFIN_URL!.trim().replace(/\/+$/, '')}/Videos/${itemId}/`);
    const playlistUrl = new URL(target.file, jellyfinItem);
    const playlist = rewriteHlsUris(await response.text(), (uri) => {
      const url = new URL(uri, playlistUrl);
      const file = url.pathname.slice(jellyfinItem.pathname.length);
      if (url.origin !== jellyfinItem.origin || !url.pathname.toLowerCase().startsWith(jellyfinItem.pathname.toLowerCase()) ||
          !castMediaTarget(`${target.scope}/${file}`)) {
        throw new Error('Playlist references a resource outside this stream.');
      }
      url.searchParams.delete('api_key');
      return `${CAST_MEDIA_PATH}/${token}/${target.scope}/${file}${url.search}`;
    });
    return new Response(playlist, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
  } catch {
    return c.json({ error: 'The server could not load this Cast stream.', code: 'CAST_MEDIA_ERROR' }, 502);
  }
});
