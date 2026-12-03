import type { MediaType, RequestProviderId } from '@arrflix/shared';
import type { AppBindings } from '../../types';
import { fetchTmdbJson } from '../tmdb';

const TIMEOUT_MS = 10000;

export function activeRequestProvider(env: AppBindings): RequestProviderId | null {
  if (env.OVERSEERR_URL?.trim() && env.OVERSEERR_API_KEY?.trim()) return 'overseerr';
  if ((env.RADARR_URL?.trim() && env.RADARR_API_KEY?.trim()) || (env.SONARR_URL?.trim() && env.SONARR_API_KEY?.trim())) return 'arr';
  return null;
}

async function call<T>(url: string, apiKey: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: { 'X-Api-Key': apiKey, Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Request service returned ${res.status}${detail ? `: ${detail.slice(0, 160)}` : ''}`);
  }
  return (await res.json().catch(() => ({}))) as T;
}

const trim = (url: string) => url.trim().replace(/\/+$/, '');

// --- Overseerr / Jellyseerr ---------------------------------------------------

/** mediaInfo.status: 2 pending, 3 processing, 4 partially available, 5 available. */
async function overseerrStatus(env: AppBindings, mediaType: MediaType, tmdbId: number): Promise<boolean> {
  const info = await call<{ mediaInfo?: { status?: number; requests?: unknown[] } }>(
    `${trim(env.OVERSEERR_URL!)}/api/v1/${mediaType}/${tmdbId}`, env.OVERSEERR_API_KEY!.trim(),
  );
  return (info.mediaInfo?.status ?? 1) >= 2 || (info.mediaInfo?.requests?.length ?? 0) > 0;
}

async function overseerrRequest(env: AppBindings, mediaType: MediaType, tmdbId: number, season?: number) {
  await call(`${trim(env.OVERSEERR_URL!)}/api/v1/request`, env.OVERSEERR_API_KEY!.trim(), {
    method: 'POST',
    body: { mediaType, mediaId: tmdbId, ...(mediaType === 'tv' ? { seasons: season !== undefined ? [season] : 'all' } : {}) },
  });
}

// --- Radarr / Sonarr ----------------------------------------------------------

async function firstProfileAndRoot(base: string, key: string, profileOverride?: string, rootOverride?: string) {
  const [profiles, roots] = await Promise.all([
    profileOverride ? Promise.resolve([]) : call<Array<{ id: number }>>(`${base}/api/v3/qualityprofile`, key),
    rootOverride ? Promise.resolve([]) : call<Array<{ path: string }>>(`${base}/api/v3/rootfolder`, key),
  ]);
  const qualityProfileId = profileOverride ? Number(profileOverride) : profiles[0]?.id;
  const rootFolderPath = rootOverride || roots[0]?.path;
  if (!qualityProfileId || !rootFolderPath) throw new Error('Set up a quality profile and root folder in Radarr/Sonarr first.');
  return { qualityProfileId, rootFolderPath };
}

async function radarrRequest(env: AppBindings, tmdbId: number): Promise<'added' | 'exists'> {
  if (!env.RADARR_URL?.trim() || !env.RADARR_API_KEY?.trim()) throw new Error('Radarr is not configured.');
  const base = trim(env.RADARR_URL);
  const key = env.RADARR_API_KEY.trim();
  const existing = await call<unknown[]>(`${base}/api/v3/movie?tmdbId=${tmdbId}`, key);
  if (existing.length > 0) return 'exists';
  const movie = await call<Record<string, unknown>>(`${base}/api/v3/movie/lookup/tmdb?tmdbId=${tmdbId}`, key);
  const defaults = await firstProfileAndRoot(base, key, env.RADARR_QUALITY_PROFILE_ID, env.RADARR_ROOT_FOLDER);
  await call(`${base}/api/v3/movie`, key, {
    method: 'POST',
    body: { ...movie, ...defaults, monitored: true, minimumAvailability: 'released', addOptions: { searchForMovie: true } },
  });
  return 'added';
}

async function sonarrRequest(env: AppBindings, tvdbId: number, season?: number): Promise<'added' | 'exists'> {
  if (!env.SONARR_URL?.trim() || !env.SONARR_API_KEY?.trim()) throw new Error('Sonarr is not configured.');
  const base = trim(env.SONARR_URL);
  const key = env.SONARR_API_KEY.trim();
  const existing = await call<Array<{ id: number; seasons: Array<{ seasonNumber: number; monitored: boolean }> } & Record<string, unknown>>>(
    `${base}/api/v3/series?tvdbId=${tvdbId}`, key,
  );
  if (existing[0]) {
    if (season === undefined) return 'exists';
    const series = existing[0];
    await call(`${base}/api/v3/series/${series.id}`, key, {
      method: 'PUT',
      body: { ...series, seasons: series.seasons.map((s) => (s.seasonNumber === season ? { ...s, monitored: true } : s)) },
    });
    await call(`${base}/api/v3/command`, key, { method: 'POST', body: { name: 'SeasonSearch', seriesId: series.id, seasonNumber: season } });
    return 'added';
  }
  const [lookup] = await call<Array<Record<string, unknown> & { seasons?: Array<{ seasonNumber: number }> }>>(
    `${base}/api/v3/series/lookup?term=${encodeURIComponent(`tvdb:${tvdbId}`)}`, key,
  );
  if (!lookup) throw new Error('Sonarr could not find this show.');
  const defaults = await firstProfileAndRoot(base, key, env.SONARR_QUALITY_PROFILE_ID, env.SONARR_ROOT_FOLDER);
  await call(`${base}/api/v3/series`, key, {
    method: 'POST',
    body: {
      ...lookup, ...defaults, languageProfileId: 1, seasonFolder: true, monitored: true,
      seasons: (lookup.seasons ?? []).map((s) => ({ seasonNumber: s.seasonNumber, monitored: season === undefined ? s.seasonNumber > 0 : s.seasonNumber === season })),
      addOptions: { searchForMissingEpisodes: true },
    },
  });
  return 'added';
}

async function tvdbIdFor(env: AppBindings, tmdbId: number): Promise<number> {
  const ids = await fetchTmdbJson<{ tvdb_id?: number | null }>(env, `/tv/${tmdbId}/external_ids`, 24 * 60 * 60);
  if (!ids.tvdb_id) throw new Error('This show has no TVDB id, so Sonarr can’t add it.');
  return ids.tvdb_id;
}

/** Already requested/monitored? (best effort; false when the service can't be asked). */
export async function isRequested(env: AppBindings, mediaType: MediaType, tmdbId: number): Promise<boolean> {
  try {
    if (activeRequestProvider(env) === 'overseerr') return await overseerrStatus(env, mediaType, tmdbId);
    if (mediaType === 'movie' && env.RADARR_URL && env.RADARR_API_KEY) {
      return (await call<unknown[]>(`${trim(env.RADARR_URL)}/api/v3/movie?tmdbId=${tmdbId}`, env.RADARR_API_KEY.trim())).length > 0;
    }
    if (mediaType === 'tv' && env.SONARR_URL && env.SONARR_API_KEY) {
      const tvdbId = await tvdbIdFor(env, tmdbId);
      return (await call<unknown[]>(`${trim(env.SONARR_URL)}/api/v3/series?tvdbId=${tvdbId}`, env.SONARR_API_KEY.trim())).length > 0;
    }
  } catch {
    // Unknown status is shown as "not requested"; requesting again is harmless.
  }
  return false;
}

/** Ask the configured service to download a title (or one season). Returns a user-facing message. */
export async function requestMedia(env: AppBindings, mediaType: MediaType, tmdbId: number, season?: number): Promise<string> {
  const provider = activeRequestProvider(env);
  if (provider === 'overseerr') {
    await overseerrRequest(env, mediaType, tmdbId, season);
    return 'Requested. It will appear in your library once it downloads.';
  }
  if (provider === 'arr') {
    const result = mediaType === 'movie' ? await radarrRequest(env, tmdbId) : await sonarrRequest(env, await tvdbIdFor(env, tmdbId), season);
    return result === 'exists' ? 'Already being tracked; it will appear once it downloads.' : 'Requested. It will appear in your library once it downloads.';
  }
  throw new Error('Requests aren’t set up on this server.');
}
