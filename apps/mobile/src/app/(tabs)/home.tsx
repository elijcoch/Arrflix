import { Image } from 'expo-image';
import { useCallback } from 'react';
import { RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { ShelfSkeleton } from '../../components/Catalog';
import { CatalogRows, Hero } from '../../components/Feed';
import { Empty, Screen, colors } from '../../components/ui';
import { fromSaved } from '../../lib/media';
import { useArrflix } from '../../lib/session';
import { useResource } from '../../lib/useResource';

const wordmark = require('../../../../web/public/assets/wordmark.png');

export default function HomeScreen() {
  const api = useArrflix();
  const load = useCallback(async (signal: AbortSignal) => {
    const [catalog, history, saved] = await Promise.all([
      api.catalog(signal), api.continueWatching(signal), api.myList(signal),
    ]);
    return { catalog, history: history.items.map(fromSaved), saved: saved.items.map(fromSaved) };
  }, [api]);
  const { data, error, refreshing, refresh } = useResource(load);
  const hero = data?.catalog.hero;
  const heroResume = hero ? data?.history.find((item) => item.id === hero.id && item.mediaType === hero.mediaType) : undefined;

  return (
    <Screen>
      <View style={styles.header}>
        <Image source={wordmark} contentFit="contain" style={styles.logo} accessibilityLabel="Arrflix" />
      </View>
      <ScrollView
        contentContainerStyle={styles.feed}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={!!data && refreshing} onRefresh={refresh} tintColor={colors.white} colors={[colors.red]} progressBackgroundColor={colors.panel} />}
      >
        {hero ? <Hero item={hero} resume={heroResume} /> : null}
        {error ? <Empty title="Couldn’t refresh Home" message={error} action={refresh} /> : null}
        {data ? (
          <CatalogRows
            catalog={data.catalog}
            before={[{ title: 'Continue Watching', items: data.history }]}
            after={[{ title: 'My List', items: data.saved, position: 3 }]}
          />
        ) : !error ? <><ShelfSkeleton /><ShelfSkeleton /><ShelfSkeleton /></> : null}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  header: { paddingHorizontal: 16, paddingVertical: 10 },
  logo: { width: 101, height: 29 },
  feed: { gap: 22, paddingBottom: 25 },
});
