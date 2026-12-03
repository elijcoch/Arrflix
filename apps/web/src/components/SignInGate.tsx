import { type FormEvent, useEffect, useState } from 'react';
import { KeyRound, Mail, MonitorSmartphone } from 'lucide-react';
import type { AuthConfig } from '@arrflix/shared';
import { api, ApiError } from '../lib/api';
import { SplashBackdrop, WordmarkLogo } from './BrandMark';

type Method = 'email' | 'pair' | 'owner';

interface SignInGateProps {
  onSignedIn: () => void;
}

const inputClass =
  'mt-2 w-full rounded border border-white/20 bg-[#141414] px-4 py-3 text-base text-white placeholder:text-white/35 focus:border-[#E50914]';
const labelClass = 'block text-xs font-semibold uppercase tracking-wider text-[#B3B3B3]';

export function SignInGate({ onSignedIn }: SignInGateProps) {
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [method, setMethod] = useState<Method>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api.getAuthConfig()
      .then((value) => {
        if (!active) return;
        setConfig(value);
        if (!value.emailLogin) setMethod('pair');
      })
      .catch(() => active && setError('Unable to reach Arrflix. Check your connection and reload.'));
    return () => { active = false; };
  }, []);

  const choose = (next: Method) => {
    setMethod(next);
    setCode('');
    setCodeSent(false);
    setError(null);
    setNotice(null);
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      if (method === 'email' && !codeSent) {
        await api.startEmailSignIn(email);
        setCodeSent(true);
        setNotice(`If ${email.trim()} has access, a 6-digit code is on its way. It expires in 10 minutes.`);
        return;
      }
      if (method === 'email') await api.verifyEmailSignIn(email, code);
      else if (method === 'pair') await api.verifyPairingCode(code);
      else await api.verifyOwnerCode(email, code);
      onSignedIn();
    });
  };

  const methods: Array<{ id: Method; label: string; icon: typeof Mail; enabled: boolean }> = [
    { id: 'email', label: 'Email code', icon: Mail, enabled: Boolean(config?.emailLogin) },
    { id: 'pair', label: 'Device code', icon: MonitorSmartphone, enabled: true },
    { id: 'owner', label: 'Owner code', icon: KeyRound, enabled: Boolean(config?.ownerCodeLogin) },
  ];
  const available = methods.filter((entry) => entry.enabled);

  return (
    <main className="gate-screen relative isolate flex min-h-dvh flex-col items-center justify-center">
      <SplashBackdrop />
      <div className="mb-8">
        <WordmarkLogo className="h-11 w-auto sm:h-14" />
      </div>

      <section className="w-full max-w-md rounded-lg border border-white/10 bg-[#181818]/90 p-8 shadow-2xl backdrop-blur-md">
        <h1 className="text-2xl font-bold text-white">Sign in</h1>
        <p className="mt-2 text-sm leading-relaxed text-[#B3B3B3]">
          {config?.appName || 'Arrflix'} is private. New here? Open the invite link you were sent.
        </p>

        {available.length > 1 && (
          <div role="tablist" aria-label="Sign-in method" className="mt-6 grid grid-cols-[repeat(auto-fit,minmax(0,1fr))] gap-1 rounded bg-black/40 p-1">
            {available.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={method === id}
                onClick={() => choose(id)}
                className={`flex min-h-11 items-center justify-center gap-2 rounded px-2 text-sm font-semibold transition ${
                  method === id ? 'bg-white text-black' : 'text-[#B3B3B3] hover:text-white'
                }`}
              >
                <Icon className="size-4" aria-hidden="true" />
                {label}
              </button>
            ))}
          </div>
        )}

        <form onSubmit={submit} className="mt-6 space-y-4">
          {(method === 'email' || method === 'owner') && (
            <label className={labelClass}>
              Email
              <input
                type="email"
                autoComplete="email"
                required
                value={email}
                disabled={method === 'email' && codeSent}
                onChange={(event) => setEmail(event.target.value)}
                className={inputClass}
              />
            </label>
          )}

          {method === 'email' && codeSent && (
            <label className={labelClass}>
              6-digit code
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                autoFocus
                value={code}
                onChange={(event) => setCode(event.target.value.replace(/[^0-9]/g, ''))}
                className={`${inputClass} tracking-[0.4em]`}
              />
            </label>
          )}

          {method === 'pair' && (
            <>
              <p className="text-sm text-[#B3B3B3]">
                On a device where you’re already signed in, open your profile menu and choose <span className="text-white">Link a device</span>.
              </p>
              <label className={labelClass}>
                Device code
                <input
                  autoCapitalize="characters"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={9}
                  required
                  value={code}
                  onChange={(event) => setCode(event.target.value.toUpperCase())}
                  className={`${inputClass} uppercase tracking-[0.3em]`}
                />
              </label>
            </>
          )}

          {method === 'owner' && (
            <label className={labelClass}>
              Owner sign-in code
              <input type="password" autoComplete="current-password" required value={code} onChange={(event) => setCode(event.target.value)} className={inputClass} />
            </label>
          )}

          {notice && <p role="status" className="text-sm text-[#B3B3B3]">{notice}</p>}
          {error && (
            <p role="alert" className="rounded border border-[#E50914]/40 bg-[#E50914]/15 px-3 py-2 text-sm text-[#ff8b8f]">{error}</p>
          )}

          <button type="submit" disabled={busy || !config} className="brand-action w-full rounded px-4 py-3 text-sm font-bold transition-shadow disabled:opacity-60">
            {busy ? 'Please wait…' : method === 'email' && !codeSent ? 'Email me a code' : 'Sign in'}
          </button>
          {method === 'email' && codeSent && (
            <button type="button" onClick={() => choose('email')} className="w-full text-sm text-[#B3B3B3] underline-offset-4 hover:text-white hover:underline">
              Use a different email
            </button>
          )}
        </form>
      </section>
    </main>
  );
}
