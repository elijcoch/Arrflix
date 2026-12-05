import {
  assessStreamQualityWarning, describeDownloadStage, groupTracksByLanguage, isCastable, normalizeTrackLanguage, trackLanguageLabel,
  upcomingReleaseLabel, type EpisodeItem, type MediaDetails, type MediaType, type StreamSource, type SubtitleTrack, type WatchHistoryItem,
} from '@arrflix/shared';
import { useEvent, useEventListener } from 'expo';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as ScreenOrientation from 'expo-screen-orientation';
import { StatusBar } from 'expo-status-bar';
import { isPictureInPictureSupported, useVideoPlayer, VideoAirPlayButton, VideoView, type VideoSource } from 'expo-video';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AppState, Platform, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { PlayerControls } from '../../../components/PlayerControls';
import { PlayerOptions, sourceBadges, sourceFilters, sourceSummary } from '../../../components/PlayerOptions';
import { Button, Empty, IconButton, Loading, Progress, colors, text } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { canResume, playerHref, readEpisodeParams, readTitleParams, titleHref, tmdbImage } from '../../../lib/media';
import { useDynamicRangeCompression } from '../../../lib/audio';
import { useArrflix, useSession } from '../../../lib/session';
import { cueAt, defaultSubtitle, parseCaptions, type Cue } from '../../../lib/subtitles';
import { useResource } from '../../../lib/useResource';
import { useStream, type EpisodeNumber, type ReadyStream } from '../../../lib/useStream';

type ProgressSample = { seconds: number; duration: number };
type Menu = 'sources' | 'audio' | 'subtitles' | 'speed' | null;

/** Picture in Picture needs device support (Android 8+, most phones); never let the check crash playback. */
const pipSupported = (() => {
  try {
    return isPictureInPictureSupported();
  } catch {
    return false;
  }
})();

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const NEXT_EPISODE_COUNTDOWN = 10;

/** Opens the title's details page from the player (progress is saved as the player closes). */
const ShowDetails = createContext<(() => void) | undefined>(undefined);

export default function PlayerScreen() {
  const params = useLocalSearchParams<{ type: string; id: string; season?: string; episode?: string; from?: string }>();
  const title = readTitleParams(params);
  const episode = title?.type === 'tv' ? readEpisodeParams(params) : null;
  const fromTitle = params.from === 'title';
  const router = useRouter();
  const close = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/home');
  }, [router]);
  const showDetails = useCallback(() => {
    if (!title) return;
    if (fromTitle && router.canGoBack()) router.back();
    else router.replace(titleHref({ id: title.id, mediaType: title.type, season: episode?.season, episode: episode?.episode }));
  }, [episode?.episode, episode?.season, fromTitle, router, title?.id, title?.type]);

  useEffect(() => {
    void ScreenOrientation.unlockAsync().catch(() => {});
    return () => { void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(() => {}); };
  }, []);

  return (
    <SafeAreaView style={styles.screen} edges={['top', 'bottom', 'left', 'right']}>
      <StatusBar hidden />
      {title && (title.type === 'movie' || episode) ? (
        <ShowDetails.Provider value={showDetails}>
          <LoadPlayback key={`${title.type}-${title.id}-${episode?.season}-${episode?.episode}`} {...title} episode={episode} close={close} fromTitle={fromTitle} />
        </ShowDetails.Provider>
      ) : (
        <>
          <PlayerBar title="Playback" close={close} />
          <Empty title="This title or episode is unavailable" />
        </>
      )}
    </SafeAreaView>
  );
}

function LoadPlayback({ id, type, episode, close, fromTitle }: {
  id: number; type: MediaType; episode: EpisodeNumber | null; close(): void; fromTitle: boolean;
}) {
  const api = useArrflix();
  const load = useCallback(async (signal: AbortSignal) => {
    const [title, history] = await Promise.all([api.details(type, id, signal), api.titleHistory(type, id, signal)]);
    const entry = history.items.find((item) => item.season === (episode?.season ?? null) && item.episode === (episode?.episode ?? null));
    return { title, entry };
  }, [api, episode?.episode, episode?.season, id, type]);
  const { data, error, refresh } = useResource(load);
  if (data) return <Playback {...data} episode={episode} close={close} fromTitle={fromTitle} />;
  return (
    <>
      <PlayerBar title="Playback" close={close} />
      {error ? <Empty title="Couldn’t open playback" message={error} action={refresh} /> : <Loading label="Opening playback" />}
    </>
  );
}

function Playback({ title, entry, episode, close, fromTitle }: {
  title: MediaDetails;
  entry?: WatchHistoryItem;
  episode: EpisodeNumber | null;
  close(): void;
  fromTitle: boolean;
}) {
  const api = useArrflix();
  const router = useRouter();
  const { prepareManifest } = useSession();
  const request = useMemo(() => ({
    tmdbId: title.id, mediaType: title.mediaType, title: title.title,
    imdbId: title.imdbId, isAnime: title.isAnime,
    year: title.releaseDate ? Number(title.releaseDate.slice(0, 4)) : undefined,
    season: episode?.season, episode: episode?.episode,
    // The player only opens for an unreleased title through "Search for an early copy".
    searchEarly: Boolean(upcomingReleaseLabel(title.releaseDate)),
  }), [episode?.episode, episode?.season, title.id, title.imdbId, title.isAnime, title.mediaType, title.releaseDate, title.title]);
  const stream = useStream(api, request, prepareManifest);
  const [approvedCapture, setApprovedCapture] = useState<string | null>(null);
  const [menu, setMenu] = useState<Menu>(null);
  const [episodes, setEpisodes] = useState<{ current?: EpisodeItem; next?: EpisodeItem }>({});
  const position = useRef(canResume(entry) ? entry.progressSeconds : 0);
  const writer = useRef(Promise.resolve());
  const queued = useRef<ProgressSample>(null);
  const episodeName = useRef(entry?.episodeName);
  const seasonNumber = episode?.season;
  const episodeNumber = episode?.episode;

  useEffect(() => {
    if (seasonNumber === undefined || episodeNumber === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function loadEpisodes(id: number, season: number, current: number) {
      const seasonData = await api.season(id, season, signal);
      if (signal.aborted) return;
      const episodeDetails = seasonData.episodes.find((item) => item.episodeNumber === current);
      episodeName.current = episodeDetails?.name ?? episodeName.current;
      const next = seasonData.episodes.filter((item) => item.episodeNumber > current)
        .sort((a, b) => a.episodeNumber - b.episodeNumber)[0];
      setEpisodes({ current: episodeDetails, next });
      if (next) return;
      const futureSeasons = (title.seasons ?? []).filter((item) => item.episodeCount > 0 && item.seasonNumber > season)
        .sort((a, b) => a.seasonNumber - b.seasonNumber);
      for (const summary of futureSeasons) {
        const future = await api.season(id, summary.seasonNumber, signal);
        if (signal.aborted) return;
        const first = future.episodes.sort((a, b) => a.episodeNumber - b.episodeNumber)[0];
        if (first) {
          setEpisodes({ current: episodeDetails, next: first });
          return;
        }
      }
    }
    void loadEpisodes(title.id, seasonNumber, episodeNumber).catch(() => {});
    return () => controller.abort();
  }, [api, episodeNumber, seasonNumber, title.id, title.seasons]);

  const save = useCallback((sample: ProgressSample) => {
    position.current = sample.seconds;
    const last = queued.current;
    if (last?.seconds === sample.seconds && last.duration === sample.duration) return;
    queued.current = sample;
    writer.current = writer.current.then(async () => {
      await api.saveHistory({
        tmdbId: title.id, mediaType: title.mediaType, season: seasonNumber ?? null, episode: episodeNumber ?? null,
        progressSeconds: sample.seconds, durationSeconds: sample.duration, title: title.title,
        posterPath: title.posterPath, backdropPath: title.backdropPath, episodeName: episodeName.current,
      });
    }).catch(() => {
      if (queued.current === sample) queued.current = null;
    });
  }, [api, title, seasonNumber, episodeNumber]);

  const episodeLabel = episode ? `S${episode.season} E${episode.episode}${episodes.current ? ` · ${episodes.current.name}` : ''}` : undefined;
  const choices = stream.selected ? [stream.selected, ...stream.alternatives.filter((item) => item.id !== stream.selected?.id)] : stream.alternatives;
  const canCastSource = (source: StreamSource) => isCastable(
    source,
    source.id === stream.selected?.id && stream.ready
      ? { format: stream.ready.format, fileName: stream.ready.file?.name, url: stream.ready.uri }
      : undefined,
  );
  // Theater captures (CAM/TS/screener) are only used when nothing better exists; ask before playing one.
  const captureWarning = stream.ready && stream.selected && stream.selected.id !== approvedCapture
    ? assessStreamQualityWarning(stream.selected)
    : null;
  const pendingCapture = captureWarning?.reason === 'theater_cam' ? captureWarning : null;
  const openSources = choices.length ? () => setMenu('sources') : undefined;

  return (
    <>
      {stream.ready && pendingCapture ? (
        <>
          <PlayerBar title={title.title} subtitle={episodeLabel} close={close} openSources={openSources} />
          <Center>
            <View style={styles.card}>
              <Text style={text.heading} accessibilityRole="header">{pendingCapture.headline}</Text>
              <Text style={text.body}>{pendingCapture.summary}</Text>
              <Text style={text.body}>No better release is available yet.</Text>
              <Button label="Play anyway" variant="light" onPress={() => setApprovedCapture(stream.selected?.id ?? null)} />
              {choices.length > 1 ? <Button label="Choose another source" onPress={() => setMenu('sources')} /> : null}
              <Button label="Go back" onPress={close} />
            </View>
          </Center>
        </>
      ) : stream.ready ? (
        <NativePlayback
          key={stream.ready.uri}
          ready={stream.ready}
          title={title}
          episode={episode}
          episodeLabel={episodeLabel}
          releaseLabel={stream.ready.file?.name ?? stream.selected?.fileName ?? stream.selected?.title ?? null}
          startAt={position.current}
          infoHash={stream.selected?.infoHash}
          save={save}
          close={close}
          openSources={openSources}
          selectAudio={stream.selectAudio}
          onFailed={() => {
            // Converted stream never loaded: try the same release as its original file before giving up.
            if (stream.fallBackToDirect()) return true;
            return false;
          }}
          retry={() => stream.select(stream.selected?.id)}
          next={episodes.next}
          onNext={(next) => router.replace(playerHref(title, next.seasonNumber, next.episodeNumber, fromTitle ? 'title' : undefined))}
        />
      ) : (
        <>
          <PlayerBar title={title.title} subtitle={episodeLabel} close={close} openSources={openSources} />
          {stream.error ? (
            <Center>
              <Empty title="Couldn’t open this source" message={stream.error} action={() => stream.select(stream.selected?.id)} />
              {choices.length > 1 ? <Button label="Choose another source" icon="options-outline" onPress={() => setMenu('sources')} /> : null}
            </Center>
          ) : stream.downloading ? (
            <Center>
              <View style={styles.card}>
                <Text style={text.heading} accessibilityRole="header">Preparing your video</Text>
                <Text style={text.body}>
                  {Math.round(stream.downloading.progress * 100)}% · {describeDownloadStage(stream.downloading)}
                  {stream.downloading.eta != null && stream.downloading.eta > 0 ? ` · about ${Math.ceil(stream.downloading.eta / 60)} min` : ''}
                </Text>
                <Progress value={stream.downloading.progress} />
                {stream.downloading.speed ? (
                  <Text style={text.body}>
                    {(stream.downloading.speed / 1024 / 1024).toFixed(1)} MB/s
                    {stream.downloading.isTorrent && stream.downloading.seeds !== undefined ? ` · ${stream.downloading.seeds} seeds` : ''}
                  </Text>
                ) : null}
                <Text style={text.body} numberOfLines={2}>{stream.selected?.title}</Text>
                {choices.length > 1 ? <Button label="Choose another source" onPress={() => setMenu('sources')} /> : null}
              </View>
            </Center>
          ) : <Loading label="Finding the best source" />}
        </>
      )}
      {menu === 'sources' ? (
        <PlayerOptions
          title="Sources and quality"
          close={() => setMenu(null)}
          filters={sourceFilters(choices, canCastSource)}
          options={choices.map((source) => ({
            id: source.id, label: source.title, note: sourceSummary(source),
            badges: sourceBadges(source, assessStreamQualityWarning(source)?.reason === 'theater_cam', canCastSource(source)),
            selected: source.id === stream.selected?.id,
            onPress: () => {
              if (source.id !== stream.selected?.id || stream.error) stream.select(source.id);
            },
          }))}
        />
      ) : null}
    </>
  );
}

function NativePlayback({
  ready, title, episode, episodeLabel, releaseLabel, startAt, infoHash, save, close, openSources, selectAudio,
  onFailed, retry, next, onNext,
}: {
  ready: ReadyStream;
  title: MediaDetails;
  episode: EpisodeNumber | null;
  episodeLabel?: string;
  releaseLabel: string | null;
  startAt: number;
  infoHash?: string | null;
  save(sample: ProgressSample): void;
  close(): void;
  openSources?: () => void;
  selectAudio(index: number): void;
  onFailed(): boolean;
  retry(): void;
  next?: EpisodeItem;
  onNext(episode: EpisodeItem): void;
}) {
  const api = useArrflix();
  const showDetails = useContext(ShowDetails);
  const { profile } = useSession();
  const { width, height } = useWindowDimensions();
  const landscape = width > height;
  const [controlsVisible, setControlsVisible] = useState(true);
  const source = useMemo<VideoSource>(() => ({
    uri: ready.uri,
    contentType: ready.format === 'hls' ? 'hls' : 'progressive',
    headers: ready.headers,
    metadata: {
      title: title.title,
      artist: episodeLabel,
      artwork: tmdbImage(title.posterPath, 'w342'),
    },
  }), [episodeLabel, ready.format, ready.headers, ready.uri, title.posterPath, title.title]);
  const player = useVideoPlayer(null, (instance) => {
    instance.allowsExternalPlayback = true;
    instance.showNowPlayingNotification = true;
    instance.staysActiveInBackground = true;
    instance.timeUpdateEventInterval = 0.25;
    instance.audioMixingMode = 'doNotMix';
    instance.keepScreenOnWhilePlaying = true;
  });
  useDynamicRangeCompression(player, profile?.preferences.dynamicRangeCompression ?? true, ready.uri);
  const view = useRef<VideoView>(null);
  const [menu, setMenu] = useState<Menu>(null);
  const [ended, setEnded] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [failedToLoad, setFailedToLoad] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [externalTracks, setExternalTracks] = useState<SubtitleTrack[]>([]);
  const [external, setExternal] = useState<{ track: SubtitleTrack; cues: Cue[] } | null>(null);
  const [caption, setCaption] = useState<string | null>(null);
  const [subtitleError, setSubtitleError] = useState<string | null>(null);
  const chosenSubtitle = useRef(false);
  const initial = useRef({ source, startAt });
  const sample = useRef<ProgressSample>(null);
  const hasStarted = useRef(false);
  const { status } = useEvent(player, 'statusChange', { status: player.status });
  const { availableSubtitleTracks } = useEvent(player, 'availableSubtitleTracksChange', { availableSubtitleTracks: player.availableSubtitleTracks });
  const { subtitleTrack } = useEvent(player, 'subtitleTrackChange', { subtitleTrack: player.subtitleTrack });
  const { availableAudioTracks } = useEvent(player, 'availableAudioTracksChange', { availableAudioTracks: player.availableAudioTracks });
  const { audioTrack } = useEvent(player, 'audioTrackChange', { audioTrack: player.audioTrack });

  useEffect(() => {
    let active = true;
    void player.replaceAsync(initial.current.source).then(() => {
      if (!active) return;
      if (initial.current.startAt > 0) player.currentTime = initial.current.startAt;
      player.play();
    }).catch(() => { if (active) setFailedToLoad(true); });
    return () => { active = false; };
  }, [player]);

  // A converted stream that fails gets one automatic retry as the release's original file.
  const failed = failedToLoad || status === 'error';
  const reportedFailure = useRef(false);
  const fallingBack = useRef(false);
  useEffect(() => {
    if (!failed || reportedFailure.current) return;
    reportedFailure.current = true;
    // Keep the position so the fallback resumes where this stream stopped.
    if (sample.current) save(sample.current);
    if (onFailed()) fallingBack.current = true;
  }, [failed, onFailed, save]);

  const capture = useCallback((seconds: number, duration: number) => {
    if (duration > 0 && Number.isFinite(duration) && Number.isFinite(seconds) && seconds >= 0) {
      sample.current = { seconds: Math.floor(Math.min(seconds, duration)), duration: Math.floor(duration) };
    }
  }, []);

  useEventListener(player, 'playingChange', ({ isPlaying }) => {
    if (isPlaying) hasStarted.current = true;
    else if (hasStarted.current) capture(player.currentTime, player.duration);
  });
  useEventListener(player, 'timeUpdate', ({ currentTime }) => {
    if (hasStarted.current) capture(currentTime, player.duration);
    if (external) setCaption(cueAt(external.cues, currentTime));
  });
  useEventListener(player, 'playToEnd', () => {
    capture(player.duration, player.duration);
    if (sample.current) save(sample.current);
    setEnded(true);
    if (next) setCountdown(NEXT_EPISODE_COUNTDOWN);
  });

  useEffect(() => {
    if (countdown === null || !next) return;
    if (countdown <= 0) {
      onNext(next);
      return;
    }
    const timer = setTimeout(() => setCountdown((value) => (value === null ? null : value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [countdown, next, onNext]);

  useEffect(() => {
    const flush = () => { if (sample.current) save(sample.current); };
    const tick = setInterval(flush, 15000);
    const state = AppState.addEventListener('change', (value) => { if (value !== 'active') flush(); });
    return () => {
      clearInterval(tick);
      state.remove();
      flush();
    };
  }, [save]);

  useEffect(() => {
    if (!infoHash) return;
    const hash = infoHash;
    const heartbeat = setInterval(() => {
      if (player.playing) void api.heartbeat(hash).catch(() => {});
    }, 60000);
    return () => clearInterval(heartbeat);
  }, [api, infoHash, player]);

  // External subtitles, ranked by the server; those made for this exact file are marked synced.
  const preferences = profile?.preferences;
  useEffect(() => {
    if (!preferences) return;
    const controller = new AbortController();
    void api.subtitles({
      tmdbId: title.id, mediaType: title.mediaType, imdbId: title.imdbId,
      season: episode?.season, episode: episode?.episode,
      languages: preferences.subtitleLanguages, release: releaseLabel, hash: ready.file?.movieHash,
    }, controller.signal).then(({ tracks }) => {
      if (!controller.signal.aborted) setExternalTracks(tracks.filter((track) => track.format !== 'embedded'));
    }).catch(() => {});
    return () => controller.abort();
  }, [api, episode?.episode, episode?.season, preferences, ready.file?.movieHash, releaseLabel, title.id, title.imdbId, title.mediaType]);

  const loadExternal = useCallback(async (track: SubtitleTrack) => {
    setSubtitleError(null);
    try {
      const cues = parseCaptions(await api.subtitleText(track));
      if (!cues.length) throw new Error('These subtitles are empty.');
      player.subtitleTrack = null;
      setExternal({ track, cues });
      setCaption(cueAt(cues, player.currentTime));
    } catch (failure) {
      setSubtitleError(errorMessage(failure));
    }
  }, [api, player]);

  // Turn on subtitles once per stream, following the profile's subtitle setting.
  const playingAudioLanguage = useMemo(() => {
    const debrid = ready.audioTracks.find((track) => track.index === ready.selectedAudioIndex);
    if (debrid) return normalizeTrackLanguage(debrid.language, debrid.label);
    return audioTrack ? normalizeTrackLanguage(audioTrack.language, audioTrack.label) : null;
  }, [audioTrack, ready.audioTracks, ready.selectedAudioIndex]);
  useEffect(() => {
    if (chosenSubtitle.current || !preferences || !externalTracks.length || !hasStarted.current) return;
    chosenSubtitle.current = true;
    const pick = defaultSubtitle(externalTracks, preferences, playingAudioLanguage);
    if (pick) void loadExternal(pick);
  }, [externalTracks, loadExternal, playingAudioLanguage, preferences, status]);

  // Audio: the debrid service's track list (switching reloads the stream with that track), or the
  // tracks inside the file itself when the player can switch them directly.
  const debridAudio = groupTracksByLanguage(ready.audioTracks.map((track) => ({ ...track, kind: 'debrid' as const })));
  const fileAudio = availableAudioTracks.length > 1 ? availableAudioTracks : [];
  const audioCount = debridAudio.length > 1 ? debridAudio.length : fileAudio.length;

  const subtitleOptions = [
    {
      id: 'off', label: 'Off', selected: subtitleTrack === null && !external,
      onPress: () => { player.subtitleTrack = null; setExternal(null); setCaption(null); },
    },
    ...availableSubtitleTracks.map((track, index) => ({
      id: `embedded-${index}`, label: track.label || trackLanguageLabel(track.language), note: 'In the video file',
      selected: !external && track.label === subtitleTrack?.label && track.language === subtitleTrack?.language,
      onPress: () => { setExternal(null); setCaption(null); player.subtitleTrack = track; },
    })),
    ...externalTracks.map((track) => ({
      id: `external-${track.id}`,
      label: `${trackLanguageLabel(normalizeTrackLanguage(track.language, track.label))}${track.hearingImpaired ? ' (SDH)' : ''}`,
      note: track.synced === 'hash' ? 'Matched to this exact file' : track.synced === 'release' ? 'Matched to this release' : `${track.label} · may be out of sync`,
      selected: external?.track.id === track.id,
      onPress: () => void loadExternal(track),
    })),
  ];

  const tools = (
    <>
      {audioCount > 1 ? <IconButton icon="musical-notes-outline" label="Audio" onPress={() => setMenu('audio')} /> : null}
      <IconButton icon="text-outline" label="Subtitles" onPress={() => setMenu('subtitles')} />
      <IconButton icon="speedometer-outline" label={`Playback speed, ${speed}x`} onPress={() => setMenu('speed')} />
      {Platform.OS === 'ios' ? (
        <VideoAirPlayButton accessibilityLabel="AirPlay" tint={colors.white} activeTint={colors.red} style={styles.airplay} />
      ) : null}
      {pipSupported ? (
        <IconButton icon="albums-outline" label="Picture in Picture" onPress={() => {
          void view.current?.startPictureInPicture().catch((failure) => Alert.alert('Picture in Picture', errorMessage(failure)));
        }} />
      ) : null}
      {next ? <IconButton icon="play-skip-forward" label={`Next episode, ${next.name}`} onPress={() => onNext(next)} /> : null}
    </>
  );

  return (
    <>
      <View style={styles.video}>
        <VideoView
          ref={view}
          player={player}
          style={StyleSheet.absoluteFill}
          nativeControls={false}
          fullscreenOptions={{ enable: false }}
          allowsPictureInPicture
          startsPictureInPictureAutomatically
          contentFit="contain"
        />
        {caption ? (
          <View pointerEvents="none" style={[styles.captionWrap, { bottom: controlsVisible ? (landscape ? 96 : 120) : 28 }]}>
            <Text style={[styles.caption, landscape && styles.captionLandscape]}>{caption}</Text>
          </View>
        ) : null}
        {failed && !fallingBack.current ? (
          <View style={[StyleSheet.absoluteFill, styles.videoError]}>
            <Empty title="This source couldn’t play" message="Try again for a fresh link, or choose a different source." action={retry} />
            {openSources ? <Button label="Choose another source" icon="options-outline" onPress={openSources} style={styles.errorButton} /> : null}
            <Button label="Close player" icon="close" onPress={close} style={styles.errorButton} />
          </View>
        ) : (status === 'loading' && !hasStarted.current) || fallingBack.current ? (
          <View style={StyleSheet.absoluteFill}>
            <Loading label="Buffering video" />
            <View style={styles.loadingClose}><IconButton icon="chevron-down" label="Close player" onPress={close} /></View>
          </View>
        ) : (
          <PlayerControls
            player={player}
            title={title.title}
            subtitle={episodeLabel}
            close={close}
            onInfo={showDetails}
            captionOffset={setControlsVisible}
            top={openSources ? <IconButton icon="options-outline" label="Sources and quality" onPress={openSources} /> : <View style={styles.spacer} />}
            tools={tools}
            footer={ended && next ? (
              <View style={styles.next}>
                <Text style={text.heading} accessibilityRole="header">Next episode</Text>
                <Text numberOfLines={2} style={text.body}>{next.episodeNumber}. {next.name}</Text>
                <Button
                  label={countdown !== null ? `Play next in ${countdown}` : 'Play next episode'}
                  icon="play" variant="light" onPress={() => onNext(next)}
                />
                <Button label="Cancel" onPress={() => { setCountdown(null); setEnded(false); }} />
              </View>
            ) : undefined}
          />
        )}
      </View>
      {subtitleError ? <Text style={[text.error, styles.subtitleError]} accessibilityRole="alert">{subtitleError}</Text> : null}
      {menu === 'subtitles' ? (
        <PlayerOptions title="Subtitles" close={() => setMenu(null)} options={subtitleOptions} />
      ) : null}
      {menu === 'audio' ? (
        <PlayerOptions
          title="Audio"
          close={() => setMenu(null)}
          options={debridAudio.length > 1
            ? debridAudio.map((group) => ({
              id: group.language, label: group.label,
              selected: group.candidates.some((track) => track.index === ready.selectedAudioIndex),
              onPress: () => {
                if (!group.candidates.some((track) => track.index === ready.selectedAudioIndex)) {
                  if (sample.current) save(sample.current);
                  selectAudio(group.candidates[0]!.index);
                }
              },
            }))
            : fileAudio.map((track, index) => ({
              id: `audio-${index}`, label: track.label || trackLanguageLabel(normalizeTrackLanguage(track.language, track.label)),
              selected: track.label === audioTrack?.label && track.language === audioTrack?.language,
              onPress: () => { player.audioTrack = track; },
            }))}
        />
      ) : null}
      {menu === 'speed' ? (
        <PlayerOptions
          title="Playback speed"
          close={() => setMenu(null)}
          options={SPEEDS.map((value) => ({
            id: String(value), label: value === 1 ? 'Normal' : `${value}x`, selected: value === speed,
            onPress: () => { player.playbackRate = value; setSpeed(value); },
          }))}
        />
      ) : null}
    </>
  );
}

function PlayerBar({ title, subtitle, close, openSources, compact }: {
  title: string; subtitle?: string; close(): void; openSources?: () => void; compact?: boolean;
}) {
  return (
    <View style={[styles.bar, compact && styles.barCompact]}>
      <IconButton icon={compact ? 'chevron-down' : 'close'} label="Close player" onPress={close} />
      <View style={styles.barTitle}>
        <Text style={text.label} numberOfLines={1}>{title}</Text>
        {subtitle ? <Text style={styles.barSubtitle} numberOfLines={1}>{subtitle}</Text> : null}
      </View>
      {openSources ? <IconButton icon="options-outline" label="Sources and quality" onPress={openSources} /> : <View style={styles.spacer} />}
    </View>
  );
}

function Center({ children }: { children: React.ReactNode }) {
  return <ScrollView contentContainerStyle={styles.center} showsVerticalScrollIndicator={false}>{children}</ScrollView>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000000' },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 8 },
  barCompact: { paddingVertical: 4, backgroundColor: '#00000066' },
  barTitle: { flex: 1, alignItems: 'center' },
  barSubtitle: { color: colors.muted, fontSize: 12, marginTop: 1 },
  spacer: { width: 46 },
  center: { flexGrow: 1, justifyContent: 'center', alignItems: 'center', padding: 15, gap: 12 },
  card: { width: '100%', maxWidth: 380, backgroundColor: colors.panel, padding: 18, borderRadius: 12, gap: 10 },
  video: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#000000' },
  videoError: { backgroundColor: colors.panel, justifyContent: 'center', padding: 16 },
  errorButton: { alignSelf: 'center', marginTop: 8 },
  tools: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', padding: 6, gap: 12 },
  toolsOverlay: { position: 'absolute', top: 54, right: 8, padding: 2, gap: 4, borderRadius: 23, backgroundColor: '#00000066' },
  overlayBar: { position: 'absolute', top: 0, left: 0, right: 0 },
  airplay: { width: 46, height: 46 },
  next: { alignSelf: 'flex-end', maxWidth: 300, padding: 14, gap: 6, borderRadius: 12, backgroundColor: '#181818F5', marginBottom: 8 },
  captionWrap: { position: 'absolute', left: 40, right: 40, alignItems: 'center' },
  loadingClose: { position: 'absolute', top: 6, left: 10 },
  caption: {
    color: colors.white, fontSize: 17, lineHeight: 23, textAlign: 'center', fontWeight: '600',
    backgroundColor: '#000000A6', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 4, overflow: 'hidden',
  },
  captionLandscape: { fontSize: 21, lineHeight: 28 },
  subtitleError: { textAlign: 'center', paddingBottom: 6 },
});
