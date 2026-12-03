import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';
import { extractAccessToken, isAccessConfigured, verifyAccessJwt } from '../lib/access';
import { mapUserRow, type UserRow } from '../lib/db';
import { isOwnerEmail } from '../lib/owner';
import { getAccessibleProfile } from '../lib/profilePin';
import { clearSessionCookie, lookupSession, readSessionToken } from '../lib/sessions';
import type { AppEnv } from '../types';

/**
 * `DEV_USER_EMAIL` bypass mode is only honoured for requests addressed to a loopback or
 * private-network host, so a deployed Worker can never fall back to trusting the
 * `X-Dev-User-Email` header.
 */
export function isLocalDevHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  );
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Browsers send Origin on cross-site writes; with cookie auth, reject writes from other sites. */
function isCrossSiteWrite(c: Context<AppEnv>): boolean {
  if (SAFE_METHODS.has(c.req.method)) return false;
  const origin = c.req.header('Origin');
  if (!origin) return false;
  const allowed = new Set([new URL(c.req.url).origin, c.env.ALLOWED_ORIGIN?.trim()].filter(Boolean));
  return !allowed.has(origin);
}

function unauthorized(c: Context<AppEnv>, error = 'Sign in to continue.') {
  return c.json({ error, code: 'UNAUTHORIZED', details: { accessEnabled: isAccessConfigured(c.env) } }, 401);
}

/**
 * Authenticate every protected `/api/*` request, in order of precedence:
 * 1. a Cloudflare Access JWT (when Access is configured),
 * 2. an Arrflix session (`Authorization: Bearer` from apps, or the session cookie from browsers),
 * 3. `DEV_USER_EMAIL` for local development.
 */
export const authMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  const env = c.env;
  let email: string | null = null;
  let devMode = false;
  let sessionToken: string | null = null;
  let userRow: UserRow | null = null;

  const accessToken = isAccessConfigured(env) ? extractAccessToken(c.req.raw) : null;
  const session = readSessionToken(c);

  if (accessToken) {
    try {
      const claims = await verifyAccessJwt(accessToken, env.ACCESS_TEAM_DOMAIN!, env.ACCESS_AUD!, env.CACHE);
      email = claims.email;
    } catch (err) {
      console.error(JSON.stringify({
        message: 'cloudflare access jwt validation failed',
        error: err instanceof Error ? err.message : String(err),
      }));
      return unauthorized(c, 'Invalid or expired Cloudflare Access session.');
    }
  } else if (session) {
    if (session.via === 'cookie' && isCrossSiteWrite(c)) {
      return c.json({ error: 'Cross-site request blocked.', code: 'FORBIDDEN' }, 403);
    }
    const found = await lookupSession(env.DB, session.token);
    if (!found) {
      if (session.via === 'cookie') clearSessionCookie(c);
      return unauthorized(c, 'Your session expired. Sign in again.');
    }
    userRow = found.user;
    email = found.user.email;
    sessionToken = session.token;
  } else if (!isAccessConfigured(env) && env.DEV_USER_EMAIL?.trim() && isLocalDevHost(new URL(c.req.url).hostname)) {
    devMode = true;
    const overrideEmail = c.req.header('X-Dev-User-Email')?.trim().toLowerCase();
    email = overrideEmail && overrideEmail.includes('@') ? overrideEmail : env.DEV_USER_EMAIL.trim().toLowerCase();
  } else {
    return unauthorized(c, isAccessConfigured(env) ? 'Missing Cloudflare Access authentication token.' : 'Sign in to continue.');
  }

  if (!userRow) {
    userRow = await env.DB.prepare('SELECT id, email, role, status, created_at FROM users WHERE email = ?')
      .bind(email).first<UserRow>();
    // The designated owner can initialize the account. Other users need an invite.
    if (!userRow && isOwnerEmail(env, email)) {
      await env.DB.prepare(
        "INSERT INTO users (id, email, role, status) VALUES (?, ?, 'admin', 'active') ON CONFLICT(email) DO NOTHING",
      ).bind(crypto.randomUUID(), email).run();
      userRow = await env.DB.prepare('SELECT id, email, role, status, created_at FROM users WHERE email = ?')
        .bind(email).first<UserRow>();
    }
  }

  if (userRow && userRow.status === 'revoked') {
    return c.json({ error: 'Your Arrflix access has been revoked by an administrator.', code: 'USER_REVOKED' }, 403);
  }

  c.set('authEmail', email!);
  c.set('user', userRow ? mapUserRow(userRow) : null);
  c.set('devMode', devMode);
  c.set('sessionToken', sessionToken);

  await next();
});

/** Reject authenticated Access users who have not yet redeemed an Arrflix invite. */
export const requireActiveUser = createMiddleware<AppEnv>(async (c, next) => {
  const user = c.get('user');
  if (!user) {
    return c.json(
      {
        error: 'An active invite is required to join Arrflix.',
        code: 'INVITE_REQUIRED',
        details: { email: c.get('authEmail') },
      },
      403,
    );
  }
  await next();
});

/** Restrict the admin console to the owner, signed in on their admin profile. */
export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  const user = c.get('user');
  const profileId = c.req.header('X-Profile-Id');
  if (user && isOwnerEmail(c.env, user.email) && user.role === 'admin' && profileId) {
    const profile = await getAccessibleProfile(c.env.DB, profileId, user.id, c.req.header('X-Profile-Unlock'));
    if (profile?.is_admin_profile === 1) {
      c.header('Cache-Control', 'no-store');
      await next();
      return;
    }
  }
  return c.json(
    { error: 'Switch to the admin profile to use this console.', code: 'FORBIDDEN' },
    403,
  );
});
