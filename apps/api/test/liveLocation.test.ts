import { DEFAULT_PLAYBACK_PREFERENCES, locationTerms, normalizePlaybackPreferences, postalRegion, type LiveChannel } from '@arrflix/shared';
import { describe, expect, it } from 'vitest';
import { applyLivePreferences, channelPreferences } from '../src/lib/live';

const channel = (name: string, markets?: string[]): LiveChannel => ({
  id: `fastus:${name}`, addonId: 'fastus', name, logo: null, poster: null, background: null, genres: ['News'], description: null,
  ...(markets ? { markets } : {}),
});

describe('live TV location', () => {
  it('reads states and metros from ZIP and postal codes', () => {
    expect(postalRegion('us', '28202')).toBe('NC');
    expect(postalRegion('us', '02139')).toBe('MA');
    expect(postalRegion('ca', 'M5V 2T6')).toBe('ON');
    expect(postalRegion('us', 'hello')).toBeNull();
    expect(locationTerms('us', { city: '', region: '', postalCode: '28027' })).toEqual(['north carolina', 'charlotte']);
    expect(locationTerms('us', { city: 'Saint Louis', region: 'mo', postalCode: '' })).toEqual(['st. louis', 'missouri']);
    expect(locationTerms('ca', { city: '', region: '', postalCode: 'T2P 1J9' })).toEqual(['alberta', 'calgary']);
  });

  it('cleans up what the user typed', () => {
    const prefs = normalizePlaybackPreferences({ liveLocation: { city: '  Charlotte ', region: 'NC', postalCode: '28202', extra: 1 } });
    expect(prefs.liveLocation).toEqual({ city: 'Charlotte', region: 'NC', postalCode: '28202' });
    expect(normalizePlaybackPreferences({ liveLocation: { city: ' ' } }).liveLocation).toBeNull();
  });

  it('puts the viewer’s local stations first and tags them', () => {
    const channels = [channel('CBS News 24/7'), channel('CBS News Chicago', ['chicago', 'illinois']), channel('WSOC Charlotte', ['charlotte', 'north carolina'])];
    const none = applyLivePreferences(channels, DEFAULT_PLAYBACK_PREFERENCES, new Map());
    expect(none.map((c) => c.name)).toEqual(['CBS News 24/7', 'CBS News Chicago', 'WSOC Charlotte']);
    const prefs = { ...DEFAULT_PLAYBACK_PREFERENCES, liveLocation: { city: '', region: '', postalCode: '28078' } };
    const here = applyLivePreferences(channels, prefs, new Map());
    expect(here.map((c) => c.name)).toEqual(['WSOC Charlotte', 'CBS News 24/7', 'CBS News Chicago']);
    expect(here[0]!.local).toBe(true);
    expect(here[1]!.local).toBeUndefined();
  });

  it('keeps local stations that stream below the minimum quality', () => {
    const checkedAt = Date.now() / 1000;
    const quality = new Map([
      ['fastus:CBS News Chicago', { best: 720, complete: true, checkedAt }],
      ['fastus:CBS News Boston', { best: 720, complete: true, checkedAt }],
    ]);
    const prefs = { ...DEFAULT_PLAYBACK_PREFERENCES, liveMinQuality: '1080p' as const, liveLocation: { city: 'Chicago', region: 'IL', postalCode: '' } };
    const kept = applyLivePreferences([channel('CBS News Boston', ['boston', 'massachusetts']), channel('CBS News Chicago', ['chicago', 'illinois'])], prefs, quality);
    expect(kept.map((c) => c.name)).toEqual(['CBS News Chicago']);
    expect(channelPreferences(kept[0]!, prefs).liveMinQuality).toBe('any');
    expect(channelPreferences(channel('CBS News Boston', ['boston']), prefs).liveMinQuality).toBe('1080p');
  });
});
