import type { Profile } from '@arrflix/shared';
import { requireOptionalNativeModule } from 'expo';
import * as SecureStore from 'expo-secure-store';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, makeApi, type ArrflixApi, type Login } from './api';

const LOGIN_KEY = 'arrflix.login.v2';
const keychainOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
type AccessCookies = {
  readAuthorizationCookie(host: string): Promise<string | null>;
  installManifestCookie(host: string, name: string, token: string): Promise<boolean>;
  installLiveCookie?(host: string, name: string, token: string): Promise<boolean>;
  clearCookies(host: string): Promise<void>;
};
/** Native cookie helpers (iOS and Android); a no-op stand-in where the module isn't built in. */
export const accessCookies: AccessCookies = requireOptionalNativeModule<AccessCookies>('ArrflixAccess') ?? {
  readAuthorizationCookie: async () => null,
  installManifestCookie: async () => true,
  clearCookies: async () => {},
};

type ActiveProfile = { profile: Profile; unlockToken: string | null };

function parseLogin(raw: string | null): Login | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Login>;
    return typeof value.server === 'string' && typeof value.token === 'string' && (value.kind === 'access' || value.kind === 'session')
      ? { server: value.server, token: value.token, kind: value.kind }
      : null;
  } catch {
    return null;
  }
}

const Session = createContext<{
  ready: boolean;
  signedIn: boolean;
  server: string | null;
  profile: Profile | null;
  api: ArrflixApi | null;
  signIn(login: Login): Promise<void>;
  signOut(): Promise<void>;
  setProfile(profile: Profile | null, unlockToken?: string | null): void;
  /** Refresh the active profile's details (e.g. after saving preferences), keeping it unlocked. */
  updateProfile(profile: Profile): void;
  prepareManifest(scope?: 'vod' | 'live'): Promise<boolean>;
} | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [login, setLogin] = useState<Login | null>(null);
  const currentLogin = useRef<Login | null>(null);
  const [active, setActive] = useState<ActiveProfile | null>(null);
  const clearJob = useRef<Promise<void> | null>(null);

  const activate = useCallback((value: Login | null) => {
    currentLogin.current = value;
    setLogin(value);
  }, []);

  const signOut = useCallback(() => {
    if (clearJob.current) return clearJob.current;
    const previous = currentLogin.current;
    setReady(false);
    activate(null);
    setActive(null);
    const job = Promise.allSettled([
      // End the server session too (best effort; the token is forgotten either way).
      previous?.kind === 'session' ? makeApi(previous, null).signOut() : Promise.resolve(),
      SecureStore.deleteItemAsync(LOGIN_KEY, keychainOptions),
      previous ? accessCookies.clearCookies(new URL(previous.server).host) : Promise.resolve(),
    ]).then((results) => {
      if (results.slice(1).some((result) => result.status === 'rejected')) {
        throw new Error('Unable to clear the saved session. Try signing out again.');
      }
    }).finally(() => {
      clearJob.current = null;
      setReady(true);
    });
    clearJob.current = job;
    return job;
  }, [activate]);

  useEffect(() => {
    let alive = true;
    SecureStore.getItemAsync(LOGIN_KEY, keychainOptions).then((raw) => {
      const saved = parseLogin(raw);
      if (alive && saved) activate(saved);
    }).catch(() => {
      // The user can sign in again if the device cannot read the saved session.
    }).finally(() => { if (alive) setReady(true); });
    return () => { alive = false; };
  }, [activate]);

  const signIn = useCallback(async (next: Login) => {
    // Confirm the credential reaches the Arrflix Worker before switching screens.
    try {
      await makeApi(next, null).session();
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 403)) throw error;
      // Signed in, but not yet a member; the profile gate explains membership errors.
    }
    await SecureStore.setItemAsync(LOGIN_KEY, JSON.stringify(next), keychainOptions);
    activate(next);
  }, [activate]);

  const api = useMemo(() => login ? makeApi(login, active, () => {
    if (currentLogin.current === login) void signOut().catch(() => {});
  }) : null, [login, active, signOut]);

  const setProfile = useCallback((profile: Profile | null, unlockToken: string | null = null) => {
    setActive(profile ? { profile, unlockToken } : null);
  }, []);

  const updateProfile = useCallback((profile: Profile) => {
    setActive((current) => (current && current.profile.id === profile.id ? { profile, unlockToken: current.unlockToken } : current));
  }, []);

  const prepareManifest = useCallback((scope: 'vod' | 'live' = 'vod') => {
    if (!login || currentLogin.current !== login) return Promise.resolve(false);
    const cookieName = login.kind === 'access' ? 'CF_Authorization' : 'arrflix_session';
    const host = new URL(login.server).host;
    if (scope === 'live') return accessCookies.installLiveCookie?.(host, cookieName, login.token) ?? Promise.resolve(false);
    return accessCookies.installManifestCookie(host, cookieName, login.token);
  }, [login]);

  return (
    <Session.Provider value={{
      ready, signedIn: login !== null, server: login?.server ?? null, profile: active?.profile ?? null,
      api, signIn, signOut, setProfile, updateProfile, prepareManifest,
    }}>
      {children}
    </Session.Provider>
  );
}

export function useSession() {
  const value = useContext(Session);
  if (!value) throw new Error('SessionProvider is missing.');
  return value;
}

export function useArrflix() {
  const { api } = useSession();
  if (!api) throw new Error('Arrflix requires a signed-in session.');
  return api;
}
