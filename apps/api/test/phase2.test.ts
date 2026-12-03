import {
  type AuthSession,
  type CreateInviteResponse,
  type DeleteInviteHistoryResponse,
  type DeleteUserResponse,
  type Profile,
  type ProfilePinVerification,
} from '@arrflix/shared';
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import {
  removeEmailFromCloudflareAccessPolicy,
  syncEmailToCloudflareAccessPolicy,
} from '../src/lib/access';
import type { AppBindings } from '../src/types';

const OWNER_EMAIL = 'owner@arrflix.test';

function apiRequest(
  path: string,
  init: RequestInit = {},
  devEmail?: string,
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (devEmail) {
    headers.set('X-Dev-User-Email', devEmail);
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return Promise.resolve(
    app.fetch(
      new Request(`http://localhost${path}`, { ...init, headers }),
      env as unknown as AppBindings,
    ),
  );
}

describe('Cloudflare invite allowlist', () => {
  const bindings = { ...env, CF_ACCOUNT_ID: 'account', CF_ACCESS_APP_ID: 'app', CF_API_TOKEN: 'test-token' };
  const access = 'https://api.cloudflare.com/client/v4/accounts/account/access';
  const attachedUrl = `${access}/apps/app/policies`;
  const reusableUrl = `${access}/policies/policy-id`;
  const policy = {
    id: 'policy-id', name: 'Arrflix allowlist', decision: 'allow', precedence: 3,
    include: [{ email: { email: 'owner@example.test' } }],
    require: [{ login_method: { id: 'provider' } }],
    exclude: [], session_duration: '8h', mfa_config: { allowed_authenticators: ['totp'] },
  };
  const invitee = { email: { email: 'guest@example.test' } };
  const success = (result: unknown) => Response.json({ success: true, result });

  it('updates the account endpoint for a reusable policy and preserves its rules', async () => {
    const latestInclude = [...policy.include, { email: { email: 'existing@example.test' } }];
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(success([{ ...policy, reusable: true }]))
      .mockResolvedValueOnce(success({ ...policy, include: latestInclude, reusable: true, app_count: 1 }))
      .mockResolvedValueOnce(success({ ...policy, include: [...latestInclude, invitee] }));
    try {
      const result = await syncEmailToCloudflareAccessPolicy(bindings, 'Guest@Example.Test');
      expect(result.synced).toBe(true);
      expect(fetchMock.mock.calls.map(([url, opts]) => [url, opts?.method ?? 'GET'])).toEqual([
        [attachedUrl, 'GET'], [reusableUrl, 'GET'], [reusableUrl, 'PUT'],
      ]);
      const body = JSON.parse(String(fetchMock.mock.calls[2]![1]?.body));
      expect(body).toMatchObject({
        include: [...latestInclude, invitee], require: policy.require,
        exclude: policy.exclude, session_duration: policy.session_duration, mfa_config: policy.mfa_config,
      });
      expect(body).not.toHaveProperty('precedence');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('preserves precedence when the allow policy belongs to the app', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(success([policy]))
      .mockResolvedValueOnce(success({ ...policy, include: [...policy.include, invitee] }));
    try {
      const result = await syncEmailToCloudflareAccessPolicy(bindings, invitee.email.email);
      expect(result.synced).toBe(true);
      expect(fetchMock.mock.calls[1]?.[0]).toBe(`${attachedUrl}/${policy.id}`);
      expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
        include: [...policy.include, invitee], precedence: 3, require: policy.require,
      });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('does not add email access to a policy shared with another application', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(success([{ ...policy, reusable: true }]))
      .mockResolvedValueOnce(success({ ...policy, reusable: true, app_count: 2 }));
    try {
      const result = await syncEmailToCloudflareAccessPolicy(bindings, invitee.email.email);
      expect(result.synced).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('removes a deleted user email from a non-shared Access allow policy while preserving other rules', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(success([{ ...policy, include: [...policy.include, invitee] }]))
      .mockResolvedValueOnce(success({ ...policy, include: policy.include }));
    try {
      const result = await removeEmailFromCloudflareAccessPolicy(bindings, ' Guest@Example.Test ');
      expect(result.synced).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
        include: policy.include,
        require: policy.require,
        precedence: 3,
      });
    } finally {
      fetchMock.mockRestore();
    }
  });
});

describe('Phase 2: Auth, Profiles, History, My List & Admin API', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM watch_history'),
      env.DB.prepare('DELETE FROM my_list'),
      env.DB.prepare('DELETE FROM profiles'),
      env.DB.prepare('DELETE FROM invites'),
      env.DB.prepare('DELETE FROM users'),
    ]);
  });

  it('returns D1 health and bootstraps the designated owner with an admin profile', async () => {
    const healthRes = await apiRequest('/api/health');
    expect(healthRes.status).toBe(200);
    const health = await healthRes.json<{ ok: boolean; service: string }>();
    expect(health.ok).toBe(true);
    expect(health.service).toBe('Arrflix');

    expect((await apiRequest('/api/auth/me', {}, 'member@arrflix.local')).status).toBe(403);
    const meRes = await apiRequest('/api/auth/me');
    expect(meRes.status).toBe(200);
    const me = await meRes.json<AuthSession>();
    expect(me.user.email).toBe(OWNER_EMAIL);
    expect(me.user.role).toBe('admin');
    expect(me.user.status).toBe('active');
    expect(me.profiles).toHaveLength(1);
    expect(me.profiles[0]).toMatchObject({ name: 'Owner', is_admin_profile: true, has_pin: false });
    expect(me.devMode).toBe(true);
  });

  it('enforces invite-only onboarding, one-time token consumption, and immediate user revocation', async () => {
    // Bootstrap admin
    const adminMe = await apiRequest('/api/auth/me');
    expect(adminMe.status).toBe(200);
    const { user, profiles } = await adminMe.json<AuthSession>();
    const adminHeaders = { 'X-Profile-Id': profiles[0]!.id };

    // Uninvited member is blocked
    const strangerRes = await apiRequest('/api/auth/me', {}, 'member@arrflix.local');
    expect(strangerRes.status).toBe(403);
    const strangerBody = await strangerRes.json<{ code: string }>();
    expect(strangerBody.code).toBe('INVITE_REQUIRED');

    // Member cannot access admin endpoints
    const forbiddenCreate = await apiRequest(
      '/api/admin/invites',
      { method: 'POST', body: JSON.stringify({ email: 'member@arrflix.local' }) },
      'member@arrflix.local',
    );
    expect(forbiddenCreate.status).toBe(403);

    // Preserve the restrictions on links issued before public claims were introduced.
    const legacyToken = '1'.repeat(48);
    await env.DB.prepare('INSERT INTO invites (id, token, email, created_by, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind('legacy-invite', legacyToken, 'member@arrflix.local', user.id, new Date(Date.now() + 60_000).toISOString()).run();

    // Wrong email cannot accept email-restricted invite
    const mismatchRes = await apiRequest(
      '/api/invites/accept',
      { method: 'POST', body: JSON.stringify({ token: legacyToken }) },
      'other@arrflix.local',
    );
    expect(mismatchRes.status).toBe(403);

    // Invited member redeems invite
    const acceptRes = await apiRequest(
      '/api/invites/accept',
      { method: 'POST', body: JSON.stringify({ token: legacyToken }) },
      'member@arrflix.local',
    );
    expect(acceptRes.status).toBe(201);
    const accepted = await acceptRes.json<{
      user: { id: string; email: string; role: string };
      profiles: Array<{ id: string }>;
    }>();
    expect(accepted.user.role).toBe('member');
    expect(accepted.profiles).toHaveLength(0);
    const memberMeBeforeCreate = await apiRequest('/api/auth/me', {}, accepted.user.email);
    expect(memberMeBeforeCreate.status).toBe(200);
    expect((await memberMeBeforeCreate.json<AuthSession>()).profiles).toHaveLength(0);
    expect((await apiRequest('/api/admin/overview', { headers: adminHeaders }, accepted.user.email)).status).toBe(403);
    expect((await apiRequest(`/api/admin/users/${accepted.user.id}/role`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ role: 'admin' }),
    })).status).toBe(403);

    // Same one-time invite cannot be reused by a third user
    const reuseRes = await apiRequest(
      '/api/invites/accept',
      { method: 'POST', body: JSON.stringify({ token: legacyToken }) },
      'third@arrflix.local',
    );
    expect(reuseRes.status).toBe(409);

    // Admin revokes member; subsequent API call is blocked immediately
    const revokeRes = await apiRequest(`/api/admin/users/${accepted.user.id}/revoke`, {
      method: 'PATCH',
      headers: adminHeaders,
    });
    expect(revokeRes.status).toBe(200);

    const blockedRes = await apiRequest('/api/auth/me', {}, 'member@arrflix.local');
    expect(blockedRes.status).toBe(403);
    const blockedBody = await blockedRes.json<{ code: string }>();
    expect(blockedBody.code).toBe('USER_REVOKED');

    // Admin restores member
    const restoreRes = await apiRequest(`/api/admin/users/${accepted.user.id}/restore`, {
      method: 'PATCH',
      headers: adminHeaders,
    });
    expect(restoreRes.status).toBe(200);
    const restoredMe = await apiRequest('/api/auth/me', {}, 'member@arrflix.local');
    expect(restoredMe.status).toBe(200);
  });

  async function generateLink(note?: string) {
    const session = await (await apiRequest('/api/auth/me')).json<AuthSession>();
    const res = await apiRequest('/api/admin/invites', {
      method: 'POST', headers: { 'X-Profile-Id': session.profiles[0]!.id }, body: JSON.stringify({ note }),
    });
    expect(res.status).toBe(201);
    return res.json<CreateInviteResponse>();
  }

  function publicRequest(path: string, init?: RequestInit) {
    return app.fetch(new Request(`https://arrflix.example.test${path}`, init), {
      ...env, ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com', ACCESS_AUD: 'audience',
      CF_ACCOUNT_ID: 'account', CF_ACCESS_APP_ID: 'app', CF_API_TOKEN: 'test-token',
      ALLOWED_ORIGIN: 'https://arrflix.example.test',
    });
  }

  function claim(path: string, email: string) {
    return publicRequest(`${path}/claim`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }),
    });
  }

  const policyResponse = () => Response.json({ success: true, result: [{
    id: 'policy', name: 'Arrflix allowlist', decision: 'allow', include: [],
  }] });

  it('generates a public link and admits exactly one claimant without an Access JWT', async () => {
    const { invite, inviteUrl } = await generateLink(' Jake ');
    const path = new URL(inviteUrl).pathname;
    expect(path).toMatch(/^\/api\/invite\/[a-f0-9]{48}$/);
    expect(invite).toMatchObject({ note: 'Jake', email: null, usedAt: null, claimMode: 'link' });
    const page = await publicRequest(path);
    expect(page.status).toBe(200);
    expect(page.headers.get('Cache-Control')).toBe('no-store');
    expect(page.headers.get('Content-Security-Policy')).toContain('img-src data:');
    const pageHtml = await page.text();
    expect(pageHtml).toContain('Continue to Arrflix');
    expect(pageHtml).toContain('<img class="brand" src="data:image/png;base64,');
    expect((await publicRequest('/api/auth/me')).status).toBe(401);
    expect((await apiRequest('/api/invites/accept', { method: 'POST', body: JSON.stringify({ token: invite.token }) }, 'guest@example.test')).status).toBe(404);

    const cf = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(policyResponse())
      .mockResolvedValueOnce(Response.json({ success: true }));
    try {
      const results = await Promise.all([claim(path, ' Guest@Example.Test '), claim(path, 'other@example.test')]);
      expect(results.map((response) => response.status).sort()).toEqual([200, 410]);
      expect(await results.find((response) => response.ok)!.json()).toEqual({ ok: true, redirectUrl: 'https://arrflix.example.test/', signedIn: false });
      expect(cf).toHaveBeenCalledTimes(2);
      const row = await env.DB.prepare('SELECT i.email, i.used_at, i.claim_id, u.role FROM invites i JOIN users u ON u.id = i.used_by WHERE i.id = ?')
        .bind(invite.id).first<{ email: string; used_at: string; claim_id: string | null; role: string }>();
      expect(['guest@example.test', 'other@example.test']).toContain(row?.email);
      expect(row).toMatchObject({ used_at: expect.any(String), claim_id: null, role: 'member' });
      expect(await (await publicRequest(path)).text()).toContain('Invite Expired or Already Used');
      expect((await publicRequest('/api/invite/test-invalid-token', { method: 'HEAD' })).status).toBe(404);

      // Newly claimed user starts with 0 profiles on Who's Watching until they create one
      const claimedEmail = row!.email;
      const newUserMe = await apiRequest('/api/auth/me', {}, claimedEmail);
      expect(newUserMe.status).toBe(200);
      expect((await newUserMe.json<AuthSession>()).profiles).toEqual([]);
      const createdProfileRes = await apiRequest(
        '/api/profiles',
        { method: 'POST', body: JSON.stringify({ name: 'Jake' }) },
        claimedEmail,
      );
      expect(createdProfileRes.status).toBe(201);
      const createdProfile = (await createdProfileRes.json<{ profile: Profile }>()).profile;
      expect(createdProfile.name).toBe('Jake');

      // Allows safe raster custom avatar uploads and rejects unsafe data URIs
      const validCustomDataUri = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
      const customAvatarRes = await apiRequest(
        `/api/profiles/${createdProfile.id}`,
        { method: 'PATCH', body: JSON.stringify({ avatarUrl: validCustomDataUri }) },
        claimedEmail,
      );
      expect(customAvatarRes.status).toBe(200);
      expect((await customAvatarRes.json<{ profile: Profile }>()).profile.avatarUrl).toBe(validCustomDataUri);

      const unsafeAvatarRes = await apiRequest(
        `/api/profiles/${createdProfile.id}`,
        { method: 'PATCH', body: JSON.stringify({ avatarUrl: 'data:image/svg+xml;base64,PHN2Zz4=' }) },
        claimedEmail,
      );
      expect(unsafeAvatarRes.status).toBe(400);
    } finally {
      cf.mockRestore();
    }
  });

  it('releases the claim after an Access failure and never creates an account during the failed attempt', async () => {
    const { invite, inviteUrl } = await generateLink();
    const path = new URL(inviteUrl).pathname;
    const email = 'guest@example.test';
    const cf = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(policyResponse())
      .mockResolvedValueOnce(Response.json({ success: false }, { status: 502 }))
      .mockResolvedValueOnce(policyResponse())
      .mockResolvedValueOnce(Response.json({ success: true }));
    try {
      expect((await claim(path, email)).status).toBe(502);
      expect(await env.DB.prepare('SELECT email, used_at, claim_id FROM invites WHERE id = ?').bind(invite.id).first())
        .toEqual({ email: null, used_at: null, claim_id: null });
      expect(await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first()).toBeNull();
      expect((await claim(path, email)).status).toBe(200);
      expect((await claim(path, email)).status).toBe(410);
    } finally {
      cf.mockRestore();
    }
  });

  it('only accepts the flagged admin profile and requires its current unlock token when PIN-protected', async () => {
    const session = await (await apiRequest('/api/auth/me')).json<AuthSession>();
    const admin = session.profiles[0]!;
    const duplicate = await (await apiRequest('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name: 'Owner', is_admin_profile: true }),
    })).json<{ profile: Profile }>();
    expect(duplicate.profile.is_admin_profile).toBe(false);

    const adminPath = '/api/admin/invites/missing';
    const tryAdmin = (profileId?: string, token?: string) => {
      const headers = new Headers();
      if (profileId) headers.set('X-Profile-Id', profileId);
      if (token) headers.set('X-Profile-Unlock', token);
      return apiRequest(adminPath, { method: 'DELETE', headers });
    };
    expect((await tryAdmin()).status).toBe(403);
    expect((await tryAdmin(duplicate.profile.id)).status).toBe(403);
    expect((await tryAdmin(admin.id)).status).toBe(404);

    const pinPath = `/api/profiles/${admin.id}/pin`;
    const change = (pin: string | null, currentPin?: string) =>
      apiRequest(pinPath, { method: 'PUT', body: JSON.stringify({ pin, currentPin }) });
    const verify = (pin: string) =>
      apiRequest(`/api/profiles/${admin.id}/verify-pin`, { method: 'POST', body: JSON.stringify({ pin }) });

    expect((await change('123')).status).toBe(400);
    const pinSet = await change('0159');
    expect(pinSet.status).toBe(200);
    const { profile } = await pinSet.json<{ profile: Profile }>();
    expect(profile).toEqual({ ...admin, has_pin: true });
    const listed = await (await apiRequest('/api/auth/me')).json<AuthSession>();
    expect(listed.profiles.find((entry) => entry.id === admin.id)).toEqual(profile);
    const stored = await env.DB.prepare('SELECT pin_hash FROM profiles WHERE id = ?')
      .bind(admin.id).first<{ pin_hash: string }>();
    expect(stored?.pin_hash).toMatch(/^[0-9a-f-]{36}:[0-9a-f]{64}$/);
    const samePin = await apiRequest(`/api/profiles/${duplicate.profile.id}/pin`, {
      method: 'PUT',
      body: JSON.stringify({ pin: '0159' }),
    });
    expect(samePin.status).toBe(200);
    const otherHash = await env.DB.prepare('SELECT pin_hash FROM profiles WHERE id = ?')
      .bind(duplicate.profile.id).first<{ pin_hash: string }>();
    expect(otherHash?.pin_hash).not.toBe(stored?.pin_hash);

    expect((await change(null)).status).toBe(400);
    expect((await verify('0000')).status).toBe(403);
    expect((await tryAdmin(admin.id)).status).toBe(403);
    const unlock = await verify('0159');
    expect(unlock.status).toBe(200);
    expect(unlock.headers.get('Cache-Control')).toBe('no-store');
    const { unlockToken } = await unlock.json<ProfilePinVerification>();
    expect(unlockToken).toBeTruthy();
    expect((await tryAdmin(admin.id, unlockToken!)).status).toBe(404);
    expect((await tryAdmin(duplicate.profile.id, unlockToken!)).status).toBe(403);
    for (const path of ['/api/history', '/api/my-list']) {
      expect((await apiRequest(`${path}?profileId=${admin.id}`)).status).toBe(404);
      expect((await apiRequest(`${path}?profileId=${admin.id}`, {
        headers: { 'X-Profile-Unlock': unlockToken! },
      })).status).toBe(200);
    }
    expect((await apiRequest(`/api/profiles/${duplicate.profile.id}`, { method: 'DELETE' })).status).toBe(403);
    expect((await change('6120', '0159')).status).toBe(200);
    expect((await tryAdmin(admin.id, unlockToken!)).status).toBe(403);
    expect((await change(null, '0159')).status).toBe(403);
    expect((await change(null, '6120')).status).toBe(200);
    expect((await tryAdmin(admin.id)).status).toBe(404);
  });

  it('rate-limits repeated PIN guesses per profile', async () => {
    const { profiles } = await (await apiRequest('/api/auth/me')).json<AuthSession>();
    const path = `/api/profiles/${profiles[0]!.id}`;
    expect((await apiRequest(`${path}/pin`, {
      method: 'PUT', body: JSON.stringify({ pin: '1357' }),
    })).status).toBe(200);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await apiRequest(`${path}/verify-pin`, {
        method: 'POST', body: JSON.stringify({ pin: '0000' }),
      })).status).toBe(403);
    }
    expect((await apiRequest(`${path}/verify-pin`, {
      method: 'POST', body: JSON.stringify({ pin: '1357' }),
    })).status).toBe(429);
  });

  it('isolates profiles, watch history (movie + TV specials), and my_list per profile', async () => {
    const meRes = await apiRequest('/api/auth/me');
    const me = await meRes.json<{ profiles: Array<{ id: string }> }>();
    const p1 = me.profiles[0]!.id;

    // Create second profile (Kids)
    const p2Res = await apiRequest('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name: 'Kids', isKids: true }),
    });
    expect(p2Res.status).toBe(201);
    const p2Data = await p2Res.json<{ profile: { id: string; isKids: boolean } }>();
    expect(p2Data.profile.isKids).toBe(true);
    const p2 = p2Data.profile.id;

    // Upsert movie progress twice (tests NULL season/episode conflict index)
    await apiRequest('/api/history', {
      method: 'POST',
      body: JSON.stringify({
        profileId: p1,
        tmdbId: 550,
        mediaType: 'movie',
        progressSeconds: 120,
        durationSeconds: 3600,
        title: 'Fight Club',
      }),
    });
    const updateMovie = await apiRequest('/api/history', {
      method: 'POST',
      body: JSON.stringify({
        profileId: p1,
        tmdbId: 550,
        mediaType: 'movie',
        progressSeconds: 450,
        durationSeconds: 3600,
      }),
    });
    expect(updateMovie.status).toBe(200);

    // Upsert TV Season 0 Episode 1 (Special) and Season 1 Episode 1
    await apiRequest('/api/history', {
      method: 'POST',
      body: JSON.stringify({
        profileId: p1,
        tmdbId: 1399,
        mediaType: 'tv',
        season: 0,
        episode: 1,
        progressSeconds: 300,
        durationSeconds: 1800,
        title: 'Show Special',
      }),
    });

    // Add item to p1 My List
    const addList = await apiRequest('/api/my-list', {
      method: 'POST',
      body: JSON.stringify({
        profileId: p1,
        tmdbId: 550,
        mediaType: 'movie',
        title: 'Fight Club',
      }),
    });
    expect(addList.status).toBe(201);

    // Verify p1 has 2 history items and 1 my-list item, while p2 has 0
    const p1Hist = await (
      await apiRequest(`/api/history?profileId=${p1}&continueWatching=1`)
    ).json<{ items: Array<{ tmdbId: number; progressSeconds: number }> }>();
    const p2Hist = await (
      await apiRequest(`/api/history?profileId=${p2}`)
    ).json<{ items: unknown[] }>();
    const p1List = await (
      await apiRequest(`/api/my-list?profileId=${p1}`)
    ).json<{ items: Array<{ tmdbId: number }> }>();
    const p2List = await (
      await apiRequest(`/api/my-list?profileId=${p2}`)
    ).json<{ items: unknown[] }>();

    expect(p1Hist.items).toHaveLength(2);
    expect(p1Hist.items.find((i) => i.tmdbId === 550)?.progressSeconds).toBe(450);
    expect(p2Hist.items).toHaveLength(0);
    expect(p1List.items).toHaveLength(1);
    expect(p2List.items).toHaveLength(0);

    // Cannot delete last remaining profile after deleting p2
    const delP2 = await apiRequest(`/api/profiles/${p2}`, { method: 'DELETE' });
    expect(delP2.status).toBe(200);
    const delP1 = await apiRequest(`/api/profiles/${p1}`, { method: 'DELETE' });
    expect(delP1.status).toBe(400);
  });

  it('validates Cloudflare Zero Trust Access RS256 JWTs, handles key rotation, and blocks revoked users', async () => {
    const key1 = await generateKeyPair('RS256');
    const jwk1 = await exportJWK(key1.publicKey);
    jwk1.kid = 'cf-test-key-1';
    jwk1.alg = 'RS256';
    jwk1.use = 'sig';

    const key2 = await generateKeyPair('RS256');
    const jwk2 = await exportJWK(key2.publicKey);
    jwk2.kid = 'cf-test-key-2';
    jwk2.alg = 'RS256';
    jwk2.use = 'sig';

    const accessOrigin = 'https://arrflix-team.cloudflareaccess.com';
    let currentKeys = [jwk1];

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${accessOrigin}/cdn-cgi/access/certs`) {
        return Response.json({ keys: currentKeys });
      }
      throw new Error(`Unexpected external fetch in test: ${url}`);
    });

    try {
      const accessEnv: AppBindings = {
        ...(env as unknown as AppBindings),
        ACCESS_TEAM_DOMAIN: accessOrigin,
        ACCESS_AUD: 'arrflix-aud-tag',
      };

      // Missing JWT fails with 401 even though DEV_USER_EMAIL is set
      const unauthRes = await app.fetch(new Request('http://localhost/api/auth/me'), accessEnv);
      expect(unauthRes.status).toBe(401);

      // Valid RS256 JWT succeeds and bootstraps user as admin
      const validJwt = await new SignJWT({ email: OWNER_EMAIL })
        .setProtectedHeader({ alg: 'RS256', kid: 'cf-test-key-1' })
        .setIssuer(accessOrigin)
        .setAudience('arrflix-aud-tag')
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(key1.privateKey);

      const okRes = await app.fetch(
        new Request('http://localhost/api/auth/me', {
          headers: { 'Cf-Access-Jwt-Assertion': validJwt },
        }),
        accessEnv,
      );
      expect(okRes.status).toBe(200);
      const okBody = await okRes.json<{
        user: { id: string; email: string; role: string };
        devMode: boolean;
      }>();
      expect(okBody.user.email).toBe(OWNER_EMAIL);
      expect(okBody.user.role).toBe('admin');
      expect(okBody.devMode).toBe(false);

      // Simulate key rotation: JWT signed with key2 while KV cached key1 -> triggers JWKS refresh
      currentKeys = [jwk1, jwk2];
      const rotatedJwt = await new SignJWT({ email: OWNER_EMAIL })
        .setProtectedHeader({ alg: 'RS256', kid: 'cf-test-key-2' })
        .setIssuer(accessOrigin)
        .setAudience('arrflix-aud-tag')
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(key2.privateKey);

      const rotatedRes = await app.fetch(
        new Request('http://localhost/api/auth/me', {
          headers: { 'Cf-Access-Jwt-Assertion': rotatedJwt },
        }),
        accessEnv,
      );
      expect(rotatedRes.status).toBe(200);

      // Wrong audience fails with 401
      const badAudJwt = await new SignJWT({ email: 'alice@example.com' })
        .setProtectedHeader({ alg: 'RS256', kid: 'cf-test-key-2' })
        .setIssuer(accessOrigin)
        .setAudience('wrong-aud')
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(key2.privateKey);

      const badRes = await app.fetch(
        new Request('http://localhost/api/auth/me', {
          headers: { 'Cf-Access-Jwt-Assertion': badAudJwt },
        }),
        accessEnv,
      );
      expect(badRes.status).toBe(401);

      // Revoked user is blocked even with a valid cached Access JWT
      await env.DB.prepare("UPDATE users SET status = 'revoked' WHERE id = ?")
        .bind(okBody.user.id)
        .run();

      const revokedRes = await app.fetch(
        new Request('http://localhost/api/auth/me', {
          headers: { 'Cf-Access-Jwt-Assertion': rotatedJwt },
        }),
        accessEnv,
      );
      expect(revokedRes.status).toBe(403);
      const revokedBody = await revokedRes.json<{ code: string }>();
      expect(revokedBody.code).toBe('USER_REVOKED');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('permanently deletes users and cleans up single or historical invites while keeping pending invites', async () => {
    const adminMe = await (await apiRequest('/api/auth/me')).json<AuthSession>();
    const adminHeaders = { 'X-Profile-Id': adminMe.profiles[0]!.id };

    // Admin cannot delete themselves
    expect((await apiRequest(`/api/admin/users/${adminMe.user.id}`, {
      method: 'DELETE',
      headers: adminHeaders,
    })).status).toBe(400);

    // Create member + claim invite + add profile, watch history, my_list, and PIN
    const claimedSetup = await generateLink('Claimed');
    const claimPath = new URL(claimedSetup.inviteUrl).pathname;
    const cf = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(policyResponse())
      .mockResolvedValueOnce(Response.json({ success: true }));
    try {
      expect((await claim(claimPath, 'guest@example.test')).status).toBe(200);
    } finally {
      cf.mockRestore();
    }

    const memberSession = await (await apiRequest('/api/auth/me', {}, 'guest@example.test')).json<AuthSession>();
    const memberProfile = await (await apiRequest('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name: 'Guest Profile' }),
    }, 'guest@example.test')).json<{ profile: Profile }>();

    await apiRequest(`/api/profiles/${memberProfile.profile.id}/pin`, {
      method: 'PUT',
      body: JSON.stringify({ pin: '2468' }),
    }, 'guest@example.test');
    await apiRequest('/api/history', {
      method: 'POST',
      body: JSON.stringify({
        profileId: memberProfile.profile.id,
        tmdbId: 550,
        mediaType: 'movie',
        progressSeconds: 100,
        durationSeconds: 3600,
      }),
    }, 'guest@example.test');
    await apiRequest('/api/my-list', {
      method: 'POST',
      body: JSON.stringify({
        profileId: memberProfile.profile.id,
        tmdbId: 550,
        mediaType: 'movie',
      }),
    }, 'guest@example.test');

    // Permanently remove member and verify all cascaded rows are wiped
    const delUserRes = await apiRequest(`/api/admin/users/${memberSession.user.id}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    expect(delUserRes.status).toBe(200);
    expect(await delUserRes.json<DeleteUserResponse>()).toMatchObject({
      deleted: true,
      id: memberSession.user.id,
      email: 'guest@example.test',
    });

    expect(await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(memberSession.user.id).first()).toBeNull();
    expect(await env.DB.prepare('SELECT id FROM profiles WHERE user_id = ?').bind(memberSession.user.id).first()).toBeNull();
    expect(await env.DB.prepare('SELECT id FROM watch_history WHERE profile_id = ?').bind(memberProfile.profile.id).first()).toBeNull();
    expect(await env.DB.prepare('SELECT id FROM my_list WHERE profile_id = ?').bind(memberProfile.profile.id).first()).toBeNull();
    expect((await apiRequest('/api/auth/me', {}, 'guest@example.test')).status).toBe(403);

    // Create 2 revoked invites, 1 expired invite, and 1 active pending invite
    const revokedSingle = await generateLink('Revoked single');
    const revokedBulk = await generateLink('Revoked bulk');
    const pendingKeep = await generateLink('Keep pending');

    expect((await apiRequest(`/api/admin/invites/${revokedSingle.invite.id}`, {
      method: 'DELETE',
      headers: adminHeaders,
    })).status).toBe(200);
    expect((await apiRequest(`/api/admin/invites/${revokedBulk.invite.id}`, {
      method: 'DELETE',
      headers: adminHeaders,
    })).status).toBe(200);

    await env.DB.prepare(
      "INSERT INTO invites (id, token, note, claim_mode, created_by, expires_at) VALUES (?, ?, ?, 'link', ?, ?)",
    ).bind('expired-inv', 'a'.repeat(48), 'Old expired', adminMe.user.id, '2020-01-01T00:00:00.000Z').run();

    // Permanently remove one revoked invite cleanly
    const permSingleRes = await apiRequest(`/api/admin/invites/${revokedSingle.invite.id}?permanent=1`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    expect(permSingleRes.status).toBe(200);
    expect((await apiRequest(`/api/admin/invites/${revokedSingle.invite.id}?permanent=1`, {
      method: 'DELETE',
      headers: adminHeaders,
    })).status).toBe(404);

    // Clear remaining old invite history (Claimed + Revoked + Expired), preserving Pending
    const clearRes = await apiRequest('/api/admin/invites/history', {
      method: 'DELETE',
      headers: adminHeaders,
    });
    expect(clearRes.status).toBe(200);
    const cleared = await clearRes.json<DeleteInviteHistoryResponse>();
    expect(cleared.deletedCount).toBe(3);

    const remaining = await env.DB.prepare('SELECT id FROM invites').all<{ id: string }>();
    expect(remaining.results.map((r) => r.id)).toEqual([pendingKeep.invite.id]);
    expect((await publicRequest(new URL(pendingKeep.inviteUrl).pathname)).status).toBe(200);
  });
});
