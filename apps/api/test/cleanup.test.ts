import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runDebridCleanup } from '../src/lib/debridAdmin';
import type { AppBindings } from '../src/types';

describe('debrid cleanup', () => {
  afterEach(() => vi.restoreAllMocks());

  it('gives new downloads time to start before treating them as stalled', async () => {
    const now = Date.now();
    const deleted: number[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname.endsWith('/torrents/mylist')) {
        const item = (id: number, ageMs: number) => ({
          id, hash: `${id}`.repeat(40).slice(0, 40), name: `item ${id}`, size: 1e9, progress: 0, active: false, seeds: 0,
          download_state: 'stalled (no seeds)', created_at: new Date(now - ageMs).toISOString(), updated_at: new Date(now - ageMs).toISOString(),
        });
        return Response.json({ success: true, data: [item(1, 60_000), item(2, 3 * 3600_000)] });
      }
      if (url.pathname.endsWith('/usenet/mylist')) return Response.json({ success: true, data: [] });
      if (url.pathname.endsWith('/torrents/controltorrent')) {
        deleted.push(JSON.parse(String(init?.body)).torrent_id);
        return Response.json({ success: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const result = await runDebridCleanup({ ...(env as unknown as AppBindings), TORBOX_API_KEY: 'test-key', DEBRID_PROVIDER: 'torbox' });
    expect(deleted).toEqual([2]);
    expect(result.deletedCount).toBe(1);
  });
});
