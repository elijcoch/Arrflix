import type {
  AuthConfig,
  AuthSession,
  CatalogResponse,
  MediaDetails,
  MediaType,
  MyListItem,
  PairingCodeResponse,
  PlaybackPreferences,
  Profile,
  ProfilePinUpdate,
  ProfilePinVerification,
  SearchResponse,
  SeasonDetails,
  StreamResolveRequest,
  StreamResolveResponse,
  DownloadStatus,
  SignInRequest,
  SignInResponse,
  SubtitleTrack,
  WatchHistoryItem,
  LiveGuideResponse,
  LiveHomeResponse,
  LiveResolveResponse,
  LiveStatusResponse,
} from '@arrflix/shared';
import { fetch } from 'expo/fetch';
import { Platform } from 'react-native';

/** How this device appears in the server's list of signed-in devices. */
export const DEVICE_NAME = Platform.OS === 'android'
  ? `Arrflix for Android${typeof Platform.constants === 'object' && 'Model' in Platform.constants ? ` (${String(Platform.constants.Model)})` : ''}`
  : 'Arrflix for iPhone';

export type BrowseCatalog = 'movies' | 'tv' | 'anime';

/** A signed-in server: either a Cloudflare Access cookie or an Arrflix session token. */
export type Login = { server: string; kind: 'access' | 'session'; token: string };

/** Server address prefilled on the sign-in screen (set EXPO_PUBLIC_ARRFLIX_URL when building). */
export const DEFAULT_SERVER = process.env.EXPO_PUBLIC_ARRFLIX_URL ?? '';

export function isAccessHost(hostname: string) {
  return hostname.endsWith('.cloudflareaccess.com');
}

/** Turn what the user typed into an https origin, or null when it isn't a usable address. */
export function normalizeServer(input: string): string | null {
  const trimmed = input.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Ask a server how people sign in. 'access' means Cloudflare Access guards it (web sign-in flow). */
export async function fetchAuthConfig(server: string): Promise<AuthConfig | 'access'> {
  const response = await fetch(`${server}/api/auth/config`, {
    headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'manual',
  });
  const location = response.headers.get('location');
  if ((response.status >= 300 && response.status < 400 && location && isAccessHost(new URL(location, server).hostname))
    || isAccessHost(new URL(response.url || server).hostname)) {
    return 'access';
  }
  if (!response.ok) throw new ApiError(response.status, 'That address didn’t respond like an Arrflix server.');
  const config = await response.json().catch(() => null) as AuthConfig | null;
  if (!config || typeof config.emailLogin !== 'boolean') {
    throw new ApiError(500, 'That address didn’t respond like an Arrflix server.');
  }
  return config.accessEnabled ? 'access' : config;
}

/** Call a public sign-in endpoint and return the session token it issues. */
export async function signInRequest(
  server: string,
  path: 'auth/email/start' | 'auth/email/verify' | 'auth/pair/verify' | 'auth/owner/verify',
  body: Partial<SignInRequest>,
): Promise<string | null> {
  const response = await fetch(`${server}/api/${path}`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, client: 'app', deviceName: DEVICE_NAME }),
    credentials: 'omit',
  });
  const data = await response.json().catch(() => null) as (SignInResponse & { error?: string; code?: string }) | null;
  if (!response.ok) throw new ApiError(response.status, data?.error ?? `Arrflix returned ${response.status}.`, data?.code);
  return data?.token ?? null;
}

type ProfileAccess = { profile: Profile; unlockToken: string | null };
type HistoryUpdate = Pick<WatchHistoryItem, 'tmdbId' | 'mediaType' | 'season' | 'episode'
  | 'progressSeconds' | 'durationSeconds' | 'title' | 'posterPath' | 'backdropPath' | 'episodeName'>;

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

export function makeApi(login: Login, access: ProfileAccess | null, onExpired?: () => void) {
  const profileId = access?.profile.id;
  /** The sign-in credential, for requests made outside `request` (e.g. by the video player). */
  function authHeaders(): Record<string, string> {
    return login.kind === 'access' ? { Cookie: `CF_Authorization=${login.token}` } : { Authorization: `Bearer ${login.token}` };
  }

  async function request<T>(path: string, options?: {
    method?: 'GET' | 'POST' | 'DELETE' | 'PUT' | 'PATCH';
    body?: object;
    signal?: AbortSignal;
    revalidate?: boolean;
  }): Promise<T> {
    const url = new URL(`${login.server}/api/${path}`);
    const headers = new Headers({ Accept: 'application/json' });
    for (const [name, value] of Object.entries(authHeaders())) headers.set(name, value);
    if (profileId) headers.set('X-Profile-Id', profileId);
    if (access?.unlockToken) headers.set('X-Profile-Unlock', access.unlockToken);
    if (options?.body) headers.set('Content-Type', 'application/json');
    if (options?.revalidate) headers.set('Cache-Control', 'no-cache');

    const response = await fetch(url.toString(), {
      method: options?.method ?? 'GET',
      body: options?.body ? JSON.stringify(options.body) : undefined,
      signal: options?.signal,
      headers,
      credentials: 'omit',
      redirect: 'manual',
    });
    const location = response.headers.get('location');
    const redirectHost = location ? new URL(location, url).hostname : '';
    const accessRedirect = response.status >= 300 && response.status < 400
      && isAccessHost(redirectHost);
    if (response.status === 401 || accessRedirect
      || (response.url && isAccessHost(new URL(response.url).hostname))) {
      onExpired?.();
      throw new ApiError(401, 'Your session expired. Sign in again to continue.');
    }
    if (!response.ok) {
      const data = await response.json().catch(() => null) as {
        error?: string;
        code?: string;
        details?: unknown;
      } | null;
      throw new ApiError(response.status, data?.error ?? `Arrflix returned ${response.status}.`, data?.code, data?.details);
    }
    return await response.json() as T;
  }

  return {
    server: login.server,
    loginKind: login.kind,
    authHeaders,
    session: () => request<AuthSession>('auth/me'),
    browse: (catalog: BrowseCatalog, signal?: AbortSignal) => request<CatalogResponse>(`tmdb/${catalog}`, { signal, revalidate: true }),
    updatePreferences: (id: string, preferences: Partial<PlaybackPreferences>) => request<{ profile: Profile }>(
      `profiles/${encodeURIComponent(id)}`, { method: 'PATCH', body: { preferences } },
    ),
    linkDevice: () => request<PairingCodeResponse>('auth/pair/start', { method: 'POST' }),
    liveStatus: (signal?: AbortSignal) => request<LiveStatusResponse>('live/status', { signal }),
    liveHome: (signal?: AbortSignal) => request<LiveHomeResponse>('live/home', { signal }),
    liveGuide: (from: number, page: number, query: string, signal?: AbortSignal) => request<LiveGuideResponse>(
      `live/guide?from=${from}&page=${page}&q=${encodeURIComponent(query)}`, { signal },
    ),
    liveResolve: (channelId: string, signal: AbortSignal) => request<LiveResolveResponse>('live/resolve', { method: 'POST', body: { channelId }, signal }),
    subtitles: (params: {
      tmdbId: number; mediaType: MediaType; imdbId?: string | null; season?: number; episode?: number;
      languages: string[]; release?: string | null; hash?: string | null;
    }, signal?: AbortSignal) => {
      const query = new URLSearchParams({
        tmdbId: String(params.tmdbId), mediaType: params.mediaType, lang: params.languages.slice(0, 5).join(',') || 'en',
      });
      if (params.imdbId) query.set('imdbId', params.imdbId);
      if (params.season !== undefined) query.set('season', String(params.season));
      if (params.episode !== undefined) query.set('episode', String(params.episode));
      if (params.release) query.set('release', params.release.slice(0, 300));
      if (params.hash) query.set('hash', params.hash);
      return request<{ tracks: SubtitleTrack[] }>(`subtitles?${query}`, { signal });
    },
    /** Download a subtitle track as WebVTT text (track URLs point at this server). */
    subtitleText: async (track: SubtitleTrack, signal?: AbortSignal) => {
      const url = new URL(track.url, login.server);
      if (url.origin !== login.server) throw new Error('Unexpected subtitle address.');
      const response = await fetch(url.toString(), { headers: authHeaders(), signal, credentials: 'omit' });
      if (!response.ok) throw new ApiError(response.status, 'Couldn’t load these subtitles.');
      return response.text();
    },
    signOut: () => request<{ ok: true }>('auth/logout', { method: 'POST' }),
    profiles: (signal?: AbortSignal) => request<{ profiles: Profile[] }>('profiles', { signal }),
    verifyPin: (id: string, pin: string) => request<ProfilePinVerification>(
      `profiles/${encodeURIComponent(id)}/verify-pin`, { method: 'POST', body: { pin } },
    ),
    updatePin: (id: string, body: ProfilePinUpdate) => request<{ profile: Profile }>(
      `profiles/${encodeURIComponent(id)}/pin`, { method: 'PUT', body },
    ),
    catalog: (signal?: AbortSignal) => request<CatalogResponse>('tmdb/home', { signal, revalidate: true }),
    search: (query: string, page: number, signal?: AbortSignal) => request<SearchResponse>(
      `tmdb/search?${new URLSearchParams({ q: query, page: String(page) })}`, { signal },
    ),
    details: (type: MediaType, id: number, signal?: AbortSignal) => request<MediaDetails>(
      `tmdb/details/${type}/${id}`, { signal },
    ),
    season: (id: number, season: number, signal?: AbortSignal) => request<SeasonDetails>(
      `tmdb/tv/${id}/season/${season}`, { signal },
    ),
    continueWatching: (signal?: AbortSignal) => request<{ items: WatchHistoryItem[] }>(
      `history?profileId=${encodeURIComponent(profileId ?? '')}&continueWatching=1&limit=25`, { signal },
    ),
    titleHistory: (type: MediaType, id: number, signal?: AbortSignal) => request<{ items: WatchHistoryItem[] }>(
      `history/title/${type}/${id}?profileId=${encodeURIComponent(profileId ?? '')}`, { signal },
    ),
    saveHistory: (body: HistoryUpdate) => request<{ item: WatchHistoryItem }>('history', {
      method: 'POST', body: { ...body, profileId },
    }),
    myList: (signal?: AbortSignal) => request<{ items: MyListItem[] }>(
      `my-list?profileId=${encodeURIComponent(profileId ?? '')}`, { signal },
    ),
    addToList: (item: MediaDetails) => request<{ item: MyListItem }>('my-list', {
      method: 'POST',
      body: {
        profileId, tmdbId: item.id, mediaType: item.mediaType, title: item.title,
        posterPath: item.posterPath, backdropPath: item.backdropPath,
        voteAverage: item.voteAverage, releaseDate: item.releaseDate,
      },
    }),
    removeFromList: (type: MediaType, id: number) => request<{ deleted: boolean }>(
      `my-list/${type}/${id}?profileId=${encodeURIComponent(profileId ?? '')}`, { method: 'DELETE' },
    ),
    resolve: (body: StreamResolveRequest, signal: AbortSignal) => request<StreamResolveResponse>(
      'stream/resolve', { method: 'POST', body: { ...body, profileId }, signal },
    ),
    streamStatus: (
      id: string, type: 'torrent' | 'usenet', season: number | undefined, episode: number | undefined,
      signal: AbortSignal,
    ) => {
      const params = new URLSearchParams({ mediaType: type });
      if (season !== undefined) params.set('season', String(season));
      if (episode !== undefined) params.set('episode', String(episode));
      return request<DownloadStatus>(`stream/status/${id}?${params}`, { signal });
    },
    heartbeat: (infoHash: string) => request<{ ok: boolean }>('stream/heartbeat', {
      method: 'POST', body: { infoHash },
    }),
  };
}

export type ArrflixApi = ReturnType<typeof makeApi>;
