import type { DownloadStatus, PlaybackFile, StreamResolveResponse, StreamSource } from '@arrflix/shared';
import type { AppBindings } from '../types';
import { getDebridProvider, InvalidVideoSourceError, type DebridItem, type DebridKind, type DebridProvider } from './debrid';
import { getEdgeCache, setEdgeCache } from './edgeCache';
import { labelHasPhrase } from './anime';
import { selectBestVideoFile } from './ranker';

const DOWNLOAD_CONTEXT_TTL_SECONDS = 4 * 60 * 60;
const WATCH_MARKER_TTL_SECONDS = 4 * 60 * 60;
// Players heartbeat every 15–60s; KV's free tier allows only 1,000 writes/day, so a fresh
// marker is left alone and rewritten at most once per hour while a title keeps playing.
const WATCH_MARKER_REFRESH_MS = 60 * 60 * 1000;
const WATCH_HASH_PATTERN = /^[a-z0-9]{32,64}$/i;

/** What the player asked for, remembered while a download finishes so polling can pick the right file. */
interface DownloadResolveContext {
  absoluteEpisode?: number;
  relativeEpisode?: number;
  episodeName?: string;
  title?: string;
  isAnime?: boolean;
  preferredAudioIndex?: number;
  preferredAudioLanguages?: string[];
  hash?: string;
  queued?: boolean;
  runtimeMinutes?: number | null;
  isTv?: boolean;
  alternateEpisodes?: Array<[number, number]>;
  otherArcPhrases?: string[][];
  /** Arrflix added this release itself, so it may remove it if it proves unplayable. */
  addedByArrflix?: boolean;
}

export interface ResolveOptions {
  season?: number;
  episode?: number;
  relativeEpisode?: number;
  absoluteEpisode?: number;
  episodeName?: string;
  title?: string;
  clientIp?: string;
  preferredAudioIndex?: number;
  preferredAudioLanguages?: string[];
  isAnime?: boolean;
  runtimeMinutes?: number | null;
  /** Ask for the direct file link instead of transcoded HLS. */
  directPlayback?: boolean;
  /** Other labels for the same episode, and other arcs' names, from `resolveEpisodeIdentity`. */
  alternateEpisodes?: Array<[number, number]>;
  otherArcPhrases?: string[][];
  ctx?: ExecutionContext;
}

/** Mark a release hash as actively watched in KV so scheduled cleanup preserves it. */
export async function markActiveWatchHash(cache: KVNamespace, hash?: string | null): Promise<void> {
  const trimmed = hash?.trim();
  if (!trimmed || !WATCH_HASH_PATTERN.test(trimmed)) return;
  const key = `watching:${trimmed.toLowerCase()}`;
  try {
    const markedAt = Date.parse((await cache.get(key)) ?? '');
    if (Number.isFinite(markedAt) && Date.now() - markedAt < WATCH_MARKER_REFRESH_MS) return;
    await cache.put(key, new Date().toISOString(), { expirationTtl: WATCH_MARKER_TTL_SECONDS });
  } catch {
    console.warn('Could not refresh watch marker.');
  }
}

function contextKey(provider: string, kind: DebridKind, id: string, season?: number, episode?: number) {
  return `dl:ctx:v3:${provider}:${kind}:${id}:${season ?? '-'}:${episode ?? '-'}`;
}

function queuedKey(provider: string, kind: DebridKind, id: string) {
  return `dl:queue:${provider}:${kind}:${id}`;
}

/** A ready item whose file list is still empty hasn't been indexed yet; it isn't proof the release is unplayable. */
function filesPending(item: DebridItem) {
  return Array.isArray(item.files) && item.files.length === 0;
}

/** Describe the chosen file so the player can look up subtitles timed for it. */
function playbackFile(item: DebridItem, fileId: string): PlaybackFile | undefined {
  const file = item.files?.find((entry) => entry.id === fileId);
  if (!file) return undefined;
  return { name: file.name.split('/').pop() || file.name, size: file.size, movieHash: file.movieHash ?? null };
}

function pickFileId(item: DebridItem, season: number | undefined, episode: number | undefined, context: DownloadResolveContext, fallback?: number | null) {
  const files = item.files ?? [];
  const chosen = selectBestVideoFile(files, season, episode, {
    absoluteEpisode: context.absoluteEpisode,
    relativeEpisode: context.relativeEpisode,
    episodeName: context.episodeName,
    title: context.title,
    isAnime: context.isAnime,
    runtimeMinutes: context.runtimeMinutes,
    alternateEpisodes: context.alternateEpisodes,
    rejectFile: context.otherArcPhrases?.length ? (path) => labelHasPhrase(path, context.otherArcPhrases!) : undefined,
  });
  if (item.files && !chosen) {
    throw new InvalidVideoSourceError('Selected release does not contain a matching full feature or episode video file.');
  }
  return chosen?.id ?? (fallback != null ? String(fallback) : '0');
}

/**
 * Add (or reuse) the selected release in the active debrid account. Returns a playable URL when
 * the release is ready, otherwise a download status the client polls.
 */
export async function resolveOrQueueSource(
  env: AppBindings,
  source: StreamSource,
  alternatives: StreamSource[],
  options: ResolveOptions,
  provider: DebridProvider = getDebridProvider(env),
): Promise<StreamResolveResponse> {
  const added: { id?: string } = {};
  try {
    return await resolveOrQueueSourceOnce(env, source, alternatives, options, provider, added);
  } catch (err) {
    // Don't leave releases Arrflix just added, and that turned out to be unplayable, in the debrid account.
    if (err instanceof InvalidVideoSourceError && added.id && source.sourceType !== 'library') {
      await provider.remove(source.sourceType, added.id).catch(() => console.warn('Could not remove an unplayable release.'));
    }
    throw err;
  }
}

async function resolveOrQueueSourceOnce(
  env: AppBindings,
  source: StreamSource,
  alternatives: StreamSource[],
  options: ResolveOptions,
  provider: DebridProvider,
  added: { id?: string },
): Promise<StreamResolveResponse> {
  if (source.sourceType === 'library') throw new Error('Library sources are played from the media server, not a debrid service.');
  const kind: DebridKind = source.sourceType;
  const isTv = options.season !== undefined || options.episode !== undefined;
  const context: DownloadResolveContext = {
    absoluteEpisode: options.absoluteEpisode,
    relativeEpisode: options.relativeEpisode,
    episodeName: options.episodeName,
    title: options.title,
    isAnime: options.isAnime,
    preferredAudioIndex: options.preferredAudioIndex,
    preferredAudioLanguages: options.preferredAudioLanguages,
    hash: source.infoHash ?? undefined,
    runtimeMinutes: options.runtimeMinutes,
    isTv,
    alternateEpisodes: options.alternateEpisodes,
    otherArcPhrases: options.otherArcPhrases,
  };

  let existing = source.infoHash ? await provider.findByHash(kind, source.infoHash) : null;
  if (!existing) {
    const created = await provider.add(source);
    if (!created.queued) added.id = created.id;
    context.addedByArrflix = true;
    context.hash = created.hash ?? context.hash;
    context.queued = created.queued;
    if (created.queued && context.hash) {
      await env.CACHE.put(queuedKey(provider.id, kind, created.id), context.hash, { expirationTtl: DOWNLOAD_CONTEXT_TTL_SECONDS })
        .catch(() => console.warn('Could not save debrid queue mapping.'));
    }
    if (!created.queued) {
      try {
        existing = await provider.getById(kind, created.id, { hash: context.hash });
      } catch (err) {
        if (err instanceof InvalidVideoSourceError) throw err;
        // Creation succeeded; the client polls the returned ID if the provider is briefly unavailable.
      }
    }
    if (!existing) {
      await setEdgeCache(contextKey(provider.id, kind, created.id, options.season, options.episode), context, DOWNLOAD_CONTEXT_TTL_SECONDS, options.ctx);
      return {
        status: 'downloading', provider: provider.id, downloadId: created.id, mediaType: kind,
        progress: 0, downloadState: 'queued', selectedSource: source, alternatives,
      };
    }
  }

  await markActiveWatchHash(env.CACHE, existing.hash || source.infoHash);

  // Right after a release is added, TorBox can report it ready before listing its files.
  for (let retry = 0; retry < 3 && existing.ready && filesPending(existing); retry += 1) {
    await new Promise((resolve) => setTimeout(resolve, 750));
    existing = (await provider.getById(kind, existing.id, { hash: existing.hash || context.hash }).catch(() => null)) ?? existing;
  }

  if (!existing.ready || filesPending(existing)) {
    context.hash = existing.hash || context.hash;
    await setEdgeCache(contextKey(provider.id, kind, existing.id, options.season, options.episode), context, DOWNLOAD_CONTEXT_TTL_SECONDS, options.ctx);
    return {
      status: 'downloading', provider: provider.id, downloadId: existing.id, mediaType: kind,
      progress: existing.progress, downloadState: existing.state || 'downloading', selectedSource: source, alternatives,
    };
  }

  const fileId = pickFileId(existing, options.season, options.episode, context, source.fileId);
  const playback = await provider.getPlayback(existing, fileId, {
    clientIp: options.clientIp,
    preferredAudioIndex: options.preferredAudioIndex,
    preferredAudioLanguages: options.preferredAudioLanguages,
    isTv,
    runtimeMinutes: options.runtimeMinutes,
    directPlayback: options.directPlayback,
  });

  return {
    status: 'ready', provider: provider.id, playbackUrl: playback.url, playbackFormat: playback.format,
    selectedSource: source, alternatives, downloadId: existing.id, fileId, mediaType: kind,
    audioTracks: playback.audioTracks, selectedAudioIndex: playback.selectedAudioIndex,
    file: playbackFile(existing, fileId),
  };
}

/** Poll a debrid download and resolve playback automatically once it is ready. */
export async function getDownloadProgressAndMaybeResolve(
  env: AppBindings,
  downloadId: string,
  kind: DebridKind,
  options: { season?: number; episode?: number; clientIp?: string },
  provider: DebridProvider = getDebridProvider(env),
): Promise<DownloadStatus | null> {
  const context = (await getEdgeCache<DownloadResolveContext>(
    contextKey(provider.id, kind, downloadId, options.season, options.episode),
  )) ?? {};
  const queueHash = !context.hash
    ? await env.CACHE.get(queuedKey(provider.id, kind, downloadId)).catch(() => null)
    : null;
  const item = await provider.getById(kind, downloadId, {
    hash: context.hash ?? queueHash ?? undefined,
    queued: context.queued === true || Boolean(queueHash),
  });
  if (!item) return null;

  const status: DownloadStatus = {
    // Keep reporting the ID the client polls until playback is ready (TorBox queue IDs change on activation).
    downloadId,
    mediaType: kind,
    name: item.name,
    progress: item.progress,
    downloadSpeed: item.downloadSpeed,
    uploadSpeed: item.uploadSpeed,
    seeds: item.seeds,
    etaSeconds: item.etaSeconds,
    downloadState: item.state,
    ready: false,
    playbackUrl: null,
    playbackFormat: null,
    fileId: null,
  };
  if (!item.ready || filesPending(item)) return status;

  try {
    const fileId = pickFileId(item, options.season, options.episode, context);
    const playback = await provider.getPlayback(item, fileId, {
      clientIp: options.clientIp,
      preferredAudioIndex: context.preferredAudioIndex,
      preferredAudioLanguages: context.preferredAudioLanguages,
      isTv: context.isTv ?? (options.season !== undefined || options.episode !== undefined),
      runtimeMinutes: context.runtimeMinutes,
    });
    await markActiveWatchHash(env.CACHE, item.hash || context.hash);
    return {
      ...status, downloadId: item.id, ready: true, playbackUrl: playback.url, playbackFormat: playback.format, fileId,
      audioTracks: playback.audioTracks, selectedAudioIndex: playback.selectedAudioIndex,
      file: playbackFile(item, fileId),
    };
  } catch (err) {
    if (!(err instanceof InvalidVideoSourceError)) throw err;
    if (context.addedByArrflix) {
      await provider.remove(kind, item.id).catch(() => console.warn('Could not remove an unplayable release.'));
    }
    return { ...status, downloadState: 'invalid_source', error: err.message };
  }
}
