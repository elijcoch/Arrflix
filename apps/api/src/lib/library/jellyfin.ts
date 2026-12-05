import type { MediaType, StreamSource } from '@arrflix/shared';
import type { AppBindings } from '../../types';

const TIMEOUT_MS = 8000;
const encoder = new TextEncoder();

interface JellyfinMediaStream {
  Type: 'Video' | 'Audio' | 'Subtitle' | string;
  Index: number;
  Language?: string;
  DisplayTitle?: string;
  Codec?: string;
  Height?: number;
  IsDefault?: boolean;
}

interface JellyfinMediaSource {
  Id: string;
  Name?: string;
  Path?: string;
  Size?: number;
  Container?: string;
  MediaStreams?: JellyfinMediaStream[];
}

interface JellyfinItem {
  Id: string;
  Name: string;
  Type: string;
  ProductionYear?: number;
  IndexNumber?: number;
  ParentIndexNumber?: number;
  ProviderIds?: Record<string, string>;
  MediaSources?: JellyfinMediaSource[];
}

export interface LibraryMatch {
  itemId: string;
  mediaSource: JellyfinMediaSource;
  name: string;
}

/** ISO 639-2 (what Jellyfin stores) → ISO 639-1 for the languages Arrflix offers. */
const ISO_639_2: Record<string, string> = {
  eng: 'en', spa: 'es', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', ita: 'it', por: 'pt', rus: 'ru', ukr: 'uk',
  pol: 'pl', dut: 'nl', nld: 'nl', swe: 'sv', nor: 'no', dan: 'da', fin: 'fi', tur: 'tr', ara: 'ar', heb: 'he',
  hin: 'hi', tam: 'ta', tel: 'te', jpn: 'ja', kor: 'ko', chi: 'zh', zho: 'zh', tha: 'th', vie: 'vi', ind: 'id',
  cze: 'cs', ces: 'cs', hun: 'hu', gre: 'el', ell: 'el', rum: 'ro', ron: 'ro',
};

export function isJellyfinConfigured(env: AppBindings): boolean {
  return Boolean(env.JELLYFIN_URL?.trim() && env.JELLYFIN_API_KEY?.trim());
}

function baseUrl(env: AppBindings) {
  return env.JELLYFIN_URL!.trim().replace(/\/+$/, '');
}

async function jellyfinJson<T>(env: AppBindings, path: string): Promise<T> {
  const res = await fetch(`${baseUrl(env)}${path}`, {
    headers: { 'X-Emby-Token': env.JELLYFIN_API_KEY!.trim(), Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Media server request failed (${res.status})`);
  return (await res.json()) as T;
}

const matchesTmdb = (item: JellyfinItem, tmdbId: number) =>
  Object.entries(item.ProviderIds ?? {}).some(([key, value]) => key.toLowerCase() === 'tmdb' && value === String(tmdbId));

/** Find a movie or series in the library by TMDB id (falls back to a title search verified by TMDB id). */
async function findByTmdb(env: AppBindings, type: 'Movie' | 'Series', tmdbId: number, title?: string): Promise<JellyfinItem | null> {
  const fields = 'Fields=ProviderIds,MediaSources&Recursive=true&Limit=10';
  const byId = await jellyfinJson<{ Items: JellyfinItem[] }>(
    env, `/Items?IncludeItemTypes=${type}&AnyProviderIdEquals=${encodeURIComponent(`Tmdb.${tmdbId}`)}&${fields}`,
  ).catch(() => ({ Items: [] as JellyfinItem[] }));
  const hit = byId.Items.find((item) => matchesTmdb(item, tmdbId));
  if (hit || !title) return hit ?? null;
  const bySearch = await jellyfinJson<{ Items: JellyfinItem[] }>(
    env, `/Items?IncludeItemTypes=${type}&SearchTerm=${encodeURIComponent(title)}&${fields}`,
  );
  return bySearch.Items.find((item) => matchesTmdb(item, tmdbId)) ?? null;
}

export async function findLibraryMatch(
  env: AppBindings,
  query: { mediaType: MediaType; tmdbId: number; title?: string; season?: number; episode?: number },
): Promise<LibraryMatch | null> {
  if (query.mediaType === 'movie') {
    const movie = await findByTmdb(env, 'Movie', query.tmdbId, query.title);
    const source = movie?.MediaSources?.[0];
    return movie && source ? { itemId: movie.Id, mediaSource: source, name: movie.Name } : null;
  }
  if (query.season === undefined || query.episode === undefined) return null;
  const series = await findByTmdb(env, 'Series', query.tmdbId, query.title);
  if (!series) return null;
  const episodes = await jellyfinJson<{ Items: JellyfinItem[] }>(
    env, `/Shows/${encodeURIComponent(series.Id)}/Episodes?season=${query.season}&Fields=MediaSources`,
  );
  const episode = episodes.Items.find((item) => item.ParentIndexNumber === query.season && item.IndexNumber === query.episode);
  const source = episode?.MediaSources?.[0];
  return episode && source ? { itemId: episode.Id, mediaSource: source, name: `${series.Name} — ${episode.Name}` } : null;
}

export async function isInLibrary(env: AppBindings, mediaType: MediaType, tmdbId: number, title?: string): Promise<boolean> {
  return Boolean(await findByTmdb(env, mediaType === 'movie' ? 'Movie' : 'Series', tmdbId, title));
}

/** Describe a library file as a stream source so the player can show it alongside other sources. */
export function libraryStreamSource(match: LibraryMatch): StreamSource {
  const video = match.mediaSource.MediaStreams?.find((stream) => stream.Type === 'Video');
  const height = video?.Height ?? 0;
  const quality = height >= 1600 ? '2160p' : height >= 900 ? '1080p' : height >= 650 ? '720p' : height > 0 ? '480p' : 'unknown';
  const codec = video?.Codec?.toLowerCase() ?? '';
  return {
    id: `jellyfin_${match.itemId}`,
    provider: 'jellyfin',
    sourceType: 'library',
    title: match.mediaSource.Name || match.name,
    infoHash: null,
    fileName: match.mediaSource.Path?.split(/[\\/]/).pop() ?? null,
    sizeBytes: Number(match.mediaSource.Size || 0),
    quality,
    videoCodec: codec === 'h264' ? 'h264' : codec === 'hevc' || codec === 'h265' ? 'hevc' : codec === 'av1' ? 'av1' : 'unknown',
    audioCodec: 'unknown',
    audioProfile: 'other',
    cached: true,
    seeders: 0,
    score: Number.MAX_SAFE_INTEGER,
  };
}

async function sign(env: AppBindings, value: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(`arrflix-library:${env.JELLYFIN_API_KEY!.trim()}`),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(value));
  return Array.from(new Uint8Array(mac).slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Opaque playback handle: item id + HMAC, so the proxy only serves items Arrflix handed out. */
export async function createLibraryHandle(env: AppBindings, itemId: string): Promise<string> {
  return `${itemId}.${await sign(env, itemId)}`;
}

export async function verifyLibraryHandle(env: AppBindings, handle: string): Promise<string | null> {
  const match = handle.match(/^([A-Za-z0-9-]{1,64})\.([0-9a-f]{32})$/);
  if (!match) return null;
  return (await sign(env, match[1]!)) === match[2] ? match[1]! : null;
}

/**
 * HLS playlist URL (through the Worker proxy) that asks Jellyfin for browser-friendly
 * H.264/AAC, direct-streaming the video when it already is H.264, and picks the audio track
 * that best matches the viewer's languages.
 */
/**
 * ISO 639-1 codes of the audio tracks in a library file, or null when the file doesn't label its
 * audio languages (then it can't be ruled out).
 */
export function libraryAudioLanguages(match: LibraryMatch): string[] | null {
  const audio = (match.mediaSource.MediaStreams ?? []).filter((stream) => stream.Type === 'Audio');
  const languages = audio
    .map((stream) => stream.Language?.toLowerCase() ?? '')
    .filter((language) => language && language !== 'und')
    .map((language) => ISO_639_2[language] ?? language);
  return languages.length ? [...new Set(languages)] : null;
}

export async function libraryPlaybackUrl(env: AppBindings, match: LibraryMatch, audioLanguages: string[]): Promise<string> {
  const audio = (match.mediaSource.MediaStreams ?? []).filter((stream) => stream.Type === 'Audio');
  const preferred = audioLanguages
    .map((lang) => audio.find((stream) => ISO_639_2[stream.Language?.toLowerCase() ?? ''] === lang || stream.Language?.toLowerCase() === lang))
    .find(Boolean);
  const params = new URLSearchParams({
    MediaSourceId: match.mediaSource.Id,
    DeviceId: 'arrflix',
    PlaySessionId: crypto.randomUUID().replace(/-/g, ''),
    VideoCodec: 'h264',
    AudioCodec: 'aac',
    TranscodingMaxAudioChannels: '2',
    SegmentContainer: 'ts',
    MinSegments: '1',
    BreakOnNonKeyFrames: 'true',
  });
  if (preferred) params.set('AudioStreamIndex', String(preferred.Index));
  return `/api/stream/hls/lib/${await createLibraryHandle(env, match.itemId)}/master.m3u8?${params}`;
}

/**
 * Proxy a playlist or segment for a signed item. The API key is added here and stripped from
 * playlists, so it never reaches the viewer; relative playlist URLs resolve back to this route.
 */
export async function proxyLibraryRequest(env: AppBindings, itemId: string, rest: string, search: string, range?: string | null): Promise<Response> {
  const query = new URLSearchParams(search);
  query.delete('api_key');
  query.set('api_key', env.JELLYFIN_API_KEY!.trim());
  const upstream = await fetch(`${baseUrl(env)}/Videos/${encodeURIComponent(itemId)}/${rest}?${query}`, {
    headers: range ? { Range: range } : {},
  });
  const type = upstream.headers.get('Content-Type') ?? '';
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  for (const name of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges']) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (/mpegurl/i.test(type) || rest.endsWith('.m3u8')) {
    const text = (await upstream.text()).replace(/([?&])api_key=[^&\s"]*&?/gi, '$1').replace(/[?&](?=\s|"|$)/gm, '');
    headers.delete('Content-Length');
    return new Response(text, { status: upstream.status, headers });
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}
