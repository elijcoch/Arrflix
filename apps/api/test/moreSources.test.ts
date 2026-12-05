import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamSource } from '@arrflix/shared';
import { discoverRankedSources, withQualityVariety } from '../src/lib/scraper';
import type { AppBindings } from '../src/types';

const ZILEAN_HASH = 'a1'.repeat(20);
const TDB_HASH = 'b2'.repeat(20);

describe('extra release sources', () => {
  afterEach(() => vi.restoreAllMocks());

  it('adds TorrentsDB releases and keeps Zilean hashes TorBox has cached', async () => {
    const checked: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith('https://torrentsdb.com/stream/movie/tt7770020.json')) {
        return Response.json({ streams: [{ name: 'TorrentsDB', title: 'Extra.Test.2011.1080p.WEB-DL.x264-GRP\n👤 40 💾 6 GB ⚙️ YTS', infoHash: TDB_HASH }] });
      }
      if (url.includes('/dmm/filtered?ImdbId=tt7770020')) {
        return Response.json([
          { raw_title: 'Extra Test 2011 2160p WEB-DL DV x265-GRP', info_hash: ZILEAN_HASH, size: '9000000000', trash: false },
          { raw_title: 'Extra Test 2011 1080p junk', info_hash: 'c3'.repeat(20), size: '1', trash: true },
        ]);
      }
      if (url.includes('/torrents/checkcached')) {
        checked.push(url);
        return Response.json({ success: true, data: url.includes(ZILEAN_HASH) ? { [ZILEAN_HASH]: { name: 'x' } } : {} });
      }
      return Response.json({ streams: [] });
    });
    const ranked = await discoverRankedSources({ ...(env as unknown as AppBindings), TORBOX_API_KEY: 'k' }, {
      tmdbId: 777002, imdbId: 'tt7770020', mediaType: 'movie', title: 'Extra Test', year: 2011, runtimeMinutes: 110,
    });
    const byHash = new Map(ranked.map((s) => [s.infoHash, s]));
    expect(byHash.get(TDB_HASH)?.provider).toBe('torrentsdb');
    expect(byHash.get(ZILEAN_HASH)?.cached).toBe(true);
    expect(ranked.some((s) => s.infoHash === 'c3'.repeat(20))).toBe(false);
    expect(checked.some((url) => url.includes(ZILEAN_HASH))).toBe(true);
  });

  it('skips a source set to off', async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return Response.json({ streams: [] });
    });
    await discoverRankedSources({ ...(env as unknown as AppBindings), TORBOX_API_KEY: 'k', ZILEAN_URL: 'off', TORRENTSDB_URL: 'off' }, {
      tmdbId: 777003, imdbId: 'tt7770030', mediaType: 'movie', title: 'Off Test', year: 2012, runtimeMinutes: 100,
    });
    expect(urls.some((url) => url.includes('torrentsdb.com') || url.includes('/dmm/'))).toBe(false);
  });
});

describe('withQualityVariety', () => {
  const source = (id: string, quality: StreamSource['quality']) => ({ id, quality }) as StreamSource;

  it('adds the best release of each resolution that missed the cut', () => {
    const ranked = [source('a', '1080p'), source('b', '1080p'), source('c', '1080p'), source('d', '720p'), source('e', '2160p'), source('f', '720p')];
    expect(withQualityVariety(ranked, 2).map((s) => s.id)).toEqual(['a', 'b', 'd', 'e']);
  });
});
