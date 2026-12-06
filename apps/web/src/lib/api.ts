import type {
  LiveAddon,
  LiveGuideConfig,
  LiveGuideResponse,
  LiveHomeResponse,
  LiveResolveResponse,
  LiveStatusResponse,
  AdminOverviewResponse,
  AdminDebridItemRef,
  AuthConfig,
  AuthSession,
  BulkDeleteDebridResponse,
  CatalogResponse,
  CreateInviteRequest,
  CreateInviteResponse,
  DeleteInviteHistoryResponse,
  DeleteInviteResponse,
  DeleteUserResponse,
  LibraryStatus,
  MediaDetails,
  MediaRequestResponse,
  MediaType,
  MyListItem,
  Profile,
  ProfilePinUpdate,
  ProfilePinVerification,
  PairingCodeResponse,
  ProfileUpdate,
  SignInResponse,
  SignOutResponse,
  SearchResponse,
  SeasonDetails,
  StreamResolveRequest,
  StreamResolveResponse,
  SubtitleTrack,
  DownloadStatus,
  User,
  WatchHistoryItem,
} from '@arrflix/shared';

export class ApiError extends Error {
  status: number;
  code?: string;
  details?: unknown;

  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

let profileUnlock: { profileId: string; token: string } | null = null;

export function setProfileUnlock(profileId: string, token: string | null) {
  profileUnlock = token ? { profileId, token } : null;
}

/** Fired with the profile id when that profile's PIN unlock has run out and the PIN must be entered again. */
export const PROFILE_RELOCK_EVENT = 'arrflix:profile-relock';

/** Unlock tokens are `<expiry seconds>.<signature>`; treat one as spent a little before the server does. */
export function profileUnlockExpiresAt(token: string): number {
  const seconds = Number(token.split('.')[0]);
  return Number.isFinite(seconds) ? seconds * 1000 - 30_000 : 0;
}

function requestProfileJson<T>(profileId: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('X-Profile-Id', profileId);
  if (profileUnlock?.profileId === profileId) {
    if (profileUnlockExpiresAt(profileUnlock.token) <= Date.now()) {
      window.dispatchEvent(new CustomEvent(PROFILE_RELOCK_EVENT, { detail: profileId }));
      return Promise.reject(new ApiError(403, 'Enter your profile PIN again to continue.', 'PROFILE_PIN_REQUIRED'));
    }
    headers.set('X-Profile-Unlock', profileUnlock.token);
  }
  return requestJson<T>(path, { ...init, headers });
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, {
    credentials: 'include',
    ...init,
    headers,
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({})) as {
      error?: string;
      code?: string;
      details?: unknown;
    };
    throw new ApiError(
      res.status,
      errBody.error || `Request failed (${res.status})`,
      errBody.code,
      errBody.details,
    );
  }

  return res.json() as Promise<T>;
}

export const api = {
  // Live TV (Stremio-compatible addons with "tv" catalogs)
  liveStatus: (profileId: string) => requestProfileJson<LiveStatusResponse>(profileId, '/api/live/status'),
  liveHome: (profileId: string, signal?: AbortSignal) => requestProfileJson<LiveHomeResponse>(profileId, '/api/live/home', { signal }),
  liveGuide: (profileId: string, from: number, page: number, query: string, signal: AbortSignal) => requestProfileJson<LiveGuideResponse>(
    profileId, `/api/live/guide?from=${from}&page=${page}&q=${encodeURIComponent(query)}`, { signal },
  ),
  liveResolve: (profileId: string, channelId: string, signal?: AbortSignal) => requestProfileJson<LiveResolveResponse>(
    profileId, '/api/live/resolve', { method: 'POST', body: JSON.stringify({ channelId }), signal },
  ),
  liveGuideConfig: (profileId: string) => requestProfileJson<LiveGuideConfig>(profileId, '/api/admin/live-guide'),
  setLiveGuideConfig: (profileId: string, xmltvUrl: string | null) => requestProfileJson<LiveGuideConfig>(
    profileId, '/api/admin/live-guide', { method: 'PUT', body: JSON.stringify({ xmltvUrl }) },
  ),
  listLiveAddons: (profileId: string) => requestProfileJson<{ addons: LiveAddon[] }>(profileId, '/api/admin/live-addons'),
  addLiveAddon: (profileId: string, manifestUrl: string) => requestProfileJson<{ addon: LiveAddon }>(
    profileId, '/api/admin/live-addons', { method: 'POST', body: JSON.stringify({ manifestUrl }) },
  ),
  setLiveAddonEnabled: (profileId: string, id: string, enabled: boolean) => requestProfileJson<{ ok: true }>(
    profileId, `/api/admin/live-addons/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ enabled }) },
  ),
  removeLiveAddon: (profileId: string, id: string) => requestProfileJson<{ ok: true }>(
    profileId, `/api/admin/live-addons/${encodeURIComponent(id)}`, { method: 'DELETE' },
  ),

  // Auth & Invites
  getSession: () => requestJson<AuthSession>('/api/auth/me'),
  getAuthConfig: () => requestJson<AuthConfig>('/api/auth/config'),
  startEmailSignIn: (email: string) =>
    requestJson<{ ok: true }>('/api/auth/email/start', { method: 'POST', body: JSON.stringify({ email }) }),
  verifyEmailSignIn: (email: string, code: string) =>
    requestJson<SignInResponse>('/api/auth/email/verify', { method: 'POST', body: JSON.stringify({ email, code, client: 'web' }) }),
  verifyPairingCode: (code: string) =>
    requestJson<SignInResponse>('/api/auth/pair/verify', { method: 'POST', body: JSON.stringify({ code, client: 'web' }) }),
  verifyOwnerCode: (email: string, code: string) =>
    requestJson<SignInResponse>('/api/auth/owner/verify', { method: 'POST', body: JSON.stringify({ email, code, client: 'web' }) }),
  startPairing: () => requestJson<PairingCodeResponse>('/api/auth/pair/start', { method: 'POST' }),
  getLibraryStatus: (mediaType: MediaType, tmdbId: number) =>
    requestJson<LibraryStatus>(`/api/library/status/${mediaType}/${tmdbId}`),
  requestMedia: (profileId: string, payload: { mediaType: MediaType; tmdbId: number; season?: number }) =>
    requestProfileJson<MediaRequestResponse>(profileId, '/api/library/request', { method: 'POST', body: JSON.stringify(payload) }),
  signOut: () => requestJson<SignOutResponse>('/api/auth/logout', { method: 'POST' }),
  previewInvite: (token: string) =>
    requestJson<{
      status: string;
      valid: boolean;
      authEmail: string;
      invitedEmail?: string | null;
      alreadyMember?: boolean;
    }>(`/api/invites/preview/${encodeURIComponent(token)}`),
  acceptInvite: (token?: string) =>
    requestJson<AuthSession>('/api/invites/accept', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),

  // Profiles
  listProfiles: () => requestJson<{ profiles: Profile[] }>('/api/profiles'),
  createProfile: (payload: { name: string; avatarUrl?: string; isKids?: boolean }) =>
    requestJson<{ profile: Profile }>('/api/profiles', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateProfile: (id: string, payload: ProfileUpdate) =>
    requestProfileJson<{ profile: Profile }>(id, `/api/profiles/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteProfile: (id: string) =>
    requestJson<{ deleted: boolean; id: string }>(`/api/profiles/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  verifyProfilePin: (id: string, pin: string) =>
    requestJson<ProfilePinVerification>(`/api/profiles/${encodeURIComponent(id)}/verify-pin`, {
      method: 'POST',
      body: JSON.stringify({ pin }),
    }),
  updateProfilePin: (id: string, payload: ProfilePinUpdate) =>
    requestJson<{ profile: Profile }>(`/api/profiles/${encodeURIComponent(id)}/pin`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  // Watch History & My List
  getContinueWatching: (profileId: string) =>
    requestProfileJson<{ items: WatchHistoryItem[] }>(profileId,
      `/api/history?profileId=${encodeURIComponent(profileId)}&continueWatching=1&limit=25`,
    ),
  getTitleHistory: (mediaType: MediaType, tmdbId: number, profileId: string) =>
    requestProfileJson<{ items: WatchHistoryItem[] }>(profileId,
      `/api/history/title/${mediaType}/${tmdbId}?profileId=${encodeURIComponent(profileId)}`,
    ),
  saveWatchHistory: (
    payload: {
      profileId: string;
      tmdbId: number;
      mediaType: MediaType;
      season?: number | null;
      episode?: number | null;
      progressSeconds: number;
      durationSeconds: number;
      title?: string | null;
      posterPath?: string | null;
      backdropPath?: string | null;
      episodeName?: string | null;
    },
    keepalive = false,
  ) =>
    requestProfileJson<{ item: WatchHistoryItem }>(payload.profileId, '/api/history', {
      method: 'POST',
      body: JSON.stringify(payload),
      keepalive,
    }),
  removeHistoryItem: (id: string, profileId: string) =>
    requestProfileJson<{ deleted: boolean }>(profileId, `/api/history/${encodeURIComponent(id)}?profileId=${encodeURIComponent(profileId)}`, {
      method: 'DELETE',
    }),

  getMyList: (profileId: string) =>
    requestProfileJson<{ items: MyListItem[] }>(profileId, `/api/my-list?profileId=${encodeURIComponent(profileId)}`),
  addToMyList: (payload: {
    profileId: string;
    tmdbId: number;
    mediaType: MediaType;
    title?: string | null;
    posterPath?: string | null;
    backdropPath?: string | null;
    voteAverage?: number | null;
    releaseDate?: string | null;
  }) =>
    requestProfileJson<{ item: MyListItem }>(payload.profileId, '/api/my-list', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  removeFromMyList: (mediaType: MediaType, tmdbId: number, profileId: string) =>
    requestProfileJson<{ deleted: boolean }>(profileId,
      `/api/my-list/${mediaType}/${tmdbId}?profileId=${encodeURIComponent(profileId)}`,
      { method: 'DELETE' },
    ),

  // TMDB Catalogs
  getCatalog: (tab: 'home' | 'anime' | 'movies' | 'tv', profileId?: string, signal?: AbortSignal) => {
    const qs = profileId ? `?profileId=${encodeURIComponent(profileId)}` : '';
    const path = `/api/tmdb/${tab}${qs}`;
    const init: RequestInit = { cache: 'no-cache', signal };
    return profileId
      ? requestProfileJson<CatalogResponse>(profileId, path, init)
      : requestJson<CatalogResponse>(path, init);
  },
  searchCatalog: (query: string, profileId?: string, page = 1) => {
    const params = new URLSearchParams({ q: query, page: String(page) });
    if (profileId) params.set('profileId', profileId);
    const path = `/api/tmdb/search?${params.toString()}`;
    return profileId
      ? requestProfileJson<SearchResponse>(profileId, path)
      : requestJson<SearchResponse>(path);
  },
  getMediaDetails: (mediaType: MediaType, tmdbId: number, profileId?: string) => {
    const qs = profileId ? `?profileId=${encodeURIComponent(profileId)}` : '';
    const path = `/api/tmdb/details/${mediaType}/${tmdbId}${qs}`;
    return profileId
      ? requestProfileJson<MediaDetails>(profileId, path)
      : requestJson<MediaDetails>(path);
  },
  getSeasonDetails: (tmdbId: number, seasonNumber: number, profileId?: string) => {
    const qs = profileId ? `?profileId=${encodeURIComponent(profileId)}` : '';
    const path = `/api/tmdb/tv/${tmdbId}/season/${seasonNumber}${qs}`;
    return profileId
      ? requestProfileJson<SeasonDetails>(profileId, path)
      : requestJson<SeasonDetails>(path);
  },

  // Streaming & Subtitles
  resolveStream: (payload: StreamResolveRequest, signal?: AbortSignal) => {
    const init: RequestInit = {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    };
    return payload.profileId
      ? requestProfileJson<StreamResolveResponse>(payload.profileId, '/api/stream/resolve', init)
      : requestJson<StreamResolveResponse>('/api/stream/resolve', init);
  },
  getStreamStatus: (
    downloadId: string,
    mediaType: 'torrent' | 'usenet',
    season?: number,
    episode?: number,
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams({ mediaType });
    if (season !== undefined) params.set('season', String(season));
    if (episode !== undefined) params.set('episode', String(episode));
    return requestJson<DownloadStatus>(`/api/stream/status/${encodeURIComponent(downloadId)}?${params.toString()}`, { signal });
  },
  sendStreamHeartbeat: (infoHash?: string | null) =>
    infoHash
      ? requestJson<{ ok: boolean }>('/api/stream/heartbeat', {
          method: 'POST',
          body: JSON.stringify({ infoHash }),
        }).catch(() => ({ ok: false }))
      : Promise.resolve({ ok: true }),
  getSubtitles: (params: {
    tmdbId: number;
    mediaType: MediaType;
    imdbId?: string | null;
    season?: number;
    episode?: number;
    lang?: string;
    release?: string | null;
    /** OpenSubtitles fingerprint of the playing file. */
    hash?: string | null;
  }) => {
    const qs = new URLSearchParams({
      tmdbId: String(params.tmdbId),
      mediaType: params.mediaType,
      lang: params.lang || 'en',
    });
    if (params.imdbId) qs.set('imdbId', params.imdbId);
    if (params.season !== undefined) qs.set('season', String(params.season));
    if (params.episode !== undefined) qs.set('episode', String(params.episode));
    if (params.release) qs.set('release', params.release);
    if (params.hash) qs.set('hash', params.hash);
    return requestJson<{ tracks: SubtitleTrack[] }>(`/api/subtitles?${qs.toString()}`);
  },

  // Admin
  getAdminOverview: (profileId: string) => requestProfileJson<AdminOverviewResponse>(profileId, '/api/admin/overview'),
  createInvite: (profileId: string, payload: CreateInviteRequest) =>
    requestProfileJson<CreateInviteResponse>(profileId, '/api/admin/invites', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  revokeInvite: (profileId: string, id: string) =>
    requestProfileJson<{ revoked: boolean }>(profileId, `/api/admin/invites/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  deleteInvite: (profileId: string, id: string) =>
    requestProfileJson<DeleteInviteResponse>(profileId, `/api/admin/invites/${encodeURIComponent(id)}?permanent=1`, {
      method: 'DELETE',
    }),
  deleteInviteHistory: (profileId: string) =>
    requestProfileJson<DeleteInviteHistoryResponse>(profileId, '/api/admin/invites/history', {
      method: 'DELETE',
    }),
  revokeUser: (profileId: string, id: string) =>
    requestProfileJson<{ user: User }>(profileId, `/api/admin/users/${encodeURIComponent(id)}/revoke`, {
      method: 'PATCH',
    }),
  restoreUser: (profileId: string, id: string) =>
    requestProfileJson<{ user: User }>(profileId, `/api/admin/users/${encodeURIComponent(id)}/restore`, {
      method: 'PATCH',
    }),
  deleteUser: (profileId: string, id: string) =>
    requestProfileJson<DeleteUserResponse>(profileId, `/api/admin/users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  runDebridCleanup: (profileId: string, forceExpiredOnly = false) =>
    requestProfileJson<{ deletedCount: number; skippedActiveCount: number; errors: string[]; timestamp: string }>(profileId,
      '/api/admin/debrid/cleanup',
      {
        method: 'POST',
        body: JSON.stringify({ forceExpiredOnly }),
      },
    ),
  bulkDeleteDebridItems: (profileId: string, items: AdminDebridItemRef[]) =>
    requestProfileJson<BulkDeleteDebridResponse>(profileId, '/api/admin/debrid/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ items }),
    }),
  deleteDebridItem: (profileId: string, type: 'torrent' | 'usenet', id: string) =>
    requestProfileJson<{ deleted: boolean }>(profileId, `/api/admin/debrid/${type}/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
};
