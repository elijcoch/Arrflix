import type { Profile } from '@arrflix/shared';
import { Image, type ImageSource } from 'expo-image';
import { StyleSheet, Text, View } from 'react-native';
import { colors } from './ui';

const avatars: Record<string, number> = {
  '/avatars/amber.svg': require('../../../web/public/avatars/amber.svg'),
  '/avatars/cobalt.svg': require('../../../web/public/avatars/cobalt.svg'),
  '/avatars/crimson.svg': require('../../../web/public/avatars/crimson.svg'),
  '/avatars/emerald.svg': require('../../../web/public/avatars/emerald.svg'),
  '/avatars/kids.svg': require('../../../web/public/avatars/kids.svg'),
  '/avatars/violet.svg': require('../../../web/public/avatars/violet.svg'),
};

export function ProfileAvatar({ profile, size = 88 }: { profile: Profile; size?: number }) {
  const local = avatars[profile.avatarUrl];
  const source: ImageSource | number | undefined = local ?? (
    /^data:image\/(png|jpeg|webp);base64,/.test(profile.avatarUrl) || profile.avatarUrl.startsWith('https://')
      ? { uri: profile.avatarUrl } : undefined
  );
  return (
    <View style={[styles.avatar, { width: size, height: size, borderRadius: size / 5 }]}>
      <Text style={[styles.initial, { fontSize: size * 0.44 }]}>{profile.name.slice(0, 1).toUpperCase()}</Text>
      {source ? <Image accessible={false} source={source} style={StyleSheet.absoluteFill} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  avatar: { alignItems: 'center', justifyContent: 'center', backgroundColor: colors.raised, overflow: 'hidden' },
  initial: { color: colors.white, fontWeight: '700' },
});
