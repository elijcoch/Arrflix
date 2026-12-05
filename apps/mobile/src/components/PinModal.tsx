import * as Haptics from 'expo-haptics';
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { Button, Icon, colors, tap, text } from './ui';
import { errorMessage } from '../lib/api';

export function PinModal({ name, verify, close }: { name: string; verify(pin: string): Promise<void>; close(): void }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const current = useRef('');
  const checking = useRef(false);
  const shake = useRef(new Animated.Value(0)).current;
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  async function digit(value: string) {
    if (checking.current) return;
    tap();
    const next = value === 'delete' ? current.current.slice(0, -1) : current.current + value;
    current.current = next;
    setPin(next);
    setError('');
    if (next.length !== 4) return;
    checking.current = true;
    setBusy(true);
    try {
      await verify(next);
      return;
    } catch (failure) {
      if (!mounted.current) return;
      current.current = '';
      setPin('');
      setError(errorMessage(failure));
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
      if (!await AccessibilityInfo.isReduceMotionEnabled()) {
        Animated.sequence([10, -10, 7, -7, 0].map((toValue) =>
          Animated.timing(shake, { toValue, duration: 45, useNativeDriver: true }),
        )).start();
      }
    } finally {
      checking.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => { if (!busy) close(); }}>
      <View style={styles.backdrop}>
        <View style={styles.panel} accessibilityViewIsModal>
          <Text style={text.heading} accessibilityRole="header">Unlock {name}</Text>
          <Text style={text.body}>Enter this profile’s four-digit PIN.</Text>
          <Animated.View
            accessible
            accessibilityLabel={`${pin.length} of 4 digits entered`}
            style={[styles.dots, { transform: [{ translateX: shake }] }]}
          >
            {[0, 1, 2, 3].map((index) => <View key={index} style={[styles.dot, index < pin.length && styles.filled]} />)}
          </Animated.View>
          {error ? <Text accessibilityRole="alert" style={text.error}>{error}</Text> : null}
          <View style={styles.keys}>
            {['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'delete'].map((value) => value ? (
              <Pressable
                key={value}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel={value === 'delete' ? 'Delete last digit' : value}
                onPress={() => void digit(value)}
                style={({ pressed }) => [styles.key, pressed && styles.pressed]}
              >
                {value === 'delete' ? <Icon name="backspace-outline" size={23} color={colors.white} /> : <Text style={text.heading}>{value}</Text>}
              </Pressable>
            ) : <View key="spacer" style={styles.keySpacer} />)}
          </View>
          <Button label={busy ? 'Unlocking…' : 'Cancel'} disabled={busy} onPress={close} />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: '#000000B5', justifyContent: 'center', padding: 22 },
  panel: { backgroundColor: colors.panel, alignSelf: 'center', width: '100%', maxWidth: 350, padding: 24, borderRadius: 24, gap: 12 },
  dots: { flexDirection: 'row', justifyContent: 'center', gap: 18, paddingVertical: 12 },
  dot: { width: 13, height: 13, borderRadius: 7, borderColor: colors.muted, borderWidth: 1 },
  filled: { backgroundColor: colors.white, borderColor: colors.white },
  keys: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 9 },
  key: { width: '30%', height: 49, borderRadius: 15, backgroundColor: colors.raised, alignItems: 'center', justifyContent: 'center' },
  keySpacer: { width: '30%' },
  pressed: { opacity: 0.6 },
});
