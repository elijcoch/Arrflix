import { Hono, type Context } from 'hono';
import type {
  AddLiveAddonRequest, LiveAddon, LiveCatalogResponse, LiveCheckResponse, LiveGuideResponse, LiveHomeResponse, LiveResolveResponse,
  LiveSearchResponse, LiveStatusResponse, PlaybackPreferences,
} from '@arrflix/shared';
import { getExecutionContextSafe } from '../lib/edgeCache';
import {
  fetchManifest, isLiveManifest, listLiveAddons, liveCatalog, liveCheck, liveHome, LiveError, liveResolve, liveSearch,
  normalizeManifestUrl, relayResponse,
} from '../lib/live';
import { liveGuide, liveGuideConfig, setLiveGuideConfig } from '../lib/liveGuide';
import { resolveRequestedProfileKidsMode } from '../lib/profilePin';
import { requireActiveUser, requireAdmin } from '../middleware/auth';
import type { AppEnv } from '../types';

export const liveRoutes = new Hono<AppEnv>();

function failure(c: Context<AppEnv>, err: unknown) {
  if (err instanceof LiveError) return c.json({ error: err.message, code: 'LIVE_ERROR' }, err.status);
  console.error(JSON.stringify({ message: 'live tv request failed', error: err instanceof Error ? err.message : String(err) }));
  return c.json({ error: 'Live TV is unavailable right now. Try again shortly.', code: 'LIVE_ERROR' }, 502);
}

/** The profile's preferences, or null for Kids profiles: live channels aren't rated. */
async function liveProfile(c: Context<AppEnv>): Promise<PlaybackPreferences | null> {
  const user = c.get('user');
  if (!user) return null;
  const mode = await resolveRequestedProfileKidsMode(c.env.DB, user.id, c.req.header('X-Profile-Id') || c.req.query('profileId'), c.req.header('X-Profile-Unlock'));
  return !mode.ok || mode.kidsSafe ? null : mode.preferences;
}

const KIDS_BLOCKED = { error: 'Live TV isn’t available on Kids profiles.', code: 'FORBIDDEN' } as const;

liveRoutes.use('/live/*', requireActiveUser);

liveRoutes.get('/live/status', async (c) => {
  const prefs = await liveProfile(c);
  const available = Boolean(prefs) && (await listLiveAddons(c.env, false, prefs!.liveCountry)).length > 0;
  return c.json<LiveStatusResponse>({ available });
});

liveRoutes.get('/live/home', async (c) => {
  const prefs = await liveProfile(c);
  if (!prefs) return c.json<LiveHomeResponse>({ configured: false, rows: [], genres: [] });
  try {
    return c.json<LiveHomeResponse>(await liveHome(c.env, prefs, getExecutionContextSafe(c)));
  } catch (err) {
    return failure(c, err);
  }
});

liveRoutes.get('/live/guide', async (c) => {
  const prefs = await liveProfile(c);
  if (!prefs) return c.json(KIDS_BLOCKED, 403);
  c.header('Cache-Control', 'no-store');
  try {
    return c.json<LiveGuideResponse>(await liveGuide(c.env, prefs, {
      from: c.req.query('from'), q: c.req.query('q'), page: c.req.query('page'),
    }, getExecutionContextSafe(c)));
  } catch (err) {
    return failure(c, err);
  }
});

liveRoutes.get('/live/catalog/:rowId', async (c) => {
  const prefs = await liveProfile(c);
  if (!prefs) return c.json(KIDS_BLOCKED, 403);
  try {
    const row = await liveCatalog(c.env, c.req.param('rowId'), c.req.query('genre') || undefined, prefs, getExecutionContextSafe(c));
    return c.json<LiveCatalogResponse>({ row });
  } catch (err) {
    return failure(c, err);
  }
});

liveRoutes.get('/live/search', async (c) => {
  const prefs = await liveProfile(c);
  if (!prefs) return c.json<LiveSearchResponse>({ channels: [] });
  try {
    return c.json<LiveSearchResponse>({ channels: await liveSearch(c.env, c.req.query('q') ?? '', prefs, getExecutionContextSafe(c)) });
  } catch (err) {
    return failure(c, err);
  }
});

// Measure channels' stream quality (the Live TV page asks for channels it hasn't seen checked).
liveRoutes.post('/live/check', async (c) => {
  const prefs = await liveProfile(c);
  if (!prefs) return c.json(KIDS_BLOCKED, 403);
  const body = await c.req.json<{ channelIds?: unknown }>().catch(() => null);
  const ids = Array.isArray(body?.channelIds)
    ? body!.channelIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 500).slice(0, 12)
    : [];
  if (!ids.length) return c.json({ error: 'Choose channels to check.', code: 'INVALID_INPUT' }, 400);
  try {
    return c.json<LiveCheckResponse>({ results: await liveCheck(c.env, ids, prefs, getExecutionContextSafe(c)) });
  } catch (err) {
    return failure(c, err);
  }
});

liveRoutes.post('/live/resolve', async (c) => {
  const prefs = await liveProfile(c);
  if (!prefs) return c.json(KIDS_BLOCKED, 403);
  const body = await c.req.json<{ channelId?: string }>().catch(() => null);
  if (!body?.channelId || typeof body.channelId !== 'string' || body.channelId.length > 500) {
    return c.json({ error: 'Choose a channel.', code: 'INVALID_INPUT' }, 400);
  }
  try {
    const { filtered, otherLanguage, ...resolved } = await liveResolve(c.env, body.channelId, prefs, getExecutionContextSafe(c));
    if (!resolved.streams.length) {
      if (filtered > 0 && prefs.liveMinQuality !== 'any') {
        return c.json({ error: `This channel has no ${prefs.liveMinQuality} stream right now. Lower the minimum quality in Live TV settings to watch it anyway.`, code: 'BELOW_MIN_QUALITY' }, 404);
      }
      if (otherLanguage > 0 && prefs.liveLanguage !== 'all') {
        const wanted = prefs.liveLanguage === 'es' ? 'Spanish' : 'US or English-language';
        return c.json({ error: `This channel only has streams from other countries or in other languages right now, not a ${wanted} feed. Set Channel language to Both in Live TV settings to watch them anyway.`, code: 'OTHER_LANGUAGE_ONLY' }, 404);
      }
      return c.json({ error: 'This channel isn’t broadcasting right now.', code: 'NO_STREAMS' }, 404);
    }
    c.header('Cache-Control', 'no-store');
    return c.json<LiveResolveResponse>(resolved);
  } catch (err) {
    return failure(c, err);
  }
});

liveRoutes.get('/live/relay/:token', async (c) => relayResponse(c.env, c.req.param('token'), c.req.header('Range'), new URL(c.req.url).searchParams));

// ---- Admin: manage live TV addons --------------------------------------------------------------

liveRoutes.use('/admin/live-addons', requireActiveUser, requireAdmin);
liveRoutes.use('/admin/live-addons/*', requireActiveUser, requireAdmin);
liveRoutes.use('/admin/live-guide', requireActiveUser, requireAdmin);

liveRoutes.use('/admin/live-diagnostics', requireActiveUser, requireAdmin);

/**
 * How the outside services live TV and anime search depend on answer this Worker (they can treat
 * Cloudflare's servers differently from a home connection). Status codes and timings only.
 */
liveRoutes.get('/admin/live-diagnostics', async (c) => {
  const check = async (name: string, run: () => Promise<string>) => {
    const started = Date.now();
    try {
      return { name, ok: true, result: await run(), ms: Date.now() - started };
    } catch (error) {
      return { name, ok: false, result: error instanceof Error ? error.message.slice(0, 160) : String(error), ms: Date.now() - started };
    }
  };
  const status = async (url: string, init?: RequestInit) => {
    const res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(8000) });
    const body = await res.text().catch(() => '');
    return { status: res.status, body };
  };
  const results = await Promise.all([
    check('Pluto TV session', async () => {
      const { status: code, body } = await status('https://boot.pluto.tv/v4/start?appName=web&appVersion=9.10.0&deviceVersion=133.0.0&deviceModel=web&deviceMake=chrome&deviceType=web&clientModelNumber=1.0.0&serverSideAds=false&clientID=' + crypto.randomUUID(), { headers: { 'User-Agent': 'Mozilla/5.0' } });
      return `HTTP ${code}${/"sessionToken"/.test(body) ? ', session issued' : ''}`;
    }),
    check('Plex anonymous token', async () => {
      const id = crypto.randomUUID().replace(/-/g, '');
      const { status: code, body } = await status(`https://clients.plex.tv/api/v2/users/anonymous?X-Plex-Product=Plex%20Web&X-Plex-Client-Identifier=${id}`, {
        method: 'POST', headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0', 'X-Plex-Product': 'Plex Web', 'X-Plex-Version': '4.150.0', 'X-Plex-Client-Identifier': id, 'X-Plex-Platform': 'Web' },
      });
      return `HTTP ${code}${/"authToken"/.test(body) ? ', token issued' : ''}`;
    }),
    check('jmp2.uk redirect (Samsung TV Plus)', async () => `HTTP ${(await status('https://jmp2.uk/stvp-USBC1000017D8', { headers: { 'User-Agent': 'okhttp/4.12.0' } })).status}`),
    check('ARM anime mapping', async () => {
      const { status: code, body } = await status('https://arm.haglund.dev/api/v2/themoviedb?id=37854');
      return `HTTP ${code}${/"kitsu":\s*12/.test(body) ? ', One Piece found' : ''}`;
    }),
    check('Torrentio (anime by Kitsu ID)', async () => {
      const { status: code, body } = await status('https://torrentio.strem.fun/stream/series/kitsu:12:44.json', { headers: { 'User-Agent': 'Arrflix/1.0' } });
      return `HTTP ${code}, ${(body.match(/"infoHash"/g) ?? []).length} streams`;
    }),
  ]);
  c.header('Cache-Control', 'no-store');
  return c.json({ checkedAt: new Date().toISOString(), results });
});

liveRoutes.get('/admin/live-guide', async (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json(await liveGuideConfig(c.env));
});

liveRoutes.put('/admin/live-guide', async (c) => {
  const body = await c.req.json<{ xmltvUrl?: unknown }>().catch(() => null);
  const input = body?.xmltvUrl;
  if (input !== null && (typeof input !== 'string' || !input.trim() || input.length > 4000)) {
    return c.json({ error: 'Enter an XMLTV feed URL.', code: 'INVALID_INPUT' }, 400);
  }
  try {
    c.header('Cache-Control', 'no-store');
    return c.json(await setLiveGuideConfig(c.env, input, getExecutionContextSafe(c)));
  } catch (err) {
    return failure(c, err);
  }
});

liveRoutes.get('/admin/live-addons', async (c) => {
  const addons = await listLiveAddons(c.env, true);
  // Built-in addons are only known by URL; show their real names and whether they answer.
  const named = await Promise.all(addons.map(async (addon) => {
    if (!addon.builtIn) return addon;
    const manifest = await fetchManifest(addon.manifestUrl, getExecutionContextSafe(c)).catch(() => null);
    return manifest
      ? { ...addon, name: manifest.name?.trim() || addon.name }
      : { ...addon, error: 'The addon isn’t answering right now.' };
  }));
  return c.json<{ addons: LiveAddon[] }>({ addons: named });
});

liveRoutes.post('/admin/live-addons', async (c) => {
  const body = await c.req.json<AddLiveAddonRequest>().catch(() => null);
  const manifestUrl = typeof body?.manifestUrl === 'string' && body.manifestUrl.length <= 4000 ? normalizeManifestUrl(body.manifestUrl) : null;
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
