import { Stack, type ErrorBoundaryProps } from 'expo-router';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { Button, Loading, colors, text } from '../components/ui';
import { installCrashReporter, takeLastError } from '../lib/crashReport';
import { SessionProvider, useSession } from '../lib/session';

installCrashReporter();

function Routes() {
  const { ready, signedIn, profile } = useSession();
  // If the app closed on an error last time, say what it was (helps report crashes).
  useEffect(() => {
    void takeLastError().then((last) => {
      if (last) Alert.alert('Arrflix closed unexpectedly', `Last time, Arrflix hit this error:\n\n${last.message}`);
    });
  }, []);
  return (
    <>
      <StatusBar style="light" />
      {!ready ? <Loading label="Opening Arrflix" /> : (
        <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.background } }}>
          {/* The start screen is always reachable: it redirects to sign-in, profiles or Home. */}
          <Stack.Screen name="index" />
          <Stack.Protected guard={!signedIn}>
            <Stack.Screen name="sign-in" />
          </Stack.Protected>
          <Stack.Protected guard={signedIn && !profile}>
            <Stack.Screen name="profiles" />
          </Stack.Protected>
          <Stack.Protected guard={signedIn && !!profile}>
            <Stack.Screen name="(tabs)" />
            <Stack.Screen name="title/[type]/[id]" options={{ presentation: 'modal' }} />
            <Stack.Screen name="player/[type]/[id]" options={{ presentation: 'fullScreenModal', gestureEnabled: false, animation: 'none' }} />
            <Stack.Screen name="live/[id]" options={{ presentation: 'fullScreenModal', gestureEnabled: false, animation: 'none' }} />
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
        {error.stack ? (
          <Text selectable style={errorStyles.stack}>
            {error.stack.split('\n').slice(0, 14).map((line) => line.trim().replace(/\(?(address at )?[^()]*\/([^/()]+)\)?$/, '($2)')).join('\n')}
          </Text>
        ) : null}
        <Button label="Try again" variant="light" onPress={() => void retry()} />
      </ScrollView>
    </View>
  );
}

const errorStyles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  content: { flexGrow: 1, justifyContent: 'center', padding: 24, gap: 14 },
  message: { color: colors.muted, fontFamily: 'monospace', fontSize: 13, backgroundColor: colors.panel, padding: 12, borderRadius: 8 },
  stack: { color: colors.muted, fontFamily: 'monospace', fontSize: 10, lineHeight: 14 },
});
