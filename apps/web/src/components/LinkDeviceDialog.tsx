import { useEffect, useRef, useState } from 'react';
import { MonitorSmartphone, X } from 'lucide-react';
import type { PairingCodeResponse } from '@arrflix/shared';
import { useModalDialog } from '../hooks/useModalDialog';
import { api, ApiError } from '../lib/api';

export function LinkDeviceDialog({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [pairing, setPairing] = useState<PairingCodeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useModalDialog(dialogRef, true, onClose);

  useEffect(() => {
    let active = true;
    api.startPairing()
      .then((value) => active && setPairing(value))
      .catch((err) => active && setError(err instanceof ApiError ? err.message : 'Could not create a code.'));
    return () => { active = false; };
  }, []);

  const pretty = pairing ? `${pairing.code.slice(0, 4)} ${pairing.code.slice(4)}` : '';

  return (
    <dialog ref={dialogRef} {...({ closedby: 'any' } as Record<string, string>)} aria-labelledby="link-device-title" className="w-full sm:w-96">
      <div className="relative rounded-lg border border-white/15 bg-[#181818] px-6 py-8 text-center shadow-2xl">
        <button
          type="button"
          onClick={() => dialogRef.current?.close()}
          aria-label="Close"
          className="absolute top-2 right-2 grid size-11 place-items-center rounded-full text-[#B3B3B3] hover:bg-white/10 hover:text-white"
        >
          <X className="size-5" aria-hidden="true" />
        </button>
        <MonitorSmartphone className="mx-auto mb-3 size-6 text-[#B3B3B3]" aria-hidden="true" />
        <h2 id="link-device-title" className="text-xl font-bold">Link a device</h2>
        <p className="mt-2 text-sm text-[#B3B3B3]">On the new device, choose <span className="text-white">Device code</span> on the sign-in screen and enter:</p>
        {pairing ? (
          <>
            <p className="mt-5 font-mono text-4xl font-bold tracking-[0.2em]" aria-label={pairing.code.split('').join(' ')}>{pretty}</p>
            <p className="mt-3 text-xs text-[#B3B3B3]">
              Expires at {new Date(pairing.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. Works once.
            </p>
          </>
        ) : error ? (
          <p role="alert" className="mt-5 text-sm text-[#ff8b8f]">{error}</p>
        ) : (
          <p role="status" className="mt-5 text-sm text-[#B3B3B3]">Creating a code…</p>
        )}
      </div>
    </dialog>
  );
}
