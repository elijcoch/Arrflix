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
}

export interface LiveHomeResponse {
  configured: boolean;
  rows: LiveRow[];
}

export interface LiveCatalogResponse {
  row: LiveRow;
}

export interface LiveSearchResponse {
  channels: LiveChannel[];
}

export type LiveStreamFormat = 'hls' | 'mpegts' | 'direct';

export interface LiveStream {
  id: string;
  title: string;
  format: LiveStreamFormat;
  /** The addon's stream URL, for players that can fetch it directly (native apps). */
  url: string;
  /** Request headers the stream needs (from the addon's proxy hints), for native players. */
  headers?: Record<string, string>;
  /** The same stream through this server, for browsers blocked by the source's CORS rules. */
  relayUrl: string;
}

export interface LiveResolveResponse {
  channel: LiveChannel;
  streams: LiveStream[];
}

export interface LiveStatusResponse {
  available: boolean;
}

export interface AddLiveAddonRequest {
  manifestUrl: string;
}
