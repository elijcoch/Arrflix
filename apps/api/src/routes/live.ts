import { Hono, type Context } from 'hono';
import type {
  AddLiveAddonRequest, LiveAddon, LiveCatalogResponse, LiveHomeResponse, LiveResolveResponse, LiveSearchResponse,
  LiveStatusResponse,
} from '@arrflix/shared';
import { getExecutionContextSafe } from '../lib/edgeCache';
import {
  fetchManifest, isLiveManifest, listLiveAddons, liveCatalog, liveHome, LiveError, liveResolve, liveSearch,
  normalizeManifestUrl, relayResponse,
} from '../lib/live';
import { resolveRequestedProfileKidsMode } from '../lib/profilePin';
import { requireActiveUser, requireAdmin } from '../middleware/auth';
import type { AppEnv } from '../types';

export const liveRoutes = new Hono<AppEnv>();

function failure(c: Context<AppEnv>, err: unknown) {
  if (err instanceof LiveError) return c.json({ error: err.message, code: 'LIVE_ERROR' }, err.status);
  console.error(JSON.stringify({ message: 'live tv request failed', error: err instanceof Error ? err.message : String(err) }));
  return c.json({ error: 'Live TV is unavailable right now. Try again shortly.', code: 'LIVE_ERROR' }, 502);
}

/** Live channels aren't rated, so Kids profiles don't get live TV. */
async function kidsBlocked(c: Context<AppEnv>): Promise<boolean> {
  const user = c.get('user');
  if (!user) return true;
  const mode = await resolveRequestedProfileKidsMode(c.env.DB, user.id, c.req.header('X-Profile-Id') || c.req.query('profileId'), c.req.header('X-Profile-Unlock'));
  return !mode.ok || mode.kidsSafe;
}

liveRoutes.use('/live/*', requireActiveUser);

liveRoutes.get('/live/status', async (c) => {
  const available = !(await kidsBlocked(c)) && (await listLiveAddons(c.env)).length > 0;
  return c.json<LiveStatusResponse>({ available });
});

liveRoutes.get('/live/home', async (c) => {
  if (await kidsBlocked(c)) return c.json<LiveHomeResponse>({ configured: false, rows: [] });
  try {
    return c.json<LiveHomeResponse>(await liveHome(c.env, getExecutionContextSafe(c)));
  } catch (err) {
    return failure(c, err);
  }
});

liveRoutes.get('/live/catalog/:rowId', async (c) => {
  if (await kidsBlocked(c)) return c.json({ error: 'Live TV isn’t available on Kids profiles.', code: 'FORBIDDEN' }, 403);
  try {
    const row = await liveCatalog(c.env, c.req.param('rowId'), c.req.query('genre') || undefined, getExecutionContextSafe(c));
    return c.json<LiveCatalogResponse>({ row });
  } catch (err) {
    return failure(c, err);
  }
});

liveRoutes.get('/live/search', async (c) => {
  if (await kidsBlocked(c)) return c.json<LiveSearchResponse>({ channels: [] });
  try {
    return c.json<LiveSearchResponse>({ channels: await liveSearch(c.env, c.req.query('q') ?? '', getExecutionContextSafe(c)) });
  } catch (err) {
    return failure(c, err);
  }
});

liveRoutes.post('/live/resolve', async (c) => {
  if (await kidsBlocked(c)) return c.json({ error: 'Live TV isn’t available on Kids profiles.', code: 'FORBIDDEN' }, 403);
  const body = await c.req.json<{ channelId?: string }>().catch(() => null);
  if (!body?.channelId || typeof body.channelId !== 'string' || body.channelId.length > 500) {
    return c.json({ error: 'Choose a channel.', code: 'INVALID_INPUT' }, 400);
  }
  try {
    const resolved = await liveResolve(c.env, body.channelId, getExecutionContextSafe(c));
    if (!resolved.streams.length) return c.json({ error: 'This channel isn’t broadcasting right now.', code: 'NO_STREAMS' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json<LiveResolveResponse>(resolved);
  } catch (err) {
    return failure(c, err);
  }
});

// The token is signed by this server and only covers URLs an addon returned (see lib/live.ts).
liveRoutes.get('/live/relay/:token', async (c) => relayResponse(c.env, c.req.param('token'), c.req.header('Range')));

// ---- Admin: manage live TV addons --------------------------------------------------------------

liveRoutes.use('/admin/live-addons', requireActiveUser, requireAdmin);
liveRoutes.use('/admin/live-addons/*', requireActiveUser, requireAdmin);

liveRoutes.get('/admin/live-addons', async (c) => c.json<{ addons: LiveAddon[] }>({ addons: await listLiveAddons(c.env, true) }));

liveRoutes.post('/admin/live-addons', async (c) => {
  const body = await c.req.json<AddLiveAddonRequest>().catch(() => null);
  const manifestUrl = body?.manifestUrl ? normalizeManifestUrl(body.manifestUrl) : null;
  if (!manifestUrl) return c.json({ error: 'Paste the addon’s manifest URL (ending in manifest.json).', code: 'INVALID_INPUT' }, 400);
  let name: string;
  try {
    const manifest = await fetchManifest(manifestUrl, getExecutionContextSafe(c));
    if (!isLiveManifest(manifest)) {
      return c.json({ error: 'That addon doesn’t offer live TV channels (it has no “tv” catalogs with streams).', code: 'NOT_LIVE_ADDON' }, 400);
    }
    name = (manifest.name ?? new URL(manifestUrl).hostname).trim().slice(0, 80);
  } catch {
    return c.json({ error: 'Couldn’t read that addon. Check the URL and that the addon is online.', code: 'ADDON_UNREACHABLE' }, 400);
  }
  const existing = await c.env.DB.prepare('SELECT id FROM live_addons WHERE manifest_url = ?').bind(manifestUrl).first<{ id: string }>();
  if (existing) return c.json({ error: 'That addon is already added.', code: 'DUPLICATE' }, 409);
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
  const position = (await c.env.DB.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS next FROM live_addons').first<{ next: number }>())?.next ?? 1;
  await c.env.DB.prepare('INSERT INTO live_addons (id, manifest_url, name, enabled, position, created_at) VALUES (?, ?, ?, 1, ?, ?)')
    .bind(id, manifestUrl, name, position, Math.floor(Date.now() / 1000)).run();
  return c.json<{ addon: LiveAddon }>({ addon: { id, name, manifestUrl, enabled: true, builtIn: false } }, 201);
});

liveRoutes.patch('/admin/live-addons/:id', async (c) => {
  const body = await c.req.json<{ enabled?: boolean }>().catch(() => null);
  if (typeof body?.enabled !== 'boolean') return c.json({ error: 'Nothing to change.', code: 'INVALID_INPUT' }, 400);
  const result = await c.env.DB.prepare('UPDATE live_addons SET enabled = ? WHERE id = ?').bind(body.enabled ? 1 : 0, c.req.param('id')).run();
  if (!result.meta.changes) return c.json({ error: 'Addon not found.', code: 'NOT_FOUND' }, 404);
  return c.json({ ok: true });
});

liveRoutes.delete('/admin/live-addons/:id', async (c) => {
  const result = await c.env.DB.prepare('DELETE FROM live_addons WHERE id = ?').bind(c.req.param('id')).run();
  if (!result.meta.changes) return c.json({ error: 'Addon not found.', code: 'NOT_FOUND' }, 404);
  return c.json({ ok: true });
});
