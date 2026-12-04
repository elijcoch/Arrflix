import type { DebridProviderId, PlaybackFormat, StreamAudioTrack, StreamSource } from '@arrflix/shared';

export type DebridKind = 'torrent' | 'usenet';

export interface DebridFile {
  id: string;
  name: string;
  size: number;
  /** OpenSubtitles fingerprint, when the provider computes one. */
  movieHash?: string | null;
}

/** A download in the user's debrid account, normalized across providers. */
export interface DebridItem {
  id: string;
  kind: DebridKind;
  hash: string;
  name: string;
  sizeBytes: number;
  /** 0–1 */
  progress: number;
  state: string;
  ready: boolean;
  queued?: boolean;
  downloadSpeed: number;
  uploadSpeed: number;
  seeds: number;
  etaSeconds: number | null;
  active: boolean;
  cached: boolean;
  createdAt: string;
  updatedAt: string;
  files?: DebridFile[];
}

export interface DebridAddResult {
  id: string;
  hash?: string;
  queued: boolean;
}

export interface DebridLookupHint {
  hash?: string;
  queued?: boolean;
}

export interface DebridPlaybackOptions {
  clientIp?: string;
  preferredAudioIndex?: number;
  /** Ordered ISO 639-1 codes, most preferred first. */
  preferredAudioLanguages?: string[];
  isTv?: boolean;
  runtimeMinutes?: number | null;
  /** Skip transcoded HLS and return the provider's direct file link (used when HLS segments fail). */
  directPlayback?: boolean;
}

export interface DebridPlayback {
  url: string;
  format: PlaybackFormat;
  audioTracks: StreamAudioTrack[];
  selectedAudioIndex: number;
}

export interface DebridProvider {
  readonly id: DebridProviderId;
  readonly label: string;
  readonly supportsUsenet: boolean;
  /** Hashes (lowercase) the provider reports as instantly available. Providers without a cache API return an empty set. */
  checkCached(kind: DebridKind, hashes: string[]): Promise<Set<string>>;
  add(source: StreamSource): Promise<DebridAddResult>;
  findByHash(kind: DebridKind, hash: string): Promise<DebridItem | null>;
  getById(kind: DebridKind, id: string, hint?: DebridLookupHint): Promise<DebridItem | null>;
  getPlayback(item: DebridItem, fileId: string, options: DebridPlaybackOptions): Promise<DebridPlayback>;
  /** Optional: file lists for cached releases (lowercase hash → files), to skip packs without the wanted video. */
  cachedFiles?(kind: DebridKind, hashes: string[]): Promise<Map<string, DebridFile[]>>;
  list(): Promise<DebridItem[]>;
  remove(kind: DebridKind, id: string): Promise<void>;
}

/** The selected file is not a playable full feature/episode (trailer, sample, wrong episode). */
export class InvalidVideoSourceError extends Error {}

/** The provider confirmed this download failed. */
export class DebridDownloadFailedError extends Error {}

export const DEBRID_REQUEST_TIMEOUT_MS = 8000;

export function isPlaceholderSecret(value?: string | null): boolean {
  const trimmed = value?.trim() ?? '';
  return !trimmed || trimmed.startsWith('your_');
}

/** Turn an infoHash into a magnet with well-known public trackers so fresh torrents find peers. */
const PUBLIC_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'http://tracker.opentrackr.org:1337/announce',
  'udp://tracker.dler.org:6969/announce',
];

export function buildMagnet(source: Pick<StreamSource, 'magnetOrLink' | 'infoHash' | 'title' | 'trackers'>): string {
  if (source.magnetOrLink?.startsWith('magnet:')) return source.magnetOrLink;
  if (!source.infoHash) throw new Error('Selected torrent source is missing both magnet and infoHash');
  const params = new URLSearchParams({ dn: source.title });
  const seen = new Set<string>();
  for (const tracker of [...(source.trackers ?? []), ...PUBLIC_TRACKERS]) {
    if (!tracker || seen.has(tracker)) continue;
    seen.add(tracker);
    params.append('tr', tracker);
  }
  return `magnet:?xt=urn:btih:${source.infoHash}&${params.toString()}`;
}

export function isVideoFileName(name: string): boolean {
  return /\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts|wmv|mpg|mpeg)$/i.test(name);
}
