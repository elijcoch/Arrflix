import { DOWNLOAD_FAILED, type StreamResolveReadyResponse } from '@arrflix/shared';
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import type { AppBindings } from '../src/types';
import { firstProfileId } from './ownerProfile';

const ZIP = 'a1'.repeat(20);
const GOOD = 'b2'.repeat(20);

describe('unplayable releases', () => {
  // Stream resolution requires a profile, as the apps always send one.
  let profile: Record<string, string> = {};
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    profile = { 'X-Profile-Id': await firstProfileId((path) => Promise.resolve(app.fetch(new Request(`http://localhost${path}`), env as unknown as AppBindings))) };
  });
  afterEach(() => vi.restoreAllMocks());

  it('skips cached batches without a matching video file and never adds them', async () => {
    const created: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.hostname === 'api.themoviedb.org') {
        return Response.json({
          id: 4242, title: 'Batch Test', original_title: 'Batch Test', release_date: '2001-01-01', original_language: 'en',
          genres: [], runtime: 100, imdb_id: 'tt4242424', external_ids: { imdb_id: 'tt4242424' }, credits: { cast: [] },
          videos: { results: [] }, recommendations: { results: [] }, release_dates: { results: [] }, alternative_titles: { titles: [] },
        });
      }
      if (url.hostname === 'torrentio.strem.fun') {
        return Response.json({ streams: [
          { name: 'Torrentio\n1080p', title: 'Batch.Test.2001.1080p.BluRay.x264.AAC.English.mp4\n👤 900 💾 4 GB', infoHash: ZIP, behaviorHints: { filename: 'Batch.Test.2001.1080p.BluRay.x264.AAC.English.mp4', videoSize: 4e9 } },
          { name: 'Torrentio\n1080p', title: 'Batch.Test.2001.1080p.WEB.x264-Group.mkv\n👤 20 💾 3 GB', infoHash: GOOD, behaviorHints: { filename: 'Batch.Test.2001.1080p.WEB.x264-Group.mkv', videoSize: 3e9 } },
        ] });
      }
      if (url.pathname.endsWith('/torrents/checkcached')) {
        if (url.searchParams.get('list_files') === 'true') {
          return Response.json({ success: true, data: {
            [ZIP]: { files: [{ name: 'Batch Test (01-900) (Batch).zip', size: 9e10 }] },
            [GOOD]: { files: [{ name: 'Batch.Test.2001.1080p.WEB.x264-Group.mkv', size: 3e9 }] },
          } });
        }
        return Response.json({ success: true, data: { [ZIP]: {}, [GOOD]: {} } });
      }
      if (url.pathname.endsWith('/torrents/mylist')) {
        return Response.json({ success: true, data: [{
          id: 55, hash: GOOD, name: 'Batch Test', size: 3e9, progress: 1, download_finished: true, download_present: true,
          files: [{ id: 0, name: 'Batch.Test.2001.1080p.WEB.x264-Group.mkv', size: 3e9 }],
        }] });
      }
      if (url.pathname.endsWith('/torrents/createtorrent')) {
        created.push('create');
        return Response.json({ success: false, detail: 'should not be called' });
      }
      if (url.pathname.endsWith('/stream/createstream')) {
        return Response.json({ success: true, data: { hls_url: 'https://cdn.example.test/good.m3u8', metadata: { video: { duration: '6000' } } } });
      }
      if (url.pathname.endsWith('/usenet/checkcached')) return Response.json({ success: true, data: {} });
      return Response.json({ streams: [] });
    });

    const res = await app.fetch(new Request('http://localhost/api/stream/resolve', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...profile }, body: JSON.stringify({ tmdbId: 4242, mediaType: 'movie' }),
    }), env as unknown as AppBindings);
    expect(res.status).toBe(200);
    const body = await res.json<StreamResolveReadyResponse>();
    expect(body.selectedSource.infoHash).toBe(GOOD);
    expect(body.alternatives.some((s) => s.infoHash === ZIP)).toBe(false);
    expect(created).toHaveLength(0);
  });

  it('waits for TorBox to list files of a just-added release instead of rejecting it', async () => {
    let listCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.hostname === 'api.themoviedb.org') {
        return Response.json({
          id: 4343, title: 'Fresh Test', original_title: 'Fresh Test', release_date: '2002-01-01', original_language: 'en',
          genres: [], runtime: 100, imdb_id: 'tt4343434', external_ids: { imdb_id: 'tt4343434' }, credits: { cast: [] },
          videos: { results: [] }, recommendations: { results: [] }, release_dates: { results: [] }, alternative_titles: { titles: [] },
        });
      }
      if (url.hostname === 'torrentio.strem.fun') {
        return Response.json({ streams: [
          { name: 'Torrentio\n1080p', title: 'Fresh.Test.2002.1080p.WEB.x264-Group.mkv\n👤 20 💾 3 GB', infoHash: GOOD, behaviorHints: { filename: 'Fresh.Test.2002.1080p.WEB.x264-Group.mkv', videoSize: 3e9 } },
        ] });
      }
      if (url.pathname.endsWith('/torrents/checkcached')) return Response.json({ success: true, data: { [GOOD]: {} } });
      if (url.pathname.endsWith('/torrents/mylist')) {
        listCalls += 1;
        const files = listCalls === 1 ? [] : [{ id: 3, name: 'Fresh.Test.2002.1080p.WEB.x264-Group.mkv', size: 3e9 }];
        const item = { id: 56, hash: GOOD, name: 'Fresh Test', size: 3e9, progress: 1, download_finished: true, download_present: true, files };
        return Response.json({ success: true, data: url.searchParams.has('id') ? item : [item] });
      }
      if (url.pathname.endsWith('/stream/createstream')) {
        return Response.json({ success: true, data: { hls_url: 'https://cdn.example.test/fresh.m3u8', metadata: { video: { duration: '6000' } } } });
      }
      if (url.pathname.endsWith('/usenet/checkcached')) return Response.json({ success: true, data: {} });
      return Response.json({ streams: [] });
    });

    const res = await app.fetch(new Request('http://localhost/api/stream/resolve', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...profile }, body: JSON.stringify({ tmdbId: 4343, mediaType: 'movie' }),
    }), env as unknown as AppBindings);
    expect(res.status).toBe(200);
    const body = await res.json<StreamResolveReadyResponse>();
    expect(body.status).toBe('ready');
    expect(body.fileId).toBe('3');
  });

  it('removes a release it just added when it turns out to have no playable file', async () => {
    const deleted: unknown[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.hostname === 'api.themoviedb.org') {
        return Response.json({
          id: 4444, title: 'Archive Test', original_title: 'Archive Test', release_date: '2003-01-01', original_language: 'en',
          genres: [], runtime: 100, imdb_id: 'tt4444444', external_ids: { imdb_id: 'tt4444444' }, credits: { cast: [] },
          videos: { results: [] }, recommendations: { results: [] }, release_dates: { results: [] }, alternative_titles: { titles: [] },
        });
      }
      if (url.hostname === 'torrentio.strem.fun') {
        return Response.json({ streams: [
          { name: 'Torrentio\n1080p', title: 'Archive.Test.2003.1080p.WEB.x264-Group.mkv\n👤 20 💾 3 GB', infoHash: ZIP, behaviorHints: { filename: 'Archive.Test.2003.1080p.WEB.x264-Group.mkv', videoSize: 3e9 } },
        ] });
      }
      // Not cached: no file list until it is added.
      if (url.pathname.endsWith('/torrents/checkcached')) return Response.json({ success: true, data: {} });
      if (url.pathname.endsWith('/torrents/createtorrent')) return Response.json({ success: true, data: { torrent_id: 77, hash: ZIP } });
      if (url.pathname.endsWith('/torrents/mylist')) {
        const item = { id: 77, hash: ZIP, name: 'Archive Test', size: 9e10, progress: 1, download_finished: true, download_present: true,
          files: [{ id: 0, name: 'Archive Test/Archive Test (Batch).zip', size: 9e10 }] };
        return Response.json({ success: true, data: url.searchParams.has('id') ? item : [] });
      }
      if (url.pathname.endsWith('/torrents/controltorrent')) {
        deleted.push(JSON.parse(String(init?.body)));
        return Response.json({ success: true });
      }
      if (url.pathname.endsWith('/usenet/checkcached')) return Response.json({ success: true, data: {} });
      return Response.json({ streams: [] });
    });

    const res = await app.fetch(new Request('http://localhost/api/stream/resolve', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...profile }, body: JSON.stringify({ tmdbId: 4444, mediaType: 'movie' }),
    }), env as unknown as AppBindings);
    expect(res.status).toBe(502);
    expect(deleted).toEqual([{ torrent_id: 77, operation: 'delete' }]);
  });

  it('never adds a release when every cached match is bait or has no video', async () => {
    const created: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.hostname === 'api.themoviedb.org') {
        return Response.json({
          id: 4545, title: 'Bait Test', original_title: 'Bait Test', release_date: '2004-01-01', original_language: 'en',
          genres: [], runtime: 150, imdb_id: 'tt4545454', external_ids: { imdb_id: 'tt4545454' }, credits: { cast: [] },
          videos: { results: [] }, recommendations: { results: [] }, release_dates: { results: [] }, alternative_titles: { titles: [] },
        });
      }
      if (url.hostname === 'torrentio.strem.fun') {
        return Response.json({ streams: [
          { name: 'Torrentio\n1080p', title: 'Bait Test (2004) 1080p AMZN WEB-DL DDP5 1 H 264-FLUX\n👤 3 💾 1.3 GB', infoHash: ZIP },
        ] });
      }
      if (url.pathname.endsWith('/torrents/checkcached')) {
        return url.searchParams.get('list_files') === 'true'
          ? Response.json({ success: true, data: { [ZIP]: { files: [{ name: 'Bait Test (2004)/Bait Test (2004) 1080p AMZN WEB-DL DDP5 1 H 264-FLUX.exe', size: 1.3e9 }] } } })
          : Response.json({ success: true, data: { [ZIP]: {} } });
      }
      if (url.pathname.endsWith('/torrents/createtorrent')) { created.push('create'); return Response.json({ success: true, data: { torrent_id: 1 } }); }
      if (url.pathname.endsWith('/torrents/mylist')) return Response.json({ success: true, data: [] });
      if (url.pathname.endsWith('/usenet/checkcached')) return Response.json({ success: true, data: {} });
      return Response.json({ streams: [] });
    });

    const res = await app.fetch(new Request('http://localhost/api/stream/resolve', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...profile }, body: JSON.stringify({ tmdbId: 4545, mediaType: 'movie' }),
    }), env as unknown as AppBindings);
    expect(res.status).toBe(404);
    expect(created).toHaveLength(0);
  });

  it('plays the source the viewer picked, matching the torrent even if another scraper found it', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.hostname === 'api.themoviedb.org') {
        return Response.json({
          id: 4646, title: 'Pick Test', original_title: 'Pick Test', release_date: '2005-01-01', original_language: 'en',
          genres: [], runtime: 100, imdb_id: 'tt4646464', external_ids: { imdb_id: 'tt4646464' }, credits: { cast: [] },
          videos: { results: [] }, recommendations: { results: [] }, release_dates: { results: [] }, alternative_titles: { titles: [] },
        });
      }
      if (url.hostname === 'torrentio.strem.fun') {
        return Response.json({ streams: [
          { name: 'Torrentio\n1080p', title: 'Pick.Test.2005.1080p.BluRay.x264-BEST.mkv\n👤 90 💾 8 GB', infoHash: GOOD, behaviorHints: { filename: 'Pick.Test.2005.1080p.BluRay.x264-BEST.mkv', videoSize: 8e9 } },
          { name: 'Torrentio\n1080p', title: 'Pick.Test.2005.1080p.WEB.x264-OTHER.mkv\n👤 20 💾 3 GB', infoHash: ZIP, behaviorHints: { filename: 'Pick.Test.2005.1080p.WEB.x264-OTHER.mkv', videoSize: 3e9 } },
        ] });
      }
      if (url.pathname.endsWith('/torrents/checkcached')) return Response.json({ success: true, data: { [GOOD]: {}, [ZIP]: {} } });
      if (url.pathname.endsWith('/torrents/mylist')) {
        return Response.json({ success: true, data: [
          { id: 1, hash: GOOD, name: 'best', size: 8e9, progress: 1, download_finished: true, download_present: true, files: [{ id: 0, name: 'Pick.Test.2005.1080p.BluRay.x264-BEST.mkv', size: 8e9 }] },
          { id: 2, hash: ZIP, name: 'other', size: 3e9, progress: 1, download_finished: true, download_present: true, files: [{ id: 0, name: 'Pick.Test.2005.1080p.WEB.x264-OTHER.mkv', size: 3e9 }] },
        ] });
      }
      if (url.pathname.endsWith('/stream/createstream')) {
        return Response.json({ success: true, data: { hls_url: 'https://cdn.example.test/p.m3u8', metadata: { video: { duration: '6000' } } } });
      }
      if (url.pathname.endsWith('/usenet/checkcached')) return Response.json({ success: true, data: {} });
      return Response.json({ streams: [] });
    });
    const resolve = (preferredSourceId?: string) => app.fetch(new Request('http://localhost/api/stream/resolve', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...profile }, body: JSON.stringify({ tmdbId: 4646, mediaType: 'movie', preferredSourceId }),
    }), env as unknown as AppBindings);

    const picked = await resolve(`stremthru_${ZIP}_3`);
    expect(picked.status).toBe(200);
    expect((await picked.json<StreamResolveReadyResponse>()).selectedSource.infoHash).toBe(ZIP);
    expect((await resolve(`torrentio_${'c3'.repeat(20)}_0`)).status).toBe(404);
  });

  it('filters prerelease retail claims in both searches and keeps theater captures eligible', async () => {
    const webRelease = 'Early Test (2099) 1080p AMZN WEB-DL DDP5 1 H 264.mkv';
    const capture = 'Early.Test.2099.1080p.HDCAM.mkv';
    let includeCapture = false;
    const lookups: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.hostname === 'api.themoviedb.org') {
        return Response.json({
          id: 4747, title: 'Early Test', original_title: 'Early Test', release_date: '2099-01-01', original_language: 'en',
          genres: [], runtime: 120, imdb_id: 'tt4747474', external_ids: { imdb_id: 'tt4747474' }, credits: { cast: [] },
          videos: { results: [] }, recommendations: { results: [] }, release_dates: { results: [] }, alternative_titles: { titles: [] },
        });
      }
      if (url.hostname === 'torrentio.strem.fun') {
        return Response.json({ streams: [
          { name: 'Torrentio\n1080p', title: webRelease, infoHash: ZIP, behaviorHints: { filename: webRelease, videoSize: 4e9 } },
          ...(includeCapture ? [{ name: 'Torrentio\n1080p', title: capture, infoHash: GOOD, behaviorHints: { filename: capture, videoSize: 4e9 } }] : []),
        ] });
      }
      if (url.pathname.endsWith('/torrents/checkcached')) {
        lookups.push(url.searchParams.get('hash') ?? '');
        return Response.json({ success: true, data: { [GOOD]: {}, [ZIP]: {} } });
      }
      if (url.pathname.endsWith('/torrents/mylist')) {
        return Response.json({ success: true, data: [{ id: 3, hash: GOOD, name: capture, size: 4e9, progress: 1, download_finished: true, download_present: true, files: [{ id: 0, name: capture, size: 4e9 }] }] });
      }
      if (url.pathname.endsWith('/torrents/createtorrent')) lookups.push('create');
      if (url.pathname.endsWith('/stream/createstream')) {
        return Response.json({ success: true, data: { hls_url: 'https://cdn.example.test/e.m3u8', metadata: { video: { duration: '7200' } } } });
      }
      if (url.pathname.endsWith('/usenet/checkcached')) return Response.json({ success: true, data: {} });
      return Response.json({ streams: [] });
    });
    const resolve = (searchEarly?: boolean) => app.fetch(new Request('http://localhost/api/stream/resolve', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...profile }, body: JSON.stringify({ tmdbId: 4747, mediaType: 'movie', searchEarly }),
    }), env as unknown as AppBindings);
    expect((await resolve()).status).toBe(404);
    const early = await resolve(true);
    expect(early.status).toBe(404);
    await expect(early.json()).resolves.toMatchObject({ code: 'NO_SOURCES_FOUND', error: expect.stringContaining('January 1, 2099') });
    expect(lookups).toEqual([]);

    includeCapture = true;
    const found = await resolve(true);
    expect(found.status).toBe(200);
    expect(await found.json<StreamResolveReadyResponse>()).toMatchObject({ selectedSource: { infoHash: GOOD }, alternatives: [] });
    expect(lookups.length).toBeGreaterThan(0);
    expect(lookups.every((lookup) => lookup === GOOD)).toBe(true);
  });

  it('reports confirmed debrid download failures without attempting playback', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname.endsWith('/torrents/mylist')) {
        return Response.json({ success: true, data: {
          id: 5111, hash: ZIP, progress: 1, download_finished: true, download_state: 'failed (uploading)',
        } });
      }
      if (url.pathname.endsWith('/torrents/info/5111')) {
        return Response.json({ id: '5111', hash: ZIP, progress: 0, status: 'dead' });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    });
    const request = () => new Request('http://localhost/api/stream/status/5111?mediaType=torrent');
    const bindings = env as unknown as AppBindings;

    const torBox = await app.fetch(request(), bindings);
    expect(torBox.status).toBe(200);
    await expect(torBox.json()).resolves.toMatchObject({ downloadState: 'failed (uploading)', ready: false, playbackUrl: null });

    const realDebrid = await app.fetch(request(), { ...bindings, DEBRID_PROVIDER: 'realdebrid', REALDEBRID_API_KEY: 'test-key' });
    expect(realDebrid.status).toBe(409);
    await expect(realDebrid.json()).resolves.toMatchObject({ code: DOWNLOAD_FAILED });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
