import type { AuthConfig, AuthSession, CreateInviteResponse, PairingCodeResponse, SignInResponse } from '@arrflix/shared';
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { randomCode } from '../src/lib/sessions';
import type { AppBindings } from '../src/types';

const ORIGIN = 'https://arrflix.example.test';
const OWNER = 'owner@arrflix.test';
const bindings = {
  ...(env as unknown as AppBindings),
  RESEND_API_KEY: 're_test',
  EMAIL_FROM: 'Arrflix <signin@example.test>',
  OWNER_LOGIN_CODE: 'correct horse battery',
} as AppBindings;

function call(path: string, init: RequestInit & { cookie?: string; bearer?: string } = {}, overrides: Partial<AppBindings> = {}) {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('Content-Type', 'application/json');
  if (init.cookie) headers.set('Cookie', init.cookie);
  if (init.bearer) headers.set('Authorization', `Bearer ${init.bearer}`);
  return Promise.resolve(app.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), { ...bindings, ...overrides }));
}

const cookieFrom = (res: Response) => res.headers.get('Set-Cookie')?.match(/arrflix_session=([^;]+)/)?.[0] ?? '';

/** Capture codes from outgoing Resend emails. */
function captureEmails() {
  const sent: Array<{ to: string; code: string }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://api.resend.com/emails') {
      const body = JSON.parse(String(init?.body)) as { to: string[]; subject: string };
      sent.push({ to: body.to[0]!, code: body.subject.slice(0, 6) });
      return Response.json({ id: 'email-id' });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
  return sent;
}

async function emailSignIn(email: string, client?: 'app') {
  const sent = captureEmails();
  expect((await call('/api/auth/email/start', { method: 'POST', body: JSON.stringify({ email }) })).status).toBe(200);
  const code = sent.find((entry) => entry.to === email)?.code;
  vi.restoreAllMocks();
  return call('/api/auth/email/verify', { method: 'POST', body: JSON.stringify({ email, code, client }) });
}

describe('built-in sign-in', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });
  beforeEach(async () => {
    await env.DB.batch(['sessions', 'login_codes', 'pairing_codes', 'auth_attempts', 'profiles', 'invites', 'users']
      .map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  });
  afterEach(() => vi.restoreAllMocks());

  it('reports available sign-in methods and rejects anonymous API calls', async () => {
    const config = await (await call('/api/auth/config')).json<AuthConfig>();
    expect(config).toEqual({ appName: 'Arrflix', emailLogin: true, ownerCodeLogin: true, accessEnabled: false });
    expect((await call('/api/auth/me')).status).toBe(401);
  });

  it('signs the owner in with an emailed code and keeps the session in an HttpOnly cookie', async () => {
    const res = await emailSignIn(OWNER);
    expect(res.status).toBe(200);
    expect(await res.json<SignInResponse>()).toEqual({ ok: true });
    expect(res.headers.get('Set-Cookie')).toMatch(/HttpOnly/i);
    const cookie = cookieFrom(res);
    const me = await (await call('/api/auth/me', { cookie })).json<AuthSession>();
    expect(me.user).toMatchObject({ email: OWNER, role: 'admin' });
    expect(me.profiles[0]).toMatchObject({ is_admin_profile: true });

    // Sign out ends the session.
    expect((await call('/api/auth/logout', { method: 'POST', cookie })).status).toBe(200);
    expect((await call('/api/auth/me', { cookie })).status).toBe(401);
  });

  it('never emails unknown addresses, limits guesses, and returns tokens to apps', async () => {
    const sent = captureEmails();
    expect((await call('/api/auth/email/start', { method: 'POST', body: JSON.stringify({ email: 'stranger@example.test' }) })).status).toBe(200);
    expect(sent).toHaveLength(0);
    vi.restoreAllMocks();

    const sent2 = captureEmails();
    await call('/api/auth/email/start', { method: 'POST', body: JSON.stringify({ email: OWNER }) });
    const realCode = sent2[0]!.code;
    vi.restoreAllMocks();
    const wrong = realCode === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) {
      expect((await call('/api/auth/email/verify', { method: 'POST', body: JSON.stringify({ email: OWNER, code: wrong }) })).status).toBe(401);
    }
    // Locked out after five wrong guesses, even with the right code.
    expect((await call('/api/auth/email/verify', { method: 'POST', body: JSON.stringify({ email: OWNER, code: realCode }) })).status).toBe(401);

    const app = await emailSignIn(OWNER, 'app');
    const { token } = await app.json<SignInResponse>();
    expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(app.headers.get('Set-Cookie')).toBeNull();
    expect((await call('/api/auth/me', { bearer: token })).status).toBe(200);
  });

  it('caps fresh codes per address so lockouts cannot be reset into a brute force', async () => {
    const sent = captureEmails();
    const wrong = (code: string) => (code === '000000' ? '111111' : '000000');
    for (let round = 0; round < 6; round += 1) {
      // A different IP each round, as a distributed attacker would use.
      const ip = { 'CF-Connecting-IP': `203.0.113.${round + 1}` };
      expect((await call('/api/auth/email/start', { method: 'POST', headers: ip, body: JSON.stringify({ email: OWNER }) })).status).toBe(200);
      const code = sent.at(-1)!.code;
      for (let i = 0; i < 5; i += 1) {
        await call('/api/auth/email/verify', { method: 'POST', headers: ip, body: JSON.stringify({ email: OWNER, code: wrong(code) }) });
      }
    }
    // Five codes an hour, then the same accepted response but no email.
    expect(sent).toHaveLength(5);
  });

  it('rate-limits code guesses per IP across addresses', async () => {
    const ip = { 'CF-Connecting-IP': '198.51.100.7' };
    for (let i = 0; i < 20; i += 1) {
      const res = await call('/api/auth/email/verify', { method: 'POST', headers: ip, body: JSON.stringify({ email: `user${i}@example.test`, code: '123456' }) });
      expect(res.status).toBe(401);
    }
    expect((await call('/api/auth/email/verify', { method: 'POST', headers: ip, body: JSON.stringify({ email: OWNER, code: '123456' }) })).status).toBe(429);
    expect((await call('/api/auth/email/verify', { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.8' }, body: JSON.stringify({ email: OWNER, code: '123456' }) })).status).toBe(401);
  });

  it('limits owner-code attempts per IP, so one client cannot lock the owner out', async () => {
    const attempt = (ip: string, code: string) =>
      call('/api/auth/owner/verify', { method: 'POST', headers: { 'CF-Connecting-IP': ip }, body: JSON.stringify({ email: OWNER, code }) });
    for (let i = 0; i < 10; i += 1) expect((await attempt('198.51.100.20', 'wrong')).status).toBe(401);
    expect((await attempt('198.51.100.20', 'correct horse battery')).status).toBe(429);
    expect((await attempt('198.51.100.21', 'correct horse battery')).status).toBe(200);
  });

  it('draws code characters without modulo bias', () => {
    // 256 isn't a multiple of 31, so bytes 248-255 would favour the first eight characters: they're skipped.
    const batches = [[255, 31], [30, 0]];
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T) => {
      (array as unknown as Uint8Array).set(batches.shift()!);
      return array;
    });
    expect(randomCode(2)).toBe('A9');
    expect(batches).toHaveLength(0);
  });

  it('accepts the owner login code only for the owner email', async () => {
    const attempt = (email: string, code: string) =>
      call('/api/auth/owner/verify', { method: 'POST', body: JSON.stringify({ email, code }) });
    expect((await attempt('someone@example.test', 'correct horse battery')).status).toBe(401);
    expect((await attempt(OWNER, 'wrong')).status).toBe(401);
    const ok = await attempt(OWNER, 'correct horse battery');
    expect(ok.status).toBe(200);
    expect((await call('/api/auth/me', { cookie: cookieFrom(ok) })).status).toBe(200);
  });

  it('pairs a new device with a one-time code', async () => {
    const cookie = cookieFrom(await emailSignIn(OWNER));
    const { code } = await (await call('/api/auth/pair/start', { method: 'POST', cookie })).json<PairingCodeResponse>();
    expect(code).toMatch(/^[A-Z2-9]{8}$/);
    const paired = await call('/api/auth/pair/verify', { method: 'POST', body: JSON.stringify({ code: code.toLowerCase(), client: 'app', deviceName: 'iPhone' }) });
    const { token } = await paired.json<SignInResponse>();
    expect((await call('/api/auth/me', { bearer: token })).status).toBe(200);
    expect((await call('/api/auth/pair/verify', { method: 'POST', body: JSON.stringify({ code }) })).status).toBe(401);
  });

  it('signs invitees in on claim but never lets an invite take over an existing account', async () => {
    const owner = cookieFrom(await emailSignIn(OWNER));
    const me = await (await call('/api/auth/me', { cookie: owner })).json<AuthSession>();
    const adminHeaders = { 'X-Profile-Id': me.profiles[0]!.id };
    const newInvite = async () => (await (await call('/api/admin/invites', {
      method: 'POST', cookie: owner, headers: adminHeaders, body: JSON.stringify({}),
    })).json<CreateInviteResponse>()).inviteUrl;

    const claim = (url: string, email: string) =>
      call(`${new URL(url).pathname}/claim`, { method: 'POST', body: JSON.stringify({ email }) });

    const guest = await claim(await newInvite(), 'guest@example.test');
    expect(await guest.json()).toMatchObject({ ok: true, signedIn: true });
    const guestCookie = cookieFrom(guest);
    expect((await (await call('/api/auth/me', { cookie: guestCookie })).json<AuthSession>()).user.email).toBe('guest@example.test');

    const takeover = await claim(await newInvite(), 'guest@example.test');
    expect(takeover.status).toBe(409);
    expect(cookieFrom(takeover)).toBe('');

    // Revoking a member ends their sessions immediately.
    const guestId = (await (await call('/api/auth/me', { cookie: guestCookie })).json<AuthSession>()).user.id;
    await call(`/api/admin/users/${guestId}/revoke`, { method: 'PATCH', cookie: owner, headers: adminHeaders });
    expect((await call('/api/auth/me', { cookie: guestCookie })).status).toBe(401);
  });

  it('blocks cross-site writes made with the session cookie', async () => {
    const cookie = cookieFrom(await emailSignIn(OWNER));
    const res = await call('/api/auth/pair/start', { method: 'POST', cookie, headers: { Origin: 'https://evil.example' } });
    expect(res.status).toBe(403);
    expect((await call('/api/auth/pair/start', { method: 'POST', cookie, headers: { Origin: ORIGIN } })).status).toBe(200);
  });
});
