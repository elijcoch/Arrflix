import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { app } from '../src/index';
import { rankStreamSources, selectBestVideoFile } from '../src/lib/ranker';
import { convertSrtToVtt, extractSubtitleFromZip, searchExternalSubtitles } from '../src/lib/subtitles';
import type { AppBindings } from '../src/types';
import { addProfileForMediaRoute } from './ownerProfile';

async function apiRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  await addProfileForMediaRoute(path, headers, (mePath) => apiRequest(mePath));
  return app.fetch(
    new Request(`http://localhost${path}`, { ...init, headers }),
    env as unknown as AppBindings,
  );
}

/** Build an uncompressed (method 0) ZIP archive containing one file for testing. */
function buildStoredZip(fileName: string, content: string): ArrayBuffer {
  const nameBytes = new TextEncoder().encode(fileName);
  const dataBytes = new TextEncoder().encode(content);
  const buf = new ArrayBuffer(30 + nameBytes.length + dataBytes.length);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);

  view.setUint32(0, 0x04034b50, true); // Local file header signature
  view.setUint16(4, 20, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, 0, true); // Stored (no compression)
  view.setUint32(18, dataBytes.length, true);
  view.setUint32(22, dataBytes.length, true);
  view.setUint16(26, nameBytes.length, true);
  view.setUint16(28, 0, true);
  u8.set(nameBytes, 30);
  u8.set(dataBytes, 30 + nameBytes.length);
  return buf;
}

describe('Phase 3: TMDB Proxy, Ranker, TorBox Engine, Subtitles & Cron Cleanup', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM watch_history'),
      env.DB.prepare('DELETE FROM my_list'),
      env.DB.prepare('DELETE FROM profiles'),
      env.DB.prepare('DELETE FROM invites'),
      env.DB.prepare('DELETE FROM users'),
    ]);
  });

  it('ranks 1080p H.264/AAC highest for standard media and Dual-Audio highest for Anime', () => {
    const standardRanked = rankStreamSources(
      [
        {
          id: 'uncached-1080',
          provider: 'torrentio',
          sourceType: 'torrent',
          title: 'Movie.2024.1080p.WEB-DL.x264.AAC-Group',
          infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          sizeBytes: 2_000_000_000,
          cached: false,
          seeders: 200,
        },
        {
          id: 'cached-4k-hevc',
          provider: 'torbox_search',
          sourceType: 'torrent',
          title: 'Movie.2024.2160p.WEB-DL.x265.DTS-HD-Group',
          infoHash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          sizeBytes: 18_000_000_000,
          cached: true,
          seeders: 30,
        },
        {
          id: 'cached-1080-h264',
          provider: 'torbox_search',
          sourceType: 'torrent',
          title: 'Movie.2024.1080p.WEB-DL.x264.AAC.English-YTS',
          infoHash: 'cccccccccccccccccccccccccccccccccccccccc',
          sizeBytes: 2_100_000_000,
          cached: true,
          seeders: 80,
        },
      ],
      { isAnime: false },
    );

    // Being cached is only a tiebreaker: a healthy 1080p download beats a cached 4K HEVC release.
    expect(standardRanked.map((s) => s.id)).toEqual(['cached-1080-h264', 'uncached-1080', 'cached-4k-hevc']);

    const animeRanked = rankStreamSources(
      [
        {
          id: 'anime-sub',
          provider: 'torbox_search',
          sourceType: 'torrent',
          title: '[SubsPlease] Anime Show - 01 (1080p) [H264 AAC]',
          infoHash: '1111111111111111111111111111111111111111',
          sizeBytes: 1_200_000_000,
          cached: true,
          seeders: 150,
        },
        {
          id: 'anime-dual',
          provider: 'torbox_search',
          sourceType: 'torrent',
          title: '[Judas] Anime Show - 01 [1080p][H264][AAC][Dual-Audio]',
          infoHash: '2222222222222222222222222222222222222222',
          sizeBytes: 900_000_000,
          cached: true,
          seeders: 60,
        },
      ],
      { isAnime: true },
    );

    expect(animeRanked[0]?.id).toBe('anime-dual');
    expect(animeRanked[0]?.audioProfile).toBe('dual');

    const picked = selectBestVideoFile(
      [
        { id: 0, name: 'Show/sample.mkv', size: 50_000_000 },
        { id: 1, name: 'Show/Show.S02E01.1080p.mkv', size: 1_200_000_000 },
        { id: 2, name: 'Show/Show.S02E05.1080p.mkv', size: 1_250_000_000 },
        { id: 3, name: 'Show/Show.S02E05.srt', size: 80_000 },
      ],
      2,
      5,
    );
    expect(picked?.id).toBe(2);
  });

  it('caches TMDB anime and detail lookups in KV without exposing TMDB_API_KEY', async () => {
    let tmdbHits = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.themoviedb.org/3/')) {
        tmdbHits += 1;
        return Response.json({
          page: 1,
          total_pages: 1,
          total_results: 1,
          results: [
            {
              id: 37854,
              name: 'One Piece',
              overview: 'Pirates seek the One Piece.',
              poster_path: '/poster.jpg',
              backdrop_path: '/backdrop.jpg',
              first_air_date: '1999-10-20',
              vote_average: 8.7,
              genre_ids: [16, 10759],
              original_language: 'ja',
              adult: false,
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    try {
      const res1 = await apiRequest('/api/tmdb/anime');
      expect(res1.status).toBe(200);
      const body1 = await res1.json<{ hero: { title: string; isAnime: boolean }; rows: unknown[] }>();
      expect(body1.hero.title).toBe('One Piece');
      expect(body1.hero.isAnime).toBe(true);
      const hitsAfterFirst = tmdbHits;
      expect(hitsAfterFirst).toBeGreaterThan(0);

      // Second call is served cleanly from KV cache with zero additional TMDB HTTP calls
      const res2 = await apiRequest('/api/tmdb/anime');
      expect(res2.status).toBe(200);
      expect(tmdbHits).toBe(hitsAfterFirst);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('resolves cached sources via Torrentio fallback + TorBox HLS-first, falls back to requestdl, and handles uncached polling', async () => {
    const hashCached = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    const hashUncached = 'cafebabecafebabecafebabecafebabecafebabe';
    let hlsEnabled = true;
    let keyedDownload = false;
    let uncachedReady = false;
    let statusError: { status: number; code: string } | null = null;
    let downloadsCreated = 0;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.startsWith('https://api.themoviedb.org/3/movie/603')) {
        return Response.json({
          id: 603,
          title: 'The Matrix',
          overview: 'Neo wakes up.',
          genre_ids: [28, 878],
          original_language: 'en',
          external_ids: { imdb_id: 'tt0133093' },
          credits: { cast: [] },
          videos: { results: [] },
          recommendations: { results: [] },
        });
      }
      if (url.startsWith('https://api.themoviedb.org/3/movie/999')) {
        return Response.json({
          id: 999,
          title: 'Uncached Film',
          overview: 'Needs download.',
          genre_ids: [18],
          original_language: 'en',
          external_ids: { imdb_id: 'tt0000999' },
          credits: { cast: [] },
          videos: { results: [] },
          recommendations: { results: [] },
        });
      }
      if (url.startsWith('https://search-api.torbox.app/')) {
        return Response.json({ success: true, data: [] }); // Trigger Torrentio fallback
      }
      if (url.includes('/stream/movie/tt0133093.json')) {
        return Response.json({
          streams: [
            {
              name: 'Torrentio\n1080p',
              title: 'The.Matrix.1999.1080p.x264.AAC.mp4\n👤 120 💾 2.1 GB',
              infoHash: hashCached,
              fileIdx: 0,
            },
          ],
        });
      }
      if (url.includes('/stream/movie/tt0000999.json')) {
        return Response.json({
          streams: [
            {
              name: 'Torrentio\n1080p',
              title: 'Uncached.Film.2025.1080p.x264.AAC\n👤 45 💾 1.8 GB',
              infoHash: hashUncached,
              fileIdx: 0,
            },
          ],
        });
      }
      if (url.includes('/v1/api/torrents/checkcached')) {
        if (url.includes(hashCached)) {
          return Response.json({ success: true, data: { [hashCached]: { name: 'The Matrix' } } });
        }
        return Response.json({ success: true, data: {} });
      }
      if (url.includes('/v1/api/torrents/mylist')) {
        if (url.includes('id=7002')) {
          if (statusError) {
            return Response.json({ success: false, error: statusError.code, data: null }, { status: statusError.status });
          }
          return Response.json({
            success: true,
            data: {
              id: 7002,
              name: 'Uncached Film',
              hash: hashUncached,
              size: 1_800_000_000,
              progress: uncachedReady ? 1 : 0.42,
              download_finished: uncachedReady,
              download_state: uncachedReady ? 'completed' : 'downloading',
              download_speed: uncachedReady ? 0 : 12_500_000,
              seeds: 45,
              files: [{ id: 0, name: 'Uncached.Film.1080p.mp4', size: 1_800_000_000 }],
            },
          });
        }
        return Response.json({
          success: true,
          data: [
            {
              id: 7001,
              name: 'The Matrix',
              hash: hashCached,
              size: 2_100_000_000,
              progress: 1,
              download_finished: true,
              cached: true,
              files: [{ id: 0, name: 'The.Matrix.1999.1080p.mp4', size: 2_100_000_000 }],
            },
          ],
        });
      }
      if (url.includes('/v1/api/torrents/createtorrent')) {
        downloadsCreated += 1;
        return Response.json({ success: true, data: { torrent_id: 7002 } });
      }
      if (url.includes('/v1/api/stream/createstream')) {
        if (!hlsEnabled) {
          return new Response('HLS unavailable', { status: 503 });
        }
        const parsed = new URL(url);
        const audioIdx = parsed.searchParams.get('chosen_audio_index') || '0';
        return Response.json({
          success: true,
          data: {
            presigned_token: 'ps-tok-123',
            hls_url: `https://flux-007.wnam.tb-cdn.io/stream/ps-tok-123/null/null/${audioIdx}/playlist.m3u8?token=test-torbox-key&scrobbling_enabled=False`,
            metadata: {
              audios: [
                { index: 1, language: 'tam', language_full: 'Tamil' },
                { index: 2, language: 'eng', language_full: 'English', title: 'English commentary' },
                { index: 3, language: 'en-US', language_full: 'English', title: 'English main audio' },
              ],
            },
          },
        });
      }
      if (url.startsWith('https://flux-007.wnam.tb-cdn.io/stream/ps-tok-123/null/null/2/playlist.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:5.0,\nvideo1.ts\n#EXT-X-ENDLIST\n', {
          status: 200,
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
        });
      }
      if (url.includes('/v1/api/stream/getstreamdata')) {
        return Response.json({
          success: true,
          data: { hls_url: 'https://cdn-hls.torbox.app/stream/abc/master.m3u8' },
        });
      }
      if (url.includes('/v1/api/torrents/requestdl')) {
        return Response.json({
          success: true,
          data: keyedDownload
            ? 'https://cdn-dl.torbox.app/dl/file.mp4?token=test-torbox-key'
            : 'https://cdn-dl.torbox.app/temp/signed-download-id/file.mp4',
        });
      }
      if (url.startsWith('https://cdn-dl.torbox.app/dl/file.mp4')) {
        const range = (input instanceof Request ? input.headers : new Headers(init?.headers)).get('Range');
        return new Response('0123456789', {
          status: range ? 206 : 200,
          headers: { 'Content-Type': 'video/mp4', ...(range ? { 'Content-Range': 'bytes 0-9/100' } : {}) },
        });
      }

      throw new Error(`Unexpected fetch in stream test: ${url}`);
    });

    try {
      // 1. Cached resolution via Torrentio fallback -> HLS-first with auto English audio + secret-free manifest rewrite
      const hlsRes = await apiRequest('/api/stream/resolve', {
        method: 'POST',
        body: JSON.stringify({ tmdbId: 603, mediaType: 'movie' }),
      });
      expect(hlsRes.status).toBe(200);
      const hlsBody = await hlsRes.json<{
        status: string;
        playbackFormat: string;
        playbackUrl: string;
        selectedAudioIndex: number;
        audioTracks: Array<{ index: number; language: string }>;
        selectedSource: { provider: string; cached: boolean };
      }>();
      expect(hlsBody.status).toBe('ready');
      expect(hlsBody.playbackFormat).toBe('hls');
      expect(hlsBody.playbackUrl).toMatch(/^\/api\/stream\/hls\/[0-9a-f-]+\/playlist\.m3u8$/);
      expect(hlsBody.playbackUrl).not.toContain('test-torbox-key');
      expect(hlsBody.selectedAudioIndex).toBe(2);
      expect(hlsBody.audioTracks).toHaveLength(3);
      expect(hlsBody.selectedSource.provider).toBe('torrentio');
      expect(hlsBody.selectedSource.cached).toBe(true);

      const m3u8Res = await apiRequest(hlsBody.playbackUrl);
      expect(m3u8Res.status).toBe(200);
      const m3u8Body = await m3u8Res.text();
      expect(m3u8Body).toContain('https://flux-007.wnam.tb-cdn.io/stream/ps-tok-123/null/null/2/video1.ts');
      expect(m3u8Body).not.toContain('test-torbox-key');

      // 2. Direct-play requestdl fallback when HLS transcoding fails
      hlsEnabled = false;
      const directRes = await apiRequest('/api/stream/resolve', {
        method: 'POST',
        body: JSON.stringify({ tmdbId: 603, mediaType: 'movie' }),
      });
      expect(directRes.status).toBe(200);
      const directBody = await directRes.json<{ playbackFormat: string; playbackUrl: string }>();
      expect(directBody.playbackFormat).toBe('direct');
      expect(directBody.playbackUrl).toBe(
        'https://cdn-dl.torbox.app/temp/signed-download-id/file.mp4',
      );
      expect(directBody.playbackUrl).not.toContain('test-torbox-key');

      // 2b. A download link carrying the API key is relayed through the Worker, never handed out
      keyedDownload = true;
      const keyedRes = await apiRequest('/api/stream/resolve', { method: 'POST', body: JSON.stringify({ tmdbId: 603, mediaType: 'movie' }) });
      const keyedBody = await keyedRes.json<{ playbackFormat: string; playbackUrl: string }>();
      expect(keyedBody.playbackFormat).toBe('direct');
      expect(keyedBody.playbackUrl).toMatch(/^\/api\/stream\/direct\/[0-9a-f-]{36}$/);
      const relayed = await apiRequest(keyedBody.playbackUrl, { headers: { Range: 'bytes=0-9' } });
      expect(relayed.status).toBe(206);
      expect(relayed.headers.get('Content-Range')).toBe('bytes 0-9/100');
      expect(await relayed.text()).toBe('0123456789');
      keyedDownload = false;

      // 3. Uncached resolution -> downloading status -> polling becomes ready
      hlsEnabled = true;
      const uncachedRes = await apiRequest('/api/stream/resolve', {
        method: 'POST',
        body: JSON.stringify({ tmdbId: 999, mediaType: 'movie' }),
      });
      expect(uncachedRes.status).toBe(200);
      const uncachedBody = await uncachedRes.json<{
        status: string;
        downloadId: string;
        progress: number;
      }>();
      expect(uncachedBody.status).toBe('downloading');
      expect(uncachedBody.downloadId).toBe('7002');
      expect(uncachedBody.progress).toBeCloseTo(0.42);

      const statusPath = '/api/stream/status/7002?mediaType=torrent';
      for (const upstreamError of [{ status: 429, code: 'RATE_LIMIT_EXCEEDED' }, { status: 200, code: 'DOWNLOAD_SERVER_OFFLINE' }]) {
        statusError = upstreamError;
        const unavailable = await apiRequest(statusPath);
        expect(unavailable.status).toBe(503);
        await expect(unavailable.json()).resolves.toMatchObject({ code: 'DEBRID_UNAVAILABLE' });
      }

      statusError = null;
      uncachedReady = true;
      const pollRes = await apiRequest(statusPath);
      expect(pollRes.status).toBe(200);
      const pollBody = await pollRes.json<{
        ready: boolean;
        playbackUrl: string;
        playbackFormat: string;
      }>();
      expect(pollBody.ready).toBe(true);
      expect(pollBody.playbackFormat).toBe('hls');
      expect(pollBody.playbackUrl).toMatch(/^\/api\/stream\/hls\/[0-9a-f-]+\/playlist\.m3u8$/);
      expect(downloadsCreated).toBe(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('converts SRT and zipped SubDL subtitles into WebVTT and runs TorBox cleanup cron safely', async () => {
    const sampleSrt = '1\r\n00:00:01,500 --> 00:00:04,250\r\nHello Arrflix!\r\n';
    const vtt = convertSrtToVtt(sampleSrt);
    expect(vtt.startsWith('WEBVTT')).toBe(true);
    expect(vtt).toContain('00:00:01.500 --> 00:00:04.250');

    const zipBuf = buildStoredZip('movie.en.srt', sampleSrt);
    const extracted = await extractSubtitleFromZip(zipBuf);
    expect(extracted).toBe(sampleSrt);

    // Mark hashA as actively watched in KV; hashB is expired (72h old)
    await env.CACHE.put('watching:activehash', new Date().toISOString());
    const deletedIds: number[] = [];

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes('/v1/api/torrents/mylist')) {
        return Response.json({
          success: true,
          data: [
            {
              id: 101,
              name: 'Active Stream',
              hash: 'activehash',
              size: 1000,
              progress: 1,
              cached: true,
              active: true,
              created_at: '2020-01-01T00:00:00.000Z',
              updated_at: '2020-01-01T00:00:00.000Z',
            },
            {
              id: 102,
              name: 'Old Completed Download',
              hash: 'oldhash',
              size: 2000,
              progress: 1,
              cached: true,
              active: false,
              created_at: '2020-01-01T00:00:00.000Z',
              updated_at: '2020-01-01T00:00:00.000Z',
            },
          ],
        });
      }
      if (url.includes('/v1/api/usenet/mylist')) {
        return Response.json({ success: true, data: [] });
      }
      if (url.includes('/v1/api/torrents/controltorrent')) {
        const parsed = JSON.parse(String(init?.body || '{}')) as { torrent_id: number };
        deletedIds.push(parsed.torrent_id);
        return Response.json({ success: true, data: null });
      }
      throw new Error(`Unexpected fetch in cron test: ${url}`);
    });

    try {
      const promises: Promise<unknown>[] = [];
      const ctx = {
        waitUntil(p: Promise<unknown>) {
          promises.push(p);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext;

      await worker.scheduled(
        { cron: '0 */6 * * *', scheduledTime: Date.now(), noRetry() {} } as ScheduledController,
        env as unknown as AppBindings,
        ctx,
      );
      await Promise.all(promises);

      expect(deletedIds).toEqual([102]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('supports bulk deleting multiple debrid downloads and reports partial failures cleanly', async () => {
    const meRes = await apiRequest('/api/auth/me');
    expect(meRes.status).toBe(200);
    const me = await meRes.json<{ profiles: Array<{ id: string }> }>();
    const adminHeaders = { 'X-Profile-Id': me.profiles[0]!.id };

    const emptyRes = await apiRequest('/api/admin/debrid/bulk-delete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ items: [] }),
    });
    expect(emptyRes.status).toBe(400);

    const invalidRes = await apiRequest('/api/admin/debrid/bulk-delete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ items: [{ type: 'invalid', id: 1 }] }),
    });
    expect(invalidRes.status).toBe(400);

    const torboxCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      torboxCalls.push({ path: new URL(url).pathname, body });

      if (url.includes('/v1/api/torrents/controltorrent')) {
        if (body.torrent_id === 999) {
          return Response.json({ success: false, detail: 'Torrent not found' });
        }
        return Response.json({ success: true, data: null });
      }
      if (url.includes('/v1/api/usenet/controlusenetdownload')) {
        return Response.json({ success: true, data: null });
      }
      throw new Error(`Unexpected fetch in bulk-delete test: ${url}`);
    });

    try {
      const res = await apiRequest('/api/admin/debrid/bulk-delete', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          items: [
            { type: 'torrent', id: '101' },
            { type: 'torrent', id: '101' },
            { type: 'usenet', id: '202' },
            { type: 'torrent', id: '999' },
          ],
        }),
      });
      expect(res.status).toBe(200);
      const payload = await res.json<{
        deletedCount: number;
        failedCount: number;
        deleted: Array<{ type: string; id: string }>;
        failed: Array<{ type: string; id: string; error: string }>;
      }>();

      expect(payload).toEqual({
        deletedCount: 2,
        failedCount: 1,
        deleted: [
          { type: 'torrent', id: '101' },
          { type: 'usenet', id: '202' },
        ],
        failed: [
          { type: 'torrent', id: '999', error: 'Torrent not found' },
        ],
      });
      expect(torboxCalls).toEqual([
        { path: '/v1/api/torrents/controltorrent', body: { torrent_id: 101, operation: 'delete' } },
        { path: '/v1/api/usenet/controlusenetdownload', body: { usenet_id: 202, operation: 'delete' } },
        { path: '/v1/api/torrents/controltorrent', body: { torrent_id: 999, operation: 'delete' } },
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('strictly restricts Kids profiles by verified content rating across catalogs, search, details, lists, and streams', async () => {
    const kidsRes = await apiRequest('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name: 'Kiddo', isKids: true }),
    });
    expect(kidsRes.status).toBe(201);
    const { profile: kidsProfile } = await kidsRes.json<{ profile: { id: string; isKids: boolean } }>();
    expect(kidsProfile.isKids).toBe(true);

    const adultPinRes = await apiRequest('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name: 'Parents', isKids: false }),
    });
    const { profile: adultProfile } = await adultPinRes.json<{ profile: { id: string } }>();
    await apiRequest(`/api/profiles/${adultProfile.id}/pin`, {
      method: 'PUT',
      body: JSON.stringify({ pin: '1234' }),
    });

    const requestedUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);

      if (url.startsWith('https://api.themoviedb.org/3/discover/movie')) {
        return Response.json({
          page: 1,
          results: [
            { id: 2005, title: 'PG Adventure', poster_path: '/pg.jpg', backdrop_path: '/pg-bg.jpg', overview: 'Safe', genre_ids: [16, 10751], original_language: 'en' },
          ],
        });
      }
      if (url.startsWith('https://api.themoviedb.org/3/discover/tv')) {
        return Response.json({
          page: 1,
          results: [
            { id: 1001, name: 'Safe Kids Show', poster_path: '/s1.jpg', backdrop_path: '/s1b.jpg', overview: 'Safe', genre_ids: [10762, 16], original_language: 'en' },
            { id: 1002, name: 'Adult Animated', poster_path: '/s2.jpg', genre_ids: [16], original_language: 'en' },
            { id: 1003, name: 'Teen Animated', poster_path: '/s3.jpg', genre_ids: [16], original_language: 'en' },
            { id: 1004, name: 'Unrated Show', poster_path: '/s4.jpg', genre_ids: [10762], original_language: 'en' },
          ],
        });
      }
      if (url.startsWith('https://api.themoviedb.org/3/search/multi')) {
        return Response.json({
          page: 1,
          total_pages: 1,
          total_results: 5,
          results: [
            { id: 2001, media_type: 'movie', title: 'R Animated Hero', genre_ids: [16, 10751], original_language: 'en' },
            { id: 2002, media_type: 'tv', name: 'TV-MA Hero Anime', genre_ids: [16], original_language: 'ja' },
            { id: 2003, media_type: 'movie', title: 'PG-13 Hero', genre_ids: [28, 10751], original_language: 'en' },
            { id: 2004, media_type: 'movie', title: 'Unrated Hero', genre_ids: [16], original_language: 'en' },
            { id: 2005, media_type: 'movie', title: 'PG Hero', genre_ids: [16, 10751], original_language: 'en' },
          ],
        });
      }
      if (url.startsWith('https://api.themoviedb.org/3/tv/1001')) {
        return Response.json({ id: 1001, name: 'Safe Kids Show', genre_ids: [10762], content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-Y7' }] } });
      }
      if (url.startsWith('https://api.themoviedb.org/3/tv/1002')) {
        return Response.json({ id: 1002, name: 'Adult Animated', genre_ids: [16], content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-MA' }] } });
      }
      if (url.startsWith('https://api.themoviedb.org/3/tv/1003')) {
        return Response.json({ id: 1003, name: 'Teen Animated', genre_ids: [16], content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-14' }] } });
      }
      if (url.startsWith('https://api.themoviedb.org/3/tv/1004')) {
        return Response.json({ id: 1004, name: 'Unrated Show', genre_ids: [10762], content_ratings: { results: [] } });
      }
      if (url.startsWith('https://api.themoviedb.org/3/movie/2001')) {
        return Response.json({ id: 2001, title: 'R Animated Hero', genre_ids: [16], release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'R' }] }] } });
      }
      if (url.startsWith('https://api.themoviedb.org/3/tv/2002')) {
        return Response.json({ id: 2002, name: 'TV-MA Hero Anime', genre_ids: [16], content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-MA' }] } });
      }
      if (url.startsWith('https://api.themoviedb.org/3/movie/2003')) {
        return Response.json({ id: 2003, title: 'PG-13 Hero', genre_ids: [28], release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'PG-13' }] }] } });
      }
      if (url.startsWith('https://api.themoviedb.org/3/movie/2004')) {
        return Response.json({ id: 2004, title: 'Unrated Hero', genre_ids: [16], release_dates: { results: [] } });
      }
      if (url.startsWith('https://api.themoviedb.org/3/movie/2005')) {
        return Response.json({
          id: 2005,
          title: 'PG Hero',
          genre_ids: [16, 10751],
          release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'PG' }] }] },
          recommendations: {
            results: [
              { id: 2001, title: 'R Animated Hero', genre_ids: [16] },
              { id: 2005, title: 'PG Hero', genre_ids: [16] },
            ],
          },
        });
      }
      throw new Error(`Unexpected fetch in kids rating test: ${url}`);
    });

    try {
      // 1. Movies catalog for Kids uses strict /discover/movie US G|PG instead of uncertified endpoints
      const moviesRes = await apiRequest(`/api/tmdb/movies?profileId=${kidsProfile.id}`);
      expect(moviesRes.status).toBe(200);
      const discoverMovieCalls = requestedUrls.filter((u) => u.includes('/discover/movie'));
      expect(discoverMovieCalls.length).toBeGreaterThan(0);
      expect(discoverMovieCalls.every((u) => u.includes('certification_country=US') && (u.includes('certification=G%7CPG') || u.includes('certification=G|PG')))).toBe(true);
      expect(requestedUrls.some((u) => u.includes('/movie/popular') || u.includes('/movie/top_rated') || u.includes('/trending/movie'))).toBe(false);

      // 2. TV catalog for Kids verifies actual ratings and drops TV-MA, TV-14, and unrated titles
      const tvRes = await apiRequest(`/api/tmdb/tv?profileId=${kidsProfile.id}`);
      expect(tvRes.status).toBe(200);
      const tvBody = await tvRes.json<{ rows: Array<{ items: Array<{ id: number }> }> }>();
      expect(tvBody.rows[0]?.items.map((i) => i.id)).toEqual([1001]);

      // 3. Search blocks R / TV-MA / PG-13 / unrated titles even when Animation (16) or Family (10751)
      const searchRes = await apiRequest(`/api/tmdb/search?q=Hero&profileId=${kidsProfile.id}`);
      expect(searchRes.status).toBe(200);
      const searchBody = await searchRes.json<{ results: Array<{ id: number }> }>();
      expect(searchBody.results.map((r) => r.id)).toEqual([2005]);

      // 4. Details, season, my-list, and stream resolve block non-kid-safe titles with 403 KIDS_RESTRICTED
      expect((await apiRequest(`/api/tmdb/details/movie/2001?profileId=${kidsProfile.id}`)).status).toBe(403);
      expect((await apiRequest(`/api/tmdb/details/tv/1003?profileId=${kidsProfile.id}`)).status).toBe(403);
      expect((await apiRequest(`/api/tmdb/details/movie/2004?profileId=${kidsProfile.id}`)).status).toBe(403);
      expect((await apiRequest(`/api/tmdb/tv/1002/season/1?profileId=${kidsProfile.id}`)).status).toBe(403);

      const safeDetailsRes = await apiRequest(`/api/tmdb/details/movie/2005?profileId=${kidsProfile.id}`);
      expect(safeDetailsRes.status).toBe(200);
      const safeDetails = await safeDetailsRes.json<{ recommendations: Array<{ id: number }> }>();
      expect(safeDetails.recommendations.map((r) => r.id)).toEqual([2005]);

      expect((await apiRequest('/api/my-list', {
        method: 'POST',
        body: JSON.stringify({ profileId: kidsProfile.id, tmdbId: 2001, mediaType: 'movie' }),
      })).status).toBe(403);

      const blockedStream = await apiRequest('/api/stream/resolve', {
        method: 'POST',
        body: JSON.stringify({ profileId: kidsProfile.id, tmdbId: 2001, mediaType: 'movie' }),
      });
      expect(blockedStream.status).toBe(403);
      expect((await blockedStream.json<{ code: string }>()).code).toBe('KIDS_RESTRICTED');

      // 5. Locked adult profile cannot be spoofed via profileId without X-Profile-Unlock token
      expect((await apiRequest(`/api/tmdb/details/movie/2001?profileId=${adultProfile.id}`)).status).toBe(403);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('matches subtitles by video release, extracts the requested episode from ZIP packs, and normalizes SRT cues', async () => {
    // 1. Single-digit hours, ASS tags, and compact cue spacing convert cleanly to WebVTT
    const messySrt = '1\n0:01:02,50 --> 0:01:04,750\n{\\an8}First line\n2\n00:01:05,100 --> 00:01:07,200\nSecond line\n';
    const cleanVtt = convertSrtToVtt(messySrt);
    expect(cleanVtt).toContain('00:01:02.500 --> 00:01:04.750');
    expect(cleanVtt).toContain('\n\n00:01:05.100 --> 00:01:07.200');
    expect(cleanVtt).not.toContain('{\\an8}');
    expect(cleanVtt).toContain('First line');

    // 2. Multi-episode season ZIP extracts the matching episode instead of Episode 1
    const zipEntries = [
      { name: 'Show.S02E01.WEB-DL.srt', content: '1\n00:00:01,000 --> 00:00:02,000\nEpisode 1 sub\n' },
      { name: 'Show.S02E05.WEB-DL.srt', content: '1\n00:00:01,000 --> 00:00:02,000\nEpisode 5 sub\n' },
      { name: 'Show.S02E06.WEB-DL.srt', content: '1\n00:00:01,000 --> 00:00:02,000\nEpisode 6 sub\n' },
    ];
    const parts = zipEntries.map((entry) => buildStoredZip(entry.name, entry.content));
    const totalLen = parts.reduce((sum, buf) => sum + buf.byteLength, 0);
    const multiZip = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of parts) {
      multiZip.set(new Uint8Array(part), offset);
      offset += part.byteLength;
    }

    const pickedEp5 = await extractSubtitleFromZip(multiZip.buffer, { season: 2, episode: 5 });
    expect(pickedEp5).toContain('Episode 5 sub');
    expect(pickedEp5).not.toContain('Episode 1 sub');

    // 3. Release-aware subtitle ranking prioritizes matching format/group and carries episode params on SubDL URLs
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.opensubtitles.com/api/v1/subtitles')) {
        return Response.json({
          data: [
            {
              id: 'os1',
              attributes: {
                language: 'en',
                hearing_impaired: false,
                from_trusted: true,
                download_count: 50000,
                release: 'Show.S02E05.1080p.BluRay.x264-SPARKS',
                files: [{ file_id: 101, file_name: 'Show.S02E05.BluRay.srt' }],
              },
            },
            {
              id: 'os2',
              attributes: {
                language: 'en',
                hearing_impaired: false,
                from_trusted: true,
                download_count: 12000,
                release: 'Show.S02E05.1080p.ATVP.WEB-DL.DDP5.1.H264-FLUX',
                files: [{ file_id: 202, file_name: 'Show.S02E05.FLUX.srt' }],
              },
            },
          ],
        });
      }
      if (url.startsWith('https://api.subdl.com/api/v1/subtitles')) {
        return Response.json({
          status: true,
          subtitles: [
            {
              release_name: 'Show.S02.Complete.WEB-DL',
              lang: 'English',
              url: '/subtitle/999-pack.zip',
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    try {
      const mockEnv = {
        ...(env as unknown as AppBindings),
        OPENSUBTITLES_API_KEY: 'test-os-key',
        SUBDL_API_KEY: 'test-subdl-key',
      };

      const webRanked = await searchExternalSubtitles(mockEnv, {
        tmdbId: 55555,
        mediaType: 'tv',
        imdbId: 'tt5555555',
        season: 2,
        episode: 5,
        release: 'Show.S02E05.1080p.ATVP.WEB-DL.DDP5.1-FLUX.mkv',
      });
      // Only the subtitle made for this release is offered; the BluRay and season-pack guesses are dropped.
      expect(webRanked.map((t) => t.id)).toEqual(['os_202']);
      expect(webRanked[0]).toMatchObject({ synced: 'release', isDefault: true });

      // With nothing verified, the single best guess stays available (never auto-selected) and SubDL URLs carry the episode
      const guessed = await searchExternalSubtitles(mockEnv, {
        tmdbId: 55555, mediaType: 'tv', imdbId: 'tt5555555', season: 2, episode: 5,
        release: 'Show.S02E05.720p.HDTV.x264-OTHER.mkv',
      });
      expect(guessed).toHaveLength(1);
      expect(guessed[0]).toMatchObject({ synced: null, isDefault: false });
      const subdlTrack = (await searchExternalSubtitles(mockEnv, {
        tmdbId: 55555, mediaType: 'tv', imdbId: 'tt5555555', season: 2, episode: 5, release: 'Show.S02.Complete.WEB-DL',
      })).find((t) => t.source === 'subdl');
      expect(subdlTrack?.url).toContain('season=2');
      expect(subdlTrack?.url).toContain('episode=5');

      // Cached pool re-scores instantly for a BluRay release without re-hitting upstream providers
      const blurayRanked = await searchExternalSubtitles(mockEnv, {
        tmdbId: 55555,
        mediaType: 'tv',
        imdbId: 'tt5555555',
        season: 2,
        episode: 5,
        release: 'Show.S02E05.1080p.BluRay.x264-SPARKS.mkv',
      });
      expect(blurayRanked[0]?.id).toBe('os_101');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
