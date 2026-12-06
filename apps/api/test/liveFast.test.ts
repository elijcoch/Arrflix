import type { AuthSession, LiveHomeResponse, LiveResolveResponse } from '@arrflix/shared';
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { clearFastLineupCache } from '../src/lib/liveFast';
import type { AppBindings } from '../src/types';

const bindings = env as unknown as AppBindings;

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('Content-Type', 'application/json');
  return Promise.resolve(app.fetch(new Request(`http://localhost${path}`, { ...init, headers }), { ...bindings, LIVE_TV_ADDONS: '' }));
}

const MASTER_1080 = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nhd/index.m3u8\n';
const PLUTO_MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3321280\n3321280/playlist.m3u8?sid=s1\n';
const PLUTO_VARIANT = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.pluto.test/channel.key"\n#EXTINF:6,\nhttps://cdn.pluto.test/segment.ts\n';
const PLUTO_KEY = Uint8Array.from({ length: 16 }, (_, index) => 0xf0 + index);

describe('Free US TV', () => {
  let profileHeaders: Record<string, string> = {};
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    const me = await (await call('/api/auth/me')).json<AuthSession>();
    profileHeaders = { 'X-Profile-Id': me.profiles[0]!.id };
    const channels = [
      { id: 'cbs-news-24-7', data: { name: 'CBS News 24/7', logo: 'https://img.test/cbs.png', description: null, genre: 'News', sources: [['pluto', 'plutoCbs1'], ['samsung', 'USBA300012345']] } },
      { id: 'cine-latino', data: { name: 'Cine Latino', logo: null, description: null, genre: 'Latino', sources: [['plex', 'plexCine1', 'grid1']] } },
      { id: 'cbc-news', data: { name: 'CBC News', logo: null, description: null, genre: 'News', origin: 'ca', sources: [['samsung', 'USBC000000CBC']] } },
      { id: 'ca.ctv-news', region: 'ca', data: { name: 'CTV News', logo: null, description: null, genre: 'News', sources: [['samsung', 'CABC000000CTV']] } },
    ];
    for (const [position, channel] of channels.entries()) {
      await env.DB.prepare('INSERT INTO live_fast_channels (id, position, data, region) VALUES (?, ?, ?, ?)')
        .bind(channel.id, position, JSON.stringify(channel.data), channel.region ?? 'us').run();
    }
    await env.DB.prepare('INSERT INTO live_fast_channels (id, position, data, region) VALUES (?, -1, ?, ?)')
      .bind('ca._headers', JSON.stringify({ plex: '192.206.151.131' }), 'ca').run();
    await env.DB.prepare('INSERT OR REPLACE INTO live_fast_meta (id, generated_at) VALUES (1, ?)').bind(1_700_000_000).run();
    clearFastLineupCache();
  });
  afterEach(() => vi.restoreAllMocks());

  it('lists its channels by category, Spanish ones only for Spanish profiles', async () => {
    const home = await (await call('/api/live/home', { headers: profileHeaders })).json<LiveHomeResponse>();
    const fast = home.rows.filter((row) => row.addonName === 'Free US TV');
    expect(fast.map((row) => row.title)).toEqual(['News']);
    expect(fast[0]!.channels.map((channel) => channel.id)).toEqual(['fastus:cbs-news-24-7']);
    expect(home.genres).toEqual(expect.arrayContaining(['News', 'Latino']));
  });

  it('shows the profile’s country and hides other countries’ news unless asked', async () => {
    const id = profileHeaders['X-Profile-Id'];
    const names = async () => (await (await call('/api/live/home', { headers: profileHeaders })).json<LiveHomeResponse>())
      .rows.flatMap((row) => row.channels.map((channel) => channel.name));
    // US lineup: CBC News (Canadian) is left out by default.
    expect(await names()).toEqual(['CBS News 24/7']);
    await call(`/api/profiles/${id}`, { method: 'PATCH', headers: profileHeaders, body: JSON.stringify({ preferences: { liveIncludeInternational: true } }) });
    expect(await names()).toEqual(['CBS News 24/7', 'CBC News']);
    // Canada's lineup instead of the US one.
    await call(`/api/profiles/${id}`, { method: 'PATCH', headers: profileHeaders, body: JSON.stringify({ preferences: { liveCountry: 'ca', liveIncludeInternational: false } }) });
    const home = await (await call('/api/live/home', { headers: profileHeaders })).json<LiveHomeResponse>();
    expect(home.rows.map((row) => row.addonName)).toEqual(['Free TV · Canada']);
    expect(home.rows.flatMap((row) => row.channels.map((channel) => channel.id))).toEqual(['fastca:ca.ctv-news']);
    await call(`/api/profiles/${id}`, { method: 'PATCH', headers: profileHeaders, body: JSON.stringify({ preferences: { liveCountry: 'us' } }) });
  });

  it('plays through the relay, starting a fresh Pluto session for every playback', async () => {
    let boots = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.hostname === 'jmp2.uk') return new Response(null, { status: 302, headers: { Location: 'https://samsung.cdn.test/master.m3u8' } });
      if (url.href === 'https://samsung.cdn.test/master.m3u8') return new Response(MASTER_1080, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
      if (url.hostname === 'boot.pluto.tv') {
        boots += 1;
        return Response.json({ sessionToken: `jwt-${boots}`, stitcherParams: `clientID=c${boots}&country=US`, servers: { stitcher: 'https://stitcher.pluto.test' } });
      }
      if (url.hostname === 'stitcher.pluto.test') {
        if (url.pathname.endsWith('/playlist.m3u8')) {
          return new Response(PLUTO_VARIANT, { headers: { 'Content-Type': 'application/x-mpegURL' } });
        }
        expect(url.searchParams.get('jwt')).toBe(`jwt-${boots}`);
        return new Response(PLUTO_MASTER, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
      }
      if (url.href === 'https://cdn.pluto.test/channel.key') {
        // Pluto's CDN can label a binary AES key with the same content type as a playlist.
        return new Response(PLUTO_KEY, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    await call(`/api/profiles/${profileHeaders['X-Profile-Id']}`, { method: 'PATCH', headers: profileHeaders, body: JSON.stringify({ preferences: { liveMinQuality: 'any' } }) });
    const res = await call('/api/live/resolve', { method: 'POST', headers: profileHeaders, body: JSON.stringify({ channelId: 'fastus:cbs-news-24-7' }) });
    expect(res.status).toBe(200);
    const body = await res.json<LiveResolveResponse>();
    // Samsung's 1080p feed first; Pluto (no stated resolution) after it.
    expect(body.streams.map((stream) => stream.title)).toEqual(['1080p · Samsung TV Plus · Stream 1', 'Pluto TV · Stream 2']);
    const pluto = body.streams[1]!;
    const before = boots;
    for (let i = 0; i < 2; i++) {
      const playlist = await call(pluto.relayUrl, { headers: profileHeaders });
      expect(playlist.status).toBe(200);
      const variantUrl = (await playlist.text()).split('\n')[2]!;
      expect(variantUrl).toMatch(/^\/api\/live\/relay\//);
      const variant = await call(variantUrl, { headers: profileHeaders });
      expect(variant.status).toBe(200);
      const keyUrl = /URI="(\/api\/live\/relay\/[^"]+)"/.exec(await variant.text())?.[1];
      expect(keyUrl).toBeDefined();
      const key = await call(keyUrl!, { headers: profileHeaders });
      expect(key.status).toBe(200);
      expect(key.headers.get('Content-Type')).toBe('application/octet-stream');
      expect(new Uint8Array(await key.arrayBuffer())).toEqual(PLUTO_KEY);
    }
    expect(boots - before).toBe(2);
    await call(`/api/profiles/${profileHeaders['X-Profile-Id']}`, { method: 'PATCH', headers: profileHeaders, body: JSON.stringify({ preferences: { liveMinQuality: '1080p' } }) });
  });
});
