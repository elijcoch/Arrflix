import { useEffect, useRef, useState } from 'react';
import { Lock, X } from 'lucide-react';
import type { Profile } from '@arrflix/shared';
import { useModalDialog } from '../hooks/useModalDialog';
import { api, ApiError } from '../lib/api';

interface ProfilePinDialogProps {
  profile: Profile;
  onClose: () => void;
  onVerified: (unlockToken: string | null) => void;
}

export function ProfilePinDialog({ profile, onClose, onVerified }: ProfilePinDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const active = useRef(true);
  const pending = useRef(false);
  const [pin, setPin] = useState('');
  const [caret, setCaret] = useState(0);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<{ message: string; incorrect: boolean } | null>(null);

  const dismiss = () => {
    active.current = false;
    onClose();
  };
  useModalDialog(dialogRef, true, dismiss);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const verify = async (digits: string) => {
    if (digits.length !== 4 || pending.current) return;
    pending.current = true;
    setVerifying(true);
    setError(null);
    try {
      const { unlockToken } = await api.verifyProfilePin(profile.id, digits);
      if (active.current && dialogRef.current?.open) onVerified(unlockToken);
    } catch (err) {
      if (!active.current) return;
      const incorrect = err instanceof ApiError && err.code === 'INCORRECT_PIN';
      setError({
        message: err instanceof ApiError ? err.message : 'Could not verify your PIN. Try again.',
        incorrect,
      });
      if (incorrect) {
        setPin('');
        setCaret(0);
        inputRef.current?.focus();
      }
    } finally {
      pending.current = false;
      if (active.current) setVerifying(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby="profile-pin-title"
      className="w-full sm:w-96"
    >
      <form
        className="relative rounded-lg border border-white/15 bg-[#181818] px-6 py-8 text-center shadow-2xl"
        onSubmit={(event) => {
          event.preventDefault();
          void verify(pin);
        }}
      >
        <button
          type="button"
          onClick={() => dialogRef.current?.close()}
          aria-label="Close PIN dialog"
          className="absolute top-2 right-2 grid size-11 place-items-center rounded-full text-[#B3B3B3] hover:bg-white/10 hover:text-white"
        >
          <X className="size-5" aria-hidden="true" />
        </button>
        <Lock className="mx-auto mb-3 size-5 text-[#B3B3B3]" aria-hidden="true" />
        <h2 id="profile-pin-title" className="text-xl font-bold">Unlock {profile.name}</h2>
        <label htmlFor="profile-unlock-pin" className="mt-2 block text-sm text-[#B3B3B3]">
          Enter your 4-digit profile PIN
        </label>

        <div className="relative mx-auto mt-6 w-fit" data-pin-incorrect={error?.incorrect || undefined}>
          <input
            ref={inputRef}
            id="profile-unlock-pin"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            maxLength={4}
            data-dialog-autofocus
            value={pin}
            aria-invalid={error?.incorrect || undefined}
            aria-describedby={error ? 'profile-pin-error' : undefined}
            className="peer absolute inset-0 h-full w-full cursor-text rounded text-base opacity-0"
            onSelect={(event) => setCaret(event.currentTarget.selectionStart ?? pin.length)}
            onChange={(event) => {
              if (pending.current) return;
              const digits = event.currentTarget.value.replace(/[^0-9]/g, '');
              setPin(digits);
              setCaret(digits.length);
              setError(null);
              void verify(digits);
            }}
          />
          <div aria-hidden="true" className="pointer-events-none flex gap-2.5 peer-focus:[&_[data-current]]:border-white peer-focus:[&_[data-current]]:ring-1 peer-focus:[&_[data-current]]:ring-white">
            {[0, 1, 2, 3].map((index) => (
              <span
                key={index}
                data-current={index === Math.min(caret, 3) ? '' : undefined}
                className="grid size-12 place-items-center rounded border border-white/25 bg-black/30 text-2xl"
              >
                {pin[index] ? '•' : ''}
              </span>
            ))}
          </div>
        </div>

        {error && <p id="profile-pin-error" role="alert" className="mt-4 text-sm text-[#ff8b8f]">{error.message}</p>}
        <p role="status" className="sr-only">{verifying ? 'Verifying PIN…' : ''}</p>
        <button
          type="submit"
          disabled={pin.length !== 4 || verifying}
          className="mt-6 min-h-11 rounded bg-white px-6 text-sm font-bold text-black hover:bg-white/90 disabled:opacity-55"
        >
          {verifying ? 'Unlocking…' : 'Unlock'}
        </button>
      </form>
    </dialog>
  );
}
