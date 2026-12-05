import { LIVE_COUNTRIES, type LiveAddon, type LiveChannel, type LiveProgramme } from '@arrflix/shared';
import type { AppBindings } from '../types';
import { getEdgeCache, setEdgeCache } from './edgeCache';

/**
 * "Free US TV": the US channels of Samsung TV Plus, Plex, The Roku Channel and Pluto TV — free,
 * ad-supported services that stream their own US feeds (mostly 1080p, English unless the channel
 * says otherwise). scripts/live-lineup.mjs builds the lineup into D1 at deploy; this module serves
 * it as a Stremio-style addon in-process, so catalogs, quality checks, the relay and the guide
 * treat it like any other live TV source.
 *
 * Streams:
 * - Samsung TV Plus and Roku: Matt Huisman's jmp2.uk redirects to each service's stream.
 * - Plex: Plex's own stream URL with an anonymous token (fetched by the server, never sent out).
 * - Pluto TV: a fresh Pluto session for every playback. Pluto ties a session to one channel, so
 *   sharing one (or reusing an addon's) makes playlists come back empty or refused.
 */

/** One built-in source per country: "fastus" (Free US TV), "fastca", "fastgb"… */
export const FAST_ADDON_ID = 'fastus';
export const isFastAddonId = (id: string) => /^fast[a-z]{2}$/.test(id);
export const fastRegionOf = (addonId: string) => addonId.slice(4);
const fastAddonId = (region: string) => `fast${region}`;
export const isFastManifestId = (id: string | undefined) => Boolean(id?.startsWith('arrflix.free-tv.') || id === 'arrflix.free-us-tv');
const fastManifestId = (region: string) => (region === 'us' ? 'arrflix.free-us-tv' : `arrflix.free-tv.${region}`);
const fastName = (region: string) => (region === 'us' ? 'Free US TV' : `Free TV · ${LIVE_COUNTRIES[region] ?? region.toUpperCase()}`);
const FAST_HOST = 'free-us-tv.arrflix.invalid';
/** The lineup version is part of the address, so catalogs cached for an older lineup aren't reused. */
const manifestUrl = (version: number, region: string) => `https://${FAST_HOST}/v${version}/${region}/manifest.json`;
const PLUTO_HOST = `pluto.${FAST_HOST}`;
const PLEX_HOST = `plex.${FAST_HOST}`;
const LINEUP_TTL_MS = 10 * 60_000;
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const GENRE_ORDER = ['News', 'Sports', 'Movies', 'Entertainment', 'Drama', 'Comedy', 'Crime', 'Reality', 'Classic TV', 'Documentaries', 'Lifestyle', 'Kids', 'Music', 'Latino'];
const SERVICE_ORDER = ['roku', 'samsung', 'plex', 'pluto'] as const;
const SERVICE_NAMES: Record<string, string> = { roku: 'The Roku Channel', samsung: 'Samsung TV Plus', plex: 'Plex', pluto: 'Pluto TV' };

type Service = typeof SERVICE_ORDER[number];
type Source = [Service, string] | [Service, string, string];

export interface FastChannel {
  id: string;
  name: string;
  logo: string | null;
  description: string | null;
  genre: string;
  sources: Source[];
  /** Home country, when it isn't the lineup's (CBC News in the US lineup). */
  origin?: string;
  /** Local station: the cities/states it serves. */
  markets?: string[];
}

/** X-Forwarded-For addresses Plex and Pluto TV need to serve a country's feeds. */
interface RegionHeaders { plex?: string; pluto?: string }

interface Lineup {
  generatedAt: number; region: string; channels: FastChannel[]; byId: Map<string, FastChannel>;
  headers: RegionHeaders; live?: LiveChannel[];
}

const lineupCache = new Map<string, { checkedAt: number; lineup: Lineup | null }>();
let lastEnv: AppBindings | null = null;

/** Forget the in-memory lineups (tests, or right after the lineup is rebuilt). */
export function clearFastLineupCache() {
  lineupCache.clear();
}

async function lineupVersion(env: AppBindings): Promise<number | null> {
  const row = await env.DB.prepare('SELECT generated_at FROM live_fast_meta WHERE id = 1').first<{ generated_at: number }>().catch(() => null);
  return row?.generated_at ?? null;
}

/** A country's lineup, read from D1 once per isolate every few minutes (and shared through the edge cache). */
export async function fastLineup(env: AppBindings, region = 'us'): Promise<Lineup | null> {
  lastEnv = env;
  const cached = lineupCache.get(region);
  if (cached && Date.now() - cached.checkedAt < LINEUP_TTL_MS) return cached.lineup;
  const version = await lineupVersion(env);
  if (!version) {
    lineupCache.set(region, { checkedAt: Date.now(), lineup: null });
    return null;
  }
  if (cached?.lineup?.generatedAt === version) {
    cached.checkedAt = Date.now();
    return cached.lineup;
  }
  const key = `live:fast-lineup:v2:${version}:${region}`;
  let stored = await getEdgeCache<{ channels: FastChannel[]; headers: RegionHeaders }>(key);
  if (!stored) {
    const rows = await env.DB.prepare('SELECT id, position, data FROM live_fast_channels WHERE region = ? ORDER BY position')
      .bind(region).all<{ id: string; position: number; data: string }>().then((result) => result.results ?? []).catch(() => []);
    let headers: RegionHeaders = {};
    const channels = rows.flatMap((row) => {
      try {
        const data = JSON.parse(row.data) as Omit<FastChannel, 'id'> & RegionHeaders;
        if (row.position < 0) {
          headers = { plex: data.plex, pluto: data.pluto };
          return [];
        }
        return data && typeof data.name === 'string' && Array.isArray(data.sources) ? [{ ...data, id: row.id }] : [];
      } catch {
        return [];
      }
    });
    stored = { channels, headers };
    if (channels.length) await setEdgeCache(key, stored, 24 * 60 * 60);
  }
  const lineup = stored.channels.length
    ? { generatedAt: version, region, channels: stored.channels, headers: stored.headers, byId: new Map(stored.channels.map((channel) => [channel.id, channel])) }
    : null;
  lineupCache.set(region, { checkedAt: Date.now(), lineup });
  return lineup;
}

/** The built-in source for a country, when its lineup has been built. */
export async function fastAddon(env: AppBindings, region = 'us'): Promise<LiveAddon | null> {
  lastEnv = env;
  if (!(region in LIVE_COUNTRIES)) return null;
  const row = await env.DB.prepare('SELECT m.generated_at AS version, EXISTS (SELECT 1 FROM live_fast_channels WHERE region = ?) AS present FROM live_fast_meta m WHERE m.id = 1')
    .bind(region).first<{ version: number; present: number }>().catch(() => null);
  return row?.version && row.present
    ? { id: fastAddonId(region), name: fastName(region), manifestUrl: manifestUrl(row.version, region), enabled: true, builtIn: true }
    : null;
}

export function isFastUrl(url: URL): boolean {
  return url.hostname === FAST_HOST || url.hostname.endsWith(`.${FAST_HOST}`);
}

function meta(channel: FastChannel, full = false) {
  // Catalog entries stay small (a catalog is every channel); the description is in the meta.
  return {
    id: channel.id, type: 'tv', name: channel.name, logo: channel.logo ?? undefined,
    genres: [channel.genre], ...(channel.origin ? { country: channel.origin } : {}),
    ...(channel.markets ? { markets: channel.markets } : {}),
    ...(full && channel.description ? { description: channel.description } : {}),
  };
}

/**
 * The lineup as live channels, built once per lineup in memory. The guide uses this instead of
 * the catalog, so a page doesn't re-read and parse 1,400 channels (Workers' free plan allows
 * 10 ms of CPU per request).
 */
export async function fastLiveChannels(env: AppBindings, region = 'us'): Promise<LiveChannel[]> {
  const lineup = await fastLineup(env, region);
  if (!lineup) return [];
  const addonId = fastAddonId(region);
  lineup.live ??= lineup.channels.map((channel) => ({
    id: `${addonId}:${channel.id}`, addonId, name: channel.name, logo: channel.logo, poster: null,
    background: null, genres: [channel.genre], description: null, ...(channel.origin ? { country: channel.origin } : {}),
    ...(channel.markets ? { markets: channel.markets } : {}),
  }));
  return lineup.live;
}

function streamFor(region: string, [service, id]: Source) {
  const title = SERVICE_NAMES[service];
  switch (service) {
    case 'roku':
      return { title, url: `https://jmp2.uk/rok-${id}.m3u8`, behaviorHints: { proxyHeaders: { request: { 'User-Agent': 'rokuandroid' } } } };
    case 'samsung':
      return { title, url: `https://jmp2.uk/stvp-${id}`, behaviorHints: { proxyHeaders: { request: { 'User-Agent': 'okhttp/4.12.0' } } } };
    case 'plex':
      return { title, url: `https://${PLEX_HOST}/${region}/${encodeURIComponent(id)}` };
    case 'pluto':
      return { title, url: `https://${PLUTO_HOST}/${region}/${encodeURIComponent(id)}` };
  }
}

/** Answers the addon's manifest, catalog, meta and stream requests. */
export async function fastAddonJson(url: URL): Promise<unknown> {
  if (!lastEnv) throw new Error('Free TV is not ready.');
  const parts = /^\/v\d+\/([a-z]{2})(\/.*)$/.exec(decodeURIComponent(url.pathname));
  if (!parts) throw new Error('Not found.');
  const region = parts[1]!;
  const lineup = await fastLineup(lastEnv, region);
  if (!lineup) throw new Error('This country has no free TV lineup yet.');
  const path = parts[2]!;
  if (path === '/manifest.json') {
    const present = new Set(lineup.channels.map((channel) => channel.genre));
    return {
      id: fastManifestId(region), name: fastName(region), version: '1.0.0', types: ['tv'], resources: ['catalog', 'meta', 'stream'],
      description: 'Channels from Samsung TV Plus, Plex, The Roku Channel and Pluto TV.',
      catalogs: [{ type: 'tv', id: 'all', name: fastName(region), extra: [{ name: 'genre', options: GENRE_ORDER.filter((genre) => present.has(genre)) }, { name: 'search' }] }],
    };
  }
  const catalog = /^\/catalog\/tv\/all(?:\/(.+))?\.json$/.exec(path);
  if (catalog) {
    const extra = new URLSearchParams(catalog[1] ?? '');
    const genre = extra.get('genre');
    const search = extra.get('search')?.trim().toLowerCase();
    return {
      metas: lineup.channels
        .filter((channel) => (!genre || channel.genre === genre) && (!search || channel.name.toLowerCase().includes(search)))
        .map((channel) => meta(channel)),
    };
  }
  const item = /^\/(meta|stream)\/tv\/(.+)\.json$/.exec(path);
  const channel = item ? lineup.byId.get(item[2]!) : undefined;
  if (item && channel) {
    if (item[1] === 'meta') return { meta: meta(channel, true) };
    const ordered = [...channel.sources].sort((a, b) => SERVICE_ORDER.indexOf(a[0]) - SERVICE_ORDER.indexOf(b[0]));
    return { streams: ordered.map((source) => streamFor(region, source)) };
  }
  if (item) return item[1] === 'meta' ? { meta: null } : { streams: [] };
  throw new Error('Not found.');
}

// --- Pluto TV sessions and Plex tokens -----------------------------------------------------------

interface PlutoBoot { sessionToken: string; stitcherParams: string; servers: { stitcher: string } }

async function plutoBoot(forwardedFor?: string): Promise<PlutoBoot> {
  const params = new URLSearchParams({
    appName: 'web', appVersion: '9.10.0', deviceVersion: '133.0.0', deviceModel: 'web', deviceMake: 'chrome',
    deviceType: 'web', clientID: crypto.randomUUID(), clientModelNumber: '1.0.0', serverSideAds: 'false',
  });
  const res = await fetch(`https://boot.pluto.tv/v4/start?${params}`, {
    headers: { 'User-Agent': DESKTOP_UA, ...(forwardedFor ? { 'X-Forwarded-For': forwardedFor } : {}) }, signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Pluto TV answered ${res.status}.`);
  const boot = await res.json() as Partial<PlutoBoot>;
  if (!boot.sessionToken || !boot.stitcherParams || !boot.servers?.stitcher || !/^https:\/\//.test(boot.servers.stitcher)) {
    throw new Error('Pluto TV did not start a session.');
  }
  return boot as PlutoBoot;
}

let plexToken: string | null = null;

async function plexAnonymousToken(refresh = false): Promise<string> {
  const key = 'live:plex-token:v1';
  if (!refresh) {
    if (plexToken) return plexToken;
    const cached = await getEdgeCache<string>(key);
    if (cached) return (plexToken = cached);
  }
  const client = crypto.randomUUID().replace(/-/g, '');
  const res = await fetch(`https://clients.plex.tv/api/v2/users/anonymous?X-Plex-Product=Plex%20Web&X-Plex-Client-Identifier=${client}`, {
    method: 'POST',
    headers: {
      Accept: 'application/json', 'User-Agent': DESKTOP_UA, 'X-Plex-Product': 'Plex Web', 'X-Plex-Version': '4.150.0',
      'X-Plex-Client-Identifier': client, 'X-Plex-Platform': 'Web',
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Plex answered ${res.status}.`);
  const token = (await res.json() as { authToken?: string }).authToken;
  if (!token || !/^[\w-]{8,64}$/.test(token)) throw new Error('Plex did not return a token.');
  await setEdgeCache(key, token, 7 * 24 * 60 * 60);
  return (plexToken = token);
}

async function regionHeaders(region: string): Promise<RegionHeaders> {
  return (lastEnv ? (await fastLineup(lastEnv, region))?.headers : undefined) ?? {};
}

/** The real address behind a free TV stream link (Pluto: a fresh session each time). */
export async function resolveFastMedia(url: URL): Promise<{ url: string; headers?: Record<string, string> }> {
  // /<region>/<id>, or /<id> for links made before lineups had countries (US).
  const parts = decodeURIComponent(url.pathname).slice(1).split('/');
  const [region, id] = parts.length === 2 ? parts as [string, string] : ['us', parts[0] ?? ''];
  if (!/^[\w-]{3,80}$/.test(id) || !/^[a-z]{2}$/.test(region)) throw new Error('Unknown channel.');
  const headers = await regionHeaders(region);
  if (url.hostname === PLUTO_HOST) {
    const boot = await plutoBoot(headers.pluto);
    return {
      url: `${boot.servers.stitcher}/v2/stitch/hls/channel/${id}/master.m3u8?${boot.stitcherParams}&jwt=${encodeURIComponent(boot.sessionToken)}&masterJWTPassthrough=true`,
      headers: { 'User-Agent': DESKTOP_UA, ...(headers.pluto ? { 'X-Forwarded-For': headers.pluto } : {}) },
    };
  }
  if (url.hostname === PLEX_HOST) {
    return {
      url: `https://epg.provider.plex.tv/library/parts/${id}/?X-Plex-Token=${await plexAnonymousToken()}`,
      ...(headers.plex ? { headers: { 'X-Forwarded-For': headers.plex } } : {}),
    };
  }
  throw new Error('Unknown stream.');
}

/** Plex refused the token (it can expire): the next request gets a new one. */
export function forgetPlexToken() {
  plexToken = null;
}

// --- Guide listings ------------------------------------------------------------------------------

const clip = (value: unknown, max: number) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined);

// Pluto TV's API can refuse Cloudflare's servers; after a failure, listings come from Plex for a while.
let plutoDownUntil = 0;

async function plutoListings(ids: string[], startsAt: number, endsAt: number, forwardedFor?: string): Promise<Map<string, LiveProgramme[]>> {
  const out = new Map<string, LiveProgramme[]>();
  if (!ids.length) return out;
  if (Date.now() < plutoDownUntil) throw new Error('Pluto TV is unavailable.');
  const boot = await plutoBoot(forwardedFor).catch((error: unknown) => {
    plutoDownUntil = Date.now() + 10 * 60_000;
    throw error;
  });
  const params = new URLSearchParams({
    start: new Date(startsAt).toISOString(), channelIds: ids.join(','), duration: String(Math.ceil((endsAt - startsAt) / 60_000)),
  });
  const res = await fetch(`https://service-channels.clusters.pluto.tv/v2/guide/timelines?${params}`, {
    headers: { Authorization: `Bearer ${boot.sessionToken}`, 'User-Agent': DESKTOP_UA }, signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    plutoDownUntil = Date.now() + 10 * 60_000;
    throw new Error(`Pluto TV answered ${res.status}.`);
  }
  const body = await res.json() as { data?: Array<{ channelId?: string; timelines?: Array<{ _id?: string; start?: string; stop?: string; title?: string; episode?: { description?: string; name?: string } }> }> };
  for (const entry of body.data ?? []) {
    if (!entry.channelId) continue;
    out.set(entry.channelId, (entry.timelines ?? []).flatMap((item) => {
      const start = Date.parse(item.start ?? '');
      const stop = Date.parse(item.stop ?? '');
      const title = clip(item.title, 180);
      if (!title || !Number.isFinite(start) || !(stop > start)) return [];
      const episode = clip(item.episode?.name, 120);
      return [{
        id: item._id ?? String(start), title, startsAt: start, endsAt: stop,
        description: [episode && episode !== title ? episode : undefined, clip(item.episode?.description, 400)].filter(Boolean).join(' — ') || undefined,
      }];
    }));
  }
  return out;
}

async function plexListings(gridKey: string, startsAt: number, endsAt: number, forwardedFor?: string): Promise<LiveProgramme[]> {
  const days = [...new Set([startsAt, endsAt - 1].map((time) => new Date(time).toISOString().slice(0, 10)))];
  const token = await plexAnonymousToken();
  const lists = await Promise.all(days.map(async (date) => {
    const res = await fetch(`https://epg.provider.plex.tv/grid?channelGridKey=${encodeURIComponent(gridKey)}&date=${date}`, {
      headers: { Accept: 'application/json', 'X-Plex-Token': token, ...(forwardedFor ? { 'X-Forwarded-For': forwardedFor } : {}) },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 401) forgetPlexToken();
    if (!res.ok) throw new Error(`Plex answered ${res.status}.`);
    const body = await res.json() as { MediaContainer?: { Metadata?: Array<{ title?: string; grandparentTitle?: string; summary?: string; ratingKey?: string; Media?: Array<{ beginsAt?: number; endsAt?: number }> }> } };
    return (body.MediaContainer?.Metadata ?? []).flatMap((item) => (item.Media ?? []).flatMap((media) => {
      const start = (media.beginsAt ?? 0) * 1000;
      const stop = (media.endsAt ?? 0) * 1000;
      const show = clip(item.grandparentTitle, 180);
      const title = show ?? clip(item.title, 180);
      if (!title || !(stop > start) || stop <= startsAt || start >= endsAt) return [];
      return [{
        id: `${item.ratingKey ?? 'plex'}:${start}`, title, startsAt: start, endsAt: stop,
        description: [show ? clip(item.title, 120) : undefined, clip(item.summary, 400)].filter(Boolean).join(' — ') || undefined,
      }];
    }));
  }));
  return lists.flat();
}

/** Whether a Free US TV channel has a service that publishes listings (Pluto TV or Plex). */
export function fastHasListings(channelId: string, region = 'us'): boolean {
  const channel = lineupCache.get(region)?.lineup?.byId.get(channelId);
  const plutoDown = Date.now() < plutoDownUntil;
  return Boolean(channel?.sources.some(([service, , grid]) => (service === 'pluto' && !plutoDown) || (service === 'plex' && grid)));
}

/**
 * Listings for these channels (ids without the addon prefix) from Pluto TV or Plex. One Pluto
 * request covers every channel; Plex is asked per channel. Cached for ten minutes.
 */
export async function fastListings(env: AppBindings, region: string, ids: string[], startsAt: number, endsAt: number, ctx?: ExecutionContext): Promise<Map<string, LiveProgramme[]>> {
  const out = new Map<string, LiveProgramme[]>();
  const lineup = await fastLineup(env, region);
  if (!lineup) return out;
  const pending: FastChannel[] = [];
  for (const id of ids) {
    const cached = await getEdgeCache<LiveProgramme[]>(`live:fast-guide:v1:${id}:${startsAt}`);
    if (cached) out.set(id, cached);
    else if (lineup.byId.has(id)) pending.push(lineup.byId.get(id)!);
  }
  // Pluto answers every channel in one request; Plex is asked per channel, and also covers the
  // Pluto channels it carries when Pluto TV can't be reached.
  const plutoIds = new Map<string, string>();
  const plexGrid = new Map<string, string>();
  for (const channel of pending) {
    const pluto = channel.sources.find(([service]) => service === 'pluto');
    const plexSource = channel.sources.find(([service, , grid]) => service === 'plex' && grid);
    if (pluto) plutoIds.set(pluto[1], channel.id);
    if (plexSource) plexGrid.set(channel.id, plexSource[2]!);
  }
  const pluto = await plutoListings([...plutoIds.keys()], startsAt, endsAt, lineup.headers.pluto).catch(() => null);
  const coveredByPluto = new Set(pluto ? [...plutoIds.values()] : []);
  const plex = [...plexGrid].filter(([id]) => !coveredByPluto.has(id));
  const plexLists = await Promise.all(plex.map(([id, grid]) => plexListings(grid, startsAt, endsAt, lineup.headers.plex).then((list) => [id, list] as const).catch(() => null)));
  const found: Array<[string, LiveProgramme[]]> = [
    ...[...(pluto ?? new Map<string, LiveProgramme[]>())].flatMap(([plutoId, list]) => (plutoIds.has(plutoId) ? [[plutoIds.get(plutoId)!, list] as [string, LiveProgramme[]]] : [])),
    ...plexLists.filter((entry): entry is readonly [string, LiveProgramme[]] => entry !== null).map(([id, list]) => [id, list] as [string, LiveProgramme[]]),
  ];
  for (const [id, list] of found) {
    out.set(id, list);
    await setEdgeCache(`live:fast-guide:v1:${id}:${startsAt}`, list, 10 * 60, ctx);
  }
  return out;
}
