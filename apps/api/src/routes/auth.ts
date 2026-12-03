import type { DeviceSession, PairingCodeResponse, SignOutResponse } from '@arrflix/shared';
import { Hono } from 'hono';
import { isAccessConfigured } from '../lib/access';
import { serverFeatures } from '../lib/features';
import {
  ensureAdminProfile,
  INVITE_COLUMNS,
  listProfiles,
  mapUserRow,
  type InviteRow,
  type UserRow,
} from '../lib/db';
import { isOwnerEmail, ownerProfileName } from '../lib/owner';
import { clearSessionCookie, deleteSessionByToken, randomCode, sha256Hex } from '../lib/sessions';
import { requireActiveUser } from '../middleware/auth';
import type { AppEnv } from '../types';

export const authRoutes = new Hono<AppEnv>();

authRoutes.get('/auth/me', async (c) => {
  const user = c.get('user');
  const email = c.get('authEmail');
  const devMode = c.get('devMode');

  if (!user) {
    return c.json(
      {
        error: 'An invite is required to access Arrflix.',
        code: 'INVITE_REQUIRED',
        details: { email, devMode },
      },
      403,
    );
  }

  let profiles = await listProfiles(c.env.DB, user.id);
  if (profiles.length === 0 && isOwnerEmail(c.env, user.email)) {
    profiles = await ensureAdminProfile(c.env.DB, user.id, ownerProfileName(c.env));
  }

  return c.json({
    user,
    profiles,
    devMode,
    features: serverFeatures(c.env),
  });
});

authRoutes.get('/invites/preview/:token', async (c) => {
  const token = c.req.param('token').trim();
  const authEmail = c.get('authEmail');
  const existingUser = c.get('user');

  const invite = await c.env.DB.prepare(
    `SELECT ${INVITE_COLUMNS} FROM invites WHERE token = ? AND claim_mode = 'legacy'`,
  )
    .bind(token)
    .first<InviteRow>();

  if (!invite) {
    return c.json({ status: 'not_found', valid: false, authEmail });
  }
  if (invite.revoked === 1) {
    return c.json({ status: 'revoked', valid: false, authEmail });
  }
  if (invite.used_by || invite.used_at) {
    return c.json({ status: 'used', valid: false, authEmail, alreadyMember: Boolean(existingUser) });
  }
  if (new Date(invite.expires_at).getTime() <= Date.now()) {
    return c.json({ status: 'expired', valid: false, authEmail });
  }
  if (invite.email && invite.email.toLowerCase() !== authEmail.toLowerCase()) {
    return c.json({
      status: 'email_mismatch',
      valid: false,
      authEmail,
      invitedEmail: invite.email,
    });
  }

  return c.json({
    status: 'valid',
    valid: true,
    authEmail,
    invitedEmail: invite.email,
    expiresAt: invite.expires_at,
    alreadyMember: Boolean(existingUser),
  });
});

authRoutes.post('/invites/accept', async (c) => {
  const authEmail = c.get('authEmail');
  const devMode = c.get('devMode');
  const existingUser = c.get('user');

  if (existingUser) {
    const profiles = await listProfiles(c.env.DB, existingUser.id);
    return c.json({ user: existingUser, profiles, devMode, features: serverFeatures(c.env) });
  }

  let body: { token?: string } = {};
  try {
    body = await c.req.json<{ token?: string }>();
  } catch {
    body = {};
  }

  const token = body.token?.trim() || '';
  let invite: InviteRow | null = null;

  if (token) {
    invite = await c.env.DB.prepare(
      `SELECT ${INVITE_COLUMNS} FROM invites WHERE token = ? AND claim_mode = 'legacy'`,
    )
      .bind(token)
      .first<InviteRow>();
  } else {
    // Allow email-matched invite redemption if no explicit token was supplied
    invite = await c.env.DB.prepare(
      `SELECT ${INVITE_COLUMNS}
       FROM invites
       WHERE email = ? AND claim_mode = 'legacy' AND used_by IS NULL AND used_at IS NULL AND revoked = 0
       AND julianday(expires_at) > julianday('now')
       ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(authEmail)
      .first<InviteRow>();
  }

  if (!invite) {
    return c.json({ error: 'Invite code not found.', code: 'INVITE_INVALID' }, 404);
  }
  if (invite.revoked === 1) {
    return c.json({ error: 'This invite has been revoked.', code: 'INVITE_REVOKED' }, 403);
  }
  if (invite.used_by || invite.used_at) {
    return c.json({ error: 'This invite has already been used.', code: 'INVITE_USED' }, 409);
  }
  if (new Date(invite.expires_at).getTime() <= Date.now()) {
    return c.json({ error: 'This invite has expired.', code: 'INVITE_EXPIRED' }, 410);
  }
  if (invite.email && invite.email.toLowerCase() !== authEmail.toLowerCase()) {
    return c.json(
      {
        error: `This invite is restricted to ${invite.email}. You signed in as ${authEmail}.`,
        code: 'INVITE_EMAIL_MISMATCH',
      },
      403,
    );
  }

  const newUserId = crypto.randomUUID();
  try {
    await c.env.DB.prepare(
      "INSERT INTO users (id, email, role, status) VALUES (?, ?, 'member', 'active')",
    )
      .bind(newUserId, authEmail)
      .run();
  } catch {
    return c.json({ error: 'Account already exists.', code: 'USER_EXISTS' }, 409);
  }

  const claimResult = await c.env.DB.prepare(
    `UPDATE invites
     SET used_by = ?, used_at = datetime('now')
     WHERE id = ? AND used_by IS NULL AND used_at IS NULL AND revoked = 0
     AND claim_mode = 'legacy' AND julianday(expires_at) > julianday('now')`,
  )
    .bind(newUserId, invite.id)
    .run();

  if (claimResult.meta.changes !== 1) {
    await c.env.DB.prepare('DELETE FROM users WHERE id = ?').bind(newUserId).run();
    return c.json({ error: 'Invite was already claimed.', code: 'INVITE_USED' }, 409);
  }

  const createdUser = await c.env.DB.prepare(
    'SELECT id, email, role, status, created_at FROM users WHERE id = ?',
  )
    .bind(newUserId)
    .first<UserRow>();

  if (!createdUser) {
    return c.json({ error: 'Failed to load created user.', code: 'INTERNAL_ERROR' }, 500);
  }

  return c.json(
    {
      user: mapUserRow(createdUser),
      profiles: [],
      devMode,
      features: serverFeatures(c.env),
    },
    201,
  );
});

const PAIRING_CODE_TTL_SECONDS = 10 * 60;

/** Create a short code another device can enter to sign in as this user. */
authRoutes.post('/auth/pair/start', requireActiveUser, async (c) => {
  const user = c.get('user')!;
  const db = c.env.DB;
  const now = Math.floor(Date.now() / 1000);
  await db.prepare('DELETE FROM pairing_codes WHERE user_id = ? OR expires_at <= ?').bind(user.id, now).run();
  const code = randomCode(8);
  const expires = now + PAIRING_CODE_TTL_SECONDS;
  await db.prepare('INSERT INTO pairing_codes (code_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .bind(await sha256Hex(code), user.id, expires).run();
  c.header('Cache-Control', 'no-store');
  return c.json<PairingCodeResponse>({ code, expiresAt: new Date(expires * 1000).toISOString() });
});

authRoutes.post('/auth/logout', async (c) => {
  const token = c.get('sessionToken');
  if (token) await deleteSessionByToken(c.env.DB, token);
  clearSessionCookie(c);
  return c.json<SignOutResponse>({
    ok: true,
    redirectTo: isAccessConfigured(c.env) ? '/cdn-cgi/access/logout' : null,
  });
});

authRoutes.get('/auth/sessions', requireActiveUser, async (c) => {
  const user = c.get('user')!;
  const token = c.get('sessionToken');
  const currentId = token ? await sha256Hex(token) : null;
  const rows = await c.env.DB.prepare(
    'SELECT id, label, created_at, last_seen_at FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC LIMIT 50',
  ).bind(user.id).all<{ id: string; label: string | null; created_at: string; last_seen_at: string }>();
  const toIso = (value: string) => (value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return c.json<{ sessions: DeviceSession[] }>({
    sessions: rows.results.map((row) => ({
      id: row.id.slice(0, 16),
      label: row.label,
      createdAt: toIso(row.created_at),
      lastSeenAt: toIso(row.last_seen_at),
      current: row.id === currentId,
    })),
  });
});

authRoutes.delete('/auth/sessions/:id', requireActiveUser, async (c) => {
  const prefix = c.req.param('id');
  if (!/^[0-9a-f]{16}$/.test(prefix)) return c.json({ error: 'Invalid session ID.', code: 'INVALID_INPUT' }, 400);
  const res = await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND substr(id, 1, 16) = ?")
    .bind(c.get('user')!.id, prefix).run();
  return c.json({ deleted: (res.meta.changes ?? 0) > 0 });
});
