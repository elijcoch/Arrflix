import type { SeasonSummary, WatchHistoryItem } from '@arrflix/shared';
import { describe, expect, it } from 'vitest';
import { resumePointFor } from '../../web/src/lib/resume';

const entry = (season: number, episode: number, progress: number, duration: number, updatedAt: string): WatchHistoryItem => ({
  id: `${season}:${episode}`, profileId: 'p', tmdbId: 37854, mediaType: 'tv', season, episode, episodeName: null,
  progressSeconds: progress, durationSeconds: duration, updatedAt,
} as unknown as WatchHistoryItem);
const seasons = [
  { seasonNumber: 0, episodeCount: 5 }, { seasonNumber: 1, episodeCount: 61 }, { seasonNumber: 2, episodeCount: 16 },
] as SeasonSummary[];

describe('resume point', () => {
  it('continues the last watched episode, or the next one once it is finished', () => {
    expect(resumePointFor('tv', [], seasons)).toEqual({ season: 1, episode: 1, resumeSeconds: 0 });
    expect(resumePointFor('tv', [entry(1, 3, 1400, 1440, '2026-12-01'), entry(1, 45, 600, 1440, '2026-12-03')], seasons))
      .toMatchObject({ season: 1, episode: 45, resumeSeconds: 600 });
    expect(resumePointFor('tv', [entry(1, 45, 1430, 1440, '2026-12-03')], seasons)).toMatchObject({ season: 1, episode: 46, resumeSeconds: 0 });
    expect(resumePointFor('tv', [entry(1, 61, 1430, 1440, '2026-12-03')], seasons)).toMatchObject({ season: 2, episode: 1 });
    expect(resumePointFor('movie', [{ ...entry(0, 0, 3000, 7200, 'x'), mediaType: 'movie', season: null, episode: null } as WatchHistoryItem]))
      .toEqual({ resumeSeconds: 3000 });
  });
});
