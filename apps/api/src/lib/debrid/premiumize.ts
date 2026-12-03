import type { StreamSource } from '@arrflix/shared';
import type { AppBindings } from '../../types';
import {
  buildMagnet,
  DebridDownloadFailedError,
  DEBRID_REQUEST_TIMEOUT_MS,
  isPlaceholderSecret,
  type DebridAddResult,
  type DebridItem,
  type DebridKind,
  type DebridLookupHint,
  type DebridPlayback,
  type DebridPlaybackOptions,
  type DebridProvider,
} from './types';

const PM_BASE = 'https://www.premiumize.me/api';
/** Cached content plays straight from Premiumize's cache; no transfer is created for it. */
const CACHE_ID_PREFIX = 'cache-';

interface PmEnvelope {
  status: 'success' | 'error';
  message?: string;
}

interface PmTransfer {
  id: string;
  name: string;
  message?: string;
  status: 'queued' | 'running' | 'finished' | 'seeding' | 'error' | string;
  progress?: number;
  created_at?: number;
}

interface PmDirectContent {
  path: string;
  size: number;
  link: string;
}

const HASH_PATTERN = /^[a-f0-9]{40}$/i;

export class PremiumizeProvider implements DebridProvider {
  readonly id = 'premiumize' as const;
  readonly label = 'Premiumize';
  readonly supportsUsenet = false;
  private readonly token: string;

  constructor(env: AppBindings) {
    if (isPlaceholderSecret(env.PREMIUMIZE_API_KEY)) throw new Error('PREMIUMIZE_API_KEY is not configured');
    this.token = env.PREMIUMIZE_API_KEY!.trim();
  }

  private async call<T extends PmEnvelope>(path: string, form?: URLSearchParams): Promise<T> {
    const res = await fetch(`${PM_BASE}${path}`, {
      method: form ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' },
      body: form,
      signal: AbortSignal.timeout(DEBRID_REQUEST_TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => null)) as T | null;
    if (!res.ok || !json || json.status !== 'success') {
      throw new Error(json?.message ? `Premiumize: ${json.message}` : `Premiumize request failed (${res.status})`);
    }
    return json;
  }

  async checkCached(kind: DebridKind, hashes: string[]): Promise<Set<string>> {
    const cached = new Set<string>();
    if (kind !== 'torrent') return cached;
    const unique = Array.from(new Set(hashes.map((h) => h.toLowerCase()).filter((h) => HASH_PATTERN.test(h)))).slice(0, 100);
    if (unique.length === 0) return cached;
    const form = new URLSearchParams();
    for (const hash of unique) form.append('items[]', hash);
    try {
      const json = await this.call<PmEnvelope & { response?: boolean[] }>('/cache/check', form);
      json.response?.forEach((hit, index) => { if (hit) cached.add(unique[index]!); });
    } catch (err) {
      console.error(JSON.stringify({ message: 'premiumize cache check failed', error: err instanceof Error ? err.message : String(err) }));
    }
    return cached;
  }

  private async directContent(hash: string): Promise<PmDirectContent[]> {
    const json = await this.call<PmEnvelope & { content?: PmDirectContent[] }>(
      '/transfer/directdl',
      new URLSearchParams({ src: `magnet:?xt=urn:btih:${hash}` }),
    );
    return json.content ?? [];
  }

  private async cachedItem(hash: string, name?: string): Promise<DebridItem> {
    const content = await this.directContent(hash);
    const now = new Date().toISOString();
    return {
      id: `${CACHE_ID_PREFIX}${hash.toLowerCase()}`, kind: 'torrent', hash: hash.toLowerCase(),
      name: name || content[0]?.path.split('/')[0] || 'Cached release',
      sizeBytes: content.reduce((sum, file) => sum + Number(file.size || 0), 0),
      progress: 1, state: 'cached', ready: true, downloadSpeed: 0, uploadSpeed: 0, seeds: 0, etaSeconds: null,
      active: false, cached: true, createdAt: now, updatedAt: now,
      files: content.map((file, index) => ({ id: String(index), name: file.path, size: Number(file.size || 0) })),
    };
  }

  async add(source: StreamSource): Promise<DebridAddResult> {
    if (source.sourceType === 'usenet') throw new Error('Premiumize Usenet transfers are not supported by Arrflix.');
    const hash = source.infoHash?.toLowerCase();
    if (hash && (await this.checkCached('torrent', [hash])).has(hash)) {
      return { id: `${CACHE_ID_PREFIX}${hash}`, hash, queued: false };
    }
    const json = await this.call<PmEnvelope & { id?: string }>('/transfer/create', new URLSearchParams({ src: buildMagnet(source) }));
    if (!json.id) throw new Error('Premiumize did not return a transfer ID.');
    return { id: json.id, hash, queued: false };
  }

  async findByHash(_kind: DebridKind, hash: string): Promise<DebridItem | null> {
    if (!HASH_PATTERN.test(hash)) return null;
    return (await this.checkCached('torrent', [hash])).has(hash.toLowerCase()) ? this.cachedItem(hash) : null;
  }

  private async transfers(): Promise<PmTransfer[]> {
    return (await this.call<PmEnvelope & { transfers?: PmTransfer[] }>('/transfer/list')).transfers ?? [];
  }

  private toItem(transfer: PmTransfer, hash = ''): DebridItem {
    const finished = transfer.status === 'finished' || transfer.status === 'seeding';
    const created = transfer.created_at ? new Date(transfer.created_at * 1000).toISOString() : new Date().toISOString();
    return {
      id: transfer.id, kind: 'torrent', hash, name: transfer.name || 'Transfer', sizeBytes: 0,
      progress: finished ? 1 : Number(transfer.progress || 0), state: transfer.message || transfer.status,
      ready: finished, downloadSpeed: 0, uploadSpeed: 0, seeds: 0, etaSeconds: null,
      active: transfer.status === 'queued' || transfer.status === 'running', cached: finished,
      createdAt: created, updatedAt: created,
    };
  }

  async getById(_kind: DebridKind, id: string, hint: DebridLookupHint = {}): Promise<DebridItem | null> {
    if (id.startsWith(CACHE_ID_PREFIX)) {
      const hash = id.slice(CACHE_ID_PREFIX.length);
      return HASH_PATTERN.test(hash) ? this.cachedItem(hash) : null;
    }
    const transfer = (await this.transfers()).find((entry) => entry.id === id);
    if (!transfer) return null;
    if (transfer.status === 'error') {
      throw new DebridDownloadFailedError(`Premiumize could not download this release${transfer.message ? ` (${transfer.message})` : ''}. Try another source.`);
    }
    const item = this.toItem(transfer, hint.hash?.toLowerCase());
    // A finished transfer is now in Premiumize's cache, so its files are listed like any cached item.
    return item.ready && hint.hash && HASH_PATTERN.test(hint.hash)
      ? { ...(await this.cachedItem(hint.hash, transfer.name)), id }
      : item;
  }

  async getPlayback(item: DebridItem, fileId: string, _options: DebridPlaybackOptions): Promise<DebridPlayback> {
    if (!HASH_PATTERN.test(item.hash)) throw new Error('Premiumize needs the release hash to stream this file.');
    const content = await this.directContent(item.hash);
    const file = content[Number.parseInt(fileId, 10)] ?? content[0];
    if (!file?.link) throw new Error('Premiumize has no download link for the selected file.');
    return { url: file.link, format: 'direct', audioTracks: [], selectedAudioIndex: 0 };
  }

  async list(): Promise<DebridItem[]> {
    return (await this.transfers()).map((transfer) => this.toItem(transfer));
  }

  async remove(_kind: DebridKind, id: string): Promise<void> {
    if (id.startsWith(CACHE_ID_PREFIX)) return;
    await this.call('/transfer/delete', new URLSearchParams({ id }));
  }
}
