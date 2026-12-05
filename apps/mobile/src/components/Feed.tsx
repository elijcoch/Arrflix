import { upcomingReleaseLabel, type CatalogResponse, type MediaItem } from '@arrflix/shared';
import { useRouter } from 'expo-router';
import { StyleSheet, Text, View } from 'react-native';
import { playerHref, titleHref, tmdbImage, type Cover } from '../lib/media';
import { Artwork, Shelf } from './Catalog';
import { Button, colors, text } from './ui';

/** The large featured title at the top of Home and Browse. */
export function Hero({ item, resume }: { item: MediaItem; resume?: Cover }) {
  const router = useRouter();
  const upcoming = upcomingReleaseLabel(item.releaseDate);
  return (
    <View style={styles.hero}>
      <Artwork uri={tmdbImage(item.backdropPath ?? item.posterPath, 'w1280')} style={styles.heroImage} />
      <View style={styles.heroBody}>
        <Text style={text.title} accessibilityRole="header" numberOfLines={2}>{item.title}</Text>
        {item.overview ? <Text style={text.body} numberOfLines={3}>{item.overview}</Text> : null}
        <View style={styles.actions}>
          {item.mediaType === 'movie' && !upcoming ? (
            <Button label={resume ? 'Resume' : 'Play'} icon="play" variant="light" onPress={() => router.push(playerHref(item))} />
          ) : null}
          {upcoming ? <Button label={upcoming} icon="calendar" variant="light" disabled onPress={() => {}} /> : null}
          <Button
            label={item.mediaType === 'tv' ? 'Episodes' : 'Details'}
            icon="information-circle-outline"
            onPress={() => router.push(titleHref(item))}
          />
        </View>
      </View>
    </View>
  );
}

/** Every row of a catalog page, with optional personal rows slotted in near the top. */
export function CatalogRows({ catalog, before, after }: {
  catalog: CatalogResponse;
  before?: Array<{ title: string; items: Cover[] }>;
  after?: Array<{ title: string; items: Cover[]; position: number }>;
}) {
  const rows: Array<{ key: string; title: string; items: Cover[] }> = [
    ...(before ?? []).map((row) => ({ key: `personal-${row.title}`, ...row })),
    ...catalog.rows.map((row) => ({ key: row.id, title: row.title, items: row.items })),
  ];
  for (const row of after ?? []) {
    rows.splice(Math.min(rows.length, row.position), 0, { key: `personal-${row.title}`, title: row.title, items: row.items });
  }
  return <>{rows.map((row) => <Shelf key={row.key} title={row.title} items={row.items} />)}</>;
}

const styles = StyleSheet.create({
  hero: { marginHorizontal: 16, backgroundColor: colors.panel, borderRadius: 14, overflow: 'hidden' },
  heroImage: { width: '100%', aspectRatio: 1.62 },
  heroBody: { padding: 15, gap: 8 },
  actions: { flexDirection: 'row', gap: 10, marginTop: 5, flexWrap: 'wrap' },
});
