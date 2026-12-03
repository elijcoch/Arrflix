import { assessStreamQualityWarning, describeDownloadStage, upcomingReleaseLabel, type EpisodeItem, type MediaDetails, type MediaType, type WatchHistoryItem } from '@arrflix/shared';
import { useEvent, useEventListener } from 'expo';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as ScreenOrientation from 'expo-screen-orientation';
import { StatusBar } from 'expo-status-bar';
import { isPictureInPictureSupported, useVideoPlayer, VideoAirPlayButton, VideoView, type VideoSource } from 'expo-video';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AppState, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { PlayerOptions, sourceSummary } from '../../../components/PlayerOptions';
import { Button, Empty, IconButton, Loading, Progress, colors, text } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { canResume, playerHref, readEpisodeParams, readTitleParams, tmdbImage } from '../../../lib/media';
import { useArrflix, useSession } from '../../../lib/session';
import { useResource } from '../../../lib/useResource';
import { useStream, type EpisodeNumber } from '../../../lib/useStream';

type ProgressSample = { seconds: number; duration: number };

export default function PlayerScreen() {
  const params = useLocalSearchParams<{ type: string; id: string; season?: string; episode?: string }>();
  const title = readTitleParams(params);
  const episode = title?.type === 'tv' ? readEpisodeParams(params) : null;
  const router = useRouter();
  const close = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/home');
  }, [router]);

  useEffect(() => {
    void ScreenOrientation.unlockAsync().catch(() => {});
    return () => { void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(() => {}); };
  }, []);

  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar hidden />
      {title && (title.type === 'movie' || episode) ? (
        <LoadPlayback key={`${title.type}-${title.id}-${episode?.season}-${episode?.episode}`} {...title} episode={episode} close={close} />
      ) : (
        <>
          <PlayerBar title="Playback" close={close} />
          <Empty title="This title or episode is unavailable" />
        </>
      )}
    </SafeAreaView>
  );
}

function LoadPlayback({ id, type, episode, close }: { id: number; type: MediaType; episode: EpisodeNumber | null; close(): void }) {
  const api = useArrflix();
  const load = useCallback(async (signal: AbortSignal) => {
    const [title, history] = await Promise.all([api.details(type, id, signal), api.titleHistory(type, id, signal)]);
    const entry = history.items.find((item) => item.season === (episode?.season ?? null) && item.episode === (episode?.episode ?? null));
    return { title, entry };
  }, [api, episode?.episode, episode?.season, id, type]);
  const { data, error, refresh } = useResource(load);
  if (data) return <Playback {...data} episode={episode} close={close} />;
  return (
    <>
      <PlayerBar title="Playback" close={close} />
      {error ? <Empty title="Couldn’t open playback" message={error} action={refresh} /> : <Loading label="Opening playback" />}
    </>
  );
}

function Playback({ title, entry, episode, close }: {
  title: MediaDetails;
  entry?: WatchHistoryItem;
  episode: EpisodeNumber | null;
  close(): void;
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
  const [sourcesOpen, setSourcesOpen] = useState(false);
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

  const heading = episodes.current ? `${title.title} · ${episodes.current.name}` : title.title;
  const choices = stream.selected ? [stream.selected, ...stream.alternatives.filter((item) => item.id !== stream.selected?.id)] : stream.alternatives;
  // Theater captures (CAM/TS/screener) are only used when nothing better exists; ask before playing one.
  const captureWarning = stream.ready && stream.selected && stream.selected.id !== approvedCapture
    ? assessStreamQualityWarning(stream.selected)
    : null;
  const pendingCapture = captureWarning?.reason === 'theater_cam' ? captureWarning : null;
  return (
    <>
      <PlayerBar title={heading} close={close} openSources={choices.length ? () => setSourcesOpen(true) : undefined} />
      {stream.ready && pendingCapture ? (
        <Center>
          <View style={styles.download}>
            <Text style={text.heading} accessibilityRole="header">{pendingCapture.headline}</Text>
            <Text style={text.body}>{pendingCapture.summary}</Text>
            <Text style={text.body}>No better release is available yet.</Text>
            <Button label="Play anyway" variant="light" onPress={() => setApprovedCapture(stream.selected?.id ?? null)} />
            {choices.length > 1 ? <Button label="Choose another source" onPress={() => setSourcesOpen(true)} /> : null}
            <Button label="Go back" onPress={close} />
          </View>
        </Center>
      ) : stream.ready ? (
        <NativePlayback
          source={{
            uri: stream.ready.uri,
            contentType: stream.ready.format === 'hls' ? 'hls' : 'progressive',
            metadata: {
              title: title.title,
              artist: episodes.current?.name ?? (episode ? `S${episode.season} E${episode.episode}` : undefined),
              artwork: tmdbImage(title.posterPath, 'w342'),
            },
          }}
          startAt={position.current}
          infoHash={stream.selected?.infoHash}
          save={save}
          retry={() => stream.select(stream.selected?.id)}
          next={episodes.next}
          onNext={(next) => router.replace(playerHref(title, next.seasonNumber, next.episodeNumber))}
        />
      ) : stream.error ? (
        <Center><Empty title="Couldn’t open this source" message={stream.error} action={() => stream.select(stream.selected?.id)} /></Center>
      ) : stream.downloading ? (
        <Center>
          <View style={styles.download}>
            <Text style={text.heading} accessibilityRole="header">Preparing your video</Text>
            <Text style={text.body}>
              {Math.round(stream.downloading.progress * 100)}% · {describeDownloadStage(stream.downloading)}
              {stream.downloading.eta != null && stream.downloading.eta > 0 ? ` · about ${Math.ceil(stream.downloading.eta / 60)} min` : ''}
            </Text>
            <Progress value={stream.downloading.progress} />
          </View>
        </Center>
      ) : <Loading label="Finding a stream" />}
      {sourcesOpen ? (
        <PlayerOptions
          title="Sources and quality"
          close={() => setSourcesOpen(false)}
          options={choices.map((source) => ({
            id: source.id, label: source.title, note: sourceSummary(source),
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

function NativePlayback({ source, startAt, infoHash, save, retry, next, onNext }: {
  source: VideoSource;
  startAt: number;
  infoHash?: string | null;
  save(sample: ProgressSample): void;
  retry(): void;
  next?: EpisodeItem;
  onNext(episode: EpisodeItem): void;
}) {
  const api = useArrflix();
  const player = useVideoPlayer(null, (instance) => {
    instance.allowsExternalPlayback = true;
    instance.showNowPlayingNotification = true;
    instance.staysActiveInBackground = true;
    instance.timeUpdateEventInterval = 1;
    instance.audioMixingMode = 'doNotMix';
  });
  const view = useRef<VideoView>(null);
  const [subtitlesOpen, setSubtitlesOpen] = useState(false);
  const [ended, setEnded] = useState(false);
  const [failedToLoad, setFailedToLoad] = useState(false);
  const initialSource = useRef({ source, startAt });
  const sample = useRef<ProgressSample>(null);
  const hasStarted = useRef(false);
  const { status } = useEvent(player, 'statusChange', { status: player.status });
  const { availableSubtitleTracks } = useEvent(player, 'availableSubtitleTracksChange', { availableSubtitleTracks: player.availableSubtitleTracks });
  const { subtitleTrack } = useEvent(player, 'subtitleTrackChange', { subtitleTrack: player.subtitleTrack });

  useEffect(() => {
    let active = true;
    void player.replaceAsync(initialSource.current.source).then(() => {
      if (!active) return;
      if (initialSource.current.startAt > 0) player.currentTime = initialSource.current.startAt;
      player.play();
    }).catch(() => { if (active) setFailedToLoad(true); });
    return () => { active = false; };
  }, [player]);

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
  });
  useEventListener(player, 'playToEnd', () => {
    capture(player.duration, player.duration);
    if (sample.current) save(sample.current);
    setEnded(true);
  });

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

  return (
    <>
      <View style={styles.video}>
        <VideoView
          ref={view}
          player={player}
          style={StyleSheet.absoluteFill}
          nativeControls
          fullscreenOptions={{ enable: false }}
          allowsPictureInPicture
          startsPictureInPictureAutomatically
          contentFit="contain"
        />
        {failedToLoad || status === 'error' ? (
          <View style={[StyleSheet.absoluteFill, styles.videoError]}>
            <Empty title="This source couldn’t play" message="Try again for a fresh link, or select a different source." action={retry} />
          </View>
        ) : status === 'loading' && !hasStarted.current ? (
          <View pointerEvents="none" style={StyleSheet.absoluteFill}><Loading label="Buffering video" /></View>
        ) : null}
        {ended && next ? (
          <View style={styles.next}>
            <Text style={text.heading} accessibilityRole="header">Next episode</Text>
            <Text numberOfLines={2} style={text.body}>{next.name}</Text>
            <Button label="Play next episode" icon="play" variant="light" onPress={() => onNext(next)} />
            <Button label="Dismiss" onPress={() => setEnded(false)} />
          </View>
        ) : null}
      </View>
      <View style={styles.tools}>
        <IconButton icon="text-outline" label="Subtitles" onPress={() => setSubtitlesOpen(true)} />
        <VideoAirPlayButton
          accessibilityLabel="AirPlay"
          tint={colors.white}
          activeTint={colors.red}
          style={styles.airplay}
        />
        {isPictureInPictureSupported() ? (
          <IconButton icon="albums-outline" label="Picture in Picture" onPress={() => {
            void view.current?.startPictureInPicture().catch((failure) => Alert.alert('Picture in Picture', errorMessage(failure)));
          }} />
        ) : null}
      </View>
      {subtitlesOpen ? (
        <PlayerOptions
          title="Subtitles"
          close={() => setSubtitlesOpen(false)}
          options={[
            { id: 'off', label: 'Off', selected: subtitleTrack === null, onPress: () => { player.subtitleTrack = null; } },
            ...availableSubtitleTracks.map((track, index) => ({
              id: `subtitle-${index}`, label: track.label || track.language,
              selected: track.label === subtitleTrack?.label && track.language === subtitleTrack?.language,
              onPress: () => { player.subtitleTrack = track; },
            })),
          ]}
        />
      ) : null}
    </>
  );
}

function PlayerBar({ title, close, openSources }: { title: string; close(): void; openSources?: () => void }) {
  return (
    <View style={styles.bar}>
      <IconButton icon="close" label="Close player" onPress={close} />
      <Text style={[text.label, styles.barTitle]} numberOfLines={1}>{title}</Text>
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
  barTitle: { flex: 1, textAlign: 'center' },
  spacer: { width: 46 },
  center: { flexGrow: 1, justifyContent: 'center', alignItems: 'center', padding: 15 },
  download: { width: '100%', maxWidth: 350, backgroundColor: colors.panel, padding: 18, borderRadius: 12, gap: 8 },
  video: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  videoError: { backgroundColor: colors.panel, justifyContent: 'center' },
  tools: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', padding: 6, gap: 12 },
  airplay: { width: 46, height: 46 },
  next: { maxWidth: 280, padding: 14, gap: 6, borderRadius: 12, backgroundColor: '#181818F5' },
});
