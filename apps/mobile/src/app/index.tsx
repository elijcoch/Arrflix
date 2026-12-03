import type { AuthConfig } from '@arrflix/shared';
import { Image } from 'expo-image';
import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import WebView from 'react-native-webview';
import { Button, Empty, Loading, Screen, colors, text } from '../components/ui';
import {
  ApiError, DEFAULT_SERVER, errorMessage, fetchAuthConfig, isAccessHost, normalizeServer, signInRequest,
} from '../lib/api';
import { accessCookies, useSession } from '../lib/session';

const wordmark = require('../../../web/public/assets/wordmark.png');

type Method = 'email' | 'pair' | 'owner';
type Step =
  | { kind: 'server' }
  | { kind: 'native'; server: string; config: AuthConfig }
  | { kind: 'access'; server: string };

export default function LoginScreen() {
  const [step, setStep] = useState<Step>({ kind: 'server' });
  return (
    <Screen>
      <View style={styles.header}>
        <Image source={wordmark} contentFit="contain" style={styles.logo} accessibilityLabel="Arrflix" />
      </View>
      {step.kind === 'server' ? <ServerStep onReady={setStep} />
        : step.kind === 'native' ? <NativeSignIn server={step.server} config={step.config} onBack={() => setStep({ kind: 'server' })} />
          : <AccessSignIn server={step.server} onBack={() => setStep({ kind: 'server' })} />}
    </Screen>
  );
}

function Field(props: React.ComponentProps<typeof TextInput> & { label: string }) {
  const { label, style, ...input } = props;
  return (
    <View style={styles.field}>
      <Text style={text.label}>{label}</Text>
      <TextInput placeholderTextColor="#777" style={[styles.input, style]} {...input} />
    </View>
  );
}

function ServerStep({ onReady }: { onReady(step: Step): void }) {
  const [address, setAddress] = useState(DEFAULT_SERVER);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const connect = async () => {
    const server = normalizeServer(address);
    if (!server) {
      setError('Enter your Arrflix address, like stream.example.com.');
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const config = await fetchAuthConfig(server);
      onReady(config === 'access' ? { kind: 'access', server } : { kind: 'native', server, config });
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : 'Couldn’t reach that address. Check it and your connection.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView behavior="padding" style={styles.flex}>
      <ScrollView contentContainerStyle={styles.form} keyboardShouldPersistTaps="handled">
        <Text style={text.heading}>Connect to your server</Text>
        <Text style={text.body}>Enter the address you use for Arrflix in a browser.</Text>
        <Field
          label="Server address" value={address} onChangeText={setAddress} placeholder="stream.example.com"
          autoCapitalize="none" autoCorrect={false} keyboardType="url" textContentType="URL" returnKeyType="go"
          onSubmitEditing={() => void connect()}
        />
        {error ? <Text style={text.error} accessibilityRole="alert">{error}</Text> : null}
        <Button label={busy ? 'Connecting…' : 'Continue'} variant="primary" disabled={busy} onPress={() => void connect()} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function NativeSignIn({ server, config, onBack }: { server: string; config: AuthConfig; onBack(): void }) {
  const { signIn } = useSession();
  const methods: Array<{ id: Method; label: string }> = [
    ...(config.emailLogin ? [{ id: 'email' as const, label: 'Email code' }] : []),
    { id: 'pair', label: 'Device code' },
    ...(config.ownerCodeLogin ? [{ id: 'owner' as const, label: 'Owner code' }] : []),
  ];
  const [method, setMethod] = useState<Method>(methods[0]!.id);
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const choose = (next: Method) => {
    setMethod(next);
    setCode('');
    setCodeSent(false);
    setError(undefined);
    setNotice(undefined);
  };

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      if (method === 'email' && !codeSent) {
        await signInRequest(server, 'auth/email/start', { email });
        setCodeSent(true);
        setNotice(`If ${email.trim()} has access, a 6-digit code is on its way.`);
        return;
      }
      const path = method === 'email' ? 'auth/email/verify' : method === 'pair' ? 'auth/pair/verify' : 'auth/owner/verify';
      const token = await signInRequest(server, path, { email: method === 'pair' ? undefined : email, code });
      if (!token) throw new Error('The server didn’t return a session.');
      await signIn({ server, kind: 'session', token });
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView behavior="padding" style={styles.flex}>
      <ScrollView contentContainerStyle={styles.form} keyboardShouldPersistTaps="handled">
        <Text style={text.heading}>Sign in to {config.appName}</Text>
        <Text style={text.body}>{new URL(server).host}</Text>
        {methods.length > 1 ? (
          <View style={styles.tabs} accessibilityRole="tablist">
            {methods.map((entry) => (
              <Pressable
                key={entry.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: method === entry.id }}
                onPress={() => choose(entry.id)}
                style={[styles.tab, method === entry.id && styles.tabActive]}
              >
                <Text style={[styles.tabLabel, method === entry.id && styles.tabLabelActive]}>{entry.label}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        {method !== 'pair' ? (
          <Field
            label="Email" value={email} onChangeText={setEmail} editable={!(method === 'email' && codeSent)}
            autoCapitalize="none" autoCorrect={false} keyboardType="email-address" textContentType="emailAddress"
          />
        ) : (
          <Text style={text.body}>On a signed-in device, open the profile menu and choose “Link a device”.</Text>
        )}
        {method === 'pair' ? (
          <Field label="Device code" value={code} onChangeText={(value) => setCode(value.toUpperCase())} autoCapitalize="characters" autoCorrect={false} maxLength={9} />
        ) : method === 'owner' ? (
          <Field label="Owner sign-in code" value={code} onChangeText={setCode} secureTextEntry autoCapitalize="none" />
        ) : codeSent ? (
          <Field label="6-digit code" value={code} onChangeText={(value) => setCode(value.replace(/[^0-9]/g, ''))} keyboardType="number-pad" textContentType="oneTimeCode" maxLength={6} autoFocus />
        ) : null}

        {notice ? <Text style={text.body}>{notice}</Text> : null}
        {error ? <Text style={text.error} accessibilityRole="alert">{error}</Text> : null}
        <Button
          label={busy ? 'Please wait…' : method === 'email' && !codeSent ? 'Email me a code' : 'Sign in'}
          variant="primary" disabled={busy} onPress={() => void submit()}
        />
        <Button label="Use a different server" onPress={onBack} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

/** Servers behind Cloudflare Access: sign in on the web, then reuse the Access cookie. */
function AccessSignIn({ server, onBack }: { server: string; onBack(): void }) {
  const { signIn } = useSession();
  const host = new URL(server).host;
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string>();
  const location = useRef('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const authenticating = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const inspect = useCallback(async function inspectCookie(url: string, remaining = 3) {
    if (authenticating.current || !alive.current || !url.startsWith(`${server}/`) || url !== location.current) return;
    authenticating.current = true;
    try {
      const token = await accessCookies.readAuthorizationCookie(host);
      if (!alive.current || url !== location.current) return;
      if (token) {
        await signIn({ server, kind: 'access', token });
      } else if (remaining > 0) {
        timer.current = setTimeout(() => void inspectCookie(url, remaining - 1), 300);
      } else {
        setError('Arrflix has not received an Access session. Restart sign-in to request a new email code.');
      }
    } catch (failure) {
      if (alive.current) {
        if (failure instanceof ApiError && failure.status === 401) await accessCookies.clearCookies(host).catch(() => {});
        setError(errorMessage(failure));
      }
    } finally {
      authenticating.current = false;
    }
  }, [host, server, signIn]);

  if (error) {
    return (
      <View style={styles.flex}>
        <Empty title="Couldn’t sign in" message={error} action={() => {
          setError(undefined);
          setAttempt((value) => value + 1);
        }} />
        <View style={styles.form}><Button label="Use a different server" onPress={onBack} /></View>
      </View>
    );
  }

  return (
    <WebView
      key={attempt}
      flex={1}
      source={{ uri: server }}
      style={styles.webview}
      originWhitelist={['https://*']}
      onShouldStartLoadWithRequest={(request) => {
        try {
          const url = new URL(request.url);
          if (request.isTopFrame === false) return url.protocol === 'https:' || url.protocol === 'about:';
          return url.protocol === 'https:' && (url.origin === server || isAccessHost(url.hostname));
        } catch {
          return false;
        }
      }}
      onLoadStart={({ nativeEvent }) => { location.current = nativeEvent.url; }}
      onLoadEnd={({ nativeEvent }) => {
        location.current = nativeEvent.url;
        if (timer.current) clearTimeout(timer.current);
        void inspect(nativeEvent.url);
      }}
      onError={() => setError('The sign-in page couldn’t load. Check your connection and try again.')}
      onContentProcessDidTerminate={() => setAttempt((value) => value + 1)}
      startInLoadingState
      renderLoading={() => <Loading label="Opening sign-in" />}
      showsVerticalScrollIndicator={false}
      showsHorizontalScrollIndicator={false}
    />
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { padding: 20, alignItems: 'center', gap: 10 },
  logo: { width: 130, height: 34 },
  form: { padding: 20, gap: 16 },
  field: { gap: 8 },
  input: {
    backgroundColor: colors.panel, borderColor: colors.border, borderWidth: 1, borderRadius: 10,
    color: colors.white, fontSize: 17, minHeight: 48, paddingHorizontal: 14,
  },
  tabs: { flexDirection: 'row', backgroundColor: '#0B0B0B', borderRadius: 10, padding: 4, gap: 4 },
  tab: { flex: 1, minHeight: 40, alignItems: 'center', justifyContent: 'center', borderRadius: 8 },
  tabActive: { backgroundColor: colors.white },
  tabLabel: { color: colors.muted, fontWeight: '600', fontSize: 14 },
  tabLabelActive: { color: colors.background },
  webview: { backgroundColor: colors.panel },
});
