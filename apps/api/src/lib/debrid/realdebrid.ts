import type { StreamSource } from '@arrflix/shared';
import type { AppBindings } from '../../types';
import {
  buildMagnet,
  DebridDownloadFailedError,
  DEBRID_REQUEST_TIMEOUT_MS,
  isPlaceholderSecret,
  isVideoFileName,
  type DebridAddResult,
  type DebridItem,
  type DebridKind,
  type DebridPlayback,
  type DebridPlaybackOptions,
  type DebridProvider,
} from './types';

const RD_BASE = 'https://api.real-debrid.com/rest/1.0';

interface RdTorrentFile {
  id: number;
  path: string;
  bytes: number;
  selected: number;
}

interface RdTorrent {
  id: string;
  filename: string;
  hash: string;
  bytes: number;
  original_bytes?: number;
  progress: number;
  status: string;
  added?: string;
  ended?: string;
  speed?: number;
  seeders?: number;
  links?: string[];
  files?: RdTorrentFile[];
}

interface RdUnrestricted {
  id: string;
  filename: string;
  filesize: number;
  download: string;
  streamable?: number;
}

type RdTranscode = Partial<Record<'apple' | 'dash' | 'liveMP4' | 'h264WebM', Record<string, string>>>;

const ACTIVE_STATES = new Set(['magnet_conversion', 'waiting_files_selection', 'queued', 'downloading', 'compressing', 'uploading']);

export class RealDebridProvider implements DebridProvider {
  readonly id = 'realdebrid' as const;
  readonly label = 'Real-Debrid';
  readonly supportsUsenet = false;
  private readonly token: string;

  constructor(env: AppBindings) {
    if (isPlaceholderSecret(env.REALDEBRID_API_KEY)) throw new Error('REALDEBRID_API_KEY is not configured');
    this.token = env.REALDEBRID_API_KEY!.trim();
  }

  private async request<T>(path: string, init: { method?: string; form?: Record<string, string> } = {}): Promise<T | null> {
    const res = await fetch(`${RD_BASE}${path}`, {
      method: init.method ?? (init.form ? 'POST' : 'GET'),
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' },
      body: init.form ? new URLSearchParams(init.form) : undefined,
      signal: AbortSignal.timeout(DEBRID_REQUEST_TIMEOUT_MS),
    });
    if (res.status === 204) return null;
    if (res.status === 404) return null;
    const body = (await res.json().catch(() => null)) as (T & { error?: string; error_code?: number }) | null;
    if (!res.ok) {
      const reason = body?.error === 'infringing_file' || res.status === 451
        ? 'Real-Debrid refused this release for legal reasons. Try another source.'
        : body?.error ? `Real-Debrid: ${body.error.replace(/_/g, ' ')}` : `Real-Debrid request failed (${res.status})`;
      throw new Error(reason);
    }
    return body;
  }

  checkCached(): Promise<Set<string>> {
    // Real-Debrid removed its instant-availability API; cache state is only known after adding.
    return Promise.resolve(new Set());
  }

  async add(source: StreamSource): Promise<DebridAddResult> {
    if (source.sourceType === 'usenet') throw new Error('Real-Debrid does not support Usenet sources.');
    const created = await this.request<{ id: string }>('/torrents/addMagnet', { form: { magnet: buildMagnet(source) } });
    if (!created?.id) throw new Error('Real-Debrid did not return a torrent ID.');
    const info = await this.info(created.id);
    return { id: created.id, hash: info?.hash || source.infoHash || undefined, queued: false };
  }

  /** Fetch torrent info, selecting the video files the first time Real-Debrid asks for a selection. */
  private async info(id: string): Promise<RdTorrent | null> {
    if (!/^[A-Za-z0-9]{1,64}$/.test(id)) return null;
    let torrent = await this.request<RdTorrent>(`/torrents/info/${id}`);
    if (torrent?.status === 'waiting_files_selection' && torrent.files?.length) {
      const videos = torrent.files.filter((file) => isVideoFileName(file.path)).map((file) => file.id);
      await this.request(`/torrents/selectFiles/${id}`, { form: { files: videos.length ? videos.join(',') : 'all' } })
        .catch(() => null);
      torrent = await this.request<RdTorrent>(`/torrents/info/${id}`);
    }
    return torrent;
  }

  private toItem(torrent: RdTorrent): DebridItem {
    const ready = torrent.status === 'downloaded';
    const progress = Math.min(1, Math.max(0, Number(torrent.progress || 0) / 100));
    return {
      id: torrent.id,
      kind: 'torrent',
      hash: torrent.hash?.toLowerCase() || '',
      name: torrent.filename || 'Unnamed torrent',
      sizeBytes: Number(torrent.original_bytes || torrent.bytes || 0),
      progress: ready ? 1 : progress,
      state: torrent.status,
      ready,
      downloadSpeed: Number(torrent.speed || 0),
      uploadSpeed: 0,
      seeds: Number(torrent.seeders || 0),
      etaSeconds: null,
      active: ACTIVE_STATES.has(torrent.status),
      cached: ready,
      createdAt: torrent.added || new Date().toISOString(),
      updatedAt: torrent.ended || torrent.added || new Date().toISOString(),
      files: torrent.files
        ?.filter((file) => file.selected === 1)
        .map((file) => ({ id: String(file.id), name: file.path.replace(/^\//, ''), size: Number(file.bytes || 0) })),
    };
  }

  private failIfDead(torrent: RdTorrent) {
    if (['magnet_error', 'error', 'virus', 'dead'].includes(torrent.status)) {
      throw new DebridDownloadFailedError(`Real-Debrid could not download this release (${torrent.status.replace(/_/g, ' ')}). Try another source.`);
    }
  }

  async findByHash(_kind: DebridKind, hash: string): Promise<DebridItem | null> {
    const list = (await this.request<RdTorrent[]>('/torrents?limit=500')) ?? [];
    const match = list.find((torrent) => torrent.hash?.toLowerCase() === hash.toLowerCase());
    if (!match) return null;
    const torrent = await this.info(match.id);
    if (!torrent) return null;
    this.failIfDead(torrent);
    return this.toItem(torrent);
  }

  async getById(_kind: DebridKind, id: string): Promise<DebridItem | null> {
    const torrent = await this.info(id);
    if (!torrent) return null;
    this.failIfDead(torrent);
    return this.toItem(torrent);
  }

  async getPlayback(item: DebridItem, fileId: string, _options: DebridPlaybackOptions): Promise<DebridPlayback> {
    const torrent = await this.request<RdTorrent>(`/torrents/info/${item.id}`);
    const selected = torrent?.files?.filter((file) => file.selected === 1) ?? [];
    const index = selected.findIndex((file) => String(file.id) === fileId);
    // Real-Debrid returns one link per selected file, in file order (single link when it bundles a split archive).
    const hosterLink = torrent?.links?.[index >= 0 && (torrent.links?.length ?? 0) > 1 ? index : 0];
    if (!hosterLink) throw new Error('Real-Debrid has no download link for the selected file yet.');

    const unrestricted = await this.request<RdUnrestricted>('/unrestrict/link', { form: { link: hosterLink } });
    if (!unrestricted?.download) throw new Error('Real-Debrid could not unrestrict the selected file.');

    if (unrestricted.streamable === 1) {
      try {
        const transcode = await this.request<RdTranscode>(`/streaming/transcode/${unrestricted.id}`);
        const hls = transcode?.apple?.full ?? Object.values(transcode?.apple ?? {})[0];
        if (hls) return { url: hls, format: 'hls', audioTracks: [], selectedAudioIndex: 0 };
      } catch {
        // Transcoding is best-effort; the original file still plays directly in most browsers.
      }
    }
    return { url: unrestricted.download, format: 'direct', audioTracks: [], selectedAudioIndex: 0 };
  }

  async list(): Promise<DebridItem[]> {
    const list = (await this.request<RdTorrent[]>('/torrents?limit=1000')) ?? [];
    return list.map((torrent) => this.toItem(torrent));
  }

  async remove(_kind: DebridKind, id: string): Promise<void> {
    if (!/^[A-Za-z0-9]{1,64}$/.test(id)) throw new Error('Invalid Real-Debrid torrent ID.');
    await this.request(`/torrents/delete/${id}`, { method: 'DELETE' });
  }
}
