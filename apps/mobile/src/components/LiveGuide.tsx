import {
  appendLiveGuideBatch, LIVE_GUIDE_SLOT_MS, LIVE_GUIDE_WINDOW_MS, liveGuideProgramme, liveGuideStart,
  type LiveChannel, type LiveGuideResponse, type LiveGuideRow, type LiveProgramme,
} from '@arrflix/shared';
import { Image } from 'expo-image';
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { FlatList, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { errorMessage, type ArrflixApi } from '../lib/api';
import { useArrflix } from '../lib/session';
import { Button, Empty, Icon, IconButton, Loading, colors, tap } from './ui';

const SLOT_COUNT = LIVE_GUIDE_WINDOW_MS / LIVE_GUIDE_SLOT_MS;
const ROW_HEIGHT = 60;
const views = [{ id: 'list', label: 'List', icon: 'list' }, { id: 'schedule', label: 'Schedule', icon: 'calendar-outline' }] as const;
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

type GuideLoad = { api: ArrflixApi; key: string; page: number; attempt: number; data?: LiveGuideResponse; error?: string };

export function LiveGuide({ onPlay }: { onPlay(channel: LiveChannel, list: LiveChannel[]): void }) {
  const api = useArrflix();
  const { width: windowWidth } = useWindowDimensions();
  const wide = windowWidth >= 720;
  const [preferredView, setPreferredView] = useState<typeof views[number]['id']>();
  const view = preferredView ?? (wide ? 'schedule' : 'list');
  const [now, setNow] = useState(Date.now);
  const [from, setFrom] = useState(() => liveGuideStart(now));
  const [cursor, setCursor] = useState<{ api: ArrflixApi; key: string; page: number }>();
  const [query, setQuery] = useState('');
  const [{ value: search, revision: searchRevision }, setSearch] = useState({ value: '', revision: 0 });
  const [attempt, setAttempt] = useState(0);
  const [revision, setRevision] = useState(0);
  const [load, setLoad] = useState<GuideLoad>();
  const [width, setWidth] = useState(0);
  const [nearBottom, setNearBottom] = useState(true);
  const [selection, setSelected] = useState<{ channel: LiveChannel; programme: LiveProgramme }>();
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const metrics = useRef({ height: 0, content: 0, offset: 0 });
  const key = JSON.stringify([from, search, revision, searchRevision]);
  const page = cursor?.api === api && cursor.key === key ? cursor.page : 0;
  const current = load?.api === api && load.key === key ? load : undefined;
  const guide = current?.data;
  const loading = current?.page !== page || current.attempt !== attempt;
  const error = loading ? undefined : current.error;
  const hasMore = Boolean(guide && guide.page + 1 < guide.pageCount);
  const channelWidth = wide ? 168 : 120;
  const slotWidth = Math.max(84, (width - channelWidth) / SLOT_COUNT);
  const guideWidth = slotWidth * SLOT_COUNT;
  const rows = guide?.rows;
  const lineup = useMemo(() => rows?.map(({ channel }) => channel) ?? [], [rows]);
  const loadMore = useCallback(() => {
    if (hasMore && !loading && !error) setCursor({ api, key, page: page + 1 });
  }, [api, error, hasMore, key, loading, page]);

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
    const value = query.trim();
    const timer = setTimeout(() => {
      setSearch((current) => current.value === value ? current : { value, revision: current.revision + 1 });
    }, 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    scroller.current?.scrollTo({ y: 0, animated: false });
    metrics.current.offset = 0;
    setNearBottom(true);
  }, [api, key, view]);

  useEffect(() => {
    if (!rows?.length || (view === 'schedule' && nearBottom)) loadMore();
  }, [loadMore, nearBottom, rows?.length, view]);

  const updateScrollPosition = () => {
    const { content, height, offset } = metrics.current;
    setNearBottom(content - height - offset < 160);
  };
  const refresh = () => setAttempt((value) => value + 1);
  const move = (next: number) => { setFrom(next); setRevision((value) => value + 1); setSelected(undefined); };
  const selected = rows?.some(({ channel, programmes }) => channel.id === selection?.channel.id &&
    programmes.some((item) => item.id === selection.programme.id && item.startsAt === selection.programme.startsAt)) ? selection : undefined;
  const nowLeft = ((now - from) / LIVE_GUIDE_WINDOW_MS) * guideWidth;
  const footer = error ? <Empty title="Couldn’t load the guide" message={error} action={refresh} />
    : loading ? <Loading label={rows?.length ? 'Checking more channels' : 'Checking available channels'} />
    : hasMore ? <Button style={styles.more} label="Load more channels" onPress={loadMore} />
    : !rows?.length && guide ? (
      guide.listings === 'unavailable' ? <Empty title="The programme feed is unavailable" action={() => move(from)} />
        : guide.listings === 'unconfigured' ? <Empty title="No programme guide configured" message="An admin can add an XMLTV feed in Live TV settings." />
        : <Empty title={search ? 'No matching channels' : 'No channels meet your current settings'} />
    ) : null;

  const renderChannel = useCallback(({ item: { channel, programmes } }: { item: LiveGuideRow }) => {
    const programme = liveGuideProgramme(programmes, from, now);
    const airing = !programme.noListings && programme.startsAt <= now && now < programme.endsAt;
    const logo = channel.logo ?? channel.poster;
    const summary = (
      <>
        <View style={styles.listName}>
          <Text numberOfLines={1} style={styles.listTitle}>{channel.name}</Text>
          {channel.local ? <Text style={styles.localTag}>Local</Text> : null}
        </View>
        <View style={styles.listName}>
          {airing ? <Text style={styles.onNow}>On now</Text> : null}
          <Text numberOfLines={1} style={styles.listProgramme}>
            {programme.noListings ? 'No listings' : airing ? programme.title : `${time.format(programme.startsAt)} · ${programme.title}`}
          </Text>
        </View>
      </>
    );
    return (
      <View style={styles.listRow}>
        <View style={styles.listLogo}>
          {logo ? <Image source={{ uri: logo }} contentFit="contain" style={styles.logo} /> : <Icon name="tv-outline" size={20} color={colors.muted} />}
        </View>
        {programme.noListings ? <View style={styles.channelText}>{summary}</View> : (
          <Pressable accessibilityRole="button" accessibilityLabel={`${channel.name}, ${programme.title}, programme details`}
            onPress={() => { tap(); setSelected({ channel, programme }); }} style={({ pressed }) => [styles.channelText, pressed && styles.pressed]}>
            {summary}
          </Pressable>
        )}
        <Pressable accessibilityRole="button" accessibilityLabel={`Watch ${channel.name} live`}
          onPress={() => onPlay(channel, lineup)} style={({ pressed }) => [styles.listPlay, pressed && styles.pressed]}>
          <Icon name="play" size={17} color={colors.white} />
        </Pressable>
      </View>
    );
  }, [from, lineup, now, onPlay]);

  return (
    <View style={styles.screen}>
      <View style={styles.toolbar}>
        <View style={styles.search}>
          <Icon name="search" size={18} color={colors.muted} />
          <TextInput accessibilityLabel="Find a channel in the guide" placeholder="Find a channel" placeholderTextColor={colors.muted}
            value={query} onChangeText={(value) => { setQuery(value); setSelected(undefined); }} returnKeyType="search" style={styles.input} />
          {query ? <IconButton icon="close-circle-outline" label="Clear channel search" onPress={() => { setQuery(''); setSelected(undefined); }} /> : null}
        </View>
        <View style={styles.views}>
          {views.map(({ id, label, icon }) => (
            <Pressable key={id} accessibilityRole="button" accessibilityLabel={`${label} view`}
              accessibilityState={{ selected: view === id }} onPress={() => { tap(); setPreferredView(id); }}
              style={[styles.viewButton, view === id && styles.viewSelected]}>
              <Icon name={icon} size={19} color={view === id ? colors.background : colors.white} />
              {wide ? <Text style={[styles.viewLabel, view === id && styles.viewLabelSelected]}>{label}</Text> : null}
            </Pressable>
          ))}
        </View>
      </View>
      <View style={styles.toolbar}>
        <View style={styles.dateGroup}>
          <IconButton icon="chevron-back" label="Earlier listings" disabled={from - LIVE_GUIDE_WINDOW_MS < now - 7 * 3_600_000} onPress={() => move(from - LIVE_GUIDE_WINDOW_MS)} />
          <View style={styles.date}>
            <Text style={styles.dateLabel}>{day.format(from)}</Text>
            <Text style={styles.muted}>{time.format(from)}–{time.format(from + LIVE_GUIDE_WINDOW_MS)}</Text>
          </View>
          <IconButton icon="chevron-forward" label="Later listings" disabled={from + LIVE_GUIDE_WINDOW_MS > now + 72 * 3_600_000} onPress={() => move(from + LIVE_GUIDE_WINDOW_MS)} />
        </View>
        <Button label="Now" onPress={() => move(liveGuideStart(Date.now()))} />
      </View>
      {view === 'list' ? (
        <FlatList key={key} data={rows} renderItem={renderChannel} keyExtractor={({ channel }) => channel.id}
          style={styles.screen} contentContainerStyle={styles.listContent} keyboardShouldPersistTaps="handled"
          initialNumToRender={8} onEndReached={loadMore} onEndReachedThreshold={0.5} ListFooterComponent={footer ?? undefined} />
      ) : (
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
        {rows?.length ? (
            <View style={styles.table}>
              <View style={[styles.channelColumn, { width: channelWidth }]}>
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
          {footer}
        </ScrollView>
      )}
      {selected ? (
        <View style={styles.selection}>
          <View style={styles.selectionText}>
            <Text numberOfLines={2} style={styles.programmeTitle}>{selected.programme.title}</Text>
            <Text numberOfLines={1} style={styles.muted}>{selected.channel.name} · {time.format(selected.programme.startsAt)}–{time.format(selected.programme.endsAt)}</Text>
            {selected.programme.description ? <Text numberOfLines={2} style={styles.muted}>{selected.programme.description}</Text> : null}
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
  toolbar: { flexDirection: 'row', gap: 8, alignItems: 'center', marginHorizontal: 12, marginBottom: 8 },
  dateGroup: { flex: 1, flexDirection: 'row', alignItems: 'center', borderRadius: 10, backgroundColor: colors.panel, borderWidth: 1, borderColor: colors.border },
  date: { flex: 1, alignItems: 'center' },
  dateLabel: { color: colors.white, fontSize: 14, fontWeight: '700' },
  muted: { color: colors.muted, fontSize: 11 },
  search: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 12, paddingRight: 4, backgroundColor: colors.panel, borderRadius: 10, borderWidth: 1, borderColor: colors.border },
  input: { flex: 1, minHeight: 44, color: colors.white, fontSize: 16 },
  views: { flexDirection: 'row', padding: 2, gap: 2, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.panel },
  viewButton: { minHeight: 44, minWidth: 44, paddingHorizontal: 8, borderRadius: 7, flexDirection: 'row', gap: 6, alignItems: 'center', justifyContent: 'center' },
  viewSelected: { backgroundColor: colors.white },
  viewLabel: { color: colors.white, fontSize: 12, fontWeight: '700' },
  viewLabelSelected: { color: colors.background },
  listContent: { paddingHorizontal: 12, paddingBottom: 8 },
  listRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 5, paddingVertical: 8, paddingHorizontal: 9, borderRadius: 10, backgroundColor: colors.panel, borderWidth: 1, borderColor: colors.border },
  listLogo: { width: 44, height: 44, borderRadius: 8, backgroundColor: colors.background, alignItems: 'center', justifyContent: 'center' },
  listName: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  listTitle: { color: colors.white, fontSize: 14, fontWeight: '700', flexShrink: 1 },
  listProgramme: { color: colors.muted, fontSize: 12, flexShrink: 1, marginTop: 2 },
  listPlay: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.raised, borderWidth: 1, borderColor: colors.border },
  onNow: { color: '#FF858B', fontSize: 11, fontWeight: '700' },
  more: { alignSelf: 'center', marginVertical: 10 },
  table: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  channelColumn: { backgroundColor: colors.raised },
  channelHeader: { height: 37, paddingTop: 10, paddingHorizontal: 8, color: colors.white, fontSize: 12, fontWeight: '700', backgroundColor: colors.panel, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  channel: { height: ROW_HEIGHT, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  pressed: { opacity: 0.65 },
  logo: { width: 30, height: 24 },
  channelName: { color: colors.white, fontSize: 12, fontWeight: '600' },
  channelText: { flex: 1, minWidth: 0 },
  localTag: { color: '#7BDD91', fontSize: 11, fontWeight: '700' },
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
  selection: { flexDirection: 'row', alignItems: 'center', gap: 2, margin: 8, paddingHorizontal: 10, paddingVertical: 5, borderWidth: 1, borderColor: colors.border, borderRadius: 10, backgroundColor: colors.raised },
  selectionText: { flex: 1, gap: 3 },
});
