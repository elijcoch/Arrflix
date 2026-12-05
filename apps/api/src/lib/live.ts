import type {
  LiveAddon, LiveChannel, LiveRow, LiveStream, LiveStreamFormat,
} from '@arrflix/shared';
import type { AppBindings } from '../types';
import { getEdgeCache, setEdgeCache } from './edgeCache';

/**
 * Live TV through Stremio-compatible addons: any addon that publishes `tv` catalogs (Pluto TV,
 * IPTV/M3U bridges, Xtream bridges, MediaFusion's live TV…) becomes a source of channels.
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

/** One row per listable `tv` catalog across all enabled addons (first channels of each). */
export async function liveHome(env: AppBindings, ctx?: ExecutionContext): Promise<{ configured: boolean; rows: LiveRow[] }> {
  const addons = await listLiveAddons(env);
  if (!addons.length) return { configured: false, rows: [] };
  const manifests = await Promise.all(addons.map((addon) => fetchManifest(addon.manifestUrl, ctx).catch(() => null)));
  const wanted = addons.flatMap((addon, index) => (manifests[index] ? tvCatalogs(manifests[index]!) : [])
    .filter(listable)
    .map((catalog) => ({ addon, catalog, addonName: manifests[index]!.name?.trim() || addon.name })))
    .slice(0, MAX_ROWS);
  const lists = await Promise.all(wanted.map(({ addon, catalog }) => fetchCatalog(addon, catalog.id, undefined, ctx).catch(() => [])));
  const rows = wanted.map(({ addon, catalog, addonName }, index): LiveRow => ({
    id: `${addon.id}:${catalog.id}`,
    title: catalog.name?.trim() || addonName,
    addonName,
    channels: lists[index]!.slice(0, HOME_ROW_LIMIT),
    total: lists[index]!.length,
    genres: genreOptions(catalog),
  })).filter((row) => row.channels.length > 0);
  return { configured: true, rows };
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
export async function liveCatalog(env: AppBindings, rowId: string, genre: string | undefined, ctx?: ExecutionContext): Promise<LiveRow> {
  const [addonId, catalogId] = splitId(rowId);
  const addon = await addonById(env, addonId);
  const manifest = await fetchManifest(addon.manifestUrl, ctx);
  const catalog = tvCatalogs(manifest).find((entry) => entry.id === catalogId);
  if (!catalog) throw new LiveError('That channel list is no longer available.', 404);
  const channels = await fetchCatalog(addon, catalog.id, genre && supportsExtra(catalog, 'genre') ? { genre } : undefined, ctx);
  const addonName = manifest.name?.trim() || addon.name;
  return { id: rowId, title: catalog.name?.trim() || addonName, addonName, channels, total: channels.length, genres: genreOptions(catalog) };
}

/** Channel search across every searchable `tv` catalog, falling back to name matching. */
export async function liveSearch(env: AppBindings, query: string, ctx?: ExecutionContext): Promise<LiveChannel[]> {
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
  return results.flat().filter((channel) => (seen.has(channel.id) ? false : (seen.add(channel.id), true))).slice(0, 120);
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

/** The channel's streams, playable ones first, each also offered through this server's relay. */
export async function liveResolve(env: AppBindings, channelId: string, ctx?: ExecutionContext): Promise<{ channel: LiveChannel; streams: LiveStream[] }> {
  const [addonId, metaId] = splitId(channelId);
  const addon = await addonById(env, addonId);
  const base = addonBase(addon.manifestUrl);
  const [streamPayload, metaPayload] = await Promise.all([
    fetchJson<{ streams?: AddonStream[] }>(`${base}/stream/tv/${encodeURIComponent(metaId)}.json`),
    fetchJson<{ meta?: MetaPreview }>(`${base}/meta/tv/${encodeURIComponent(metaId)}.json`).catch(() => null),
  ]);
  const channel = toChannel(addon.id, { ...(metaPayload?.meta ?? {}), id: metaId, name: metaPayload?.meta?.name ?? metaId })!;
  const secret = await relaySecret(env);
  const usable = (streamPayload.streams ?? []).filter((stream) => typeof stream.url === 'string' && /^https?:\/\//i.test(stream.url));
  const streams = await Promise.all(usable.slice(0, 12).map(async (stream, index): Promise<LiveStream> => {
    const headers = sanitizeHeaders(stream.behaviorHints?.proxyHeaders?.request);
    const url = stream.url!;
    return {
      id: `${index}`,
      title: [stream.name, stream.title ?? stream.description].filter(Boolean).join(' · ').replace(/\s+/g, ' ').trim() || `Stream ${index + 1}`,
      format: streamFormat(url),
      url,
      headers,
      relayUrl: `/api/live/relay/${await signRelay(secret, url, headers)}`,
    };
  }));
  // HLS first: it plays everywhere; raw MPEG-TS needs mpegts.js in browsers.
  streams.sort((a, b) => Number(a.format !== 'hls') - Number(b.format !== 'hls'));
  void ctx;
  return { channel, streams };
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

type RelayPayload = { u: string; h?: Record<string, string>; x: number };

export async function signRelay(key: CryptoKey, url: string, headers?: Record<string, string>): Promise<string> {
  const payload: RelayPayload = { u: url, ...(headers ? { h: headers } : {}), x: Math.floor(Date.now() / 1000) + RELAY_TOKEN_TTL_SECONDS };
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

/** Rewrite every URI in an HLS playlist to go through the relay with the same headers. */
export async function rewritePlaylist(key: CryptoKey, text: string, playlistUrl: string, headers?: Record<string, string>): Promise<string> {
  const relay = async (uri: string) => {
    const absolute = new URL(uri, playlistUrl).toString();
    return `/api/live/relay/${await signRelay(key, absolute, headers)}`;
  };
  const lines = text.split(/\r?\n/);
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
  const headers = new Headers({ 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36' });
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
      return new Response(await rewritePlaylist(key, text, finalUrl, payload.h), {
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
