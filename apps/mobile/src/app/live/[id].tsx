import type { LiveChannel, LiveResolveResponse, LiveStream } from '@arrflix/shared';
import { useEventListener } from 'expo';
import * as ScreenOrientation from 'expo-screen-orientation';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useVideoPlayer, VideoView, type VideoSource } from 'expo-video';
import { useCallback, useEffect, useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { PlayerControls } from '../../components/PlayerControls';
import { PlayerOptions } from '../../components/PlayerOptions';
import { Button, IconButton, Loading, colors, text } from '../../components/ui';
import { errorMessage, type ArrflixApi } from '../../lib/api';
import { liveChannelList, qualityLabel } from '../../lib/live';
import { useDynamicRangeCompression } from '../../lib/audio';
import { useArrflix, useSession } from '../../lib/session';

const STALL_MS = 20_000;

export default function LiveChannelScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const api = useArrflix();
  const close = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/home');
  }, [router]);

  useEffect(() => {
    void ScreenOrientation.unlockAsync().catch(() => {});
    return () => { void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(() => {}); };
  }, []);

  return (
    <SafeAreaView style={styles.screen} edges={['top', 'bottom', 'left', 'right']}>
      <StatusBar hidden />
      <ChannelLineup key={id} api={api} initialId={id ?? ''} close={close} />
    </SafeAreaView>
  );
}

function ChannelLineup({ api, initialId, close }: { api: ArrflixApi; initialId: string; close(): void }) {
  const [channelId, setChannelId] = useState(initialId);
  const [attempt, setAttempt] = useState(0);
  const [channelsOpen, setChannelsOpen] = useState(false);
  const list = liveChannelList(api);
  const index = list.findIndex((channel) => channel.id === channelId);
  const step = index >= 0 && list.length > 1 ? (by: number) => {
    const next = list[(index + by + list.length) % list.length];
    if (next) setChannelId(next.id);
  } : undefined;

  return (
    <>
      <LiveChannel
        key={`${channelId}:${attempt}`}
        api={api}
        channelId={channelId}
        fallback={list[index]}
        close={close}
        step={step}
        openChannels={step ? () => setChannelsOpen(true) : undefined}
        retry={() => setAttempt((value) => value + 1)}
      />
      {channelsOpen ? (
        <PlayerOptions title="Channels" searchPlaceholder={list.length > 6 ? 'Find a channel' : undefined}
          close={() => setChannelsOpen(false)}
          options={list.map(({ id, name, local }) => ({
            id, label: name, note: local ? 'Local' : undefined, selected: id === channelId, onPress: () => setChannelId(id),
          }))} />
      ) : null}
    </>
  );
}

type ChannelActions = {
  close(): void;
  retry(): void;
  step?(by: number): void;
  openChannels?(): void;
};

function LiveChannel({ api, channelId, fallback, close, step, openChannels, retry }: ChannelActions & {
  api: ArrflixApi;
  channelId: string;
  fallback?: LiveChannel;
}) {
  const [result, setResult] = useState<{ api: ArrflixApi } & ({ data: LiveResolveResponse } | { error: string })>();

  useEffect(() => {
    if (!channelId) return;
    const controller = new AbortController();
    void api.liveResolve(channelId, controller.signal)
      .then((data) => { if (!controller.signal.aborted) setResult({ api, data }); })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setResult({ api, error: errorMessage(failure) }); });
    return () => controller.abort();
  }, [api, channelId]);

  const name = fallback?.name ?? 'Live TV';
  if (!channelId) return <PlaybackError name={name} message="Choose a live channel." close={close} />;
  if (result?.api === api) {
    if ('error' in result) return <PlaybackError name={name} message={result.error} close={close} openChannels={openChannels} retry={retry} />;
    return <ResolvedChannel api={api} data={result.data} close={close} step={step} openChannels={openChannels} retry={retry} />;
  }
  return (
    <View style={styles.video}>
      <Loading label={`Tuning to ${name}`} />
      <View style={styles.loadingClose}><IconButton icon="chevron-down" label="Close player" onPress={close} /></View>
    </View>
  );
}

function PlaybackError({ name, message, close, retry, openChannels }: Partial<ChannelActions> & {
  name: string; message: string; close(): void;
}) {
  return (
    <View style={styles.center}>
      <Text style={text.heading} accessibilityRole="header">{name}</Text>
      <Text style={[text.body, styles.message]}>{message}</Text>
      {retry ? <Button label="Try again" icon="refresh" variant="light" onPress={retry} style={styles.wide} /> : null}
      {openChannels ? <Button label="Channels" icon="list" onPress={openChannels} style={styles.wide} /> : null}
      <Button label="Close" icon="close" onPress={close} style={styles.wide} />
    </View>
  );
}

function ResolvedChannel({ api, data, close, retry, step, openChannels }: ChannelActions & { api: ArrflixApi; data: LiveResolveResponse }) {
  const { channel, streams } = data;
  const [selection, setSelection] = useState({ index: 0, revision: 0, failed: new Set<number>() });
  const [menu, setMenu] = useState(false);
  const { index, revision, failed } = selection;
  const stream = streams[index];

  const failStream = useCallback(() => {
    setSelection((current) => {
      if (current.revision !== revision) return current;
      const nextFailed = new Set(current.failed).add(current.index);
      const next = streams.findIndex((_, candidate) => !nextFailed.has(candidate));
      return { index: next, revision: current.revision + 1, failed: nextFailed };
    });
  }, [revision, streams]);

  if (!stream) {
    return <PlaybackError name={channel.name} message="This channel isn’t playing right now." close={close} openChannels={openChannels} retry={retry} />;
  }
  return (
    <>
      <LivePlayback
        key={revision}
        api={api}
        name={channel.name}
        stream={stream}
        close={close}
        step={step}
        openChannels={openChannels}
        openStreams={streams.length > 1 ? () => setMenu(true) : undefined}
        onFailure={failStream}
      />
      {menu ? (
        <PlayerOptions
          title="Streams"
          close={() => setMenu(false)}
          options={streams.map((entry, candidate) => ({
            id: entry.id,
            label: entry.title,
            note: failed.has(candidate) ? 'Couldn’t play' : entry.format === 'mpegts' ? 'MPEG-TS' : undefined,
            selected: candidate === index,
            onPress: () => {
              setSelection((current) => {
                if (current.index === candidate) return current;
                const nextFailed = new Set(current.failed);
                nextFailed.delete(candidate);
                return { index: candidate, revision: current.revision + 1, failed: nextFailed };
              });
              setMenu(false);
            },
          }))}
        />
      ) : null}
    </>
  );
}

function sourceFor(api: ArrflixApi, stream: LiveStream): VideoSource {
  const server = new URL(api.server);
  const uri = new URL(stream.relayUrl, server);
  if (uri.origin !== server.origin || !uri.pathname.startsWith('/api/live/relay/')) {
    throw new Error('Invalid live stream link.');
  }
  return {
    uri: uri.toString(),
    headers: api.authHeaders(),
    contentType: stream.format === 'hls' ? 'hls' : 'progressive',
  };
}

function LivePlayback({ api, name, stream, close, step, openChannels, openStreams, onFailure }: {
  api: ArrflixApi; name: string; stream: LiveStream; close(): void; step?(by: number): void;
  openChannels?(): void; openStreams?(): void; onFailure(): void;
}) {
  const { prepareManifest, profile } = useSession();
  const player = useVideoPlayer(null, (instance) => {
    instance.keepScreenOnWhilePlaying = true;
    instance.staysActiveInBackground = true;
    instance.showNowPlayingNotification = true;
    instance.audioMixingMode = 'doNotMix';
  });
  useDynamicRangeCompression(player, profile?.preferences.dynamicRangeCompression ?? true, stream.relayUrl);

  useEventListener(player, 'statusChange', ({ status }) => {
    if (status === 'error') onFailure();
  });
  useEventListener(player, 'playToEnd', onFailure);

  useEffect(() => {
    let active = true;
    async function start() {
      try {
        const source = sourceFor(api, stream);
        if (Platform.OS === 'ios') {
          // AVPlayer uses the scoped cookie for requests made while following the playlist.
          await prepareManifest('live').catch(() => false);
        }
        if (!active) return;
        await player.replaceAsync(source);
        if (active) player.play();
      } catch {
        if (active) onFailure();
      }
    }
    void start();

    let position = 0;
    let lastProgress = Date.now();
    let hasPlayed = false;
    const timer = setInterval(() => {
      const now = Date.now();
      const current = player.currentTime;
      if (Math.abs(current - position) >= 0.1) {
        position = current;
        lastProgress = now;
      }
      if (player.playing) hasPlayed = true;
      else if (hasPlayed && player.status === 'readyToPlay') lastProgress = now;
      if (now - lastProgress >= STALL_MS) onFailure();
    }, 2500);
    return () => { active = false; clearInterval(timer); };
  }, [api, onFailure, player, prepareManifest, stream]);

  return (
    <View style={styles.video}>
      <VideoView
        player={player}
        style={StyleSheet.absoluteFill}
        nativeControls={false}
        fullscreenOptions={{ enable: false }}
        allowsPictureInPicture
        startsPictureInPictureAutomatically
        contentFit="contain"
      />
      <PlayerControls
        player={player}
        title={name}
        subtitle={stream.title}
        close={close}
        live
        badge={qualityLabel(stream.height) ?? undefined}
        top={openStreams ? <IconButton icon="options-outline" label="Streams" onPress={openStreams} /> : <View style={styles.spacer} />}
        tools={step ? (
          <>
            <IconButton icon="chevron-up" label="Previous channel" onPress={() => step(-1)} />
            <IconButton icon="chevron-down" label="Next channel" onPress={() => step(1)} />
            {openChannels ? <IconButton icon="list" label="Channels" onPress={openChannels} /> : null}
          </>
        ) : undefined}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000' },
  video: { flex: 1, backgroundColor: '#000' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12, backgroundColor: colors.background },
  message: { textAlign: 'center', marginBottom: 6 },
  wide: { alignSelf: 'stretch', maxWidth: 360, width: '100%' },
  loadingClose: { position: 'absolute', top: 6, left: 10 },
  spacer: { width: 46 },
});
