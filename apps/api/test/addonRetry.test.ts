import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoverRankedSources } from '../src/lib/scraper';
import type { AppBindings } from '../src/types';

describe('scraper resilience', () => {
  afterEach(() => vi.restoreAllMocks());

  it('retries a rate-limited addon once instead of losing its releases', async () => {
    let torrentioCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith('https://torrentio.strem.fun/')) {
        torrentioCalls += 1;
        if (torrentioCalls === 1) return new Response('Too many requests', { status: 429 });
        return Response.json({ streams: [{ name: 'Torrentio\n1080p', title: 'Retry.Test.2010.1080p.BluRay.x264-GRP.mkv\n👤 50 💾 8 GB', infoHash: 'd4'.repeat(20) }] });
      }
      if (url.includes('/checkcached')) return Response.json({ success: true, data: {} });
      return Response.json({ streams: [] });
    });
    const ranked = await discoverRankedSources({ ...(env as unknown as AppBindings), TORBOX_API_KEY: 'k' }, {
      tmdbId: 777001, imdbId: 'tt7770010', mediaType: 'movie', title: 'Retry Test', year: 2010, runtimeMinutes: 110,
    });
    expect(torrentioCalls).toBe(2);
    expect(ranked.map((s) => s.title)).toContain('Retry.Test.2010.1080p.BluRay.x264-GRP.mkv');
  });
});
