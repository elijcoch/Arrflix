import type { Profile } from '@arrflix/shared';
import { useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { PinModal } from '../components/PinModal';
import { ProfileAvatar } from '../components/ProfileAvatar';
import { Button, Empty, Icon, Loading, Screen, colors, tap, text } from '../components/ui';
import { errorMessage } from '../lib/api';
import { useArrflix, useSession } from '../lib/session';
import { useResource } from '../lib/useResource';

/** Long enough for the PIN dialog's fade-out to finish. */
const DIALOG_CLOSE_MS = 350;

export default function ProfilesScreen() {
  const api = useArrflix();
  const { setProfile, signOut } = useSession();
  const { data, error, refresh } = useResource(api.profiles);
  const [locked, setLocked] = useState<Profile>();

  return (
    <Screen>
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <Text style={text.title} accessibilityRole="header">Who’s watching?</Text>
        {error ? <Empty title="Couldn’t load profiles" message={error} action={refresh} /> : !data ? <Loading label="Loading profiles" /> : (
          <View style={styles.grid}>
            {data.profiles.length === 0 ? <Text style={text.body}>Create a profile in Arrflix on the web, then try again.</Text> : null}
            {data.profiles.map((profile) => (
              <Pressable
                key={profile.id}
                accessibilityRole="button"
                accessibilityLabel={`${profile.name}${profile.has_pin ? ', PIN required' : ''}`}
                style={({ pressed }) => [styles.profile, pressed && { opacity: 0.65 }]}
                onPress={() => {
                  tap();
                  if (profile.has_pin) setLocked(profile);
                  else setProfile(profile);
                }}
              >
                <ProfileAvatar profile={profile} />
                <View style={styles.name}>
                  {profile.has_pin ? <Icon name="lock-closed" size={13} color={colors.muted} /> : null}
                  <Text style={text.label} numberOfLines={1}>{profile.name}</Text>
                </View>
              </Pressable>
            ))}
          </View>
        )}
        {data?.profiles.length === 0 ? <Button label="Refresh profiles" onPress={refresh} /> : null}
        <Button label="Sign out" onPress={() => void signOut().catch((failure) => Alert.alert('Sign out', errorMessage(failure)))} />
      </ScrollView>
      {locked ? (
        <PinModal name={locked.name} close={() => setLocked(undefined)} verify={async (pin) => {
          const { unlockToken } = await api.verifyPin(locked.id, pin);
          const unlocked = locked;
          // Close the PIN dialog first and switch screens once it's gone: on Android, removing this
          // screen while its dialog is still being dismissed can crash the app.
          setLocked(undefined);
          setTimeout(() => setProfile(unlocked, unlockToken), DIALOG_CLOSE_MS);
        }} />
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { flexGrow: 1, justifyContent: 'center', alignItems: 'center', gap: 28, padding: 24, paddingBottom: 54 },
  grid: { width: '100%', maxWidth: 330, flexDirection: 'row', justifyContent: 'center', flexWrap: 'wrap', gap: 20 },
  profile: { width: 92, alignItems: 'center', gap: 8 },
  name: { width: '100%', flexDirection: 'row', gap: 5, justifyContent: 'center', alignItems: 'center' },
});
