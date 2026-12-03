import { describe, expect, it, vi } from 'vitest';
import { getEdgeCache, getExecutionContextSafe, setEdgeCache } from '../src/lib/edgeCache';

describe('Workers Cache API helper (edgeCache)', () => {
  it('stores and retrieves JSON values using synthetic cache URLs without KV writes', async () => {
    const key = `test:tmdb:/discover/tv?with_genres=16&sort_by=popularity.desc:${crypto.randomUUID()}`;
    expect(await getEdgeCache(key)).toBeNull();

    const payload = { ok: true, items: ['a', 'b'] };
    await setEdgeCache(key, payload, 600);

    const hit = await getEdgeCache<typeof payload>(key);
    expect(hit).toEqual(payload);
  });

  it('schedules writes via ctx.waitUntil when ExecutionContext is provided and ignores non-positive TTLs', async () => {
    const key = `test:waituntil:${crypto.randomUUID()}`;
    const scheduled: Promise<unknown>[] = [];
    const mockCtx = {
      waitUntil(p: Promise<unknown>) {
        scheduled.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    await setEdgeCache(key, { hello: 'world' }, 300, mockCtx);
    expect(scheduled).toHaveLength(1);
    await Promise.all(scheduled);

    expect(await getEdgeCache<{ hello: string }>(key)).toEqual({ hello: 'world' });

    const skippedKey = `test:zero-ttl:${crypto.randomUUID()}`;
    await setEdgeCache(skippedKey, { skip: true }, 0, mockCtx);
    expect(await getEdgeCache(skippedKey)).toBeNull();
  });

  it('handles missing caches API or unavailable Hono executionCtx gracefully', async () => {
    const warnlessCtx = getExecutionContextSafe({
      get executionCtx(): ExecutionContext {
        throw new Error('This context has no ExecutionContext');
      },
    });
    expect(warnlessCtx).toBeUndefined();

    const cachesSpy = vi.spyOn(globalThis, 'caches', 'get').mockReturnValue(undefined as unknown as CacheStorage);
    try {
      expect(await getEdgeCache('missing:env')).toBeNull();
      await expect(setEdgeCache('missing:env', { safe: true }, 60)).resolves.toBeUndefined();
    } finally {
      cachesSpy.mockRestore();
    }
  });
});
