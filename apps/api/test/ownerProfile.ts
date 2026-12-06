import type { AuthSession } from '@arrflix/shared';

const MEDIA_ROUTE = /^\/api\/(?:tmdb\/|stream\/resolve|library\/request|live\/)/;

/** The signed-in user's first profile (the dev owner's, created on first sign-in). */
export async function firstProfileId(send: (path: string) => Promise<Response>): Promise<string> {
  const me = await (await send('/api/auth/me')).json<AuthSession>();
  return me.profiles[0]!.id;
}

/**
 * Media routes require a profile, as the apps always send one. Add the first profile to a test
 * request for one of them, unless the test chose a profile itself.
 */
export async function addProfileForMediaRoute(path: string, headers: Headers, send: (path: string) => Promise<Response>) {
  const url = new URL(path, 'http://localhost');
  if (!MEDIA_ROUTE.test(url.pathname) || headers.has('X-Profile-Id') || url.searchParams.has('profileId')) return;
  headers.set('X-Profile-Id', await firstProfileId(send));
}
