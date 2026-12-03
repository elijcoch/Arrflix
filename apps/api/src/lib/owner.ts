import type { AppBindings } from '../types';

/** The deployment owner's sign-in email (`OWNER_EMAIL`), normalized, or null when unset. */
export function ownerEmail(env: AppBindings): string | null {
  const email = env.OWNER_EMAIL?.trim().toLowerCase();
  return email && email.includes('@') ? email : null;
}

export function isOwnerEmail(env: AppBindings, email: string | null | undefined): boolean {
  const owner = ownerEmail(env);
  return Boolean(owner && email && email.trim().toLowerCase() === owner);
}

/** Name for the owner's first (admin) profile; it can be renamed later. */
export function ownerProfileName(env: AppBindings): string {
  return env.OWNER_PROFILE_NAME?.trim().slice(0, 30) || 'Owner';
}
