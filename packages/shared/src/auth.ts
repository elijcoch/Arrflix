import type { PlaybackPreferences } from './preferences';
import type { ServerFeatures } from './stream';
export type UserRole = 'admin' | 'member';
export type UserStatus = 'active' | 'revoked';

export interface User {
  id: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  createdAt: string;
}

export interface Invite {
  id: string;
  token: string;
  email: string | null;
  note: string | null;
  claimMode: 'legacy' | 'link';
  createdBy: string;
  usedBy: string | null;
  expiresAt: string;
  revoked: boolean;
  createdAt: string;
  usedAt: string | null;
}

export interface Profile {
  id: string;
  userId: string;
  name: string;
  avatarUrl: string;
  isKids: boolean;
  is_admin_profile: boolean;
  has_pin: boolean;
  preferences: PlaybackPreferences;
  createdAt: string;
}

export interface ProfileUpdate {
  name?: string;
  avatarUrl?: string;
  isKids?: boolean;
  preferences?: Partial<PlaybackPreferences>;
  /** Required to change a PIN-protected profile unless the request carries its unlock token. */
  currentPin?: string;
}

export interface ProfilePinUpdate {
  pin: string | null;
  currentPin?: string;
}

export interface ProfilePinVerification {
  unlockToken: string | null;
}

export interface AuthSession {
  user: User;
  profiles: Profile[];
  devMode: boolean;
  features: ServerFeatures;
}

export interface WatchHistoryItem {
  id: string;
  profileId: string;
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  season: number | null;
  episode: number | null;
  progressSeconds: number;
  durationSeconds: number;
  updatedAt: string;
  title?: string | null;
  posterPath?: string | null;
  backdropPath?: string | null;
  episodeName?: string | null;
}

export interface MyListItem {
  id: string;
  profileId: string;
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  addedAt: string;
  title?: string | null;
  posterPath?: string | null;
  backdropPath?: string | null;
  voteAverage?: number | null;
  releaseDate?: string | null;
}

/** Which sign-in methods this server offers (public, no auth required). */
export interface AuthConfig {
  appName: string;
  emailLogin: boolean;
  ownerCodeLogin: boolean;
  /** Cloudflare Access protects this deployment; browsers sign in through it. */
  accessEnabled: boolean;
}

export interface SignInRequest {
  email?: string;
  code: string;
  /** Apps ask for the session token in the body instead of a cookie. */
  client?: 'web' | 'app';
  deviceName?: string;
}

export interface SignInResponse {
  ok: true;
  /** Only returned to `client: 'app'` requests; browsers get an HttpOnly cookie. */
  token?: string;
}

export interface PairingCodeResponse {
  code: string;
  expiresAt: string;
}

export interface DeviceSession {
  id: string;
  label: string | null;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

export interface SignOutResponse {
  ok: true;
  /** Where browsers should go next to also end a Cloudflare Access session. */
  redirectTo: string | null;
}
