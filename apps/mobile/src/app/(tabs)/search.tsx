import type { MediaItem } from '@arrflix/shared';
import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { PosterGrid } from '../../components/Catalog';
import { Button, Empty, Icon, Loading, Screen, colors, text } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useArrflix } from '../../lib/session';

export default function SearchScreen() {
  const api = useArrflix();
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState(0);
  const [items, setItems] = useState<MediaItem[]>([]);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const activeSearch = useRef<AbortController | null>(null);
  const searchTerm = query.trim();

  useEffect(() => {
    const controller = new AbortController();
    activeSearch.current = controller;
    setItems([]);
    setPage(0);
    setHasMore(false);
    setError('');
    setBusy(!!searchTerm);
    const timer = setTimeout(async () => {
      if (!searchTerm) return;
      try {
        const result = await api.search(searchTerm, 1, controller.signal);
        if (controller.signal.aborted) return;
        setItems(result.results);
        setPage(1);
        setHasMore(result.totalPages > 1);
      } catch (failure) {
        if (!controller.signal.aborted) setError(errorMessage(failure));
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, searchTerm, revision]);

  async function loadMore() {
    const controller = activeSearch.current;
    if (!controller || controller.signal.aborted || busy || !hasMore) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.search(searchTerm, page + 1, controller.signal);
      if (controller.signal.aborted) return;
      setItems((previous) => {
        const merged = new Map(previous.map((item) => [`${item.mediaType}-${item.id}`, item]));
        for (const item of result.results) merged.set(`${item.mediaType}-${item.id}`, item);
        return [...merged.values()];
      });
      setPage(result.page);
      setHasMore(result.page < result.totalPages);
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  let empty;
  if (!searchTerm) empty = <Empty title="Find your next watch" message="Search for a movie, show, or anime." />;
  else if (busy) empty = <Loading label="Searching" />;
  else if (error) empty = <Empty title="Search unavailable" message={error} action={() => setRevision((value) => value + 1)} />;
  else empty = <Empty title="No matches" message="Try another title." />;

  return (
    <Screen>
      <Text style={[text.title, styles.title]} accessibilityRole="header">Search</Text>
      <View style={styles.field}>
        <Icon name="search" size={18} color={colors.muted} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Movies, shows, and anime"
          placeholderTextColor={colors.muted}
          accessibilityLabel="Search for titles"
          clearButtonMode="while-editing"
          returnKeyType="search"
          style={styles.input}
        />
      </View>
      <PosterGrid
        items={items}
        empty={empty}
        footer={items.length && hasMore ? (
          <View style={styles.footer}>
            {error ? <Text style={text.error}>{error}</Text> : null}
            <Button label={busy ? 'Loading…' : 'Load more'} disabled={busy} onPress={() => void loadMore()} />
          </View>
        ) : undefined}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  title: { marginHorizontal: 16, marginVertical: 10 },
  field: { marginHorizontal: 16, marginBottom: 7, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 7, backgroundColor: colors.raised, borderRadius: 11 },
  input: { flex: 1, minHeight: 46, color: colors.white, fontSize: 16 },
  footer: { gap: 8, marginTop: 10 },
});
