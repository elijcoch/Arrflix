import type { PlaybackFormat, StreamResolveRequest, StreamSource } from '@arrflix/shared';
import { useEffect, useState } from 'react';
import { ApiError, errorMessage, type ArrflixApi } from './api';

export type EpisodeNumber = { season: number; episode: number };

type Status = {
  selected?: StreamSource;
  alternatives: StreamSource[];
  downloading?: { progress: number; state: string; eta?: number | null; speed?: number; seeds?: number; isTorrent?: boolean };
  ready?: { uri: string; format: PlaybackFormat };
  error?: string;
};

const initialStatus: Status = { alternatives: [] };

export function useStream(
  api: ArrflixApi,
  request: StreamResolveRequest,
  prepareManifest: () => Promise<boolean>,
) {
  const [status, setStatus] = useState<Status>(initialStatus);
  const [choice, setChoice] = useState<{ source?: string; attempt: number }>({ attempt: 0 });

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
      url: string, format: PlaybackFormat, selected: StreamSource, alternatives: StreamSource[],
    ) {
      const resolved = new URL(url, api.server);
      if (resolved.protocol !== 'https:' || resolved.username || resolved.password) {
        throw new Error('The debrid service returned an unsupported playback URL.');
      }
      if (resolved.origin === api.server) {
        const relayedHls = format === 'hls' && /^\/api\/stream\/hls\/(?:[^/]+\/playlist|lib\/[^/]+\/master)\.m3u8$/.test(resolved.pathname);
        const relayedFile = format === 'direct' && /^\/api\/stream\/direct\/[0-9a-f-]{36}$/i.test(resolved.pathname);
        if (!relayedHls && !relayedFile) {
          throw new Error('The debrid service did not provide a stream for this source.');
        }
        if (!signal.aborted && !await prepareManifest()) {
          throw new Error('Couldn’t authenticate the HLS playlist. Try again.');
        }
      }
      if (!signal.aborted) setStatus({ selected, alternatives, ready: { uri: resolved.toString(), format } });
    }

    async function start() {
      try {
        const result = await api.resolve({ ...request, preferredSourceId: choice.source }, signal);
        if (signal.aborted) return;
        const { selectedSource, alternatives } = result;
        if (result.status === 'ready') {
          await ready(result.playbackUrl, result.playbackFormat, selectedSource, alternatives);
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
              await ready(update.playbackUrl, update.playbackFormat, selectedSource, alternatives);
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
    select: (source?: string) => setChoice((previous) => ({ source, attempt: previous.attempt + 1 })),
  };
}
