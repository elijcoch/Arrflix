import { upcomingReleaseLabel } from '@arrflix/shared';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { useCallback } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Artwork, Shelf, ShelfSkeleton } from '../../components/Catalog';
import { Button, Empty, Screen, colors, text } from '../../components/ui';
import { fromSaved, playerHref, titleHref, tmdbImage } from '../../lib/media';
import { useArrflix } from '../../lib/session';
import { useResource } from '../../lib/useResource';

const wordmark = require('../../../../web/public/assets/wordmark.png');
const catalogShelves = [
  { id: 'trending', label: 'Trending' },
  { id: 'popular-movies', label: 'Movies' },
  { id: 'top-tv', label: 'TV' },
  { id: 'anime-hits', label: 'Anime' },
];

export default function HomeScreen() {
  const api = useArrflix();
  const router = useRouter();
  const load = useCallback(async (signal: AbortSignal) => {
    const [catalog, history, saved] = await Promise.all([
      api.catalog(signal), api.continueWatching(signal), api.myList(signal),
    ]);
    return { catalog, history: history.items.map(fromSaved), saved: saved.items.map(fromSaved) };
  }, [api]);
  const { data, error, refreshing, refresh } = useResource(load);
  const hero = data?.catalog.hero;

  return (
    <Screen>
      <View style={styles.header}>
        <Image source={wordmark} contentFit="contain" style={styles.logo} accessibilityLabel="Arrflix" />
      </View>
      <ScrollView
        contentContainerStyle={styles.feed}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={!!data && refreshing} onRefresh={refresh} tintColor={colors.white} />}
      >
        {hero ? (
          <View style={styles.hero}>
            <Artwork uri={tmdbImage(hero.backdropPath ?? hero.posterPath, 'w1280')} style={styles.heroImage} />
            <View style={styles.heroBody}>
              <Text style={text.title} accessibilityRole="header">{hero.title}</Text>
              {hero.overview ? <Text style={text.body} numberOfLines={2}>{hero.overview}</Text> : null}
              <View style={styles.actions}>
                {hero.mediaType === 'movie' && !upcomingReleaseLabel(hero.releaseDate) ? <Button label="Play" icon="play" variant="light" onPress={() => router.push(playerHref(hero))} /> : null}
                {hero.mediaType === 'movie' && upcomingReleaseLabel(hero.releaseDate) ? <Button label={upcomingReleaseLabel(hero.releaseDate)!} icon="calendar" variant="light" disabled onPress={() => {}} /> : null}
                <Button label={hero.mediaType === 'tv' ? 'View episodes' : 'Details'} icon="information-circle-outline" onPress={() => router.push(titleHref(hero))} />
              </View>
            </View>
          </View>
        ) : null}
        {error ? <Empty title="Couldn’t refresh Home" message={error} action={refresh} /> : null}
        {data ? (
          <>
            <Shelf title="Continue Watching" items={data.history} />
            {catalogShelves.map(({ id, label }) => (
              <Shelf key={id} title={label} items={data.catalog.rows.find((row) => row.id === id)?.items ?? []} />
            ))}
            <Shelf title="My List" items={data.saved} />
          </>
        ) : !error ? <><ShelfSkeleton /><ShelfSkeleton /><ShelfSkeleton /></> : null}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  header: { paddingHorizontal: 16, paddingVertical: 10 },
  logo: { width: 101, height: 29 },
  feed: { gap: 22, paddingBottom: 25 },
  hero: { marginHorizontal: 16, backgroundColor: colors.panel, borderRadius: 14, overflow: 'hidden' },
  heroImage: { width: '100%', aspectRatio: 1.62 },
  heroBody: { padding: 15, gap: 8 },
  actions: { flexDirection: 'row', gap: 10, marginTop: 5, flexWrap: 'wrap' },
});
