import {
  liveMinHeight,
  type LiveAddon, type LiveChannel, type LiveCheckStatus, type LiveRow, type LiveStream, type LiveStreamFormat,
  type PlaybackPreferences,
} from '@arrflix/shared';
import type { AppBindings } from '../types';
import { getEdgeCache, setEdgeCache } from './edgeCache';

/**
 * Live TV through Stremio-compatible addons: any addon that publishes `tv` catalogs (Pluto TV,
 * IPTV/M3U bridges, Xtream bridges, MediaFusion's live TV…) becomes a source of channels.
 *
 * USA TV Next is the default source (see wrangler.jsonc LIVE_TV_ADDONS).
 *
 * Addons answer `/manifest.json`, `/catalog/tv/{id}.json` (optionally with `/genre=…` or
 * `/search=…` extras) and `/stream/tv/{id}.json`. Streams are live HLS or MPEG-TS URLs, sometimes
 * with request headers in `behaviorHints.proxyHeaders.request`.
 */

const ADDON_TIMEOUT_MS = 8000;
const MANIFEST_TTL_SECONDS = 6 * 60 * 60;
const CATALOG_TTL_SECONDS = 15 * 60;
const HOME_ROW_LIMIT = 60;
const MAX_ROWS = 12;
const RELAY_TOKEN_TTL_SECONDS = 6 * 60 * 60;
const RELAY_SECRET_KEY = 'live:relay-secret:v1';
const STREAM_LIST_TTL_SECONDS = 30 * 60;
const PROBE_TIMEOUT_MS = 4000;
const PROBE_MAX_BYTES = 128 * 1024;
const QUALITY_TTL_SECONDS = 24 * 60 * 60;
const DEAD_TTL_SECONDS = 2 * 60 * 60;
const RESOLVE_PROBE_BUDGET = 30;
const CHECK_PROBE_BUDGET = 36;
const MAX_STREAMS = 40;
const BROWSER_UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
const encoder = new TextEncoder();

interface ManifestCatalog {
  type: string;
  id: string;
  name?: string;
  extra?: Array<{ name: string; isRequired?: boolean; options?: string[] }>;
  extraRequired?: string[];
  extraSupported?: string[];
}

interface AddonManifest {
  id?: string;
  name?: string;
  types?: string[];
  resources?: Array<string | { name: string; types?: string[] }>;
  catalogs?: ManifestCatalog[];
}

interface MetaPreview {
  id?: string;
  type?: string;
  name?: string;
  poster?: string;
  logo?: string;
  background?: string;
  genres?: string[];
  genre?: string[];
  description?: string;
}

interface AddonStream {
  url?: string;
  title?: string;
  name?: string;
  description?: string;
  behaviorHints?: {
    notWebReady?: boolean;
    proxyHeaders?: { request?: Record<string, string> };
  };
}

interface AddonRow {
  id: string;
  manifest_url: string;
  name: string;
  enabled: number;
}

export class LiveError extends Error {
  constructor(message: string, public status: 400 | 404 | 502 = 502) {
    super(message);
  }
}

/** `https://host/path/manifest.json` → `https://host/path`. */
export function addonBase(manifestUrl: string): string {
  return manifestUrl.trim().replace(/\/manifest\.json(?:\?.*)?$/i, '').replace(/\/+$/, '');
}

export function normalizeManifestUrl(input: string): string | null {
  const trimmed = input.trim().replace(/^stremio:\/\//i, 'https://');
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const base = addonBase(url.toString());
    return `${base}/manifest.json`;
  } catch {
    return null;
  }
}

async function shortHash(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  return Array.from(digest.slice(0, 4), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Addons added in the admin dashboard plus any listed in LIVE_TV_ADDONS (comma or newline separated). */
export async function listLiveAddons(env: AppBindings, includeDisabled = false): Promise<LiveAddon[]> {
  const rows = await env.DB.prepare('SELECT id, manifest_url, name, enabled FROM live_addons ORDER BY position, created_at')
    .all<AddonRow>().then((result) => result.results ?? []).catch(() => [] as AddonRow[]);
  const addons: LiveAddon[] = rows
    .filter((row) => includeDisabled || row.enabled === 1)
    .map((row) => ({ id: row.id, name: row.name, manifestUrl: row.manifest_url, enabled: row.enabled === 1, builtIn: false }));
  for (const entry of (env.LIVE_TV_ADDONS ?? '').split(/[\s,]+/)) {
    const manifestUrl = entry ? normalizeManifestUrl(entry) : null;
    if (!manifestUrl || addons.some((addon) => addon.manifestUrl === manifestUrl)) continue;
    addons.push({ id: `e${await shortHash(manifestUrl)}`, name: new URL(manifestUrl).hostname, manifestUrl, enabled: true, builtIn: true });
  }
  return addons;
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'Arrflix/1.0' },
    signal: AbortSignal.timeout(ADDON_TIMEOUT_MS),
  });
  if (!res.ok) throw new LiveError(`The addon answered ${res.status}.`);
  return await res.json() as T;
}

export async function fetchManifest(manifestUrl: string, ctx?: ExecutionContext): Promise<AddonManifest> {
  const key = `live:manifest:v1:${manifestUrl}`;
  const cached = await getEdgeCache<AddonManifest>(key);
  if (cached) return cached;
  const manifest = await fetchJson<AddonManifest>(manifestUrl);
  await setEdgeCache(key, manifest, MANIFEST_TTL_SECONDS, ctx);
  return manifest;
}

function tvCatalogs(manifest: AddonManifest): ManifestCatalog[] {
  return (manifest.catalogs ?? []).filter((catalog) => catalog.type === 'tv' && catalog.id);
}

/** Whether a catalog can be listed without arguments (no required `search`/`genre`). */
function listable(catalog: ManifestCatalog): boolean {
  const required = new Set([
    ...(catalog.extraRequired ?? []),
    ...(catalog.extra ?? []).filter((extra) => extra.isRequired).map((extra) => extra.name),
  ]);
  return required.size === 0;
}

function supportsExtra(catalog: ManifestCatalog, name: string): boolean {
  return Boolean(catalog.extra?.some((extra) => extra.name === name) || catalog.extraSupported?.includes(name));
}

function genreOptions(catalog: ManifestCatalog): string[] {
  return (catalog.extra?.find((extra) => extra.name === 'genre')?.options ?? []).filter((option) => typeof option === 'string').slice(0, 60);
}

/** A manifest that offers live TV: `tv` catalogs and a stream resource for `tv`. */
export function isLiveManifest(manifest: AddonManifest): boolean {
  const streamsTv = (manifest.resources ?? []).some((resource) => typeof resource === 'string'
    ? resource === 'stream' && (manifest.types ?? []).includes('tv')
    : resource.name === 'stream' && (resource.types ?? manifest.types ?? []).includes('tv'));
  return tvCatalogs(manifest).length > 0 && streamsTv;
}

function imageUrl(value?: string): string | null {
  return value && /^https?:\/\//i.test(value) ? value : null;
}

function toChannel(addonId: string, meta: MetaPreview): LiveChannel | null {
  if (!meta.id || !meta.name) return null;
  return {
    id: `${addonId}:${meta.id}`,
    addonId,
    name: meta.name.trim(),
    logo: imageUrl(meta.logo),
    poster: imageUrl(meta.poster),
    background: imageUrl(meta.background),
    genres: (meta.genres ?? meta.genre ?? []).filter((genre) => typeof genre === 'string').slice(0, 6),
    description: meta.description?.trim() || null,
  };
}

function catalogUrl(base: string, catalogId: string, extra?: { genre?: string; search?: string; skip?: number }) {
  const parts: string[] = [];
  if (extra?.genre) parts.push(`genre=${encodeURIComponent(extra.genre)}`);
  if (extra?.search) parts.push(`search=${encodeURIComponent(extra.search)}`);
  if (extra?.skip) parts.push(`skip=${extra.skip}`);
  return `${base}/catalog/tv/${encodeURIComponent(catalogId)}${parts.length ? `/${parts.join('&')}` : ''}.json`;
}

async function fetchCatalog(addon: LiveAddon, catalogId: string, extra: { genre?: string; search?: string } | undefined, ctx?: ExecutionContext): Promise<LiveChannel[]> {
  const url = catalogUrl(addonBase(addon.manifestUrl), catalogId, extra);
  const key = `live:catalog:v1:${url}`;
  const cached = await getEdgeCache<LiveChannel[]>(key);
  if (cached) return cached;
  const payload = await fetchJson<{ metas?: MetaPreview[] }>(url);
  const seen = new Set<string>();
  const channels = (payload.metas ?? []).flatMap((meta) => {
    const channel = toChannel(addon.id, meta);
    if (!channel || seen.has(channel.id)) return [];
    seen.add(channel.id);
    return [channel];
  });
  await setEdgeCache(key, channels, extra?.search ? 5 * 60 : CATALOG_TTL_SECONDS, ctx);
  return channels;
}

// ---------------------------------------------------------------------------------------------
// Profile preferences: language, hidden categories, and minimum quality.

const SPANISH = /\b(latino|spanish|español|espanol|hispan[a-z]*|en español|telemundo|univision|unimás|unimas|galavisi[oó]n|estrella tv|azteca|cine latino)\b/i;

export function isSpanishChannel(channel: Pick<LiveChannel, 'name' | 'genres'>): boolean {
  return SPANISH.test(channel.name) || channel.genres.some((genre) => SPANISH.test(genre));
}

interface ChannelQuality { best: number; complete: boolean; checkedAt: number }

function qualityStatus(summary: ChannelQuality | undefined, minHeight: number): LiveCheckStatus {
  if (!summary || summary.checkedAt < Date.now() / 1000 - QUALITY_TTL_SECONDS) return 'unknown';
  const ok = minHeight > 0 ? summary.best >= minHeight : summary.best >= 0;
  if (ok) return 'ok';
  return summary.complete ? 'below' : 'unknown';
}

async function loadQuality(env: AppBindings, addonIds: string[]): Promise<Map<string, ChannelQuality>> {
  const map = new Map<string, ChannelQuality>();
  if (!addonIds.length) return map;
  const rows = await env.DB.prepare(`SELECT channel_id, best_height, complete, checked_at FROM live_channel_quality WHERE addon_id IN (${addonIds.map(() => '?').join(',')})`)
    .bind(...addonIds.slice(0, 50))
    .all<{ channel_id: string; best_height: number; complete: number; checked_at: number }>()
    .then((result) => result.results ?? []).catch(() => []);
  for (const row of rows) map.set(row.channel_id, { best: row.best_height, complete: row.complete === 1, checkedAt: row.checked_at });
  return map;
}

/** Drop channels the profile doesn't want (language, hidden categories, too low quality) and tag the rest. */
export function applyLivePreferences(channels: LiveChannel[], prefs: PlaybackPreferences, quality: Map<string, ChannelQuality>): LiveChannel[] {
  const hidden = new Set(prefs.liveHiddenGenres.map((genre) => genre.toLowerCase()));
  const minHeight = liveMinHeight(prefs.liveMinQuality);
  return channels.flatMap((channel) => {
    if (prefs.liveLanguage !== 'all' && isSpanishChannel(channel) !== (prefs.liveLanguage === 'es')) return [];
    if (channel.genres.length && channel.genres.every((genre) => hidden.has(genre.toLowerCase()))) return [];
    const summary = quality.get(channel.id);
    if (qualityStatus(summary, minHeight) === 'below') return [];
    return [{ ...channel, quality: summary && summary.best > 0 ? summary.best : null }];
  });
}

/**
 * Rows for the Live TV home: one per listable `tv` catalog, split into one row per category
 * when the addon offers categories (USA TV Next lists all its channels in one catalog).
 */
export async function liveHome(env: AppBindings, prefs: PlaybackPreferences, ctx?: ExecutionContext): Promise<{ configured: boolean; rows: LiveRow[]; genres: string[] }> {
  const addons = await listLiveAddons(env);
  if (!addons.length) return { configured: false, rows: [], genres: [] };
  const manifests = await Promise.all(addons.map((addon) => fetchManifest(addon.manifestUrl, ctx).catch(() => null)));
  const wanted = addons.flatMap((addon, index) => (manifests[index] ? tvCatalogs(manifests[index]!) : [])
    .filter(listable)
    .map((catalog) => ({ addon, catalog, addonName: manifests[index]!.name?.trim() || addon.name })))
    .slice(0, MAX_ROWS);
  const [lists, quality] = await Promise.all([
    Promise.all(wanted.map(({ addon, catalog }) => fetchCatalog(addon, catalog.id, undefined, ctx).catch(() => []))),
    loadQuality(env, addons.map((addon) => addon.id)),
  ]);
  const hidden = new Set(prefs.liveHiddenGenres.map((genre) => genre.toLowerCase()));
  const allGenres = new Set<string>();
  const rows: LiveRow[] = [];
  wanted.forEach(({ addon, catalog, addonName }, index) => {
    const id = `${addon.id}:${catalog.id}`;
    const title = catalog.name?.trim() || addonName;
    const genres = genreOptions(catalog);
    const raw = lists[index]!;
    for (const genre of genres.length ? genres : raw.flatMap((channel) => channel.genres)) allGenres.add(genre);
    const channels = applyLivePreferences(raw, prefs, quality);
    const tagged = genres.length > 0 && raw.some((channel) => channel.genres.length > 0);
    if (!tagged) {
      rows.push({ id, title, addonName, channels: channels.slice(0, HOME_ROW_LIMIT), total: channels.length, genres });
      return;
    }
    for (const genre of genres) {
      if (hidden.has(genre.toLowerCase())) continue;
      const inGenre = channels.filter((channel) => channel.genres.some((value) => value.toLowerCase() === genre.toLowerCase()));
      rows.push({ id, title: genre, addonName, channels: inGenre.slice(0, HOME_ROW_LIMIT), total: inGenre.length, genres, genre });
    }
  });
  return { configured: true, rows: rows.filter((row) => row.channels.length > 0).slice(0, 24), genres: [...allGenres].slice(0, 60) };
}

function splitId(id: string): [string, string] {
  const at = id.indexOf(':');
  if (at <= 0) throw new LiveError('Unknown channel.', 404);
  return [id.slice(0, at), id.slice(at + 1)];
}

async function addonById(env: AppBindings, addonId: string): Promise<LiveAddon> {
  const addon = (await listLiveAddons(env)).find((entry) => entry.id === addonId);
  if (!addon) throw new LiveError('That live TV source is no longer available.', 404);
  return addon;
}

/** A whole catalog (optionally one genre), for the "view all" grid. */
export async function liveCatalog(env: AppBindings, rowId: string, genre: string | undefined, prefs: PlaybackPreferences, ctx?: ExecutionContext): Promise<LiveRow> {
  const [addonId, catalogId] = splitId(rowId);
  const addon = await addonById(env, addonId);
  const manifest = await fetchManifest(addon.manifestUrl, ctx);
  const catalog = tvCatalogs(manifest).find((entry) => entry.id === catalogId);
  if (!catalog) throw new LiveError('That channel list is no longer available.', 404);
  const [raw, quality] = await Promise.all([
    fetchCatalog(addon, catalog.id, genre && supportsExtra(catalog, 'genre') ? { genre } : undefined, ctx),
    loadQuality(env, [addon.id]),
  ]);
  const channels = applyLivePreferences(raw, prefs, quality);
  const addonName = manifest.name?.trim() || addon.name;
  return { id: rowId, title: catalog.name?.trim() || addonName, addonName, channels, total: channels.length, genres: genreOptions(catalog) };
}

/** Channel search across every searchable `tv` catalog, falling back to name matching. */
export async function liveSearch(env: AppBindings, query: string, prefs: PlaybackPreferences, ctx?: ExecutionContext): Promise<LiveChannel[]> {
  const q = query.trim().slice(0, 80);
  if (!q) return [];
  const addons = await listLiveAddons(env);
  const results = await Promise.all(addons.map(async (addon) => {
    const manifest = await fetchManifest(addon.manifestUrl, ctx).catch(() => null);
    if (!manifest) return [];
    const catalogs = tvCatalogs(manifest);
    const searchable = catalogs.filter((catalog) => supportsExtra(catalog, 'search'));
    if (searchable.length) {
      const lists = await Promise.all(searchable.slice(0, 3).map((catalog) => fetchCatalog(addon, catalog.id, { search: q }, ctx).catch(() => [])));
      return lists.flat();
    }
    const needle = q.toLowerCase();
    const lists = await Promise.all(catalogs.filter(listable).slice(0, 4).map((catalog) => fetchCatalog(addon, catalog.id, undefined, ctx).catch(() => [])));
    return lists.flat().filter((channel) => channel.name.toLowerCase().includes(needle));
  }));
  const seen = new Set<string>();
  const unique = results.flat().filter((channel) => (seen.has(channel.id) ? false : (seen.add(channel.id), true)));
  return applyLivePreferences(unique, prefs, await loadQuality(env, addons.map((addon) => addon.id))).slice(0, 120);
}

export function streamFormat(url: string): LiveStreamFormat {
  let path = url.toLowerCase();
  try {
    path = new URL(url).pathname.toLowerCase();
  } catch {
    // Keep the raw string.
  }
  if (path.endsWith('.m3u8') || path.endsWith('.m3u') || /m3u8|mpegurl/i.test(url)) return 'hls';
  if (/\.(mp4|mkv|webm|mov)$/.test(path)) return 'direct';
  return 'mpegts';
}

// ---------------------------------------------------------------------------------------------
// Quality: addons' labels ("FHD", "SD"…) are often wrong, so each stream's HLS playlist is read
// and its best variant's RESOLUTION recorded. Results are kept for a day.

/** Height class of a WxH resolution: 1920x800 (cropped film) counts as 1080p. */
export function heightClass(width: number, height: number): number {
  const effective = Math.max(height, Math.round((width * 9) / 16));
  if (effective >= 2000) return 2160;
  if (effective >= 1000) return 1080;
  if (effective >= 680) return 720;
  return effective;
}

const VIDEO_CODEC = /^(avc[13]|hvc1|hev1|vp0?9|av01|dvh[e1])/i;

export interface StreamProbe {
  /** >0 measured best variant height, 0 unknown, -1 not answering, -2 audio only. */
  height: number;
  /** Video codec of the best variant, when the playlist states it. */
  codec: string | null;
}

/** Best variant of a playlist: its height class and video codec. */
export function playlistInfo(text: string): StreamProbe {
  if (!text.trimStart().startsWith('#EXTM3U')) return { height: 0, codec: null };
  const variants = text.split(/\r?\n/).filter((line) => line.startsWith('#EXT-X-STREAM-INF'));
  let best = 0;
  let codec: string | null = null;
  let audioOnly = variants.length > 0;
  for (const line of variants) {
    const resolution = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
    const height = resolution ? heightClass(Number(resolution[1]), Number(resolution[2])) : 0;
    const video = (/CODECS="([^"]*)"/i.exec(line)?.[1] ?? '').split(',').map((part) => part.trim()).find((part) => VIDEO_CODEC.test(part)) ?? null;
    if (!/CODECS="/i.test(line) || video) audioOnly = false;
    // Highest resolution wins; at the same height prefer H.264, which every player decodes.
    if (height > best || (height === best && video && (!codec || (/^avc/i.test(video) && !/^avc/i.test(codec))))) {
      best = Math.max(best, height);
      codec = video ?? codec;
    }
  }
  return { height: best > 0 ? best : audioOnly ? -2 : 0, codec };
}

/** Best variant height in a playlist: >0 measured, 0 unknown, -2 audio only. */
export function playlistHeight(text: string): number {
  return playlistInfo(text).height;
}

async function readLimited(res: Response, limit: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(all.slice(0, limit));
}

export async function probeStream(url: string, headers?: Record<string, string>): Promise<StreamProbe> {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': BROWSER_UA, ...(headers ?? {}) }, redirect: 'follow', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!res.ok) {
      res.body?.cancel().catch(() => undefined);
      return { height: -1, codec: null };
    }
    return playlistInfo(await readLimited(res, PROBE_MAX_BYTES));
  } catch {
    return { height: -1, codec: null };
  }
}

async function urlHash(url: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(url)));
  return Array.from(digest.slice(0, 12), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface UsableStream { url: string; headers?: Record<string, string>; name?: string; title?: string; description?: string }

/** The channel's playable streams (audio-only entries dropped), cached briefly. */
async function fetchStreamList(addon: LiveAddon, metaId: string, ctx?: ExecutionContext): Promise<UsableStream[]> {
  const url = `${addonBase(addon.manifestUrl)}/stream/tv/${encodeURIComponent(metaId)}.json`;
  const key = `live:streams:v1:${url}`;
  const cached = await getEdgeCache<UsableStream[]>(key);
  if (cached) return cached;
  const payload = await fetchJson<{ streams?: AddonStream[] }>(url);
  const streams = (payload.streams ?? [])
    .filter((stream) => typeof stream.url === 'string' && /^https?:\/\//i.test(stream.url) && !/^audio$/i.test(stream.name?.trim() ?? ''))
    .slice(0, MAX_STREAMS)
    .map((stream): UsableStream => ({
      url: stream.url!,
      headers: sanitizeHeaders(stream.behaviorHints?.proxyHeaders?.request),
      name: stream.name,
      title: stream.title,
      description: stream.description,
    }));
  await setEdgeCache(key, streams, STREAM_LIST_TTL_SECONDS, ctx);
  return streams;
}

/**
 * Measured heights for `streams` (null where the budget ran out). Fresh results come from D1;
 * the rest are probed, in order, until `budget` probes are spent or `enough` says to stop.
 */
async function measureStreams(env: AppBindings, streams: UsableStream[], budget: { left: number }, enough?: (height: number) => boolean): Promise<Array<StreamProbe | null>> {
  const hashes = await Promise.all(streams.map((stream) => urlHash(stream.url)));
  const now = Math.floor(Date.now() / 1000);
  const known = new Map<string, StreamProbe>();
  if (hashes.length) {
    const rows = await env.DB.prepare(`SELECT url_hash, height, video_codec, checked_at FROM live_stream_quality WHERE url_hash IN (${hashes.map(() => '?').join(',')})`)
      .bind(...hashes).all<{ url_hash: string; height: number; video_codec: string | null; checked_at: number }>()
      .then((result) => result.results ?? []).catch(() => []);
    for (const row of rows) {
      const ttl = row.height === -1 ? DEAD_TTL_SECONDS : QUALITY_TTL_SECONDS;
      if (row.checked_at > now - ttl) known.set(row.url_hash, { height: row.height, codec: row.video_codec });
    }
  }
  const probes: Array<StreamProbe | null> = hashes.map((hash) => known.get(hash) ?? null);
  if (enough && probes.some((probe) => probe !== null && enough(probe.height))) return probes;
  const pending = probes.flatMap((probe, index) => (probe === null ? [index] : []));
  const writes: D1PreparedStatement[] = [];
  // Probe in small parallel waves so an early hit can stop the rest.
  for (let start = 0; start < pending.length && budget.left > 0;) {
    const wave = pending.slice(start, start + Math.min(6, budget.left));
    start += wave.length;
    budget.left -= wave.length;
    const results = await Promise.all(wave.map((index) => probeStream(streams[index]!.url, streams[index]!.headers)));
    wave.forEach((index, i) => {
      probes[index] = results[i]!;
      writes.push(env.DB.prepare('INSERT OR REPLACE INTO live_stream_quality (url_hash, height, video_codec, checked_at) VALUES (?, ?, ?, ?)')
        .bind(hashes[index]!, results[i]!.height, results[i]!.codec, now));
    });
    if (enough && results.some((probe) => enough(probe.height))) break;
  }
  if (writes.length) await env.DB.batch(writes).catch(() => undefined);
  return probes;
}

async function saveChannelQuality(env: AppBindings, addonId: string, channelId: string, probes: Array<StreamProbe | null>): Promise<ChannelQuality> {
  const measured = probes.flatMap((probe) => (probe ? [probe.height] : []));
  const summary: ChannelQuality = {
    best: measured.length ? Math.max(...measured) : -1,
    complete: measured.length === probes.length,
    checkedAt: Math.floor(Date.now() / 1000),
  };
  await env.DB.prepare('INSERT OR REPLACE INTO live_channel_quality (channel_id, addon_id, best_height, complete, checked_at) VALUES (?, ?, ?, ?, ?)')
    .bind(channelId, addonId, summary.best, summary.complete ? 1 : 0, summary.checkedAt).run().catch(() => undefined);
  return summary;
}

/** Check channels against the profile's minimum quality (shared probe budget per request). */
export async function liveCheck(env: AppBindings, channelIds: string[], prefs: PlaybackPreferences, ctx?: ExecutionContext): Promise<Record<string, { status: LiveCheckStatus; quality: number | null }>> {
  const minHeight = liveMinHeight(prefs.liveMinQuality);
  const enough = (height: number) => (minHeight > 0 ? height >= minHeight : height >= 0);
  const addons = await listLiveAddons(env);
  const quality = await loadQuality(env, addons.map((addon) => addon.id));
  const results: Record<string, { status: LiveCheckStatus; quality: number | null }> = {};
  const budget = { left: CHECK_PROBE_BUDGET };
  for (const channelId of channelIds.slice(0, 12)) {
    let summary = quality.get(channelId);
    let status = qualityStatus(summary, minHeight);
    if (status === 'unknown' && budget.left > 0) {
      try {
        const [addonId, metaId] = splitId(channelId);
        const addon = addons.find((entry) => entry.id === addonId);
        if (addon) {
          // An addon error leaves the channel unknown (asked again later), not hidden.
          const streams = await fetchStreamList(addon, metaId, ctx);
          const probes = await measureStreams(env, streams, budget, enough);
          summary = await saveChannelQuality(env, addonId, channelId, probes);
          status = qualityStatus(summary, minHeight);
        }
      } catch {
        // Leave it unknown; the client asks again later.
      }
    }
    results[channelId] = { status, quality: summary && summary.best > 0 ? summary.best : null };
  }
  return results;
}

function codecRank(codec: string | null): number {
  if (!codec || /^avc/i.test(codec)) return 0;
  return 1;
}

function qualityLabel(height: number | null): string | null {
  if (!height || height <= 0) return null;
  return height >= 2160 ? '4K' : `${height}p`;
}

/**
 * The channel's streams at or above the profile's minimum quality, best first. Each is also
 * offered through this server's relay, which drops playlist variants below that minimum.
 */
export async function liveResolve(env: AppBindings, channelId: string, prefs: PlaybackPreferences, ctx?: ExecutionContext): Promise<{ channel: LiveChannel; streams: LiveStream[]; filtered: number }> {
  const [addonId, metaId] = splitId(channelId);
  const addon = await addonById(env, addonId);
  const base = addonBase(addon.manifestUrl);
  const [list, metaPayload] = await Promise.all([
    fetchStreamList(addon, metaId, ctx),
    fetchJson<{ meta?: MetaPreview }>(`${base}/meta/tv/${encodeURIComponent(metaId)}.json`).catch(() => null),
  ]);
  const channel = toChannel(addon.id, { ...(metaPayload?.meta ?? {}), id: metaId, name: metaPayload?.meta?.name ?? metaId })!;
  const probes = await measureStreams(env, list, { left: RESOLVE_PROBE_BUDGET });
  const summary = await saveChannelQuality(env, addonId, channelId, probes);
  channel.quality = summary.best > 0 ? summary.best : null;
  const minHeight = liveMinHeight(prefs.liveMinQuality);
  const secret = await relaySecret(env);
  const candidates = list
    .map((stream, index) => ({ stream, index, height: probes[index]?.height ?? null, codec: probes[index]?.codec ?? null }))
    // Unmeasured (budget ran out) streams are only offered when no minimum is set.
    .filter(({ height }) => (minHeight > 0 ? height !== null && height >= minHeight : height === null || height >= 0))
    // Best quality first; at equal quality H.264 before HEVC/AV1, which not every device decodes.
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || codecRank(a.codec) - codecRank(b.codec) || a.index - b.index)
    .slice(0, 12);
  const streams = await Promise.all(candidates.map(async ({ stream, height, codec }, position): Promise<LiveStream> => {
    const note = stream.title ?? (stream.description && !/^[A-Z0-9]{1,6}:[A-Z0-9-]*$/.test(stream.description) ? stream.description : undefined);
    return {
      id: `${position}`,
      title: [qualityLabel(height) ?? stream.name, note, `Stream ${position + 1}`].filter(Boolean).join(' · ').replace(/\s+/g, ' ').trim(),
      format: streamFormat(stream.url),
      url: stream.url,
      headers: stream.headers,
      height: height && height > 0 ? height : null,
      codec,
      relayUrl: `/api/live/relay/${await signRelay(secret, stream.url, stream.headers, minHeight)}`,
    };
  }));
  // HLS before raw MPEG-TS at the same quality: it plays everywhere.
  streams.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || codecRank(a.codec) - codecRank(b.codec) || Number(a.format !== 'hls') - Number(b.format !== 'hls'));
  return { channel, streams, filtered: list.length - streams.length };
}

const ALLOWED_HEADERS = /^(user-agent|referer|origin|cookie|authorization|x-[a-z0-9-]+)$/i;

function sanitizeHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const entries = Object.entries(headers)
    .filter(([name, value]) => ALLOWED_HEADERS.test(name) && typeof value === 'string' && value.length < 2000);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

// ---------------------------------------------------------------------------------------------
// Relay: browsers can't play many live streams directly (CORS, required headers), so the Worker
// fetches them for signed-in viewers. Each URL is signed so the relay only serves what an addon
// returned (and the URLs inside its playlists), never arbitrary addresses.

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(value: string): Uint8Array {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export async function relaySecret(env: AppBindings): Promise<CryptoKey> {
  let secret = await env.CACHE.get(RELAY_SECRET_KEY);
  if (!secret) {
    secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
    await env.CACHE.put(RELAY_SECRET_KEY, secret);
  }
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

/** u: upstream URL, h: request headers, q: minimum variant height to keep, x: expiry. */
type RelayPayload = { u: string; h?: Record<string, string>; q?: number; x: number };

export async function signRelay(key: CryptoKey, url: string, headers?: Record<string, string>, minHeight = 0): Promise<string> {
  const payload: RelayPayload = {
    u: url,
    ...(headers ? { h: headers } : {}),
    ...(minHeight > 0 ? { q: minHeight } : {}),
    x: Math.floor(Date.now() / 1000) + RELAY_TOKEN_TTL_SECONDS,
  };
  const body = base64url(encoder.encode(JSON.stringify(payload)));
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body))).slice(0, 16);
  return `${body}.${base64url(signature)}`;
}

export async function verifyRelay(key: CryptoKey, token: string): Promise<RelayPayload | null> {
  const [body, signature] = token.split('.');
  if (!body || !signature) return null;
  try {
    const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body))).slice(0, 16);
    const given = fromBase64url(signature);
    if (given.length !== expected.length || !given.every((byte, index) => byte === expected[index])) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromBase64url(body))) as RelayPayload;
    if (typeof payload.u !== 'string' || !/^https?:\/\//i.test(payload.u) || payload.x < Date.now() / 1000) return null;
    return payload;
  } catch {
    return null;
  }
}

const PLAYLIST_TYPE = /mpegurl|m3u/i;

/**
 * In a master playlist, drop variants below `minHeight` as long as at least one variant meets it
 * (variants that don't state a resolution are kept).
 */
export function filterVariants(lines: string[], minHeight: number): string[] {
  if (minHeight <= 0) return lines;
  const heightOf = (line: string) => {
    const match = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
    return match ? heightClass(Number(match[1]), Number(match[2])) : null;
  };
  const variants = lines.filter((line) => line.startsWith('#EXT-X-STREAM-INF'));
  if (!variants.some((line) => (heightOf(line) ?? 0) >= minHeight)) return lines;
  const out: string[] = [];
  let skipUri = false;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF') || line.startsWith('#EXT-X-I-FRAME-STREAM-INF')) {
      const height = heightOf(line);
      const drop = height !== null && height < minHeight;
      if (line.startsWith('#EXT-X-STREAM-INF')) skipUri = drop;
      if (drop) continue;
      out.push(line);
      continue;
    }
    if (skipUri && line && !line.startsWith('#')) {
      skipUri = false;
      continue;
    }
    out.push(line);
  }
  return out;
}

/** Rewrite every URI in an HLS playlist to go through the relay with the same headers. */
export async function rewritePlaylist(key: CryptoKey, text: string, playlistUrl: string, headers?: Record<string, string>, minHeight = 0): Promise<string> {
  const relay = async (uri: string) => {
    const absolute = new URL(uri, playlistUrl).toString();
    return `/api/live/relay/${await signRelay(key, absolute, headers, minHeight)}`;
  };
  const lines = filterVariants(text.split(/\r?\n/), minHeight);
  const out: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith('#')) {
      if (line.startsWith('#') && /URI="/.test(line)) {
        const parts: string[] = [];
        let rest = line;
        let match: RegExpExecArray | null;
        const pattern = /URI="([^"]*)"/;
        while ((match = pattern.exec(rest))) {
          parts.push(rest.slice(0, match.index), `URI="${await relay(match[1]!)}"`);
          rest = rest.slice(match.index + match[0].length);
        }
        out.push(parts.join('') + rest);
      } else {
        out.push(line);
      }
      continue;
    }
    out.push(await relay(line.trim()));
  }
  return out.join('\n');
}

export async function relayResponse(env: AppBindings, token: string, range: string | undefined): Promise<Response> {
  const key = await relaySecret(env);
  const payload = await verifyRelay(key, token);
  if (!payload) return Response.json({ error: 'This live stream link has expired. Reopen the channel.', code: 'NOT_FOUND' }, { status: 404 });
  const headers = new Headers({ 'User-Agent': BROWSER_UA });
  for (const [name, value] of Object.entries(payload.h ?? {})) headers.set(name, value);
  if (range && /^bytes=\d*-\d*$/.test(range)) headers.set('Range', range);
  let upstream: Response;
  try {
    upstream = await fetch(payload.u, { headers, redirect: 'follow' });
  } catch {
    return Response.json({ error: 'The channel did not respond.', code: 'LIVE_UPSTREAM_ERROR' }, { status: 502 });
  }
  if (!upstream.ok && upstream.status !== 206) {
    return Response.json({ error: `The channel answered ${upstream.status}.`, code: 'LIVE_UPSTREAM_ERROR' }, { status: 502 });
  }
  const type = upstream.headers.get('content-type') ?? '';
  const finalUrl = upstream.url || payload.u;
  const looksLikePlaylist = PLAYLIST_TYPE.test(type) || /\.m3u8?$/i.test(new URL(finalUrl).pathname);
  if (looksLikePlaylist) {
    const text = await upstream.text();
    if (text.trimStart().startsWith('#EXTM3U')) {
      return new Response(await rewritePlaylist(key, text, finalUrl, payload.h, payload.q ?? 0), {
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' },
      });
    }
    return new Response(text, { status: upstream.status, headers: { 'Content-Type': type || 'application/octet-stream', 'Cache-Control': 'no-store' } });
  }
  const out = new Headers({ 'Cache-Control': 'no-store' });
  for (const name of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges']) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}
