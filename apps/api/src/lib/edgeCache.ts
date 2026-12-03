const EDGE_CACHE_ORIGIN = 'https://cache.arrflix.internal';

function buildCacheRequest(key: string): Request {
  return new Request(`${EDGE_CACHE_ORIGIN}/${encodeURIComponent(key)}`, {
    method: 'GET',
  });
}

function getDefaultEdgeCache(): Cache | null {
  try {
    if (typeof caches === 'undefined') {
      return null;
    }
    return (caches as unknown as { default?: Cache }).default ?? null;
  } catch {
    return null;
  }
}

export interface CacheWaitUntilContext {
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * Safely extract Cloudflare `ExecutionContext` from a Hono context without throwing
 * in unit-test environments that invoke `app.fetch(request, env)` directly.
 */
export function getExecutionContextSafe(c: { executionCtx?: CacheWaitUntilContext }): ExecutionContext | undefined {
  try {
    return c.executionCtx as ExecutionContext | undefined;
  } catch {
    return undefined;
  }
}

/** Read a typed JSON value from Cloudflare's Workers Cache API (`caches.default`). */
export async function getEdgeCache<T>(key: string): Promise<T | null> {
  const cache = getDefaultEdgeCache();
  if (!cache) {
    return null;
  }

  try {
    const match = await cache.match(buildCacheRequest(key));
    if (!match) {
      return null;
    }
    return (await match.json()) as T;
  } catch {
    return null;
  }
}

/**
 * Write a JSON value to Cloudflare's Workers Cache API (`caches.default`) with `max-age`.
 * Schedules non-blocking `ctx.waitUntil` writes in Workers when `ExecutionContext` is supplied.
 */
export async function setEdgeCache(
  key: string,
  data: unknown,
  ttlSeconds: number,
  ctx?: CacheWaitUntilContext,
): Promise<void> {
  if (data === undefined || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    return;
  }

  const cache = getDefaultEdgeCache();
  if (!cache) {
    return;
  }

  try {
    const safeTtl = Math.max(1, Math.floor(ttlSeconds));
    const response = new Response(JSON.stringify(data), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${safeTtl}`,
      },
    });

    const writePromise = cache.put(buildCacheRequest(key), response).catch((err) => {
      console.error(
        JSON.stringify({
          message: 'edge cache put failed',
          key,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    });

    if (ctx) {
      try {
        ctx.waitUntil(writePromise);
        return;
      } catch {
        // Fallback to awaiting directly when ExecutionContext is inactive/mocked
      }
    }

    await writePromise;
  } catch {
    // Cache API write failures must remain non-fatal to API responses
  }
}
