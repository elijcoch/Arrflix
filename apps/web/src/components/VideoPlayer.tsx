import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import Hls, { type MediaPlaylist } from 'hls.js';
import {
  Airplay,
  AlertTriangle,
  ArrowLeft,
  Info,
  Cast,
  Captions,
  Check,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Settings2,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  assessStreamQualityWarning,
  castFileExtension,
  isCastable,
  describeDownloadStage,
  DOWNLOAD_FAILED,
  groupTracksByLanguage,
  isFailedDownloadState,
  isSecondaryTrack,
  normalizeTrackLanguage,
  type EpisodeItem,
  type PlaybackFile,
  type PlaybackFormat,
  type PlaybackPreferences,
  type StreamAudioTrack,
  type StreamQualityWarning,
  type StreamSource,
  type SubtitleTrack,
} from '@arrflix/shared';
import { useModalDialog } from '../hooks/useModalDialog';
import { useDynamicRangeCompression, webAudioHandlesNativeHls } from '../lib/audioCompression';
import { api, ApiError } from '../lib/api';
import { castMediaUrl, ensureGoogleCastSdk, isAirPlaySupported, showCastPicker, type WebKitVideoElement } from '../lib/cast';
import { formatBytes, formatDurationSeconds, tmdbBackdropUrl } from '../lib/tmdbImages';
import type { PlayLaunchTarget } from './TitleDetailsModal';

interface VideoPlayerProps {
  target: PlayLaunchTarget;
  profileId: string;
  preferences: PlaybackPreferences;
  onClose: () => void;
  onSwitchTarget: (next: PlayLaunchTarget) => void;
  /** Leave the player for the title's details page. */
  onShowDetails?: () => void;
}

interface HlsTrackItem {
  id: number;
  key: string;
  label: string;
  language?: string;
  isDefault: boolean;
  secondary: boolean;
}

function readHlsTracks(tracks: MediaPlaylist[]): HlsTrackItem[] {
  return tracks.map((track) => ({
    id: track.id,
    key: `${track.groupId}:${track.id}:${track.url}`,
    label: track.name,
    language: track.lang,
    isDefault: track.default,
    secondary: track.forced || isSecondaryTrack(`${track.name} ${track.characteristics ?? ''}`),
  }));
}

type SubtitleCandidate =
  | (HlsTrackItem & { kind: 'hls' })
  | { kind: 'external'; key: string; language: string; label: string; url: string; secondary: boolean; priority: number; isDefault?: boolean; synced: boolean };
type AudioCandidate = (StreamAudioTrack & { kind: 'torbox' }) | (HlsTrackItem & { kind: 'hls' });

type MediaStatus = 'opening' | 'ready' | 'waiting' | 'needs-play';
type NativeFullscreenVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
};

// The server searches every source, checks file lists and falls back between releases itself, which
// can take well over 10s for anime; cutting a request short aborts it mid-add on the debrid service.
const AUTO_RETRY_WINDOW_MS = 45_000;
const ATTEMPT_TIMEOUT_MS = 25_000;

type SourceFilterId = 'all' | 'ready' | 'castable' | '2160p' | '1080p' | '720p' | 'sd';
/** Quick filters for the source picker; a filter only shows when at least one source matches it. */
const sourceFilterOptions = (canCast: (source: StreamSource) => boolean): Array<{
  id: SourceFilterId; label: string; test: (source: StreamSource) => boolean;
}> => [
  { id: 'all', label: 'All', test: () => true },
  { id: 'ready', label: 'Ready', test: (source) => source.cached },
  { id: 'castable', label: 'Castable', test: canCast },
  { id: '2160p', label: '4K', test: (source) => source.quality === '2160p' },
  { id: '1080p', label: '1080p', test: (source) => source.quality === '1080p' },
  { id: '720p', label: '720p', test: (source) => source.quality === '720p' },
  { id: 'sd', label: 'SD', test: (source) => source.quality === '480p' },
];
/** If transcoded HLS has not delivered a single segment by now, try the release's direct link. */
const HLS_FIRST_FRAGMENT_TIMEOUT_MS = 20_000;
const SEARCH_TIMEOUT_MESSAGE = `Unable to find a playable stream within ${AUTO_RETRY_WINDOW_MS / 1000} seconds.`;
const RETRY_CYCLE_DELAY_MS = 1_500;
// Debrid downloads usually finish in seconds, so poll often enough for the progress bar to move.
const DOWNLOAD_POLL_INTERVAL_MS = 1_500;
const FIRST_DOWNLOAD_POLL_MS = 700;
/** No progress for this long, with nothing coming in, means the release isn't downloading. */
const DOWNLOAD_STUCK_MS = 45_000;
const DOWNLOAD_STATUS_GRACE_MS = 30_000;
const DOWNLOAD_STATUS_MAX_BACKOFF_MS = 15_000;
// This request can also prepare the stream, which takes longer than a download lookup.
const DOWNLOAD_STATUS_TIMEOUT_MS = 90_000;

export function VideoPlayer({
  target,
  profileId,
  preferences,
  onClose,
  onSwitchTarget,
  onShowDetails,
}: VideoPlayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const castRequestRef = useRef<AbortController | null>(null);
  const unwatchCastRef = useRef<(() => void) | null>(null);
  // While casting, the TV's position is the real one (the local video is paused).
  const castingRef = useRef(false);
  const castPosition = useRef(0);
  const hideChromeTimerRef = useRef<number | null>(null);
  const activeHashRef = useRef<string | null>(null);
  const resolveRequest = useRef(0);
  const searchSessionRef = useRef(0);
  const searchStartedAtRef = useRef(0);
  const viableFoundRef = useRef(false);
  const attemptControllerRef = useRef<AbortController | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const deadlineTimerRef = useRef<number | null>(null);
  const candidatePoolRef = useRef<StreamSource[]>([]);
  const triedSourceIdsRef = useRef<Set<string>>(new Set());
  const defaultAttemptedRef = useRef(false);
  const lastErrorRef = useRef<string | null>(null);
  const selectedSourceIdRef = useRef<string | null>(null);
  const requestedSource = useRef<{ id?: string; audioIndex?: number }>({});
  const lastPosition = useRef(0);
  const attachedTarget = useRef<string | null>(null);
  const advancing = useRef(false);
  const audioButtonRef = useRef<HTMLButtonElement>(null);
  const sourcesButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const warningDialogRef = useRef<HTMLDialogElement>(null);
  const approvedLowQualitySourceIdRef = useRef<string | null>(null);
  const audioSwitchRef = useRef<{ sourceId: string; indices: number[]; position: number } | null>(null);
  const retryAudioSwitch = useRef<() => boolean>(() => false);
  /** Debrid sources whose transcoded HLS failed; these are re-requested as the direct file link. */
  const directSourceIdsRef = useRef<Set<string>>(new Set());
  const tryDirectFallback = useRef<() => boolean>(() => false);
  const hlsAudioSwitchRef = useRef<{ current: number; remaining: number[] } | null>(null);

  const [phase, setPhase] = useState<'resolving' | 'downloading' | 'quality-warning' | 'playing' | 'error'>('resolving');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [restrictedError, setRestrictedError] = useState(false);
  const [mediaStatus, setMediaStatus] = useState<MediaStatus>('opening');
  const [qualityWarning, setQualityWarning] = useState<{
    source: StreamSource;
    warning: StreamQualityWarning;
  } | null>(null);

  const [playbackUrl, setPlaybackUrl] = useState<string | null>(null);
  const [castPlaybackUrl, setCastPlaybackUrl] = useState<string | undefined>();
  const [resolvedTarget, setResolvedTarget] = useState<string | null>(null);
  const [playbackFormat, setPlaybackFormat] = useState<PlaybackFormat>('hls');
  // "Reduce loud sounds": starts from the profile setting, can be flipped for this viewing.
  const [compressAudio, setCompressAudio] = useState(preferences.dynamicRangeCompression);
  useDynamicRangeCompression(
    videoRef,
    compressAudio,
    !(playbackFormat === 'hls' && !Hls.isSupported()) || webAudioHandlesNativeHls(),
  );
  const [selectedSource, setSelectedSource] = useState<StreamSource | null>(null);
  const [alternatives, setAlternatives] = useState<StreamSource[]>([]);

  // Uncached download progress state
  const [downloadMeta, setDownloadMeta] = useState<{
    downloadId: string;
    mediaType: 'torrent' | 'usenet';
    progress: number;
    downloadSpeed: number;
    seeds: number;
    etaSeconds: number | null;
    downloadState: string;
  } | null>(null);
  const [downloadIssue, setDownloadIssue] = useState<'reconnecting' | 'connection-lost' | 'failed' | 'stuck' | null>(null);
  const [downloadStatusCheck, setDownloadStatusCheck] = useState(0);

  // Player playback UI state
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [scrubPreview, setScrubPreview] = useState<number | null>(null);
  const [scrubbing, setScrubbing] = useState(false);

  // Popover pickers
  const [openMenu, setOpenMenu] = useState<'sources' | 'subs' | null>(null);
  const [castStatus, setCastStatus] = useState<string | null>(null);
  const [castPending, setCastPending] = useState(false);
  const [casting, setCasting] = useState(false);
  const [airPlaySupported, setAirPlaySupported] = useState(false);

  // Tracks (external + embedded HLS)
  const [externalSubs, setExternalSubs] = useState<SubtitleTrack[]>([]);
  // The exact file playing; subtitles are matched against it, not just the torrent's title.
  const [playbackFile, setPlaybackFile] = useState<PlaybackFile | null>(null);
  const [subtitleLanguage, setSubtitleLanguage] = useState<string | null>(null);
  const [selectedSubtitleKey, setSelectedSubtitleKey] = useState<string | null>(null);
  const [subtitleOffsetSeconds, setSubtitleOffsetSeconds] = useState(0);
  const subtitleOffsetRef = useRef(0);
  subtitleOffsetRef.current = subtitleOffsetSeconds;
  const cueOriginalsRef = useRef<WeakMap<TextTrackCue, { start: number; end: number }>>(new WeakMap());
  const [failedSubtitleKeys, setFailedSubtitleKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [failedSourceIds, setFailedSourceIds] = useState<ReadonlySet<string>>(() => new Set());
  const activeSubtitleRef = useRef<SubtitleCandidate | undefined>(undefined);
  /** The source the viewer chose from the sources menu, while it is being opened. */
  const userPickedSourceRef = useRef<string | null>(null);
  const externalSubtitleRef = useRef<HTMLTrackElement>(null);
  const [hlsAudioTracks, setHlsAudioTracks] = useState<HlsTrackItem[]>([]);
  const [activeHlsAudio, setActiveHlsAudio] = useState<number>(-1);
  const [hlsSubTracks, setHlsSubTracks] = useState<HlsTrackItem[]>([]);
  const [torboxAudioTracks, setTorboxAudioTracks] = useState<StreamAudioTrack[]>([]);
  const [selectedTorboxAudio, setSelectedTorboxAudio] = useState<number>(0);
  const resumeOverrideRef = useRef<number | null>(null);

  // Next Episode countdown state
  const [upNext, setUpNext] = useState<{ key: string; season: number; episode: EpisodeItem } | null>(null);
  const [nextCountdown, setNextCountdown] = useState<number | null>(null);
  const [dismissedNextOverlay, setDismissedNextOverlay] = useState(false);
  const [episodeEnded, setEpisodeEnded] = useState(false);
  const targetKey = JSON.stringify([target.item.mediaType, target.item.id, target.season, target.episode]);
  const nextEpisode = upNext?.key === targetKey ? upNext : null;

  const audioOptions = useMemo(() => groupTracksByLanguage<AudioCandidate>(
    torboxAudioTracks.length > 0
      ? torboxAudioTracks.map((track) => ({ ...track, kind: 'torbox' }))
      : hlsAudioTracks.map((track) => ({ ...track, kind: 'hls' })),
  ), [torboxAudioTracks, hlsAudioTracks]);
  const subtitleOptions = useMemo(() => {
    const candidates: SubtitleCandidate[] = [
      ...hlsSubTracks.map((track) => ({ ...track, kind: 'hls' as const })),
      ...externalSubs.map((track) => ({
        kind: 'external' as const,
        key: track.url,
        url: track.url,
        language: track.language,
        label: track.label,
        isDefault: track.isDefault,
        secondary: Boolean(track.hearingImpaired) || isSecondaryTrack(track.label),
        // Subtitles inside the video always line up; verified downloads next; guesses last.
        priority: track.synced ? 1 : 2,
        synced: Boolean(track.synced),
      })),
    ];
    const embeddedLanguages = new Set(hlsSubTracks.map((track) => normalizeTrackLanguage(track.language, track.label)));
    return groupTracksByLanguage(candidates.filter((track) => !failedSubtitleKeys.has(track.key) &&
      // An unverified download is pointless when the video carries its own subtitles in that language.
      !(track.kind === 'external' && !track.synced && embeddedLanguages.has(normalizeTrackLanguage(track.language, track.label)))));
  }, [hlsSubTracks, externalSubs, failedSubtitleKeys]);
  const manifestDefaultSubtitle = hlsSubTracks.find((track) => track.isDefault);
  const activeHlsAudioTrack = hlsAudioTracks.find((track) => track.id === activeHlsAudio);
  const currentAudioLanguage = torboxAudioTracks.length > 0
    ? torboxAudioTracks.find((track) => track.index === selectedTorboxAudio)?.language
    : activeHlsAudioTrack
      ? normalizeTrackLanguage(activeHlsAudioTrack.language, activeHlsAudioTrack.label)
      : target.details?.originalLanguage ?? target.item.originalLanguage;
  // Profile preference decides whether subtitles start on; the release's forced/default track is the fallback.
  const wantsSubtitles = preferences.subtitleMode === 'always' || (
    preferences.subtitleMode === 'foreign' && Boolean(currentAudioLanguage) && !preferences.audioLanguages.includes(currentAudioLanguage!)
  );
  // Prefer a language with a track known to line up. When the audio isn't one the viewer understands,
  // an unverified subtitle (adjustable with the sync control) beats no subtitles at all.
  const preferredSubtitleLanguage = preferences.subtitleLanguages.find((language) =>
    subtitleOptions.some((option) => option.language === language &&
      option.candidates.some((candidate) => candidate.kind === 'hls' || candidate.synced)))
    ?? preferences.subtitleLanguages.find((language) => subtitleOptions.some((option) => option.language === language));
  const defaultSubtitleLanguage = preferences.subtitleMode === 'off'
    ? undefined
    : wantsSubtitles && preferredSubtitleLanguage
      ? preferredSubtitleLanguage
      : manifestDefaultSubtitle && normalizeTrackLanguage(manifestDefaultSubtitle.language, manifestDefaultSubtitle.label);
  const selectedSubtitle = subtitleOptions.find((option) => option.language === (subtitleLanguage ?? defaultSubtitleLanguage));
  const activeSubtitle =
    phase === 'playing'
      ? (selectedSubtitleKey
          ? selectedSubtitle?.candidates.find((candidate) => candidate.key === selectedSubtitleKey)
          : undefined) ?? selectedSubtitle?.candidates[0]
      : undefined;
  activeSubtitleRef.current = activeSubtitle;

  const rejectSubtitle = useCallback((key: string) => {
    setFailedSubtitleKeys((failed) => failed.has(key) ? failed : new Set([...failed, key]));
  }, []);

  const syncSubtitleTrackCues = useCallback((track: TextTrack, offset: number) => {
    const cues = track.cues;
    if (!cues || cues.length === 0) return;
    let changed = false;
    for (let i = 0; i < cues.length; i += 1) {
      const cue = cues[i]!;
      let orig = cueOriginalsRef.current.get(cue);
      if (!orig) {
        orig = { start: cue.startTime, end: cue.endTime };
        cueOriginalsRef.current.set(cue, orig);
      }
      const rawStart = orig.start + offset;
      const rawEnd = orig.end + offset;
      const targetStart = rawEnd <= 0 ? 0 : Math.max(0, rawStart);
      const targetEnd = rawEnd <= 0 ? 0.001 : Math.max(targetStart + 0.05, rawEnd);
      if (Math.abs(cue.startTime - targetStart) > 1e-4 || Math.abs(cue.endTime - targetEnd) > 1e-4) {
        cue.startTime = targetStart;
        cue.endTime = targetEnd;
        changed = true;
      }
    }
    if (changed && track.mode === 'showing') {
      track.mode = 'hidden';
      track.mode = 'showing';
    }
  }, []);

  const syncVisibleSubtitleOffsets = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const offset = subtitleOffsetRef.current;
    for (let i = 0; i < video.textTracks.length; i += 1) {
      const track = video.textTracks[i];
      if (track && track.mode === 'showing') {
        syncSubtitleTrackCues(track, offset);
      }
    }
  }, [syncSubtitleTrackCues]);

  useEffect(() => {
    syncVisibleSubtitleOffsets();
    const video = videoRef.current;
    if (!video) return;
    const onAddTrack = (event: TrackEvent) => {
      if (event.track && subtitleOffsetRef.current !== 0) {
        syncSubtitleTrackCues(event.track, subtitleOffsetRef.current);
      }
    };
    const onCueChange = () => {
      if (subtitleOffsetRef.current !== 0) {
        syncVisibleSubtitleOffsets();
      }
    };
    video.textTracks.addEventListener('addtrack', onAddTrack);
    for (let i = 0; i < video.textTracks.length; i += 1) {
      video.textTracks[i]?.addEventListener('cuechange', onCueChange);
    }
    return () => {
      video.textTracks.removeEventListener('addtrack', onAddTrack);
      for (let i = 0; i < video.textTracks.length; i += 1) {
        video.textTracks[i]?.removeEventListener('cuechange', onCueChange);
      }
    };
  }, [subtitleOffsetSeconds, activeSubtitle?.key, hlsSubTracks, syncVisibleSubtitleOffsets, syncSubtitleTrackCues]);

  const externalSubtitleKey = activeSubtitle?.kind === 'external' ? activeSubtitle.key : undefined;
  useEffect(() => {
    const element = externalSubtitleRef.current;
    if (!element || !externalSubtitleKey) return;

    const onError = () => rejectSubtitle(externalSubtitleKey);
    const onLoad = () => {
      element.track.mode = 'showing';
      if (element.track.cues?.length === 0) {
        onError();
        return;
      }
      if (subtitleOffsetRef.current !== 0) {
        syncSubtitleTrackCues(element.track, subtitleOffsetRef.current);
      }
    };
    element.addEventListener('error', onError);
    element.addEventListener('load', onLoad);
    element.track.mode = 'showing';
    if (element.readyState === HTMLTrackElement.ERROR) onError();
    if (element.readyState === HTMLTrackElement.LOADED) onLoad();

    return () => {
      element.removeEventListener('error', onError);
      element.removeEventListener('load', onLoad);
    };
  }, [externalSubtitleKey, rejectSubtitle, syncSubtitleTrackCues]);

  useEffect(() => {
    const hls = hlsRef.current;
    if (!hls) return;
    const syncSubtitle = () => {
      if (hlsRef.current !== hls) return;
      const subtitle = activeSubtitleRef.current;
      const trackId = subtitle?.kind === 'hls' ? subtitle.id : -1;
      if (hls.subtitleDisplay !== (trackId >= 0)) hls.subtitleDisplay = trackId >= 0;
      if (hls.subtitleTrack !== trackId) hls.subtitleTrack = trackId;
    };
    const onTrackSwitch = () => queueMicrotask(syncSubtitle);
    hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, onTrackSwitch);
    syncSubtitle();
    return () => hls.off(Hls.Events.SUBTITLE_TRACK_SWITCH, onTrackSwitch);
  }, [activeSubtitle, hlsSubTracks]);

  const allSources = useMemo(() => {
    const list: StreamSource[] = [];
    if (selectedSource) list.push(selectedSource);
    for (const alt of alternatives) {
      if (!list.some((x) => x.id === alt.id)) list.push(alt);
    }
    return list;
  }, [selectedSource, alternatives]);
  const canCastSource = useCallback((source: StreamSource) => isCastable(
    source,
    source.id === selectedSource?.id && playbackUrl
      ? { format: playbackFormat, fileName: playbackFile?.name, url: playbackUrl }
      : undefined,
  ), [playbackFile?.name, playbackFormat, playbackUrl, selectedSource?.id]);
  const [sourceFilter, setSourceFilter] = useState<SourceFilterId>('all');
  const sourceFilters = useMemo(
    () => sourceFilterOptions(canCastSource).filter((filter) => filter.id === 'all' || allSources.some(filter.test)),
    [allSources, canCastSource],
  );
  const activeSourceFilter = sourceFilters.find((filter) => filter.id === sourceFilter) ?? sourceFilters[0]!;
  const visibleSources = useMemo(
    () => allSources.filter((source) => activeSourceFilter.test(source)
      || (activeSourceFilter.id !== 'castable' && source.id === selectedSource?.id)),
    [allSources, activeSourceFilter, selectedSource?.id],
  );

  const syncHistory = useCallback(
    (keepalive = false) => {
      const video = videoRef.current;
      // The cast tracker saves the TV's position; the paused local video would overwrite it.
      if (castingRef.current) return;
      if (!video || attachedTarget.current !== targetKey || !Number.isFinite(video.currentTime)) return;
      const progressSeconds = Math.floor(video.currentTime);
      const durationSeconds = Math.floor(video.duration || 0);
      if (progressSeconds <= 0 && durationSeconds <= 0) return;

      api
        .saveWatchHistory(
          {
            profileId,
            tmdbId: target.item.id,
            mediaType: target.item.mediaType,
            season: target.season ?? null,
            episode: target.episode ?? null,
            progressSeconds,
            durationSeconds,
            title: target.item.title,
            posterPath: target.item.posterPath,
            backdropPath: target.item.backdropPath,
            episodeName: target.episodeName ?? null,
          },
          keepalive,
        )
        .catch(() => {});

      api.sendStreamHeartbeat(activeHashRef.current);
    },
    [profileId, target, targetKey],
  );

  const clearSearchTimers = useCallback(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (deadlineTimerRef.current !== null) {
      window.clearTimeout(deadlineTimerRef.current);
      deadlineTimerRef.current = null;
    }
    attemptControllerRef.current?.abort();
    attemptControllerRef.current = null;
  }, []);

  const failToErrorScreen = useCallback(
    (fallbackMessage?: string) => {
      clearSearchTimers();
      searchSessionRef.current += 1;
      resolveRequest.current += 1;
      if (candidatePoolRef.current.length > 0) {
        setAlternatives(candidatePoolRef.current.filter((entry) => entry.id !== selectedSourceIdRef.current));
      }
      setErrorMessage(
        lastErrorRef.current || fallbackMessage || 'No playable stream was found. Please try again.',
      );
      setPhase('error');
    },
    [clearSearchTimers],
  );

  const attemptResolveRef = useRef<
    (
      session: number,
      preferredSourceId?: string,
      preferredAudioIndex?: number,
      resumeAt?: number,
    ) => Promise<void>
  >(async () => {});

  const handleSourceFailure = useCallback(
    (message: string, failedSourceId?: string, allowFreshWindow = false) => {
      const errorText = message.trim();
      if (errorText) {
        lastErrorRef.current = errorText;
      }

      if (failedSourceId) {
        triedSourceIdsRef.current.add(failedSourceId);
        setFailedSourceIds((prev) => (prev.has(failedSourceId) ? prev : new Set([...prev, failedSourceId])));
      } else if (selectedSourceIdRef.current) {
        const currentId = selectedSourceIdRef.current;
        triedSourceIdsRef.current.add(currentId);
        setFailedSourceIds((prev) => (prev.has(currentId) ? prev : new Set([...prev, currentId])));
      }

      // If an already-playing stream fails later during playback, open a fresh failover window.
      if (viableFoundRef.current && allowFreshWindow) {
        viableFoundRef.current = false;
        searchStartedAtRef.current = Date.now();
        clearSearchTimers();
        const session = searchSessionRef.current;
        deadlineTimerRef.current = window.setTimeout(() => {
          if (searchSessionRef.current !== session || viableFoundRef.current) return;
          failToErrorScreen(SEARCH_TIMEOUT_MESSAGE);
        }, AUTO_RETRY_WINDOW_MS);
      }

      const session = searchSessionRef.current;
      const elapsed = Date.now() - searchStartedAtRef.current;
      const remaining = AUTO_RETRY_WINDOW_MS - elapsed;

      if (remaining <= 200) {
        failToErrorScreen(errorText);
        return;
      }

      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }

      setPhase('resolving');
      setMediaStatus('opening');
      setPlaybackUrl(null);
      setPlaybackFile(null);

      const resumeAt = videoRef.current?.currentTime || lastPosition.current;
      const nextSource = candidatePoolRef.current.find(
        (candidate) => !triedSourceIdsRef.current.has(candidate.id),
      );

      if (nextSource) {
        void attemptResolveRef.current(session, nextSource.id, undefined, resumeAt);
        return;
      }

      // If no untried candidates remain yet and time remains inside the retry window, wait briefly and cycle again.
      if (candidatePoolRef.current.length === 0 && !defaultAttemptedRef.current) {
        void attemptResolveRef.current(session, undefined, undefined, resumeAt);
        return;
      }

      triedSourceIdsRef.current.clear();
      defaultAttemptedRef.current = false;
      const delay = Math.min(RETRY_CYCLE_DELAY_MS, Math.max(0, remaining - 300));
      if (remaining <= 400) {
        failToErrorScreen(errorText);
        return;
      }

      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = null;
        if (searchSessionRef.current !== session || viableFoundRef.current) return;
        void attemptResolveRef.current(session, undefined, undefined, resumeAt);
      }, delay);
    },
    [clearSearchTimers, failToErrorScreen],
  );

  // Resolve stream on target change or source/audio switch
  const attemptResolve = useCallback(
    async (
      session: number,
      preferredSourceId?: string,
      preferredAudioIndex?: number,
      resumeAt?: number,
    ) => {
      if (searchSessionRef.current !== session || viableFoundRef.current) return;

      const remaining = AUTO_RETRY_WINDOW_MS - (Date.now() - searchStartedAtRef.current);
      if (remaining <= 150) {
        failToErrorScreen(SEARCH_TIMEOUT_MESSAGE);
        return;
      }

      const request = ++resolveRequest.current;
      requestedSource.current = { id: preferredSourceId, audioIndex: preferredAudioIndex };
      if (resumeAt !== undefined) resumeOverrideRef.current = resumeAt;
      if (preferredSourceId) triedSourceIdsRef.current.add(preferredSourceId);
      else defaultAttemptedRef.current = true;

      setPhase('resolving');
      setErrorMessage(null);
      setRestrictedError(false);
      setQualityWarning(null);
      setMediaStatus('opening');
      setPlaybackUrl(null);
      setPlaybackFile(null);
      setDownloadMeta(null);
      setDownloadIssue(null);
      setOpenMenu(null);
      setIsPlaying(false);
      setCurrentTime(0);
      setDuration(0);
      setBufferedEnd(0);
      setScrubbing(false);
      setEpisodeEnded(false);
      setNextCountdown(null);

      attemptControllerRef.current?.abort();
      const controller = new AbortController();
      attemptControllerRef.current = controller;
      let timedOut = false;
      const attemptTimeoutMs = Math.min(ATTEMPT_TIMEOUT_MS, Math.max(500, remaining));
      const attemptTimer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, attemptTimeoutMs);

      try {
        const res = await api.resolveStream(
          {
            tmdbId: target.item.id,
            mediaType: target.item.mediaType,
            season: target.season,
            episode: target.episode,
            episodeName: target.episodeName,
            preferredSourceId,
            preferredAudioIndex,
            profileId,
            isAnime: target.item.isAnime,
            imdbId: target.details?.imdbId ?? null,
            title: target.item.title,
            year: target.item.releaseDate ? Number(target.item.releaseDate.slice(0, 4)) : null,
            searchEarly: target.searchEarly,
            directPlayback: preferredSourceId ? directSourceIdsRef.current.has(preferredSourceId) : undefined,
          },
          controller.signal,
        );

        window.clearTimeout(attemptTimer);
        if (resolveRequest.current !== request || searchSessionRef.current !== session) return;

        const audioSwitch = audioSwitchRef.current;
        if (audioSwitch && (res.status !== 'ready' || res.selectedSource.id !== audioSwitch.sourceId ||
          res.selectedAudioIndex !== preferredAudioIndex ||
          !res.audioTracks?.some((track) => track.index === preferredAudioIndex))) {
          throw new Error('Could not switch to that audio track.');
        }

        // Preserve full ranked order from the default auto-selection or backfill when needed
        if (candidatePoolRef.current.length === 0) {
          candidatePoolRef.current = [res.selectedSource, ...res.alternatives];
        } else {
          for (const candidate of [res.selectedSource, ...res.alternatives]) {
            if (!candidatePoolRef.current.some((existing) => existing.id === candidate.id)) {
              candidatePoolRef.current.push(candidate);
            }
          }
        }

        selectedSourceIdRef.current = res.selectedSource.id;
        userPickedSourceRef.current = null;
        setSelectedSource(res.selectedSource);
        setAlternatives(res.alternatives);
        setResolvedTarget(targetKey);
        activeHashRef.current = res.selectedSource.infoHash;

        if (res.status === 'ready') {
          setPlaybackFormat(res.playbackFormat);
          setPlaybackFile(res.file ?? null);
          setPlaybackUrl(res.playbackUrl);
          setCastPlaybackUrl(res.castPlaybackUrl);
          setTorboxAudioTracks(res.audioTracks ?? []);
          setSelectedTorboxAudio(res.selectedAudioIndex ?? 0);
          const warning = assessStreamQualityWarning(res.selectedSource);
          if (warning && approvedLowQualitySourceIdRef.current !== res.selectedSource.id) {
            viableFoundRef.current = true;
            if (deadlineTimerRef.current !== null) {
              window.clearTimeout(deadlineTimerRef.current);
              deadlineTimerRef.current = null;
            }
            setQualityWarning({ source: res.selectedSource, warning });
            setPhase('quality-warning');
          } else {
            setPhase('playing');
          }
        } else {
          viableFoundRef.current = true;
          if (deadlineTimerRef.current !== null) {
            window.clearTimeout(deadlineTimerRef.current);
            deadlineTimerRef.current = null;
          }
          setDownloadMeta({
            downloadId: res.downloadId,
            mediaType: res.mediaType,
            progress: res.progress,
            downloadSpeed: 0,
            seeds: res.selectedSource.seeders,
            etaSeconds: null,
            downloadState: res.downloadState,
          });
          setPhase('downloading');
        }
      } catch (err) {
        window.clearTimeout(attemptTimer);
        if (resolveRequest.current !== request || searchSessionRef.current !== session) return;
        if (err instanceof DOMException && err.name === 'AbortError' && !timedOut) return;

        if (err instanceof ApiError && err.code === 'KIDS_RESTRICTED') {
          setRestrictedError(true);
          failToErrorScreen(err.message);
          return;
        }

        if (err instanceof ApiError && err.details && typeof err.details === 'object') {
          const det = err.details as { alternatives?: StreamSource[] };
          if (Array.isArray(det.alternatives) && det.alternatives.length > 0) {
            if (candidatePoolRef.current.length === 0) {
              candidatePoolRef.current = det.alternatives;
            } else {
              for (const candidate of det.alternatives) {
                if (!candidatePoolRef.current.some((existing) => existing.id === candidate.id)) {
                  candidatePoolRef.current.push(candidate);
                }
              }
            }
            setAlternatives(det.alternatives);
          }
        }

        const msg = timedOut
          ? 'Stream resolution timed out.'
          : err instanceof Error
            ? err.message
            : 'Unable to resolve stream.';
        if (retryAudioSwitch.current()) return;
        // A source the viewer picked by hand: say it failed rather than quietly playing another one.
        if (preferredSourceId && userPickedSourceRef.current === preferredSourceId) {
          userPickedSourceRef.current = null;
          triedSourceIdsRef.current.add(preferredSourceId);
          lastErrorRef.current = `That source couldn’t be played. ${msg}`;
          failToErrorScreen();
          return;
        }
        handleSourceFailure(msg, preferredSourceId);
      }
    },
    [failToErrorScreen, handleSourceFailure, profileId, target, targetKey],
  );

  attemptResolveRef.current = attemptResolve;

  const resolveStream = useCallback(
    (preferredSourceId?: string, preferredAudioIndex?: number, resumeAt?: number, switchingAudio = false) => {
      if (!switchingAudio) audioSwitchRef.current = null;
      clearSearchTimers();
      const session = ++searchSessionRef.current;
      searchStartedAtRef.current = Date.now();
      viableFoundRef.current = false;
      lastErrorRef.current = null;
      candidatePoolRef.current = [];
      triedSourceIdsRef.current = new Set();
      defaultAttemptedRef.current = false;
      selectedSourceIdRef.current = null;

      deadlineTimerRef.current = window.setTimeout(() => {
        if (searchSessionRef.current !== session || viableFoundRef.current) return;
        failToErrorScreen(SEARCH_TIMEOUT_MESSAGE);
      }, AUTO_RETRY_WINDOW_MS);

      void attemptResolve(session, preferredSourceId, preferredAudioIndex, resumeAt);
    },
    [attemptResolve, clearSearchTimers, failToErrorScreen],
  );

  // TorBox's transcoder sometimes never serves segments (408s). Fall back to the same release's direct
  // file link once before giving up on the source.
  tryDirectFallback.current = () => {
    const sourceId = selectedSourceIdRef.current;
    if (!sourceId || !selectedSource || selectedSource.sourceType === 'library') return false;
    if (directSourceIdsRef.current.has(sourceId)) return false;
    directSourceIdsRef.current.add(sourceId);
    resolveStream(sourceId, undefined, videoRef.current?.currentTime || lastPosition.current || undefined);
    return true;
  };

  retryAudioSwitch.current = () => {
    const selection = audioSwitchRef.current;
    if (!selection) return false;
    const index = selection.indices.shift();
    if (index === undefined) {
      audioSwitchRef.current = null;
      return false;
    }
    void resolveStream(selection.sourceId, index, selection.position, true);
    return true;
  };

  const selectAudioLanguage = (candidates: AudioCandidate[]) => {
    const [first, ...rest] = candidates;
    if (!first) return;
    if (first.kind === 'torbox') {
      if (!selectedSource) return;
      audioButtonRef.current?.focus();
      audioSwitchRef.current = {
        sourceId: selectedSource.id,
        indices: [...candidates.flatMap((track) => track.kind === 'torbox' ? [track.index] : []), selectedTorboxAudio],
        position: videoRef.current?.currentTime ?? lastPosition.current,
      };
      retryAudioSwitch.current();
      return;
    }

    const hls = hlsRef.current;
    if (!hls) return;
    const remaining = rest.flatMap((track) => track.kind === 'hls' ? [track.id] : []);
    if (activeHlsAudio >= 0) remaining.push(activeHlsAudio);
    hlsAudioSwitchRef.current = { current: first.id, remaining };
    hls.audioTrack = first.id;
  };

  useEffect(() => {
    let active = true;
    setSelectedSource(null);
    setAlternatives([]);
    setFailedSourceIds(new Set());
    directSourceIdsRef.current = new Set();
    setSubtitleLanguage(null);
    setSelectedSubtitleKey(null);
    setSubtitleOffsetSeconds(0);
    setQualityWarning(null);
    setTorboxAudioTracks([]);
    setSelectedTorboxAudio(0);
    setDismissedNextOverlay(false);
    setCastStatus(null);
    approvedLowQualitySourceIdRef.current = null;
    activeHashRef.current = null;
    resumeOverrideRef.current = null;
    lastPosition.current = target.resumeSeconds ?? 0;
    advancing.current = false;
    queueMicrotask(() => { if (active) resolveStream(); });
    return () => {
      active = false;
      searchSessionRef.current += 1;
      resolveRequest.current += 1;
      clearSearchTimers();
    };
  }, [clearSearchTimers, resolveStream, target.resumeSeconds]);

  useEffect(() => { void ensureGoogleCastSdk().catch(() => {}); }, []);

  useEffect(() => {
    setCastStatus(null);
    setCasting(false);
    castingRef.current = false;
    setCastPending(false);
    return () => {
      castRequestRef.current?.abort();
      castRequestRef.current = null;
      unwatchCastRef.current?.();
      unwatchCastRef.current = null;
    };
  }, [playbackUrl, targetKey, phase, profileId]);

  // Fetch external subtitles ranked for the active video release
  const activeReleaseLabel = playbackFile?.name || selectedSource?.fileName || selectedSource?.title || null;
  const playbackFileHash = playbackFile?.movieHash ?? null;
  // Debrid sources report the playing file once ready; wait for it so subtitles match that file.
  const awaitingFile = Boolean(selectedSource && selectedSource.sourceType !== 'library' && !playbackUrl);
  useEffect(() => {
    setExternalSubs([]);
    setSelectedSubtitleKey(null);
    setSubtitleOffsetSeconds(0);
    setFailedSubtitleKeys(new Set());
    if (!selectedSource || awaitingFile) return;

    let active = true;
    api
      .getSubtitles({
        tmdbId: target.item.id,
        mediaType: target.item.mediaType,
        imdbId: target.details?.imdbId ?? null,
        season: target.season,
        episode: target.episode,
        lang: preferences.subtitleLanguages.join(','),
        release: activeReleaseLabel,
        hash: playbackFileHash,
      })
      .then((res) => {
        if (!active) return;
        setExternalSubs(res.tracks);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [target.item.id, target.item.mediaType, target.season, target.episode, target.details?.imdbId, selectedSource?.id, activeReleaseLabel, playbackFileHash, awaitingFile, preferences.subtitleLanguages]);

  // Resolve Next Episode metadata for TV / Anime
  useEffect(() => {
    setUpNext(null);
    if (target.item.mediaType !== 'tv' || target.season === undefined || target.episode === undefined) {
      return;
    }

    let active = true;
    const seasonNum = target.season;
    const epNum = target.episode;

    api
      .getSeasonDetails(target.item.id, seasonNum, profileId)
      .then(async (seasonData) => {
        if (!active) return;
        const nextInSeason = seasonData.episodes.find((e) => e.episodeNumber === epNum + 1);
        if (nextInSeason) {
          setUpNext({ key: targetKey, season: seasonNum, episode: nextInSeason });
          return;
        }
        // Check first episode of next season
        const nextSeason = await api
          .getSeasonDetails(target.item.id, seasonNum + 1, profileId)
          .catch(() => null);
        if (active && nextSeason?.episodes?.[0]) {
          setUpNext({ key: targetKey, season: seasonNum + 1, episode: nextSeason.episodes[0] });
        }
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [profileId, targetKey, target.item.id, target.item.mediaType, target.season, target.episode]);

  // Poll uncached downloads while TorBox promotes them from its queue.
  useEffect(() => {
    if (phase !== 'downloading' || !downloadMeta) return;
    let active = true;
    let timer: number;
    let statusRequest: AbortController | undefined;
    let statusFailureSince: number | null = null;
    let nextPollDelay = DOWNLOAD_POLL_INTERVAL_MS;
    let lastProgress = -1;
    let lastProgressAt = Date.now();
    const request = resolveRequest.current;

    const poll = async () => {
      const controller = new AbortController();
      statusRequest = controller;
      const pollStartedAt = Date.now();
      const timeout = window.setTimeout(() => controller.abort(), DOWNLOAD_STATUS_TIMEOUT_MS);
      try {
        const status = await api.getStreamStatus(
          downloadMeta.downloadId,
          downloadMeta.mediaType,
          target.season,
          target.episode,
          controller.signal,
        );
        if (!active || resolveRequest.current !== request) return;
        if (statusFailureSince !== null || status.progress > lastProgress || status.downloadSpeed > 0) {
          lastProgress = Math.max(lastProgress, status.progress);
          lastProgressAt = Date.now();
        }
        statusFailureSince = null;
        nextPollDelay = DOWNLOAD_POLL_INTERVAL_MS;

        setDownloadMeta({
          downloadId: status.downloadId,
          mediaType: status.mediaType,
          progress: status.progress,
          downloadSpeed: status.downloadSpeed,
          seeds: status.seeds,
          etaSeconds: status.etaSeconds,
          downloadState: status.downloadState,
        });

        if (status.ready && status.playbackUrl) {
          setPlaybackFormat(status.playbackFormat || 'hls');
          setPlaybackFile(status.file ?? null);
          setPlaybackUrl(status.playbackUrl);
          setCastPlaybackUrl(status.castPlaybackUrl);
          setTorboxAudioTracks(status.audioTracks ?? []);
          setSelectedTorboxAudio(status.selectedAudioIndex ?? 0);
          const currentSrc =
            candidatePoolRef.current.find((entry) => entry.id === selectedSourceIdRef.current) ??
            null;
          const warning = currentSrc ? assessStreamQualityWarning(currentSrc) : null;
          if (warning && currentSrc && approvedLowQualitySourceIdRef.current !== currentSrc.id) {
            setQualityWarning({ source: currentSrc, warning });
            setPhase('quality-warning');
          } else {
            setPhase('playing');
          }
          return;
        }
        if (status.downloadState === 'invalid_source') {
          const message = status.error || 'This release does not contain a playable feature or episode.';
          const hasAlternative = candidatePoolRef.current.some((entry) =>
            entry.id !== selectedSourceIdRef.current && !triedSourceIdsRef.current.has(entry.id),
          );
          if (hasAlternative) {
            handleSourceFailure(message, undefined, true);
          } else {
            lastErrorRef.current = message;
            failToErrorScreen(message);
          }
          return;
        }
        if (isFailedDownloadState(status.downloadState)) {
          setDownloadIssue('failed');
          return;
        }
        const finishing = status.progress >= 1 || /\b(uploading|completed?|cached|seeding)\b/i.test(status.downloadState);
        setDownloadIssue(!finishing && Date.now() - lastProgressAt >= DOWNLOAD_STUCK_MS ? 'stuck' : null);
      } catch (err) {
        if (!active || resolveRequest.current !== request) return;
        if (err instanceof ApiError && err.code === DOWNLOAD_FAILED) {
          setDownloadIssue('failed');
          return;
        }
        if (err instanceof ApiError && err.status === 404 && err.code === 'NOT_FOUND') {
          const message = 'The debrid service could no longer find this download.';
          const hasAlternative = candidatePoolRef.current.some((entry) =>
            entry.id !== selectedSourceIdRef.current && !triedSourceIdsRef.current.has(entry.id),
          );
          if (hasAlternative) handleSourceFailure(message, undefined, true);
          else failToErrorScreen(message);
          return;
        }
        if (err instanceof ApiError && err.code === 'UNAUTHORIZED') {
          failToErrorScreen('Your Arrflix session expired. Sign in again to resume playback.');
          return;
        }
        statusFailureSince ??= pollStartedAt;
        nextPollDelay = Math.min(nextPollDelay * 2, DOWNLOAD_STATUS_MAX_BACKOFF_MS);
        setDownloadIssue(Date.now() - statusFailureSince >= DOWNLOAD_STATUS_GRACE_MS ? 'connection-lost' : 'reconnecting');
      } finally {
        window.clearTimeout(timeout);
      }
      timer = window.setTimeout(poll, nextPollDelay);
    };

    timer = window.setTimeout(poll, FIRST_DOWNLOAD_POLL_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
      statusRequest?.abort();
    };
  }, [phase, downloadMeta?.downloadId, downloadMeta?.mediaType, downloadStatusCheck, target.season, target.episode, handleSourceFailure, failToErrorScreen]);

  const handlePlayRejection = useCallback((error: unknown) => {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    if (error instanceof DOMException && error.name === 'NotAllowedError') {
      viableFoundRef.current = true;
      if (deadlineTimerRef.current !== null) {
        window.clearTimeout(deadlineTimerRef.current);
        deadlineTimerRef.current = null;
      }
      setMediaStatus('needs-play');
      return;
    }
    if (retryAudioSwitch.current()) return;
    handleSourceFailure('The video couldn’t start. Trying another source.', undefined, true);
  }, [handleSourceFailure]);

  // Attach HLS.js or direct video element
  useEffect(() => {
    if (phase !== 'playing' || !playbackUrl || !videoRef.current || resolvedTarget !== targetKey) return;
    const video = videoRef.current;
    let active = true;
    attachedTarget.current = targetKey;

    setAirPlaySupported(isAirPlaySupported(video));

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    setHlsAudioTracks([]);
    setHlsSubTracks([]);
    setActiveHlsAudio(-1);
    hlsAudioSwitchRef.current = null;

    const override = resumeOverrideRef.current;
    const resumeAt =
      override !== null
        ? override
        : target.resumeSeconds && target.resumeSeconds > 10
          ? target.resumeSeconds
          : 0;

    const handleMetadata = () => {
      if (resumeAt > 0 && Number.isFinite(video.duration) && video.duration > 0) {
        if (override !== null || video.duration > resumeAt + 10) {
          video.currentTime = Math.min(resumeAt, Math.max(0, video.duration - 0.25));
        }
      }
      video.play().catch((err: unknown) => { if (active) handlePlayRejection(err); });
    };
    video.addEventListener('loadedmetadata', handleMetadata, { once: true });

    if (playbackFormat === 'hls' && Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 60,
        xhrSetup(xhr, url) {
          if (url.startsWith('/api/') || url.startsWith(window.location.origin)) {
            xhr.withCredentials = true;
          }
        },
      });
      let networkRecoveries = 0;
      let fragmentBuffered = false;
      hlsRef.current = hls;
      const firstFragmentTimer = window.setTimeout(() => {
        if (!active || fragmentBuffered || hlsRef.current !== hls) return;
        hls.destroy();
        hlsRef.current = null;
        if (!tryDirectFallback.current()) handleSourceFailure('The stream never started loading.', undefined, true);
      }, HLS_FIRST_FRAGMENT_TIMEOUT_MS);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        setHlsAudioTracks(readHlsTracks(hls.audioTracks));
        setHlsSubTracks(readHlsTracks(hls.subtitleTracks));
        setActiveHlsAudio(hls.audioTrack);
      });
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_event, { audioTracks }) => {
        hlsAudioSwitchRef.current = null;
        setHlsAudioTracks(readHlsTracks(audioTracks));
      });
      hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event, track) => {
        setActiveHlsAudio(track.id);
        if (hlsAudioSwitchRef.current?.current === track.id) hlsAudioSwitchRef.current = null;
      });
      hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, (_event, { subtitleTracks }) => {
        setHlsSubTracks(readHlsTracks(subtitleTracks));
      });

      hls.on(Hls.Events.FRAG_BUFFERED, () => {
        networkRecoveries = 0;
        fragmentBuffered = true;
        window.clearTimeout(firstFragmentTimer);
        if (subtitleOffsetRef.current !== 0) {
          syncVisibleSubtitleOffsets();
        }
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        const fragmentLoadError = data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR ||
          data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT;
        const subtitleError = data.details === Hls.ErrorDetails.SUBTITLE_LOAD_ERROR ||
          data.details === Hls.ErrorDetails.SUBTITLE_TRACK_LOAD_TIMEOUT ||
          (fragmentLoadError && data.frag?.type === 'subtitle');
        const subtitle = activeSubtitleRef.current;
        if (subtitleError && subtitle?.kind === 'hls' &&
          (data.context?.id ?? data.frag?.level ?? hls.subtitleTrack) === subtitle.id) {
          rejectSubtitle(subtitle.key);
          if (!data.fatal) return;
        }

        const audioError = data.details === Hls.ErrorDetails.AUDIO_TRACK_LOAD_ERROR ||
          data.details === Hls.ErrorDetails.AUDIO_TRACK_LOAD_TIMEOUT ||
          (fragmentLoadError && data.frag?.type === 'audio');
        const audioSwitch = hlsAudioSwitchRef.current;
        if (audioError && audioSwitch && (data.context?.id ?? data.frag?.level ?? hls.audioTrack) === audioSwitch.current) {
          const next = audioSwitch.remaining.shift();
          if (next !== undefined) {
            audioSwitch.current = next;
            hls.audioTrack = next;
            if (!data.fatal) return;
          } else {
            hlsAudioSwitchRef.current = null;
          }
        }

        if (data.fatal) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRecoveries < 2) {
            networkRecoveries += 1;
            setMediaStatus('waiting');
            hls.startLoad();
          } else {
            hls.destroy();
            hlsRef.current = null;
            window.clearTimeout(firstFragmentTimer);
            if (retryAudioSwitch.current()) return;
            if (!fragmentBuffered && tryDirectFallback.current()) return;
            handleSourceFailure('The stream stopped responding.', undefined, true);
          }
        }
      });

      hls.loadSource(playbackUrl);
      hls.attachMedia(video);

      return () => {
        active = false;
        attachedTarget.current = null;
        video.removeEventListener('loadedmetadata', handleMetadata);
        window.clearTimeout(firstFragmentTimer);
        hls.destroy();
        hlsRef.current = null;
      };
    }

    // Native HLS (iOS/Safari) or Direct Play fallback
    video.src = playbackUrl;
    return () => {
      active = false;
      attachedTarget.current = null;
      video.removeEventListener('loadedmetadata', handleMetadata);
      video.removeAttribute('src');
      video.load();
    };
  }, [phase, playbackUrl, playbackFormat, target.resumeSeconds, targetKey, resolvedTarget, handlePlayRejection, handleSourceFailure, rejectSubtitle]);

  useEffect(() => {
    if (phase !== 'playing' || mediaStatus !== 'opening') return;
    const timer = window.setTimeout(() => setMediaStatus('waiting'), 5000);
    return () => window.clearTimeout(timer);
  }, [phase, mediaStatus]);

  // Debounced 15s progress sync + unload handler
  useEffect(() => {
    if (phase !== 'playing') return;

    const intervalId = window.setInterval(() => {
      if (videoRef.current && !videoRef.current.paused) {
        syncHistory(false);
      }
    }, 15000);

    const handleUnload = () => syncHistory(true);
    window.addEventListener('pagehide', handleUnload);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('pagehide', handleUnload);
    };
  }, [phase, syncHistory]);

  const showNext = Boolean(nextEpisode && !dismissedNextOverlay && phase === 'playing' && (
    episodeEnded || (duration > 0 && duration - currentTime <= Math.min(15, duration / 2))
  ));

  const playNextEpisode = useCallback(() => {
    if (!nextEpisode || advancing.current) return;
    advancing.current = true;
    syncHistory(false);
    onSwitchTarget({
      item: target.item,
      details: target.details,
      season: nextEpisode.season,
      episode: nextEpisode.episode.episodeNumber,
      episodeName: nextEpisode.episode.name,
      resumeSeconds: 0,
    });
  }, [nextEpisode, onSwitchTarget, syncHistory, target.details, target.item]);

  useEffect(() => {
    if (!showNext || !episodeEnded) return;
    if (nextCountdown === null) {
      setNextCountdown(10);
      return;
    }
    if (nextCountdown <= 0) {
      playNextEpisode();
      return;
    }

    const timer = window.setTimeout(() => {
      setNextCountdown((c) => (c !== null ? c - 1 : null));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [showNext, episodeEnded, nextCountdown, playNextEpisode]);

  useEffect(() => {
    const container = containerRef.current;
    container?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (document.activeElement === document.body) containerRef.current?.focus({ preventScroll: true });
  }, [phase, mediaStatus]);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(document.fullscreenElement === containerRef.current);
    const video = videoRef.current;
    const onNativeStart = () => setIsFullscreen(true);
    const onNativeEnd = () => setIsFullscreen(false);
    document.addEventListener('fullscreenchange', onFsChange);
    video?.addEventListener('webkitbeginfullscreen', onNativeStart);
    video?.addEventListener('webkitendfullscreen', onNativeEnd);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      video?.removeEventListener('webkitbeginfullscreen', onNativeStart);
      video?.removeEventListener('webkitendfullscreen', onNativeEnd);
    };
  }, []);

  useEffect(() => {
    if (!openMenu) return;
    const trigger = openMenu === 'subs' ? audioButtonRef.current : sourcesButtonRef.current;
    const menu = menuRef.current;
    (menu?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ?? menu?.querySelector('button'))?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (menuRef.current?.contains(event.target) || trigger?.contains(event.target)) return;
      setOpenMenu(null);
      if (menu?.contains(document.activeElement) && !event.target.closest('button, input')) trigger?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [openMenu]);

  const revealChrome = useCallback(() => {
    setChromeVisible(true);
    if (hideChromeTimerRef.current !== null) {
      window.clearTimeout(hideChromeTimerRef.current);
    }
    if (phase === 'playing' && mediaStatus === 'ready' && isPlaying && !openMenu && !scrubbing) {
      hideChromeTimerRef.current = window.setTimeout(() => {
        const container = containerRef.current;
        const focused = document.activeElement;
        if (focused !== container && container?.contains(focused) && focused?.matches(':focus-visible')) return;
        setChromeVisible(false);
      }, 3200);
    }
  }, [phase, mediaStatus, isPlaying, openMenu, scrubbing]);

  useEffect(() => {
    revealChrome();
    return () => {
      if (hideChromeTimerRef.current !== null) {
        window.clearTimeout(hideChromeTimerRef.current);
      }
    };
  }, [revealChrome]);

  const togglePlayPause = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      const request = resolveRequest.current;
      v.play().catch((err: unknown) => {
        if (resolveRequest.current === request) handlePlayRejection(err);
      });
    } else {
      v.pause();
      syncHistory(false);
    }
  };

  const seekBy = (delta: number) => {
    const v = videoRef.current;
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return;
    v.currentTime = Math.min(v.duration, Math.max(0, v.currentTime + delta));
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    const wasSilent = video.muted || video.volume === 0;
    if (video.volume === 0) video.volume = 1;
    video.muted = !wasSilent;
  };

  const toggleFullscreen = () => {
    const el = containerRef.current;
    if (!el) return;
    const video = videoRef.current as NativeFullscreenVideo | null;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else if (video?.webkitDisplayingFullscreen) {
      video.webkitExitFullscreen?.();
    } else if (document.fullscreenEnabled && el.requestFullscreen) {
      el.requestFullscreen().catch(() => {});
    } else if (video?.webkitEnterFullscreen && video.readyState > 0) {
      video.webkitEnterFullscreen();
    }
  };

  const handleClose = useCallback(() => {
    syncHistory(true);
    onClose();
  }, [onClose, syncHistory]);

  const handleShowDetails = useCallback(() => {
    syncHistory(true);
    onShowDetails?.();
  }, [onShowDetails, syncHistory]);

  const isQualityWarningOpen = phase === 'quality-warning' && Boolean(qualityWarning);
  useModalDialog(warningDialogRef, isQualityWarningOpen, handleClose);

  const betterQualitySource = useMemo(() => {
    if (!qualityWarning) return undefined;
    const pool = alternatives.filter(
      (entry) => entry.id !== qualityWarning.source.id && !assessStreamQualityWarning(entry),
    );
    return pool.find((entry) => entry.cached) ?? pool[0];
  }, [alternatives, qualityWarning]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isQualityWarningOpen) return;
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key.toLowerCase();

    if (key === 'tab') {
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])'))
        .filter((control) => control.getClientRects().length > 0);
      const first = controls[0];
      const last = controls.at(-1);
      if (event.shiftKey && (event.target === first || event.target === event.currentTarget)) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && event.target === last) {
        event.preventDefault();
        first?.focus();
      }
      return;
    }

    if (key === 'escape') {
      event.preventDefault();
      if (event.repeat) return;
      if (openMenu) {
        setOpenMenu(null);
        const trigger = openMenu === 'subs' ? audioButtonRef.current : sourcesButtonRef.current;
        trigger?.focus({ preventScroll: true });
      } else if (document.fullscreenElement === containerRef.current) {
        toggleFullscreen();
      } else {
        handleClose();
      }
      return;
    }

    if (phase !== 'playing' || !(event.target instanceof Element) || openMenu) return;
    if (event.target.closest('input, select, textarea, [contenteditable]:not([contenteditable="false"])')) return;

    let action: () => void;
    switch (key) {
      case ' ':
        if (event.target.closest('button, a, [role="button"]')) return;
        action = togglePlayPause;
        break;
      case 'arrowleft':
        action = () => seekBy(-10);
        break;
      case 'arrowright':
        action = () => seekBy(10);
        break;
      case 'm':
        action = toggleMute;
        break;
      case 'f':
        action = toggleFullscreen;
        break;
      default:
        return;
    }

    event.preventDefault();
    if (!event.repeat || key === 'arrowleft' || key === 'arrowright') {
      action();
      revealChrome();
    }
  };

  const handleAirPlay = () => {
    const video = videoRef.current as WebKitVideoElement | null;
    video?.webkitShowPlaybackTargetPicker?.();
  };

  /**
   * Save the TV's position to watch history (Continue Watching on every device). Built from this
   * title's details up front, so it keeps working if the player closes while the TV plays on.
   */
  const castHistory = {
    profileId,
    tmdbId: target.item.id,
    mediaType: target.item.mediaType,
    season: target.season ?? null,
    episode: target.episode ?? null,
    title: target.item.title,
    posterPath: target.item.posterPath,
    backdropPath: target.item.backdropPath,
    episodeName: target.episodeName ?? null,
  };
  const saveCastProgress = (() => {
    const history = castHistory;
    const fallbackDuration = Math.floor(videoRef.current?.duration || 0);
    const hash = activeHashRef.current;
    return (seconds: number, total: number, final: boolean) => {
      castPosition.current = seconds;
      const durationSeconds = Math.floor(total) || fallbackDuration;
      api.saveWatchHistory({ ...history, progressSeconds: Math.floor(seconds), durationSeconds }, final).catch(() => {});
      api.sendStreamHeartbeat(hash);
    };
  })();

  const handleCast = async () => {
    if (!playbackUrl || castRequestRef.current) return;
    if (casting) {
      try {
        await showCastPicker();
      } catch (err) {
        setCastStatus(err instanceof Error ? err.message : 'Could not open the Cast menu.');
      }
      return;
    }

    const request = new AbortController();
    castRequestRef.current = request;
    setCastPending(true);
    try {
      const url = new URL(castPlaybackUrl ?? playbackUrl, window.location.origin);
      const extension = castFileExtension(selectedSource, { format: playbackFormat, fileName: playbackFile?.name, url: playbackUrl });
      if (playbackFormat === 'direct' && extension === 'mkv') {
        throw new Error('This MKV needs to be converted to HLS or MP4 before it can cast. Choose another source to play on your TV.');
      }
      if (!castPlaybackUrl && url.origin === window.location.origin && url.pathname.startsWith('/api/stream/')) {
        throw new Error('This stream needs a new playback link to cast. Reopen the title and try again.');
      }
      const contentType = playbackFormat === 'hls' ? 'application/x-mpegURL' :
        ({ webm: 'video/webm', ts: 'video/mp2t' } as Record<string, string>)[extension ?? ''] ?? 'video/mp4';
      const hls = hlsRef.current;
      const video = Boolean(hls?.latestLevelDetails?.fragments[0]?.initSegment);
      const selectedAudio = hls?.audioTracks[hls.audioTrack];
      const audio = selectedAudio?.url ? Boolean(selectedAudio.details?.fragments[0]?.initSegment) : video;

      setCastStatus('Connecting to TV…');
      const unwatch = await castMediaUrl({
        url: url.href,
        contentType,
        fragments: playbackFormat === 'hls' ? { video, audio } : undefined,
        title: target.item.title,
        subtitle:
          target.season !== undefined && target.episode !== undefined
            ? `S${target.season}:E${target.episode}${target.episodeName ? ` — ${target.episodeName}` : ''}`
            : undefined,
        posterUrl: tmdbBackdropUrl(target.item.backdropPath, 'w780'),
        signal: request.signal,
        getCurrentTime: () => videoRef.current?.currentTime ?? 0,
        onLoading: () => setCastStatus('Starting playback on TV…'),
        onStopped: (failed) => {
          unwatchCastRef.current = null;
          castingRef.current = false;
          setCasting(false);
          setCastStatus(failed ? 'The TV stopped playing this stream. Try another source.' : null);
          // Carry on here from where the TV was.
          const video = videoRef.current;
          if (video && castPosition.current > 0 && Number.isFinite(video.duration)) {
            video.currentTime = Math.min(castPosition.current, Math.max(0, video.duration - 1));
          }
        },
        onProgress: saveCastProgress,
      });
      if (request.signal.aborted) {
        unwatch?.();
        return;
      }
      if (unwatch) {
        unwatchCastRef.current = unwatch;
        castingRef.current = true;
        videoRef.current?.pause();
        setCasting(true);
      }
      setCastStatus(unwatch ? 'Playing on TV' : null);
    } catch (err) {
      if (!request.signal.aborted) setCastStatus(err instanceof Error ? err.message : 'Could not start casting.');
    } finally {
      if (castRequestRef.current === request) {
        castRequestRef.current = null;
        setCastPending(false);
      }
    }
  };

  const canSeek = Number.isFinite(duration) && duration > 0;
  const progressPercent = canSeek ? Math.min(100, (currentTime / duration) * 100) : 0;
  const bufferedPercent = canSeek ? Math.min(100, (bufferedEnd / duration) * 100) : 0;
  const showChrome = chromeVisible || phase !== 'playing' || mediaStatus !== 'ready' || !isPlaying || scrubbing;
  const showHeader = showChrome || castPending || Boolean(castStatus);
  const untriedAlternatives = alternatives.filter((entry) => !failedSourceIds.has(entry.id));
  const alternateSource = untriedAlternatives.find((entry) => entry.cached) ?? untriedAlternatives[0];
  const tryAlternateSource = (nextSource: StreamSource) => {
    const failedId = selectedSource?.id ?? selectedSourceIdRef.current;
    if (failedId) {
      setFailedSourceIds((prev) => (prev.has(failedId) ? prev : new Set([...prev, failedId])));
    }
    void resolveStream(nextSource.id, undefined, lastPosition.current);
  };
  // A download nobody is seeding will never finish: move to the next source on its own.
  const stuckSourceId = downloadIssue === 'stuck' ? selectedSource?.id : undefined;
  useEffect(() => {
    if (!stuckSourceId || !alternateSource) return;
    const timer = window.setTimeout(() => tryAlternateSource(alternateSource), 2_000);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stuckSourceId]);

  const retryStream = () => {
    setFailedSourceIds(new Set());
    if (phase === 'error') {
      void resolveStream(undefined, undefined, lastPosition.current);
      return;
    }
    const { id, audioIndex } = requestedSource.current;
    const sameSource = !id || id === selectedSource?.id;
    const audio = audioIndex ?? (sameSource && torboxAudioTracks.length ? selectedTorboxAudio : undefined);
    void resolveStream(id ?? selectedSource?.id, audio, lastPosition.current);
  };
  const downloadPercent = Math.round(Math.min(1, Math.max(0, downloadMeta?.progress ?? 0)) * 100);
  const downloadState = downloadMeta?.downloadState ?? '';
  const downloadLabel = downloadIssue === 'failed' ? 'Download failed'
    : downloadIssue === 'connection-lost' ? 'Download status unavailable'
    : downloadIssue === 'reconnecting' ? 'Reconnecting to the debrid service…'
    : downloadIssue === 'stuck'
      ? (alternateSource ? 'Download stalled. Switching to another source…' : 'Download stalled')
    : describeDownloadStage({
      state: downloadState, progress: downloadMeta?.progress ?? 0, speed: downloadMeta?.downloadSpeed,
      seeds: downloadMeta?.seeds, isTorrent: downloadMeta?.mediaType === 'torrent',
    });
  const downloadedBytes = selectedSource && selectedSource.sizeBytes > 0 ? selectedSource.sizeBytes * Math.min(1, downloadMeta?.progress ?? 0) : 0;

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Video player: ${target.item.title}`}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      onPointerMove={(event) => { if (event.pointerType === 'mouse') revealChrome(); }}
      onFocusCapture={revealChrome}
      onBlurCapture={revealChrome}
      className="player-overlay fixed inset-0 z-50 flex flex-col bg-black text-white select-none"
    >
      {/* Video Surface */}
      <video
        ref={videoRef}
        tabIndex={-1}
        playsInline
        crossOrigin="anonymous"
        {...({ 'x-webkit-airplay': 'allow' } as Record<string, string>)}
        onPointerUp={(event) => {
          revealChrome();
          if (phase === 'playing' && event.pointerType === 'mouse' && event.button === 0) togglePlayPause();
        }}
        onPlay={() => {
          setIsPlaying(true);
          setEpisodeEnded(false);
          setNextCountdown(null);
        }}
        onPlaying={() => {
          if (phase === 'playing' && selectedTorboxAudio === requestedSource.current.audioIndex) {
            audioSwitchRef.current = null;
          }
          viableFoundRef.current = true;
          if (deadlineTimerRef.current !== null) {
            window.clearTimeout(deadlineTimerRef.current);
            deadlineTimerRef.current = null;
          }
          setMediaStatus('ready');
        }}
        onCanPlay={({ currentTarget: video }) => {
          if (video.paused) setMediaStatus((status) => status === 'waiting' ? 'ready' : status);
        }}
        onWaiting={() => {
          if (phase === 'playing') setMediaStatus((status) => status === 'needs-play' ? status : 'waiting');
        }}
        onError={({ currentTarget: video }) => {
          if (phase !== 'playing' || !video.error || hlsRef.current) return;
          if (retryAudioSwitch.current()) return;
          handleSourceFailure('The video couldn’t load.', undefined, true);
        }}
        onPause={() => {
          setIsPlaying(false);
          syncHistory(false);
        }}
        onVolumeChange={({ currentTarget: video }) => {
          setVolume(video.volume);
          setMuted(video.muted);
        }}
        onTimeUpdate={() => {
          const v = videoRef.current;
          if (!v) return;
          setCurrentTime(v.currentTime);
          if (attachedTarget.current === targetKey) lastPosition.current = v.currentTime;
          setBufferedEnd(v.buffered.length > 0 ? v.buffered.end(v.buffered.length - 1) : 0);
        }}
        onSeeking={() => {
          setEpisodeEnded(false);
          setNextCountdown(null);
        }}
        onDurationChange={({ currentTarget: video }) => {
          setDuration(Number.isFinite(video.duration) ? video.duration : 0);
        }}
        onEnded={() => {
          setIsPlaying(false);
          setEpisodeEnded(true);
          syncHistory(false);
        }}
        className="h-full w-full bg-black object-contain"
      >
        {activeSubtitle?.kind === 'external' && (
          <track
            key={activeSubtitle.key}
            ref={externalSubtitleRef}
            kind="captions"
            src={activeSubtitle.url}
            srcLang={selectedSubtitle?.language}
            label={selectedSubtitle?.label || 'Subtitles'}
          />
        )}
      </video>

      {/* Top Overlay Bar */}
      <div
        className={`player-top scrim-top pointer-events-none absolute inset-x-0 top-0 z-20 flex items-start justify-between gap-2 transition-opacity duration-300 has-[:focus-visible]:opacity-100 ${
          showHeader ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <div className={`flex min-w-0 items-center gap-2 sm:gap-3 ${showHeader ? 'pointer-events-auto' : ''}`}>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Back to catalog"
            aria-keyshortcuts="Escape"
            className="flex size-11 shrink-0 items-center justify-center rounded-full bg-black/75 text-white transition hover:bg-[#232323]"
          >
            <ArrowLeft className="h-5 w-5" aria-hidden="true" />
          </button>
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-1.5">
              <h1 className="truncate text-sm font-bold sm:text-lg">{target.item.title}</h1>
              {onShowDetails ? (
                <button
                  type="button"
                  onClick={handleShowDetails}
                  aria-label={`More info about ${target.item.title}`}
                  title="More info"
                  className="flex size-8 shrink-0 items-center justify-center rounded-full text-white/80 transition hover:bg-white/15 hover:text-white"
                >
                  <Info className="h-4.5 w-4.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>
            {target.season !== undefined && target.episode !== undefined && (
              <p className="truncate text-xs text-[#B3B3B3]">
                Season {target.season}, Episode {target.episode}
                {target.episodeName ? ` — ${target.episodeName}` : ''}
              </p>
            )}
          </div>
        </div>

        <div className={`flex shrink-0 items-center gap-1 sm:gap-2 ${showHeader ? 'pointer-events-auto' : ''}`}>
          {castStatus && (
            <span role="status" className="max-w-40 rounded bg-black/85 px-2 py-1 text-xs text-white/90">
              {castStatus}
            </span>
          )}
          {playbackUrl && airPlaySupported && (
            <button
              type="button"
              onClick={handleAirPlay}
              aria-label="AirPlay"
              className="flex size-11 items-center justify-center rounded-full bg-black/75 text-white transition hover:bg-[#232323]"
            >
              <Airplay className="h-5 w-5" aria-hidden="true" />
            </button>
          )}
          {playbackUrl && phase === 'playing' && <button
            type="button"
            onClick={handleCast}
            aria-label={casting ? 'Manage Google Cast' : 'Cast to TV'}
            aria-pressed={casting}
            disabled={castPending}
            className="flex size-11 items-center justify-center rounded-full bg-black/75 text-white transition hover:bg-[#232323] disabled:opacity-50"
          >
            <Cast className="h-5 w-5" aria-hidden="true" />
          </button>}
        </div>
      </div>

      {/* Resolving Spinner */}
      {phase === 'resolving' && (
        <div role="status" className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-black/85 px-6 text-center">
          <Loader2 className="h-12 w-12 animate-spin text-[#E50914]" aria-hidden="true" />
          <p className="mt-4 text-lg font-semibold">Finding the best stream…</p>
        </div>
      )}

      {phase === 'playing' && mediaStatus !== 'ready' && (
        <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center p-4 text-center">
          <div className="rounded-lg bg-black/85 px-5 py-4 shadow-xl">
            {mediaStatus === 'needs-play' ? (
              <button type="button" onClick={togglePlayPause} className="pointer-events-auto inline-flex min-h-11 items-center gap-2 rounded bg-white px-5 font-bold text-black hover:bg-white/85">
                <Play className="size-4 fill-black" aria-hidden="true" /> Play video
              </button>
            ) : (
              <>
                <p role="status" className="flex items-center justify-center gap-3 text-sm font-medium">
                  <Loader2 className="size-5 motion-safe:animate-spin" aria-hidden="true" />
                  {mediaStatus === 'opening' ? 'Starting video…' : 'Buffering video…'}
                </p>
                {mediaStatus === 'waiting' && (
                  <button type="button" onClick={retryStream} className="pointer-events-auto mt-2 min-h-11 rounded px-3 text-sm text-[#E5E5E5] hover:bg-white/15">Retry stream</button>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* Uncached Live Download Progress Screen */}
      {phase === 'downloading' && downloadMeta && (
        <div className="player-message absolute inset-0 z-10 flex flex-col items-center bg-[#141414]/95 text-center">
          <div className="my-auto w-full max-w-md rounded-xl border border-white/10 bg-[#181818] p-4 shadow-2xl sm:p-7">
            <h2 className="text-lg font-bold">Preparing {target.item.title}</h2>
            <p role="status" className="mt-1 text-sm font-semibold text-[#E5E5E5]">{downloadLabel}</p>

            <div role="progressbar" aria-label="Download progress" aria-valuenow={downloadPercent} aria-valuemin={0} aria-valuemax={100} className="mt-5 h-2.5 w-full overflow-hidden rounded-full bg-white/15">
              <div
                className="h-full bg-[#E50914] transition-[width] duration-500"
                style={{ width: `${downloadPercent}%` }}
              />
            </div>

            <p className="mt-2 flex justify-between gap-2 text-xs text-[#B3B3B3]">
              <span>{downloadPercent}% complete</span>
              {downloadedBytes > 0 && selectedSource && <span>{formatBytes(downloadedBytes)} of {formatBytes(selectedSource.sizeBytes)}</span>}
            </p>
            {selectedSource && (
              <p className="mt-2 truncate text-left text-xs text-[#8C8C8C]" title={selectedSource.title}>
                {selectedSource.quality !== 'unknown' ? `${selectedSource.quality.toUpperCase()} · ` : ''}{selectedSource.title}
              </p>
            )}

            <div className={`mt-4 grid gap-2 rounded bg-[#141414] p-3 text-xs ${downloadMeta.mediaType === 'torrent' ? 'grid-cols-3' : 'grid-cols-2'}`}>
              <div>
                <p className="text-[#B3B3B3]">Speed</p>
                <p className="mt-0.5 font-semibold text-white">
                  {downloadMeta.downloadSpeed > 0
                    ? `${formatBytes(downloadMeta.downloadSpeed)}/s`
                    : '—'}
                </p>
              </div>
              {downloadMeta.mediaType === 'torrent' && <div>
                <p className="text-[#B3B3B3]">Seeds</p>
                <p className="mt-0.5 font-semibold text-white">{downloadMeta.seeds}</p>
              </div>}
              <div>
                <p className="text-[#B3B3B3]">ETA</p>
                <p className="mt-0.5 font-semibold text-white">
                  {downloadMeta.etaSeconds !== null && downloadMeta.etaSeconds > 0 ? formatDurationSeconds(downloadMeta.etaSeconds) : '—'}
                </p>
              </div>
            </div>

            <p className="mt-4 text-xs text-[#B3B3B3]">
              {downloadIssue === 'failed' ? 'The debrid service could not finish this download.'
                : downloadIssue === 'connection-lost' ? 'Arrflix will keep checking this download and resume when it’s ready.'
                : 'Playback starts automatically when the stream is ready.'}
            </p>

            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <button
                type="button"
                onClick={handleClose}
                className="min-h-11 rounded border border-white/35 px-3 text-sm font-semibold text-white hover:border-white"
              >
                Back to Browse
              </button>
              {downloadIssue === 'connection-lost' && (
                <button
                  type="button"
                  onClick={() => {
                    setDownloadIssue('reconnecting');
                    setDownloadStatusCheck((previous) => previous + 1);
                  }}
                  className="brand-action min-h-11 rounded px-3 text-sm font-semibold"
                >
                  Check Status
                </button>
              )}
              {alternateSource && (
                <button
                  type="button"
                  onClick={() => tryAlternateSource(alternateSource)}
                  className="min-h-11 rounded bg-white px-3 text-sm font-bold text-black hover:bg-white/90"
                >
                  {alternateSource.cached ? 'Try Ready Source' : 'Try Another Source'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Error State with Quick Source Switching */}
      {phase === 'error' && (
        <div className="player-message absolute inset-0 z-10 flex flex-col items-center bg-black/90 text-center">
          <div className="my-auto max-w-md rounded-xl border border-white/10 bg-[#181818] p-4 sm:p-7">
            <h2 className="text-xl font-bold text-white">
              {restrictedError ? 'Restricted on Kids Profile' : 'Playback Unavailable'}
            </h2>
            <p role="alert" className="mt-2 text-sm text-[#B3B3B3]">{errorMessage}</p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              {!restrictedError && (
                <button
                  type="button"
                  onClick={retryStream}
                  className="brand-action min-h-11 rounded px-5 text-sm font-bold"
                >
                  Retry
                </button>
              )}
              {!restrictedError && alternateSource && (
                <button
                  type="button"
                  onClick={() => tryAlternateSource(alternateSource)}
                  className="min-h-11 rounded bg-white px-5 text-sm font-bold text-black hover:bg-white/90"
                >
                  Try Next Source
                </button>
              )}
              <button
                type="button"
                onClick={handleClose}
                className="min-h-11 rounded border border-white/35 px-5 text-sm font-semibold text-white hover:border-white"
              >
                Back to Browse
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Low-Quality / Theater Capture Warning Dialog (before playback begins) */}
      <dialog
        ref={warningDialogRef}
        aria-labelledby="quality-warning-title"
        className="w-full max-w-md text-white shadow-2xl"
      >
        {qualityWarning && (
          <div className="rounded-xl border border-white/15 bg-[#181818] p-6">
            <div className="flex items-start gap-3">
              <div className="grid size-10 shrink-0 place-items-center rounded-full bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/30">
                <AlertTriangle className="size-5" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <span className="inline-block rounded bg-amber-500/15 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-amber-300">
                  {qualityWarning.warning.badgeLabel}
                </span>
                <h1 id="quality-warning-title" className="mt-2 text-lg font-bold text-white">
                  {qualityWarning.warning.headline}
                </h1>
              </div>
            </div>

            <p className="mt-3 text-sm leading-relaxed text-[#D4D4D4]">
              {qualityWarning.warning.summary}
            </p>

            <div className="mt-4 rounded-lg border border-white/10 bg-[#141414] px-3.5 py-2.5 text-xs">
              <p className="truncate font-medium text-white" title={qualityWarning.source.title}>
                {qualityWarning.source.title}
              </p>
              <div className="mt-1 flex flex-wrap gap-2 text-[#B3B3B3]">
                <span className="uppercase">
                  {qualityWarning.source.quality === 'unknown'
                    ? 'Unknown res'
                    : qualityWarning.source.quality}
                </span>
                <span className="uppercase">{qualityWarning.source.videoCodec}</span>
                {qualityWarning.source.sizeBytes > 0 && (
                  <span>{formatBytes(qualityWarning.source.sizeBytes)}</span>
                )}
              </div>
            </div>

            <div className="mt-5 flex flex-wrap justify-end gap-2.5">
              <button
                type="button"
                data-dialog-autofocus
                autoFocus
                onClick={() => warningDialogRef.current?.close()}
                className="min-h-11 rounded-md border border-white/30 px-4 text-sm font-semibold text-white transition hover:border-white"
              >
                Go Back
              </button>
              {betterQualitySource && (
                <button
                  type="button"
                  onClick={() => {
                    setQualityWarning(null);
                    void resolveStream(
                      betterQualitySource.id,
                      undefined,
                      videoRef.current?.currentTime ?? lastPosition.current,
                    );
                  }}
                  className="min-h-11 rounded-md bg-white/15 px-4 text-sm font-semibold text-white transition hover:bg-white/25"
                >
                  Use {betterQualitySource.quality.toUpperCase()} Source
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  approvedLowQualitySourceIdRef.current = qualityWarning.source.id;
                  setQualityWarning(null);
                  setPhase('playing');
                }}
                className="min-h-11 rounded-md bg-white px-4 text-sm font-bold text-black transition hover:bg-white/90"
              >
                Play Anyway
              </button>
            </div>
          </div>
        )}
      </dialog>

      {/* Next Episode 10-Second Countdown Overlay */}
      {showNext && nextEpisode && (
        <div className={`player-next absolute z-30 rounded-lg border border-white/20 bg-[#181818]/95 p-3 shadow-2xl backdrop-blur-md sm:p-4 ${openMenu ? 'pointer-events-none invisible' : ''}`}>
          <p role="status" className="text-xs font-semibold text-[#E5E5E5]">{episodeEnded ? 'Next episode is starting soon.' : 'Up next after this episode'}</p>
          {episodeEnded && nextCountdown !== null && <p className="text-sm font-semibold tabular-nums" aria-live="off">Starting in {nextCountdown}s</p>}
          <p className="mt-1 line-clamp-2 text-sm font-bold text-white">
            S{nextEpisode.season} · E{nextEpisode.episode.episodeNumber}: {nextEpisode.episode.name}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={playNextEpisode}
              className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded bg-white px-3 text-xs font-bold whitespace-nowrap text-black hover:bg-white/90"
            >
              <SkipForward className="h-4 w-4 fill-black" aria-hidden="true" />
              Play Now
            </button>
            <button
              type="button"
              onClick={() => {
                setDismissedNextOverlay(true);
                setNextCountdown(null);
                containerRef.current?.focus({ preventScroll: true });
              }}
              className="min-h-11 rounded border border-white/35 px-3 text-xs font-semibold text-white hover:border-white"
            >
              Watch Credits
            </button>
          </div>
        </div>
      )}

      {/* Bottom Netflix-Styled Player Controls */}
      {phase === 'playing' && (
        <div
          className={`player-bottom scrim-bottom absolute inset-x-0 bottom-0 z-20 pt-20 transition-opacity duration-300 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 ${
            showChrome ? 'opacity-100' : 'pointer-events-none opacity-0'
          }`}
        >
          {/* Scrubber */}
          <div
            className="group relative flex h-11 items-center rounded has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-white sm:mb-2 sm:h-6"
            onPointerMove={(event) => {
              if (!canSeek || event.pointerType === 'touch') return;
              const { left, width } = event.currentTarget.getBoundingClientRect();
              if (width > 0) {
                setScrubPreview(Math.min(1, Math.max(0, (event.clientX - left) / width)));
              }
            }}
            onPointerLeave={() => setScrubPreview(null)}
          >
            <div className="relative h-1.5 w-full rounded-full bg-white/25">
              <div
                className="absolute inset-y-0 left-0 rounded-full bg-white/40"
                style={{ width: `${bufferedPercent}%` }}
              />
              <div
                className="absolute inset-y-0 left-0 rounded-full bg-[#E50914]"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            {canSeek && scrubPreview !== null && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute bottom-full hidden -translate-x-1/2 rounded bg-black/90 px-2 py-1 text-xs font-medium tabular-nums group-hover:block"
                style={{ left: `clamp(1.25rem, ${scrubPreview * 100}%, calc(100% - 1.25rem))` }}
              >
                {formatDurationSeconds(scrubPreview * duration)}
              </span>
            )}
            <label htmlFor="player-scrubber" className="visually-hidden">
              Seek video position
            </label>
            <input
              id="player-scrubber"
              type="range"
              min={0}
              max={canSeek ? duration : 1}
              step={1}
              value={canSeek ? currentTime : 0}
              disabled={!canSeek}
              aria-valuetext={formatDurationSeconds(canSeek ? currentTime : 0)}
              onPointerDown={() => setScrubbing(true)}
              onPointerUp={() => setScrubbing(false)}
              onPointerCancel={() => setScrubbing(false)}
              onLostPointerCapture={() => setScrubbing(false)}
              onBlur={() => setScrubbing(false)}
              onChange={(e) => {
                const val = Number(e.target.value);
                if (videoRef.current) videoRef.current.currentTime = val;
                setCurrentTime(val);
              }}
              className="absolute inset-0 m-0 h-full w-full appearance-none opacity-0 disabled:cursor-default [&::-moz-range-thumb]:w-px [&::-webkit-slider-thumb]:w-px [&::-webkit-slider-thumb]:appearance-none"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 sm:gap-3">
            <div className="flex min-w-0 items-center gap-1 sm:gap-4">
              <button
                type="button"
                onClick={togglePlayPause}
                aria-label={isPlaying ? 'Pause' : 'Play'}
                aria-keyshortcuts="Space"
                className="flex size-11 items-center justify-center rounded-full hover:bg-white/15"
              >
                {isPlaying ? (
                  <Pause className="h-6 w-6 fill-white" aria-hidden="true" />
                ) : (
                  <Play className="h-6 w-6 fill-white" aria-hidden="true" />
                )}
              </button>

              <button
                type="button"
                onClick={() => seekBy(-10)}
                aria-label="Rewind 10 seconds"
                aria-keyshortcuts="ArrowLeft"
                className="flex size-11 items-center justify-center rounded-full hover:bg-white/15"
              >
                <RotateCcw className="h-5 w-5" aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={() => seekBy(10)}
                aria-label="Forward 10 seconds"
                aria-keyshortcuts="ArrowRight"
                className="flex size-11 items-center justify-center rounded-full hover:bg-white/15"
              >
                <RotateCw className="h-5 w-5" aria-hidden="true" />
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={muted || volume === 0 ? 'Unmute' : 'Mute'}
                  aria-keyshortcuts="M"
                  className="flex size-11 items-center justify-center rounded-full hover:bg-white/15"
                >
                  {muted || volume === 0 ? (
                    <VolumeX className="h-5 w-5" aria-hidden="true" />
                  ) : (
                    <Volume2 className="h-5 w-5" aria-hidden="true" />
                  )}
                </button>
                <label htmlFor="player-volume" className="visually-hidden">
                  Volume
                </label>
                <input
                  id="player-volume"
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    const video = videoRef.current;
                    if (!video) return;
                    const nextVolume = Number(e.target.value);
                    if (nextVolume > 0) video.volume = nextVolume;
                    video.muted = nextVolume === 0;
                  }}
                  className="hidden w-20 accent-[#E50914] sm:block"
                />
              </div>

              <span className="text-xs font-medium text-[#E5E5E5] tabular-nums">
                {formatDurationSeconds(currentTime)} / {formatDurationSeconds(duration)}
              </span>
            </div>

            <div className="relative ml-auto flex items-center gap-1 sm:gap-3">
              {/* Audio & Subtitles Button */}
              <button
                ref={audioButtonRef}
                type="button"
                onClick={() => setOpenMenu((m) => (m === 'subs' ? null : 'subs'))}
                aria-expanded={openMenu === 'subs'}
                aria-controls={openMenu === 'subs' ? 'player-audio-options' : undefined}
                aria-label="Audio and subtitles"
                className="flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded px-2.5 text-xs font-semibold text-white/90 hover:bg-white/15"
              >
                <Captions className="h-5 w-5" aria-hidden="true" />
                <span className="hidden sm:inline">Audio &amp; Subs</span>
              </button>

              {/* Subtle Quality / Source Switcher */}
              <button
                ref={sourcesButtonRef}
                type="button"
                onClick={() => setOpenMenu((m) => (m === 'sources' ? null : 'sources'))}
                aria-expanded={openMenu === 'sources'}
                aria-controls={openMenu === 'sources' ? 'player-source-options' : undefined}
                aria-label="Quality and source switcher"
                className="flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded px-2.5 text-xs font-semibold text-white/85 hover:bg-white/15 hover:text-white"
              >
                <Settings2 className="h-4 w-4" aria-hidden="true" />
                {selectedSource && (
                  <span className="hidden text-[11px] uppercase sm:inline">
                    {selectedSource.quality !== 'unknown' ? selectedSource.quality : playbackFormat}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={toggleFullscreen}
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
                aria-keyshortcuts="F"
                className="flex size-11 items-center justify-center rounded-full hover:bg-white/15"
              >
                {isFullscreen ? (
                  <Minimize className="h-5 w-5" aria-hidden="true" />
                ) : (
                  <Maximize className="h-5 w-5" aria-hidden="true" />
                )}
              </button>

              {/* Audio & Subtitles Popover */}
              {openMenu === 'subs' && (
                <div
                  ref={menuRef}
                  id="player-audio-options"
                  role="group"
                  aria-label="Audio and subtitles"
                  className="player-panel absolute right-0 bottom-14 z-30 w-80 overflow-y-auto overscroll-contain rounded-lg border border-white/15 bg-[#181818]/95 p-3 shadow-2xl backdrop-blur-md sm:p-4"
                >
                  {audioOptions.length > 0 && (
                    <div className="mb-4">
                      <p className="mb-2 text-xs font-bold uppercase tracking-wider text-[#B3B3B3]">
                        Audio Track
                      </p>
                      <div className="space-y-1">
                        {audioOptions.map((option) => {
                          const selected = option.candidates.some((track) => track.kind === 'torbox'
                            ? track.index === selectedTorboxAudio
                            : track.id === activeHlsAudio);
                          return (
                            <button
                              key={option.language}
                              type="button"
                              aria-pressed={selected}
                              onClick={() => { if (!selected) selectAudioLanguage(option.candidates); }}
                              className="player-option"
                            >
                              <span className="truncate">{option.label}</span>
                              {selected && (
                                <Check className="h-3.5 w-3.5 text-[#E50914]" aria-hidden="true" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="mb-4">
                    <p className="mb-2 text-xs font-bold uppercase tracking-wider text-[#B3B3B3]">
                      Sound
                    </p>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={compressAudio}
                      onClick={() => setCompressAudio((value) => !value)}
                      className="player-option"
                    >
                      <span className="truncate">Reduce loud sounds</span>
                      <span className={`text-xs font-semibold ${compressAudio ? 'text-[#E50914]' : 'text-[#8C8C8C]'}`}>{compressAudio ? 'On' : 'Off'}</span>
                    </button>
                  </div>

                  {audioOptions.length === 0 && playbackUrl && (
                    <div className="mb-4">
                      <p className="mb-2 text-xs font-bold uppercase tracking-wider text-[#B3B3B3]">
                        Audio Track
                      </p>
                      <div className="space-y-1">
                        <div className="player-option" aria-current="true">
                          <span className="truncate">File default</span>
                          <Check className="h-3.5 w-3.5 text-[#E50914]" aria-hidden="true" />
                        </div>
                        {playbackFormat === 'direct' && selectedSource && selectedSource.sourceType !== 'library' && (
                          <button
                            type="button"
                            onClick={() => resolveStream(
                              selectedSource.id,
                              undefined,
                              videoRef.current?.currentTime ?? lastPosition.current,
                            )}
                            className="player-option text-[#B3B3B3]"
                          >
                            <span className="truncate">Load other audio tracks</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  <div>
                    <p className="mb-2 text-xs font-bold uppercase tracking-wider text-[#B3B3B3]">
                      Subtitles
                    </p>
                    <div className="space-y-1">
                      <button
                        type="button"
                        aria-pressed={!selectedSubtitle}
                        onClick={() => {
                          setSubtitleLanguage('off');
                          setSelectedSubtitleKey(null);
                          setSubtitleOffsetSeconds(0);
                        }}
                        className="player-option"
                      >
                        <span>Off</span>
                        {!selectedSubtitle && (
                          <Check className="h-3.5 w-3.5 text-[#E50914]" aria-hidden="true" />
                        )}
                      </button>

                      {subtitleOptions.map((option) => (
                        <button
                          key={option.language}
                          type="button"
                          aria-pressed={selectedSubtitle?.language === option.language}
                          onClick={() => {
                            setSubtitleLanguage(option.language);
                            setSelectedSubtitleKey(null);
                            setSubtitleOffsetSeconds(0);
                          }}
                          className="player-option"
                        >
                          <span className="truncate">{option.label}</span>
                          {selectedSubtitle?.language === option.language && (
                            <Check className="h-3.5 w-3.5 text-[#E50914]" aria-hidden="true" />
                          )}
                        </button>
                      ))}
                    </div>

                    {selectedSubtitle && selectedSubtitle.candidates.length > 1 && (
                      <div className="mt-3 border-t border-white/10 pt-3">
                        <p className="mb-1.5 text-[11px] font-bold uppercase tracking-wider text-[#B3B3B3]">
                          Subtitle Release
                        </p>
                        <div className="space-y-1">
                          {selectedSubtitle.candidates.slice(0, 8).map((candidate) => {
                            const active = activeSubtitle?.key === candidate.key;
                            const displayLabel =
                              candidate.kind === 'hls'
                                ? `${candidate.label || 'Track'} (Embedded)`
                                : candidate.label;
                            return (
                              <button
                                key={candidate.key}
                                type="button"
                                aria-pressed={active}
                                onClick={() => {
                                  setSelectedSubtitleKey(candidate.key);
                                  setSubtitleOffsetSeconds(0);
                                }}
                                className="player-option text-xs"
                              >
                                <span className="truncate">{displayLabel}</span>
                                {active && (
                                  <Check className="h-3.5 w-3.5 shrink-0 text-[#E50914]" aria-hidden="true" />
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {activeSubtitle && (
                      <div className="mt-3 border-t border-white/10 pt-3" role="group" aria-label="Subtitle timing adjustment">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <p className="text-[11px] font-bold uppercase tracking-wider text-[#B3B3B3]">
                            Subtitle Sync
                          </p>
                          <span role="status" className="text-xs font-semibold text-white tabular-nums">
                            {subtitleOffsetSeconds === 0
                              ? 'On time (0.0s)'
                              : `${subtitleOffsetSeconds > 0 ? '+' : ''}${subtitleOffsetSeconds.toFixed(1)}s (${subtitleOffsetSeconds > 0 ? 'later' : 'earlier'})`}
                          </span>
                        </div>
                        <div className="grid grid-cols-5 gap-1">
                          {([-0.5, -0.1] as const).map((delta) => (
                            <button
                              key={delta}
                              type="button"
                              aria-label={`${delta.toFixed(1)}s earlier`}
                              onClick={() =>
                                setSubtitleOffsetSeconds((prev) => Math.max(-30, Math.round((prev + delta) * 10) / 10))
                              }
                              className="min-h-11 rounded border border-white/15 bg-white/5 px-1 text-xs font-semibold text-white tabular-nums transition hover:bg-white/15"
                            >
                              {delta.toFixed(1)}s
                            </button>
                          ))}
                          <button
                            type="button"
                            aria-label="Reset subtitle sync"
                            aria-disabled={subtitleOffsetSeconds === 0}
                            onClick={() => {
                              if (subtitleOffsetSeconds !== 0) setSubtitleOffsetSeconds(0);
                            }}
                            className={`min-h-11 rounded border border-white/15 px-1 text-xs font-semibold transition ${
                              subtitleOffsetSeconds === 0
                                ? 'bg-white/5 text-[#B3B3B3] opacity-60'
                                : 'bg-white/10 text-white hover:bg-white/20'
                            }`}
                          >
                            Reset
                          </button>
                          {([0.1, 0.5] as const).map((delta) => (
                            <button
                              key={delta}
                              type="button"
                              aria-label={`+${delta.toFixed(1)}s later`}
                              onClick={() =>
                                setSubtitleOffsetSeconds((prev) => Math.min(30, Math.round((prev + delta) * 10) / 10))
                              }
                              className="min-h-11 rounded border border-white/15 bg-white/5 px-1 text-xs font-semibold text-white tabular-nums transition hover:bg-white/15"
                            >
                              +{delta.toFixed(1)}s
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Quality / Alternate Source Popover */}
              {openMenu === 'sources' && (
                <div
                  ref={menuRef}
                  id="player-source-options"
                  role="group"
                  aria-label="Quality and sources"
                  className="player-panel absolute right-0 bottom-14 z-30 w-96 overflow-y-auto overscroll-contain rounded-lg border border-white/15 bg-[#181818]/95 p-3 shadow-2xl backdrop-blur-md sm:p-4"
                >
                  <div className="mb-2 flex items-center justify-between">
                    <p className="text-xs font-bold uppercase tracking-wider text-[#B3B3B3]">
                      Quality &amp; Sources
                    </p>
                    <span className="text-xs text-[#B3B3B3]">{visibleSources.length} of {allSources.length}</span>
                  </div>
                  {sourceFilters.length > 2 && allSources.length > 4 && (
                    <div className="mb-2 flex flex-wrap gap-1.5" role="group" aria-label="Filter sources">
                      {sourceFilters.map((filter) => (
                        <button
                          key={filter.id}
                          type="button"
                          aria-pressed={activeSourceFilter.id === filter.id}
                          onClick={() => setSourceFilter(filter.id)}
                          className={`min-h-8 rounded-full border px-3 text-xs font-semibold transition ${
                            activeSourceFilter.id === filter.id
                              ? 'border-white bg-white text-black'
                              : 'border-white/20 text-[#E5E5E5] hover:border-white/50'
                          }`}
                        >
                          {filter.label}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="space-y-1.5">
                    {visibleSources.map((src) => {
                      const active = selectedSource?.id === src.id;
                      const srcWarning = assessStreamQualityWarning(src);
                      return (
                        <button
                          key={src.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => {
                            setOpenMenu(null);
                            sourcesButtonRef.current?.focus();
                            if (!active) {
                              userPickedSourceRef.current = src.id;
                              void resolveStream(src.id, undefined, videoRef.current?.currentTime ?? lastPosition.current);
                            }
                          }}
                          className={`flex min-h-11 w-full items-start justify-between gap-2 rounded border px-3 py-2 text-left text-xs transition ${
                            active
                              ? 'border-[#E50914] bg-[#E50914]/15'
                              : 'border-white/10 bg-[#141414] hover:border-white/35'
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-semibold">
                              <span className="uppercase text-white">{src.quality === 'unknown' ? 'Original quality' : src.quality}</span>
                              {srcWarning?.reason === 'theater_cam' && (
                                <span className="text-amber-300">CAM / Low quality</span>
                              )}
                              {canCastSource(src) && (
                                <span
                                  className="inline-flex items-center gap-1 text-sky-300"
                                  title="Expected to work on common Google Cast receivers"
                                >
                                  <Cast className="h-3 w-3" aria-hidden="true" />
                                  Castable
                                </span>
                              )}
                              {src.cached ? (
                                <span className="text-[#B9EDC5]">Ready to play</span>
                              ) : (
                                <span className="text-amber-200">Needs download</span>
                              )}
                            </div>
                            <p className="mt-1 truncate text-[#E5E5E5]">{src.title}</p>
                            <div className="mt-1 flex flex-wrap gap-1.5 text-[#B3B3B3]">
                              <span className="uppercase">{src.videoCodec}</span>
                              <span className="uppercase">{src.audioProfile}</span>
                              <span>{formatBytes(src.sizeBytes)}</span>
                              {!src.cached && src.seeders > 0 && <span>{src.seeders} seeds</span>}
                            </div>
                          </div>
                          {active && (
                            <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#E50914]" aria-hidden="true" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
