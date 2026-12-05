import * as SecureStore from 'expo-secure-store';
import { Alert } from 'react-native';

const LAST_ERROR_KEY = 'arrflix.lastError.v1';

type Handler = (error: unknown, isFatal?: boolean) => void;
type ErrorUtilsShape = { getGlobalHandler(): Handler; setGlobalHandler(handler: Handler): void };

function describe(error: unknown) {
  if (error instanceof Error) {
    const where = (error.stack ?? '').split('\n').slice(1, 9).map((line) => line.trim()).join('\n');
    return `${error.name}: ${error.message}${where ? `\n\n${where}` : ''}`.slice(0, 1500);
  }
  return String(error).slice(0, 600);
}

/**
 * In a release build an uncaught JavaScript error closes the app with no explanation. Show it
 * instead, keep the app open, and remember it so the next launch can report what happened.
 */
export function installCrashReporter() {
  const utils = (globalThis as { ErrorUtils?: ErrorUtilsShape }).ErrorUtils;
  if (!utils || __DEV__) return;
  const previous = utils.getGlobalHandler();
  let showing = false;
  utils.setGlobalHandler((error, isFatal) => {
    const message = describe(error);
    void SecureStore.setItemAsync(LAST_ERROR_KEY, JSON.stringify({ message, at: new Date().toISOString() })).catch(() => {});
    if (!isFatal) {
      previous(error, isFatal);
      return;
    }
    if (showing) return;
    showing = true;
    Alert.alert('Something went wrong', `Arrflix hit an unexpected error:\n\n${message}`, [
      { text: 'OK', onPress: () => { showing = false; } },
    ]);
  });
}

/** The last error caught by the reporter (once), so it can be shown after a restart. */
export async function takeLastError(): Promise<{ message: string; at: string } | null> {
  try {
    const raw = await SecureStore.getItemAsync(LAST_ERROR_KEY);
    if (!raw) return null;
    await SecureStore.deleteItemAsync(LAST_ERROR_KEY);
    return JSON.parse(raw) as { message: string; at: string };
  } catch {
    return null;
  }
}
