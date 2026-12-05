import {
  appendLiveGuideBatch, LIVE_GUIDE_SLOT_MS, LIVE_GUIDE_WINDOW_MS, liveGuideStart, type LiveChannel, type LiveGuideResponse, type LiveProgramme,
} from '@arrflix/shared';
import { Image } from 'expo-image';
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { errorMessage, type ArrflixApi } from '../lib/api';
import { useArrflix } from '../lib/session';
import { Button, Empty, Icon, IconButton, Loading, colors, tap } from './ui';

const SLOT_COUNT = LIVE_GUIDE_WINDOW_MS / LIVE_GUIDE_SLOT_MS;
const CHANNEL_WIDTH = 113;
const ROW_HEIGHT = 57;
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

type GuideLoad = { api: ArrflixApi; key: string; page: number; attempt: number; data?: LiveGuideResponse; error?: string };

export function LiveGuide({ onPlay }: { onPlay(channel: LiveChannel, list: LiveChannel[]): void }) {
  const api = useArrflix();
  const [now, setNow] = useState(Date.now);
  const [from, setFrom] = useState(() => liveGuideStart(now));
  const [cursor, setCursor] = useState<{ api: ArrflixApi; key: string; page: number }>();
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [revision, setRevision] = useState(0);
  const [load, setLoad] = useState<GuideLoad>();
  const [width, setWidth] = useState(0);
  const [nearBottom, setNearBottom] = useState(true);
  const [selection, setSelected] = useState<{ channel: LiveChannel; programme: LiveProgramme }>();
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const metrics = useRef({ height: 0, content: 0, offset: 0 });
  const key = JSON.stringify([from, search, revision]);
  const page = cursor?.api === api && cursor.key === key ? cursor.page : 0;
  const current = load?.api === api && load.key === key ? load : undefined;
  const guide = current?.data;
  const loading = current?.page !== page || current.attempt !== attempt;
  const error = loading ? undefined : current.error;
  const hasMore = Boolean(guide && guide.page + 1 < guide.pageCount);
  const slotWidth = Math.max(84, (width - CHANNEL_WIDTH) / SLOT_COUNT);
  const guideWidth = slotWidth * SLOT_COUNT;

  useFocusEffect(useCallback(() => {
    const controller = new AbortController();
    void api.liveGuide(from, page, search, controller.signal)
      .then((batch) => {
        if (controller.signal.aborted) return;
        setLoad((previous) => ({ api, key, page, attempt, data: appendLiveGuideBatch(previous?.api === api && previous.key === key ? previous.data : undefined, batch) }));
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        setLoad((previous) => ({ api, key, page, attempt, data: previous?.api === api && previous.key === key ? previous.data : undefined, error: errorMessage(failure) }));
      });
    return () => controller.abort();
  }, [api, attempt, from, key, page, search]));

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    scroller.current?.scrollTo({ y: 0, animated: false });
    metrics.current.offset = 0;
    setNearBottom(true);
  }, [api, key]);

  useEffect(() => {
    if (nearBottom && hasMore && !loading && !error) setCursor({ api, key, page: page + 1 });
  }, [api, error, hasMore, key, loading, nearBottom, page]);

  const updateScrollPosition = () => {
    const { content, height, offset } = metrics.current;
    setNearBottom(content - height - offset < 160);
  };
  const refresh = () => setAttempt((value) => value + 1);
  const move = (next: number) => { setFrom(next); setRevision((value) => value + 1); setSelected(undefined); };
  const rows = guide?.rows.filter(({ programmes }) => programmes.length > 0) ?? [];
  const lineup = rows.map(({ channel }) => channel);
  const selected = rows.some(({ channel, programmes }) => channel.id === selection?.channel.id &&
    programmes.some((item) => item.id === selection.programme.id && item.startsAt === selection.programme.startsAt)) ? selection : undefined;
  const nowLeft = ((now - from) / LIVE_GUIDE_WINDOW_MS) * guideWidth;

  return (
    <View style={styles.screen}>
      <View style={styles.toolbar}>
        <IconButton icon="chevron-back" label="Earlier listings" disabled={from - LIVE_GUIDE_WINDOW_MS < now - 7 * 3_600_000} onPress={() => move(from - LIVE_GUIDE_WINDOW_MS)} />
        <View style={styles.date}>
          <Text style={styles.dateLabel}>{day.format(from)}</Text>
          <Text style={styles.muted}>{time.format(from)}–{time.format(from + LIVE_GUIDE_WINDOW_MS)}</Text>
        </View>
        <IconButton icon="chevron-forward" label="Later listings" disabled={from + LIVE_GUIDE_WINDOW_MS > now + 72 * 3_600_000} onPress={() => move(from + LIVE_GUIDE_WINDOW_MS)} />
        <Button label="Now" onPress={() => move(liveGuideStart(Date.now()))} />
      </View>
      <View style={styles.search}>
        <Icon name="search" size={18} color={colors.muted} />
        <TextInput accessibilityLabel="Find a channel in the guide" placeholder="Find a channel" placeholderTextColor={colors.muted}
          value={query} onChangeText={(value) => { setQuery(value); setSelected(undefined); }} style={styles.input} />
      </View>
      <ScrollView
        ref={scroller} style={styles.screen} keyboardShouldPersistTaps="handled" scrollEventThrottle={100}
        onLayout={({ nativeEvent: { layout } }) => {
          setWidth(layout.width);
          metrics.current.height = layout.height;
          updateScrollPosition();
        }}
        onContentSizeChange={(_width, height) => { metrics.current.content = height; updateScrollPosition(); }}
        onScroll={({ nativeEvent: { contentOffset } }) => { metrics.current.offset = contentOffset.y; updateScrollPosition(); }}
      >
        {rows.length ? (
            <View style={styles.table}>
              <View style={styles.channelColumn}>
                <Text style={styles.channelHeader}>Channel</Text>
                {lineup.map((channel) => {
                  const logo = channel.logo ?? channel.poster;
                  return (
                    <Pressable key={channel.id} accessibilityRole="button" accessibilityLabel={`Watch ${channel.name} live`}
                      onPress={() => onPlay(channel, lineup)} style={({ pressed }) => [styles.channel, pressed && styles.pressed]}>
                      {logo ? <Image source={{ uri: logo }} contentFit="contain" style={styles.logo} /> : <Icon name="tv-outline" size={18} color={colors.muted} />}
                      <View style={styles.channelText}>
                        <Text numberOfLines={channel.local ? 1 : 2} style={styles.channelName}>{channel.name}</Text>
                        {channel.local ? <Text style={styles.localTag}>LOCAL</Text> : null}
                      </View>
                    </Pressable>
                  );
                })}
              </View>
              <ScrollView horizontal style={styles.screen} keyboardShouldPersistTaps="handled">
                <View style={[styles.timeline, { width: guideWidth }]}>
                  <View style={styles.slots}>
                    {Array.from({ length: SLOT_COUNT }, (_, index) => (
                      <Text key={index} style={[styles.slot, { width: slotWidth }]}>{time.format(from + index * LIVE_GUIDE_SLOT_MS)}</Text>
                    ))}
                  </View>
                  {rows.map(({ channel, programmes }) => (
                    <View key={channel.id} style={styles.row}>
                      <View pointerEvents="none" style={styles.guides}>
                        {Array.from({ length: SLOT_COUNT }, (_, index) => <View key={index} style={[styles.guideLine, { width: slotWidth }]} />)}
                      </View>
                      {programmes.map((item) => {
                        const left = ((Math.max(from, item.startsAt) - from) / LIVE_GUIDE_WINDOW_MS) * guideWidth;
                        const right = ((Math.min(from + LIVE_GUIDE_WINDOW_MS, item.endsAt) - from) / LIVE_GUIDE_WINDOW_MS) * guideWidth;
                        const airing = item.startsAt <= now && item.endsAt > now;
                        return (
                          <Pressable key={`${item.id}:${item.startsAt}`} accessibilityRole="button"
                            accessibilityLabel={item.noListings ? `Watch ${channel.name} live (no guide listings)` : `${channel.name}, ${item.title}, ${time.format(item.startsAt)} to ${time.format(item.endsAt)}`}
                            onPress={() => { if (item.noListings) onPlay(channel, lineup); else { tap(); setSelected({ channel, programme: item }); } }}
                            style={[styles.programme, item.noListings ? styles.noListings : airing && styles.airing, { left: left + 1, width: Math.max(1, right - left - 2) }]}>
                            <Text numberOfLines={1} style={[styles.programmeTitle, item.noListings && styles.muted]}>{item.title}</Text>
                            <Text numberOfLines={1} style={styles.muted}>{item.noListings ? 'No guide listings' : `${time.format(item.startsAt)}–${time.format(item.endsAt)}`}</Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ))}
                  {nowLeft >= 0 && nowLeft < guideWidth ? <View pointerEvents="none" style={[styles.now, { left: nowLeft }]} /> : null}
                </View>
              </ScrollView>
            </View>
        ) : null}
        {error ? <Empty title="Couldn’t load the guide" message={error} action={refresh} />
          : loading || (hasMore && !rows.length) ? <Loading label={rows.length ? 'Checking more channels' : 'Checking available channels'} />
            : !rows.length && guide ? (
              guide.listings === 'unavailable' ? <Empty title="The programme feed is unavailable" action={() => move(from)} />
                : guide.listings === 'unconfigured' ? <Empty title="No programme guide configured" message="An admin can add an XMLTV feed under Live TV settings in the Admin Console." />
                  : <Empty title={search ? 'No matching channels with available streams and listings' : 'No USA TV channels have an available stream that meets your minimum quality right now'} />
            ) : null}
      </ScrollView>
      {selected ? (
        <View style={styles.selection}>
          <View style={styles.selectionText}>
            <Text numberOfLines={2} style={styles.programmeTitle}>{selected.programme.title}</Text>
            <Text numberOfLines={1} style={styles.muted}>{selected.channel.name} · {time.format(selected.programme.startsAt)}</Text>
          </View>
          <IconButton icon="play" label={`Watch ${selected.channel.name} live`} onPress={() => onPlay(selected.channel, lineup)} />
          <IconButton icon="close" label="Close programme details" onPress={() => setSelected(undefined)} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  toolbar: { flexDirection: 'row', gap: 3, alignItems: 'center', marginHorizontal: 12, marginBottom: 8 },
  date: { flex: 1, alignItems: 'center' },
  dateLabel: { color: colors.white, fontSize: 14, fontWeight: '700' },
  muted: { color: colors.muted, fontSize: 11 },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 12, marginBottom: 8, paddingHorizontal: 12, backgroundColor: colors.raised, borderRadius: 8 },
  input: { flex: 1, minHeight: 44, color: colors.white, fontSize: 16 },
  table: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  channelColumn: { width: CHANNEL_WIDTH, backgroundColor: colors.raised },
  channelHeader: { height: 37, paddingTop: 10, paddingHorizontal: 8, color: colors.white, fontSize: 12, fontWeight: '700', backgroundColor: colors.panel, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  channel: { height: ROW_HEIGHT, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  pressed: { opacity: 0.65 },
  logo: { width: 30, height: 24 },
  channelName: { color: colors.white, fontSize: 12, fontWeight: '600' },
  channelText: { flex: 1, minWidth: 0 },
  localTag: { color: '#46D369', fontSize: 10, fontWeight: '800', letterSpacing: 0.5 },
  timeline: { backgroundColor: colors.panel },
  slots: { flexDirection: 'row', height: 37 },
  slot: { color: colors.muted, fontSize: 11, fontWeight: '700', paddingTop: 10, paddingLeft: 8, borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: colors.border },
  row: { height: ROW_HEIGHT, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  guides: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, flexDirection: 'row' },
  guideLine: { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: colors.border },
  programme: { position: 'absolute', top: 4, bottom: 4, borderRadius: 5, borderWidth: 1, borderColor: colors.border, paddingHorizontal: 5, backgroundColor: colors.raised, justifyContent: 'center' },
  airing: { backgroundColor: '#351E21', borderColor: '#AF4248' },
  noListings: { backgroundColor: '#1F1F1F', borderColor: '#FFFFFF0D' },
  programmeTitle: { color: colors.white, fontSize: 12, fontWeight: '700' },
  now: { position: 'absolute', top: 29, bottom: 0, width: 1, backgroundColor: '#EF414A' },
  selection: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, paddingVertical: 4, backgroundColor: colors.raised },
  selectionText: { flex: 1, gap: 3 },
});
