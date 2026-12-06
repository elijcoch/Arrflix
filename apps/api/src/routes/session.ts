import type { AuthConfig, SignInRequest, SignInResponse } from '@arrflix/shared';
import { Hono, type Context } from 'hono';
import { isAccessConfigured } from '../lib/access';
import { isEmailConfigured, sendLoginCodeEmail } from '../lib/email';
import { isOwnerEmail, ownerEmail } from '../lib/owner';
import {
  createSession,
  randomDigits,
  reserveAuthAttempt,
  setSessionCookie,
  sha256Hex,
  timingSafeEqualStrings,
} from '../lib/sessions';
import type { AppEnv } from '../types';

/** Public sign-in routes (mounted before the auth middleware). */
export const sessionRoutes = new Hono<AppEnv>();

const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
const LOGIN_CODE_TTL_SECONDS = 10 * 60;
const RESEND_INTERVAL_SECONDS = 60;
const MAX_CODE_ATTEMPTS = 5;
// Each code allows MAX_CODE_ATTEMPTS guesses, so this bounds guesses per address to 25 an hour,
// however many IPs an attacker uses to request fresh codes.
const MAX_CODES_PER_EMAIL = 5;
const CODE_WINDOW_SECONDS = 60 * 60;

sessionRoutes.use('/auth/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
});

function normalizeEmail(value: unknown): string | null {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return EMAIL_PATTERN.test(email) && email.length <= 254 ? email : null;
}

function clientIp(c: Context<AppEnv>) {
  return c.req.header('CF-Connecting-IP') || 'unknown';
}

/** Make sure the owner has an account the first time they sign in. */
async function ensureOwnerUser(c: Context<AppEnv>, email: string) {
  if (!isOwnerEmail(c.env, email)) return;
  await c.env.DB.prepare(
    "INSERT INTO users (id, email, role, status) VALUES (?, ?, 'admin', 'active') ON CONFLICT(email) DO NOTHING",
  ).bind(crypto.randomUUID(), email).run();
}

async function activeUserId(c: Context<AppEnv>, email: string): Promise<string | null> {
  const row = await c.env.DB.prepare("SELECT id FROM users WHERE email = ? AND status = 'active'")
    .bind(email).first<{ id: string }>();
  return row?.id ?? null;
}

/** Issue a session: an HttpOnly cookie for browsers, or the token in the body for apps. */
async function signIn(c: Context<AppEnv>, userId: string, body: Pick<SignInRequest, 'client' | 'deviceName'>) {
  const label = typeof body.deviceName === 'string' ? body.deviceName.trim() : null;
  const token = await createSession(c.env.DB, userId, label || (body.client === 'app' ? 'Arrflix app' : 'Web browser'));
  if (body.client === 'app') return c.json<SignInResponse>({ ok: true, token });
  setSessionCookie(c, token);
  return c.json<SignInResponse>({ ok: true });
}

sessionRoutes.get('/auth/config', (c) => c.json<AuthConfig>({
  appName: c.env.APP_NAME || 'Arrflix',
  emailLogin: isEmailConfigured(c.env),
  ownerCodeLogin: Boolean(c.env.OWNER_LOGIN_CODE?.trim() && ownerEmail(c.env)),
  accessEnabled: isAccessConfigured(c.env),
}));

sessionRoutes.post('/auth/email/start', async (c) => {
  if (!isEmailConfigured(c.env)) {
    return c.json({ error: 'Email sign-in isn’t set up on this server. Use an invite link or a pairing code.', code: 'EMAIL_DISABLED' }, 400);
  }
  const body = await c.req.json<{ email?: unknown }>().catch(() => null);
  const email = normalizeEmail(body?.email);
  if (!email) return c.json({ error: 'Enter a valid email address.', code: 'INVALID_INPUT' }, 400);
  if (!await reserveAuthAttempt(c.env.DB, `email-start:${clientIp(c)}`, 10, 15 * 60)) {
    return c.json({ error: 'Too many sign-in attempts. Try again in a few minutes.', code: 'RATE_LIMITED' }, 429);
  }

  // Same response whether or not the address has access, so it can't be used to probe membership.
  const accepted = c.json({ ok: true });
  const known = isOwnerEmail(c.env, email) || Boolean(await activeUserId(c, email));
  if (!known) return accepted;

  const now = Math.floor(Date.now() / 1000);
  const existing = await c.env.DB.prepare('SELECT sent_at, attempts FROM login_codes WHERE email = ?')
    .bind(email).first<{ sent_at: number; attempts: number }>();
  // Throttle resends, unless the last code was locked by too many wrong guesses.
  if (existing && now - existing.sent_at < RESEND_INTERVAL_SECONDS && existing.attempts < MAX_CODE_ATTEMPTS) return accepted;
  // Silently stop issuing codes past the hourly cap: an error here would reveal that the address has access.
  if (!await reserveAuthAttempt(c.env.DB, `email-code:${email}`, MAX_CODES_PER_EMAIL, CODE_WINDOW_SECONDS)) return accepted;

  const code = randomDigits(6);
  await c.env.DB.prepare(`
    INSERT INTO login_codes (email, code_hash, expires_at, attempts, sent_at) VALUES (?1, ?2, ?3, 0, ?4)
    ON CONFLICT(email) DO UPDATE SET code_hash = ?2, expires_at = ?3, attempts = 0, sent_at = ?4
  `).bind(email, await sha256Hex(`${email}:${code}`), now + LOGIN_CODE_TTL_SECONDS, now).run();
  try {
    await sendLoginCodeEmail(c.env, email, code, new URL(c.req.url).origin);
  } catch (err) {
    console.error(JSON.stringify({ message: 'login code email failed', error: err instanceof Error ? err.message : String(err) }));
    return c.json({ error: 'Could not send the sign-in email. Try again shortly.', code: 'EMAIL_FAILED' }, 502);
  }
  return accepted;
});

sessionRoutes.post('/auth/email/verify', async (c) => {
  const body = await c.req.json<SignInRequest>().catch(() => null);
  const email = normalizeEmail(body?.email);
  const code = typeof body?.code === 'string' ? body.code.replace(/\s+/g, '') : '';
  if (!body || !email || !/^\d{6}$/.test(code)) {
    return c.json({ error: 'Enter the 6-digit code from your email.', code: 'INVALID_INPUT' }, 400);
  }
  if (!await reserveAuthAttempt(c.env.DB, `email-verify:${clientIp(c)}`, 20, 15 * 60)) {
    return c.json({ error: 'Too many sign-in attempts. Try again in a few minutes.', code: 'RATE_LIMITED' }, 429);
  }
  const db = c.env.DB;
  const now = Math.floor(Date.now() / 1000);
  const row = await db.prepare(`
    UPDATE login_codes SET attempts = attempts + 1
    WHERE email = ? AND expires_at > ? AND attempts < ?
    RETURNING code_hash
  `).bind(email, now, MAX_CODE_ATTEMPTS).first<{ code_hash: string }>();
  if (!row || !timingSafeEqualStrings(row.code_hash, await sha256Hex(`${email}:${code}`))) {
    return c.json({ error: 'That code is incorrect or has expired.', code: 'INVALID_CODE' }, 401);
  }
  await db.prepare('DELETE FROM login_codes WHERE email = ?').bind(email).run();
  await ensureOwnerUser(c, email);
  const userId = await activeUserId(c, email);
  if (!userId) return c.json({ error: 'This account no longer has access.', code: 'USER_REVOKED' }, 403);
  return signIn(c, userId, body);
});

sessionRoutes.post('/auth/owner/verify', async (c) => {
  const configured = c.env.OWNER_LOGIN_CODE?.trim();
  const owner = ownerEmail(c.env);
  const body = await c.req.json<SignInRequest>().catch(() => null);
  if (!configured || !owner || !body) return c.json({ error: 'Owner code sign-in is not enabled.', code: 'DISABLED' }, 400);
  if (!await reserveAuthAttempt(c.env.DB, `owner-code:${clientIp(c)}`, 10, 60 * 60)) {
    return c.json({ error: 'Too many attempts. Try again later.', code: 'RATE_LIMITED' }, 429);
  }
  const email = normalizeEmail(body.email);
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  const codeOk = timingSafeEqualStrings(await sha256Hex(code), await sha256Hex(configured));
  if (email !== owner || !codeOk) {
    return c.json({ error: 'That email and code don’t match.', code: 'INVALID_CODE' }, 401);
  }
  await ensureOwnerUser(c, owner);
  const userId = await activeUserId(c, owner);
  if (!userId) return c.json({ error: 'The owner account is disabled.', code: 'USER_REVOKED' }, 403);
  return signIn(c, userId, body);
});

sessionRoutes.post('/auth/pair/verify', async (c) => {
  const body = await c.req.json<SignInRequest>().catch(() => null);
  const code = typeof body?.code === 'string' ? body.code.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
  if (!body || code.length !== 8) return c.json({ error: 'Enter the 8-character code from your other device.', code: 'INVALID_INPUT' }, 400);
  if (!await reserveAuthAttempt(c.env.DB, `pair:${clientIp(c)}`, 10, 15 * 60)) {
    return c.json({ error: 'Too many attempts. Try again in a few minutes.', code: 'RATE_LIMITED' }, 429);
  }
  const row = await c.env.DB.prepare(`
    DELETE FROM pairing_codes WHERE code_hash = ? AND expires_at > ? RETURNING user_id
  `).bind(await sha256Hex(code), Math.floor(Date.now() / 1000)).first<{ user_id: string }>();
  if (!row) return c.json({ error: 'That code is incorrect or has expired.', code: 'INVALID_CODE' }, 401);
  const user = await c.env.DB.prepare("SELECT id FROM users WHERE id = ? AND status = 'active'").bind(row.user_id).first<{ id: string }>();
  if (!user) return c.json({ error: 'This account no longer has access.', code: 'USER_REVOKED' }, 403);
  return signIn(c, user.id, body);
});
