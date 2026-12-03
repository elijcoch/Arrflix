import type { Invite, User } from './auth';
import type { DebridProviderId } from './stream';

export interface AdminDebridItem {
  id: string;
  type: 'torrent' | 'usenet';
  name: string;
  hash: string;
  sizeBytes: number;
  progress: number;
  downloadState: string;
  cached: boolean;
  downloadSpeed: number;
  seeds: number;
  createdAt: string;
  updatedAt: string;
  active: boolean;
}

export interface AdminStats {
  usersCount: number;
  activeUsersCount: number;
  revokedUsersCount: number;
  pendingInvitesCount: number;
  profilesCount: number;
  debridProvider: DebridProviderId | null;
  debridActiveTorrents: number;
  debridActiveUsenet: number;
  debridTotalBytes: number;
  debridItems: AdminDebridItem[];
  lastCleanupAt: string | null;
}

export interface AdminOverviewResponse {
  stats: AdminStats;
  users: User[];
  invites: Invite[];
  cfAccessConfigured: boolean;
}

export interface CreateInviteRequest {
  note?: string;
  expiresInHours?: number;
}

export interface CreateInviteResponse {
  invite: Invite;
  inviteUrl: string;
}

export interface ClaimInviteResponse {
  ok: true;
  redirectUrl: string;
  /** True when the claim signed this browser in (no Cloudflare Access in front of the app). */
  signedIn: boolean;
}

export interface ApiErrorResponse {
  error: string;
  code?: string;
  details?: unknown;
}

export interface AdminDebridItemRef {
  type: 'torrent' | 'usenet';
  id: string;
}

export interface BulkDeleteDebridRequest {
  items: AdminDebridItemRef[];
}

export interface BulkDeleteDebridFailure extends AdminDebridItemRef {
  error: string;
}

export interface BulkDeleteDebridResponse {
  deletedCount: number;
  failedCount: number;
  deleted: AdminDebridItemRef[];
  failed: BulkDeleteDebridFailure[];
}

export interface DeleteInviteHistoryResponse {
  deletedCount: number;
}

export interface DeleteInviteResponse {
  deleted: true;
  id: string;
}

export interface DeleteUserResponse {
  deleted: true;
  id: string;
  email: string;
  cfAccessSynced?: boolean;
}
