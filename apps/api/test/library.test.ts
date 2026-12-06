import type { AuthSession, LibraryStatus, StreamResolveReadyResponse } from '@arrflix/shared';
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import type { AppBindings } from '../src/types';
import { addProfileForMediaRoute } from './ownerProfile';

const JF = 'https://jellyfin.example.test';
const base = { ...(env as unknown as AppBindings), JELLYFIN_URL: JF, JELLYFIN_API_KEY: 'jf-secret-key', TORBOX_API_KEY: '' } as AppBindings;

async function call(path: string, init: RequestInit = {}, overrides: Partial<AppBindings> = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('Content-Type', 'application/json');
  await addProfileForMediaRoute(path, headers, (mePath) => call(mePath, {}, overrides));
  return app.fetch(new Request(`http://localhost${path}`, { ...init, headers }), { ...base, ...overrides });
}

const tmdbMovie = {
  id: 603, title: 'The Matrix', original_title: 'The Matrix', release_date: '1999-03-31', original_language: 'en',
  overview: '', genres: [], genre_ids: [], runtime: 136, vote_average: 8.2, poster_path: '/p.jpg', backdrop_path: '/b.jpg',
  external_ids: { imdb_id: 'tt0133093' }, imdb_id: 'tt0133093', credits: { cast: [] }, videos: { results: [] },
  recommendations: { results: [] }, release_dates: { results: [] }, alternative_titles: { titles: [] },
};

function mockServices(extra?: (url: URL, init?: RequestInit) => Response | undefined) {
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push({ url, init });
    const custom = extra?.(url, init);
    if (custom) return custom;
    if (url.hostname === 'api.themoviedb.org') return Response.json(tmdbMovie);
    if (url.origin === JF && url.pathname === '/Items') {
      const wanted = url.searchParams.get('AnyProviderIdEquals');
      return Response.json({ Items: wanted === 'Tmdb.603' ? [{
        Id: 'abc123', Name: 'The Matrix', Type: 'Movie', ProviderIds: { Tmdb: '603' },
        MediaSources: [{ Id: 'ms1', Name: 'The Matrix 1080p', Size: 8e9, Path: '/movies/The Matrix (1999).mkv',
          MediaStreams: [{ Type: 'Video', Index: 0, Height: 1080, Codec: 'h264' },
            { Type: 'Audio', Index: 1, Language: 'fre' }, { Type: 'Audio', Index: 2, Language: 'eng' }] }],
      }] : [] });
    }
    if (url.origin === JF && url.pathname === '/Videos/abc123/master.m3u8') {
      expect(url.searchParams.get('api_key')).toBe('jf-secret-key');
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nmain.m3u8?DeviceId=arrflix&api_key=jf-secret-key&PlaySessionId=1\n', {
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
  return calls;
}

describe('media server library', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });
  afterEach(() => vi.restoreAllMocks());

  it('advertises configured integrations to clients', async () => {
    const session = await (await call('/api/auth/me', {}, { OVERSEERR_URL: 'https://seerr.test', OVERSEERR_API_KEY: 'k' })).json<AuthSession>();
    expect(session.features).toEqual({ debrid: null, library: 'jellyfin', requests: 'overseerr' });
  });

  it('plays library titles through the signed proxy without exposing the API key', async () => {
    mockServices();
    const res = await call('/api/stream/resolve', { method: 'POST', body: JSON.stringify({ tmdbId: 603, mediaType: 'movie' }) });
    expect(res.status).toBe(200);
    const body = await res.json<StreamResolveReadyResponse>();
    expect(body).toMatchObject({ status: 'ready', provider: 'jellyfin', mediaType: 'library', playbackFormat: 'hls' });
    expect(body.selectedSource).toMatchObject({ provider: 'jellyfin', quality: '1080p', videoCodec: 'h264' });
    expect(body.playbackUrl).toMatch(/^\/api\/stream\/hls\/lib\/abc123\.[0-9a-f]{32}\/master\.m3u8\?/);
    expect(body.playbackUrl).toContain('AudioStreamIndex=2');
    expect(body.playbackUrl).not.toContain('jf-secret-key');

    const playlist = await call(body.playbackUrl);
    const text = await playlist.text();
    expect(text).toContain('main.m3u8?DeviceId=arrflix&PlaySessionId=1');
    expect(text).not.toContain('jf-secret-key');

    const forged = body.playbackUrl.replace(/abc123\.[0-9a-f]{32}/, `other.${'0'.repeat(32)}`);
    expect((await call(forged)).status).toBe(400);
  });

  it('looks for a release in the profile\'s language when the library copy lacks it', async () => {
    const searched: string[] = [];
    mockServices((url) => {
      if (url.origin === JF && url.pathname === '/Items') {
        return Response.json({ Items: [{
          Id: 'abc123', Name: 'The Matrix', Type: 'Movie', ProviderIds: { Tmdb: '603' },
          MediaSources: [{ Id: 'ms1', Name: 'The Matrix 1080p', Size: 8e9, Path: '/movies/The Matrix (1999).mkv',
            MediaStreams: [{ Type: 'Video', Index: 0, Height: 1080, Codec: 'h264' }, { Type: 'Audio', Index: 1, Language: 'jpn' }] }],
        }] });
      }
      if (url.hostname !== 'api.themoviedb.org' && url.origin !== JF) {
        searched.push(url.hostname);
        return url.pathname.includes('checkcached') || url.hostname.includes('torbox')
          ? Response.json({ success: true, data: [] })
          : Response.json(url.hostname === 'api.knaben.org' ? { hits: [] } : url.pathname.startsWith('/dmm') ? [] : { streams: [] });
      }
      return undefined;
    });
    const res = await call('/api/stream/resolve', { method: 'POST', body: JSON.stringify({ tmdbId: 603, mediaType: 'movie' }) }, { TORBOX_API_KEY: 'tb-key' });
    const body = await res.json<StreamResolveReadyResponse>();
    // Release sources were searched first; with nothing found, the library copy still plays.
    expect(searched).toContain('torrentio.strem.fun');
    expect(body).toMatchObject({ status: 'ready', provider: 'jellyfin', mediaType: 'library' });
  });

  it('plays the library copy first when it has the profile\'s language, and still lists releases', async () => {
    mockServices((url) => {
      if (url.hostname === 'torrentio.strem.fun') {
        return Response.json({ streams: [{ name: 'Torrentio\n1080p', title: 'The.Matrix.1999.1080p.BluRay.x264-GRP.mkv\n👤 80 💾 9 GB', infoHash: 'ab'.repeat(20) }] });
      }
      if (url.hostname !== 'api.themoviedb.org' && url.origin !== JF) {
        return url.pathname.includes('checkcached') || url.hostname.includes('torbox')
          ? Response.json({ success: true, data: [] })
          : Response.json(url.hostname === 'api.knaben.org' ? { hits: [] } : url.pathname.startsWith('/dmm') ? [] : { streams: [] });
      }
      return undefined;
    });
    const res = await call('/api/stream/resolve', { method: 'POST', body: JSON.stringify({ tmdbId: 603, mediaType: 'movie' }) }, { TORBOX_API_KEY: 'tb-key' });
    const body = await res.json<StreamResolveReadyResponse>();
    expect(body).toMatchObject({ status: 'ready', provider: 'jellyfin', mediaType: 'library' });
    expect(body.alternatives.map((source) => source.title)).toContain('The.Matrix.1999.1080p.BluRay.x264-GRP.mkv');
  });

  it('plays a scoped library playlist and ranges on a receiver without an Arrflix session', async () => {
    mockServices((url, init) => {
      if (url.pathname === '/Videos/abc123/main.m3u8') {
        return new Response('#EXTM3U\n/Videos/abc123/hls1/main/0.ts?api_key=jf-secret-key\n');
      }
      if (url.pathname === '/Videos/abc123/hls1/main/0.ts') {
        expect(new Headers(init?.headers).get('Range')).toBe('bytes=0-1');
        return new Response('ok', { status: 206, headers: { 'Content-Range': 'bytes 0-1/5' } });
      }
      return undefined;
    });
    const res = await call('/api/stream/resolve', { method: 'POST', body: JSON.stringify({ tmdbId: 603, mediaType: 'movie' }) });
    const { castPlaybackUrl, playbackUrl } = await res.json<StreamResolveReadyResponse>();
    expect(castPlaybackUrl).toMatch(/^\/api\/cast\/media\//);
    const receiver = (path: string, range?: string) => call(path, {
      headers: { Origin: 'https://www.gstatic.com', ...(range ? { Range: range } : {}) },
    }, { DEV_USER_EMAIL: undefined, ACCESS_TEAM_DOMAIN: 'access.test', ACCESS_AUD: 'required' });

    expect((await receiver(playbackUrl)).status).toBe(401);
    const master = await receiver(castPlaybackUrl!);
    expect(master.status).toBe(200);
    expect(master.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(master.headers.get('Cache-Control')).toBe('no-store');
    const variantPath = (await master.text()).split('\n')[2]!;
    expect(variantPath).not.toContain('jf-secret-key');
    const variant = await receiver(variantPath);
    expect(variant.status).toBe(200);
    const segment = (await variant.text()).split('\n')[1]!;
    expect(segment).not.toContain('jf-secret-key');
    const part = await receiver(segment, 'bytes=0-1');
    expect(part.status).toBe(206);
    expect(part.headers.get('Content-Range')).toBe('bytes 0-1/5');
    expect(await part.text()).toBe('ok');

    expect((await receiver(variantPath.replace('abc123.', 'other.'))).status).toBe(404);
    expect((await receiver(variantPath.replace(/\/\d{10}\./, '/1000000000.'))).status).toBe(404);
  });

  it('explains missing titles when there is no debrid fallback', async () => {
    mockServices((url) => (url.pathname === '/Items' ? Response.json({ Items: [] }) : undefined));
    const res = await call('/api/stream/resolve', { method: 'POST', body: JSON.stringify({ tmdbId: 603, mediaType: 'movie' }) });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'NOT_IN_LIBRARY', details: { requestable: false } });
  });

  it('reports library status and sends requests to Overseerr', async () => {
    const overseerr = { OVERSEERR_URL: 'https://seerr.test', OVERSEERR_API_KEY: 'seerr-key' };
    const calls = mockServices((url, init) => {
      if (url.origin === 'https://seerr.test' && url.pathname === '/api/v1/movie/603') return Response.json({ mediaInfo: { status: 1 } });
      if (url.origin === 'https://seerr.test' && url.pathname === '/api/v1/request') {
        expect(new Headers(init?.headers).get('X-Api-Key')).toBe('seerr-key');
        return Response.json({ id: 1 }, { status: 201 });
      }
      return undefined;
    });
    const status = await (await call('/api/library/status/movie/603', {}, overseerr)).json<LibraryStatus>();
    expect(status).toEqual({ inLibrary: true, requestable: true, requested: false });
    const req = await call('/api/library/request', { method: 'POST', body: JSON.stringify({ mediaType: 'tv', tmdbId: 1396, season: 2 }) }, overseerr);
    expect(req.status).toBe(200);
    const sent = calls.find((entry) => entry.url.pathname === '/api/v1/request');
    expect(JSON.parse(String(sent?.init?.body))).toEqual({ mediaType: 'tv', mediaId: 1396, seasons: [2] });
  });

  it('adds missing movies to Radarr with its first profile and root folder', async () => {
    const radarr = { RADARR_URL: 'https://radarr.test', RADARR_API_KEY: 'radarr-key' };
    const calls = mockServices((url) => {
      if (url.origin !== 'https://radarr.test') return undefined;
      if (url.pathname === '/api/v3/movie' && url.search) return Response.json([]);
      if (url.pathname === '/api/v3/movie/lookup/tmdb') return Response.json({ title: 'The Matrix', tmdbId: 603, year: 1999 });
      if (url.pathname === '/api/v3/qualityprofile') return Response.json([{ id: 4 }]);
      if (url.pathname === '/api/v3/rootfolder') return Response.json([{ path: '/movies' }]);
      if (url.pathname === '/api/v3/movie') return Response.json({ id: 9 }, { status: 201 });
      return undefined;
    });
    const res = await call('/api/library/request', { method: 'POST', body: JSON.stringify({ mediaType: 'movie', tmdbId: 603 }) }, radarr);
    expect(await res.json()).toMatchObject({ ok: true });
    const added = calls.find((entry) => entry.url.pathname === '/api/v3/movie' && entry.init?.method === 'POST');
    expect(JSON.parse(String(added?.init?.body))).toMatchObject({
      tmdbId: 603, qualityProfileId: 4, rootFolderPath: '/movies', monitored: true, addOptions: { searchForMovie: true },
    });
  });
});
