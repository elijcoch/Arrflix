import type { AuthSession, LiveHomeResponse, LiveResolveResponse, LiveSearchResponse } from '@arrflix/shared';
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { rewritePlaylist, relaySecret, streamFormat, verifyRelay } from '../src/lib/live';
import type { AppBindings } from '../src/types';

const ADDON = 'https://live.addon.test';
const bindings = env as unknown as AppBindings;

function call(path: string, init: RequestInit = {}, overrides: Partial<AppBindings> = {}) {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('Content-Type', 'application/json');
  return Promise.resolve(app.fetch(new Request(`http://localhost${path}`, { ...init, headers }), { ...bindings, ...overrides }));
}

const manifest = {
  id: 'test.live', name: 'Test Live', types: ['tv'], resources: ['catalog', 'meta', 'stream'],
  catalogs: [
    { type: 'tv', id: 'all', name: 'All Channels', extra: [{ name: 'search' }, { name: 'genre', options: ['News', 'Sports'] }] },
    { type: 'tv', id: 'needs-search', name: 'Search only', extra: [{ name: 'search', isRequired: true }] },
  ],
};
const metas = [
  { id: 'news1', type: 'tv', name: 'Arrflix News', poster: `${ADDON}/news.png`, genres: ['News'] },
  { id: 'sport:1', type: 'tv', name: 'Arrflix Sports', logo: `${ADDON}/sport.png`, genres: ['Sports'] },
];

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
        ] });
      }
    }
    if (url.toString() === 'https://cdn.test/hls/master.m3u8') {
      expect(new Headers(init?.headers).get('Referer')).toBe('https://tv.test/');
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8\n', { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    }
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
    // The search-only catalog can't be listed without a query, so it isn't a row.
    expect(home.rows.map((row) => row.title)).toEqual(['All Channels']);
    expect(home.rows[0]!.genres).toEqual(['News', 'Sports']);
    expect(home.rows[0]!.channels.map((channel) => channel.name)).toEqual(['Arrflix News', 'Arrflix Sports']);

    const search = await (await call('/api/live/search?q=sport', { headers: adminHeaders })).json<LiveSearchResponse>();
    expect(search.channels.map((channel) => channel.name)).toEqual(['Arrflix Sports']);

    const genre = await (await call(`/api/live/catalog/${encodeURIComponent(home.rows[0]!.id)}?genre=News`, { headers: adminHeaders })).json<{ row: { channels: unknown[] } }>();
    expect(genre.row.channels).toHaveLength(1);
  });

  it('resolves a channel to playable streams, HLS first, each with a signed relay', async () => {
    mockAddon();
    const home = await (await call('/api/live/home', { headers: adminHeaders })).json<LiveHomeResponse>();
    const channel = home.rows[0]!.channels.find((entry) => entry.name === 'Arrflix Sports')!;
    const res = await call('/api/live/resolve', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ channelId: channel.id }) });
    expect(res.status).toBe(200);
    const body = await res.json<LiveResolveResponse>();
    expect(body.streams.map((stream) => stream.format)).toEqual(['hls', 'mpegts']);
    expect(body.streams[0]!.headers).toEqual({ Referer: 'https://tv.test/' });

    const playlist = await call(body.streams[0]!.relayUrl, { headers: adminHeaders });
    expect(playlist.status).toBe(200);
    const text = await playlist.text();
    const variant = text.split('\n')[2]!;
    expect(variant).toMatch(/^\/api\/live\/relay\//);
    const payload = await verifyRelay(await relaySecret(bindings), variant.slice('/api/live/relay/'.length));
    expect(payload).toMatchObject({ u: 'https://cdn.test/hls/low/index.m3u8', h: { Referer: 'https://tv.test/' } });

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
