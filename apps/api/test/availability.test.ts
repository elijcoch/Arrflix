import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { assessStreamQualityWarning, type SeasonSummary } from '@arrflix/shared';
import { app } from '../src/index';
import {
  calculateAbsoluteEpisode,
  matchesRequestedEpisode,
  parseNyaaRssXml,
  pickKitsuTargetsForEpisode,
  resolveAnimeMetadata,
  resolveEpisodeNumbering,
} from '../src/lib/anime';
import { base32ToHex } from '../src/lib/hashUtils';
import { setEdgeCache } from '../src/lib/edgeCache';
import { rankStreamSources, selectBestVideoFile } from '../src/lib/ranker';
import { deduplicateCandidates, discoverRankedSources } from '../src/lib/scraper';
import { detectIsAnime } from '../src/lib/tmdb';
import type { DebridItem } from '../src/lib/debrid';
import { TorBoxProvider } from '../src/lib/debrid/torbox';
import { getDownloadProgressAndMaybeResolve, resolveOrQueueSource } from '../src/lib/streamResolver';

function readyTorBoxItem(id: string): DebridItem {
  const now = new Date().toISOString();
  return {
    id, kind: 'torrent', hash: '', name: 'Test', sizeBytes: 0, progress: 1, state: 'completed', ready: true,
    downloadSpeed: 0, uploadSpeed: 0, seeds: 0, etaSeconds: null, active: false, cached: true, createdAt: now, updatedAt: now,
  };
}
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

describe('Media Availability, Anime Pipeline & Edge Cache Compliance', () => {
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

  it('detects anime and calculates absolute episode numbers while skipping Specials (Season 0)', () => {
    expect(detectIsAnime([16, 10759], 'ja')).toBe(true);
    expect(detectIsAnime([16, 10759], 'en')).toBe(false);
    expect(detectIsAnime([18], 'ja')).toBe(false);

    const seasons: SeasonSummary[] = [
      { id: 0, seasonNumber: 0, name: 'Specials', overview: '', posterPath: null, episodeCount: 14, airDate: null },
      { id: 1, seasonNumber: 1, name: 'Season 1', overview: '', posterPath: null, episodeCount: 24, airDate: null },
      { id: 2, seasonNumber: 2, name: 'Season 2', overview: '', posterPath: null, episodeCount: 23, airDate: null },
    ];

    expect(calculateAbsoluteEpisode(seasons, 1, 5)).toBe(5);
    expect(calculateAbsoluteEpisode(seasons, 2, 5)).toBe(29);
    expect(calculateAbsoluteEpisode(seasons, 3, 2)).toBe(49);
    expect(calculateAbsoluteEpisode(undefined, 2, 5)).toBeUndefined();
  });

  it('resolves Romaji/alt anime titles via AniList + ARM with edge caching and parses Nyaa RSS XML safely', async () => {
    let aniHits = 0;
    let armHits = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://graphql.anilist.co') {
        aniHits += 1;
        return Response.json({
          data: {
            Media: {
              id: 113415,
              idMal: 40748,
              episodes: 24,
              title: {
                romaji: 'Jujutsu Kaisen',
                english: 'JUJUTSU KAISEN',
                native: '呪術廻戦',
              },
              synonyms: ['Sorcery Fight'],
            },
          },
        });
      }
      if (url.startsWith('https://arm.haglund.dev/api/v2/themoviedb')) {
        armHits += 1;
        return Response.json([
          { kitsu: 42765, anilist: 113415, myanimelist: 40748, media: 'TV', 'themoviedb-season': 1 },
          { kitsu: 45857, anilist: 145064, myanimelist: 51009, media: 'TV', 'themoviedb-season': 2 },
        ]);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    try {
      const meta1 = await resolveAnimeMetadata({
        tmdbId: 95479,
        mediaType: 'tv',
        title: 'Sorcery Fight: Shibuya',
        originalTitle: '呪術廻戦',
        alternativeTitles: ['JJK'],
      });
      expect(meta1.romajiTitle).toBe('Jujutsu Kaisen');
      expect(meta1.kitsuId).toBe(42765);
      expect(meta1.searchTitles).toContain('Jujutsu Kaisen');
      expect(meta1.searchTitles).not.toContain('呪術廻戦');
      expect(aniHits).toBe(1);
      expect(armHits).toBe(1);

      // Second lookup served cleanly from edgeCache (caches.default)
      const meta2 = await resolveAnimeMetadata({
        tmdbId: 95479,
        mediaType: 'tv',
        title: 'Sorcery Fight: Shibuya',
      });
      expect(meta2.romajiTitle).toBe('Jujutsu Kaisen');
      expect(meta2.kitsuId).toBe(42765);
      expect(aniHits).toBe(1);
      expect(armHits).toBe(1);
    } finally {
      fetchSpy.mockRestore();
    }

    const xml = `
      <rss version="2.0" xmlns:nyaa="https://nyaa.si/xmlns/nyaa">
        <channel>
          <item>
            <title><![CDATA[[SubsPlease] Jujutsu Kaisen - 29 (1080p) [A1B2C3D4].mkv]]></title>
            <nyaa:seeders>412</nyaa:seeders>
            <nyaa:size>1.4 GiB</nyaa:size>
            <nyaa:infoHash>ABCDEF0123456789ABCDEF0123456789ABCDEF01</nyaa:infoHash>
          </item>
          <item>
            <title>Broken No Hash Entry</title>
            <nyaa:seeders>99</nyaa:seeders>
          </item>
        </channel>
      </rss>
    `;
    const parsed = parseNyaaRssXml(xml);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      provider: 'nyaa',
      sourceType: 'torrent',
      infoHash: 'abcdef0123456789abcdef0123456789abcdef01',
      seeders: 412,
    });
    expect(parsed[0]!.sizeBytes).toBeGreaterThan(1_400_000_000);
  });

  it('matches season packs, anime absolute episodes, and strips NCOP/NCED/sample/audio traps', () => {
    const animePack = [
      { id: 0, name: 'Show/Extras/NCOP1.mkv', size: 120_000_000 },
      { id: 1, name: 'Show/NCED.mkv', size: 95_000_000 },
      { id: 2, name: 'Show/Sample/sample.mkv', size: 40_000_000 },
      { id: 3, name: 'Show/[Judas] Anime - 05 [1080p][AAC5.1][x265].mkv', size: 420_000_000 },
      { id: 4, name: 'Show/[Judas] Anime - 29 [1080p][AAC5.1][x265].mkv', size: 430_000_000 },
      { id: 5, name: 'Show/[Judas] Anime - 29.srt', size: 65_000 },
    ];

    // S02E05 (absolute 29) must pick Episode 29 (id 4), NOT Ep 05 (id 3) and NOT NCOP/NCED
    const pickedAbs = selectBestVideoFile(animePack, 2, 5, { absoluteEpisode: 29, isAnime: true });
    expect(pickedAbs?.id).toBe(4);

    // Bracketed & standalone episode matching avoids AAC5.1 / x265 false positives on Ep 5 / Ep 1
    const trickyAudioPack = [
      { id: 10, name: 'Series.Name.S01/01.1080p.DDP5.1.x265.mkv', size: 800_000_000 },
      { id: 11, name: 'Series.Name.S01/05.1080p.AAC5.1.x265.mkv', size: 810_000_000 },
      { id: 12, name: 'Series.Name.S02/05.1080p.AAC5.1.x265.mkv', size: 790_000_000 },
    ];
    expect(selectBestVideoFile(trickyAudioPack, 2, 5)?.id).toBe(12);
    expect(selectBestVideoFile(trickyAudioPack, 1, 1)?.id).toBe(10);

    // Unmatched multi-file pack returns null rather than grabbing episode 1 blindly
    expect(selectBestVideoFile(trickyAudioPack, 4, 9)).toBeNull();
  });

  it('filters promotional, spoofed, and implausibly small movie results before cache checks', async () => {
    const featureHash = 'a'.repeat(40);
    const rejected = [
      { title: 'Example.Film.Official.Teaser.1080p', infoHash: 'b'.repeat(40) },
      { title: 'Example.Film.1080p.exe.mkv', infoHash: 'c'.repeat(40) },
      { title: 'Example.Film.1080p.\u202eexe.mkv', infoHash: 'd'.repeat(40) },
      { title: 'Example.Film.1080p\n📦 6 MB', infoHash: 'e'.repeat(40) },
    ];
    const cacheChecks: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.hostname === 'torrentio.strem.fun' && url.pathname.includes('/stream/movie/')) {
        return Response.json({ streams: [
          ...rejected.map((source) => ({ ...source, name: 'Torrentio\n1080p' })),
          { title: 'Example.Film.720p.WEB-DL\n📦 95 MB', infoHash: featureHash, name: 'Torrentio\n720p' },
        ] });
      }
      if (url.pathname.endsWith('/torrents/checkcached')) {
        cacheChecks.push(url.searchParams.get('hash') ?? '');
        return Response.json({ success: true, data: { [featureHash]: {} } });
      }
      return Response.json({});
    });

    try {
      const sources = await discoverRankedSources(env as unknown as AppBindings, {
        tmdbId: 987654,
        imdbId: 'tt9876540',
        mediaType: 'movie',
        title: 'Example Film',
        runtimeMinutes: 90,
      });
      expect(sources.map((source) => source.infoHash)).toEqual([featureHash]);
      expect(cacheChecks).toEqual([featureHash]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('uses the selected series title and year before ranking ID and keyword results', async () => {
    const correctFile = '1'.repeat(40);
    const correctAlias = '2'.repeat(40);
    const sequel = '3'.repeat(40);
    const sameTitleWrongYear = '4'.repeat(40);
    const sequelFile = '5'.repeat(40);
    const sequelInFallback = '6'.repeat(40);
    const wrongCached = { id: 'old-source', title: 'X.Men.97.S01E01.1080p', infoHash: sequel };
    await setEdgeCache('scrape:v5:tv:4574:1:1:std', [wrongCached], 1200);

    const cacheChecks: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.hostname === 'search-api.torbox.app' && url.pathname.startsWith('/torrents/')) {
        return Response.json({ data: [
          { title: 'X.Men.97.S01E01.1080p', hash: sequel, cached: true },
          { title: 'X.Men.2024.S01E01.1080p', hash: sameTitleWrongYear, cached: true },
        ] });
      }
      if (url.hostname === 'torrentio.strem.fun' && url.pathname.endsWith(':1:1.json')) {
        return Response.json({ streams: [
          {
            title: 'X-Men (1992) S01 DVDRip',
            behaviorHints: { filename: 'S01E01.mkv' },
            infoHash: correctFile,
          },
          {
            title: 'X-Men (1992) S01 DVDRip',
            behaviorHints: { filename: 'X-Men \u201997 S01E01.mkv' },
            infoHash: sequelFile,
          },
        ] });
      }
      if (url.hostname === 'api.knaben.org') {
        return Response.json({ hits: [
          { title: 'X.Men.The.Animated.Series.S01E02.DVDRip', hash: correctAlias, seeders: 1 },
          { title: 'X.Men.97.S01E02.1080p', hash: sequelInFallback, seeders: 100 },
        ] });
      }
      if (url.pathname.endsWith('/torrents/checkcached')) {
        cacheChecks.push(url.searchParams.get('hash') ?? '');
        return Response.json({ success: true, data: {} });
      }
      return Response.json({});
    });

    const query = {
      tmdbId: 4574,
      imdbId: 'tt0103584',
      mediaType: 'tv' as const,
      season: 1,
      title: 'X-Men',
      alternativeTitles: ['X-Men: The Animated Series'],
      year: 1992,
    };
    try {
      const idMatches = await discoverRankedSources(env as unknown as AppBindings, { ...query, episode: 1 });
      expect(idMatches.map((source) => source.infoHash)).toEqual([correctFile]);

      const fallbackMatches = await discoverRankedSources(env as unknown as AppBindings, { ...query, episode: 2 });
      expect(fallbackMatches.map((source) => source.infoHash)).toEqual([correctAlias]);

      const noMatch = await discoverRankedSources(env as unknown as AppBindings, { ...query, episode: 3 });
      expect(noMatch).toEqual([]);
      expect(cacheChecks).toEqual([correctFile, correctAlias]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rejects trailer-only and infected file lists, and blocks a disguised short clip before direct fallback', async () => {
    expect(selectBestVideoFile([
      { id: 1, name: 'Trailers/Example.Film.1080p.mkv', size: 300_000_000 },
      { id: 2, name: 'Example.Film.1080p.mkv', size: 900_000_000, infected: true },
      { id: 3, name: 'Example.Film.exe.mkv', size: 1_000_000_000 },
    ])).toBeNull();
    expect(selectBestVideoFile([{ id: 4, name: 'Example.Short.mp4', size: 6_000_000 }], undefined, undefined, {
      runtimeMinutes: 5,
    })?.id).toBe(4);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/createstream')) {
        return Response.json({ success: true, data: { presigned_token: 'test-clip' } });
      }
      if (url.pathname.endsWith('/getstreamdata')) {
        return Response.json({ success: true, data: {
          hls_url: 'https://cdn.example.test/clip.m3u8',
          metadata: { video: { duration: '00:02:41.500' } },
        } });
      }
      throw new Error(`Unexpected request to ${url.pathname}`);
    });

    try {
      await expect(new TorBoxProvider(env as unknown as AppBindings).getPlayback(readyTorBoxItem('8700'), '1', {
        runtimeMinutes: 91,
      })).rejects.toThrow('appears to be a trailer or teaser clip');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('follows a queued torrent to a different active ID and waits for the file to become present', async () => {
    const bindings = env as unknown as AppBindings;
    const hash = 'fe'.repeat(20);
    const queueId = 8701;
    const activeId = 8702;
    let state: 'new' | 'queued' | 'processing' | 'ready' | 'clip' = 'new';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/torrents/mylist') && !url.searchParams.has('id')) {
        if (state === 'new' || state === 'queued') return Response.json({ success: true, data: [] });
        return Response.json({ success: true, data: [{
          id: activeId,
          hash,
          name: 'Example Film',
          progress: 1,
          download_finished: true,
          download_present: state !== 'processing',
          files: [{ id: 4, name: 'Example.Film.720p.mkv', size: 95_000_000 }],
        }] });
      }
      if (url.pathname.endsWith('/torrents/createtorrent')) {
        expect(init?.body).toBeInstanceOf(FormData);
        return Response.json({ success: true, data: { queued_id: queueId, hash } });
      }
      if (url.pathname.endsWith('/queued/getqueued')) {
        expect(url.searchParams.get('id')).toBe(String(queueId));
        expect(url.searchParams.get('type')).toBe('torrent');
        return state === 'queued'
          ? Response.json({ success: true, data: { id: queueId, name: 'Example Film', hash } })
          : Response.json({ success: true, data: null }, { status: 404 });
      }
      if (url.pathname.endsWith('/stream/createstream')) {
        expect(url.searchParams.get('id')).toBe(String(activeId));
        expect(url.searchParams.get('file_id')).toBe('4');
        return Response.json({ success: true, data: {
          hls_url: 'https://cdn.example.test/feature.m3u8',
          metadata: { video: { duration: state === 'clip' ? '117.0' : '5571.0' } },
        } });
      }
      throw new Error(`Unexpected request to ${url.pathname}`);
    });

    try {
      const [source] = rankStreamSources([{
        id: 'queued-example', provider: 'torrentio', sourceType: 'torrent',
        title: 'Example Film 720p', infoHash: hash, sizeBytes: 95_000_000, cached: false, seeders: 25,
      }]);
      await expect(resolveOrQueueSource(bindings, source!, [], { runtimeMinutes: 93 })).resolves.toMatchObject({
        status: 'downloading', downloadId: String(queueId), downloadState: 'queued',
      });
      state = 'queued';
      await expect(getDownloadProgressAndMaybeResolve(bindings, String(queueId), 'torrent', {})).resolves.toMatchObject({
        downloadId: String(queueId), downloadState: 'queued', ready: false,
      });
      state = 'processing';
      await expect(getDownloadProgressAndMaybeResolve(bindings, String(queueId), 'torrent', {})).resolves.toMatchObject({
        downloadId: String(queueId), ready: false, playbackUrl: null,
      });
      state = 'ready';
      await expect(getDownloadProgressAndMaybeResolve(bindings, String(queueId), 'torrent', {})).resolves.toMatchObject({
        downloadId: String(activeId), ready: true, fileId: '4', playbackUrl: 'https://cdn.example.test/feature.m3u8',
      });
      state = 'clip';
      await expect(getDownloadProgressAndMaybeResolve(bindings, String(queueId), 'torrent', {})).resolves.toMatchObject({
        downloadState: 'invalid_source', ready: false, playbackUrl: null,
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('deduplicates infoHashes across scrapers, handles partial failures, checks torrent/usenet cache, and keeps healthy fallbacks', async () => {
    const hashShared = '1111111111111111111111111111111111111111';
    const hashNyaaCached = '2222222222222222222222222222222222222222';
    const hashUncachedSeeded = '3333333333333333333333333333333333333333';
    const hashDead = '4444444444444444444444444444444444444444';
    const usenetHash = '5555555555555555555555555555555555555555';
    const torrentioSignals = new Map<string, (AbortSignal | null | undefined)[]>();

    const merged = deduplicateCandidates([
      {
        id: 'nyaa_dup',
        provider: 'nyaa',
        sourceType: 'torrent',
        title: '[SubsPlease] Anime - 29 (1080p)',
        infoHash: hashShared.toUpperCase(),
        sizeBytes: 1_200_000_000,
        cached: false,
        seeders: 310,
      },
      {
        id: 'tb_dup',
        provider: 'torbox_search',
        sourceType: 'torrent',
        title: '[SubsPlease] Anime - 29 (1080p)',
        infoHash: hashShared,
        sizeBytes: 1_200_000_000,
        cached: false,
        seeders: 45,
      },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.provider).toBe('torbox_search');
    expect(merged[0]?.seeders).toBe(310);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url === 'https://graphql.anilist.co') {
        return Response.json({
          data: { Media: { id: 1, title: { romaji: 'Vinland Saga', english: 'Vinland Saga' }, synonyms: [] } },
        });
      }
      if (url.startsWith('https://arm.haglund.dev/api/v2/themoviedb')) {
        return Response.json([
          { kitsu: 44875, anilist: 136430, myanimelist: 49387, media: 'TV', 'themoviedb-season': 2 },
        ]);
      }
      if (url.startsWith('https://search-api.torbox.app/torrents/')) {
        return Response.json({
          success: true,
          data: {
            streams: [
              {
                title: 'Vinland.Saga.S02E05.1080p.WEB-DL.x264',
                hash: hashShared,
                size: 900_000_000,
                seeders: 15,
                cached: false,
              },
            ],
          },
        });
      }
      if (url.startsWith('https://search-api.torbox.app/usenet/')) {
        return Response.json({
          success: true,
          data: [
            {
              title: 'Vinland.Saga.S02E05.1080p.WEB-DL.x264.Dual-Audio',
              hash: usenetHash,
              nzb: 'https://nzb.example/29.nzb',
              size: 1_100_000_000,
              cached: false,
            },
          ],
        });
      }
      if (url.startsWith('https://torrentio.strem.fun/')) {
        const signals = torrentioSignals.get(url) ?? [];
        signals.push(init?.signal);
        torrentioSignals.set(url, signals);
        return new Response('Rate limited', { status: 429 });
      }
      if (url.startsWith('https://comet.elfhosted.com/')) {
        return new Response('Forbidden', { status: 403 });
      }
      if (url.startsWith('https://stremthru.elfhosted.com/') && url.includes('tt10233448')) {
        return Response.json({
          streams: [
            {
              name: 'MediaFusion',
              title: 'Vinland.Saga.S02E05.1080p.Dual-Audio\n👤 95 💾 1.3 GB',
              infoHash: hashUncachedSeeded,
              fileIdx: 4,
            },
            {
              name: 'MediaFusion',
              title: 'Vinland.Saga.S02E05.1080p.Dead\n👤 0 💾 1.3 GB',
              infoHash: hashDead,
            },
          ],
        });
      }
      if (
        url.startsWith('https://stremthru.elfhosted.com/') ||
        url.startsWith('https://subsplease.org/') ||
        url.startsWith('https://api.knaben.org/') ||
        url.startsWith('https://torrents-csv.com/')
      ) {
        return Response.json({});
      }
      if (url.startsWith('https://www.tokyotosho.info/')) {
        return new Response('<rss></rss>');
      }
      if (url.startsWith('https://nyaa.si/')) {
        return new Response(`
          <rss version="2.0" xmlns:nyaa="https://nyaa.si/xmlns/nyaa"><channel>
            <item>
              <title>[SubsPlease] Vinland Saga - 29 (1080p).mkv</title>
              <nyaa:seeders>260</nyaa:seeders>
              <nyaa:size>1.4 GiB</nyaa:size>
              <nyaa:infoHash>${hashNyaaCached}</nyaa:infoHash>
            </item>
          </channel></rss>
        `);
      }
      if (url.includes('/v1/api/torrents/checkcached')) {
        return Response.json({
          success: true,
          data: {
            [hashNyaaCached]: { name: 'SubsPlease Ep 29' },
          },
        });
      }
      if (url.includes('/v1/api/usenet/checkcached')) {
        return Response.json({
          success: true,
          data: {
            [usenetHash]: { name: 'Usenet Ep 29' },
          },
        });
      }
      throw new Error(`Unexpected fetch in availability test: ${url}`);
    });

    try {
      const results = await discoverRankedSources(env as unknown as AppBindings, {
        tmdbId: 88803,
        imdbId: 'tt10233448',
        mediaType: 'tv',
        season: 2,
        episode: 5,
        absoluteEpisode: 29,
        title: 'Vinland Saga',
        isAnime: true,
      });

      expect(torrentioSignals.size).toBeGreaterThan(0);
      for (const signals of torrentioSignals.values()) {
        expect(signals).toHaveLength(2);
        expect(signals[0]).toBeInstanceOf(AbortSignal);
        expect(signals[1]).toBe(signals[0]);
      }
      expect(results.length).toBe(4);
      // The viewer's language comes first (English via dual audio), cached before uncached within it;
      // the Japanese-only SubsPlease release follows even though it is cached.
      expect(results[0]?.cached).toBe(true);
      expect(results[0]?.title).toMatch(/Dual-Audio/);
      expect(results[1]?.title).toMatch(/Dual-Audio/);
      expect(results[2]?.provider).toBe('nyaa');
      expect(results.map((r) => r.provider)).toContain('torbox_usenet');
      expect(results.map((r) => r.provider)).toContain('nyaa');
      expect(results.map((r) => r.provider)).toContain('stremthru');
      expect(results.map((r) => r.infoHash)).toContain(hashShared);
      expect(results.map((r) => r.infoHash)).toContain(hashUncachedSeeded);
      // Dead 0-seeder uncached torrent is excluded behind healthy seeded alternatives
      expect(results.some((r) => r.infoHash === hashDead)).toBe(false);

      // Healthy uncached fallback is guaranteed when 0 cached items exist
      const uncachedOnly = rankStreamSources([
        {
          id: 'dead',
          provider: 'torrentio',
          sourceType: 'torrent',
          title: 'Show.1080p.H264.AAC',
          infoHash: hashDead,
          sizeBytes: 1_000_000_000,
          cached: false,
          seeders: 0,
        },
        {
          id: 'healthy',
          provider: 'comet',
          sourceType: 'torrent',
          title: 'Show.720p.HEVC',
          infoHash: hashUncachedSeeded,
          sizeBytes: 700_000_000,
          cached: false,
          seeders: 42,
        },
      ]);
      expect(uncachedOnly).toHaveLength(1);
      expect(uncachedOnly[0]?.id).toBe('healthy');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('sets browser Cache-Control + Vary on TMDB routes and keeps mutable/stream endpoints no-store', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.themoviedb.org/3/tv/95479')) {
        return Response.json({
          id: 95479,
          name: 'Jujutsu Kaisen',
          original_name: '呪術廻戦',
          genre_ids: [16, 10759],
          original_language: 'ja',
          external_ids: { imdb_id: 'tt12343534' },
          seasons: [
            { id: 1, season_number: 1, name: 'Season 1', overview: '', poster_path: null, episode_count: 24, air_date: null },
            { id: 2, season_number: 2, name: 'Season 2', overview: '', poster_path: null, episode_count: 23, air_date: null },
          ],
          alternative_titles: { results: [{ iso_3166_1: 'US', title: 'JJK' }] },
          credits: { cast: [] },
          videos: { results: [] },
          recommendations: { results: [] },
        });
      }
      if (url.startsWith('https://api.themoviedb.org/3/')) {
        return Response.json({ page: 1, total_pages: 1, total_results: 0, results: [] });
      }
      if (url === 'https://graphql.anilist.co') {
        return Response.json({ data: { Media: { id: 1, title: { romaji: 'Jujutsu Kaisen' }, synonyms: [] } } });
      }
      if (url.startsWith('https://arm.haglund.dev/api/v2/themoviedb')) {
        return Response.json([
          { kitsu: 45857, anilist: 145064, myanimelist: 51009, media: 'TV', 'themoviedb-season': 2 },
        ]);
      }
      if (url.startsWith('https://search-api.torbox.app/usenet/')) {
        return Response.json({
          success: true,
          data: [
            {
              title: 'Jujutsu.Kaisen.S02E05.1080p.WEB-DL.x264.Dual-Audio',
              hash: '6666666666666666666666666666666666666666',
              nzb: 'https://nzb.example/jjk29.nzb',
              size: 1_100_000_000,
              cached: false,
            },
          ],
        });
      }
      if (
        url.startsWith('https://search-api.torbox.app/torrents/') ||
        url.startsWith('https://nyaa.si/') ||
        url.startsWith('https://www.tokyotosho.info/')
      ) {
        return url.startsWith('https://nyaa.si/') || url.startsWith('https://www.tokyotosho.info/')
          ? new Response('<rss></rss>')
          : Response.json({ success: true, data: [] });
      }
      if (
        url.includes('/stream/series/') ||
        url.startsWith('https://subsplease.org/') ||
        url.startsWith('https://api.knaben.org/') ||
        url.startsWith('https://torrents-csv.com/')
      ) {
        return Response.json({});
      }
      if (url.includes('/v1/api/usenet/checkcached')) {
        return Response.json({ success: true, data: {} });
      }
      if (url.includes('/v1/api/usenet/mylist')) {
        return Response.json({ success: true, data: [] });
      }
      if (url.includes('/v1/api/usenet/createusenetdownload')) {
        return Response.json({ success: true, data: { usenetdownload_id: 9001 } });
      }
      if (url.includes('/v1/api/stream/createstream') && url.includes('type=usenet')) {
        return Response.json({
          success: true,
          data: { hls_url: 'https://cdn-hls.torbox.app/usenet/9001/master.m3u8' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    try {
      const meRes = await apiRequest('/api/auth/me');
      expect(meRes.status).toBe(200);
      expect(meRes.headers.get('Cache-Control')).toBe('no-store');

      const detailsRes = await apiRequest('/api/tmdb/details/tv/95479');
      expect(detailsRes.status).toBe(200);
      expect(detailsRes.headers.get('Cache-Control')).toBe('private, max-age=1800');
      const varyTokens = (detailsRes.headers.get('Vary') ?? '')
        .split(',')
        .map((token) => token.trim());
      expect(varyTokens).toContain('X-Profile-Id');
      expect(varyTokens).toContain('X-Profile-Unlock');
      const detailsJson = await detailsRes.json<{ alternativeTitles?: string[] }>();
      expect(detailsJson.alternativeTitles).toContain('JJK');

      const searchRes = await apiRequest('/api/tmdb/search?q=Jujutsu');
      expect(searchRes.status).toBe(200);
      expect(searchRes.headers.get('Cache-Control')).toBe('private, max-age=600');

      const profilesRes = await apiRequest('/api/profiles');
      expect(profilesRes.status).toBe(200);
      expect(profilesRes.headers.get('Cache-Control')).toBe('no-store');

      // Resolving uncached anime Usenet batch -> later status polling resolves exact Episode 29 from pack!
      const resolveRes = await apiRequest('/api/stream/resolve', {
        method: 'POST',
        body: JSON.stringify({ tmdbId: 95479, mediaType: 'tv', season: 2, episode: 5 }),
      });
      expect(resolveRes.status).toBe(200);
      expect(resolveRes.headers.get('Cache-Control')).toBe('no-store');
      const resolvedBody = await resolveRes.json<{ status: string; downloadId: string; mediaType: string }>();
      expect(resolvedBody).toMatchObject({ status: 'downloading', downloadId: '9001', mediaType: 'usenet' });

      // Mock usenet download finishing with a multi-file pack containing Episode 29
      fetchSpy.mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v1/api/usenet/mylist?id=9001')) {
          return Response.json({
            success: true,
            data: {
              id: 9001,
              name: 'Jujutsu Kaisen Batch',
              hash: '6666666666666666666666666666666666666666',
              size: 10_000_000_000,
              progress: 1,
              download_finished: true,
              files: [
                { id: 10, name: 'JJK/NCOP1.mkv', size: 100_000_000 },
                { id: 11, name: 'JJK/[SubsPlease] Jujutsu Kaisen - 28.mkv', size: 1_100_000_000 },
                { id: 12, name: 'JJK/[SubsPlease] Jujutsu Kaisen - 29.mkv', size: 1_150_000_000 },
              ],
            },
          });
        }
        if (url.includes('/v1/api/stream/createstream') && url.includes('file_id=12') && url.includes('type=usenet')) {
          return Response.json({
            success: true,
            data: { hls_url: 'https://cdn-hls.torbox.app/usenet/9001/ep29.m3u8' },
          });
        }
        throw new Error(`Unexpected poll fetch: ${url}`);
      });

      const pollRes = await apiRequest('/api/stream/status/9001?mediaType=usenet&season=2&episode=5');
      expect(pollRes.status).toBe(200);
      expect(pollRes.headers.get('Cache-Control')).toBe('no-store');
      const pollBody = await pollRes.json<{ ready: boolean; fileId: number; playbackUrl: string }>();
      expect(pollBody).toMatchObject({
        ready: true,
        fileId: '12',
        playbackUrl: 'https://cdn-hls.torbox.app/usenet/9001/ep29.m3u8',
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('handles TMDB rolling episode numbering (One Piece 1180), Kitsu lookup, Base32 hashes, and batch file matching', async () => {
    const onePieceSeasons: SeasonSummary[] = [
      { id: 1, seasonNumber: 1, name: 'East Blue', overview: '', posterPath: null, episodeCount: 61, airDate: null },
      { id: 2, seasonNumber: 2, name: 'Grand Line', overview: '', posterPath: null, episodeCount: 16, airDate: null },
      // Simulate prior episodes summing to 1085 before Season 22 (95 episodes: 1086..1180)
      ...Array.from({ length: 19 }, (_, idx) => ({
        id: idx + 3,
        seasonNumber: idx + 3,
        name: `Season ${idx + 3}`,
        overview: '',
        posterPath: null,
        episodeCount: idx === 18 ? 200 : 44,
        airDate: null,
      })),
      { id: 22, seasonNumber: 22, name: 'Egghead Arc', overview: '', posterPath: null, episodeCount: 95, airDate: null },
    ];

    const rollingFromSummary = resolveEpisodeNumbering(onePieceSeasons, 22, 1180);
    expect(rollingFromSummary.isRolling).toBe(true);
    expect(rollingFromSummary.absoluteEpisode).toBe(1180);
    expect(rollingFromSummary.relativeEpisode).toBe(1180 - (61 + 16 + 18 * 44 + 200));

    const rollingFromSeasonEps = resolveEpisodeNumbering(onePieceSeasons, 22, 1180, [
      { id: 1, episodeNumber: 1086, seasonNumber: 22, name: 'Start', overview: '', stillPath: null, runtime: 24, airDate: null, voteAverage: 8 },
      { id: 2, episodeNumber: 1180, seasonNumber: 22, name: 'Elbaph', overview: '', stillPath: null, runtime: 24, airDate: null, voteAverage: 9 },
    ]);
    expect(rollingFromSeasonEps).toEqual({
      isRolling: true,
      absoluteEpisode: 1180,
      relativeEpisode: 2,
    });

    // Base32 magnet hash decoding (e.g. SubsPlease / TokyoTosho)
    expect(base32ToHex('7MQKREFLWT6YWI7ZNTB434YSGIXXTORD')).toBe('fb20a890abb4fd8b23f96cc3cdf312322f79ba23');

    // Relevance filtering for One Piece 1180
    expect(matchesRequestedEpisode('[SubsPlease] One Piece - 1180 (1080p).mkv', { mediaType: 'tv', season: 22, episode: 1180, absoluteEpisode: 1180, isAnime: true })).toBe(true);
    expect(matchesRequestedEpisode('[HatSubs] One Piece 1169-1180 (WEB 1080p)', { mediaType: 'tv', season: 22, episode: 1180, absoluteEpisode: 1180, isAnime: true })).toBe(true);
    expect(matchesRequestedEpisode('One Piece S01E1180 1080p NF WEB-DL', { mediaType: 'tv', season: 22, episode: 1180, absoluteEpisode: 1180, isAnime: true })).toBe(true);
    expect(matchesRequestedEpisode('One.Piece.S22E31.1080p.CR.WEB-DL.mkv', { mediaType: 'tv', season: 22, episode: 1180, absoluteEpisode: 1180, isAnime: true })).toBe(false);
    expect(matchesRequestedEpisode('[SubsPlease] One Piece - 1179 (1080p).mkv', { mediaType: 'tv', season: 22, episode: 1180, absoluteEpisode: 1180, isAnime: true })).toBe(false);

    // Pack selection with canonical S01E1180 inside a batch requested as S22E1180
    const picked = selectBestVideoFile(
      [
        { id: 1, name: 'One.Piece.S01E1179.1080p.mkv', size: 900_000_000 },
        { id: 2, name: 'One.Piece.S01E1180.1080p.mkv', size: 920_000_000 },
        { id: 3, name: '[HatSubs] One Piece - 1169.mkv', size: 800_000_000 },
      ],
      22,
      1180,
      { absoluteEpisode: 1180, isAnime: true },
    );
    expect(picked?.id).toBe(2);

    const kitsuHash = '8cf49ef107cd1d8f1a097092edf7afef9c4d147c';
    const seenUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url === 'https://graphql.anilist.co') {
        return Response.json({
          data: { Media: { id: 21, idMal: 21, title: { romaji: 'ONE PIECE', english: 'ONE PIECE' }, synonyms: [] } },
        });
      }
      if (url.startsWith('https://arm.haglund.dev/api/v2/themoviedb?id=37854')) {
        return Response.json([
          { kitsu: 12, anilist: 21, myanimelist: 21, media: 'TV', 'themoviedb-season': null },
        ]);
      }
      if (url.includes('/stream/series/kitsu:12:1180.json') && url.includes('torrentio.strem.fun')) {
        return Response.json({
          streams: [
            {
              name: 'Torrentio\n1080p',
              title: '[SubsPlease] One Piece - 1180 (1080p)\n👤 450 💾 1.4 GB',
              infoHash: kitsuHash,
              fileIdx: 0,
            },
          ],
        });
      }
      if (url.startsWith('https://subsplease.org/api/')) {
        return Response.json({
          'One Piece - 1180': {
            show: 'One Piece',
            episode: '1180',
            downloads: [
              {
                res: '1080',
                magnet: 'magnet:?xt=urn:btih:7MQKREFLWT6YWI7ZNTB434YSGIXXTORD&dn=One+Piece+1180',
              },
            ],
          },
        });
      }
      if (url.includes('/v1/api/torrents/checkcached')) {
        return Response.json({
          success: true,
          data: {
            [kitsuHash]: { name: 'One Piece 1180' },
            fb20a890abb4fd8b23f96cc3cdf312322f79ba23: { name: 'SubsPlease 1180' },
          },
        });
      }
      if (url.startsWith('https://nyaa.si/') || url.startsWith('https://www.tokyotosho.info/')) {
        return new Response('<rss></rss>');
      }
      return Response.json({});
    });

    try {
      const opSources = await discoverRankedSources(env as unknown as AppBindings, {
        tmdbId: 37854,
        imdbId: 'tt0388629',
        mediaType: 'tv',
        season: 22,
        episode: 1180,
        relativeEpisode: rollingFromSummary.relativeEpisode,
        absoluteEpisode: 1180,
        isRolling: true,
        title: 'One Piece',
        isAnime: true,
      });

      expect(opSources.length).toBeGreaterThanOrEqual(2);
      expect(opSources.every((s) => s.cached)).toBe(true);
      expect(opSources.map((s) => s.infoHash)).toContain(kitsuHash);
      expect(opSources.map((s) => s.infoHash)).toContain('fb20a890abb4fd8b23f96cc3cdf312322f79ba23');
      // Never searches broken "2265" on Nyaa/TorBox; does query Kitsu 12 ep 1180
      expect(seenUrls.some((u) => u.includes('2265'))).toBe(false);
      expect(seenUrls.some((u) => u.includes('/stream/series/kitsu:12:1180.json'))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('flags below-1080p streams and 1080p theater captures while allowing clean HD/4K and .ts extensions', () => {
    expect(
      assessStreamQualityWarning({
        title: 'New.Film.2026.1080p.HDCAM.1xBet.mp4',
        fileName: null,
        quality: '1080p',
      })?.reason,
    ).toBe('theater_cam');

    expect(
      assessStreamQualityWarning({
        title: 'New.Film.2026.1080p.TS.x264.mkv',
        fileName: 'New.Film.2026.1080p.TS.x264.mkv',
        quality: '1080p',
      })?.reason,
    ).toBe('theater_cam');

    expect(
      assessStreamQualityWarning({
        title: 'Older.Show.S01E01.720p.BluRay.x264',
        fileName: null,
        quality: '720p',
      })?.reason,
    ).toBe('below_1080p');

    expect(
      assessStreamQualityWarning({
        title: 'Classic.Film.480p.DVDRip.x264',
        fileName: null,
        quality: '480p',
      })?.reason,
    ).toBe('below_1080p');

    // Clean Full HD / 4K streams, `.ts` container extension, and title-initial "Cam" are not flagged
    expect(
      assessStreamQualityWarning({
        title: 'The.Matrix.1999.1080p.WEB-DL.x264.ts',
        fileName: 'The.Matrix.1999.1080p.WEB-DL.x264.ts',
        quality: '1080p',
      }),
    ).toBeNull();

    expect(
      assessStreamQualityWarning({
        title: 'Cam.2018.1080p.NF.WEB-DL.DDP5.1.x264',
        fileName: null,
        quality: '1080p',
      }),
    ).toBeNull();
  });

  it('keeps Season 0 Specials strictly isolated from main-series episode numbers (One Piece Special 33)', async () => {
    const kitsuOnlyContinuous = {
      romajiTitle: 'One Piece',
      englishTitle: 'One Piece',
      synonyms: [],
      anilistId: 21,
      malId: 21,
      kitsuId: 12,
      episodes: null,
      searchTitles: ['One Piece'],
      kitsuEntries: [{ kitsuId: 12, anilistId: 21, malId: 21, tmdbSeason: null, media: 'TV', episodeCount: null }],
    };
    expect(
      pickKitsuTargetsForEpisode(kitsuOnlyContinuous, { mediaType: 'tv', season: 0, episode: 33 }),
    ).toEqual([]);

    const specialParams = {
      mediaType: 'tv' as const,
      season: 0,
      episode: 33,
      title: 'One Piece',
      episodeName: 'One Piece: Episode of East Blue - Luffy and His 4 Friends Great Adventure',
      isAnime: true,
    };
    expect(matchesRequestedEpisode('[Anime Time] One Piece - Season 1 - East Blue', specialParams)).toBe(false);
    expect(
      matchesRequestedEpisode('[Anime Time] One Piece - 033 - Usopp Dead When Is Luffy Going To Make Landfall.mkv', specialParams),
    ).toBe(false);
    expect(matchesRequestedEpisode('One.Piece.S01E33.1080p.WEB-DL.mkv', specialParams)).toBe(false);
    expect(matchesRequestedEpisode('[SubsPlease] One Piece - 33 (1080p) [ABCDEF12].mkv', specialParams)).toBe(false);
    expect(matchesRequestedEpisode('One.Piece.S00E33.1080p.WEB-DL.mkv', specialParams)).toBe(true);
    expect(matchesRequestedEpisode('One Piece Special 33 [1080p].mkv', specialParams)).toBe(true);
    expect(matchesRequestedEpisode('One.Piece.Episode.of.East.Blue.2017.1080p.WEB-DL.mkv', specialParams)).toBe(true);

    // File selection rejects main-series Season 1 / Ep 33 files (both pack and single-file)
    expect(
      selectBestVideoFile(
        [
          { id: 1, name: '[Anime Time] One Piece - Season 1 - East Blue/One Piece - 033 - Usopp Dead.mkv', size: 500_000_000 },
          { id: 2, name: '[Anime Time] One Piece - Season 1 - East Blue/One Piece - 034.mkv', size: 500_000_000 },
        ],
        0,
        33,
        { title: 'One Piece', episodeName: 'One Piece: Heart of Gold' },
      ),
    ).toBeNull();
    expect(
      selectBestVideoFile(
        [{ id: 3, name: 'One Piece - 033.mkv', size: 500_000_000 }],
        0,
        33,
        { title: 'One Piece', episodeName: 'One Piece: Heart of Gold' },
      ),
    ).toBeNull();
    expect(
      selectBestVideoFile(
        [
          { id: 4, name: 'One Piece/Season 1/One Piece - 033.mkv', size: 500_000_000 },
          { id: 5, name: 'One Piece/Specials/One Piece - Heart of Gold.mkv', size: 1_500_000_000 },
        ],
        0,
        33,
        { title: 'One Piece', episodeName: 'One Piece: Heart of Gold' },
      )?.id,
    ).toBe(5);
    expect(
      selectBestVideoFile(
        [
          { id: 6, name: 'One Piece/Specials/032.mkv', size: 900_000_000 },
          { id: 7, name: 'One Piece/Specials/033.mkv', size: 950_000_000 },
        ],
        0,
        33,
      )?.id,
    ).toBe(7);

    const specialHash = '9999999999999999999999999999999999999999';
    const wrongEp33Hash = '8888888888888888888888888888888888888888';
    const seenUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url === 'https://graphql.anilist.co') {
        return Response.json({
          data: { Media: { id: 21, idMal: 21, episodes: null, title: { romaji: 'ONE PIECE', english: 'One Piece', native: 'ワンピース' }, synonyms: [] } },
        });
      }
      if (url.startsWith('https://arm.haglund.dev/api/v2/themoviedb')) {
        return Response.json([{ kitsu: 12, anilist: 21, myanimelist: 21, media: 'TV', 'themoviedb-season': null }]);
      }
      if (url.includes('torrentio.strem.fun/stream/series/')) {
        return Response.json({
          streams: [
            { name: 'Torrentio', title: '[Anime Time] One Piece - 033 - Usopp Dead.mkv\n👤 99 💾 450 MB', infoHash: wrongEp33Hash },
            { name: 'Torrentio', title: 'One.Piece.Film.Gold.2016.1080p.BluRay.x264\n👤 45 💾 2.2 GB', infoHash: specialHash },
          ],
        });
      }
      if (url.includes('/v1/api/torrents/checkcached')) {
        return Response.json({ success: true, data: { [specialHash]: { name: 'One Piece Film Gold' } } });
      }
      if (url.startsWith('https://nyaa.si/') || url.startsWith('https://www.tokyotosho.info/')) {
        return new Response('<rss></rss>');
      }
      return Response.json({});
    });

    try {
      const sources = await discoverRankedSources(env as unknown as AppBindings, {
        tmdbId: 37854,
        imdbId: 'tt0388629',
        mediaType: 'tv',
        season: 0,
        episode: 33,
        episodeName: 'One Piece Film: Gold',
        episodeYear: 2016,
        title: 'One Piece',
        year: 1999,
        isAnime: true,
      });

      expect(seenUrls.some((u) => u.includes('kitsu:12:33'))).toBe(false);
      expect(sources.map((s) => s.infoHash)).not.toContain(wrongEp33Hash);
      expect(sources.map((s) => s.infoHash)).toContain(specialHash);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
