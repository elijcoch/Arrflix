import { DEFAULT_PLAYBACK_PREFERENCES, type AuthSession, type Profile } from '@arrflix/shared';
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/index';
import type { AppBindings } from '../src/types';

function apiRequest(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('Content-Type', 'application/json');
  return Promise.resolve(app.fetch(new Request(`http://localhost${path}`, { ...init, headers }), env as unknown as AppBindings));
}

describe('profile playback preferences', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  it('defaults, merges partial updates, and drops invalid values', async () => {
    const session = await (await apiRequest('/api/auth/me')).json<AuthSession>();
    const profile = session.profiles[0]!;
    expect(profile.preferences).toEqual(DEFAULT_PLAYBACK_PREFERENCES);

    const patch = (preferences: unknown) => apiRequest(`/api/profiles/${profile.id}`, {
      method: 'PATCH', body: JSON.stringify({ preferences }),
    });

    const first = await (await patch({ audioLanguages: ['ja', 'xx', 'en'], preferOriginalAudio: true, preferredQuality: '2160p' }))
      .json<{ profile: Profile }>();
    expect(first.profile.preferences).toMatchObject({
      audioLanguages: ['ja', 'en'], preferOriginalAudio: true, preferredQuality: '2160p', maxQuality: '2160p',
    });

    const second = await (await patch({ maxQuality: '720p', maxBitrateMbps: -5, subtitleMode: 'loud' })).json<{ profile: Profile }>();
    expect(second.profile.preferences).toMatchObject({
      audioLanguages: ['ja', 'en'], maxQuality: '720p', preferredQuality: '720p',
      maxBitrateMbps: DEFAULT_PLAYBACK_PREFERENCES.maxBitrateMbps, subtitleMode: DEFAULT_PLAYBACK_PREFERENCES.subtitleMode,
    });

    expect((await patch(['nope'])).status).toBe(400);
    const listed = await (await apiRequest('/api/profiles')).json<{ profiles: Profile[] }>();
    expect(listed.profiles.find((entry) => entry.id === profile.id)?.preferences.maxQuality).toBe('720p');
  });
});
