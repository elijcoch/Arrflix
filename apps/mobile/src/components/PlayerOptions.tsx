import { isCastable, type StreamSource } from '@arrflix/shared';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Icon, IconButton, colors, tap, text } from './ui';

type Option = { id: string; label: string; note?: string; selected?: boolean; onPress(): void };

export function PlayerOptions({ title, options, close }: { title: string; options: Option[]; close(): void }) {
  return (
    <Modal
      visible transparent animationType="fade"
      supportedOrientations={['portrait', 'landscape']}
      onRequestClose={close}
    >
      <SafeAreaView style={styles.backdrop}>
        <View style={styles.sheet} accessibilityViewIsModal>
          <View style={styles.header}>
            <Text style={text.heading} accessibilityRole="header">{title}</Text>
            <IconButton icon="close" label={`Close ${title}`} onPress={close} />
          </View>
          <ScrollView showsVerticalScrollIndicator={false}>
            {options.map((option) => (
              <Pressable
                key={option.id}
                accessibilityRole="button"
                accessibilityState={{ selected: option.selected }}
                onPress={() => { tap(); option.onPress(); close(); }}
                style={({ pressed }) => [styles.option, pressed && { backgroundColor: colors.raised }]}
              >
                <View style={styles.label}>
                  <Text style={text.label}>{option.label}</Text>
                  {option.note ? <Text style={text.body}>{option.note}</Text> : null}
                </View>
                {option.selected ? <Icon name="checkmark" size={22} color={colors.white} /> : null}
              </Pressable>
            ))}
          </ScrollView>
        </View>
      </SafeAreaView>
    </Modal>
  );
}

export function sourceSummary(source: StreamSource) {
  return [
    source.quality === 'unknown' ? 'Unknown quality' : source.quality,
    source.videoCodec === 'unknown' ? null : source.videoCodec.toUpperCase(),
    source.cached ? 'Ready' : 'Download required',
    isCastable(source) ? 'Castable' : null,
  ].filter(Boolean).join(' · ');
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: '#000000AD', justifyContent: 'flex-end', paddingHorizontal: 14 },
  sheet: { width: '100%', maxWidth: 640, maxHeight: '86%', alignSelf: 'center', backgroundColor: colors.panel, borderRadius: 19 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 12, paddingLeft: 17 },
  option: { flexDirection: 'row', alignItems: 'center', gap: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingVertical: 12, paddingHorizontal: 17, minHeight: 53 },
  label: { flex: 1, gap: 3 },
});
