import { CATALOG_REFRESH_INTERVAL_MS } from '@arrflix/shared';
import { useCallback, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ShelfSkeleton } from '../../components/Catalog';
import { CatalogRows, Hero } from '../../components/Feed';
import { Empty, Screen, colors, tap, text } from '../../components/ui';
import type { BrowseCatalog } from '../../lib/api';
import { useArrflix } from '../../lib/session';
import { useResource } from '../../lib/useResource';

const CATALOGS: Array<{ id: BrowseCatalog; label: string }> = [
  { id: 'movies', label: 'Movies' },
  { id: 'tv', label: 'TV Shows' },
  { id: 'anime', label: 'Anime' },
];

export default function BrowseScreen() {
  const [catalog, setCatalog] = useState<BrowseCatalog>('movies');
  return (
    <Screen>
      <View style={styles.header}>
        <Text style={text.title} accessibilityRole="header">Browse</Text>
        <View style={styles.tabs} accessibilityRole="tablist">
          {CATALOGS.map((entry) => {
            const selected = entry.id === catalog;
            return (
              <Pressable
                key={entry.id}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => { tap(); setCatalog(entry.id); }}
                style={[styles.tab, selected && styles.tabSelected]}
              >
                <Text style={[styles.tabLabel, selected && styles.tabLabelSelected]}>{entry.label}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      <CatalogPage key={catalog} catalog={catalog} />
    </Screen>
  );
}

function CatalogPage({ catalog }: { catalog: BrowseCatalog }) {
  const api = useArrflix();
  const load = useCallback((signal: AbortSignal) => api.browse(catalog, signal), [api, catalog]);
  const { data, error, refreshing, refresh } = useResource(load, CATALOG_REFRESH_INTERVAL_MS);
  return (
    <ScrollView
      contentContainerStyle={styles.feed}
      showsVerticalScrollIndicator={false}
      refreshControl={<RefreshControl refreshing={!!data && refreshing} onRefresh={refresh} tintColor={colors.white} colors={[colors.red]} progressBackgroundColor={colors.panel} />}
    >
      {data?.hero ? <Hero item={data.hero} /> : null}
      {error ? <Empty title="Couldn’t load this page" message={error} action={refresh} /> : null}
      {data ? <CatalogRows catalog={data} /> : !error ? <><ShelfSkeleton /><ShelfSkeleton /><ShelfSkeleton /></> : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  header: { paddingHorizontal: 16, paddingTop: 10, paddingBottom: 12, gap: 12 },
  tabs: { flexDirection: 'row', gap: 8 },
  tab: { minHeight: 36, paddingHorizontal: 16, borderRadius: 18, borderWidth: 1, borderColor: colors.border, justifyContent: 'center' },
  tabSelected: { backgroundColor: colors.white, borderColor: colors.white },
  tabLabel: { color: colors.white, fontWeight: '600', fontSize: 14 },
  tabLabelSelected: { color: colors.background },
  feed: { gap: 22, paddingBottom: 25 },
});
