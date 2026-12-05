import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  HardDrive,
  RefreshCw,
  ShieldBan,
  ShieldCheck,
  Ticket,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { DEBRID_PROVIDER_LABELS, type AdminDebridItem, type AdminOverviewResponse, type Invite, type User } from '@arrflix/shared';
import { useModalDialog } from '../hooks/useModalDialog';
import { api, ApiError } from '../lib/api';
import { formatBytes } from '../lib/tmdbImages';
import { LiveAddonsAdmin } from './LiveAddonsAdmin';

interface AdminDashboardProps {
  currentUser: User;
  profileId: string;
}

type InviteStatusLabel = 'Pending' | 'Claimed' | 'Revoked' | 'Expired';

type PendingConfirmAction =
  | { kind: 'delete-user'; user: User }
  | { kind: 'clear-invite-history'; count: number }
  | { kind: 'bulk-delete-debrid'; items: AdminDebridItem[] };

const DEBRID_BULK_BATCH_SIZE = 25;

function getDebridItemKey(item: Pick<AdminDebridItem, 'type' | 'id'>): string {
  return `${item.type}:${item.id}`;
}

function getInviteStatusLabel(inv: Invite, nowMs: number): InviteStatusLabel {
  if (inv.revoked) return 'Revoked';
  if (inv.usedAt || inv.usedBy) return 'Claimed';
  if (new Date(inv.expiresAt).getTime() <= nowMs) return 'Expired';
  return 'Pending';
}

export function AdminDashboard({ currentUser, profileId }: AdminDashboardProps) {
  const [data, setData] = useState<AdminOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Invite form state
  const [inviteNote, setInviteNote] = useState('');
  const [expiresHours, setExpiresHours] = useState(72);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [generatedLink, setGeneratedLink] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState<{ key: string } | null>(null);
  const [cleaning, setCleaning] = useState(false);

  // Selection, mutation, and confirmation state
  const [selectedDebridKeys, setSelectedDebridKeys] = useState<Set<string>>(() => new Set());
  const [deletingInviteId, setDeletingInviteId] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmAction | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const selectAllRef = useRef<HTMLInputElement>(null);
  const confirmDialogRef = useRef<HTMLDialogElement>(null);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const overview = await api.getAdminOverview(profileId);
      setData(overview);
      const validKeys = new Set(overview.stats.debridItems.map(getDebridItemKey));
      setSelectedDebridKeys((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set<string>();
        for (const key of prev) {
          if (validKeys.has(key)) next.add(key);
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load admin overview.');
    } finally {
      setLoading(false);
    }
  }, [profileId]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (!copiedLink) return;
    const timer = window.setTimeout(() => setCopiedLink(null), 2500);
    return () => window.clearTimeout(timer);
  }, [copiedLink]);

  useModalDialog(
    confirmDialogRef,
    Boolean(pendingConfirm),
    () => {
      if (!confirmBusy) setPendingConfirm(null);
    },
    !confirmBusy,
  );

  const debridItems = data?.stats.debridItems ?? [];
  const debridLabel = data?.stats.debridProvider ? DEBRID_PROVIDER_LABELS[data.stats.debridProvider] : 'Debrid';
  const selectedDebridItems = debridItems.filter((item) =>
    selectedDebridKeys.has(getDebridItemKey(item)),
  );
  const allDebridSelected =
    debridItems.length > 0 && selectedDebridItems.length === debridItems.length;
  const someDebridSelected =
    selectedDebridItems.length > 0 && !allDebridSelected;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someDebridSelected;
    }
  }, [someDebridSelected, debridItems.length]);

  const handleCreateInvite = async (e: FormEvent) => {
    e.preventDefault();
    if (creatingInvite) return;
    setCreatingInvite(true);
    setStatusMessage(null);
    try {
      const request = api.createInvite(profileId, {
        note: inviteNote.trim() || undefined,
        expiresInHours: expiresHours,
      });
      // Starting the clipboard write with the click also supports browsers that require user activation.
      const clipboard = (async () => {
        if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return false;
        try {
          await navigator.clipboard.write([new ClipboardItem({
            'text/plain': request.then(({ inviteUrl }) => new Blob([inviteUrl], { type: 'text/plain' })),
          })]);
          return true;
        } catch {
          return false;
        }
      })();
      const { inviteUrl } = await request;
      setGeneratedLink(inviteUrl);
      setInviteNote('');
      if (await clipboard) setCopiedLink({ key: 'generated' });
      else await copyLink(inviteUrl, 'generated');
      await loadOverview();
    } catch (err) {
      setStatusMessage(err instanceof ApiError ? err.message : 'Failed to generate invite.');
    } finally {
      setCreatingInvite(false);
    }
  };

  const copyLink = async (url: string, key: string) => {
    setStatusMessage(null);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedLink({ key });
    } catch {
      setCopiedLink(null);
      setStatusMessage('Could not copy the invite link. Check your browser’s clipboard permissions and try again.');
    }
  };

  const copyPendingInvite = (invite: Invite) => {
    const url = new URL(invite.claimMode === 'link' ? `/api/invite/${invite.token}` : '/', window.location.origin);
    if (invite.claimMode !== 'link') url.searchParams.set('invite', invite.token);
    return copyLink(url.href, invite.id);
  };

  const handleRevokeUser = async (userId: string) => {
    try {
      await api.revokeUser(profileId, userId);
      setStatusMessage('User access revoked immediately.');
      await loadOverview();
    } catch (err) {
      setStatusMessage(err instanceof ApiError ? err.message : 'Failed to revoke user.');
    }
  };

  const handleRestoreUser = async (userId: string) => {
    try {
      await api.restoreUser(profileId, userId);
      setStatusMessage('User access restored.');
      await loadOverview();
    } catch (err) {
      setStatusMessage(err instanceof ApiError ? err.message : 'Failed to restore user.');
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    try {
      await api.revokeInvite(profileId, inviteId);
      await loadOverview();
    } catch (err) {
      setStatusMessage(err instanceof ApiError ? err.message : 'Failed to revoke invite.');
    }
  };

  const handleDeleteInvite = async (inviteId: string) => {
    if (deletingInviteId) return;
    setDeletingInviteId(inviteId);
    try {
      await api.deleteInvite(profileId, inviteId);
      setStatusMessage('Removed invite from history.');
      await loadOverview();
    } catch (err) {
      setStatusMessage(err instanceof ApiError ? err.message : 'Failed to remove invite.');
    } finally {
      setDeletingInviteId(null);
    }
  };

  const handleCleanup = async () => {
    setCleaning(true);
    try {
      const res = await api.runDebridCleanup(profileId);
      setStatusMessage(
        `Cleanup finished: removed ${res.deletedCount} item(s), preserved ${res.skippedActiveCount} active stream(s).`,
      );
      await loadOverview();
    } catch (err) {
      setStatusMessage(err instanceof ApiError ? err.message : 'Cleanup failed.');
    } finally {
      setCleaning(false);
    }
  };

  const handleDeleteDebridItem = async (type: 'torrent' | 'usenet', id: string) => {
    try {
      await api.deleteDebridItem(profileId, type, id);
      const removedKey = getDebridItemKey({ type, id });
      setSelectedDebridKeys((prev) => {
        if (!prev.has(removedKey)) return prev;
        const next = new Set(prev);
        next.delete(removedKey);
        return next;
      });
      setStatusMessage(`Removed ${type} ${id} from ${debridLabel}.`);
      await loadOverview();
    } catch (err) {
      setStatusMessage(err instanceof ApiError ? err.message : 'Delete failed.');
    }
  };

  const toggleSelectDebridItem = (key: string) => {
    setSelectedDebridKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAllDebrid = () => {
    if (allDebridSelected) {
      setSelectedDebridKeys(new Set());
    } else {
      setSelectedDebridKeys(new Set(debridItems.map(getDebridItemKey)));
    }
  };

  const executeConfirmedAction = async () => {
    if (!pendingConfirm || confirmBusy) return;
    setConfirmBusy(true);

    try {
      if (pendingConfirm.kind === 'delete-user') {
        const res = await api.deleteUser(profileId, pendingConfirm.user.id);
        const cfNote =
          data?.cfAccessConfigured && res.cfAccessSynced === false
            ? ' Remove their email manually in Cloudflare Access if still listed.'
            : '';
        setStatusMessage(`Permanently removed ${res.email} and their profile data.${cfNote}`);
        setPendingConfirm(null);
        await loadOverview();
        return;
      }

      if (pendingConfirm.kind === 'clear-invite-history') {
        const res = await api.deleteInviteHistory(profileId);
        setStatusMessage(`Removed ${res.deletedCount} old invite(s) from history.`);
        setPendingConfirm(null);
        await loadOverview();
        return;
      }

      const targetItems = pendingConfirm.items;
      let totalDeleted = 0;
      const deletedKeys = new Set<string>();
      const failures: Array<{ type: 'torrent' | 'usenet'; id: string; error: string }> = [];

      for (let i = 0; i < targetItems.length; i += DEBRID_BULK_BATCH_SIZE) {
        const batch = targetItems
          .slice(i, i + DEBRID_BULK_BATCH_SIZE)
          .map((item) => ({ type: item.type, id: item.id }));
        const res = await api.bulkDeleteDebridItems(profileId, batch);
        totalDeleted += res.deletedCount;
        for (const removed of res.deleted) {
          deletedKeys.add(getDebridItemKey(removed));
        }
        failures.push(...res.failed);
      }

      setSelectedDebridKeys((prev) => {
        const next = new Set(prev);
        for (const key of deletedKeys) next.delete(key);
        return next;
      });

      if (failures.length === 0) {
        setStatusMessage(`Removed ${totalDeleted} ${debridLabel} item(s).`);
      } else if (totalDeleted > 0) {
        setStatusMessage(
          `Removed ${totalDeleted} ${debridLabel} item(s); ${failures.length} failed (${failures[0]?.error}).`,
        );
      } else {
        setStatusMessage(
          `Failed to remove ${failures.length} ${debridLabel} item(s): ${failures[0]?.error}`,
        );
      }

      setPendingConfirm(null);
      await loadOverview();
    } catch (err) {
      setStatusMessage(err instanceof ApiError ? err.message : 'Action failed.');
      setPendingConfirm(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  if (loading && !data) {
    return (
      <main className="mx-auto max-w-6xl px-4 pt-24 pb-24 sm:px-8">
        <p className="text-sm text-[#B3B3B3]">Loading Admin Console…</p>
      </main>
    );
  }

  if (error || !data) {
    return (
      <main className="mx-auto max-w-6xl px-4 pt-24 pb-24 sm:px-8">
        <p className="text-sm text-[#ff8b8f]">{error || 'Unable to load admin data.'}</p>
      </main>
    );
  }

  const nowMs = Date.now();
  const oldInvitesCount = data.invites.filter(
    (inv) => getInviteStatusLabel(inv, nowMs) !== 'Pending',
  ).length;

  const confirmContent = (() => {
    if (!pendingConfirm) return null;
    if (pendingConfirm.kind === 'delete-user') {
      return {
        title: `Remove ${pendingConfirm.user.email}?`,
        description:
          'This permanently deletes the user account along with all of their profiles, watch history, and My List items. They will need a new invite to rejoin.',
        confirmLabel: confirmBusy ? 'Removing…' : 'Remove User',
      };
    }
    if (pendingConfirm.kind === 'clear-invite-history') {
      return {
        title: `Clear ${pendingConfirm.count} old invite${pendingConfirm.count === 1 ? '' : 's'}?`,
        description:
          'This permanently deletes all claimed, revoked, and expired invites from history. Active pending invites will stay untouched.',
        confirmLabel: confirmBusy ? 'Clearing…' : 'Clear Old Invites',
      };
    }
    const count = pendingConfirm.items.length;
    return {
      title: `Delete ${count} selected ${debridLabel} item${count === 1 ? '' : 's'}?`,
      description:
        `This immediately removes the selected downloads from your ${debridLabel} account.`,
      confirmLabel: confirmBusy ? 'Deleting…' : `Delete ${count} Item${count === 1 ? '' : 's'}`,
    };
  })();

  return (
    <main className="mx-auto max-w-6xl space-y-8 px-4 pt-24 pb-24 sm:px-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">
            Admin Console
          </h1>
          <p className="mt-1 text-sm text-[#B3B3B3]">
            Manage members, invites, profiles, Live TV sources and guide listings, and {debridLabel} downloads.
          </p>
        </div>
        <button
          type="button"
          onClick={loadOverview}
          className="inline-flex items-center gap-2 rounded border border-white/20 bg-[#181818] px-4 py-2 text-sm font-medium text-white hover:border-white/50"
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          Refresh
        </button>
      </div>

      {statusMessage && (
        <div
          role="status"
          className="rounded border border-white/15 bg-[#181818] px-4 py-3 text-sm text-white"
        >
          {statusMessage}
        </div>
      )}

      {/* KPI Cards */}
      <section className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <div className="rounded-lg border border-white/10 bg-[#181818] p-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-[#B3B3B3]">
            Active Users
          </p>
          <p className="mt-2 text-2xl font-bold text-white">
            {data.stats.activeUsersCount}{' '}
            <span className="text-sm font-normal text-[#B3B3B3]">
              / {data.stats.usersCount}
            </span>
          </p>
        </div>
        <div className="rounded-lg border border-white/10 bg-[#181818] p-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-[#B3B3B3]">
            Pending Invites
          </p>
          <p className="mt-2 text-2xl font-bold text-white">{data.stats.pendingInvitesCount}</p>
        </div>
        <div className="rounded-lg border border-white/10 bg-[#181818] p-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-[#B3B3B3]">
            Total Profiles
          </p>
          <p className="mt-2 text-2xl font-bold text-white">{data.stats.profilesCount}</p>
        </div>
        <div className="rounded-lg border border-white/10 bg-[#181818] p-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-[#B3B3B3]">
            {debridLabel} Downloads
          </p>
          <p className="mt-2 text-2xl font-bold text-white">
            {data.stats.debridActiveTorrents + data.stats.debridActiveUsenet}{' '}
            <span className="text-sm font-normal text-[#B3B3B3]">
              ({formatBytes(data.stats.debridTotalBytes)})
            </span>
          </p>
        </div>
      </section>

      {/* Invite Generator */}
      <section className="rounded-lg border border-white/10 bg-[#181818] p-6">
        <div className="flex items-center gap-2">
          <UserPlus className="h-5 w-5 text-[#E50914]" aria-hidden="true" />
          <h2 className="text-lg font-bold text-white">Generate One-Time Invite</h2>
        </div>

        <form onSubmit={handleCreateInvite} className="mt-4 grid gap-4 sm:grid-cols-4 sm:items-end">
          <div className="sm:col-span-2">
            <label htmlFor="admin-invite-note" className="block text-xs font-semibold uppercase tracking-wider text-[#B3B3B3]">
              Note or Name (Optional)
            </label>
            <input
              id="admin-invite-note"
              type="text"
              value={inviteNote}
              onChange={(e) => setInviteNote(e.target.value)}
              maxLength={100}
              placeholder="e.g. Jake"
              className="mt-1.5 w-full rounded border border-white/20 bg-[#141414] px-3.5 py-2.5 text-sm text-white placeholder:text-white/35"
            />
          </div>

          <div>
            <label htmlFor="admin-invite-expiry" className="block text-xs font-semibold uppercase tracking-wider text-[#B3B3B3]">
              Expires In
            </label>
            <select
              id="admin-invite-expiry"
              value={expiresHours}
              onChange={(e) => setExpiresHours(Number(e.target.value))}
              className="mt-1.5 w-full rounded border border-white/20 bg-[#141414] px-3.5 py-2.5 text-sm text-white"
            >
              <option value={24}>24 Hours</option>
              <option value={72}>3 Days</option>
              <option value={168}>7 Days</option>
              <option value={720}>30 Days</option>
            </select>
          </div>

          <button
            type="submit"
            disabled={creatingInvite}
            className="brand-action min-h-11 rounded px-5 text-sm font-bold transition-shadow disabled:opacity-60"
          >
            {creatingInvite ? 'Generating…' : 'Generate Invite Link'}
          </button>
        </form>

        {generatedLink && (
          <div className="mt-4 rounded border border-white/15 bg-[#141414] p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <code className="break-all text-xs text-emerald-300">{generatedLink}</code>
              <button
                type="button"
                onClick={() => copyLink(generatedLink, 'generated')}
                className="inline-flex items-center gap-1.5 rounded bg-white px-3 py-1.5 text-xs font-bold text-black"
              >
                {copiedLink?.key === 'generated' ? (
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {copiedLink?.key === 'generated' ? 'Copied!' : 'Copy Link'}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Users Table */}
      <section className="rounded-lg border border-white/10 bg-[#181818] p-6">
        <div className="flex items-center gap-2">
          <Users className="h-5 w-5 text-[#E50914]" aria-hidden="true" />
          <h2 id="admin-users-heading" className="text-lg font-bold text-white">
            Users ({data.users.length})
          </h2>
        </div>
        <div
          tabIndex={0}
          role="region"
          aria-labelledby="admin-users-heading"
          className="mt-4 overflow-x-auto"
        >
          <table className="w-full text-left text-sm">
            <thead className="border-b border-white/10 text-xs uppercase text-[#B3B3B3]">
              <tr>
                <th scope="col" className="pb-3 pr-4">Email</th>
                <th scope="col" className="pb-3 pr-4">Role</th>
                <th scope="col" className="pb-3 pr-4">Status</th>
                <th scope="col" className="pb-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/10">
              {data.users.map((u) => {
                const roleBadge = `rounded px-2 py-0.5 text-xs font-bold uppercase ${
                  u.role === 'admin' ? 'bg-[#E50914]/20 text-[#ff8b8f]' : 'bg-white/10 text-[#E5E5E5]'
                }`;

                return (
                  <tr key={u.id}>
                    <td className="py-3 pr-4 font-medium text-white">{u.email}</td>
                    <td className="py-3 pr-4">
                      <span className={roleBadge}>{u.role}</span>
                    </td>
                    <td className="py-3 pr-4">
                      <span
                        className={`rounded px-2 py-0.5 text-xs font-semibold ${
                          u.status === 'active'
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : 'bg-red-500/20 text-red-300'
                        }`}
                      >
                        {u.status}
                      </span>
                    </td>
                    <td className="py-3 text-right">
                      {u.id === currentUser.id ? (
                        <span className="text-xs text-[#B3B3B3]">Current Admin</span>
                      ) : (
                        <div className="flex justify-end gap-2 whitespace-nowrap">
                          {u.status === 'active' ? (
                            <button
                              type="button"
                              onClick={() => handleRevokeUser(u.id)}
                              className="inline-flex items-center gap-1 rounded border border-red-500/40 px-3 py-1 text-xs font-semibold text-red-300 hover:bg-red-500/15"
                            >
                              <ShieldBan className="h-3.5 w-3.5" aria-hidden="true" />
                              Revoke
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => handleRestoreUser(u.id)}
                              className="inline-flex items-center gap-1 rounded border border-emerald-500/40 px-3 py-1 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/15"
                            >
                              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                              Restore
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setPendingConfirm({ kind: 'delete-user', user: u })}
                            aria-label={`Remove ${u.email}`}
                            className="inline-flex items-center gap-1 rounded border border-white/20 px-3 py-1 text-xs font-semibold text-red-300 hover:border-red-500 hover:bg-red-500/15"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            Remove
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Invites History & Active Links */}
      <section className="rounded-lg border border-white/10 bg-[#181818] p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <Ticket className="h-5 w-5 text-[#E50914]" aria-hidden="true" />
            <h2 id="admin-invites-heading" className="text-lg font-bold text-white">
              Invites ({data.invites.length})
            </h2>
          </div>
          {oldInvitesCount > 0 && (
            <button
              type="button"
              onClick={() =>
                setPendingConfirm({ kind: 'clear-invite-history', count: oldInvitesCount })
              }
              className="inline-flex items-center gap-1.5 rounded border border-red-500/40 px-3 py-1.5 text-xs font-semibold text-red-300 hover:bg-red-500/15"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              Clear Old Invites ({oldInvitesCount})
            </button>
          )}
        </div>
        <div
          tabIndex={0}
          role="region"
          aria-labelledby="admin-invites-heading"
          className="mt-4 overflow-x-auto"
        >
          <table className="w-full text-left text-sm">
            <thead className="border-b border-white/10 text-xs uppercase text-[#B3B3B3]">
              <tr>
                <th scope="col" className="pb-3 pr-4">Note</th>
                <th scope="col" className="pb-3 pr-4">Status</th>
                <th scope="col" className="pb-3 pr-4">Email</th>
                <th scope="col" className="pb-3 pr-4">Claimed or Expires</th>
                <th scope="col" className="pb-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/10">
              {data.invites.map((inv) => {
                const statusLabel = getInviteStatusLabel(inv, nowMs);
                const removingThis = deletingInviteId === inv.id;

                return (
                  <tr key={inv.id}>
                    <td className="py-3 pr-4 text-white">{inv.note || '—'}</td>
                    <td className="py-3 pr-4 text-xs text-[#B3B3B3]">{statusLabel}</td>
                    <td className="py-3 pr-4 text-white">{inv.email || '—'}</td>
                    <td className="py-3 pr-4 text-xs text-[#B3B3B3]">
                      {inv.usedAt ? new Date(inv.usedAt).toLocaleString() : new Date(inv.expiresAt).toLocaleString()}
                    </td>
                    <td className="py-3 text-right">
                      <div className="flex justify-end gap-2 whitespace-nowrap">
                        {statusLabel === 'Pending' && (
                          <>
                            <button
                              type="button"
                              onClick={() => copyPendingInvite(inv)}
                              className="inline-flex items-center gap-1.5 rounded border border-white/20 px-3 py-1 text-xs text-white hover:border-white/65"
                            >
                              {copiedLink?.key === inv.id ? (
                                <Check className="size-3.5" aria-hidden="true" />
                              ) : (
                                <Copy className="size-3.5" aria-hidden="true" />
                              )}
                              {copiedLink?.key === inv.id ? 'Copied!' : 'Copy Link'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRevokeInvite(inv.id)}
                              className="rounded border border-white/20 px-3 py-1 text-xs text-[#ff8b8f] hover:border-[#E50914]"
                            >
                              Revoke
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          disabled={Boolean(deletingInviteId)}
                          onClick={() => handleDeleteInvite(inv.id)}
                          aria-label={`Remove invite ${inv.note || inv.email || inv.id}`}
                          title="Remove invite permanently"
                          className="inline-flex items-center gap-1 rounded border border-white/20 px-3 py-1 text-xs text-red-300 hover:border-red-500 hover:bg-red-500/15 disabled:opacity-50"
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                          {statusLabel === 'Pending' ? '' : removingThis ? 'Removing…' : 'Remove'}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {data.invites.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-4 text-center text-xs text-[#B3B3B3]">
                    No invites generated yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
      <span role="status" className="sr-only">{copiedLink ? 'Invite link copied.' : ''}</span>

      <LiveAddonsAdmin profileId={profileId} />

      {/* Debrid downloads & cleanup */}
      <section className="rounded-lg border border-white/10 bg-[#181818] p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <HardDrive className="h-5 w-5 text-[#E50914]" aria-hidden="true" />
            <div>
              <h2 className="text-lg font-bold text-white">{debridLabel} Downloads</h2>
              <p className="text-xs text-[#B3B3B3]">
                Last automated cron cleanup:{' '}
                {data.stats.lastCleanupAt
                  ? new Date(data.stats.lastCleanupAt).toLocaleString()
                  : 'Not run yet'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleCleanup}
            disabled={cleaning || confirmBusy}
            className="rounded bg-white px-4 py-2 text-xs font-bold text-black transition hover:bg-white/90 disabled:opacity-60"
          >
            {cleaning ? 'Cleaning…' : 'Run Cleanup Now'}
          </button>
        </div>

        {debridItems.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded border border-white/10 bg-[#141414] px-3 py-1.5">
            <label className="inline-flex min-h-11 cursor-pointer items-center gap-3 pr-2 text-xs font-medium text-[#E5E5E5]">
              <input
                ref={selectAllRef}
                type="checkbox"
                checked={allDebridSelected}
                disabled={confirmBusy}
                onChange={toggleSelectAllDebrid}
                className="arrflix-checkbox"
              />
              <span>
                {selectedDebridItems.length > 0
                  ? `${selectedDebridItems.length} of ${debridItems.length} selected`
                  : `Select all (${debridItems.length})`}
              </span>
            </label>

            {selectedDebridItems.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={confirmBusy}
                  onClick={() => setSelectedDebridKeys(new Set())}
                  className="rounded border border-white/20 px-3 py-1.5 text-xs font-medium text-[#B3B3B3] hover:border-white/50 hover:text-white disabled:opacity-50"
                >
                  Clear
                </button>
                <button
                  type="button"
                  disabled={confirmBusy}
                  onClick={() =>
                    setPendingConfirm({
                      kind: 'bulk-delete-debrid',
                      items: selectedDebridItems,
                    })
                  }
                  className="brand-action inline-flex items-center gap-1.5 rounded px-3.5 py-1.5 text-xs font-bold disabled:opacity-60"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Delete Selected ({selectedDebridItems.length})
                </button>
              </div>
            )}
          </div>
        )}

        <div className="mt-4 space-y-2">
          {debridItems.map((item) => {
            const itemKey = getDebridItemKey(item);
            const selected = selectedDebridKeys.has(itemKey);

            return (
              <div
                key={itemKey}
                className={`flex flex-wrap items-center justify-between gap-3 rounded border px-3 py-2 text-xs transition-colors ${
                  selected
                    ? 'border-[#E50914]/60 bg-[#E50914]/10'
                    : 'border-white/10 bg-[#141414]'
                }`}
              >
                <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3">
                  <input
                    type="checkbox"
                    checked={selected}
                    disabled={confirmBusy}
                    onChange={() => toggleSelectDebridItem(itemKey)}
                    className="arrflix-checkbox"
                  />
                  <span className="min-w-0 flex-1 py-1">
                    <span className="block truncate font-semibold text-white">{item.name}</span>
                    <span className="mt-0.5 block text-[#B3B3B3]">
                      {item.type.toUpperCase()} · {formatBytes(item.sizeBytes)} ·{' '}
                      {Math.round(item.progress * 100)}% · {item.downloadState}
                    </span>
                  </span>
                </label>
                <button
                  type="button"
                  disabled={confirmBusy}
                  onClick={() => handleDeleteDebridItem(item.type, item.id)}
                  aria-label={`Delete ${item.name}`}
                  className="inline-flex min-h-9 items-center gap-1 rounded border border-white/15 px-3 py-1.5 text-red-300 hover:border-red-500 disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Delete
                </button>
              </div>
            );
          })}
          {debridItems.length === 0 && (
            <p className="py-4 text-center text-xs text-[#B3B3B3]">
              No active {debridLabel} downloads.
            </p>
          )}
        </div>
      </section>

      {/* Destructive Action Confirmation Dialog */}
      <dialog
        ref={confirmDialogRef}
        {...({ closedby: confirmBusy ? 'none' : 'any' } as Record<string, string>)}
        aria-labelledby="admin-confirm-title"
        aria-describedby="admin-confirm-desc"
        className="w-full sm:max-w-md"
      >
        {confirmContent && (
          <div className="relative rounded-lg border border-white/15 bg-[#181818] p-6 shadow-2xl">
            <button
              type="button"
              disabled={confirmBusy}
              onClick={() => confirmDialogRef.current?.close()}
              aria-label="Close confirmation dialog"
              className="absolute top-2 right-2 grid size-10 place-items-center rounded-full text-[#B3B3B3] hover:bg-white/10 hover:text-white disabled:opacity-50"
            >
              <X className="size-5" aria-hidden="true" />
            </button>
            <h1 id="admin-confirm-title" className="pr-8 text-lg font-bold text-white">
              {confirmContent.title}
            </h1>
            <p id="admin-confirm-desc" className="mt-2 text-sm text-[#B3B3B3]">
              {confirmContent.description}
            </p>
            <div className="mt-6 flex flex-wrap justify-end gap-3">
              <button
                type="button"
                autoFocus
                data-dialog-autofocus
                disabled={confirmBusy}
                onClick={() => confirmDialogRef.current?.close()}
                className="min-h-10 rounded border border-white/25 px-4 py-2 text-sm font-semibold text-white hover:border-white/60 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={confirmBusy}
                onClick={executeConfirmedAction}
                className="brand-action min-h-10 rounded px-4 py-2 text-sm font-bold disabled:opacity-60"
              >
                {confirmContent.confirmLabel}
              </button>
            </div>
          </div>
        )}
      </dialog>
    </main>
  );
}
