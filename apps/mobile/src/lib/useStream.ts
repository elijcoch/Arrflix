import type { PlaybackFile, PlaybackFormat, StreamAudioTrack, StreamResolveRequest, StreamSource } from '@arrflix/shared';
import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { ApiError, errorMessage, type ArrflixApi } from './api';

export type EpisodeNumber = { season: number; episode: number };

export type ReadyStream = {
  uri: string;
  format: PlaybackFormat;
  /** Request headers the player must send (only ever for this server's own relay URLs). */
  headers?: Record<string, string>;
  audioTracks: StreamAudioTrack[];
  selectedAudioIndex: number;
  file?: PlaybackFile;
  /** True when this is the direct-file fallback after the converted (HLS) stream failed. */
  direct: boolean;
};

type Status = {
  selected?: StreamSource;
  alternatives: StreamSource[];
  downloading?: { progress: number; state: string; eta?: number | null; speed?: number; seeds?: number; isTorrent?: boolean };
  ready?: ReadyStream;
  error?: string;
};

type Choice = { source?: string; audioIndex?: number; direct?: boolean; attempt: number };

const initialStatus: Status = { alternatives: [] };

/**
 * Picks the URL the native player opens.
 *
 * Android (and anything that isn't iOS): ExoPlayer sends the same headers to every request, including the CDN that serves HLS
 * segments, so it never gets the session. It uses the server's signed, time-limited URL instead,
 * except for a direct-file relay, which only ever talks to this server.
 * iOS: AVPlayer reads a cookie scoped to the playlist route (see prepareManifest).
 */
function playbackTarget(
  api: ArrflixApi,
  url: string,
  format: PlaybackFormat,
  signedUrl: string | undefined,
): { uri: string; headers?: Record<string, string>; needsCookie: boolean } {
  const resolved = new URL(url, api.server);
  if (resolved.protocol !== 'https:' || resolved.username || resolved.password) {
    throw new Error('The debrid service returned an unsupported playback URL.');
  }
  if (resolved.origin !== api.server) return { uri: resolved.toString(), needsCookie: false };

  const relayedHls = format === 'hls' && /^\/api\/stream\/hls\/(?:[^/]+\/playlist|lib\/[^/]+\/master)\.m3u8$/.test(resolved.pathname);
  const relayedFile = format === 'direct' && /^\/api\/stream\/direct\/[0-9a-f-]{36}$/i.test(resolved.pathname);
  if (!relayedHls && !relayedFile) throw new Error('The debrid service did not provide a stream for this source.');

  if (Platform.OS !== 'ios') {
    // Behind Cloudflare Access, the signed path only works with an Access bypass for it; a direct
    // relay with the Access cookie works either way and never reaches the CDN.
    if (relayedFile && api.loginKind === 'access') return { uri: resolved.toString(), headers: api.authHeaders(), needsCookie: false };
    if (signedUrl) return { uri: new URL(signedUrl, api.server).toString(), needsCookie: false };
    if (relayedFile) return { uri: resolved.toString(), headers: api.authHeaders(), needsCookie: false };
    throw new Error('This server did not provide a playable link for Android. Update your Arrflix server.');
  }
  return { uri: resolved.toString(), needsCookie: true };
}

export function useStream(
  api: ArrflixApi,
  request: StreamResolveRequest,
  prepareManifest: () => Promise<boolean>,
) {
  const [status, setStatus] = useState<Status>(initialStatus);
  const [choice, setChoice] = useState<Choice>({ attempt: 0 });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let pollTimer: ReturnType<typeof setTimeout>;
    let failures = 0;
    setStatus((previous) => ({ selected: previous.selected, alternatives: previous.alternatives }));

    function fail(error: unknown) {
      if (signal.aborted) return;
      const options = error instanceof ApiError && error.details && typeof error.details === 'object'
        && 'alternatives' in error.details && Array.isArray(error.details.alternatives)
        ? error.details.alternatives as StreamSource[] : undefined;
      setStatus((previous) => ({
        selected: previous.selected,
        alternatives: options ?? previous.alternatives,
        error: errorMessage(error),
      }));
    }

    async function ready(
      result: {
        playbackUrl: string; playbackFormat: PlaybackFormat; castPlaybackUrl?: string;
        audioTracks?: StreamAudioTrack[]; selectedAudioIndex?: number; file?: PlaybackFile;
      },
      selected: StreamSource,
      alternatives: StreamSource[],
    ) {
      const target = playbackTarget(api, result.playbackUrl, result.playbackFormat, result.castPlaybackUrl);
      if (target.needsCookie && !signal.aborted && !await prepareManifest()) {
        throw new Error('Couldn’t authenticate the HLS playlist. Try again.');
      }
      if (signal.aborted) return;
      setStatus({
        selected,
        alternatives,
        ready: {
          uri: target.uri,
          headers: target.headers,
          format: result.playbackFormat,
          audioTracks: result.audioTracks ?? [],
          selectedAudioIndex: result.selectedAudioIndex ?? 0,
          file: result.file,
          direct: Boolean(choice.direct),
        },
      });
    }

    async function start() {
      try {
        const result = await api.resolve({
          ...request,
          preferredSourceId: choice.source,
          preferredAudioIndex: choice.audioIndex,
          directPlayback: choice.direct || undefined,
        }, signal);
        if (signal.aborted) return;
        const { selectedSource, alternatives } = result;
        if (result.status === 'ready') {
          await ready(result, selectedSource, alternatives);
          return;
        }
        const sources = { selected: selectedSource, alternatives };
        const isTorrent = result.mediaType === 'torrent';
        setStatus({ ...sources, downloading: { progress: result.progress, state: result.downloadState, isTorrent } });
        // Debrid downloads usually take seconds: check often so playback starts as soon as it's ready.
        pollTimer = setTimeout(() => void poll(), 700);

        async function poll() {
          if (signal.aborted || result.status !== 'downloading') return;
          try {
            const update = await api.streamStatus(result.downloadId, result.mediaType, request.season, request.episode, signal);
            if (signal.aborted) return;
            if (update.error || /^(error|failed|failed_download|invalid_source|dead)$/i.test(update.downloadState)) {
              fail(new Error(update.error || 'The debrid service couldn’t download this source.'));
              return;
            }
            if (update.ready) {
              if (!update.playbackUrl || !update.playbackFormat) throw new Error('The download finished without a playback URL.');
              await ready({
                playbackUrl: update.playbackUrl, playbackFormat: update.playbackFormat, castPlaybackUrl: update.castPlaybackUrl,
                audioTracks: update.audioTracks, selectedAudioIndex: update.selectedAudioIndex, file: update.file,
              }, selectedSource, alternatives);
              return;
            }
            failures = 0;
            setStatus({
              ...sources,
              downloading: {
                progress: update.progress, state: update.downloadState, eta: update.etaSeconds,
                speed: update.downloadSpeed, seeds: update.seeds, isTorrent,
              },
            });
            pollTimer = setTimeout(() => void poll(), 1500);
          } catch (error) {
            if (signal.aborted) return;
            failures += 1;
            if (failures < 3 && (!(error instanceof ApiError) || error.status >= 500)) {
              pollTimer = setTimeout(() => void poll(), 4500 * failures);
            } else {
              fail(error);
            }
          }
        }
      } catch (error) {
        fail(error);
      }
    }

    void start();
    return () => {
      controller.abort();
      clearTimeout(pollTimer);
    };
  }, [api, choice, prepareManifest, request]);

  return {
    ...status,
    /** Switch to another source (or retry the current one with a fresh link). */
    select: (source?: string) => setChoice((previous) => ({ source, attempt: previous.attempt + 1 })),
    /** Reload the current source with another of its audio tracks. */
    selectAudio: (audioIndex: number) => setChoice((previous) => ({
      source: status.selected?.id ?? previous.source, audioIndex, direct: previous.direct, attempt: previous.attempt + 1,
    })),
    /**
     * After the converted stream fails: reload the same source as its direct file, once.
     * Returns false when that was already tried, so the caller can show the error instead.
     */
    fallBackToDirect: () => {
      if (choice.direct || !status.selected || status.selected.sourceType === 'library') return false;
      const source = status.selected.id;
      setChoice((previous) => ({ source, direct: true, attempt: previous.attempt + 1 }));
      return true;
    },
  };
}
