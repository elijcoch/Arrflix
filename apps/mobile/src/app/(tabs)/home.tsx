import { CATALOG_REFRESH_INTERVAL_MS } from '@arrflix/shared';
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
  const loadPersonalRows = useCallback(async (signal: AbortSignal) => {
    const [history, saved] = await Promise.all([api.continueWatching(signal), api.myList(signal)]);
    return { history: history.items.map(fromSaved), saved: saved.items.map(fromSaved) };
  }, [api]);
  const catalog = useResource(api.catalog, CATALOG_REFRESH_INTERVAL_MS);
  const personal = useResource(loadPersonalRows);
  const refresh = () => { catalog.refresh(); personal.refresh(); };
  const hero = catalog.data?.hero;
  const heroResume = hero ? personal.data?.history.find((item) => item.id === hero.id && item.mediaType === hero.mediaType) : undefined;
  const error = catalog.error ?? personal.error;

  return (
    <Screen>
      <View style={styles.header}>
        <Image source={wordmark} contentFit="contain" style={styles.logo} accessibilityLabel="Arrflix" />
      </View>
      <ScrollView
        contentContainerStyle={styles.feed}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={!!catalog.data && (catalog.refreshing || personal.refreshing)} onRefresh={refresh} tintColor={colors.white} colors={[colors.red]} progressBackgroundColor={colors.panel} />}
      >
        {hero ? <Hero item={hero} resume={heroResume} /> : null}
        {error ? <Empty title="Couldn’t refresh Home" message={error} action={refresh} /> : null}
        {catalog.data ? (
          <CatalogRows
            catalog={catalog.data}
            before={[{ title: 'Continue Watching', items: personal.data?.history ?? [] }]}
            after={[{ title: 'My List', items: personal.data?.saved ?? [], position: 3 }]}
          />
        ) : !catalog.error ? <><ShelfSkeleton /><ShelfSkeleton /><ShelfSkeleton /></> : null}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  header: { paddingHorizontal: 16, paddingVertical: 10 },
  logo: { width: 101, height: 29 },
  feed: { gap: 22, paddingBottom: 25 },
});
