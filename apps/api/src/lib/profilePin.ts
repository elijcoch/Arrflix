import type { PlaybackPreferences } from '@arrflix/shared';
import { getOwnedProfileRow, parseProfilePreferences } from './db';

const encoder = new TextEncoder();
const TOKEN_TTL_SECONDS = 12 * 60 * 60;
const ATTEMPT_WINDOW_SECONDS = 5 * 60;
const MAX_ATTEMPTS = 10;

export function isProfilePin(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9]{4}$/.test(value);
}

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function hashProfilePin(pin: string, salt = crypto.randomUUID()) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`${salt}:${pin}`));
  return `${salt}:${hex(digest)}`;
}

export async function matchesProfilePin(pin: string, storedHash: string) {
  const candidate = await hashProfilePin(pin, storedHash.split(':')[0]);
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: BufferSource, b: BufferSource): boolean };
  return candidate.length === storedHash.length &&
    subtle.timingSafeEqual(encoder.encode(candidate), encoder.encode(storedHash));
}

export async function reservePinAttempt(db: D1Database, profileId: string) {
  const now = Math.floor(Date.now() / 1000);
  const row = await db.prepare(`
    INSERT INTO profile_pin_attempts (profile_id, window_start, attempts) VALUES (?, ?, 1)
    ON CONFLICT(profile_id) DO UPDATE SET
      attempts = CASE WHEN window_start <= ?3 THEN 1 ELSE attempts + 1 END,
      window_start = CASE WHEN window_start <= ?3 THEN excluded.window_start ELSE window_start END
    WHERE window_start <= ?3 OR attempts < ?4
    RETURNING attempts
  `).bind(profileId, now, now - ATTEMPT_WINDOW_SECONDS, MAX_ATTEMPTS).first();
  return row !== null;
}

function unlockKey(pinHash: string, usage: 'sign' | 'verify') {
  return crypto.subtle.importKey(
    'raw', encoder.encode(pinHash), { name: 'HMAC', hash: 'SHA-256' }, false, [usage],
  );
}

export async function createProfileUnlockToken(profileId: string, pinHash: string) {
  const expires = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS;
  const key = await unlockKey(pinHash, 'sign');
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`${profileId}:${expires}`));
  return `${expires}.${hex(signature)}`;
}

export async function getAccessibleProfile(
  db: D1Database,
  profileId: string,
  userId: string,
  token?: string,
) {
  const row = await getOwnedProfileRow(db, profileId, userId);
  if (!row?.pin_hash) return row;

  const match = token?.match(/^(\d{10})\.([0-9a-f]{64})$/);
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return null;

  const signature = Uint8Array.from(match[2]!.match(/../g)!, (byte) => Number.parseInt(byte, 16));
  const key = await unlockKey(row.pin_hash, 'verify');
  const valid = await crypto.subtle.verify('HMAC', key, signature, encoder.encode(`${profileId}:${match[1]}`));
  return valid ? row : null;
}

/**
 * Resolve the requesting profile's access and Kids-restriction mode for media routes.
 * Fails closed when no profile is given, so leaving it out can't lift Kids restrictions,
 * and when the profile doesn't belong to the user or fails PIN verification.
 */
export async function resolveRequestedProfileKidsMode(
  db: D1Database,
  userId: string,
  profileId?: string,
  unlockToken?: string,
): Promise<{ ok: true; kidsSafe: boolean; preferences: PlaybackPreferences } | { ok: false }> {
  const normalizedId = profileId?.trim();
  if (!normalizedId) return { ok: false };
  const profile = await getAccessibleProfile(db, normalizedId, userId, unlockToken);
  if (!profile) {
    return { ok: false };
  }
  return { ok: true, kidsSafe: profile.is_kids === 1, preferences: parseProfilePreferences(profile.preferences) };
}
