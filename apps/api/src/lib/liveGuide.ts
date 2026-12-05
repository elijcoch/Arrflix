import {
  LIVE_GUIDE_WINDOW_MS, liveGuideStart, type LiveGuideConfig, type LiveGuideResponse, type LiveGuideRow,
  type LiveChannel, type LiveProgramme, type PlaybackPreferences,
} from '@arrflix/shared';
import { SaxesParser } from 'saxes';
import { getEdgeCache, setEdgeCache } from './edgeCache';
import { EPG_PW_US_CHANNELS } from './epgPwUsChannels';
import { addonGuide, channelPreferences, guideStreamHeight, LiveError, liveGuideLineup, liveHttpUrl } from './live';
import { fastHasListings, fastLineup, fastListings, fastRegionOf, isFastAddonId } from './liveFast';
import type { AppBindings } from '../types';

const HOUR = 3_600_000;
// Leave room for each channel's schedule, stream list, and media probes in one Worker request.
const BATCH_SIZE = 6;
const UTC_DAY = 24 * HOUR;
const MAX_XML_MIB = 256;
const MAX_XML_BYTES = MAX_XML_MIB * 1024 * 1024;
const XMLTV_TIMEOUT_MS = 45_000;
const XMLTV_TTL_SECONDS = 30 * 60;
/** Used when no feed is configured: EPG.pw has per-channel US listings (mapped in epgPwUsChannels). */
const DEFAULT_GUIDE_FEED = 'https://epg.pw/xmltv/epg_US.xml';
/** Shown for channels the guide has no listings for, so every channel stays reachable. */
const NO_LISTINGS_TITLE = 'Live programming';

type XmltvChannel = { id: string; names: string[] };
type XmltvGuide = { channels: XmltvChannel[]; programmes: Array<LiveProgramme & { channelId: string }> };
type XmltvDraft = { channelId: string; startsAt: number; endsAt: number; title: string; description: string };
type XmltvLineup = { ids: Set<string>; names: Set<string> };

function xmltvLineup(channels: LiveChannel[]): XmltvLineup {
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const channel of channels) {
    ids.add(channel.id.slice(channel.addonId.length + 1));
    names.add(nameKey(channel.name));
  }
  return { ids, names };
}

function xmltvTime(value: string | undefined): number {
  const parts = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4}|Z|UTC)?$/i.exec(value?.trim() ?? '');
  if (!parts) return NaN;
  const [, year, month, day, hour, minute, second = '00', offset] = parts;
  const zone = offset?.length === 5 ? `${offset.slice(0, 3)}:${offset.slice(3)}` : 'Z';
  return Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}${zone}`);
}

async function xmltvBody(response: Response): Promise<ReadableStream<Uint8Array>> {
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new LiveError(`The guide provider returned HTTP ${response.status}.`);
  }
  if (!response.body) throw new LiveError('The guide provider returned an empty feed.');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const signature: number[] = [];
  while (signature.length < 2) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (!chunk.value.length) continue;
    chunks.push(chunk.value);
    signature.push(...chunk.value.subarray(0, 2 - signature.length));
  }
  if (!signature.length) throw new LiveError('The guide provider returned an empty feed.');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { for (const chunk of chunks) controller.enqueue(chunk); },
    async pull(controller) {
      const next = await reader.read();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return signature[0] === 0x1f && signature[1] === 0x8b
    ? stream.pipeThrough(new DecompressionStream('gzip'))
    : stream;
}

async function parseXmltv(stream: ReadableStream<Uint8Array>, now: number, lineup: XmltvLineup): Promise<XmltvGuide> {
  const guide: XmltvGuide = { channels: [], programmes: [] };
  const matchedIds = new Set<string>();
  const parser = new SaxesParser();
  let channel: XmltvChannel | undefined;
  let programme: XmltvDraft | undefined;
  let field = '';
  let value = '';
  let depth = 0;
  let hasChannels = false;
  parser.on('error', () => {
    throw new LiveError('The guide feed couldn’t be read as XMLTV. Feeds covering every country are too large for a Cloudflare Worker; use one country’s feed, such as https://epg.pw/xmltv/epg_US.xml.gz.');
  });
  parser.on('opentag', ({ name, attributes }) => {
    depth++;
    if (depth === 1 && name !== 'tv') throw new LiveError('The source did not return an XMLTV document.');
    if (depth === 2 && name === 'channel' && attributes.id) channel = { id: attributes.id, names: [] };
    if (depth === 2 && name === 'programme' && (matchedIds.has(attributes.channel ?? '') || lineup.ids.has(attributes.channel ?? ''))) {
      const startsAt = xmltvTime(attributes.start);
      const endsAt = xmltvTime(attributes.stop);
      if (endsAt > startsAt && endsAt > now - 8 * HOUR && startsAt < now + 74 * HOUR) {
        programme = { channelId: attributes.channel!, startsAt, endsAt, title: '', description: '' };
      }
    }
    if (depth === 3 && ((channel && name === 'display-name') || (programme && (name === 'title' || name === 'desc')))) {
      field = name;
      value = '';
    }
  });
  const text = (chunk: string) => { if (field && value.length < 500) value += chunk.slice(0, 500 - value.length); };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', ({ name }) => {
    if (depth === 3 && field === name) {
      const content = value.trim();
      if (channel && name === 'display-name' && content && channel.names.length < 12) channel.names.push(content);
      if (programme && content) {
        if (name === 'title' && !programme.title) programme.title = content.slice(0, 180);
        if (name === 'desc' && !programme.description) programme.description = content;
      }
      field = '';
    }
    if (depth === 2 && name === 'channel' && channel) {
      hasChannels = true;
      if (guide.channels.length < 8000 && (lineup.ids.has(channel.id) || channel.names.some((name) => lineup.names.has(nameKey(name))))) {
        matchedIds.add(channel.id);
        guide.channels.push(channel);
      }
      channel = undefined;
    }
    if (depth === 2 && name === 'programme' && programme) {
      if (programme.title && guide.programmes.length < 60_000) {
        guide.programmes.push({ ...programme, id: String(programme.startsAt) });
      }
      programme = undefined;
    }
    depth--;
  });

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_XML_BYTES) throw new LiveError(`The XMLTV feed exceeds ${MAX_XML_MIB} MiB after decompression. Use a smaller feed or a shorter channel list.`);
      parser.write(decoder.decode(next.value, { stream: true }));
    }
    parser.write(decoder.decode()).close();
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  if (!hasChannels) throw new LiveError('The XMLTV feed did not contain any channels.');
  return guide;
}

async function xmltvUrl(env: AppBindings) {
  const row = await env.DB.prepare('SELECT xmltv_url FROM live_guide_config WHERE id = 1').first<{ xmltv_url: string }>();
  return row?.xmltv_url ?? null;
}

export async function liveGuideConfig(env: AppBindings): Promise<LiveGuideConfig> {
  const url = await xmltvUrl(env);
  return { xmltvHost: url ? new URL(url).hostname : null, defaultHost: new URL(DEFAULT_GUIDE_FEED).hostname };
}

export async function setLiveGuideConfig(env: AppBindings, input: string | null, ctx?: ExecutionContext): Promise<LiveGuideConfig> {
  if (input === null) {
    await env.DB.prepare('DELETE FROM live_guide_config WHERE id = 1').run();
    return { xmltvHost: null };
  }
  let url: URL;
  try { url = liveHttpUrl(input.trim()); } catch { throw new LiveError('Enter a valid XMLTV feed URL.', 400); }
  // EPG.pw's all-country file is hundreds of megabytes: more than a Worker may download and parse.
  if (url.hostname === 'epg.pw' && /^\/xmltv\/epg\.xml(?:\.gz)?$/.test(url.pathname)) {
    throw new LiveError('That EPG.pw feed covers every country and is too large to load. Use a country’s feed instead, such as https://epg.pw/xmltv/epg_US.xml.gz (the US guide).', 400);
  }
  try {
    if (isEpgPwUsFeed(url)) {
      await getEpgPwChannelDay('464745', Date.now(), ctx);
    } else {
      const lineup = await liveGuideLineup(env, undefined, ctx).catch(() => null);
      await getXmltv(url.toString(), lineup?.allChannels ?? [], ctx, true);
    }
  } catch (error) {
    if (error instanceof LiveError) throw new LiveError(error.message, 400);
    throw new LiveError('Couldn’t download the XMLTV feed. Check that the URL is reachable and try again.', 400);
  }
  await env.DB.prepare('INSERT OR REPLACE INTO live_guide_config (id, xmltv_url) VALUES (1, ?)').bind(url.toString()).run();
  return { xmltvHost: url.hostname };
}

async function getXmltv(url: string, channels: LiveChannel[], ctx?: ExecutionContext, refresh = false): Promise<XmltvGuide> {
  const lineup = xmltvLineup(channels);
  const identity = JSON.stringify([url, [...lineup.ids].sort(), [...lineup.names].sort()]);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity)));
  const key = `live:xmltv:v2:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  if (!refresh) {
    const cached = await getEdgeCache<XmltvGuide>(key);
    if (cached) return cached;
  }
  const signal = AbortSignal.timeout(XMLTV_TIMEOUT_MS);
  let guide: XmltvGuide;
  try {
    const response = await fetch(url, { headers: { 'Accept-Encoding': 'gzip' }, signal });
    guide = await parseXmltv(await xmltvBody(response), Date.now(), lineup);
  } catch (error) {
    if (signal.aborted) throw new LiveError('The guide provider took too long to finish sending the feed. Try again or use a smaller feed.');
    throw error;
  }
  await setEdgeCache(key, guide, XMLTV_TTL_SECONDS, ctx);
  return guide;
}

function isEpgPwUsFeed(url: URL) {
  return url.origin === 'https://epg.pw' && !url.search && /^\/xmltv\/epg_US\.xml(?:\.gz)?$/.test(url.pathname);
}

async function getEpgPwChannelDay(channelId: string, day: number, ctx?: ExecutionContext): Promise<LiveProgramme[]> {
  const date = new Date(day).toISOString().slice(0, 10).replace(/-/g, '');
  const key = `live:epg-pw:us:v1:${channelId}:${date}`;
  const cached = await getEdgeCache<LiveProgramme[]>(key);
  if (cached) return cached;
  const url = new URL('https://epg.pw/api/epg.xml');
  url.search = new URLSearchParams({ lang: 'en', date, channel_id: channelId }).toString();
  const response = await fetch(url, { signal: AbortSignal.timeout(6000) });
  const parsed = await parseXmltv(await xmltvBody(response), Date.now(), { ids: new Set([channelId]), names: new Set() });
  if (parsed.channels.length !== 1 || parsed.channels[0]?.id !== channelId) {
    throw new LiveError('The guide provider returned an unexpected channel.');
  }
  const programmes = parsed.programmes.map(({ channelId: _, ...programme }) => programme);
  await setEdgeCache(key, programmes, XMLTV_TTL_SECONDS, ctx);
  return programmes;
}

async function getEpgPwUsGuide(channelIds: string[], startsAt: number, endsAt: number, ctx?: ExecutionContext) {
  const startDay = Math.floor(startsAt / UTC_DAY) * UTC_DAY;
  const endDay = Math.floor((endsAt - 1) / UTC_DAY) * UTC_DAY;
  const days = startDay !== endDay ? [startDay, endDay] : startsAt - startDay < LIVE_GUIDE_WINDOW_MS
    ? [startDay - UTC_DAY, startDay] : [startDay];
  const needed = [...new Set(channelIds)].flatMap((id) => days.map((day) => ({ id, day })));
  const byId = new Map<string, LiveProgramme[]>();
  let failed = false;
  // Leave connections available for the viewer’s native addon schedules.
  for (let offset = 0; offset < needed.length; offset += 4) {
    const results = await Promise.all(needed.slice(offset, offset + 4).map(async ({ id, day }) => {
      const programmes = await getEpgPwChannelDay(id, day, ctx).catch(() => null);
      return { id, programmes };
    }));
    for (const { id, programmes } of results) {
      if (!programmes) { failed = true; continue; }
      const items = byId.get(id) ?? [];
      items.push(...programmes.filter((programme) => programme.endsAt > startsAt && programme.startsAt < endsAt));
      byId.set(id, items);
    }
  }
  return { byId, failed };
}

function nameKey(value: string): string {
  return value.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]/gu, '');
}

function xmltvIndex(guide: XmltvGuide | null, startsAt: number, endsAt: number) {
  const names = new Map<string, string | null>();
  const channels = new Set<string>();
  const byChannel = new Map<string, LiveProgramme[]>();
  for (const channel of guide?.channels ?? []) {
    channels.add(channel.id);
    for (const alias of channel.names) {
      const name = nameKey(alias);
      if (name && (!names.has(name) || names.get(name) !== channel.id)) names.set(name, names.has(name) ? null : channel.id);
    }
  }
  for (const { channelId, ...programme } of guide?.programmes ?? []) {
    if (programme.endsAt <= startsAt || programme.startsAt >= endsAt) continue;
    const existing = byChannel.get(channelId);
    if (existing) existing.push(programme);
    else byChannel.set(channelId, [programme]);
  }
  return { channels, names, byChannel };
}

export async function liveGuide(env: AppBindings, prefs: PlaybackPreferences, query: {
  from?: string; page?: string; q?: string;
}, ctx?: ExecutionContext): Promise<LiveGuideResponse> {
  const now = Date.now();
  const requested = query.from ? Number(query.from) : now;
  if (!Number.isFinite(requested) || requested < now - 8 * HOUR || requested > now + 72 * HOUR) {
    throw new LiveError('Choose a time within the guide’s available window.', 400);
  }
  const startsAt = liveGuideStart(requested);
  const endsAt = startsAt + LIVE_GUIDE_WINDOW_MS;
  const [{ channels, allChannels, sources, addons }, configured] = await Promise.all([liveGuideLineup(env, prefs, ctx), xmltvUrl(env)]);
  const feed = configured ?? DEFAULT_GUIDE_FEED;
  const epgPw = Boolean(feed && isEpgPwUsFeed(new URL(feed)));
  const term = query.q?.trim().slice(0, 80).toLowerCase();
  const lineup = term ? channels.filter((channel) => channel.name.toLowerCase().includes(term)) : channels;
  const ids = new Set(lineup.map((channel) => channel.addonId));
  const dates = new Set([startsAt, endsAt - 1].map((date) => new Date(date).toISOString().slice(0, 10)));
  const activeSources = sources.filter(({ addon }) => ids.has(addon.id)).slice(0, 6);
  const [xml, native] = await Promise.all([
    feed && !epgPw ? getXmltv(feed, allChannels, ctx).catch(() => null) : Promise.resolve(null),
    Promise.all(activeSources.flatMap(({ addon, catalog }) => [...dates].map((date) => addonGuide(addon, catalog, date, ctx).catch(() => null)))),
  ]);
  const nativeByChannel = new Map<string, LiveProgramme[]>();
  for (const list of native) for (const row of list ?? []) {
    const current = nativeByChannel.get(row.id);
    if (current) current.push(...row.programmes);
    else nativeByChannel.set(row.id, row.programmes);
  }
  const indexed = xmltvIndex(xml, startsAt, endsAt);
  // Which Free US TV channels have listings is in the lineup (the catalog may come from cache).
  const fastAddon = addons.find(({ id }) => isFastAddonId(id));
  const fastRegion = fastAddon ? fastRegionOf(fastAddon.id) : 'us';
  if (fastAddon) await fastLineup(env, fastRegion);
  const candidates = lineup.flatMap((channel) => {
    const nativeProgrammes = nativeByChannel.get(channel.id)?.filter((item) => item.endsAt > startsAt && item.startsAt < endsAt) ?? [];
    const rawId = channel.id.slice(channel.addonId.length + 1);
    const id = indexed.channels.has(rawId) ? rawId : indexed.names.get(nameKey(channel.name));
    const fallback = (id ? indexed.byChannel.get(id) : undefined) ?? [];
    const programmes = nativeProgrammes.length ? nativeProgrammes : fallback;
    const name = channel.name.trim().toLowerCase();
    // Free US TV channels on Pluto TV or Plex get those services' own listings (fetched per page).
    const fast = isFastAddonId(channel.addonId) && !programmes.length && fastHasListings(rawId, fastRegion) ? rawId : undefined;
    const epgPwId = epgPw && !programmes.length && !fast && Object.hasOwn(EPG_PW_US_CHANNELS, name) ? EPG_PW_US_CHANNELS[name] : undefined;
    const listed = Boolean(programmes.length || epgPwId || fast);
    // The guide lists channels that have listings; a search also finds the rest, and the
    // viewer's local stations always show (most local news has no published schedule).
    return listed || term || channel.local ? [{ channel, programmes, epgPwId, fast, listed }] : [];
  })
    .sort((a, b) => Number(Boolean(b.channel.local)) - Number(Boolean(a.channel.local)) || Number(b.listed) - Number(a.listed));
  const pageCount = Math.max(1, Math.ceil(candidates.length / BATCH_SIZE));
  const requestedPage = Number(query.page);
  const page = Math.min(pageCount - 1, Number.isSafeInteger(requestedPage) ? Math.max(0, requestedPage) : 0);
  const selected = candidates.slice(page * BATCH_SIZE, (page + 1) * BATCH_SIZE);
  // EPG.pw requires a request per channel and day, so only look up this page's schedules.
  const epgPwIds = selected.flatMap(({ epgPwId }) => epgPwId ? [epgPwId] : []);
  const fastIds = selected.flatMap(({ fast }) => (fast ? [fast] : []));
  const [epgPwGuide, fastGuide] = await Promise.all([
    epgPwIds.length ? getEpgPwUsGuide(epgPwIds, startsAt, endsAt, ctx) : Promise.resolve(null),
    fastIds.length ? fastListings(env, fastRegion, fastIds, startsAt, endsAt, ctx).catch(() => null) : Promise.resolve(null),
  ]);
  const checked = await Promise.all(selected.map(async ({ channel, programmes: known, epgPwId, fast }): Promise<LiveGuideRow | null> => {
    const programmes = (epgPwId ? epgPwGuide?.byId.get(epgPwId) ?? [] : fast ? fastGuide?.get(fast) ?? [] : known)
      .filter((item) => item.endsAt > startsAt && item.startsAt < endsAt);
    const unique = new Map(programmes.map((item) => [`${item.startsAt}:${item.endsAt}:${item.title}`, item]));
    const listed = [...unique.values()].sort((a, b) => a.startsAt - b.startsAt).slice(0, 32);
    // No listings came back: only a search shows the channel (as a "Live programming" block).
    if (!listed.length && !term && !channel.local) return null;
    const [first, ...rest] = listed.length ? listed : [{ id: `live:${startsAt}`, title: NO_LISTINGS_TITLE, startsAt, endsAt, noListings: true }];
    const addon = addons.find(({ id }) => id === channel.addonId);
    if (!first || !addon) return null;
    const height = await guideStreamHeight(addon, channel.id, channelPreferences(channel, prefs), ctx).catch(() => null);
    return height === null ? null : { channel: { ...channel, quality: height || null }, programmes: [first, ...rest] };
  }));
  const rows = checked.filter((row) => row !== null);
  const failed = (epgPw ? epgPwGuide?.failed : Boolean(feed && !xml)) || native.some((listing) => listing === null);
  const listings = rows.length ? 'ready' : failed ? 'unavailable' : 'empty';
  return { startsAt, endsAt, page, pageCount, rows, listings };
}
