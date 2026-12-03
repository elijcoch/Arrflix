import type { AdminDebridItem } from '@arrflix/shared';
import type { AppBindings } from '../types';
import { tryGetDebridProvider, type DebridItem, type DebridKind } from './debrid';

export const LAST_CLEANUP_KV_KEY = 'debrid:last_cleanup_at';
const DEFAULT_CLEANUP_TTL_HOURS = 48;

function toAdminItem(item: DebridItem): AdminDebridItem {
  return {
    id: item.id,
    type: item.kind,
    name: item.name,
    hash: item.hash,
    sizeBytes: item.sizeBytes,
    progress: item.progress,
    downloadState: item.state,
    cached: item.cached,
    downloadSpeed: item.downloadSpeed,
    seeds: item.seeds,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    active: item.active,
  };
}

/** Every download in the active debrid account, newest first. */
export async function listDebridItems(env: AppBindings): Promise<AdminDebridItem[]> {
  const provider = tryGetDebridProvider(env);
  if (!provider) return [];
  const items = await provider.list();
  return items.map(toAdminItem).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export async function deleteDebridItem(env: AppBindings, kind: DebridKind, id: string): Promise<void> {
  const provider = tryGetDebridProvider(env);
  if (!provider) throw new Error('No debrid provider is configured.');
  await provider.remove(kind, id);
}

export interface CleanupResult {
  deletedCount: number;
  skippedActiveCount: number;
  errors: string[];
  timestamp: string;
}

/**
 * Remove downloads older than the TTL (and, unless `forceExpiredOnly`, stalled ones with no
 * seeds). Anything marked as being watched (`watching:<hash>` in KV) is always kept.
 */
const STALL_GRACE_MS = 2 * 60 * 60 * 1000;

export async function runDebridCleanup(
  env: AppBindings,
  options: { forceExpiredOnly?: boolean; maxAgeHours?: number } = {},
): Promise<CleanupResult> {
  const timestamp = new Date().toISOString();
  const provider = tryGetDebridProvider(env);
  if (!provider) return { deletedCount: 0, skippedActiveCount: 0, errors: [], timestamp };

  const ttlHours = options.maxAgeHours
    ?? Math.max(1, Number.parseInt(env.DEBRID_CLEANUP_TTL_HOURS || '', 10) || DEFAULT_CLEANUP_TTL_HOURS);
  const cutoffMs = Date.now() - ttlHours * 3600 * 1000;

  const items = await provider.list();
  let deletedCount = 0;
  let skippedActiveCount = 0;
  const errors: string[] = [];

  for (const item of items) {
    if (item.hash && (await env.CACHE.get(`watching:${item.hash.toLowerCase()}`))) {
      skippedActiveCount += 1;
      continue;
    }
    const updatedMs = Date.parse(item.updatedAt || item.createdAt);
    const isExpired = Number.isFinite(updatedMs) && updatedMs < cutoffMs;
    // A download with no seeders is only "stalled" once it has had time to start (queued ones are inactive too).
    const createdMs = Date.parse(item.createdAt);
    const oldEnoughToJudge = Number.isFinite(createdMs) && createdMs < Date.now() - STALL_GRACE_MS;
    const isStalled = oldEnoughToJudge && !item.active && item.progress < 1 && item.seeds === 0 && !item.cached;
    if (!(options.forceExpiredOnly ? isExpired : isExpired || isStalled)) continue;

    try {
      await provider.remove(item.kind, item.id);
      deletedCount += 1;
    } catch (err) {
      errors.push(`${item.kind}:${item.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  await env.CACHE.put(LAST_CLEANUP_KV_KEY, timestamp);
  return { deletedCount, skippedActiveCount, errors, timestamp };
}
