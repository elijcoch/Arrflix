import { normalizePlaybackPreferences, type ProfilePinUpdate, type ProfilePinVerification, type ProfileUpdate } from '@arrflix/shared';
import { Hono } from 'hono';
import {
  DEFAULT_AVATARS,
  PROFILE_COLUMNS,
  getOwnedProfileRow,
  isSupportedAvatarDataUri,
  listProfiles,
  mapProfileRow,
  normalizeAvatarUrl,
  parseProfilePreferences,
  requireOwnedProfile,
  type ProfileRow,
} from '../lib/db';
import {
  createProfileUnlockToken,
  getAccessibleProfile,
  hashProfilePin,
  isProfilePin,
  matchesProfilePin,
  reservePinAttempt,
} from '../lib/profilePin';
import { requireActiveUser } from '../middleware/auth';
import type { AppEnv } from '../types';

const MAX_PROFILES_PER_USER = 6;

export const profileRoutes = new Hono<AppEnv>();

profileRoutes.use('/profiles/*', requireActiveUser);
profileRoutes.use('/profiles', requireActiveUser);

profileRoutes.get('/profiles', async (c) => {
  const user = c.get('user')!;
  return c.json({ profiles: await listProfiles(c.env.DB, user.id) });
});

profileRoutes.post('/profiles', async (c) => {
  const user = c.get('user')!;
  const body = await c.req.json<{ name?: string; avatarUrl?: string; isKids?: boolean }>();

  const name = body.name?.trim() || '';
  if (!name || name.length > 30) {
    return c.json({ error: 'Profile name must be between 1 and 30 characters.', code: 'INVALID_INPUT' }, 400);
  }
  if (typeof body.avatarUrl === 'string' && body.avatarUrl.trim().startsWith('data:') && !isSupportedAvatarDataUri(body.avatarUrl.trim())) {
    return c.json({ error: 'Custom profile pictures must be a PNG, JPEG, or WebP image under 100 KB.', code: 'INVALID_INPUT' }, 400);
  }

  const countRow = await c.env.DB.prepare(
    'SELECT COUNT(*) AS count FROM profiles WHERE user_id = ?',
  )
    .bind(user.id)
    .first<{ count: number }>();

  if ((countRow?.count ?? 0) >= MAX_PROFILES_PER_USER) {
    return c.json(
      { error: `Maximum of ${MAX_PROFILES_PER_USER} profiles per account reached.`, code: 'PROFILE_LIMIT' },
      400,
    );
  }

  const profileId = crypto.randomUUID();
  const isKids = body.isKids ? 1 : 0;
  const defaultIdx = (countRow?.count ?? 0) % DEFAULT_AVATARS.length;
  const avatarUrl = normalizeAvatarUrl(
    body.avatarUrl || (isKids ? DEFAULT_AVATARS[5] : DEFAULT_AVATARS[defaultIdx]),
  );

  await c.env.DB.prepare(
    'INSERT INTO profiles (id, user_id, name, avatar_url, is_kids) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(profileId, user.id, name, avatarUrl, isKids)
    .run();

  const created = await c.env.DB.prepare(
    `SELECT ${PROFILE_COLUMNS} FROM profiles WHERE id = ?`,
  )
    .bind(profileId)
    .first<ProfileRow>();

  return c.json({ profile: mapProfileRow(created!) }, 201);
});

profileRoutes.patch('/profiles/:id', async (c) => {
  const user = c.get('user')!;
  const db = c.env.DB;
  const profileId = c.req.param('id');
  const existing = await getOwnedProfileRow(db, profileId, user.id);

  if (!existing) {
    return c.json({ error: 'Profile not found.', code: 'NOT_FOUND' }, 404);
  }

  const body = await c.req.json<ProfileUpdate>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: 'Invalid profile update.', code: 'INVALID_INPUT' }, 400);
  }

  // A PIN-protected profile can only be changed by someone who unlocked it or knows its PIN.
  if (existing.pin_hash) {
    const unlocked = await getAccessibleProfile(db, profileId, user.id, c.req.header('X-Profile-Unlock'));
    if (!unlocked) {
      if (!isProfilePin(body.currentPin)) {
        return c.json({ error: 'Enter this profile\'s PIN to save changes.', code: 'PROFILE_LOCKED' }, 403);
      }
      if (!await reservePinAttempt(db, existing.id)) {
        return c.json({ error: 'Too many PIN attempts. Try again in a few minutes.', code: 'PIN_RATE_LIMITED' }, 429);
      }
      if (!await matchesProfilePin(body.currentPin, existing.pin_hash)) {
        return c.json({ error: 'Incorrect PIN.', code: 'INCORRECT_PIN' }, 403);
      }
    }
  }

  if (body.name !== undefined && typeof body.name !== 'string') {
    return c.json({ error: 'Profile name must be between 1 and 30 characters.', code: 'INVALID_INPUT' }, 400);
  }
  const nextName = body.name !== undefined ? body.name.trim() : existing.name;

  if (!nextName || nextName.length > 30) {
    return c.json({ error: 'Profile name must be between 1 and 30 characters.', code: 'INVALID_INPUT' }, 400);
  }

  if (typeof body.avatarUrl === 'string' && body.avatarUrl.trim().startsWith('data:') && !isSupportedAvatarDataUri(body.avatarUrl.trim())) {
    return c.json({ error: 'Custom profile pictures must be a PNG, JPEG, or WebP image under 100 KB.', code: 'INVALID_INPUT' }, 400);
  }

  const nextAvatar =
    typeof body.avatarUrl === 'string' ? normalizeAvatarUrl(body.avatarUrl) : existing.avatar_url;
  const nextIsKids = body.isKids !== undefined ? (body.isKids ? 1 : 0) : existing.is_kids;
  if (body.preferences !== undefined && (typeof body.preferences !== 'object' || body.preferences === null || Array.isArray(body.preferences))) {
    return c.json({ error: 'Invalid playback preferences.', code: 'INVALID_INPUT' }, 400);
  }
  const nextPreferences = body.preferences !== undefined
    ? JSON.stringify(normalizePlaybackPreferences({ ...parseProfilePreferences(existing.preferences), ...body.preferences }))
    : existing.preferences;

  const updated = await db.prepare(
    `UPDATE profiles SET name = ?, avatar_url = ?, is_kids = ?, preferences = ? WHERE id = ? AND user_id = ? AND pin_hash IS ?
     RETURNING ${PROFILE_COLUMNS}`,
  )
    .bind(nextName, nextAvatar, nextIsKids, nextPreferences, profileId, user.id, existing.pin_hash)
    .first<ProfileRow>();

  if (!updated) {
    return c.json({ error: 'Profile PIN changed. Reopen profile settings and try again.', code: 'PIN_CHANGED' }, 409);
  }

  return c.json({ profile: mapProfileRow(updated) });
});

profileRoutes.post('/profiles/:id/verify-pin', async (c) => {
  c.header('Cache-Control', 'no-store');
  const db = c.env.DB;
  const profile = await getOwnedProfileRow(db, c.req.param('id'), c.get('user')!.id);
  if (!profile) {
    return c.json({ error: 'Profile not found.', code: 'NOT_FOUND' }, 404);
  }

  const body = await c.req.json<{ pin?: unknown }>().catch(() => null);
  if (!isProfilePin(body?.pin)) {
    return c.json({ error: 'Enter a 4-digit PIN.', code: 'INVALID_PIN' }, 400);
  }
  if (!profile.pin_hash) {
    return c.json<ProfilePinVerification>({ unlockToken: null });
  }
  if (!await reservePinAttempt(db, profile.id)) {
    return c.json({ error: 'Too many PIN attempts. Try again in a few minutes.', code: 'PIN_RATE_LIMITED' }, 429);
  }
  if (!await matchesProfilePin(body.pin, profile.pin_hash)) {
    return c.json({ error: 'Incorrect PIN.', code: 'INCORRECT_PIN' }, 403);
  }
  return c.json<ProfilePinVerification>({
    unlockToken: await createProfileUnlockToken(profile.id, profile.pin_hash),
  });
});

profileRoutes.put('/profiles/:id/pin', async (c) => {
  c.header('Cache-Control', 'no-store');
  const db = c.env.DB;
  const profile = await getOwnedProfileRow(db, c.req.param('id'), c.get('user')!.id);
  if (!profile) {
    return c.json({ error: 'Profile not found.', code: 'NOT_FOUND' }, 404);
  }

  const body = await c.req.json<ProfilePinUpdate>().catch(() => null);
  if (!body || (body.pin !== null && !isProfilePin(body.pin))) {
    return c.json({ error: 'Enter a 4-digit PIN or choose Remove PIN.', code: 'INVALID_PIN' }, 400);
  }
  if (profile.pin_hash) {
    if (!isProfilePin(body.currentPin)) {
      return c.json({ error: 'Enter your current 4-digit PIN.', code: 'INVALID_PIN' }, 400);
    }
    if (!await reservePinAttempt(db, profile.id)) {
      return c.json({ error: 'Too many PIN attempts. Try again in a few minutes.', code: 'PIN_RATE_LIMITED' }, 429);
    }
    if (!await matchesProfilePin(body.currentPin, profile.pin_hash)) {
      return c.json({ error: 'Incorrect current PIN.', code: 'INCORRECT_PIN' }, 403);
    }
  }

  const nextHash = body.pin === null ? null : await hashProfilePin(body.pin);
  const updated = await db.prepare(`
    UPDATE profiles SET pin_hash = ?
    WHERE id = ? AND user_id = ? AND pin_hash IS ?
    RETURNING ${PROFILE_COLUMNS}
  `).bind(nextHash, profile.id, profile.user_id, profile.pin_hash).first<ProfileRow>();
  if (!updated) {
    return c.json({ error: 'Profile PIN changed. Reopen profile settings and try again.', code: 'PIN_CHANGED' }, 409);
  }
  return c.json({ profile: mapProfileRow(updated) });
});

profileRoutes.delete('/profiles/:id', async (c) => {
  const user = c.get('user')!;
  const profileId = c.req.param('id');
  const existing = await requireOwnedProfile(c.env.DB, profileId, user.id);

  if (!existing) {
    return c.json({ error: 'Profile not found.', code: 'NOT_FOUND' }, 404);
  }

  if (existing.is_admin_profile) {
    return c.json({ error: 'The admin profile can’t be deleted.', code: 'ADMIN_PROFILE' }, 400);
  }
  if (existing.has_pin) {
    return c.json({ error: 'Remove the PIN before deleting this profile.', code: 'PROFILE_LOCKED' }, 403);
  }
  const result = await c.env.DB.prepare(`
    DELETE FROM profiles WHERE id = ? AND user_id = ? AND pin_hash IS NULL
    AND (SELECT COUNT(*) FROM profiles WHERE user_id = ?2) > 1
  `).bind(profileId, user.id).run();
  if (!result.meta.changes) {
    const current = await requireOwnedProfile(c.env.DB, profileId, user.id);
    if (!current) {
      return c.json({ error: 'Profile not found.', code: 'NOT_FOUND' }, 404);
    }
    if (current.has_pin) {
      return c.json({ error: 'Remove the PIN before deleting this profile.', code: 'PROFILE_LOCKED' }, 403);
    }
    return c.json(
      { error: 'Cannot delete your last remaining profile.', code: 'LAST_PROFILE' },
      400,
    );
  }

  return c.json({ deleted: true, id: profileId });
});
