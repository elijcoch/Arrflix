import { Stack, useRouter, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { Loading, colors } from '../components/ui';
import { SessionProvider, useSession } from '../lib/session';

function Routes() {
  const { ready, signedIn, profile } = useSession();
  const router = useRouter();
  const segments = useSegments();
  // Choosing a profile unlocks the app, but the address stays on the sign-in/profile screen
  // (now protected), which doesn't match a route. Move to Home once a profile is active.
  const inApp = segments[0] === '(tabs)' || segments[0] === 'title' || segments[0] === 'player';
  useEffect(() => {
    if (ready && signedIn && profile && !inApp) router.replace('/home');
  }, [inApp, profile, ready, router, signedIn]);
  return (
    <>
      <StatusBar style="light" />
      {!ready ? <Loading label="Opening Arrflix" /> : (
        <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.background } }}>
          <Stack.Protected guard={!signedIn}>
            <Stack.Screen name="index" />
          </Stack.Protected>
          <Stack.Protected guard={signedIn && !profile}>
            <Stack.Screen name="profiles" />
          </Stack.Protected>
          <Stack.Protected guard={signedIn && !!profile}>
            <Stack.Screen name="(tabs)" />
            <Stack.Screen name="title/[type]/[id]" options={{ presentation: 'modal' }} />
            <Stack.Screen name="player/[type]/[id]" options={{ presentation: 'fullScreenModal', gestureEnabled: false, animation: 'none' }} />
          </Stack.Protected>
        </Stack>
      )}
    </>
  );
}

export default function RootLayout() {
  return <SessionProvider><Routes /></SessionProvider>;
}
