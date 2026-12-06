/** A Stremio-compatible addon that provides live TV channels (`tv` catalogs). */
export interface LiveAddon {
  id: string;
  name: string;
  manifestUrl: string;
  enabled: boolean;
  /** Configured with the LIVE_TV_ADDONS setting rather than added in the admin dashboard. */
  builtIn: boolean;
  /** Error from the last attempt to read the addon's manifest, if any. */
  error?: string | null;
}

export interface LiveChannel {
  /** `<addonId>:<channel id from the addon>`. */
  id: string;
  addonId: string;
  name: string;
  logo: string | null;
  poster: string | null;
  background: string | null;
  genres: string[];
  description: string | null;
  /** Best verified picture height across the channel's streams (null until checked). */
  quality?: number | null;
  /** Country the channel comes from, when it isn't the lineup's own (e.g. "ca" for CBC News in the US). */
  country?: string;
  /** Local station: the cities/states it serves (lowercase), e.g. ["charlotte", "north carolina"]. */
  markets?: string[];
  /** Serves the viewer's area (set when the profile has a location). */
  local?: boolean;
}

export interface LiveRow {
  /** `<addonId>:<catalog id>`. */
  id: string;
  title: string;
  addonName: string;
  channels: LiveChannel[];
  /** Total channels in the catalog; `channels` may be the first part of it. */
  total: number;
  /** Category filters the addon offers for this catalog, if any. */
  genres: string[];
  /** Set when the row shows one category of the catalog; "View all" opens on it. */
  genre?: string;
}

export interface LiveHomeResponse {
  configured: boolean;
  rows: LiveRow[];
  /** Every category the addons offer, for the Live TV settings (hidden ones included). */
  genres: string[];
}

export interface LiveCatalogResponse {
  row: LiveRow;
}

export interface LiveSearchResponse {
  channels: LiveChannel[];
}

export const LIVE_GUIDE_SLOT_MS = 30 * 60_000;
export const LIVE_GUIDE_WINDOW_MS = 6 * LIVE_GUIDE_SLOT_MS;

export function liveGuideStart(now: number) {
  return Math.floor(now / LIVE_GUIDE_SLOT_MS) * LIVE_GUIDE_SLOT_MS;
}

export interface LiveProgramme {
  id: string;
  title: string;
  description?: string;
  startsAt: number;
  endsAt: number;
  /** A stand-in block for a channel the guide has no listings for. */
  noListings?: boolean;
}

export interface LiveGuideRow {
  channel: LiveChannel;
  programmes: [LiveProgramme, ...LiveProgramme[]];
}

/** The programme to highlight in a channel list for the selected time window. */
export function liveGuideProgramme(programmes: LiveGuideRow['programmes'], from: number, now: number): LiveProgramme {
  const at = now >= from && now < from + LIVE_GUIDE_WINDOW_MS ? now : from;
  return programmes.find(({ startsAt, endsAt }) => startsAt <= at && at < endsAt)
    ?? programmes.find(({ startsAt }) => startsAt >= at)
    ?? programmes[0];
}

export interface LiveGuideResponse {
  startsAt: number;
  endsAt: number;
  /** Batch position for loading more rows as the guide scrolls. A batch can contain no playable channels. */
  page: number;
  pageCount: number;
  rows: LiveGuideRow[];
  listings: 'ready' | 'unconfigured' | 'unavailable' | 'empty';
}

export function appendLiveGuideBatch(previous: LiveGuideResponse | undefined, batch: LiveGuideResponse): LiveGuideResponse {
  if (!previous || batch.page === 0) return batch;
  const channels = new Map(previous.rows.map((row) => [row.channel.id, row]));
  for (const row of batch.rows) channels.set(row.channel.id, row);
  const rows = [...channels.values()];
  const listings = rows.length ? 'ready' : previous.listings === 'unavailable' ? 'unavailable' : batch.listings;
  return { ...batch, rows, listings };
}

export interface LiveGuideConfig {
  xmltvHost: string | null;
  /** Guide source used when no XMLTV feed is configured. */
  defaultHost?: string;
}

export type LiveStreamFormat = 'hls' | 'mpegts' | 'direct';

export interface LiveStream {
  id: string;
  title: string;
  format: LiveStreamFormat;
  /**
   * Authenticated Arrflix relay that applies the addon's headers and the profile's quality floor.
   */
  relayUrl: string;
  /** Verified picture height of the best variant (null when the source doesn't say). */
  height: number | null;
  /** Video codec of the best variant (e.g. `avc1.640028`, `hvc1.1.6.L120.B0`), when stated. */
  codec: string | null;
}

export interface LiveResolveResponse {
  channel: LiveChannel;
  streams: LiveStream[];
}

export interface LiveStatusResponse {
  available: boolean;
}

/** Result of checking channels' stream quality against the profile's minimum. */
export type LiveCheckStatus = 'ok' | 'below' | 'unknown';

export interface LiveCheckResponse {
  results: Record<string, { status: LiveCheckStatus; quality: number | null }>;
}

export interface AddLiveAddonRequest {
  manifestUrl: string;
}
