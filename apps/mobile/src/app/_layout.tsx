import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { Loading, colors } from '../components/ui';
import { SessionProvider, useSession } from '../lib/session';

function Routes() {
  const { ready, signedIn, profile } = useSession();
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
