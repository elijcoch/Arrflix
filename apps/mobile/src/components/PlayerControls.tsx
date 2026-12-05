import { useEvent, useEventListener } from 'expo';
import type { VideoPlayer } from 'expo-video';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View, type GestureResponderEvent } from 'react-native';
import { Icon, IconButton, colors, tap } from './ui';

const HIDE_AFTER_MS = 3500;
const SKIP_SECONDS = 10;

function clock(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = String(total % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}` : `${minutes}:${secs}`;
}

/**
 * Arrflix's own player controls, drawn over the video: one set of controls (instead of the
 * platform's plus ours) that fades out while playing and comes back on tap.
 */
export function PlayerControls({
  player, title, subtitle, close, top, tools, footer, captionOffset,
}: {
  player: VideoPlayer;
  title: string;
  subtitle?: string;
  close(): void;
  /** Extra buttons on the right of the top bar (e.g. sources). */
  top?: ReactNode;
  /** Buttons on the right of the bottom bar (audio, subtitles, speed…). */
  tools?: ReactNode;
  /** Shown above the seek bar regardless of visibility (e.g. next-episode card). */
  footer?: ReactNode;
  /** Reports whether the controls are showing, so captions can move out of the way. */
  captionOffset?(visible: boolean): void;
}) {
  const [visible, setVisible] = useState(true);
  const [time, setTime] = useState({ current: player.currentTime, buffered: 0 });
  const [scrub, setScrub] = useState<number | null>(null);
  const [width, setWidth] = useState(1);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { isPlaying } = useEvent(player, 'playingChange', { isPlaying: player.playing });
  const { status } = useEvent(player, 'statusChange', { status: player.status });
  const duration = Number.isFinite(player.duration) ? player.duration : 0;

  useEventListener(player, 'timeUpdate', ({ currentTime, bufferedPosition }) => {
    if (visible) setTime({ current: currentTime, buffered: bufferedPosition });
  });

  const scheduleHide = useCallback(() => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => { if (player.playing) setVisible(false); }, HIDE_AFTER_MS);
  }, [player]);

  // Keep the controls up while paused; fade them out a few seconds into playback.
  useEffect(() => {
    if (visible && isPlaying && scrub === null) scheduleHide();
    if (!isPlaying) setVisible(true);
    return () => { if (hideTimer.current) clearTimeout(hideTimer.current); };
  }, [isPlaying, scheduleHide, scrub, visible]);

  useEffect(() => { captionOffset?.(visible); }, [captionOffset, visible]);

  const show = () => {
    setTime({ current: player.currentTime, buffered: time.buffered });
    setVisible(true);
    scheduleHide();
  };
  const interact = (action: () => void) => () => { tap(); action(); scheduleHide(); };
  const skip = (by: number) => {
    const target = Math.max(0, Math.min(duration || Infinity, player.currentTime + by));
    player.currentTime = target;
    setTime((value) => ({ ...value, current: target }));
  };

  const fraction = (event: GestureResponderEvent) => Math.max(0, Math.min(1, event.nativeEvent.locationX / width));
  const shown = scrub ?? time.current;
  const progress = duration > 0 ? Math.min(1, shown / duration) : 0;
  const bufferedProgress = duration > 0 ? Math.min(1, time.buffered / duration) : 0;
  const buffering = status === 'loading';

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
      <Pressable
        style={StyleSheet.absoluteFill}
        accessibilityLabel={visible ? 'Hide player controls' : 'Show player controls'}
        onPress={() => (visible ? setVisible(false) : show())}
      />
      {buffering && !visible ? (
        <View pointerEvents="none" style={styles.centerOverlay}><ActivityIndicator size="large" color={colors.white} /></View>
      ) : null}
      {visible ? (
        <View style={[StyleSheet.absoluteFill, styles.scrim]} pointerEvents="box-none">
          <View style={styles.topBar}>
            <IconButton icon="chevron-down" label="Close player" onPress={close} />
            <View style={styles.titles}>
              <Text style={styles.title} numberOfLines={1}>{title}</Text>
              {subtitle ? <Text style={styles.subtitle} numberOfLines={1}>{subtitle}</Text> : null}
            </View>
            {top}
          </View>

          <View style={styles.center} pointerEvents="box-none">
            <Pressable accessibilityRole="button" accessibilityLabel={`Back ${SKIP_SECONDS} seconds`} onPress={interact(() => skip(-SKIP_SECONDS))} style={styles.skip}>
              <Icon name="play-back" size={30} color={colors.white} />
              <Text style={styles.skipLabel}>{SKIP_SECONDS}</Text>
            </Pressable>
            {buffering ? (
              <View style={styles.play}><ActivityIndicator size="large" color={colors.white} /></View>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={isPlaying ? 'Pause' : 'Play'}
                onPress={interact(() => (player.playing ? player.pause() : player.play()))}
                style={styles.play}
              >
                <Icon name={isPlaying ? 'pause' : 'play'} size={40} color={colors.white} />
              </Pressable>
            )}
            <Pressable accessibilityRole="button" accessibilityLabel={`Forward ${SKIP_SECONDS} seconds`} onPress={interact(() => skip(SKIP_SECONDS))} style={styles.skip}>
              <Icon name="play-forward" size={30} color={colors.white} />
              <Text style={styles.skipLabel}>{SKIP_SECONDS}</Text>
            </Pressable>
          </View>

          <View style={styles.bottom}>
            {footer}
            <View
              style={styles.seekArea}
              onLayout={(event) => setWidth(Math.max(1, event.nativeEvent.layout.width))}
              accessible
              accessibilityRole="adjustable"
              accessibilityLabel="Seek"
              accessibilityValue={{ text: `${clock(shown)} of ${clock(duration)}` }}
              accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
              onAccessibilityAction={(event) => skip(event.nativeEvent.actionName === 'increment' ? SKIP_SECONDS : -SKIP_SECONDS)}
              onStartShouldSetResponder={() => duration > 0}
              onMoveShouldSetResponder={() => duration > 0}
              onResponderTerminationRequest={() => false}
              onResponderGrant={(event) => {
                if (hideTimer.current) clearTimeout(hideTimer.current);
                setScrub(fraction(event) * duration);
              }}
              onResponderMove={(event) => setScrub(fraction(event) * duration)}
              onResponderRelease={() => {
                if (scrub !== null) {
                  player.currentTime = scrub;
                  setTime((value) => ({ ...value, current: scrub }));
                }
                setScrub(null);
                scheduleHide();
              }}
            >
              <View pointerEvents="none" style={styles.track}>
                <View style={[styles.buffered, { width: `${bufferedProgress * 100}%` }]} />
                <View style={[styles.played, { width: `${progress * 100}%` }]} />
              </View>
              <View pointerEvents="none" style={[styles.thumb, { left: `${progress * 100}%` }, scrub !== null && styles.thumbActive]} />
            </View>
            <View style={styles.bottomRow}>
              <Text style={styles.time}>{clock(shown)} / {clock(duration)}</Text>
              <View style={styles.tools}>{tools}</View>
            </View>
          </View>
        </View>
      ) : footer ? (
        <View style={styles.bottom} pointerEvents="box-none">{footer}</View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  scrim: { backgroundColor: '#00000073', justifyContent: 'space-between' },
  topBar: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, paddingTop: 6 },
  titles: { flex: 1, alignItems: 'center' },
  title: { color: colors.white, fontSize: 16, fontWeight: '700' },
  subtitle: { color: '#D0D0D0', fontSize: 12, marginTop: 2 },
  center: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 44 },
  centerOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
  play: { width: 76, height: 76, borderRadius: 38, alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFFFFF26' },
  skip: { width: 56, height: 56, alignItems: 'center', justifyContent: 'center' },
  skipLabel: { color: colors.white, fontSize: 11, fontWeight: '700', marginTop: -2 },
  bottom: { paddingHorizontal: 16, paddingBottom: 8, gap: 2 },
  seekArea: { height: 34, justifyContent: 'center' },
  track: { height: 4, borderRadius: 2, backgroundColor: '#FFFFFF40', overflow: 'hidden' },
  buffered: { position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: '#FFFFFF66' },
  played: { position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: colors.red },
  thumb: { position: 'absolute', top: 10, width: 14, height: 14, marginLeft: -7, borderRadius: 7, backgroundColor: colors.red },
  thumbActive: { top: 7, width: 20, height: 20, marginLeft: -10, borderRadius: 10 },
  bottomRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  time: { color: colors.white, fontSize: 13, fontVariant: ['tabular-nums'] },
  tools: { flexDirection: 'row', alignItems: 'center', gap: 4 },
});
