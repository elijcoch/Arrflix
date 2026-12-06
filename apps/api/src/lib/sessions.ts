import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../types';
import type { UserRow } from './db';

export const SESSION_COOKIE = 'arrflix_session';
const SESSION_DAYS = 30;
const SESSION_REFRESH_MS = 24 * 60 * 60 * 1000;
const encoder = new TextEncoder();

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.length !== right.length) return false;
  return (crypto.subtle as SubtleCrypto & { timingSafeEqual(a: BufferSource, b: BufferSource): boolean })
    .timingSafeEqual(left, right);
}

function randomToken(bytes = 32): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function expiresAt(): string {
  return new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

/** Create a device session and return its bearer token (only ever returned once). */
export async function createSession(db: D1Database, userId: string, label?: string | null): Promise<string> {
  const token = randomToken();
  await db.prepare('INSERT INTO sessions (id, user_id, label, expires_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256Hex(token), userId, label?.slice(0, 80) || null, expiresAt())
    .run();
  return token;
}

interface SessionLookupRow extends UserRow {
  session_id: string;
  last_seen_at: string;
  expires_at: string;
}

/** Resolve a session token to its user, extending the session at most once a day. */
export async function lookupSession(db: D1Database, token: string): Promise<{ sessionId: string; user: UserRow } | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const id = await sha256Hex(token);
  const row = await db.prepare(`
    SELECT s.id AS session_id, s.last_seen_at, s.expires_at, u.id, u.email, u.role, u.status, u.created_at
    FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?
  `).bind(id).first<SessionLookupRow>();
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    await db.prepare('DELETE FROM sessions WHERE id = ?').bind(id).run();
    return null;
  }
  if (Date.now() - Date.parse(`${row.last_seen_at.replace(' ', 'T')}Z`) > SESSION_REFRESH_MS) {
    await db.prepare("UPDATE sessions SET last_seen_at = datetime('now'), expires_at = ? WHERE id = ?")
      .bind(expiresAt(), id).run();
  }
  const { session_id: sessionId, last_seen_at: _seen, expires_at: _expires, ...user } = row;
  return { sessionId, user };
}

export async function deleteSessionByToken(db: D1Database, token: string): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE id = ?').bind(await sha256Hex(token)).run();
}

/** The session token from `Authorization: Bearer` (apps) or the session cookie (browsers). */
export function readSessionToken(c: Context<AppEnv>): { token: string; via: 'bearer' | 'cookie' } | null {
  const header = c.req.header('Authorization');
  const bearer = header?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (bearer) return { token: bearer, via: 'bearer' };
  const cookie = getCookie(c, SESSION_COOKIE);
  return cookie ? { token: cookie, via: 'cookie' } : null;
}

export function setSessionCookie(c: Context<AppEnv>, token: string): void {
  const secure = new URL(c.req.url).protocol === 'https:';
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_DAYS * 24 * 60 * 60,
  });
}

export function clearSessionCookie(c: Context<AppEnv>): void {
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
}

/** Fixed-window rate limit shared by login, pairing, and owner-code attempts. */
export async function reserveAuthAttempt(db: D1Database, key: string, maxAttempts: number, windowSeconds: number): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const row = await db.prepare(`
    INSERT INTO auth_attempts (key, window_start, attempts) VALUES (?1, ?2, 1)
    ON CONFLICT(key) DO UPDATE SET
      attempts = CASE WHEN window_start <= ?3 THEN 1 ELSE attempts + 1 END,
      window_start = CASE WHEN window_start <= ?3 THEN ?2 ELSE window_start END
    WHERE window_start <= ?3 OR attempts < ?4
    RETURNING attempts
  `).bind(key, now, now - windowSeconds, maxAttempts).first();
  return row !== null;
}

/** Short human-friendly code without look-alike characters (0/O, 1/I/L). */
export function randomCode(length: number, alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'): string {
  // Reject bytes past the last whole multiple of the alphabet size so every character is equally likely.
  const limit = 256 - (256 % alphabet.length);
  let code = '';
  while (code.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length))) {
      if (byte < limit && code.length < length) code += alphabet[byte % alphabet.length];
    }
  }
  return code;
}

export function randomDigits(length: number): string {
  return randomCode(length, '0123456789');
}
