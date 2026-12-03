import type { StreamSource } from '@arrflix/shared';
import type { AppBindings } from '../../types';
import {
  buildMagnet,
  DebridDownloadFailedError,
  DEBRID_REQUEST_TIMEOUT_MS,
  isPlaceholderSecret,
  type DebridAddResult,
  type DebridFile,
  type DebridItem,
  type DebridKind,
  type DebridPlayback,
  type DebridPlaybackOptions,
  type DebridProvider,
} from './types';

const AD_BASE = 'https://api.alldebrid.com';

interface AdEnvelope<T> {
  status: 'success' | 'error';
  data?: T;
  error?: { code: string; message: string };
}

interface AdMagnet {
  id: number;
  filename?: string;
  name?: string;
  hash?: string;
  size?: number;
  status?: string;
  statusCode?: number;
  downloaded?: number;
  downloadSpeed?: number;
  uploadSpeed?: number;
  seeders?: number;
  uploadDate?: number;
  completionDate?: number;
  ready?: boolean;
  error?: { code: string; message: string };
}

interface AdFileNode {
  n: string;
  s?: number;
  l?: string;
  e?: AdFileNode[];
}

const SERVER_BLOCK_CODES = new Set(['NO_SERVER', 'MAGNET_NO_SERVER', 'AUTH_BLOCKED']);

function flattenFiles(nodes: AdFileNode[] = [], prefix = ''): Array<{ name: string; size: number; link: string }> {
  const out: Array<{ name: string; size: number; link: string }> = [];
  for (const node of nodes) {
    const path = prefix ? `${prefix}/${node.n}` : node.n;
    if (node.e) out.push(...flattenFiles(node.e, path));
    else if (node.l) out.push({ name: path, size: Number(node.s || 0), link: node.l });
  }
  return out;
}

export class AllDebridProvider implements DebridProvider {
  readonly id = 'alldebrid' as const;
  readonly label = 'AllDebrid';
  readonly supportsUsenet = false;
  private readonly token: string;

  constructor(env: AppBindings) {
    if (isPlaceholderSecret(env.ALLDEBRID_API_KEY)) throw new Error('ALLDEBRID_API_KEY is not configured');
    this.token = env.ALLDEBRID_API_KEY!.trim();
  }

  private async post<T>(path: string, form: URLSearchParams): Promise<T> {
    const res = await fetch(`${AD_BASE}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' },
      body: form,
      signal: AbortSignal.timeout(DEBRID_REQUEST_TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => null)) as AdEnvelope<T> | null;
    if (!json || json.status !== 'success' || json.data === undefined) {
      const code = json?.error?.code ?? '';
      if (SERVER_BLOCK_CODES.has(code)) {
        throw new Error('AllDebrid blocks requests from server/datacenter IPs, so it cannot be used from this deployment. Choose another debrid provider.');
      }
      throw new Error(json?.error?.message ? `AllDebrid: ${json.error.message}` : `AllDebrid request failed (${res.status})`);
    }
    return json.data;
  }

  checkCached(): Promise<Set<string>> {
    // AllDebrid has no instant-availability endpoint; readiness is reported after upload.
    return Promise.resolve(new Set());
  }

  async add(source: StreamSource): Promise<DebridAddResult> {
    if (source.sourceType === 'usenet') throw new Error('AllDebrid does not support Usenet sources.');
    const form = new URLSearchParams();
    form.append('magnets[]', buildMagnet(source));
    const data = await this.post<{ magnets: AdMagnet[] }>('/v4/magnet/upload', form);
    const magnet = data.magnets?.[0];
    if (!magnet || magnet.error || !magnet.id) {
      throw new Error(magnet?.error?.message ? `AllDebrid: ${magnet.error.message}` : 'AllDebrid did not accept the magnet.');
    }
    return { id: String(magnet.id), hash: magnet.hash?.toLowerCase(), queued: false };
  }

  private async status(id?: string): Promise<AdMagnet[]> {
    const form = new URLSearchParams();
    if (id) form.set('id', id);
    const data = await this.post<{ magnets: AdMagnet[] | AdMagnet }>('/v4.1/magnet/status', form);
    return Array.isArray(data.magnets) ? data.magnets : data.magnets ? [data.magnets] : [];
  }

  private async files(id: string): Promise<Array<{ name: string; size: number; link: string }>> {
    const form = new URLSearchParams();
    form.append('id[]', id);
    const data = await this.post<{ magnets: Array<{ id: number | string; files?: AdFileNode[] }> }>('/v4/magnet/files', form);
    return flattenFiles(data.magnets?.find((entry) => String(entry.id) === id)?.files);
  }

  private toItem(magnet: AdMagnet, files?: DebridFile[]): DebridItem {
    const code = magnet.statusCode ?? 0;
    const ready = code === 4;
    const size = Number(magnet.size || 0);
    const toIso = (unix?: number) => (unix ? new Date(unix * 1000).toISOString() : new Date().toISOString());
    return {
      id: String(magnet.id),
      kind: 'torrent',
      hash: magnet.hash?.toLowerCase() || '',
      name: magnet.filename || magnet.name || 'Unnamed magnet',
      sizeBytes: size,
      progress: ready ? 1 : size > 0 ? Math.min(1, Number(magnet.downloaded || 0) / size) : 0,
      state: magnet.status || (ready ? 'Ready' : 'Processing'),
      ready,
      downloadSpeed: Number(magnet.downloadSpeed || 0),
      uploadSpeed: Number(magnet.uploadSpeed || 0),
      seeds: Number(magnet.seeders || 0),
      etaSeconds: null,
      active: code < 4,
      cached: ready,
      createdAt: toIso(magnet.uploadDate),
      updatedAt: toIso(magnet.completionDate || magnet.uploadDate),
      files,
    };
  }

  private async withFiles(magnet: AdMagnet): Promise<DebridItem> {
    if ((magnet.statusCode ?? 0) >= 5) {
      throw new DebridDownloadFailedError(`AllDebrid could not download this release (${magnet.status ?? 'error'}). Try another source.`);
    }
    if (magnet.statusCode !== 4) return this.toItem(magnet);
    const files = await this.files(String(magnet.id));
    return this.toItem(magnet, files.map((file, index) => ({ id: String(index), name: file.name, size: file.size })));
  }

  async findByHash(_kind: DebridKind, hash: string): Promise<DebridItem | null> {
    const match = (await this.status()).find((magnet) => magnet.hash?.toLowerCase() === hash.toLowerCase());
    return match ? this.withFiles(match) : null;
  }

  async getById(_kind: DebridKind, id: string): Promise<DebridItem | null> {
    if (!/^\d{1,20}$/.test(id)) return null;
    const magnet = (await this.status(id))[0];
    return magnet ? this.withFiles(magnet) : null;
  }

  async getPlayback(item: DebridItem, fileId: string, _options: DebridPlaybackOptions): Promise<DebridPlayback> {
    const files = await this.files(item.id);
    const file = files[Number.parseInt(fileId, 10)] ?? files[0];
    if (!file) throw new Error('AllDebrid has no files for this magnet yet.');

    const unlockForm = new URLSearchParams({ link: file.link });
    const unlocked = await this.post<{ link?: string; id?: string; delayed?: number }>('/v4/link/unlock', unlockForm);
    let url = unlocked.link || null;
    for (let attempt = 0; !url && unlocked.delayed && attempt < 5; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const delayed = await this.post<{ status: number; link?: string }>(
        '/v4/link/delayed',
        new URLSearchParams({ id: String(unlocked.delayed) }),
      );
      if (delayed.status === 3) break;
      url = delayed.link || null;
    }
    if (!url) throw new Error('AllDebrid could not generate a download link for this file.');
    return { url, format: 'direct', audioTracks: [], selectedAudioIndex: 0 };
  }

  async list(): Promise<DebridItem[]> {
    return (await this.status()).map((magnet) => this.toItem(magnet));
  }

  async remove(_kind: DebridKind, id: string): Promise<void> {
    await this.post('/v4/magnet/delete', new URLSearchParams({ id }));
  }
}
