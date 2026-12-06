import type { StreamSource } from '@arrflix/shared';
import { useMemo, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Icon, IconButton, colors, tap, text } from './ui';

type Option = { id: string; label: string; note?: string; badges?: Badge[]; selected?: boolean; onPress(): void };
type Badge = { label: string; tone: 'ready' | 'download' | 'cast' | 'warning' };
export type OptionFilter = { id: string; label: string; matches(optionId: string): boolean };

export function PlayerOptions({ title, options, filters, searchPlaceholder, close }: {
  title: string;
  options: Option[];
  /** Quick filters shown as chips; only filters that match at least one option appear. */
  filters?: OptionFilter[];
  searchPlaceholder?: string;
  close(): void;
}) {
  const [filterId, setFilterId] = useState('all');
  const [query, setQuery] = useState('');
  const available = useMemo(
    () => (filters ?? []).filter((filter) => options.some((option) => filter.matches(option.id))),
    [filters, options],
  );
  const active = available.find((filter) => filter.id === filterId);
  const filtered = active
    ? options.filter((option) => active.matches(option.id) || (active.id !== 'castable' && option.selected))
    : options;
  const search = query.trim().toLowerCase();
  const visible = search ? filtered.filter(({ label }) => label.toLowerCase().includes(search)) : filtered;

  return (
    <Modal
      visible transparent animationType="fade"
      supportedOrientations={['portrait', 'landscape']}
      onRequestClose={close}
      statusBarTranslucent
      navigationBarTranslucent
    >
      <SafeAreaView style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} accessibilityLabel={`Close ${title}`} onPress={close} />
        <View style={styles.sheet} accessibilityViewIsModal>
          <View style={styles.header}>
            <Text style={text.heading} accessibilityRole="header">{title}</Text>
            <IconButton icon="close" label={`Close ${title}`} onPress={close} />
          </View>
          {searchPlaceholder ? (
            <View style={styles.search}>
              <Icon name="search" size={17} color={colors.muted} />
              <TextInput style={styles.searchInput} value={query} onChangeText={setQuery} accessibilityLabel={searchPlaceholder}
                placeholder={searchPlaceholder} placeholderTextColor={colors.muted} returnKeyType="search" />
            </View>
          ) : null}
          {available.length > 1 && options.length > 4 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filterRow} contentContainerStyle={styles.filters}>
              {[{ id: 'all', label: `All ${options.length}` }, ...available].map((filter) => {
                const selected = (active?.id ?? 'all') === filter.id;
                return (
                  <Pressable
                    key={filter.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => { tap(); setFilterId(filter.id); }}
                    style={[styles.chip, selected && styles.chipSelected]}
                  >
                    <Text style={[styles.chipLabel, selected && styles.chipLabelSelected]}>{filter.label}</Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}
          <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
            {search && !visible.length ? <Text style={styles.noOptions}>No matching channels.</Text> : null}
            {visible.map((option) => (
              <Pressable
                key={option.id}
                accessibilityRole="button"
                accessibilityState={{ selected: option.selected }}
                onPress={() => { tap(); option.onPress(); close(); }}
                style={({ pressed }) => [styles.option, pressed && { backgroundColor: colors.raised }]}
              >
                <View style={styles.label}>
                  {option.badges?.length ? (
                    <View style={styles.badges}>
                      {option.badges.map((badge) => (
                        <Text key={badge.label} style={[styles.badge, badgeTones[badge.tone]]}>{badge.label}</Text>
                      ))}
                    </View>
                  ) : null}
                  <Text style={text.label} numberOfLines={2}>{option.label}</Text>
                  {option.note ? <Text style={text.body}>{option.note}</Text> : null}
                </View>
                {option.selected ? <Icon name="checkmark" size={22} color={colors.red} /> : null}
              </Pressable>
            ))}
          </ScrollView>
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const badgeTones = StyleSheet.create({
  ready: { color: '#B9EDC5' },
  download: { color: '#FDE68A' },
  cast: { color: '#7DD3FC' },
  warning: { color: '#FCD34D' },
});

function formatSize(bytes: number) {
  if (!bytes) return null;
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

export function sourceSummary(source: StreamSource) {
  return [
    source.quality === 'unknown' ? 'Original quality' : source.quality.toUpperCase(),
    source.videoCodec === 'unknown' ? null : source.videoCodec.toUpperCase(),
    source.audioCodec === 'unknown' ? null : source.audioCodec.toUpperCase(),
    formatSize(source.sizeBytes),
    !source.cached && source.seeders > 0 ? `${source.seeders} seeds` : null,
  ].filter(Boolean).join(' · ');
}

export function sourceBadges(source: StreamSource, captureWarning: boolean, castable: boolean): Badge[] {
  return [
    source.cached ? { label: 'Ready to play', tone: 'ready' as const } : { label: 'Needs download', tone: 'download' as const },
    ...(castable ? [{ label: 'Castable', tone: 'cast' as const }] : []),
    ...(captureWarning ? [{ label: 'CAM / low quality', tone: 'warning' as const }] : []),
  ];
}

/** Quick filters for the source list, matching the web player's. */
export function sourceFilters(sources: StreamSource[], canCast: (source: StreamSource) => boolean): OptionFilter[] {
  const byId = new Map(sources.map((source) => [source.id, source]));
  const filter = (id: string, label: string, test: (source: StreamSource) => boolean): OptionFilter => ({
    id, label, matches: (optionId) => { const source = byId.get(optionId); return Boolean(source && test(source)); },
  });
  return [
    filter('ready', 'Ready', (source) => source.cached),
    filter('castable', 'Castable', canCast),
    filter('2160p', '4K', (source) => source.quality === '2160p'),
    filter('1080p', '1080p', (source) => source.quality === '1080p'),
    filter('720p', '720p', (source) => source.quality === '720p'),
    filter('sd', 'SD', (source) => source.quality === '480p'),
  ];
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: '#000000AD', justifyContent: 'flex-end', paddingHorizontal: 14 },
  sheet: { width: '100%', maxWidth: 640, maxHeight: '86%', alignSelf: 'center', backgroundColor: colors.panel, borderRadius: 19, marginBottom: 8, position: 'relative', zIndex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 12, paddingLeft: 17 },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 16, marginBottom: 10, paddingHorizontal: 10, borderWidth: 1, borderColor: colors.border, borderRadius: 10 },
  searchInput: { flex: 1, minHeight: 44, fontSize: 16, color: colors.white },
  noOptions: { color: colors.muted, paddingHorizontal: 16, paddingBottom: 14 },
  filterRow: { flexGrow: 0, flexShrink: 0 },
  filters: { gap: 8, paddingHorizontal: 17, paddingBottom: 10, alignItems: 'center' },
  chip: { minHeight: 34, paddingHorizontal: 14, borderRadius: 17, borderWidth: 1, borderColor: colors.border, justifyContent: 'center' },
  chipSelected: { backgroundColor: colors.white, borderColor: colors.white },
  chipLabel: { color: colors.white, fontSize: 13, fontWeight: '600' },
  chipLabelSelected: { color: colors.background },
  option: { flexDirection: 'row', alignItems: 'center', gap: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingVertical: 12, paddingHorizontal: 17, minHeight: 53 },
  label: { flex: 1, gap: 3 },
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  badge: { fontSize: 12, fontWeight: '700' },
});
