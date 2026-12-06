import type { AuthSession, Profile, ProfilePinVerification, WatchHistoryItem } from '@arrflix/shared';
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/index';
import { isLocalDevHost } from '../src/middleware/auth';
import { fetchAndConvertSubtitleVtt } from '../src/lib/subtitles';
import { markActiveWatchHash } from '../src/lib/streamResolver';
import type { AppBindings } from '../src/types';

const bindings = env as unknown as AppBindings;

function apiRequest(path: string, init: RequestInit = {}, origin = 'http://localhost'): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return Promise.resolve(app.fetch(new Request(`${origin}${path}`, { ...init, headers }), bindings));
}

function fakeKv() {
  const store = new Map<string, string>();
  let puts = 0;
  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      puts += 1;
      store.set(key, value);
    },
  } as unknown as KVNamespace;
  return { kv, store, putCount: () => puts };
}

describe('Hardening', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM profile_pin_attempts'),
      env.DB.prepare('DELETE FROM watch_history'),
      env.DB.prepare('DELETE FROM my_list'),
      env.DB.prepare('DELETE FROM profiles'),
      env.DB.prepare('DELETE FROM invites'),
      env.DB.prepare('DELETE FROM users'),
    ]);
  });

  it('writes a watch marker at most once per hour and ignores malformed hashes', async () => {
    const { kv, store, putCount } = fakeKv();
    const hash = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01';

    await markActiveWatchHash(kv, hash);
    await markActiveWatchHash(kv, hash);
    await markActiveWatchHash(kv, hash.toLowerCase());
    expect(putCount()).toBe(1);
    expect(store.has(`watching:${hash.toLowerCase()}`)).toBe(true);

    store.set(`watching:${hash.toLowerCase()}`, new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString());
    await markActiveWatchHash(kv, hash);
    expect(putCount()).toBe(2);

    await markActiveWatchHash(kv, 'not a hash');
    await markActiveWatchHash(kv, `${'a'.repeat(40)}/../x`);
    await markActiveWatchHash(kv, null);
    expect(putCount()).toBe(2);
  });

  it('requires the PIN (or an unlock token) to edit a PIN-protected profile', async () => {
    await apiRequest('/api/auth/me');
    const created = await (await apiRequest('/api/profiles', {
      method: 'POST', body: JSON.stringify({ name: 'Parents' }),
    })).json<{ profile: Profile }>();
    const path = `/api/profiles/${created.profile.id}`;
    expect((await apiRequest(`${path}/pin`, { method: 'PUT', body: JSON.stringify({ pin: '4321' }) })).status).toBe(200);

    const patch = (body: object, headers?: HeadersInit) =>
      apiRequest(path, { method: 'PATCH', body: JSON.stringify(body), headers });

    const locked = await patch({ isKids: true });
    expect(locked.status).toBe(403);
    expect((await locked.json<{ code: string }>()).code).toBe('PROFILE_LOCKED');
    expect((await patch({ isKids: true, currentPin: '0000' })).status).toBe(403);

    const withPin = await patch({ name: 'Grown-ups', currentPin: '4321' });
    expect(withPin.status).toBe(200);
    expect((await withPin.json<{ profile: Profile }>()).profile).toMatchObject({ name: 'Grown-ups', has_pin: true });

    const { unlockToken } = await (await apiRequest(`${path}/verify-pin`, {
      method: 'POST', body: JSON.stringify({ pin: '4321' }),
    })).json<ProfilePinVerification>();
    const withToken = await patch({ name: 'Parents' }, { 'X-Profile-Unlock': unlockToken! });
    expect(withToken.status).toBe(200);

    const unlockedProfile = await (await apiRequest('/api/profiles', {
      method: 'POST', body: JSON.stringify({ name: 'Open' }),
    })).json<{ profile: Profile }>();
    expect((await apiRequest(`/api/profiles/${unlockedProfile.profile.id}`, {
      method: 'PATCH', body: JSON.stringify({ isKids: true }),
    })).status).toBe(200);
    expect((await apiRequest(`/api/profiles/${unlockedProfile.profile.id}`, {
      method: 'PATCH', body: '{not json',
    })).status).toBe(400);
  });

  it('refuses media routes without a profile, so leaving it out cannot lift Kids restrictions', async () => {
    // Signing in creates the owner's profile; these requests still name none.
    expect((await (await apiRequest('/api/auth/me')).json<AuthSession>()).profiles).not.toHaveLength(0);
    const requests: Array<[string, RequestInit?]> = [
      ['/api/tmdb/home'],
      ['/api/tmdb/search?q=matrix'],
      ['/api/tmdb/details/movie/603'],
      ['/api/tmdb/tv/1399/season/1'],
      ['/api/stream/resolve', { method: 'POST', body: JSON.stringify({ tmdbId: 603, mediaType: 'movie' }) }],
      ['/api/live/guide'],
      ['/api/live/resolve', { method: 'POST', body: JSON.stringify({ channelId: 'any' }) }],
    ];
    for (const [path, init] of requests) {
      expect((await apiRequest(path, init)).status, path).toBe(403);
      // A profile that isn't the user's is refused the same way.
      expect((await apiRequest(path, { ...init, headers: { 'X-Profile-Id': crypto.randomUUID() } })).status, path).toBe(403);
    }
  });

  it('only honours DEV_USER_EMAIL bypass on local hosts', async () => {
    expect(isLocalDevHost('localhost')).toBe(true);
    expect(isLocalDevHost('127.0.0.1')).toBe(true);
    expect(isLocalDevHost('[::1]')).toBe(true);
    expect(isLocalDevHost('192.168.1.20')).toBe(true);
    expect(isLocalDevHost('172.20.0.5')).toBe(true);
    expect(isLocalDevHost('stream.example.com')).toBe(false);
    expect(isLocalDevHost('172.32.0.1')).toBe(false);
    expect(isLocalDevHost('localhost.evil.test')).toBe(false);

    const remote = await apiRequest('/api/auth/me', {
      headers: { 'X-Dev-User-Email': 'intruder@example.test' },
    }, 'https://arrflix-api.example.workers.dev');
    expect(remote.status).toBe(401);
    expect((await remote.json<{ code: string }>()).code).toBe('UNAUTHORIZED');
    expect((await apiRequest('/api/auth/me')).status).toBe(200);
  });

  it('rejects SubDL links on look-alike domains', async () => {
    await expect(fetchAndConvertSubtitleVtt(bindings, {
      provider: 'subdl', link: 'https://evilsubdl.com/subtitle/1.zip',
    })).rejects.toThrow('Blocked untrusted subtitle domain');
    await expect(fetchAndConvertSubtitleVtt(bindings, {
      provider: 'subdl', link: 'http://dl.subdl.com/subtitle/1.zip',
    })).rejects.toThrow('Blocked untrusted subtitle domain');
  });

  it('sanitizes client-supplied watch history metadata', async () => {
    const session = await (await apiRequest('/api/auth/me')).json<AuthSession>();
    const profileId = session.profiles[0]!.id;
    const res = await apiRequest('/api/history', {
      method: 'POST',
      body: JSON.stringify({
        profileId,
        tmdbId: 550,
        mediaType: 'movie',
        progressSeconds: 'abc',
        durationSeconds: 1e12,
        title: '  Fight Club  ',
        posterPath: 'javascript:alert(1)',
        backdropPath: '/backdrop.jpg',
      }),
    });
    expect(res.status).toBe(200);
    const { item } = await res.json<{ item: WatchHistoryItem }>();
    expect(item).toMatchObject({
      progressSeconds: 0,
      durationSeconds: 86400,
      title: 'Fight Club',
      posterPath: null,
      backdropPath: '/backdrop.jpg',
    });
  });
});
