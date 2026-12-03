import type { AppBindings } from '../types';

/** Email delivery is optional; without it, people sign in with invite links and device pairing codes. */
export function isEmailConfigured(env: AppBindings): boolean {
  return Boolean(env.RESEND_API_KEY?.trim() && env.EMAIL_FROM?.trim());
}

export async function sendLoginCodeEmail(env: AppBindings, to: string, code: string, appUrl: string): Promise<void> {
  const appName = env.APP_NAME || 'Arrflix';
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY!.trim()}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      from: env.EMAIL_FROM!.trim(),
      to: [to],
      subject: `${code} is your ${appName} sign-in code`,
      text: `Your ${appName} sign-in code is ${code}. It expires in 10 minutes.\n\nIf you didn't try to sign in at ${appUrl}, you can ignore this email.`,
      html: `<div style="font-family:system-ui,sans-serif;max-width:28rem"><p>Your ${appName} sign-in code:</p><p style="font-size:2rem;font-weight:700;letter-spacing:.3rem;margin:.5rem 0">${code}</p><p style="color:#666">It expires in 10 minutes. If you didn't try to sign in at ${appUrl}, you can ignore this email.</p></div>`,
    }),
  });
  if (!res.ok) throw new Error(`Email delivery failed (${res.status})`);
}
