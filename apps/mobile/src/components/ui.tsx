import Ionicons from '@expo/vector-icons/Ionicons';
import * as Haptics from 'expo-haptics';
import type { ComponentProps, ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

export const colors = {
  background: '#141414',
  panel: '#181818',
  raised: '#272727',
  red: '#E50914',
  white: '#FFFFFF',
  muted: '#B5B5B5',
  border: '#393939',
};

export const Icon = Ionicons;
export type IconName = ComponentProps<typeof Icon>['name'];

const SCRIM_STOPS: Array<[number, number]> = [
  [1, 0], [0.987, 8.1], [0.951, 15.5], [0.896, 22.5], [0.825, 29], [0.741, 35.3], [0.648, 41.2], [0.55, 47.1],
  [0.45, 52.9], [0.352, 58.8], [0.259, 64.7], [0.175, 71], [0.104, 77.5], [0.049, 84.5], [0.013, 91.9], [0, 100],
];

/**
 * An eased fade (16 stops on an ease-in-out curve) for `backgroundImage`: a two-stop gradient
 * shows bands and a hard edge where it ends; this melts into the picture behind it.
 */
export function easedScrim(direction: 'to bottom' | 'to top', alpha = 0.9, rgb = '0, 0, 0'): string {
  const stops = SCRIM_STOPS.map(([a, at]) => `rgba(${rgb}, ${Math.round(alpha * a * 1000) / 1000}) ${at}%`).join(', ');
  return `linear-gradient(${direction}, ${stops})`;
}

export function tap() {
  void Haptics.selectionAsync().catch(() => {});
}

export function Screen({ children }: { children: ReactNode }) {
  return <SafeAreaView edges={['top', 'left', 'right']} style={styles.screen}>{children}</SafeAreaView>;
}

export function Button({
  label, icon, onPress, variant = 'secondary', disabled, style,
}: {
  label: string;
  icon?: IconName;
  onPress: () => void;
  variant?: 'primary' | 'secondary' | 'light';
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const foreground = variant === 'light' ? colors.background : colors.white;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={() => { tap(); onPress(); }}
      style={({ pressed }) => [
        styles.button, styles[variant], style, (pressed || disabled) && styles.dim,
      ]}
    >
      {icon ? <Icon accessibilityElementsHidden name={icon} size={21} color={foreground} /> : null}
      <Text style={[styles.buttonLabel, { color: foreground }]}>{label}</Text>
    </Pressable>
  );
}

export function IconButton({ icon, label, onPress, disabled = false }: {
  icon: IconName; label: string; onPress(): void; disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={() => { tap(); onPress(); }}
      style={({ pressed }) => [styles.iconButton, (pressed || disabled) && styles.dim]}
    >
      <Icon name={icon} size={23} color={colors.white} />
    </Pressable>
  );
}

export function Empty({ title, message, action }: { title: string; message?: string; action?: () => void }) {
  return (
    <View style={styles.empty}>
      <Text style={styles.emptyTitle} accessibilityRole="header">{title}</Text>
      {message ? <Text style={styles.emptyMessage}>{message}</Text> : null}
      {action ? <Button label="Try again" onPress={action} /> : null}
    </View>
  );
}

export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <View style={[styles.empty, { flex: 1 }]} accessibilityLabel={label} accessibilityRole="progressbar">
      <ActivityIndicator color={colors.white} />
    </View>
  );
}

export function Progress({ value }: { value: number }) {
  const fraction = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityValue={{ min: 0, max: 100, now: Math.round(fraction * 100) }}
      style={styles.progress}
    >
      <View style={[styles.fill, { width: `${fraction * 100}%` }]} />
    </View>
  );
}

export const text = StyleSheet.create({
  title: { color: colors.white, fontSize: 32, fontWeight: '800', letterSpacing: -0.8 },
  heading: { color: colors.white, fontSize: 21, fontWeight: '700' },
  label: { color: colors.white, fontSize: 16, fontWeight: '600' },
  body: { color: colors.muted, fontSize: 15, lineHeight: 22 },
  error: { color: '#FF9CA2', fontSize: 14, lineHeight: 20 },
});

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  button: { borderRadius: 10, minHeight: 47, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 8, paddingHorizontal: 15, paddingVertical: 10 },
  buttonLabel: { fontWeight: '700', fontSize: 15, textAlign: 'center' },
  primary: { backgroundColor: colors.red },
  secondary: { backgroundColor: colors.raised },
  light: { backgroundColor: colors.white },
  dim: { opacity: 0.65 },
  iconButton: { backgroundColor: '#242424E6', borderRadius: 24, alignItems: 'center', justifyContent: 'center', width: 46, height: 46 },
  empty: { alignItems: 'center', justifyContent: 'center', padding: 28, gap: 12 },
  emptyTitle: { color: colors.white, fontWeight: '700', fontSize: 19, textAlign: 'center' },
  emptyMessage: { color: colors.muted, fontSize: 15, lineHeight: 22, textAlign: 'center' },
  progress: { backgroundColor: '#FFFFFF3D', height: 4, borderRadius: 3, overflow: 'hidden' },
  fill: { height: '100%', backgroundColor: colors.red },
});
