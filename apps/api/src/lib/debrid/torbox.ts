import type { StreamAudioTrack, StreamSource } from '@arrflix/shared';
import {
  groupTracksByLanguage,
  hasUnsafeOrNonFeatureTags,
  isFailedDownloadState,
  isSecondaryTrack,
  normalizeTrackLanguage,
  trackLanguageLabel,
} from '@arrflix/shared';
import type { AppBindings } from '../../types';
import { rewriteHlsUris } from '../hls';
import {
  buildMagnet,
  DEBRID_REQUEST_TIMEOUT_MS,
  InvalidVideoSourceError,
  isPlaceholderSecret,
  type DebridAddResult,
  type DebridFile,
  type DebridItem,
  type DebridKind,
  type DebridLookupHint,
  type DebridPlayback,
  type DebridPlaybackOptions,
  type DebridProvider,
} from './types';

/** TorBox createstream probes the file before answering; give it more room than ordinary API calls. */
const CREATESTREAM_TIMEOUT_MS = 20_000;

interface TorBoxEnvelope<T> {
  success: boolean;
  error?: string | null;
  detail?: string;
  data: T;
}

interface TorBoxRawFile {
  id: number;
  name: string;
  short_name?: string;
  size: number;
  opensubtitles_hash?: string | null;
}

interface TorBoxRawItem {
  id: number;
  name: string;
  hash: string;
  size: number;
  progress: number;
  download_state?: string;
  download_finished?: boolean;
  download_present?: boolean;
  cached?: boolean;
  download_speed?: number;
  upload_speed?: number;
  seeds?: number;
  eta?: number;
  active?: boolean;
  created_at?: string;
  updated_at?: string;
  files?: TorBoxRawFile[];
}

interface TorBoxStreamAudioMeta {
  index: number;
  codec?: string;
  language?: string;
  language_full?: string;
  title?: string;
  default?: boolean;
}

interface TorBoxStreamData {
  hls_url?: string;
  stream_url?: string;
  presigned_token?: string;
  audio_index?: number;
  metadata?: {
    audios?: TorBoxStreamAudioMeta[];
    video?: {
      duration?: number | string | null;
      file_name?: string;
    };
  };
}

interface TorBoxQueuedRecord {
  id: number;
  name?: string;
  hash?: string;
}

interface StoredHlsManifest {
  hlsUrl: string;
}

const MIN_FEATURE_DURATION_SECONDS = 600;
const HLS_MANIFEST_TTL_SECONDS = 4 * 60 * 60;
const LIST_PAGE_SIZE = 1000;

function parseDurationSeconds(raw?: number | string | null): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const val = Number.parseFloat(trimmed);
    return Number.isFinite(val) && val > 0 ? val : null;
  }
  if (!/^\d+(?::\d{2})?:\d{2}(?:\.\d+)?$/.test(trimmed)) return null;
  const seconds = trimmed.split(':').reduce((total, part) => total * 60 + Number(part), 0);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function validateStreamVideo(data: TorBoxStreamData | undefined, isFeatureFilm: boolean) {
  const video = data?.metadata?.video;
  if (hasUnsafeOrNonFeatureTags(video?.file_name)) {
    throw new InvalidVideoSourceError('Selected release contains a promotional or unsupported video file.');
  }
  const duration = parseDurationSeconds(video?.duration);
  if (isFeatureFilm && duration !== null && duration < MIN_FEATURE_DURATION_SECONDS) {
    throw new InvalidVideoSourceError('Selected release is under 10 minutes and appears to be a trailer or teaser clip.');
  }
}

function mapAudioTracks(audios?: TorBoxStreamAudioMeta[]): StreamAudioTrack[] {
  if (!Array.isArray(audios)) return [];
  return audios.map((a, idx) => {
    const language = normalizeTrackLanguage(a.language, a.language_full || a.title);
    return {
      index: idx,
      language,
      label: a.title?.trim() || trackLanguageLabel(language),
      codec: a.codec,
      isDefault: a.default,
      secondary: isSecondaryTrack(a.title ?? ''),
    };
  });
}

/** Pick the first non-commentary track in the viewer's preferred languages, else the original track. */
export function pickPreferredAudioArrayIndex(tracks: StreamAudioTrack[], preferredLanguages: string[]): number {
  const groups = groupTracksByLanguage(tracks);
  for (const language of preferredLanguages) {
    const track = groups.find((group) => group.language === language)?.candidates[0];
    if (track && !track.secondary) return track.index;
  }
  const original = tracks[0];
  return original?.secondary ? (tracks.find((track) => !track.secondary)?.index ?? 0) : 0;
}

function mapItem(raw: TorBoxRawItem, kind: DebridKind): DebridItem {
  const progress = Number(raw.progress || 0);
  const present = raw.download_present ?? Boolean(raw.download_finished || raw.cached || progress >= 1);
  const state = raw.download_state || (present ? 'completed' : 'downloading');
  return {
    id: String(raw.id),
    kind,
    hash: raw.hash || '',
    name: raw.name || 'Unnamed item',
    sizeBytes: Number(raw.size || 0),
    progress,
    state,
    ready: present && !isFailedDownloadState(state),
    downloadSpeed: Number(raw.download_speed || 0),
    uploadSpeed: Number(raw.upload_speed || 0),
    seeds: Number(raw.seeds || 0),
    etaSeconds: typeof raw.eta === 'number' && raw.eta >= 0 ? raw.eta : null,
    active: Boolean(raw.active),
    cached: Boolean(raw.cached),
    createdAt: raw.created_at || new Date().toISOString(),
    updatedAt: raw.updated_at || raw.created_at || new Date().toISOString(),
    files: raw.files?.map((file) => ({
      id: String(file.id), name: file.name || file.short_name || '', size: Number(file.size || 0),
      movieHash: /^[0-9a-f]{16}$/i.test(file.opensubtitles_hash ?? '') ? file.opensubtitles_hash!.toLowerCase() : null,
    })),
  };
}

function listEndpoint(kind: DebridKind) {
  return kind === 'torrent' ? '/v1/api/torrents/mylist' : '/v1/api/usenet/mylist';
}

export class TorBoxProvider implements DebridProvider {
  readonly id = 'torbox' as const;
  readonly label = 'TorBox';
  readonly supportsUsenet = true;
  private readonly apiKey: string;
  private readonly base: string;

  constructor(private readonly env: AppBindings) {
    if (isPlaceholderSecret(env.TORBOX_API_KEY)) throw new Error('TORBOX_API_KEY is not configured');
    this.apiKey = env.TORBOX_API_KEY!.trim();
    this.base = (env.TORBOX_BASE_URL || 'https://api.torbox.app').replace(/\/+$/, '');
  }

  private headers(extra: Record<string, string> = {}) {
    return { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json', ...extra };
  }

  async checkCached(kind: DebridKind, hashes: string[]): Promise<Set<string>> {
    const cached = new Set<string>();
    const unique = Array.from(new Set(hashes.map((h) => h.toLowerCase()))).slice(0, 100);
    if (unique.length === 0) return cached;
    const endpoint = kind === 'torrent' ? '/v1/api/torrents/checkcached' : '/v1/api/usenet/checkcached';
    const url = `${this.base}${endpoint}?hash=${encodeURIComponent(unique.join(','))}&format=object&list_files=false`;
    try {
      const res = await fetch(url, { headers: this.headers(), signal: AbortSignal.timeout(DEBRID_REQUEST_TIMEOUT_MS) });
      if (!res.ok) return cached;
      const json = (await res.json()) as { success?: boolean; data?: Record<string, unknown> | Array<{ hash?: string }> };
      if (!json.success || !json.data) return cached;
      if (Array.isArray(json.data)) {
        for (const item of json.data) if (item.hash) cached.add(item.hash.toLowerCase());
      } else {
        for (const [hash, value] of Object.entries(json.data)) if (value) cached.add(hash.toLowerCase());
      }
    } catch (err) {
      console.error(JSON.stringify({ message: `torbox ${kind} checkcached failed`, error: err instanceof Error ? err.message : String(err) }));
    }
    return cached;
  }

  async cachedFiles(kind: DebridKind, hashes: string[]): Promise<Map<string, DebridFile[]>> {
    const result = new Map<string, DebridFile[]>();
    const unique = Array.from(new Set(hashes.map((h) => h.toLowerCase()))).slice(0, 20);
    if (unique.length === 0) return result;
    const endpoint = kind === 'torrent' ? '/v1/api/torrents/checkcached' : '/v1/api/usenet/checkcached';
    try {
      const res = await fetch(`${this.base}${endpoint}?hash=${encodeURIComponent(unique.join(','))}&format=object&list_files=true`, {
        headers: this.headers(), signal: AbortSignal.timeout(DEBRID_REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) return result;
      const json = (await res.json()) as { success?: boolean; data?: Record<string, { files?: Array<{ name?: string; size?: number }> } | null> };
      for (const [hash, entry] of Object.entries(json.data ?? {})) {
        if (!entry?.files) continue;
        result.set(hash.toLowerCase(), entry.files.map((file, index) => ({ id: String(index), name: file.name ?? '', size: Number(file.size || 0) })));
      }
    } catch {
      // File lists are an optimization; resolution still validates files after adding.
    }
    return result;
  }

  async add(source: StreamSource): Promise<DebridAddResult> {
    const form = new FormData();
    let path: string;
    if (source.sourceType === 'usenet') {
      if (!source.magnetOrLink) throw new Error('Selected Usenet source is missing an NZB link');
      form.set('link', source.magnetOrLink);
      form.set('name', source.title);
      path = '/v1/api/usenet/createusenetdownload';
    } else {
      form.set('magnet', source.magnetOrLink || buildMagnet(source));
      form.set('name', source.title);
      form.set('seed', '1');
      path = '/v1/api/torrents/createtorrent';
    }
    const res = await fetch(`${this.base}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}` },
      signal: AbortSignal.timeout(DEBRID_REQUEST_TIMEOUT_MS),
      body: form,
    });
    const json = (await res.json()) as TorBoxEnvelope<{
      torrent_id?: number;
      usenetdownload_id?: number;
      queued_id?: number;
      id?: number;
      hash?: string;
    }>;
    const createdId = json.data?.torrent_id ?? json.data?.usenetdownload_id ?? json.data?.queued_id ?? json.data?.id;
    if (!res.ok || !json.success || !createdId) {
      const what = source.sourceType === 'usenet' ? 'usenet download' : 'torrent';
      throw new Error(json.detail || json.error || `Failed to create TorBox ${what} (${res.status})`);
    }
    return { id: String(createdId), queued: createdId === json.data?.queued_id, hash: json.data?.hash };
  }

  private async readDownloadLookup<T>(path: string, singleItem = false): Promise<T | null> {
    const res = await fetch(`${this.base}${path}`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(DEBRID_REQUEST_TIMEOUT_MS),
    });
    if (singleItem && res.status === 404) return null;
    if (!res.ok) throw new Error(`TorBox download lookup failed (${res.status}).`);
    const json = (await res.json()) as TorBoxEnvelope<T | null>;
    if (singleItem && json.error === 'ITEM_NOT_FOUND') return null;
    if (!json.success) throw new Error('TorBox could not look up downloads.');
    return json.data;
  }

  async findByHash(kind: DebridKind, hash: string): Promise<DebridItem | null> {
    // Scan the list without file trees (about 14x smaller), then load the one match with its files.
    const items = await this.readDownloadLookup<TorBoxRawItem[]>(`${listEndpoint(kind)}?bypass_cache=true&files=false&limit=${LIST_PAGE_SIZE}`);
    if (!Array.isArray(items)) throw new Error('TorBox did not return a download list.');
    const target = hash.toLowerCase();
    const raw = items.find((d) => d.hash?.toLowerCase() === target);
    if (!raw) return null;
    return (typeof raw.id === 'number' ? await this.fetchById(kind, raw.id).catch(() => null) : null) ?? mapItem(raw, kind);
  }

  private async fetchById(kind: DebridKind, id: number): Promise<DebridItem | null> {
    const data = await this.readDownloadLookup<TorBoxRawItem | TorBoxRawItem[]>(`${listEndpoint(kind)}?id=${id}&bypass_cache=true&files=true`, true);
    if (!data) return null;
    const raw = Array.isArray(data) ? data.find((record) => record.id === id) : data.id === id ? data : undefined;
    return raw ? mapItem(raw, kind) : null;
  }

  private async fetchQueued(kind: DebridKind, id: number): Promise<TorBoxQueuedRecord | null> {
    const data = await this.readDownloadLookup<TorBoxQueuedRecord | TorBoxQueuedRecord[]>(`/v1/api/queued/getqueued?id=${id}&type=${kind}&bypass_cache=true`, true);
    if (!data) return null;
    return Array.isArray(data) ? (data.find((record) => record.id === id) ?? null) : data.id === id ? data : null;
  }

  async getById(kind: DebridKind, id: string, hint: DebridLookupHint = {}): Promise<DebridItem | null> {
    const numericId = Number.parseInt(id, 10);
    if (!Number.isInteger(numericId) || numericId <= 0) return null;
    const sameHash = (hash?: string) => !hint.hash || hash?.toLowerCase() === hint.hash.toLowerCase();

    // Queue IDs and download IDs are separate number spaces in TorBox.
    let record = hint.queued ? null : await this.fetchById(kind, numericId);
    if (record && !sameHash(record.hash)) record = null;
    if (record) return record;

    const queued = await this.fetchQueued(kind, numericId);
    if (queued && sameHash(queued.hash)) {
      const now = new Date().toISOString();
      return {
        id, kind, hash: queued.hash || '', name: queued.name || 'Queued download', sizeBytes: 0, progress: 0,
        state: 'queued', ready: false, queued: true, downloadSpeed: 0, uploadSpeed: 0, seeds: 0,
        etaSeconds: null, active: false, cached: false, createdAt: now, updatedAt: now,
      };
    }
    return hint.hash ? this.findByHash(kind, hint.hash) : null;
  }

  private async createStream(params: { itemId: string; fileId: string; kind: DebridKind; audioIndex?: number }) {
    const url = new URL(`${this.base}/v1/api/stream/createstream`);
    url.searchParams.set('id', params.itemId);
    url.searchParams.set('file_id', params.fileId);
    url.searchParams.set('type', params.kind);
    url.searchParams.set('scrobbling_enabled', 'false');
    if (params.audioIndex !== undefined) url.searchParams.set('chosen_audio_index', String(params.audioIndex));
    // createstream probes the file (audio/subtitle tracks) before answering, which can take well over
    // the usual request timeout on large packs; timing out here silently drops audio switching.
    const res = await fetch(url.toString(), { headers: this.headers(), signal: AbortSignal.timeout(CREATESTREAM_TIMEOUT_MS) });
    if (!res.ok) return null;
    return (await res.json()) as TorBoxEnvelope<TorBoxStreamData>;
  }

  /** createstream with one retry, so a single slow probe does not demote playback to a direct link without audio choices. */
  private async createStreamWithRetry(params: { itemId: string; fileId: string; kind: DebridKind; audioIndex?: number }) {
    try {
      const first = await this.createStream(params);
      if (first?.success) return first;
    } catch (err) {
      console.warn(JSON.stringify({ message: 'torbox createstream attempt failed; retrying', error: err instanceof Error ? err.message : String(err) }));
    }
    return this.createStream(params);
  }

  /**
   * Prefer TorBox HLS transcoding so any browser can play the file; the private `.m3u8` is
   * proxied through a short-lived Worker handle so the API key never reaches the client.
   * Falls back to a direct CDN link when HLS is unavailable.
   */
  async getPlayback(item: DebridItem, fileId: string, options: DebridPlaybackOptions): Promise<DebridPlayback> {
    const isFeatureFilm = !options.isTv && (options.runtimeMinutes == null || options.runtimeMinutes >= 45);
    const preferred = options.preferredAudioLanguages?.length ? options.preferredAudioLanguages : ['en'];
    if (!options.directPlayback) try {
      let created = await this.createStreamWithRetry({ itemId: item.id, fileId, kind: item.kind, audioIndex: options.preferredAudioIndex });
      validateStreamVideo(created?.data, isFeatureFilm);
      const audioTracks = mapAudioTracks(created?.data?.metadata?.audios);
      let selectedAudioIndex = created?.data?.audio_index ?? options.preferredAudioIndex ?? 0;

      if (options.preferredAudioIndex === undefined && created?.success && audioTracks.length > 1) {
        const target = pickPreferredAudioArrayIndex(audioTracks, preferred);
        if (target !== selectedAudioIndex) {
          // A failed switch keeps the stream we already have (and its track list) instead of falling back to direct.
          const switched = await this.createStream({ itemId: item.id, fileId, kind: item.kind, audioIndex: target }).catch(() => null);
          if (switched?.success) {
            validateStreamVideo(switched.data, isFeatureFilm);
            created = switched;
            selectedAudioIndex = switched.data?.audio_index ?? target;
          }
        }
      }

      if (created?.success && created.data) {
        let rawHlsUrl = created.data.hls_url || created.data.stream_url || null;
        if (!rawHlsUrl && created.data.presigned_token) {
          const dataUrl = new URL(`${this.base}/v1/api/stream/getstreamdata`);
          dataUrl.searchParams.set('token', this.apiKey);
          dataUrl.searchParams.set('presigned_token', created.data.presigned_token);
          if (selectedAudioIndex > 0) dataUrl.searchParams.set('chosen_audio_index', String(selectedAudioIndex));
          const dataRes = await fetch(dataUrl.toString(), {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(DEBRID_REQUEST_TIMEOUT_MS),
          });
          if (dataRes.ok) {
            const dataJson = (await dataRes.json()) as TorBoxEnvelope<TorBoxStreamData>;
            if (dataJson.success) {
              validateStreamVideo(dataJson.data, isFeatureFilm);
              rawHlsUrl = dataJson.data?.hls_url || dataJson.data?.stream_url || null;
            }
          }
        }
        if (rawHlsUrl) {
          const url = rawHlsUrl.includes(this.apiKey) ? await storeHlsManifestHandle(this.env.CACHE, rawHlsUrl) : rawHlsUrl;
          return { url, format: 'hls', audioTracks, selectedAudioIndex };
        }
      }
    } catch (err) {
      if (err instanceof InvalidVideoSourceError) throw err;
      console.error(JSON.stringify({
        message: 'torbox hls createstream/getstreamdata failed; falling back to direct requestdl',
        error: err instanceof Error ? err.message : String(err),
      }));
    }

    const dlUrl = new URL(`${this.base}${item.kind === 'torrent' ? '/v1/api/torrents/requestdl' : '/v1/api/usenet/requestdl'}`);
    dlUrl.searchParams.set('token', this.apiKey);
    dlUrl.searchParams.set(item.kind === 'torrent' ? 'torrent_id' : 'usenet_id', item.id);
    dlUrl.searchParams.set('file_id', fileId);
    if (options.clientIp) dlUrl.searchParams.set('user_ip', options.clientIp);
    const dlRes = await fetch(dlUrl.toString(), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(DEBRID_REQUEST_TIMEOUT_MS) });
    const dlJson = (await dlRes.json()) as TorBoxEnvelope<string>;
    if (!dlRes.ok || !dlJson.success || typeof dlJson.data !== 'string' || !dlJson.data.startsWith('http')) {
      throw new Error(dlJson.detail || dlJson.error || `TorBox requestdl failed (${dlRes.status})`);
    }
    // TorBox download links can carry the API key; relay those through the Worker instead of exposing them.
    const url = dlJson.data.includes(this.apiKey) ? await storeDirectHandle(this.env.CACHE, dlJson.data) : dlJson.data;
    return { url, format: 'direct', audioTracks: [], selectedAudioIndex: 0 };
  }

  private async listKind(kind: DebridKind): Promise<DebridItem[]> {
    // Account-wide listings (admin stats, cleanup) never need per-file trees.
    const res = await fetch(`${this.base}${listEndpoint(kind)}?bypass_cache=true&files=false&limit=${LIST_PAGE_SIZE}`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(DEBRID_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`TorBox ${listEndpoint(kind)} failed with HTTP ${res.status}`);
    const json = (await res.json()) as TorBoxEnvelope<TorBoxRawItem[] | null>;
    if (!json.success || !Array.isArray(json.data)) return [];
    return json.data.map((raw) => mapItem(raw, kind));
  }

  async list(): Promise<DebridItem[]> {
    const [torrents, usenet] = await Promise.all([this.listKind('torrent'), this.listKind('usenet')]);
    return [...torrents, ...usenet];
  }

  async remove(kind: DebridKind, id: string): Promise<void> {
    const numericId = Number.parseInt(id, 10);
    const path = kind === 'torrent' ? '/v1/api/torrents/controltorrent' : '/v1/api/usenet/controlusenetdownload';
    const body = kind === 'torrent' ? { torrent_id: numericId, operation: 'delete' } : { usenet_id: numericId, operation: 'delete' };
    const res = await fetch(`${this.base}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(DEBRID_REQUEST_TIMEOUT_MS),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`TorBox delete failed (${res.status})`);
    const payload = (await res.json()) as TorBoxEnvelope<unknown>;
    if (!payload.success) throw new Error(payload.detail || payload.error || 'TorBox rejected delete operation');
  }
}

const DIRECT_HANDLE_TTL_SECONDS = 6 * 60 * 60;

/**
 * A relay handle derived from the upstream URL, so resolving the same file again (retries, audio
 * switches, reopening a title) reuses one KV entry instead of writing a new one each time; the free
 * plan allows 1,000 KV writes a day. The entry is rewritten once it is past half its lifetime, so a
 * reused handle never expires mid-stream. The handle is a hash: it reveals nothing about the URL.
 */
async function stableHandle(cache: KVNamespace, prefix: string, upstream: string, value: string, ttlSeconds: number): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${prefix}${upstream}`)));
  const hex = Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const handle = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  const key = `${prefix}${handle}`;
  const existing = await cache.getWithMetadata<{ at?: number }>(key).catch(() => null);
  const writtenAt = existing?.value ? existing.metadata?.at : undefined;
  if (!writtenAt || Date.now() - writtenAt > (ttlSeconds * 1000) / 2) {
    await cache.put(key, value, { expirationTtl: ttlSeconds, metadata: { at: Date.now() } });
  }
  return handle;
}

async function storeDirectHandle(cache: KVNamespace, rawUrl: string): Promise<string> {
  const handle = await stableHandle(cache, 'direct:', rawUrl, rawUrl, DIRECT_HANDLE_TTL_SECONDS);
  return `/api/stream/direct/${handle}`;
}

/** The upstream download URL behind a relay handle (it may contain the API key, so it never leaves the Worker). */
async function resolveDirectHandle(cache: KVNamespace, handle: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/i.test(handle)) return null;
  return cache.get(`direct:${handle}`);
}

export async function proxyDirectDownload(env: AppBindings, handle: string, range?: string) {
  const upstreamUrl = await resolveDirectHandle(env.CACHE, handle);
  if (!upstreamUrl) return Response.json({ error: 'This stream session expired. Start playback again.', code: 'NOT_FOUND' }, { status: 404 });
  const headers = new Headers();
  if (range && /^bytes=\d*-\d*$/.test(range)) headers.set('Range', range);
  const upstream = await fetch(upstreamUrl, { headers, redirect: 'follow' });
  if (!upstream.ok && upstream.status !== 416) {
    return Response.json({ error: `The debrid service couldn't serve this file (${upstream.status}).`, code: 'DEBRID_UNAVAILABLE' }, { status: 502 });
  }
  const out = new Headers({ 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' });
  for (const name of ['Content-Type', 'Content-Length', 'Content-Range', 'Last-Modified', 'ETag']) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

async function storeHlsManifestHandle(cache: KVNamespace, rawHlsUrl: string): Promise<string> {
  const payload: StoredHlsManifest = { hlsUrl: rawHlsUrl };
  const manifestId = await stableHandle(cache, 'hls:manifest:', rawHlsUrl, JSON.stringify(payload), HLS_MANIFEST_TTL_SECONDS);
  return `/api/stream/hls/${manifestId}/playlist.m3u8`;
}

/**
 * Fetch the small HLS playlist server-side and rewrite relative segment references to absolute
 * CDN URLs, so video bytes never pass through the Worker and the API key never leaves it.
 */
async function fetchAndRewriteHlsManifest(env: AppBindings, manifestId: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/i.test(manifestId)) return null;
  const stored = await env.CACHE.get<StoredHlsManifest>(`hls:manifest:${manifestId}`, 'json');
  if (!stored?.hlsUrl) return null;

  const upstream = await fetch(stored.hlsUrl, { headers: { Accept: 'application/vnd.apple.mpegurl, */*' } });
  if (!upstream.ok) throw new Error(`Upstream HLS playlist failed (${upstream.status})`);

  const apiKey = env.TORBOX_API_KEY?.trim() || '';
  return rewriteHlsUris(await upstream.text(), (uri) => {
    const url = new URL(uri, upstream.url || stored.hlsUrl);
    for (const [name, value] of [...url.searchParams]) {
      if (apiKey && value.includes(apiKey)) url.searchParams.delete(name, value);
    }
    if (apiKey && decodeURIComponent(url.href).includes(apiKey)) {
      throw new Error('The upstream playlist includes a private URL.');
    }
    return url.href;
  });
}

export async function proxyHlsManifest(env: AppBindings, manifestId: string) {
  try {
    const playlist = await fetchAndRewriteHlsManifest(env, manifestId);
    if (playlist) {
      return new Response(playlist, { headers: {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'no-store',
      } });
    }
    return Response.json({ error: 'HLS stream session expired.', code: 'NOT_FOUND' }, { status: 404 });
  } catch {
    return Response.json({ error: 'Failed to load HLS manifest.', code: 'HLS_MANIFEST_ERROR' }, { status: 502 });
  }
}
