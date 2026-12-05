import { upcomingReleaseLabel } from '@arrflix/shared';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import type { ReactElement } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View, type FlatListProps, type StyleProp, type ViewStyle } from 'react-native';
import { tmdbImage, titleHref, type Cover } from '../lib/media';
import { Progress, colors, tap, text } from './ui';

const POSTER_WIDTH = 113;
const POSTER_GAP = 9;

export function Artwork({ uri, style }: { uri?: string; style?: StyleProp<ViewStyle> }) {
  return (
    <View style={[styles.artwork, style]}>
      {uri ? <Image source={{ uri }} accessible={false} contentFit="cover" transition={140} style={StyleSheet.absoluteFill} /> : null}
    </View>
  );
}

function Poster({ item, style }: { item: Cover; style: StyleProp<ViewStyle> }) {
  const router = useRouter();
  const uri = tmdbImage(item.posterPath, 'w342');
  const year = item.releaseDate?.slice(0, 4);
  const metadata = [upcomingReleaseLabel(item.releaseDate) ?? year, item.episodeLabel].filter(Boolean);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[item.title, ...metadata].join(', ')}
      onPress={() => { tap(); router.push(titleHref(item)); }}
      style={({ pressed }) => [style, pressed && { opacity: 0.65 }]}
    >
      <View style={styles.posterFrame}>
        <Artwork uri={uri} style={StyleSheet.absoluteFill} />
        {!uri ? <Text numberOfLines={4} style={styles.posterFallback}>{item.title}</Text> : null}
        {item.progress !== undefined ? <View style={styles.progress}><Progress value={item.progress} /></View> : null}
      </View>
      <Text numberOfLines={1} style={styles.posterTitle}>{item.title}</Text>
      {metadata.length > 0 ? <Text numberOfLines={1} style={styles.posterMetadata}>{metadata.join(' · ')}</Text> : null}
    </Pressable>
  );
}

function keyFor(item: Cover) {
  return `${item.mediaType}-${item.id}-${item.episodeLabel ?? ''}`;
}

export function Shelf({ title, items }: { title: string; items: Cover[] }) {
  if (!items.length) return null;
  return (
    <View style={styles.shelf}>
      <Text style={[text.heading, styles.shelfHeading]} accessibilityRole="header">{title}</Text>
      <FlatList
        horizontal
        data={items}
        contentContainerStyle={styles.rail}
        renderItem={({ item }) => <Poster item={item} style={styles.railPoster} />}
        keyExtractor={keyFor}
        getItemLayout={(_data, index) => ({ length: POSTER_WIDTH + POSTER_GAP, offset: (POSTER_WIDTH + POSTER_GAP) * index, index })}
        snapToInterval={POSTER_WIDTH + POSTER_GAP}
        decelerationRate="fast"
        showsHorizontalScrollIndicator={false}
      />
    </View>
  );
}

export function PosterGrid({
  items, empty, footer, refreshing, onRefresh,
}: {
  items: Cover[];
  empty?: ReactElement;
  footer?: ReactElement;
  refreshing?: boolean;
  onRefresh?: FlatListProps<Cover>['onRefresh'];
}) {
  return (
    <FlatList
      numColumns={3}
      data={items}
      renderItem={({ item }) => <Poster item={item} style={styles.gridPoster} />}
      keyExtractor={keyFor}
      contentContainerStyle={styles.grid}
      columnWrapperStyle={styles.gridRow}
      ListEmptyComponent={empty}
      ListFooterComponent={footer}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      showsVerticalScrollIndicator={false}
      refreshing={refreshing}
      onRefresh={onRefresh}
    />
  );
}

export function ShelfSkeleton() {
  return (
    <View style={styles.shelf} accessibilityLabel="Loading titles" accessibilityRole="progressbar">
      <View style={styles.skeletonHeading} />
      <View style={styles.skeletonRow}>
        {[0, 1, 2].map((value) => <View key={value} style={[styles.posterFrame, styles.railPoster, styles.artwork]} />)}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  artwork: { backgroundColor: colors.raised, overflow: 'hidden' },
  shelf: { gap: 10 },
  shelfHeading: { marginHorizontal: 16 },
  rail: { paddingHorizontal: 16, columnGap: POSTER_GAP },
  railPoster: { width: POSTER_WIDTH },
  grid: { paddingHorizontal: 16, paddingTop: 10, paddingBottom: 30 },
  gridRow: { columnGap: '3.5%', marginBottom: 14 },
  gridPoster: { width: '31%' },
  posterFrame: { width: '100%', aspectRatio: 2 / 3, borderRadius: 8, overflow: 'hidden', justifyContent: 'center' },
  posterFallback: { color: colors.white, fontSize: 14, fontWeight: '700', textAlign: 'center', padding: 6 },
  progress: { position: 'absolute', left: 6, right: 6, bottom: 7 },
  posterTitle: { color: colors.white, fontSize: 12, fontWeight: '600', marginTop: 6 },
  posterMetadata: { color: colors.muted, fontSize: 11, marginTop: 2 },
  skeletonHeading: { marginLeft: 16, width: 110, height: 15, borderRadius: 4, backgroundColor: colors.raised },
  skeletonRow: { flexDirection: 'row', paddingHorizontal: 16, gap: POSTER_GAP, overflow: 'hidden' },
});
