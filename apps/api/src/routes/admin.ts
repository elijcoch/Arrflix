import { Hono } from 'hono';
import {
  type AdminOverviewResponse,
  type AdminDebridItem,
  type AdminDebridItemRef,
  type BulkDeleteDebridFailure,
  type BulkDeleteDebridRequest,
  type BulkDeleteDebridResponse,
  type CreateInviteRequest,
  type DeleteInviteHistoryResponse,
  type DeleteInviteResponse,
  type DeleteUserResponse,
} from '@arrflix/shared';
import { isCloudflareAccessApiConfigured, removeEmailFromCloudflareAccessPolicy } from '../lib/access';
import {
  generateInviteToken,
  INVITE_COLUMNS,
  mapInviteRow,
  mapUserRow,
  type InviteRow,
  type UserRow,
} from '../lib/db';
import { activeDebridProviderId } from '../lib/debrid';
import { isOwnerEmail } from '../lib/owner';
import {
  deleteDebridItem,
  LAST_CLEANUP_KV_KEY,
  listDebridItems,
  runDebridCleanup,
} from '../lib/debridAdmin';
import { requireActiveUser, requireAdmin } from '../middleware/auth';
import type { AppEnv } from '../types';

export const adminRoutes = new Hono<AppEnv>();

adminRoutes.use('/admin/*', requireActiveUser, requireAdmin);
adminRoutes.use('/admin', requireActiveUser, requireAdmin);

adminRoutes.get('/admin/overview', async (c) => {
  const [usersResult, invitesResult, profileCountRow, lastCleanupAt] = await Promise.all([
    c.env.DB.prepare('SELECT id, email, role, status, created_at FROM users ORDER BY created_at DESC').all<UserRow>(),
    c.env.DB.prepare(
      `SELECT ${INVITE_COLUMNS} FROM invites ORDER BY created_at DESC LIMIT 100`,
    ).all<InviteRow>(),
    c.env.DB.prepare('SELECT COUNT(*) AS count FROM profiles').first<{ count: number }>(),
    c.env.CACHE.get(LAST_CLEANUP_KV_KEY),
  ]);

  let debridItems: AdminDebridItem[] = [];
  try {
    debridItems = await listDebridItems(c.env);
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'failed to fetch debrid items for admin overview',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  const users = usersResult.results.map(mapUserRow);
  const invites = invitesResult.results.map(mapInviteRow);

  const nowMs = Date.now();
  const pendingInvitesCount = invites.filter(
    (inv) => !inv.revoked && !inv.usedBy && !inv.usedAt && new Date(inv.expiresAt).getTime() > nowMs,
  ).length;

  const response: AdminOverviewResponse = {
    stats: {
      usersCount: users.length,
      activeUsersCount: users.filter((u) => u.status === 'active').length,
      revokedUsersCount: users.filter((u) => u.status === 'revoked').length,
      pendingInvitesCount,
      profilesCount: profileCountRow?.count ?? 0,
      debridProvider: (() => { try { return activeDebridProviderId(c.env); } catch { return null; } })(),
      debridActiveTorrents: debridItems.filter((item) => item.type === 'torrent').length,
      debridActiveUsenet: debridItems.filter((item) => item.type === 'usenet').length,
      debridTotalBytes: debridItems.reduce((sum, item) => sum + item.sizeBytes, 0),
      debridItems,
      lastCleanupAt,
    },
    users,
    invites,
    cfAccessConfigured: isCloudflareAccessApiConfigured(c.env),
  };

  return c.json(response);
});

adminRoutes.post('/admin/invites', async (c) => {
  const admin = c.get('user')!;
  const body: (CreateInviteRequest & { email?: unknown }) | null = await c.req.json<CreateInviteRequest>()
    .catch(() => c.req.header('Content-Type') ? null : {});
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.email !== undefined) {
    return c.json({ error: 'Reload the Admin Panel to generate a single-use invite link.', code: 'INVALID_INPUT' }, 400);
  }
  if (body.note !== undefined && (typeof body.note !== 'string' || body.note.trim().length > 100)) {
    return c.json({ error: 'Invite notes must be 100 characters or fewer.', code: 'INVALID_INPUT' }, 400);
  }
  const note = body.note?.trim() || null;
  const requestedHours = body.expiresInHours ?? 72;
  if (!Number.isFinite(requestedHours) || typeof requestedHours !== 'number') {
    return c.json({ error: 'Invalid invite expiration.', code: 'INVALID_INPUT' }, 400);
  }
  const expiresInHours = Math.min(Math.max(requestedHours, 1), 24 * 30);
  const expiresAt = new Date(Date.now() + expiresInHours * 3600 * 1000).toISOString();
  const inviteId = crypto.randomUUID();
  const token = generateInviteToken();

  await c.env.DB.prepare(
    "INSERT INTO invites (id, token, note, claim_mode, created_by, expires_at) VALUES (?, ?, ?, 'link', ?, ?)",
  )
    .bind(inviteId, token, note, admin.id, expiresAt)
    .run();

  const created = await c.env.DB.prepare(
    `SELECT ${INVITE_COLUMNS} FROM invites WHERE id = ?`,
  )
    .bind(inviteId)
    .first<InviteRow>();

  const origin = new URL(c.req.url).origin;
  const baseAppUrl = c.env.ALLOWED_ORIGIN?.trim() || origin;
  const inviteUrl = new URL(`/api/invite/${token}`, baseAppUrl).href;

  return c.json(
    {
      invite: mapInviteRow(created!),
      inviteUrl,
    },
    201,
  );
});

adminRoutes.delete('/admin/invites/history', async (c) => {
  const res = await c.env.DB.prepare(
    `DELETE FROM invites
     WHERE revoked = 1
        OR used_by IS NOT NULL
        OR (used_at IS NOT NULL AND claim_id IS NULL)
        OR julianday(expires_at) <= julianday('now')`,
  ).run();

  const body: DeleteInviteHistoryResponse = {
    deletedCount: res.meta.changes ?? 0,
  };
  return c.json(body);
});

adminRoutes.delete('/admin/invites/:id', async (c) => {
  const inviteId = c.req.param('id');
  const permanent = c.req.query('permanent') === '1' || c.req.query('permanent') === 'true';

  if (permanent) {
    const res = await c.env.DB.prepare('DELETE FROM invites WHERE id = ?')
      .bind(inviteId)
      .run();

    if ((res.meta.changes ?? 0) === 0) {
      return c.json({ error: 'Invite not found.', code: 'NOT_FOUND' }, 404);
    }

    const body: DeleteInviteResponse = { deleted: true, id: inviteId };
    return c.json(body);
  }

  const res = await c.env.DB.prepare('UPDATE invites SET revoked = 1 WHERE id = ?')
    .bind(inviteId)
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    return c.json({ error: 'Invite not found.', code: 'NOT_FOUND' }, 404);
  }

  return c.json({ revoked: true, id: inviteId });
});

adminRoutes.delete('/admin/users/:id', async (c) => {
  const admin = c.get('user')!;
  const targetUserId = c.req.param('id');

  if (targetUserId === admin.id) {
    return c.json({ error: 'You cannot delete your own admin account.', code: 'CANNOT_DELETE_SELF' }, 400);
  }

  const target = await c.env.DB.prepare(
    'SELECT id, email, role, status, created_at FROM users WHERE id = ?',
  )
    .bind(targetUserId)
    .first<UserRow>();

  if (!target) {
    return c.json({ error: 'User not found.', code: 'NOT_FOUND' }, 404);
  }

  if (isOwnerEmail(c.env, target.email) || target.role === 'admin') {
    return c.json({ error: 'You cannot delete the designated admin account.', code: 'CANNOT_DELETE_ADMIN' }, 400);
  }

  await c.env.DB.batch([
    c.env.DB.prepare(
      'DELETE FROM profile_pin_attempts WHERE profile_id IN (SELECT id FROM profiles WHERE user_id = ?)',
    ).bind(targetUserId),
    c.env.DB.prepare(
      'DELETE FROM watch_history WHERE profile_id IN (SELECT id FROM profiles WHERE user_id = ?)',
    ).bind(targetUserId),
    c.env.DB.prepare(
      'DELETE FROM my_list WHERE profile_id IN (SELECT id FROM profiles WHERE user_id = ?)',
    ).bind(targetUserId),
    c.env.DB.prepare('DELETE FROM profiles WHERE user_id = ?').bind(targetUserId),
    c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetUserId),
    c.env.DB.prepare('DELETE FROM pairing_codes WHERE user_id = ?').bind(targetUserId),
    c.env.DB.prepare('UPDATE invites SET revoked = 1 WHERE email = ? AND used_by IS NULL').bind(target.email),
    c.env.DB.prepare('UPDATE invites SET used_by = NULL WHERE used_by = ?').bind(targetUserId),
    c.env.DB.prepare('DELETE FROM users WHERE id = ?').bind(targetUserId),
  ]);

  const cfResult = await removeEmailFromCloudflareAccessPolicy(c.env, target.email);

  const body: DeleteUserResponse = {
    deleted: true,
    id: targetUserId,
    email: target.email,
    cfAccessSynced: cfResult.synced,
  };
  return c.json(body);
});

adminRoutes.patch('/admin/users/:id/revoke', async (c) => {
  const admin = c.get('user')!;
  const targetUserId = c.req.param('id');

  if (targetUserId === admin.id) {
    return c.json({ error: 'You cannot revoke your own admin access.', code: 'CANNOT_REVOKE_SELF' }, 400);
  }

  const target = await c.env.DB.prepare(
    'SELECT id, email, role, status, created_at FROM users WHERE id = ?',
  )
    .bind(targetUserId)
    .first<UserRow>();

  if (!target) {
    return c.json({ error: 'User not found.', code: 'NOT_FOUND' }, 404);
  }

  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET status = 'revoked' WHERE id = ?").bind(targetUserId),
    c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetUserId),
    c.env.DB.prepare('DELETE FROM pairing_codes WHERE user_id = ?').bind(targetUserId),
    c.env.DB.prepare(
      'UPDATE invites SET revoked = 1 WHERE email = ? AND used_by IS NULL',
    ).bind(target.email),
  ]);

  const updated = await c.env.DB.prepare(
    'SELECT id, email, role, status, created_at FROM users WHERE id = ?',
  )
    .bind(targetUserId)
    .first<UserRow>();

  return c.json({ user: mapUserRow(updated!) });
});

adminRoutes.patch('/admin/users/:id/restore', async (c) => {
  const targetUserId = c.req.param('id');
  const res = await c.env.DB.prepare("UPDATE users SET status = 'active' WHERE id = ?")
    .bind(targetUserId)
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    return c.json({ error: 'User not found.', code: 'NOT_FOUND' }, 404);
  }

  const updated = await c.env.DB.prepare(
    'SELECT id, email, role, status, created_at FROM users WHERE id = ?',
  )
    .bind(targetUserId)
    .first<UserRow>();

  return c.json({ user: mapUserRow(updated!) });
});

adminRoutes.patch('/admin/users/:id/role', async (c) => {
  const admin = c.get('user')!;
  const targetUserId = c.req.param('id');
  const body = await c.req.json<{ role?: 'admin' | 'member' }>();

  if (body.role !== 'admin' && body.role !== 'member') {
    return c.json({ error: 'Role must be admin or member.', code: 'INVALID_INPUT' }, 400);
  }

  if (targetUserId === admin.id && body.role !== 'admin') {
    return c.json({ error: 'You cannot demote your own admin role.', code: 'CANNOT_DEMOTE_SELF' }, 400);
  }

  if (targetUserId !== admin.id && body.role === 'admin') {
    return c.json({ error: 'Only the designated owner can be an administrator.', code: 'FORBIDDEN' }, 403);
  }

  const res = await c.env.DB.prepare('UPDATE users SET role = ? WHERE id = ?')
    .bind(body.role, targetUserId)
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    return c.json({ error: 'User not found.', code: 'NOT_FOUND' }, 404);
  }

  const updated = await c.env.DB.prepare(
    'SELECT id, email, role, status, created_at FROM users WHERE id = ?',
  )
    .bind(targetUserId)
    .first<UserRow>();

  return c.json({ user: mapUserRow(updated!) });
});

adminRoutes.get('/admin/debrid', async (c) => {
  try {
    const items = await listDebridItems(c.env);
    return c.json({ items });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Failed to list debrid downloads.', code: 'DEBRID_ERROR' },
      502,
    );
  }
});

adminRoutes.post('/admin/debrid/cleanup', async (c) => {
  const body = await c.req
    .json<{ forceExpiredOnly?: boolean; maxAgeHours?: number }>()
    .catch(() => ({}) as { forceExpiredOnly?: boolean; maxAgeHours?: number });

  const result = await runDebridCleanup(c.env, {
    forceExpiredOnly: body.forceExpiredOnly ?? false,
    maxAgeHours: body.maxAgeHours,
  });

  return c.json(result);
});

adminRoutes.post('/admin/debrid/bulk-delete', async (c) => {
  const body = await c.req
    .json<Partial<BulkDeleteDebridRequest> | null>()
    .catch(() => null);

  if (!body || !Array.isArray(body.items) || body.items.length === 0 || body.items.length > 100) {
    return c.json(
      { error: 'Provide between 1 and 100 downloads to delete.', code: 'INVALID_INPUT' },
      400,
    );
  }

  const uniqueItems = new Map<string, AdminDebridItemRef>();
  for (const entry of body.items) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      (entry.type !== 'torrent' && entry.type !== 'usenet') ||
      typeof entry.id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(entry.id)
    ) {
      return c.json({ error: 'Invalid download reference.', code: 'INVALID_INPUT' }, 400);
    }
    uniqueItems.set(`${entry.type}:${entry.id}`, { type: entry.type, id: entry.id });
  }

  const targets = [...uniqueItems.values()];
  const deleted: AdminDebridItemRef[] = [];
  const failed: BulkDeleteDebridFailure[] = [];

  const CONCURRENCY = 4;
  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const batch = targets.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map(async (item) => {
        await deleteDebridItem(c.env, item.type, item.id);
        return item;
      }),
    );
    for (let j = 0; j < results.length; j += 1) {
      const res = results[j]!;
      const item = batch[j]!;
      if (res.status === 'fulfilled') {
        deleted.push(item);
      } else {
        failed.push({
          ...item,
          error: res.reason instanceof Error ? res.reason.message : 'Delete failed.',
        });
      }
    }
  }

  const response: BulkDeleteDebridResponse = {
    deletedCount: deleted.length,
    failedCount: failed.length,
    deleted,
    failed,
  };
  return c.json(response);
});

adminRoutes.delete('/admin/debrid/:type/:id', async (c) => {
  const itemType = c.req.param('type');
  const itemId = c.req.param('id');

  if ((itemType !== 'torrent' && itemType !== 'usenet') || !/^[A-Za-z0-9_-]{1,80}$/.test(itemId)) {
    return c.json({ error: 'Invalid download reference.', code: 'INVALID_INPUT' }, 400);
  }

  try {
    await deleteDebridItem(c.env, itemType, itemId);
    return c.json({ deleted: true, type: itemType, id: itemId });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Failed to delete download.', code: 'DEBRID_ERROR' },
      502,
    );
  }
});
