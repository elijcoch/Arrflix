import { liveGuideStart, type AuthSession, type LiveCheckResponse, type LiveGuideResponse, type LiveHomeResponse, type LiveResolveResponse, type LiveSearchResponse } from '@arrflix/shared';
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { filterVariants, isSpanishChannel, normalizeManifestUrl, playlistHeight, playlistInfo, regionAcceptable, regionScore, rewritePlaylist, relaySecret, streamFormat, streamRegion, verifyRelay } from '../src/lib/live';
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
          { name: 'HD', title: 'Main feed', url: 'https://cdn.test/hls/master', behaviorHints: { proxyHeaders: { request: { Referer: 'https://tv.test/', Authorization: 'Bearer fixture-token', Host: 'discarded' } } } },
          { name: 'Torrent', infoHash: 'ab'.repeat(20) },
          { name: 'Audio', url: 'https://cdn.test/radio.m3u8' },
        ] });
      }
      if (url.pathname === '/stream/tv/news1.json') return Response.json({ streams: [] });
      if (url.pathname === '/stream/tv/canal.json') return Response.json({ streams: [{ name: 'SD', url: 'https://cdn.test/canal.m3u8' }] });
    }
    if (url.pathname === '/hls/master') {
      expect(new Headers(init?.headers).get('Referer')).toBe('https://tv.test/');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture-token');
      expect(new Headers(init?.headers).has('Host')).toBe(false);
      return new Response(MASTER, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    }
    if (url.pathname === '/hls/high/index.m3u8') {
      expect(url.search).toBe('?_HLS_msn=12&_HLS_part=2');
      return new Response('#EXTM3U\n#EXTINF:6,\nseg.ts\n', { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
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

  it('detects extensionless HLS, keeps addon credentials server-side, and relays live playlist updates', async () => {
    mockAddon();
    const home = await (await call('/api/live/home', { headers: adminHeaders })).json<LiveHomeResponse>();
    const channel = home.rows[0]!.channels.find((entry) => entry.name === 'Arrflix Sports')!;
    const res = await call('/api/live/resolve', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ channelId: channel.id }) });
    expect(res.status).toBe(200);
    const body = await res.json<LiveResolveResponse>();
    // Default minimum is 1080p: the raw TS feed (resolution unknown) and the audio-only entry are left out.
    expect(body.streams.map((stream) => [stream.format, stream.height])).toEqual([['hls', 1080]]);
    expect(body.streams[0]!.title).toMatch(/^1080p/);
    expect(body.streams[0]).not.toHaveProperty('headers');
    expect(body.streams[0]).not.toHaveProperty('url');
    expect(JSON.stringify(body)).not.toContain('fixture-token');

    const playlist = await call(body.streams[0]!.relayUrl, { headers: adminHeaders });
    expect(playlist.status).toBe(200);
    const lines = (await playlist.text()).split('\n');
    // The 720p variant is dropped so the player can't fall below 1080p.
    expect(lines.filter((line) => line.startsWith('#EXT-X-STREAM-INF'))).toEqual(['#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1920x1080']);
    const variant = lines[2]!;
    expect(variant).toMatch(/^\/api\/live\/relay\//);
    const payload = await verifyRelay(await relaySecret(bindings), variant.slice('/api/live/relay/'.length));
    expect(payload).toMatchObject({
      u: 'https://cdn.test/hls/high/index.m3u8', h: { Referer: 'https://tv.test/', Authorization: 'Bearer fixture-token' }, q: 1080, p: true,
    });
    expect((await call(`${variant}?_HLS_msn=12&_HLS_part=2&unrelated=ignored`, { headers: adminHeaders })).status).toBe(200);

    // With no minimum, the raw MPEG-TS feed is offered after HLS.
    await call(`/api/profiles/${adminHeaders['X-Profile-Id']}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ preferences: { liveMinQuality: 'any' } }) });
    const any = await (await call('/api/live/resolve', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ channelId: channel.id }) })).json<LiveResolveResponse>();
    expect(any.streams.map((stream) => stream.format)).toEqual(['hls', 'mpegts']);
    await call(`/api/profiles/${adminHeaders['X-Profile-Id']}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ preferences: { liveMinQuality: '1080p' } }) });

    // Tampered links are refused.
    expect((await call(`${body.streams[0]!.relayUrl.slice(0, -2)}xx`, { headers: adminHeaders })).status).toBe(404);
  });

  it('rewrites playlist URIs, including key and media attributes', async () => {
    const key = await relaySecret(bindings);
    const out = await rewritePlaylist(key, '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:6,\nseg1.ts\n', 'https://cdn.test/a/b.m3u8');
    const [, keyLine, , segment] = out.split('\n');
    expect((await verifyRelay(key, keyLine!.match(/URI="\/api\/live\/relay\/([^"]+)"/)![1]!))?.u).toBe('https://cdn.test/a/key.bin');
    expect((await verifyRelay(key, segment!.slice('/api/live/relay/'.length)))?.u).toBe('https://cdn.test/a/seg1.ts');
  });

  it('never relays to private network addresses, directly or through a redirect', async () => {
    const requested: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      requested.push(url);
      if (url === 'https://cdn.test/hop') return new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data/' } });
      return new Response('secret', { headers: { 'Content-Type': 'video/mp2t' } });
    });
    const key = await relaySecret(bindings);
    const playlist = '#EXTM3U\n#EXTINF:6,\nhttp://192.168.1.1/admin\n#EXTINF:6,\nhttp://jellyfin:8096/System/Info\n#EXTINF:6,\nhttps://cdn.test/hop\n';
    const out = await rewritePlaylist(key, playlist, 'https://cdn.test/a.m3u8');
    const relays = out.split('\n').filter((line) => line.startsWith('/api/live/relay/'));
    expect(relays).toHaveLength(3);
    for (const relay of relays) {
      expect((await call(relay, { headers: adminHeaders })).status).toBe(502);
    }
    expect(requested).toEqual(['https://cdn.test/hop']);
  });

  it('keeps authorization scoped to the source origin and rejects a master that has fallen below the minimum', async () => {
    const key = await relaySecret(bindings);
    const out = await rewritePlaylist(key, '#EXTM3U\n#EXTINF:6,\nhttps://segments.test/seg.ts\n', 'https://cdn.test/playlist', {
      Authorization: 'Bearer fixture', Cookie: 'session=fixture', 'X-Api-Key': 'fixture', Referer: 'https://tv.test/',
    });
    const token = out.split('\n')[2]!.slice('/api/live/relay/'.length);
    expect((await verifyRelay(key, token))?.h).toEqual({ Referer: 'https://tv.test/' });
    await expect(rewritePlaylist(key, MASTER, 'https://cdn.test/playlist', undefined, 2160)).rejects.toThrow('minimum');
  });

  it('reads playlist quality and filters variants', () => {
    expect(playlistHeight(MASTER)).toBe(1080);
    expect(playlistHeight('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x800\na.m3u8')).toBe(1080);
    expect(playlistHeight('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="mp4a.40.2"\na.m3u8')).toBe(-2);
    expect(playlistHeight('#EXTM3U\n#EXTINF:6,\nseg.ts')).toBe(0);
    // Same height: H.264 is reported over HEVC.
    expect(playlistInfo('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="hvc1.1.6.L120.B0,mp4a.40.2",RESOLUTION=1920x1080\na.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080\nb.m3u8')).toEqual({ height: 1080, codec: 'avc1.640028' });
    expect(filterVariants(MASTER.split('\n'), 1080).join('\n')).toBe('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1920x1080\nhigh/index.m3u8\n');
    expect(filterVariants(MASTER.split('\n'), 2160)).toEqual(['#EXTM3U', '']);
    expect(isSpanishChannel({ name: 'Telemundo', genres: [] })).toBe(true);
    expect(isSpanishChannel({ name: 'CNN', genres: ['News'] })).toBe(false);
  });

  it('places streams by country and audio language', () => {
    // Real shapes from USA TV Next: US FAST services, Samsung TV Plus by country, and restreams.
    expect(streamRegion('https://amg01438-amg01438c6-vizio-us-10897.playouts.now.amagi.tv/playlist.m3u8')).toBe('us');
    expect(streamRegion('https://jmp2.uk/stvp-USBANWF')).toBe('us');
    expect(streamRegion('https://jmp2.uk/stvp-DEBDNS4')).toBe('foreign');
    expect(streamRegion('https://jmp2.uk/stvp-GBBDNN')).toBe('english');
    expect(streamRegion('https://n18syndication.akamaized.net/bpk-tv/CNN_News18/output01/index.m3u8')).toBe('foreign');
    expect(streamRegion('http://181.119.215.61:8000/play/a01h/index.m3u8')).toBe('ip');
    expect(streamRegion('https://cdn-5.nxplay.com.br/tnt/index.m3u8')).toBe('foreign');
    expect(streamRegion('https://vs-hls-pushb-ww.live.cf.md.bbci.co.uk/x=4/i=urn:bbc/pc_hd_abr_v2.m3u8')).toBe('english');
    expect(streamRegion('https://turnerlive.warnermediacdn.com/hls/live/586495/cnngo/cnn_slate/VIDEO_0_3564000.m3u8')).toBe('us');
    expect(streamRegion('https://d4bq78o8d5tf5.cloudfront.net/ABC_2020.m3u8')).toBe('unknown');

    const en = (url: string, languages?: string[]) => regionAcceptable(regionScore(streamRegion(url), languages, 'en'), 'en');
    expect(en('https://d4bq78o8d5tf5.cloudfront.net/ABC_2020.m3u8')).toBe(true);
    expect(en('http://181.119.215.61:8000/play/a01h/index.m3u8')).toBe(false);
    // A restream that declares English audio is fine; a US-looking feed in Spanish is not.
    expect(en('http://181.119.215.61:8000/play/a01h/index.m3u8', ['en'])).toBe(true);
    expect(en('https://d4bq78o8d5tf5.cloudfront.net/ABC_2020.m3u8', ['es'])).toBe(false);
    expect(regionAcceptable(regionScore('ip', undefined, 'es'), 'es')).toBe(true);
    expect(regionAcceptable(regionScore('foreign', ['pt'], 'all'), 'all')).toBe(true);
    // US feeds outrank unknown ones for English.
    expect(regionScore('us', undefined, 'en')).toBeGreaterThan(regionScore('unknown', undefined, 'en'));
    expect(playlistInfo('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="spa",NAME="Español"\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,AUDIO="a"\nv.m3u8').languages).toEqual(['es']);
  });

  it('detects stream formats', () => {
    expect(streamFormat('https://x.test/live/index.m3u8?token=1')).toBe('hls');
    expect(streamFormat('http://x.test/live/user/pass/123.ts')).toBe('mpegts');
    expect(streamFormat('https://x.test/movie.mp4')).toBe('direct');
  });

  it('normalizes a configured manifest while preserving query settings', () => {
    expect(normalizeManifestUrl('stremio://addon.test/options/manifest.json?region=west#share')).toBe('https://addon.test/options/manifest.json?region=west');
    expect(normalizeManifestUrl('https://user:password@addon.test/manifest.json')).toBeNull();
  });

  it('loads native addon schedules alongside a compressed XMLTV feed larger than the previous limit', async () => {
    const now = liveGuideStart(Date.now());
    const startsAt = now + 10 * 60_000;
    const endsAt = now + 40 * 60_000;
    const iso = (time: number) => new Date(time).toISOString();
    const xmlTime = (time: number) => `${iso(time).slice(0, 19).replace(/[-:T]/g, '')} +0000`;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.hostname === 'guide.addon.test') {
        if (url.pathname === '/manifest.json') return Response.json({
          ...manifest, id: 'community.usa-tv-next', behaviorHints: { epgProvider: true },
          catalogs: [{ type: 'tv', id: 'all', extra: [{ name: 'date' }] }],
        });
        if (url.pathname === '/catalog/tv/all.json') return Response.json({ metas: [
          ...Array.from({ length: 25 }, (_, index) => ({ id: `unlisted-${index}`, type: 'tv', name: `Unlisted ${index}` })),
          ...metas.slice(0, 2),
        ] });
        if (url.pathname.startsWith('/catalog/tv/all/date=')) return Response.json({ metasDetailed: [{
          ...metas[1], videos: [{ id: 'live-match', title: 'Live match', startTime: iso(startsAt), endTime: iso(endsAt) }],
        }] });
        if (url.pathname.startsWith('/stream/tv/')) {
          return Response.json({ streams: [{ url: 'https://guide.cdn.test/master.m3u8' }] });
        }
      }
      if (url.hostname === 'guide.cdn.test') {
        if (url.pathname === '/master.m3u8') return new Response(MASTER);
        if (url.pathname === '/high/index.m3u8') return new Response('#EXTM3U\n#EXTINF:6,\nseg.ts\n');
        if (url.pathname === '/high/seg.ts') return new Response(new Uint8Array([0x47, 0x40]));
      }
      if (url.hostname === 'schedule.test') {
        if (url.pathname === '/unavailable.xml') return new Response(null, { status: 503 });
        const encoder = new TextEncoder();
        const padding = encoder.encode(`<!--${' '.repeat(1024 * 1024)}-->\n`);
        const feed = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('<!DOCTYPE tv SYSTEM "xmltv.dtd"><tv>'));
            for (let index = 0; index < 13; index++) controller.enqueue(padding);
            controller.enqueue(encoder.encode(`
          <channel id="news.external"><display-name>Arrflix News</display-name></channel>
          <programme channel="news.external" start="${xmlTime(startsAt)}" stop="${xmlTime(endsAt)}">
            <title>News &amp; Weather</title><desc>Headlines</desc>
          </programme></tv>`));
            controller.close();
          },
        });
        return new Response(feed.pipeThrough(new CompressionStream('gzip')));
      }
      throw new Error('Unexpected fetch in guide fixture');
    });
    const request = { headers: adminHeaders };
    const overrides = { LIVE_TV_ADDONS: 'https://guide.addon.test/manifest.json' };
    const configured = await call('/api/admin/live-guide', {
      ...request, method: 'PUT', body: JSON.stringify({ xmltvUrl: 'https://schedule.test/listings.xml?token=fixture' }),
    }, overrides);
    expect(configured.status).toBe(200);
    expect(await configured.json()).toMatchObject({ xmltvHost: 'schedule.test' });

    const guide = await call(`/api/live/guide?from=${now}`, request, overrides);
    expect(guide.status).toBe(200);
    expect(guide.headers.get('Cache-Control')).toBe('no-store');
    const body = await guide.json<LiveGuideResponse>();
    expect(body.listings).toBe('ready');
    // Only channels with listings are in the guide; the 25 without them are found by searching.
    expect(body.pageCount).toBe(1);
    expect(body.rows).toHaveLength(2);
    const builtInRows = body.rows.filter(({ channel }) => channel.addonId.startsWith('e'));
    expect(builtInRows.map(({ programmes }) => programmes[0]?.title)).toEqual(['News & Weather', 'Live match']);
    const searched = await (await call(`/api/live/guide?from=${now}&q=Unlisted 1`, request, overrides)).json<LiveGuideResponse>();
    expect(searched.rows.length).toBeGreaterThan(0);
    expect(searched.rows.every(({ programmes }) => programmes[0].noListings)).toBe(true);
    expect(builtInRows[0]?.programmes[0]).toMatchObject({ startsAt, endsAt, description: 'Headlines' });
    expect((await call('/api/live/guide?from=Infinity', request, overrides)).status).toBe(400);

    const failed = await call('/api/admin/live-guide', {
      ...request, method: 'PUT', body: JSON.stringify({ xmltvUrl: 'https://schedule.test/unavailable.xml' }),
    }, overrides);
    expect(failed.status).toBe(400);
    expect(await failed.json()).toMatchObject({ error: 'The guide provider returned HTTP 503.' });
    expect(await (await call('/api/admin/live-guide', request, overrides)).json()).toMatchObject({ xmltvHost: 'schedule.test' });
  });

  it('uses small channel schedules for the EPG.pw US feed instead of downloading the country file', async () => {
    const now = liveGuideStart(Date.now());
    const xmlTime = (value: number) => `${new Date(value).toISOString().slice(0, 19).replace(/[-:T]/g, '')} +0000`;
    const requests: string[] = [];
    const overrides = { LIVE_TV_ADDONS: 'https://epg-fast.addon.test/manifest.json,https://other.addon.test/manifest.json' };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      requests.push(url.toString());
      if (url.hostname === 'epg-fast.addon.test') {
        if (url.pathname === '/manifest.json') return Response.json({
          ...manifest, id: 'community.usa-tv-next', catalogs: [{ type: 'tv', id: 'all' }],
        });
        if (url.pathname === '/catalog/tv/all.json') {
          return Response.json({ metas: [
            ...Array.from({ length: 13 }, (_, index) => ({ id: `unmapped-${index}`, type: 'tv', name: `Unmapped ${index}` })),
            { id: 'film', type: 'tv', name: 'AMC' },
            { id: 'business', type: 'tv', name: 'CNBC', genres: ['News'] },
            { id: 'broken', type: 'tv', name: 'CNN' },
            { id: 'missing', type: 'tv', name: 'Animal Planet' },
            { id: 'low', type: 'tv', name: 'BET' },
          ] });
        }
        if (url.pathname === '/stream/tv/missing.json') return Response.json({ streams: [] });
        if (url.pathname.startsWith('/stream/tv/')) {
          const id = url.pathname.split('/').at(-1)!.replace('.json', '');
          return Response.json({ streams: [{ url: `https://epg-fast.cdn.test/${id}.m3u8` }] });
        }
      }
      if (url.hostname === 'other.addon.test') {
        if (url.pathname === '/manifest.json') return Response.json(manifest);
        // A same-named listing on another addon must never be probed or used as a fallback.
        if (url.pathname === '/catalog/tv/all.json') return Response.json({ metas: [{ id: 'alt-cnn', type: 'tv', name: 'CNN' }] });
      }
      if (url.hostname === 'epg-fast.cdn.test') {
        if (url.pathname === '/low.m3u8') return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\nvariant.m3u8\n');
        if (url.pathname === '/broken.m3u8') return new Response(MASTER.replace('high/index.m3u8', 'broken/index.m3u8'));
        if (url.pathname === '/business.m3u8') return new Response(MASTER);
        if (url.pathname.endsWith('/index.m3u8')) return new Response('#EXTM3U\n#EXTINF:6,\nseg.ts\n');
        if (url.pathname === '/broken/seg.ts') return new Response(null, { status: 404 });
        if (url.pathname === '/high/seg.ts') return new Response(new Uint8Array([0x47, 0x40]), { status: 206 });
      }
      if (url.hostname === 'epg.pw' && url.pathname === '/api/epg.xml') {
        const channelId = url.searchParams.get('channel_id');
        if (channelId === '465158') {
          return new Response('<tv><channel id="465158"><display-name>AMC</display-name></channel></tv>');
        }
        if (['464745', '464791', '464857', '465310', '464968'].includes(channelId ?? '')) {
          return new Response(`<tv><channel id="${channelId}"><display-name>Fixture channel</display-name></channel>
            <programme channel="${channelId}" start="${xmlTime(now)}" stop="${xmlTime(now + 60 * 60_000)}">
              <title>Business news</title></programme></tv>`);
        }
      }
      throw new Error('Unexpected fetch in channel-guide fixture');
    });
    const request = { headers: adminHeaders };
    const saved = await call('/api/admin/live-guide', {
      ...request, method: 'PUT', body: JSON.stringify({ xmltvUrl: 'https://epg.pw/xmltv/epg_US.xml.gz' }),
    }, overrides);
    expect(saved.status).toBe(200);
    const guide = await (await call(`/api/live/guide?from=${now}`, request, overrides)).json<LiveGuideResponse>();
    expect(guide.listings).toBe('ready');
    // CNBC has listings; playable channels without them follow with a "Live programming" block.
    expect(guide.rows[0]?.channel.name).toBe('CNBC');
    expect(guide.rows[0]?.programmes.map(({ title }) => title)).toEqual(['Business news']);
    expect(guide.rows.every(({ programmes }) => !programmes[0].noListings)).toBe(true);
    expect(guide.rows[0]?.channel.quality).toBe(1080);
    expect(requests.some((url) => url.includes('/broken/seg.ts'))).toBe(true);
    expect(requests.some((url) => url.includes('/stream/tv/missing.json'))).toBe(true);
    expect(requests.some((url) => url.includes('other.addon.test/stream/'))).toBe(false);
    const empty = await (await call(`/api/live/guide?from=${now}&q=AMC`, request, overrides)).json<LiveGuideResponse>();
    expect(empty).toMatchObject({ listings: 'empty', page: 0, pageCount: 1, rows: [] });
    expect(requests.some((url) => url.includes('channel_id=464791'))).toBe(true);
    expect(requests.some((url) => url.includes('/xmltv/epg_US.xml'))).toBe(false);
  });

  it('refuses addons without live TV and hides live TV from Kids profiles', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ id: 'vod', types: ['movie'], resources: ['stream'], catalogs: [] }));
    const res = await call('/api/admin/live-addons', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ manifestUrl: 'https://vod.addon.test/manifest.json' }) });
    expect(res.status).toBe(400);

    const kids = await call('/api/profiles', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ name: 'Kid', isKids: true }) });
    const kidId = (await kids.json<{ profile: { id: string } }>()).profile.id;
    const status = await (await call('/api/live/status', { headers: { 'X-Profile-Id': kidId } })).json<{ available: boolean }>();
    expect(status.available).toBe(false);
    expect((await call('/api/live/guide', { headers: { 'X-Profile-Id': kidId } })).status).toBe(403);
  });
});
