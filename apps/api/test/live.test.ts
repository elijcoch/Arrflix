import type { AuthSession, LiveCheckResponse, LiveHomeResponse, LiveResolveResponse, LiveSearchResponse } from '@arrflix/shared';
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { filterVariants, isSpanishChannel, playlistHeight, playlistInfo, rewritePlaylist, relaySecret, streamFormat, verifyRelay } from '../src/lib/live';
import type { AppBindings } from '../src/types';

const ADDON = 'https://live.addon.test';
const bindings = env as unknown as AppBindings;

function call(path: string, init: RequestInit = {}, overrides: Partial<AppBindings> = {}) {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('Content-Type', 'application/json');
  // No built-in addons (wrangler.jsonc lists USA TV Next) so only the mocked addon answers.
  return Promise.resolve(app.fetch(new Request(`http://localhost${path}`, { ...init, headers }), { ...bindings, LIVE_TV_ADDONS: '', ...overrides }));
}

const manifest = {
  id: 'test.live', name: 'Test Live', types: ['tv'], resources: ['catalog', 'meta', 'stream'],
  catalogs: [
    { type: 'tv', id: 'all', name: 'All Channels', extra: [{ name: 'search' }, { name: 'genre', options: ['News', 'Sports', 'Latino'] }] },
    { type: 'tv', id: 'needs-search', name: 'Search only', extra: [{ name: 'search', isRequired: true }] },
  ],
};
const metas = [
  { id: 'news1', type: 'tv', name: 'Arrflix News', poster: `${ADDON}/news.png`, genres: ['News'] },
  { id: 'sport:1', type: 'tv', name: 'Arrflix Sports', logo: `${ADDON}/sport.png`, genres: ['Sports'] },
  { id: 'canal', type: 'tv', name: 'Canal Uno', genres: ['Latino'] },
];
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\nlow/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1920x1080\nhigh/index.m3u8\n';

function mockAddon() {
  const requested: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    requested.push(url.toString());
    if (url.origin === ADDON) {
      if (url.pathname === '/manifest.json') return Response.json(manifest);
      if (url.pathname === '/catalog/tv/all.json') return Response.json({ metas });
      if (url.pathname.startsWith('/catalog/tv/all/search=')) return Response.json({ metas: metas.slice(1) });
      if (url.pathname.startsWith('/catalog/tv/all/genre=News')) return Response.json({ metas: metas.slice(0, 1) });
      if (url.pathname === '/meta/tv/sport%3A1.json') return Response.json({ meta: metas[1] });
      if (url.pathname === '/stream/tv/sport%3A1.json') {
        return Response.json({ streams: [
          { name: 'Raw', url: 'http://cdn.test/live/1.ts' },
          { name: 'HD', title: 'Main feed', url: 'https://cdn.test/hls/master.m3u8', behaviorHints: { proxyHeaders: { request: { Referer: 'https://tv.test/', Host: 'evil' } } } },
          { name: 'Torrent', infoHash: 'ab'.repeat(20) },
          { name: 'Audio', url: 'https://cdn.test/radio.m3u8' },
        ] });
      }
      if (url.pathname === '/stream/tv/news1.json') return Response.json({ streams: [] });
      if (url.pathname === '/stream/tv/canal.json') return Response.json({ streams: [{ name: 'SD', url: 'https://cdn.test/canal.m3u8' }] });
    }
    if (url.toString() === 'https://cdn.test/hls/master.m3u8') {
      expect(new Headers(init?.headers).get('Referer')).toBe('https://tv.test/');
      return new Response(MASTER, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    }
    if (url.toString() === 'https://cdn.test/canal.m3u8') {
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360\nsd.m3u8\n', { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    }
    if (url.toString() === 'http://cdn.test/live/1.ts') return new Response(new Uint8Array([0x47, 0x40, 0, 0x10]), { headers: { 'Content-Type': 'video/mp2t' } });
    throw new Error(`Unexpected fetch ${url}`);
  });
  return requested;
}

describe('live TV addons', () => {
  let adminHeaders: Record<string, string> = {};
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    const me = await (await call('/api/auth/me')).json<AuthSession>();
    adminHeaders = { 'X-Profile-Id': me.profiles[0]!.id };
  });
  afterEach(() => vi.restoreAllMocks());

  it('adds live addons, lists their channel rows and searches them', async () => {
    mockAddon();
    const added = await call('/api/admin/live-addons', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ manifestUrl: `${ADDON}/manifest.json` }) });
    expect(added.status).toBe(201);
    const duplicate = await call('/api/admin/live-addons', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ manifestUrl: `${ADDON}/` }) });
    expect(duplicate.status).toBe(409);

    const home = await (await call('/api/live/home', { headers: adminHeaders })).json<LiveHomeResponse>();
    expect(home.configured).toBe(true);
    // One row per category; the search-only catalog can't be listed without a query. Spanish
    // channels are hidden for an English profile.
    expect(home.rows.map((row) => [row.title, row.genre])).toEqual([['News', 'News'], ['Sports', 'Sports']]);
    expect(home.genres).toEqual(['News', 'Sports', 'Latino']);
    expect(home.rows.flatMap((row) => row.channels.map((channel) => channel.name))).toEqual(['Arrflix News', 'Arrflix Sports']);

    const search = await (await call('/api/live/search?q=sport', { headers: adminHeaders })).json<LiveSearchResponse>();
    expect(search.channels.map((channel) => channel.name)).toEqual(['Arrflix Sports']);

    const genre = await (await call(`/api/live/catalog/${encodeURIComponent(home.rows[0]!.id)}?genre=News`, { headers: adminHeaders })).json<{ row: { channels: unknown[] } }>();
    expect(genre.row.channels).toHaveLength(1);
  });

  it('measures channel quality and hides channels below the profile minimum', async () => {
    mockAddon();
    const home = await (await call('/api/live/home', { headers: adminHeaders })).json<LiveHomeResponse>();
    const ids = home.rows.flatMap((row) => row.channels.map((channel) => channel.id));
    const check = await (await call('/api/live/check', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ channelIds: ids }) })).json<LiveCheckResponse>();
    const byName = (name: string) => check.results[ids.find((id) => home.rows.some((row) => row.channels.some((ch) => ch.id === id && ch.name === name)))!];
    expect(byName('Arrflix Sports')).toEqual({ status: 'ok', quality: 1080 });
    expect(byName('Arrflix News')!.status).toBe('below'); // no streams at all

    const after = await (await call('/api/live/home', { headers: adminHeaders })).json<LiveHomeResponse>();
    expect(after.rows.map((row) => row.title)).toEqual(['Sports']);
    expect(after.rows[0]!.channels[0]!.quality).toBe(1080);

    // Spanish profile: only Spanish channels; its 360p channel is below 1080p until the minimum is lowered.
    await call(`/api/profiles/${adminHeaders['X-Profile-Id']}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ preferences: { liveLanguage: 'es' } }) });
    const spanish = await (await call('/api/live/home', { headers: adminHeaders })).json<LiveHomeResponse>();
    const canal = spanish.rows.flatMap((row) => row.channels);
    expect(canal.map((channel) => channel.name)).toEqual(['Canal Uno']);
    const canalCheck = await (await call('/api/live/check', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ channelIds: [canal[0]!.id] }) })).json<LiveCheckResponse>();
    expect(canalCheck.results[canal[0]!.id]).toEqual({ status: 'below', quality: 360 });
    const refused = await call('/api/live/resolve', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ channelId: canal[0]!.id }) });
    expect(refused.status).toBe(404);
    expect((await refused.json<{ code: string }>()).code).toBe('BELOW_MIN_QUALITY');

    await call(`/api/profiles/${adminHeaders['X-Profile-Id']}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ preferences: { liveLanguage: 'all', liveMinQuality: 'any', liveHiddenGenres: ['News'] } }) });
    const all = await (await call('/api/live/home', { headers: adminHeaders })).json<LiveHomeResponse>();
    expect(all.rows.map((row) => row.title)).toEqual(['Sports', 'Latino']);
    await call(`/api/profiles/${adminHeaders['X-Profile-Id']}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ preferences: { liveLanguage: 'en', liveMinQuality: '1080p', liveHiddenGenres: [] } }) });
  });

  it('resolves a channel to playable streams, HLS first, each with a signed relay', async () => {
    mockAddon();
    const home = await (await call('/api/live/home', { headers: adminHeaders })).json<LiveHomeResponse>();
    const channel = home.rows[0]!.channels.find((entry) => entry.name === 'Arrflix Sports')!;
    const res = await call('/api/live/resolve', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ channelId: channel.id }) });
    expect(res.status).toBe(200);
    const body = await res.json<LiveResolveResponse>();
    // Default minimum is 1080p: the raw TS feed (resolution unknown) and the audio-only entry are left out.
    expect(body.streams.map((stream) => [stream.format, stream.height])).toEqual([['hls', 1080]]);
    expect(body.streams[0]!.title).toMatch(/^1080p/);
    expect(body.streams[0]!.headers).toEqual({ Referer: 'https://tv.test/' });

    const playlist = await call(body.streams[0]!.relayUrl, { headers: adminHeaders });
    expect(playlist.status).toBe(200);
    const lines = (await playlist.text()).split('\n');
    // The 720p variant is dropped so the player can't fall below 1080p.
    expect(lines.filter((line) => line.startsWith('#EXT-X-STREAM-INF'))).toEqual(['#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1920x1080']);
    const variant = lines[2]!;
    expect(variant).toMatch(/^\/api\/live\/relay\//);
    const payload = await verifyRelay(await relaySecret(bindings), variant.slice('/api/live/relay/'.length));
    expect(payload).toMatchObject({ u: 'https://cdn.test/hls/high/index.m3u8', h: { Referer: 'https://tv.test/' }, q: 1080 });

    // With no minimum, the raw MPEG-TS feed is offered after HLS.
    await call(`/api/profiles/${adminHeaders['X-Profile-Id']}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ preferences: { liveMinQuality: 'any' } }) });
    const any = await (await call('/api/live/resolve', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ channelId: channel.id }) })).json<LiveResolveResponse>();
    expect(any.streams.map((stream) => stream.format)).toEqual(['hls', 'mpegts']);
    await call(`/api/profiles/${adminHeaders['X-Profile-Id']}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ preferences: { liveMinQuality: '1080p' } }) });

    // Tampered links and requests without a session are refused.
    expect((await call(`${body.streams[0]!.relayUrl.slice(0, -2)}xx`, { headers: adminHeaders })).status).toBe(404);
  });

  it('rewrites playlist URIs, including key and media attributes', async () => {
    const key = await relaySecret(bindings);
    const out = await rewritePlaylist(key, '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:6,\nseg1.ts\n', 'https://cdn.test/a/b.m3u8');
    const [, keyLine, , segment] = out.split('\n');
    expect((await verifyRelay(key, keyLine!.match(/URI="\/api\/live\/relay\/([^"]+)"/)![1]!))?.u).toBe('https://cdn.test/a/key.bin');
    expect((await verifyRelay(key, segment!.slice('/api/live/relay/'.length)))?.u).toBe('https://cdn.test/a/seg1.ts');
  });

  it('reads playlist quality and filters variants', () => {
    expect(playlistHeight(MASTER)).toBe(1080);
    expect(playlistHeight('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x800\na.m3u8')).toBe(1080);
    expect(playlistHeight('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="mp4a.40.2"\na.m3u8')).toBe(-2);
    expect(playlistHeight('#EXTM3U\n#EXTINF:6,\nseg.ts')).toBe(0);
    // Same height: H.264 is reported over HEVC.
    expect(playlistInfo('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="hvc1.1.6.L120.B0,mp4a.40.2",RESOLUTION=1920x1080\na.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080\nb.m3u8')).toEqual({ height: 1080, codec: 'avc1.640028' });
    expect(filterVariants(MASTER.split('\n'), 1080).join('\n')).toBe('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1920x1080\nhigh/index.m3u8\n');
    // Nothing meets the minimum: keep everything rather than an empty playlist.
    expect(filterVariants(MASTER.split('\n'), 2160)).toEqual(MASTER.split('\n'));
    expect(isSpanishChannel({ name: 'Telemundo', genres: [] })).toBe(true);
    expect(isSpanishChannel({ name: 'CNN', genres: ['News'] })).toBe(false);
  });

  it('detects stream formats', () => {
    expect(streamFormat('https://x.test/live/index.m3u8?token=1')).toBe('hls');
    expect(streamFormat('http://x.test/live/user/pass/123.ts')).toBe('mpegts');
    expect(streamFormat('https://x.test/movie.mp4')).toBe('direct');
  });

  it('refuses addons without live TV and hides live TV from Kids profiles', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ id: 'vod', types: ['movie'], resources: ['stream'], catalogs: [] }));
    const res = await call('/api/admin/live-addons', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ manifestUrl: 'https://vod.addon.test/manifest.json' }) });
    expect(res.status).toBe(400);

    const kids = await call('/api/profiles', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ name: 'Kid', isKids: true }) });
    const kidId = (await kids.json<{ profile: { id: string } }>()).profile.id;
    const status = await (await call('/api/live/status', { headers: { 'X-Profile-Id': kidId } })).json<{ available: boolean }>();
    expect(status.available).toBe(false);
  });
});
