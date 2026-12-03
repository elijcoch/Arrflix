import { useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { ProfileAvatar } from '../../components/ProfileAvatar';
import { Button, Screen, colors, text } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useArrflix, useSession } from '../../lib/session';

export default function SettingsScreen() {
  const { profile, signOut, setProfile } = useSession();
  const api = useArrflix();
  const [editing, setEditing] = useState(false);
  const [currentPin, setCurrentPin] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!profile) return null;
  const { id, has_pin: locked } = profile;

  async function save(next: string | null) {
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

  return (
    <Screen>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        <Text style={text.title} accessibilityRole="header">Profile</Text>
        <View style={styles.summary}>
          <ProfileAvatar profile={profile} size={66} />
          <View>
            <Text style={text.heading}>{profile.name}</Text>
            {profile.isKids ? <Text style={text.body}>Kids profile</Text> : null}
          </View>
        </View>
        <Button label="Switch profile" icon="people-outline" onPress={() => setProfile(null)} />
        {editing ? (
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
            <Button label="Save PIN" variant="light" onPress={() => void save(pin)} disabled={busy || pin.length !== 4 || (locked && currentPin.length !== 4)} />
            {locked ? <Button label="Remove PIN" onPress={() => void save(null)} disabled={busy || currentPin.length !== 4} /> : null}
            <Button label="Cancel" disabled={busy} onPress={() => {
              setEditing(false);
              setCurrentPin('');
              setPin('');
              setError('');
            }} />
          </View>
        ) : <Button label={locked ? 'Manage profile PIN' : 'Set profile PIN'} icon="lock-closed-outline" onPress={() => setEditing(true)} />}
        <Button label="Sign out" icon="log-out-outline" onPress={() => Alert.alert(
          'Sign out of Arrflix?', undefined,
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Sign out', style: 'destructive', onPress: () => void signOut().catch((failure) => Alert.alert('Sign out', errorMessage(failure))) },
          ],
        )} />
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { gap: 12, padding: 20, paddingBottom: 40 },
  summary: { flexDirection: 'row', alignItems: 'center', gap: 15, paddingVertical: 14 },
  editor: { padding: 16, borderRadius: 14, backgroundColor: colors.panel, gap: 10 },
  input: { minHeight: 46, backgroundColor: colors.raised, color: colors.white, paddingHorizontal: 12, borderRadius: 9, fontSize: 16 },
});
