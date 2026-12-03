import type {
  Invite,
  MyListItem,
  Profile,
  User,
  UserRole,
  UserStatus,
  WatchHistoryItem,
} from '@arrflix/shared';
import { normalizePlaybackPreferences, type PlaybackPreferences } from '@arrflix/shared';

export const DEFAULT_AVATARS = [
  '/avatars/crimson.svg',
  '/avatars/cobalt.svg',
  '/avatars/emerald.svg',
  '/avatars/amber.svg',
  '/avatars/violet.svg',
  '/avatars/kids.svg',
] as const;

export interface UserRow {
  id: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  created_at: string;
}

export interface InviteRow {
  id: string;
  token: string;
  email: string | null;
  note: string | null;
  claim_mode: Invite['claimMode'];
  claim_id: string | null;
  created_by: string;
  used_by: string | null;
  expires_at: string;
  revoked: number;
  created_at: string;
  used_at: string | null;
}

export interface ProfileRow {
  id: string;
  user_id: string;
  name: string;
  avatar_url: string;
  is_kids: number;
  is_admin_profile: number;
  pin_hash: string | null;
  preferences: string | null;
  created_at: string;
}

export const PROFILE_COLUMNS = 'id, user_id, name, avatar_url, is_kids, is_admin_profile, pin_hash, preferences, created_at';

/** Stored preferences JSON → validated preferences (defaults for missing or corrupt data). */
export function parseProfilePreferences(raw: string | null): PlaybackPreferences {
  if (!raw) return normalizePlaybackPreferences(null);
  try {
    return normalizePlaybackPreferences(JSON.parse(raw));
  } catch {
    return normalizePlaybackPreferences(null);
  }
}

export interface WatchHistoryRow {
  id: string;
  profile_id: string;
  tmdb_id: number;
  media_type: 'movie' | 'tv';
  season: number | null;
  episode: number | null;
  progress_seconds: number;
  duration_seconds: number;
  updated_at: string;
  title: string | null;
  poster_path: string | null;
  backdrop_path: string | null;
  episode_name: string | null;
}

export interface MyListRow {
  id: string;
  profile_id: string;
  tmdb_id: number;
  media_type: 'movie' | 'tv';
  added_at: string;
  title: string | null;
  poster_path: string | null;
  backdrop_path: string | null;
  vote_average: number | null;
  release_date: string | null;
}

/** Map a D1 user row into the shared camelCase User contract. */
export function mapUserRow(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    status: row.status,
    createdAt: row.created_at,
  };
}

/** Map a D1 invite row into the shared camelCase Invite contract. */
export function mapInviteRow(row: InviteRow): Invite {
  return {
    id: row.id,
    token: row.token,
    email: row.claim_id ? null : row.email,
    note: row.note,
    claimMode: row.claim_mode,
    createdBy: row.created_by,
    usedBy: row.used_by,
    expiresAt: row.expires_at,
    revoked: row.revoked === 1,
    createdAt: row.created_at,
    usedAt: !row.claim_id && row.used_at ? row.used_at.replace(' ', 'T') + (row.used_at.includes('T') ? '' : 'Z') : null,
  };
}

export const INVITE_COLUMNS = 'id, token, email, note, claim_mode, claim_id, created_by, used_by, expires_at, revoked, created_at, used_at';

/** Map a D1 profile row into the shared camelCase Profile contract. */
export function mapProfileRow(row: ProfileRow): Profile {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    avatarUrl: row.avatar_url,
    isKids: row.is_kids === 1,
    is_admin_profile: row.is_admin_profile === 1,
    has_pin: row.pin_hash !== null,
    preferences: parseProfilePreferences(row.preferences),
    createdAt: row.created_at,
  };
}

/** Map a D1 watch_history row into the shared WatchHistoryItem contract. */
export function mapWatchHistoryRow(row: WatchHistoryRow): WatchHistoryItem {
  return {
    id: row.id,
    profileId: row.profile_id,
    tmdbId: row.tmdb_id,
    mediaType: row.media_type,
    season: row.season,
    episode: row.episode,
    progressSeconds: row.progress_seconds,
    durationSeconds: row.duration_seconds,
    updatedAt: row.updated_at,
    title: row.title,
    posterPath: row.poster_path,
    backdropPath: row.backdrop_path,
    episodeName: row.episode_name,
  };
}

/** Map a D1 my_list row into the shared MyListItem contract. */
export function mapMyListRow(row: MyListRow): MyListItem {
  return {
    id: row.id,
    profileId: row.profile_id,
    tmdbId: row.tmdb_id,
    mediaType: row.media_type,
    addedAt: row.added_at,
    title: row.title,
    posterPath: row.poster_path,
    backdropPath: row.backdrop_path,
    voteAverage: row.vote_average,
    releaseDate: row.release_date,
  };
}

/** Create the owner's admin profile the first time the owner signs in. */
export async function ensureAdminProfile(
  db: D1Database,
  userId: string,
  profileName: string,
): Promise<Profile[]> {
  await db
    .prepare(`INSERT INTO profiles (id, user_id, name, avatar_url, is_admin_profile)
      SELECT ?, ?, ?, ?, 1 WHERE NOT EXISTS (SELECT 1 FROM profiles WHERE is_admin_profile = 1)`)
    .bind(crypto.randomUUID(), userId, profileName, DEFAULT_AVATARS[0])
    .run();

  return listProfiles(db, userId);
}

export async function listProfiles(db: D1Database, userId: string): Promise<Profile[]> {
  const result = await db.prepare(
    `SELECT ${PROFILE_COLUMNS} FROM profiles WHERE user_id = ? ORDER BY created_at ASC`,
  ).bind(userId).all<ProfileRow>();
  return result.results.map(mapProfileRow);
}

export function getOwnedProfileRow(
  db: D1Database,
  profileId: string,
  userId: string,
): Promise<ProfileRow | null> {
  return db
    .prepare(
      `SELECT ${PROFILE_COLUMNS} FROM profiles WHERE id = ? AND user_id = ?`,
    )
    .bind(profileId, userId)
    .first<ProfileRow>();
}

/** Verify that a profile exists and belongs to the authenticated user. */
export async function requireOwnedProfile(
  db: D1Database,
  profileId: string,
  userId: string,
): Promise<Profile | null> {
  const row = await getOwnedProfileRow(db, profileId, userId);
  return row ? mapProfileRow(row) : null;
}

/** Generate a cryptographically random URL-safe hex token for invites. */
export function generateInviteToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const SAFE_AVATAR_DATA_URI_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
export const MAX_AVATAR_DATA_URI_CHARS = 150_000;

export function isSupportedAvatarDataUri(value: string): boolean {
  return value.length <= MAX_AVATAR_DATA_URI_CHARS && SAFE_AVATAR_DATA_URI_PATTERN.test(value);
}

/** Validate and normalize an avatar selection to prevent unsafe schemes. */
export function normalizeAvatarUrl(avatarUrl?: string): string {
  if (!avatarUrl) {
    return DEFAULT_AVATARS[0];
  }
  const trimmed = avatarUrl.trim();
  if ((DEFAULT_AVATARS as readonly string[]).includes(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith('data:')) {
    return isSupportedAvatarDataUri(trimmed) ? trimmed : DEFAULT_AVATARS[0];
  }
  if (trimmed.startsWith('/avatars/') || trimmed.startsWith('https://')) {
    return trimmed.slice(0, 256);
  }
  return DEFAULT_AVATARS[0];
}
