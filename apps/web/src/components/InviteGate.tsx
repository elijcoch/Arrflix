import { type FormEvent, useState } from 'react';
import { ShieldAlert, TicketCheck } from 'lucide-react';
import type { AuthSession } from '@arrflix/shared';
import { api, ApiError } from '../lib/api';
import { SplashBackdrop, WordmarkLogo } from './BrandMark';

interface InviteGateProps {
  mode: 'invite_required' | 'revoked' | 'error';
  email?: string;
  initialToken?: string;
  errorMessage?: string;
  onAccepted: (session: AuthSession) => void;
  onRetry: () => void;
}

export function InviteGate({
  mode,
  email,
  initialToken = '',
  errorMessage,
  onAccepted,
  onRetry,
}: InviteGateProps) {
  const [token, setToken] = useState(initialToken);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(errorMessage ?? null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = token.trim();
    if (!cleaned) {
      setFeedback('Enter your one-time invite token to activate access.');
      return;
    }

    setSubmitting(true);
    setFeedback(null);
    try {
      const session = await api.acceptInvite(cleaned);
      onAccepted(session);
    } catch (err) {
      if (err instanceof ApiError) {
        setFeedback(err.message);
      } else {
        setFeedback('Could not validate invite code. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="gate-screen relative isolate flex min-h-dvh flex-col items-center justify-center">
      <SplashBackdrop />

      <div className="mb-8">
        <WordmarkLogo className="h-11 w-auto sm:h-14" />
      </div>

      <section className="w-full max-w-md rounded-lg border border-white/10 bg-[#181818]/90 p-8 shadow-2xl backdrop-blur-md">
        {mode === 'revoked' ? (
          <div className="text-center">
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-[#E50914]/20 text-[#E50914]">
              <ShieldAlert className="h-6 w-6" aria-hidden="true" />
            </div>
            <h1 className="text-2xl font-bold text-white">Access Revoked</h1>
            <p className="mt-3 text-sm leading-relaxed text-[#B3B3B3]">
              Your Arrflix account{email ? ` (${email})` : ''} has been revoked by an administrator.
              If you believe this is a mistake, contact the server owner.
            </p>
            <button
              type="button"
              onClick={onRetry}
              className="mt-6 w-full rounded bg-white/10 px-4 py-3 text-sm font-semibold text-white transition hover:bg-white/20"
            >
              Recheck Access
            </button>
          </div>
        ) : mode === 'error' ? (
          <div className="text-center">
            <h1 className="text-2xl font-bold text-white">Connection Error</h1>
            <p className="mt-3 text-sm text-[#B3B3B3]" role="status">
              {feedback || 'Unable to verify your session with the Arrflix API.'}
            </p>
            <button
              type="button"
              onClick={onRetry}
              className="brand-action mt-6 w-full rounded px-4 py-3 text-sm font-semibold transition-shadow"
            >
              Try Again
            </button>
          </div>
        ) : (
          <div>
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#E50914]/20 text-[#E50914]">
                <TicketCheck className="h-5 w-5" aria-hidden="true" />
              </div>
              <div>
                <h1 className="text-xl font-bold text-white">Invite Required</h1>
                {email && (
                  <p className="text-xs text-[#B3B3B3]">
                    Verified via Cloudflare Access as <span className="text-white">{email}</span>
                  </p>
                )}
              </div>
            </div>

            <p className="mt-4 text-sm leading-relaxed text-[#B3B3B3]">
              Arrflix is private and invite-only. Paste your one-time invite token below to activate
              your account and profiles.
            </p>

            <form onSubmit={handleSubmit} className="mt-6 space-y-4">
              <div>
                <label htmlFor="invite-token" className="block text-xs font-semibold uppercase tracking-wider text-[#B3B3B3]">
                  One-Time Invite Token
                </label>
                <input
                  id="invite-token"
                  name="token"
                  type="text"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="done"
                  required
                  placeholder="Paste invite token"
                  className="mt-2 w-full rounded border border-white/20 bg-[#141414] px-4 py-3 text-base text-white placeholder:text-white/35 focus:border-[#E50914]"
                />
              </div>

              {feedback && (
                <p role="alert" className="rounded border border-[#E50914]/40 bg-[#E50914]/15 px-3 py-2 text-sm text-[#ff8b8f]">
                  {feedback}
                </p>
              )}

              <button
                type="submit"
                disabled={submitting}
                className="brand-action w-full rounded px-4 py-3 text-sm font-bold transition-shadow disabled:opacity-60"
              >
                {submitting ? 'Activating Account…' : 'Activate Arrflix Access'}
              </button>
            </form>
          </div>
        )}
      </section>
    </main>
  );
}
