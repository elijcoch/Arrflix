import { Stack, useRouter, useSegments, type ErrorBoundaryProps } from 'expo-router';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { Button, Loading, colors, text } from '../components/ui';
import { installCrashReporter, takeLastError } from '../lib/crashReport';
import { SessionProvider, useSession } from '../lib/session';

installCrashReporter();

function Routes() {
  const { ready, signedIn, profile } = useSession();
  const router = useRouter();
  const segments = useSegments();
  // Choosing a profile unlocks the app, but the address stays on the sign-in/profile screen
  // (now protected), which doesn't match a route. Move to Home once a profile is active.
  // If the app closed on an error last time, say what it was (helps report crashes).
  useEffect(() => {
    void takeLastError().then((last) => {
      if (last) Alert.alert('Arrflix closed unexpectedly', `Last time, Arrflix hit this error:\n\n${last.message}`);
    });
  }, []);
  const inApp = segments[0] === '(tabs)' || segments[0] === 'title' || segments[0] === 'player';
  useEffect(() => {
    if (!ready || !signedIn || !profile || inApp) return;
    // Let the protected screens swap first; navigating in the same frame can race the stack update.
    const timer = setTimeout(() => {
      try {
        router.replace('/home');
      } catch {
        // The stack already moved to Home on its own.
      }
    }, 0);
    return () => clearTimeout(timer);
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

/**
 * Shown instead of closing the app when a screen hits an unexpected error, with the message so it
 * can be reported.
 */
export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  return (
    <View style={errorStyles.screen}>
      <ScrollView contentContainerStyle={errorStyles.content}>
        <Text style={text.title} accessibilityRole="header">Something went wrong</Text>
        <Text style={text.body}>Arrflix hit an unexpected error. Try again, and if it keeps happening, send this message to whoever runs your server:</Text>
        <Text selectable style={errorStyles.message}>{error.message || String(error)}</Text>
        <Button label="Try again" variant="light" onPress={() => void retry()} />
      </ScrollView>
    </View>
  );
}

const errorStyles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  content: { flexGrow: 1, justifyContent: 'center', padding: 24, gap: 14 },
  message: { color: colors.muted, fontFamily: 'monospace', fontSize: 13, backgroundColor: colors.panel, padding: 12, borderRadius: 8 },
});
