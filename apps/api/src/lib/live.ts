import {
  liveMinHeight, locationTerms,
  type LiveAddon, type LiveChannel, type LiveCheckStatus, type LiveLanguage, type LiveProgramme, type LiveRow, type LiveStream, type LiveStreamFormat,
  type PlaybackPreferences,
} from '@arrflix/shared';
import type { AppBindings } from '../types';
import { getEdgeCache, setEdgeCache } from './edgeCache';
import { isPublicHttpUrl } from './publicHost';
import { fastAddon, fastAddonJson, fastLiveChannels, fastRegionOf, forgetPlexToken, isFastAddonId, isFastManifestId, isFastUrl, resolveFastMedia } from './liveFast';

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
const STREAM_LIST_TTL_SECONDS = 2 * 60;
const PROBE_TIMEOUT_MS = 4000;
const PROBE_MAX_BYTES = 128 * 1024;
const PLAYLIST_MAX_BYTES = 1024 * 1024;
const QUALITY_TTL_SECONDS = 24 * 60 * 60;
const UNMEASURED_TTL_SECONDS = 10 * 60;
const DEAD_TTL_SECONDS = 2 * 60;
const RESOLVE_PROBE_BUDGET = 30;
const CHECK_PROBE_BUDGET = 36;
const MAX_STREAMS = 40;
const USA_TV_NEXT_ID = 'community.usa-tv-next';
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
  behaviorHints?: { epgProvider?: boolean };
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
  /** Free TV lineups: the channel's home country when it isn't the lineup's. */
  country?: string;
  videos?: Array<{ id?: string; title?: string; overview?: string; startTime?: string; endTime?: string }>;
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

export function liveHttpUrl(input: string, base?: string): URL {
  const url = new URL(input, base);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    throw new LiveError('Only HTTP and HTTPS live TV URLs are supported.', 400);
  }
  url.hash = '';
  return url;
}

function addonUrl(manifestUrl: string, resource: string): string {
  const url = liveHttpUrl(manifestUrl);
  const base = url.pathname.replace(/\/+$/, '').replace(/\/manifest\.json$/i, '');
  url.pathname = `${base}/${resource}`;
  return url.toString();
}

export function normalizeManifestUrl(input: string): string | null {
  const trimmed = input.trim().replace(/^stremio:\/\//i, 'https://');
  try {
    return addonUrl(trimmed, 'manifest.json');
  } catch {
    return null;
  }
}

async function shortHash(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  return Array.from(digest.slice(0, 4), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Addons added in the admin dashboard plus any listed in LIVE_TV_ADDONS (comma or newline separated). */
/**
 * Live TV sources for a profile's country: that country's free TV lineup first, then addons. USA
 * TV Next only carries US channels, so it's left out for other countries.
 */
export async function listLiveAddons(env: AppBindings, includeDisabled = false, country = 'us'): Promise<LiveAddon[]> {
  const rows = await env.DB.prepare('SELECT id, manifest_url, name, enabled FROM live_addons ORDER BY position, created_at')
    .all<AddonRow>().then((result) => result.results ?? []).catch(() => [] as AddonRow[]);
  const addons: LiveAddon[] = rows
    .filter((row) => includeDisabled || row.enabled === 1)
    .map((row) => ({ id: row.id, name: row.name, manifestUrl: row.manifest_url, enabled: row.enabled === 1, builtIn: false }));
  for (const entry of (env.LIVE_TV_ADDONS ?? '').split(/[\s,]+/)) {
    const manifestUrl = entry ? normalizeManifestUrl(entry) : null;
    if (!manifestUrl || addons.some((addon) => addon.manifestUrl === manifestUrl)) continue;
    if (country !== 'us' && /usa-tv/i.test(manifestUrl)) continue;
    addons.push({ id: `e${await shortHash(manifestUrl)}`, name: new URL(manifestUrl).hostname, manifestUrl, enabled: true, builtIn: true });
  }
  // Free US TV (official US streams from free services) comes first when its lineup is built.
  const fast = await fastAddon(env, country);
  if (fast) addons.unshift(fast);
  return addons;
}

async function fetchJson<T>(url: string): Promise<T> {
  const parsed = new URL(url);
  if (isFastUrl(parsed)) {
    try {
      return await fastAddonJson(parsed) as T;
    } catch (error) {
      throw new LiveError(error instanceof Error ? error.message : 'Free US TV is unavailable.');
    }
  }
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'Arrflix/1.0' },
    signal: AbortSignal.timeout(ADDON_TIMEOUT_MS),
  });
  if (!res.ok) throw new LiveError(`The addon answered ${res.status}.`);
  return await res.json() as T;
}

export async function fetchManifest(manifestUrl: string, ctx?: ExecutionContext): Promise<AddonManifest> {
  const key = `live:manifest:v2:${await urlHash(manifestUrl)}`;
  const cached = await getEdgeCache<AddonManifest>(key);
  if (cached) return cached;
  const manifest = await fetchJson<AddonManifest>(manifestUrl);
  if (!manifest || !Array.isArray(manifest.catalogs) || !Array.isArray(manifest.resources)) {
    throw new LiveError('The source did not return a valid addon manifest.');
  }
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
  return typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null;
}

function toChannel(addonId: string, meta: MetaPreview): LiveChannel | null {
  if (!meta || typeof meta.id !== 'string' || !meta.id.trim() || meta.id.length > 450 || typeof meta.name !== 'string' || !meta.name.trim()) return null;
  const genres = meta.genres ?? meta.genre;
  return {
    id: `${addonId}:${meta.id}`,
    addonId,
    name: meta.name.trim(),
    logo: imageUrl(meta.logo),
    poster: imageUrl(meta.poster),
    background: imageUrl(meta.background),
    genres: Array.isArray(genres) ? genres.filter((genre) => typeof genre === 'string').slice(0, 6) : [],
    description: typeof meta.description === 'string' ? meta.description.trim() || null : null,
    ...(typeof meta.country === 'string' && /^[a-z]{2}$/.test(meta.country) ? { country: meta.country } : {}),
    ...markets(meta),
  };
}

function markets(meta: MetaPreview): { markets?: string[] } {
  const raw = (meta as { markets?: unknown }).markets;
  const list = Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string' && value.length < 40).slice(0, 6).map((value) => value.toLowerCase()) : [];
  return list.length ? { markets: list } : {};
}

function catalogUrl(manifestUrl: string, catalogId: string, extra?: { genre?: string; search?: string; date?: string; skip?: number }) {
  const parts: string[] = [];
  if (extra?.genre) parts.push(`genre=${encodeURIComponent(extra.genre)}`);
  if (extra?.search) parts.push(`search=${encodeURIComponent(extra.search)}`);
  if (extra?.date) parts.push(`date=${encodeURIComponent(extra.date)}`);
  if (extra?.skip) parts.push(`skip=${extra.skip}`);
  return addonUrl(manifestUrl, `catalog/tv/${encodeURIComponent(catalogId)}${parts.length ? `/${parts.join('&')}` : ''}.json`);
}

async function fetchCatalog(addon: LiveAddon, catalogId: string, extra: { genre?: string; search?: string; skip?: number } | undefined, ctx?: ExecutionContext): Promise<LiveChannel[]> {
  const url = catalogUrl(addon.manifestUrl, catalogId, extra);
  const key = `live:catalog:v2:${addon.id}:${await urlHash(url)}`;
  const cached = await getEdgeCache<LiveChannel[]>(key);
  if (cached) return cached;
  const payload = await fetchJson<{ metas?: MetaPreview[] }>(url);
  if (!Array.isArray(payload?.metas)) throw new LiveError('The addon did not return a valid channel catalog.');
  const seen = new Set<string>();
  const channels = payload.metas.flatMap((meta) => {
    const channel = toChannel(addon.id, meta);
    if (!channel || seen.has(channel.id)) return [];
    seen.add(channel.id);
    return [channel];
  });
  await setEdgeCache(key, channels, extra?.search ? 5 * 60 : CATALOG_TTL_SECONDS, ctx);
  return channels;
}

async function fetchLineup(addon: LiveAddon, catalog: ManifestCatalog, ctx?: ExecutionContext): Promise<LiveChannel[]> {
  const first = await fetchCatalog(addon, catalog.id, undefined, ctx);
  if (!first.length || !supportsExtra(catalog, 'skip')) return first;
  const result = new Map(first.map((channel) => [channel.id, channel]));
  for (let page = 1, skip = first.length; page < 5; page++) {
    const channels = await fetchCatalog(addon, catalog.id, { skip }, ctx);
    const previousSize = result.size;
    for (const channel of channels) result.set(channel.id, channel);
    if (result.size === previousSize) break;
    skip += channels.length;
  }
  return [...result.values()];
}

export async function liveGuideLineup(env: AppBindings, prefs?: PlaybackPreferences, ctx?: ExecutionContext) {
  const addons = await listLiveAddons(env, false, prefs?.liveCountry);
  const manifests = await Promise.all(addons.map(async (addon) => {
    const manifest = await fetchManifest(addon.manifestUrl, ctx).catch(() => null);
    return { addon, manifest, catalogs: manifest ? tvCatalogs(manifest) : [] };
  }));
  if (addons.length && manifests.every(({ manifest }) => !manifest)) throw new LiveError('Live TV sources are unavailable right now.');
  const usaTv = manifests.filter(({ manifest }) => isFastManifestId(manifest?.id) || manifest?.id === USA_TV_NEXT_ID);
  const wanted = usaTv.flatMap(({ addon, catalogs }) => catalogs.filter(listable).map((catalog) => ({ addon, catalog }))).slice(0, MAX_ROWS);
  const lists = await Promise.all(wanted.map(({ addon, catalog }) => (isFastAddonId(addon.id)
    ? fastLiveChannels(env, fastRegionOf(addon.id))
    : fetchLineup(addon, catalog, ctx)).catch(() => null)));
  if (lists.length && lists.every((list) => !list)) throw new LiveError('Live TV channel catalogs are unavailable right now.');
  const unique = new Map<string, LiveChannel>();
  // A channel both sources carry is listed once, from the first source (Free US TV's official feed).
  const names = new Set<string>();
  for (const list of lists) {
    for (const channel of list ?? []) {
      const name = channel.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (unique.has(channel.id) || names.has(name)) continue;
      names.add(name);
      unique.set(channel.id, channel);
    }
  }
  const sources = usaTv.flatMap(({ addon, manifest, catalogs }) => manifest?.behaviorHints?.epgProvider
    ? catalogs.filter((catalog) => supportsExtra(catalog, 'date')).map((catalog) => ({ addon, catalog }))
    : []);
  const allChannels = [...unique.values()];
  return { channels: prefs ? applyLivePreferences(allChannels, prefs, new Map()) : allChannels, allChannels, sources, addons: usaTv.map(({ addon }) => addon) };
}

export async function addonGuide(addon: LiveAddon, catalog: ManifestCatalog, date: string, ctx?: ExecutionContext) {
  const rows: Array<{ id: string; programmes: LiveProgramme[] }> = [];
  const seen = new Set<string>();
  for (let page = 0, skip = 0; page < 5; page++) {
    const url = catalogUrl(addon.manifestUrl, catalog.id, { date, skip });
    const key = `live:guide-addon:v1:${await urlHash(url)}`;
    let details = await getEdgeCache<MetaPreview[]>(key);
    if (!details) {
      const payload = await fetchJson<{ metasDetailed?: MetaPreview[] }>(url);
      if (!Array.isArray(payload?.metasDetailed)) throw new LiveError('The addon returned an invalid guide.');
      details = payload.metasDetailed;
      await setEdgeCache(key, details, 5 * 60, ctx);
    }
    let added = false;
    for (const detail of details) {
      if (!detail || typeof detail.id !== 'string' || seen.has(detail.id)) continue;
      seen.add(detail.id);
      added = true;
      const programmes: LiveProgramme[] = [];
      for (const video of Array.isArray(detail.videos) ? detail.videos : []) {
        const startsAt = typeof video?.startTime === 'string' ? Date.parse(video.startTime) : NaN;
        const endsAt = typeof video?.endTime === 'string' ? Date.parse(video.endTime) : NaN;
        if (typeof video?.title !== 'string' || !video.title.trim() || !Number.isFinite(startsAt) || !(endsAt > startsAt)) continue;
        programmes.push({
          id: typeof video.id === 'string' ? video.id : String(startsAt),
          title: video.title.trim().slice(0, 180), startsAt, endsAt,
          description: typeof video.overview === 'string' ? video.overview.trim().slice(0, 500) : undefined,
        });
      }
      rows.push({ id: `${addon.id}:${detail.id}`, programmes });
    }
    if (!added || !supportsExtra(catalog, 'skip')) break;
    skip += details.length;
  }
  return rows;
}

// ---------------------------------------------------------------------------------------------
// Stream provenance: addons like USA TV Next mix US feeds with restreams from other countries
// (Latin American IPTV servers, Indian and Uzbek OTT services…) under the same channel name, so a
// "CNN" stream may be CNN-News18 and an "ESPN" stream ESPN Latin America. Each stream is placed
// by its declared audio language, region markers in its URL and its host, and the profile's
// channel language decides which ones are offered and in what order.

export type StreamRegion = 'us' | 'english' | 'spanish' | 'foreign' | 'ip' | 'unknown';

const LANG3: Record<string, string> = {
  eng: 'en', spa: 'es', por: 'pt', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', ita: 'it', tur: 'tr', ara: 'ar', hin: 'hi',
  swe: 'sv', nor: 'no', dan: 'da', rus: 'ru', pol: 'pl', dut: 'nl', nld: 'nl', zho: 'zh', chi: 'zh', jpn: 'ja', kor: 'ko',
};

export function normalizeAudioLanguage(value: string): string | null {
  const code = value.trim().toLowerCase().split(/[-_]/)[0] ?? '';
  if (!/^[a-z]{2,3}$/.test(code) || code === 'und' || code === 'mul' || code === 'zxx' || code === 'mis') return null;
  return code.length === 3 ? LANG3[code] ?? code : code;
}

// Services that only stream US feeds (the Worker fetches them from a US-facing edge).
const US_SERVICE = /(?:^|\.)(?:pluto\.tv|tubi\.io|tubi\.video|uplynk\.com|cbsivideo\.com|foxnews\.com|foxweather\.com|warnermediacdn\.com|pbs\.org|pbskids\.org|peacocktv\.com|twc-tv\.com|localnow\.com|xumo\.com|amdvids\.com|frequency\.stream|sofast\.tv|herringnetwork\.com|fs1\.tv|cbsnews\.com|abcnews\.com|nbcnews\.com)$/i;
// IPTV and OTT services seen carrying other countries' versions of US channels.
const FOREIGN_SERVICE = /(?:aynaott|cinerama|antik\.sk|onnethn|nxplay|ottiptv|goodiptv|mediacdn\.ru|rutube|smartplaytv|onecloudlive|ashokadigital|tvpremiumhd|primep2|turknet|thaimomo|nexgen\.bz|n18syndication|edgenextcdn|skandha)/i;
const ENGLISH_COUNTRIES = new Set(['uk', 'gb', 'ie', 'ca', 'au', 'nz']);
const SPANISH_COUNTRIES = new Set(['es', 'mx', 'ar', 'cl', 'pe', 've', 'ec', 'uy', 'py', 'bo', 'hn', 'gt', 'sv', 'ni', 'cr', 'pa', 'do', 'cu', 'latam']);
// Country-code domains used as generic names (.tv, .io…): they say nothing about the feed.
const NEUTRAL_TLDS = new Set(['tv', 'io', 'co', 'me', 'ai', 'fm', 'ly', 'gg', 'to', 'us', 'cc', 'cd', 'ws', 'la', 'nu', 'sh', 'gl', 'im', 'is', 'vc', 'st', 'so']);

function countryRegion(code: string): StreamRegion {
  if (code === 'us' || code === 'usa') return 'us';
  if (ENGLISH_COUNTRIES.has(code)) return 'english';
  if (SPANISH_COUNTRIES.has(code)) return 'spanish';
  return 'foreign';
}

/** Where a stream's feed comes from, judged from its URL alone. */
export function streamRegion(url: string): StreamRegion {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return 'unknown'; }
  const host = parsed.hostname.toLowerCase();
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) return 'ip';
  if (isFastUrl(parsed)) return 'us'; // Free US TV: the services' own US feeds.
  if (FOREIGN_SERVICE.test(host)) return 'foreign';
  // Samsung TV Plus IDs start with the country: stvp-USBA…, stvp-DEBD…, stvp-GBBD….
  const samsung = /stvp-([A-Z]{2})/.exec(parsed.pathname)?.[1];
  if (samsung) return countryRegion(samsung.toLowerCase());
  if (host === 'jmp2.uk') return 'us'; // Roku and Pluto redirects, served for the requesting (US) edge.
  const tokens = `${host} ${parsed.pathname}`.toLowerCase().match(/(?<![a-z])(?:usa|us|uk|gb|ca|au|nz|es|mx|ar|latam|br|fr|de|pt)(?![a-z])/g) ?? [];
  if (tokens.some((token) => token === 'us' || token === 'usa')) return 'us';
  const tokenRegion = tokens.map(countryRegion).sort((a, b) => ['foreign', 'spanish', 'english'].indexOf(a) - ['foreign', 'spanish', 'english'].indexOf(b))[0];
  if (tokenRegion) return tokenRegion;
  const tld = host.split('.').pop() ?? '';
  if (tld.length === 2 && !NEUTRAL_TLDS.has(tld)) return countryRegion(tld);
  if (US_SERVICE.test(host)) return 'us';
  return 'unknown';
}

/**
 * Higher is a better match for the profile's channel language. Declared audio languages count
 * most; for English, bare-IP restreams (overwhelmingly Latin American IPTV) and other countries'
 * feeds count against.
 */
export function regionScore(region: StreamRegion, languages: string[] | undefined, language: LiveLanguage): number {
  const want = language === 'es' ? 'es' : 'en';
  let score = 0;
  if (languages?.length) score += languages.includes(want) ? 3 : -6;
  if (language === 'es') {
    score += { spanish: 2, us: 1, ip: 0, unknown: 0, english: -1, foreign: -4 }[region];
  } else {
    score += { us: 2, english: 0, unknown: 0, ip: -4, spanish: -5, foreign: -5 }[region];
  }
  return score;
}

/** Whether a stream may be offered: "Both" offers everything, ranked by the score. */
export function regionAcceptable(score: number, language: LiveLanguage): boolean {
  return language === 'all' || score > -3;
}

/** Streams worth checking for this language, best-placed first (URL signals only). */
function streamsForLanguage(streams: UsableStream[], language: LiveLanguage): UsableStream[] {
  const scored = streams.map((stream, index) => ({ stream, index, region: streamRegion(stream.url) }))
    .map((entry) => ({ ...entry, score: regionScore(entry.region, undefined, language) }));
  return scored
    // Bare-IP streams stay for now: a declared English audio track (seen once probed) can clear them.
    .filter(({ score, region }) => region === 'ip' || regionAcceptable(score, language))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ stream }) => stream);
}

/** A measured stream the language rules turn down counts as unavailable. */
function forLanguage(stream: UsableStream, probe: StreamProbe | null, language: LiveLanguage): StreamProbe | null {
  if (!probe) return probe;
  const score = regionScore(streamRegion(stream.url), probe.languages, language);
  return regionAcceptable(score, language) ? probe : { ...probe, height: -1 };
}

// ---------------------------------------------------------------------------------------------
// Profile preferences: language, hidden categories, and minimum quality.

const SPANISH = /\b(latino|spanish|español|espanol|hispan[a-z]*|en español|telemundo|univision|unimás|unimas|galavisi[oó]n|estrella tv|azteca|cine latino|noticias|deportes|novelas|pel[ií]culas|televisa)\b/i;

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

function qualityTtl(height: number): number {
  if (height === -1) return DEAD_TTL_SECONDS;
  return height === 0 ? UNMEASURED_TTL_SECONDS : QUALITY_TTL_SECONDS;
}

/** Channel summaries depend on the channel language (which streams count), so each has its own row. */
function qualityKey(channelId: string, language: LiveLanguage) {
  return `${channelId}#${language}`;
}

async function loadQuality(env: AppBindings, ids: string[], language: LiveLanguage, byChannel = false): Promise<Map<string, ChannelQuality>> {
  const map = new Map<string, ChannelQuality>();
  const now = Date.now() / 1000;
  const column = byChannel ? 'channel_id' : 'addon_id';
  const suffix = `#${language}`;
  const keys = byChannel ? ids.map((id) => qualityKey(id, language)) : ids;
  for (let offset = 0; offset < keys.length; offset += 50) {
    const batch = keys.slice(offset, offset + 50);
    const rows = await env.DB.prepare(`SELECT channel_id, best_height, complete, checked_at FROM live_channel_quality WHERE ${column} IN (${batch.map(() => '?').join(',')}) AND checked_at > ?`)
      .bind(...batch, Math.floor(now) - QUALITY_TTL_SECONDS)
      .all<{ channel_id: string; best_height: number; complete: number; checked_at: number }>()
      .then((result) => result.results ?? []).catch(() => []);
    for (const row of rows) {
      if (!row.channel_id.endsWith(suffix)) continue;
      if (row.checked_at > now - qualityTtl(row.best_height)) {
        map.set(row.channel_id.slice(0, -suffix.length), { best: row.best_height, complete: row.complete === 1, checkedAt: row.checked_at });
      }
    }
  }
  return map;
}

/** Whether a channel is one of the viewer's local stations (their profile has a location in its market). */
export function isLocalChannel(channel: Pick<LiveChannel, 'markets'>, prefs: PlaybackPreferences): boolean {
  if (!channel.markets?.length || !prefs.liveLocation) return false;
  const here = new Set(locationTerms(prefs.liveCountry, prefs.liveLocation));
  return channel.markets.some((market) => here.has(market));
}

/**
 * Preferences for one channel: local stations skip the minimum quality, since most stream
 * below 1080p (Pluto TV's CBS News stations top out at 720p) and the viewer asked for their area.
 */
export function channelPreferences(channel: Pick<LiveChannel, 'markets' | 'local'>, prefs: PlaybackPreferences): PlaybackPreferences {
  return prefs.liveMinQuality !== 'any' && (channel.local || isLocalChannel(channel, prefs)) ? { ...prefs, liveMinQuality: 'any' } : prefs;
}

/** Drop channels the profile doesn't want (language, hidden categories, too low quality) and tag the rest. */
export function applyLivePreferences(channels: LiveChannel[], prefs: PlaybackPreferences, quality: Map<string, ChannelQuality>): LiveChannel[] {
  const hidden = new Set(prefs.liveHiddenGenres.map((genre) => genre.toLowerCase()));
  const minHeight = liveMinHeight(prefs.liveMinQuality);
  const here = new Set(locationTerms(prefs.liveCountry, prefs.liveLocation));
  const kept = channels.flatMap((channel) => {
    if (prefs.liveLanguage !== 'all' && isSpanishChannel(channel) !== (prefs.liveLanguage === 'es')) return [];
    // Another country's channel in this lineup (CBC News in the US) only when asked for.
    if (channel.country && channel.country !== prefs.liveCountry && !prefs.liveIncludeInternational) return [];
    if (channel.genres.length && channel.genres.every((genre) => hidden.has(genre.toLowerCase()))) return [];
    const local = here.size > 0 && Boolean(channel.markets?.some((market) => here.has(market)));
    const summary = quality.get(channel.id);
    const status = qualityStatus(summary, local ? 0 : minHeight);
    if (status === 'below') return [];
    return [{ ...channel, quality: status === 'ok' && summary && summary.best > 0 ? summary.best : null, ...(local ? { local } : {}) }];
  });
  // With a location set, the viewer's local stations come first (sort is stable, so the rest keep their order).
  return here.size ? kept.sort((a, b) => Number(Boolean(b.local)) - Number(Boolean(a.local))) : kept;
}

/**
 * Rows for the Live TV home: one per listable `tv` catalog, split into one row per category
 * when the addon offers categories (USA TV Next lists all its channels in one catalog).
 */
export async function liveHome(env: AppBindings, prefs: PlaybackPreferences, ctx?: ExecutionContext): Promise<{ configured: boolean; rows: LiveRow[]; genres: string[] }> {
  const addons = await listLiveAddons(env, false, prefs.liveCountry);
  if (!addons.length) return { configured: false, rows: [], genres: [] };
  const manifests = await Promise.all(addons.map((addon) => fetchManifest(addon.manifestUrl, ctx).catch(() => null)));
  if (manifests.every((manifest) => !manifest)) throw new LiveError('Live TV sources are unavailable right now.');
  const wanted = addons.flatMap((addon, index) => (manifests[index] ? tvCatalogs(manifests[index]!) : [])
    .filter(listable)
    .map((catalog) => ({ addon, catalog, addonName: manifests[index]!.name?.trim() || addon.name })))
    .slice(0, MAX_ROWS);
  const [lists, quality] = await Promise.all([
    Promise.all(wanted.map(({ addon, catalog }) => fetchCatalog(addon, catalog.id, undefined, ctx).catch(() => null))),
    loadQuality(env, addons.map((addon) => addon.id), prefs.liveLanguage),
  ]);
  if (lists.length && lists.every((list) => list === null)) throw new LiveError('Live TV channel catalogs are unavailable right now.');
  const hidden = new Set(prefs.liveHiddenGenres.map((genre) => genre.toLowerCase()));
  const allGenres = new Set<string>();
  const rows: LiveRow[] = [];
  wanted.forEach(({ addon, catalog, addonName }, index) => {
    const id = `${addon.id}:${catalog.id}`;
    const title = catalog.name?.trim() || addonName;
    const genres = genreOptions(catalog);
    const raw = lists[index] ?? [];
    for (const genre of genres.length ? genres : raw.flatMap((channel) => channel.genres)) allGenres.add(genre);
    const channels = applyLivePreferences(raw, prefs, quality);
    const tagged = genres.length > 0 && raw.some((channel) => channel.genres.length > 0);
    if (!tagged) {
      rows.push({ id, title, addonName, channels: channels.slice(0, HOME_ROW_LIMIT), total: channels.length, genres });
      return;
    }
    const categories = new Set(genres.map((genre) => genre.toLowerCase()));
    if (channels.some((channel) => channel.genres.every((genre) => !categories.has(genre.toLowerCase())))) {
      rows.push({ id, title, addonName, channels: channels.slice(0, HOME_ROW_LIMIT), total: channels.length, genres });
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
  const addon = isFastAddonId(addonId)
    ? await fastAddon(env, fastRegionOf(addonId))
    : (await listLiveAddons(env)).find((entry) => entry.id === addonId);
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
  if (genre && prefs.liveHiddenGenres.some((hidden) => hidden.toLowerCase() === genre.toLowerCase())) {
    throw new LiveError('This category is hidden in your Live TV settings.', 404);
  }
  const filtered = genre && supportsExtra(catalog, 'genre')
    ? await fetchCatalog(addon, catalog.id, { genre }, ctx).catch((failure: unknown) => {
      if (!listable(catalog)) throw failure;
      return null;
    })
    : null;
  const [raw, quality] = await Promise.all([
    filtered ?? fetchLineup(addon, catalog, ctx),
    loadQuality(env, [addon.id], prefs.liveLanguage),
  ]);
  const channels = applyLivePreferences(raw, prefs, quality).filter((channel) => (
    !genre || (filtered && !channel.genres.length) || channel.genres.some((value) => value.toLowerCase() === genre.toLowerCase())
  ));
  const addonName = manifest.name?.trim() || addon.name;
  return { id: rowId, title: genre || catalog.name?.trim() || addonName, addonName, channels, total: channels.length, genres: genreOptions(catalog), genre };
}

/** Channel search across every searchable `tv` catalog, falling back to name matching. */
export async function liveSearch(env: AppBindings, query: string, prefs: PlaybackPreferences, ctx?: ExecutionContext): Promise<LiveChannel[]> {
  const q = query.trim().slice(0, 80);
  if (!q) return [];
  const addons = await listLiveAddons(env, false, prefs.liveCountry);
  const results = await Promise.all(addons.map(async (addon) => {
    const manifest = await fetchManifest(addon.manifestUrl, ctx).catch(() => null);
    if (!manifest) return [];
    const catalogs = tvCatalogs(manifest);
    const needle = q.toLowerCase();
    const lists = await Promise.all(catalogs.filter((catalog) => listable(catalog) || supportsExtra(catalog, 'search')).slice(0, 6).map(async (catalog) => {
      if (supportsExtra(catalog, 'search')) {
        const searched = await fetchCatalog(addon, catalog.id, { search: q }, ctx).catch(() => null);
        if (searched?.length) return searched;
      }
      if (!listable(catalog)) return [];
      const channels = await fetchCatalog(addon, catalog.id, undefined, ctx).catch(() => []);
      return channels.filter((channel) => channel.name.toLowerCase().includes(needle));
    }));
    return lists.flat();
  }));
  const seen = new Set<string>();
  const unique = results.flat().filter((channel) => (seen.has(channel.id) ? false : (seen.add(channel.id), true)));
  return applyLivePreferences(unique, prefs, await loadQuality(env, addons.map((addon) => addon.id), prefs.liveLanguage)).slice(0, 120);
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
  format?: LiveStreamFormat;
  /** Audio languages the playlist declares (ISO 639-1), when it says. */
  languages?: string[];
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
  const languages = [...new Set(text.split(/\r?\n/)
    .filter((line) => line.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/i.test(line))
    .map((line) => normalizeAudioLanguage(/LANGUAGE="([^"]+)"/i.exec(line)?.[1] ?? ''))
    .filter((code): code is string => Boolean(code)))];
  return { height: best > 0 ? best : audioOnly ? -2 : 0, codec, ...(languages.length ? { languages } : {}) };
}

/** Best variant height in a playlist: >0 measured, 0 unknown, -2 audio only. */
export function playlistHeight(text: string): number {
  return playlistInfo(text).height;
}

async function readLimited(res: Response, limit: number, requireComplete = false): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const available = limit - size;
      if (requireComplete && value.byteLength >= available) throw new LiveError('The upstream playlist is too large.');
      chunks.push(decoder.decode(value.subarray(0, available), { stream: true }));
      size += Math.min(value.byteLength, available);
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  chunks.push(decoder.decode());
  return chunks.join('');
}

export async function probeStream(url: string, headers?: Record<string, string>): Promise<StreamProbe> {
  try {
    const { response: res, url: finalUrl } = await fetchMedia(url, headers, AbortSignal.timeout(PROBE_TIMEOUT_MS));
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok || isErrorContent(type)) {
      res.body?.cancel().catch(() => undefined);
      return { height: -1, codec: null };
    }
    const text = await readLimited(res, PROBE_MAX_BYTES);
    if (text.trimStart().startsWith('#EXTM3U')) return { ...playlistInfo(text), format: 'hls' };
    const format = /(?:^|\/)mp2t\b/i.test(type) ? 'mpegts' : /^video\//i.test(type) ? 'direct' : streamFormat(finalUrl);
    return format === 'hls' ? { height: -1, codec: null } : { height: 0, codec: null, format };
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
async function fetchStreamList(addon: LiveAddon, metaId: string, ctx?: ExecutionContext, refresh = false): Promise<UsableStream[]> {
  const url = addonUrl(addon.manifestUrl, `stream/tv/${encodeURIComponent(metaId)}.json`);
  const key = `live:streams:v2:${await urlHash(url)}`;
  const cached = refresh ? null : await getEdgeCache<UsableStream[]>(key);
  if (cached) return cached;
  const payload = await fetchJson<{ streams?: AddonStream[] }>(url);
  if (!Array.isArray(payload?.streams)) throw new LiveError('The source did not return a valid stream list.');
  const seen = new Set<string>();
  const streams: UsableStream[] = [];
  for (const stream of payload.streams) {
    if (streams.length === MAX_STREAMS) break;
    if (typeof stream?.url !== 'string' || stream.url.length > 4000 || (typeof stream.name === 'string' && /^audio$/i.test(stream.name.trim()))) continue;
    let target: string;
    try { target = liveHttpUrl(stream.url).toString(); } catch { continue; }
    const headers = sanitizeHeaders(stream.behaviorHints?.proxyHeaders?.request);
    const identity = streamIdentity(target, headers);
    if (seen.has(identity)) continue;
    seen.add(identity);
    streams.push({
      url: target,
      headers,
      name: typeof stream.name === 'string' ? stream.name : undefined,
      title: typeof stream.title === 'string' ? stream.title : undefined,
      description: typeof stream.description === 'string' ? stream.description : undefined,
    });
  }
  await setEdgeCache(key, streams, STREAM_LIST_TTL_SECONDS, ctx);
  return streams;
}

function streamIdentity(url: string, headers?: Record<string, string>): string {
  if (!headers) return url;
  const entries = Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]).sort();
  return JSON.stringify([url, entries]);
}

// Six channels per guide page at up to 5 media requests each (a redirect such as jmp2.uk, the
// playlist, a variant and a segment), plus schedules, stays under 50 subrequests.
const GUIDE_MEDIA_REQUESTS_PER_CHANNEL = 5;
const GUIDE_PLAYABLE_TTL_MS = 60_000;
const GUIDE_RETRY_MS = 30_000;

interface GuideProbeBudget { left: number; exhausted?: boolean }
interface GuideAvailability { checkedAt: number; height: number | null; index: number }

/** Verify a current stream from this exact addon and channel. Continue with the next streams after a miss. */
export async function guideStreamHeight(addon: LiveAddon, channelId: string, prefs: PlaybackPreferences, ctx?: ExecutionContext): Promise<number | null> {
  const [addonId, metaId] = splitId(channelId);
  if (addon.id !== addonId) return null;
  const minHeight = liveMinHeight(prefs.liveMinQuality);
  const key = `live:guide-availability:v2:${channelId}:${minHeight}:${prefs.liveLanguage}`;
  const previous = await getEdgeCache<GuideAvailability>(key);
  if (previous && Date.now() - previous.checkedAt < (previous.height === null ? GUIDE_RETRY_MS : GUIDE_PLAYABLE_TTL_MS)) {
    return previous.height;
  }
  // Only streams that fit the channel language; the guide doesn't read audio tracks, so bare-IP
  // restreams don't qualify for English.
  const streams = streamsForLanguage(await fetchStreamList(addon, metaId, ctx), prefs.liveLanguage)
    .filter((stream) => regionAcceptable(regionScore(streamRegion(stream.url), undefined, prefs.liveLanguage), prefs.liveLanguage));
  // Addon labels only choose probe order. The fetched video still has to meet the minimum.
  const highQualityHint = (stream: UsableStream) => /\b(?:FHD|UHD|1080p?|2160p?|4K)\b/i.test(`${stream.name ?? ''} ${stream.title ?? ''}`);
  const ordered = minHeight > 0 ? [...streams].sort((a, b) => Number(highQualityHint(b)) - Number(highQualityHint(a))) : streams;
  const budget: GuideProbeBudget = { left: GUIDE_MEDIA_REQUESTS_PER_CHANNEL };
  let index = ordered.length ? (previous?.index ?? 0) % ordered.length : 0;
  let height: number | null = null;
  for (let count = 0; count < ordered.length && budget.left > 0; count++) {
    height = await probeGuideStream(ordered[index]!, minHeight, budget).catch(() => null);
    if (height !== null || budget.exhausted) break;
    index = (index + 1) % ordered.length;
  }
  await setEdgeCache(key, { checkedAt: Date.now(), height, index }, 15 * 60, ctx);
  return height;
}

/**
 * Measured heights for `streams` (null where the budget ran out). Fresh results come from D1;
 * the rest are probed, in order, until `budget` probes are spent or `enough` says to stop.
 */
async function measureStreams(env: AppBindings, streams: UsableStream[], budget: { left: number }, enough?: (height: number) => boolean): Promise<Array<StreamProbe | null>> {
  // v2: measurements before audio languages were recorded are probed again.
  const hashes = await Promise.all(streams.map((stream) => urlHash(`v2:${streamIdentity(stream.url, stream.headers)}`)));
  const now = Math.floor(Date.now() / 1000);
  const known = new Map<string, StreamProbe>();
  if (hashes.length) {
    const rows = await env.DB.prepare(`SELECT url_hash, height, video_codec, checked_at, format, audio_langs FROM live_stream_quality WHERE url_hash IN (${hashes.map(() => '?').join(',')})`)
      .bind(...hashes).all<{ url_hash: string; height: number; video_codec: string | null; checked_at: number; format: LiveStreamFormat | null; audio_langs: string | null }>()
      .then((result) => result.results ?? []).catch(() => []);
    for (const row of rows) {
      if (row.checked_at > now - qualityTtl(row.height)) {
        known.set(row.url_hash, {
          height: row.height, codec: row.video_codec, format: row.format ?? (row.height > 0 ? 'hls' : undefined),
          ...(row.audio_langs ? { languages: row.audio_langs.split(',') } : {}),
        });
      }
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
      writes.push(env.DB.prepare('INSERT OR REPLACE INTO live_stream_quality (url_hash, height, video_codec, checked_at, format, audio_langs) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(hashes[index]!, results[i]!.height, results[i]!.codec, now, results[i]!.format ?? null, results[i]!.languages?.join(',') ?? null));
    });
    if (enough && results.some((probe) => enough(probe.height))) break;
  }
  if (writes.length) await env.DB.batch(writes).catch(() => undefined);
  return probes;
}

async function saveChannelQuality(env: AppBindings, addonId: string, channelId: string, language: LiveLanguage, probes: Array<StreamProbe | null>): Promise<ChannelQuality> {
  const measured = probes.flatMap((probe) => (probe ? [probe.height] : []));
  const summary: ChannelQuality = {
    best: measured.length ? Math.max(...measured) : -1,
    complete: measured.length === probes.length,
    checkedAt: Math.floor(Date.now() / 1000),
  };
  await env.DB.prepare('INSERT OR REPLACE INTO live_channel_quality (channel_id, addon_id, best_height, complete, checked_at) VALUES (?, ?, ?, ?, ?)')
    .bind(qualityKey(channelId, language), addonId, summary.best, summary.complete ? 1 : 0, summary.checkedAt).run().catch(() => undefined);
  return summary;
}

/** Check channels against the profile's minimum quality (shared probe budget per request). */
export async function liveCheck(env: AppBindings, channelIds: string[], prefs: PlaybackPreferences, ctx?: ExecutionContext): Promise<Record<string, { status: LiveCheckStatus; quality: number | null }>> {
  const minHeight = liveMinHeight(prefs.liveMinQuality);
  const enough = (height: number) => (minHeight > 0 ? height >= minHeight : height >= 0);
  const addons = await listLiveAddons(env, false, prefs.liveCountry);
  const ids = [...new Set(channelIds.slice(0, 12))];
  const quality = await loadQuality(env, ids, prefs.liveLanguage, true);
  const results: Record<string, { status: LiveCheckStatus; quality: number | null }> = Object.create(null);
  const budget = { left: CHECK_PROBE_BUDGET };
  for (const channelId of ids) {
    let summary = quality.get(channelId);
    let status = qualityStatus(summary, minHeight);
    if (status === 'unknown' && budget.left > 0) {
      try {
        const [addonId, metaId] = splitId(channelId);
        const addon = addons.find((entry) => entry.id === addonId);
        if (addon) {
          // An addon error leaves the channel unknown (asked again later), not hidden.
          const streams = streamsForLanguage(await fetchStreamList(addon, metaId, ctx), prefs.liveLanguage);
          const measured = await measureStreams(env, streams, budget, enough);
          const probes = measured.map((probe, index) => forLanguage(streams[index]!, probe, prefs.liveLanguage));
          summary = await saveChannelQuality(env, addonId, channelId, prefs.liveLanguage, probes);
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
export async function liveResolve(env: AppBindings, channelId: string, prefs: PlaybackPreferences, ctx?: ExecutionContext): Promise<{ channel: LiveChannel; streams: LiveStream[]; filtered: number; otherLanguage: number }> {
  const [addonId, metaId] = splitId(channelId);
  const addon = await addonById(env, addonId);
  const [all, metaPayload] = await Promise.all([
    fetchStreamList(addon, metaId, ctx, true),
    fetchJson<{ meta?: MetaPreview }>(addonUrl(addon.manifestUrl, `meta/tv/${encodeURIComponent(metaId)}.json`)).catch(() => null),
  ]);
  const channel = toChannel(addon.id, { ...(metaPayload?.meta ?? {}), id: metaId })
    ?? toChannel(addon.id, { id: metaId, name: metaId });
  if (!channel) throw new LiveError('Unknown channel.', 404);
  prefs = channelPreferences(channel, prefs);
  const language = prefs.liveLanguage;
  const list = streamsForLanguage(all, language);
  const measured = await measureStreams(env, list, { left: RESOLVE_PROBE_BUDGET });
  const probes = measured.map((probe, index) => forLanguage(list[index]!, probe, language));
  const otherLanguage = all.length - list.length + probes.filter((probe, index) => probe !== measured[index]).length;
  const summary = await saveChannelQuality(env, addonId, channelId, language, probes);
  channel.quality = summary.best > 0 ? summary.best : null;
  const minHeight = liveMinHeight(prefs.liveMinQuality);
  const candidates = list
    .map((stream, index) => ({
      stream, height: probes[index]?.height ?? null, codec: probes[index]?.codec ?? null,
      format: probes[index]?.format ?? streamFormat(stream.url),
      score: regionScore(streamRegion(stream.url), probes[index]?.languages, language),
    }))
    // Unmeasured bare-IP restreams can't show their audio language, so English never gets them.
    .filter(({ height, score }) => height !== null || regionAcceptable(score, language))
    // Unmeasured (budget ran out) streams are only offered when no minimum is set.
    .filter(({ height }) => (minHeight > 0 ? height !== null && height >= minHeight : height === null || height >= 0))
    // US and matching-language feeds first, then best quality; at equal quality H.264 before
    // HEVC/AV1, which not every device decodes.
    .sort((a, b) => b.score - a.score || (b.height ?? 0) - (a.height ?? 0) || codecRank(a.codec) - codecRank(b.codec) || Number(a.format !== 'hls') - Number(b.format !== 'hls'))
    .slice(0, 12);
  const filtered = minHeight > 0 ? probes.filter((probe) => !probe || (probe.height >= 0 && probe.height < minHeight)).length : 0;
  if (!candidates.length) return { channel, streams: [], filtered, otherLanguage };
  const secret = await relaySecret(env);
  const streams = await Promise.all(candidates.map(async ({ stream, height, codec, format }, position): Promise<LiveStream> => {
    const note = stream.title ?? (stream.description && !/^[A-Z0-9]{1,6}:[A-Z0-9-]*$/.test(stream.description) ? stream.description : undefined);
    return {
      id: `${position}`,
      title: [qualityLabel(height) ?? stream.name, note, `Stream ${position + 1}`].filter(Boolean).join(' · ').replace(/\s+/g, ' ').trim(),
      format,
      height: height && height > 0 ? height : null,
      codec,
      relayUrl: `/api/live/relay/${await sealRelay(secret, stream.url, stream.headers, minHeight, format === 'hls' ? true : undefined)}`,
    };
  }));
  return { channel, streams, filtered, otherLanguage };
}

const ALLOWED_HEADERS = /^(user-agent|referer|origin|cookie|authorization|x-[a-z0-9-]+)$/i;

function sanitizeHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const entries = Object.entries(headers)
    .filter(([name, value]) => ALLOWED_HEADERS.test(name) && typeof value === 'string' && value.length < 2000 && !/[\x00-\x1f\x7f]/.test(value))
    .slice(0, 12);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

// ---------------------------------------------------------------------------------------------
// The Worker fetches streams for signed-in viewers. Authenticated encryption keeps the addon URL
// and its credentials server-side while letting any Worker instance read the relay link.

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
  const lookup = env.DB.prepare('SELECT secret FROM live_relay_key WHERE id = 1');
  let row = await lookup.first<{ secret: string }>();
  if (!row) {
    const secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.prepare('INSERT OR IGNORE INTO live_relay_key (id, secret) VALUES (1, ?)').bind(secret).run();
    row = await lookup.first<{ secret: string }>();
  }
  if (!row) throw new LiveError('The live TV relay is unavailable.');
  return crypto.subtle.importKey('raw', fromBase64url(row.secret), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** u: upstream URL, h: request headers, q: minimum height, p: playlist (omitted for auto-detection), x: expiry. */
type RelayPayload = { u: string; h?: Record<string, string>; q?: number; p?: boolean; x: number };

async function sealRelay(key: CryptoKey, url: string, headers?: Record<string, string>, minHeight = 0, playlist?: boolean): Promise<string> {
  const payload: RelayPayload = {
    u: url,
    ...(headers ? { h: headers } : {}),
    ...(minHeight > 0 ? { q: minHeight } : {}),
    p: playlist,
    x: Math.floor(Date.now() / 1000) + RELAY_TOKEN_TTL_SECONDS,
  };
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(payload)));
  return `v2.${base64url(iv)}.${base64url(new Uint8Array(encrypted))}`;
}

export async function verifyRelay(key: CryptoKey, token: string): Promise<RelayPayload | null> {
  const [version, nonce, body, extra] = token.split('.');
  if (token.length > 32_000 || version !== 'v2' || !nonce || !body || extra !== undefined) return null;
  try {
    const iv = fromBase64url(nonce);
    const bytes = fromBase64url(body);
    if (iv.length !== 12 || base64url(iv) !== nonce || base64url(bytes) !== body) return null;
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, bytes);
    const payload = JSON.parse(new TextDecoder().decode(decrypted)) as RelayPayload;
    if (typeof payload.u !== 'string' || !Number.isFinite(payload.x) || payload.x <= Date.now() / 1000) return null;
    liveHttpUrl(payload.u);
    return payload;
  } catch {
    return null;
  }
}

const PLAYLIST_TYPE = /mpegurl|m3u/i;
const MASTER_VARIANT = /^#EXT-X-STREAM-INF:/;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

function isErrorContent(type: string): boolean {
  return /^(text\/html|application\/(?:xhtml\+xml|json|problem\+json))\b/i.test(type);
}

function headersForUrl(headers: Record<string, string> | undefined, from: string, to: string) {
  if (!headers || new URL(from).origin === new URL(to).origin) return headers;
  const retained = Object.entries(headers).filter(([name]) => /^(user-agent|referer|origin)$/i.test(name));
  return retained.length ? Object.fromEntries(retained) : undefined;
}

async function fetchMedia(url: string, provided?: Record<string, string>, signal?: AbortSignal, range?: string, budget?: GuideProbeBudget) {
  let target = liveHttpUrl(url);
  let requestHeaders = provided;
  if (isFastUrl(target)) {
    // Free US TV links stand for a Pluto session or a Plex token, created here and never sent out.
    const real = await resolveFastMedia(target);
    target = liveHttpUrl(real.url);
    requestHeaders = { ...(real.headers ?? {}), ...(provided ?? {}) };
  }
  for (let hop = 0; hop < 5; hop++) {
    // Stream URLs, playlist entries and redirects come from third-party addons: never let them
    // reach this server's own network (the Docker self-host can see the LAN).
    if (!isPublicHttpUrl(target)) throw new LiveError('This channel points to a private network address.', 400);
    if (budget) {
      if (budget.left === 0) {
        budget.exhausted = true;
        throw new LiveError('The guide reached its stream check limit.');
      }
      budget.left--;
    }
    const headers = new Headers({ 'User-Agent': BROWSER_UA, ...requestHeaders });
    if (range && /^bytes=(?:\d+-\d*|-\d+)$/.test(range)) headers.set('Range', range);
    const response = await fetch(target.toString(), { headers, redirect: 'manual', signal });
    if (response.status === 401 && target.hostname === 'epg.provider.plex.tv') forgetPlexToken();
    const location = response.headers.get('location');
    if (!location || !REDIRECT_STATUS.has(response.status)) return { response, url: target.toString(), requestHeaders };
    void response.body?.cancel().catch(() => undefined);
    const next = liveHttpUrl(location, target.toString());
    requestHeaders = headersForUrl(requestHeaders, target.toString(), next.toString());
    target = next;
  }
  throw new LiveError('The channel redirected too many times.');
}

async function hasMediaBytes(response: Response): Promise<boolean> {
  const type = response.headers.get('content-type') ?? '';
  if (!response.ok || isErrorContent(type) || /^(?:text\/|audio\/)/i.test(type)) {
    void response.body?.cancel().catch(() => undefined);
    return false;
  }
  const reader = response.body?.getReader();
  if (!reader) return false;
  try {
    const { value } = await reader.read();
    return Boolean(value?.length);
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

async function probeGuideStream(stream: UsableStream, minHeight: number, budget: GuideProbeBudget): Promise<number | null> {
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const source = await fetchMedia(stream.url, stream.headers, signal, undefined, budget);
  const type = source.response.headers.get('content-type') ?? '';
  if (!source.response.ok || isErrorContent(type)) {
    void source.response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (/^video\//i.test(type) && streamFormat(source.url) !== 'hls' && !PLAYLIST_TYPE.test(type)) {
    if (minHeight === 0) return await hasMediaBytes(source.response) ? 0 : null;
    void source.response.body?.cancel().catch(() => undefined);
    return null;
  }
  const root = await readLimited(source.response, PROBE_MAX_BYTES);
  if (!root.trimStart().startsWith('#EXTM3U')) return null;
  const lines = root.split(/\r?\n/).map((line) => line.trim());
  const segmentWorks = async (playlist: string[], url: string, headers?: Record<string, string>) => {
    const segments = playlist.filter((line) => line && !line.startsWith('#'));
    const segment = segments.at(-2) ?? segments[0];
    if (!segment || !playlist.some((line) => line.startsWith('#EXTINF:'))) return false;
    const target = liveHttpUrl(segment, url).toString();
    const { response } = await fetchMedia(target, headersForUrl(headers, url, target), signal, 'bytes=0-1023', budget);
    return hasMediaBytes(response);
  };
  if (!lines.some((line) => MASTER_VARIANT.test(line))) {
    return minHeight === 0 && await segmentWorks(lines, source.url, source.requestHeaders) ? 0 : null;
  }
  const variants: Array<{ uri: string; height: number }> = [];
  let height: number | undefined;
  for (const line of lines) {
    if (MASTER_VARIANT.test(line)) height = playlistInfo(`#EXTM3U\n${line}`).height;
    else if (height !== undefined && line && !line.startsWith('#')) {
      if (height >= minHeight) variants.push({ uri: line, height });
      height = undefined;
    }
  }
  variants.sort((a, b) => b.height - a.height);
  for (const variant of variants) {
    const url = liveHttpUrl(variant.uri, source.url).toString();
    const leaf = await fetchMedia(url, headersForUrl(source.requestHeaders, source.url, url), signal, undefined, budget);
    if (!leaf.response.ok) {
      void leaf.response.body?.cancel().catch(() => undefined);
      continue;
    }
    const text = await readLimited(leaf.response, PROBE_MAX_BYTES);
    if (text.trimStart().startsWith('#EXTM3U') && await segmentWorks(text.split(/\r?\n/).map((line) => line.trim()), leaf.url, leaf.requestHeaders)) {
      return variant.height;
    }
  }
  return null;
}

/**
 * Enforce the floor in master playlists. Media playlists inherit the verified variant resolution.
 */
export function filterVariants(lines: string[], minHeight: number): string[] {
  if (minHeight <= 0) return lines;
  const heightOf = (line: string) => {
    const match = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
    return match ? heightClass(Number(match[1]), Number(match[2])) : null;
  };
  const out: string[] = [];
  let skipUri = false;
  for (const line of lines) {
    if (MASTER_VARIANT.test(line) || line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
      const height = heightOf(line);
      const drop = height === null || height < minHeight;
      if (MASTER_VARIANT.test(line)) skipUri = drop;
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
  const relay = async (uri: string, playlist?: boolean) => {
    const absolute = liveHttpUrl(uri, playlistUrl).toString();
    return `/api/live/relay/${await sealRelay(key, absolute, headersForUrl(headers, playlistUrl, absolute), minHeight, playlist)}`;
  };
  const source = text.split(/\r?\n/).map((line) => line.trim());
  const lines = filterVariants(source, minHeight);
  if (source.some((line) => MASTER_VARIANT.test(line)) && !lines.some((line) => MASTER_VARIANT.test(line))) {
    throw new LiveError('This stream no longer meets the minimum live TV quality.');
  }
  let nextIsPlaylist = false;
  const rewritten = await Promise.all(lines.map(async (line) => {
    if (!line) return line;
    if (!line.startsWith('#')) {
      const playlist = nextIsPlaylist;
      nextIsPlaylist = false;
      return relay(line, playlist ? true : undefined);
    }
    if (MASTER_VARIANT.test(line)) nextIsPlaylist = true;
    if (!/^#EXT-X-/.test(line)) return line;
    let offset = 0;
    const parts: string[] = [];
    // CDNs can return raw HLS keys with the playlist MIME type.
    const playlist = /^#EXT-X-(KEY|SESSION-KEY):/.test(line) ? false
      : /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF|RENDITION-REPORT):/.test(line) ? true
      : undefined;
    for (const match of line.matchAll(/\bURI="([^"]+)"/g)) {
      parts.push(line.slice(offset, match.index), `URI="${await relay(match[1]!, playlist)}"`);
      offset = match.index + match[0].length;
    }
    return parts.join('') + line.slice(offset);
  }));
  return rewritten.join('\n');
}

export async function relayResponse(env: AppBindings, token: string, range: string | undefined, query: URLSearchParams): Promise<Response> {
  const key = await relaySecret(env);
  const payload = await verifyRelay(key, token);
  if (!payload) return Response.json({ error: 'This live stream link has expired. Reopen the channel.', code: 'NOT_FOUND' }, { status: 404 });
  const url = new URL(payload.u);
  if (payload.p) {
    const params = [['_HLS_msn', /^\d{1,14}$/], ['_HLS_part', /^\d{1,10}$/], ['_HLS_skip', /^(YES|v2)$/]] as const;
    for (const [name, pattern] of params) {
      const value = query.get(name);
      if (value && pattern.test(value) && !url.searchParams.has(name)) url.search += `${url.search ? '&' : '?'}${name}=${value}`;
    }
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const { response: upstream, url: finalUrl, requestHeaders } = await fetchMedia(url.toString(), payload.h, controller.signal, range);
    const type = upstream.headers.get('content-type') ?? '';
    if (!upstream.ok || isErrorContent(type)) {
      void upstream.body?.cancel().catch(() => undefined);
      throw new LiveError('The channel did not return a playable stream.');
    }
    const out = new Headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    if (payload.p ?? (PLAYLIST_TYPE.test(type) || /\.m3u8?$/i.test(new URL(finalUrl).pathname))) {
      const text = await readLimited(upstream, PLAYLIST_MAX_BYTES, true);
      if (!text.trimStart().startsWith('#EXTM3U')) throw new LiveError('The channel returned an invalid playlist.');
      out.set('Content-Type', 'application/vnd.apple.mpegurl');
      return new Response(await rewritePlaylist(key, text, finalUrl, requestHeaders, payload.q ?? 0), { headers: out });
    }
    out.set('Content-Type', /^(?:video\/|audio\/|application\/mp4\b|text\/vtt\b)/i.test(type) ? type : 'application/octet-stream');
    for (const name of ['Content-Length', 'Content-Range', 'Accept-Ranges']) {
      const value = upstream.headers.get(name);
      if (value && (name !== 'Content-Length' || !upstream.headers.has('Content-Encoding'))) out.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: out });
  } catch {
    return Response.json({ error: 'The channel did not respond.', code: 'LIVE_UPSTREAM_ERROR' }, { status: 502 });
  } finally {
    clearTimeout(timeout);
  }
}
