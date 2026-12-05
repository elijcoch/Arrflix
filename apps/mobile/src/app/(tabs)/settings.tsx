import {
  PREFERENCE_LANGUAGES, QUALITY_TIERS, type PairingCodeResponse, type PlaybackPreferences, type QualityTier, type SubtitleMode,
} from '@arrflix/shared';
import Constants from 'expo-constants';
import { useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { PlayerOptions } from '../../components/PlayerOptions';
import { ProfileAvatar } from '../../components/ProfileAvatar';
import { Button, Icon, Screen, colors, tap, text } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useArrflix, useSession } from '../../lib/session';

const SUBTITLE_MODES: Array<{ id: SubtitleMode; label: string; note: string }> = [
  { id: 'off', label: 'Off', note: 'Never turn subtitles on automatically' },
  { id: 'foreign', label: 'Foreign audio only', note: 'When the audio isn’t in your language' },
  { id: 'always', label: 'Always', note: 'Whenever matching subtitles exist' },
];
const QUALITY_LABELS: Record<QualityTier, string> = { '2160p': '4K', '1080p': '1080p', '720p': '720p', '480p': 'SD' };

type Picker = 'audio' | 'subtitleLanguage' | 'subtitleMode' | 'quality' | null;

export default function SettingsScreen() {
  const { profile, server, signOut, setProfile, updateProfile } = useSession();
  const api = useArrflix();
  const [editingPin, setEditingPin] = useState(false);
  const [currentPin, setCurrentPin] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [picker, setPicker] = useState<Picker>(null);
  const [savingPreferences, setSavingPreferences] = useState(false);
  const [preferenceError, setPreferenceError] = useState('');
  const [pairing, setPairing] = useState<PairingCodeResponse | null>(null);
  const [pairingError, setPairingError] = useState('');
  if (!profile) return null;
  const { id, has_pin: locked, preferences } = profile;

  async function savePin(next: string | null) {
    setBusy(true);
    setError('');
    try {
      await api.updatePin(id, { pin: next, ...(locked ? { currentPin } : {}) });
      // Changing the PIN invalidates the old unlock token.
      setProfile(null);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function savePreferences(change: Partial<PlaybackPreferences>) {
    setSavingPreferences(true);
    setPreferenceError('');
    try {
      const { profile: updated } = await api.updatePreferences(id, change);
      updateProfile(updated);
    } catch (failure) {
      setPreferenceError(errorMessage(failure));
    } finally {
      setSavingPreferences(false);
    }
  }

  async function linkDevice() {
    setPairingError('');
    try {
      setPairing(await api.linkDevice());
    } catch (failure) {
      setPairingError(errorMessage(failure));
    }
  }

  const languageName = (code?: string) => (code ? PREFERENCE_LANGUAGES[code] ?? code.toUpperCase() : 'None');
  const languageOptions = (current: string | undefined, apply: (code: string) => Partial<PlaybackPreferences>) =>
    Object.entries(PREFERENCE_LANGUAGES).map(([code, name]) => ({
      id: code, label: name, selected: code === current, onPress: () => void savePreferences(apply(code)),
    }));
  // The chosen language moves to the front of the list; the rest keep their order as fallbacks.
  const promote = (list: string[], code: string) => [code, ...list.filter((item) => item !== code)].slice(0, 5);

  return (
    <Screen>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        <Text style={text.title} accessibilityRole="header">Profile</Text>
        <View style={styles.summary}>
          <ProfileAvatar profile={profile} size={66} />
          <View style={styles.flex}>
            <Text style={text.heading}>{profile.name}</Text>
            {profile.isKids ? <Text style={text.body}>Kids profile</Text> : null}
          </View>
        </View>
        <Button label="Switch profile" icon="people-outline" onPress={() => setProfile(null)} />

        <Text style={[text.heading, styles.section]} accessibilityRole="header">Playback</Text>
        <View style={styles.group}>
          <Row icon="musical-notes-outline" label="Audio language" value={languageName(preferences.audioLanguages[0])} onPress={() => setPicker('audio')} />
          <Row icon="text-outline" label="Subtitles" value={SUBTITLE_MODES.find((mode) => mode.id === preferences.subtitleMode)?.label ?? 'Off'} onPress={() => setPicker('subtitleMode')} />
          <Row icon="language-outline" label="Subtitle language" value={languageName(preferences.subtitleLanguages[0])} onPress={() => setPicker('subtitleLanguage')} />
          <Row icon="sparkles-outline" label="Preferred quality" value={QUALITY_LABELS[preferences.preferredQuality]} onPress={() => setPicker('quality')} />
          <Row
            icon="volume-medium-outline" label="Reduce loud sounds" value={preferences.dynamicRangeCompression ? 'On' : 'Off'}
            onPress={() => void savePreferences({ dynamicRangeCompression: !preferences.dynamicRangeCompression })} last
          />
        </View>
        {savingPreferences ? <Text style={text.body}>Saving…</Text> : null}
        {preferenceError ? <Text style={text.error} accessibilityRole="alert">{preferenceError}</Text> : null}

        <Text style={[text.heading, styles.section]} accessibilityRole="header">Security</Text>
        {editingPin ? (
          <View style={styles.editor}>
            <Text style={text.heading}>Profile PIN</Text>
            {locked ? <TextInput
              accessibilityLabel="Current PIN"
              placeholder="Current PIN"
              placeholderTextColor={colors.muted}
              value={currentPin}
              onChangeText={(value) => setCurrentPin(value.replace(/\D/g, ''))}
              keyboardType="number-pad"
              secureTextEntry
              maxLength={4}
              editable={!busy}
              style={styles.input}
            /> : null}
            <TextInput
              accessibilityLabel="New PIN"
              placeholder="New four-digit PIN"
              placeholderTextColor={colors.muted}
              value={pin}
              onChangeText={(value) => setPin(value.replace(/\D/g, ''))}
              keyboardType="number-pad"
              secureTextEntry
              maxLength={4}
              editable={!busy}
              style={styles.input}
            />
            {error ? <Text style={text.error} accessibilityRole="alert">{error}</Text> : null}
            <Button label="Save PIN" variant="light" onPress={() => void savePin(pin)} disabled={busy || pin.length !== 4 || (locked && currentPin.length !== 4)} />
            {locked ? <Button label="Remove PIN" onPress={() => void savePin(null)} disabled={busy || currentPin.length !== 4} /> : null}
            <Button label="Cancel" disabled={busy} onPress={() => {
              setEditingPin(false);
              setCurrentPin('');
              setPin('');
              setError('');
            }} />
          </View>
        ) : <Button label={locked ? 'Manage profile PIN' : 'Set profile PIN'} icon="lock-closed-outline" onPress={() => setEditingPin(true)} />}

        {pairing ? (
          <View style={styles.editor}>
            <Text style={text.heading}>Link a device</Text>
            <Text style={text.body}>On the other device, choose Device code when signing in and enter:</Text>
            <Text selectable style={styles.code} accessibilityLabel={`Device code ${pairing.code.split('').join(' ')}`}>{pairing.code}</Text>
            <Text style={text.body}>Expires at {new Date(pairing.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</Text>
            <Button label="Done" onPress={() => setPairing(null)} />
          </View>
        ) : <Button label="Link a device" icon="phone-portrait-outline" onPress={() => void linkDevice()} />}
        {pairingError ? <Text style={text.error} accessibilityRole="alert">{pairingError}</Text> : null}

        <Button label="Sign out" icon="log-out-outline" onPress={() => Alert.alert(
          'Sign out of Arrflix?', undefined,
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Sign out', style: 'destructive', onPress: () => void signOut().catch((failure) => Alert.alert('Sign out', errorMessage(failure))) },
          ],
        )} />
        <Text style={styles.about}>
          {server ? `${new URL(server).host} · ` : ''}Arrflix {Constants.expoConfig?.version ?? ''}
        </Text>
      </ScrollView>

      {picker === 'audio' ? (
        <PlayerOptions
          title="Audio language"
          close={() => setPicker(null)}
          options={languageOptions(preferences.audioLanguages[0], (code) => ({ audioLanguages: promote(preferences.audioLanguages, code) }))}
        />
      ) : null}
      {picker === 'subtitleLanguage' ? (
        <PlayerOptions
          title="Subtitle language"
          close={() => setPicker(null)}
          options={languageOptions(preferences.subtitleLanguages[0], (code) => ({ subtitleLanguages: promote(preferences.subtitleLanguages, code) }))}
        />
      ) : null}
      {picker === 'subtitleMode' ? (
        <PlayerOptions
          title="Subtitles"
          close={() => setPicker(null)}
          options={SUBTITLE_MODES.map((mode) => ({
            id: mode.id, label: mode.label, note: mode.note, selected: mode.id === preferences.subtitleMode,
            onPress: () => void savePreferences({ subtitleMode: mode.id }),
          }))}
        />
      ) : null}
      {picker === 'quality' ? (
        <PlayerOptions
          title="Preferred quality"
          close={() => setPicker(null)}
          options={QUALITY_TIERS.map((tier) => ({
            id: tier, label: QUALITY_LABELS[tier], selected: tier === preferences.preferredQuality,
            note: tier === '2160p' ? 'Uses the most data; needs a fast connection' : undefined,
            onPress: () => void savePreferences({ preferredQuality: tier }),
          }))}
        />
      ) : null}
    </Screen>
  );
}

function Row({ icon, label, value, onPress, last }: {
  icon: React.ComponentProps<typeof Icon>['name']; label: string; value: string; onPress(): void; last?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${value}`}
      onPress={() => { tap(); onPress(); }}
      style={({ pressed }) => [styles.row, !last && styles.rowDivider, pressed && { backgroundColor: colors.raised }]}
    >
      <Icon name={icon} size={20} color={colors.muted} />
      <Text style={[text.label, styles.flex]}>{label}</Text>
      <Text style={text.body}>{value}</Text>
      <Icon name="chevron-forward" size={18} color={colors.muted} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  content: { gap: 12, padding: 20, paddingBottom: 40 },
  flex: { flex: 1 },
  summary: { flexDirection: 'row', alignItems: 'center', gap: 15, paddingVertical: 14 },
  section: { marginTop: 14 },
  group: { backgroundColor: colors.panel, borderRadius: 14, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 54, paddingHorizontal: 14 },
  rowDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  editor: { padding: 16, borderRadius: 14, backgroundColor: colors.panel, gap: 10 },
  input: { minHeight: 46, backgroundColor: colors.raised, color: colors.white, paddingHorizontal: 12, borderRadius: 9, fontSize: 16 },
  code: { color: colors.white, fontSize: 32, fontWeight: '800', letterSpacing: 6, textAlign: 'center', paddingVertical: 6 },
  about: { color: colors.muted, fontSize: 12, textAlign: 'center', marginTop: 16 },
});
