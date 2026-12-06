import type { SeasonSummary, WatchHistoryItem } from '@arrflix/shared';
import { describe, expect, it } from 'vitest';
import { isFinished, nextEpisode, resumePointFor, resumePosition } from './resume';

function watched(overrides: Partial<WatchHistoryItem>): WatchHistoryItem {
  return {
    id: crypto.randomUUID(), profileId: 'p1', tmdbId: 1399, mediaType: 'tv', season: 1, episode: 1,
    progressSeconds: 600, durationSeconds: 3000, updatedAt: '2026-12-01T10:00:00Z', ...overrides,
  };
}

function season(seasonNumber: number, episodeCount: number): SeasonSummary {
  return { id: seasonNumber, seasonNumber, name: `Season ${seasonNumber}`, overview: '', posterPath: null, episodeCount, airDate: null };
}

describe('resumePosition and isFinished', () => {
  it('resumes from saved progress, but not from the first seconds or the credits', () => {
    expect(resumePosition(undefined)).toBe(0);
    expect(resumePosition(watched({ progressSeconds: 8 }))).toBe(0);
    expect(resumePosition(watched({ progressSeconds: 600 }))).toBe(600);
    // Within the last minute, or past 93%, counts as finished.
    expect(isFinished(watched({ progressSeconds: 2950 }))).toBe(true);
    expect(isFinished(watched({ progressSeconds: 2800 }))).toBe(true);
    expect(isFinished(watched({ progressSeconds: 2700 }))).toBe(false);
    expect(resumePosition(watched({ progressSeconds: 2950 }))).toBe(0);
    // Unknown duration is never finished.
    expect(isFinished(watched({ durationSeconds: 0, progressSeconds: 9999 }))).toBe(false);
  });
});

describe('resumePointFor', () => {
  it('resumes a movie at its saved position', () => {
    expect(resumePointFor('movie', [watched({ mediaType: 'movie', season: null, episode: null, progressSeconds: 1200 })]))
      .toEqual({ resumeSeconds: 1200 });
    expect(resumePointFor('movie', [])).toEqual({ resumeSeconds: 0 });
  });

  it('starts a series nobody has watched at the first episode', () => {
    expect(resumePointFor('tv', [])).toEqual({ season: 1, episode: 1, resumeSeconds: 0 });
  });

  it('continues the most recently watched episode when it was left part-way', () => {
    const history = [
      watched({ season: 1, episode: 5, progressSeconds: 900, updatedAt: '2026-12-01T10:00:00Z' }),
      watched({ season: 1, episode: 2, progressSeconds: 300, updatedAt: '2026-12-03T10:00:00Z', episodeName: 'The Kingsroad' }),
    ];
    expect(resumePointFor('tv', history)).toEqual({ season: 1, episode: 2, episodeName: 'The Kingsroad', resumeSeconds: 300 });
  });

  it('moves to the next episode, across seasons, once the latest one was finished', () => {
    const seasons = [season(0, 3), season(1, 10), season(2, 10)];
    expect(resumePointFor('tv', [watched({ season: 1, episode: 4, progressSeconds: 2990 })], seasons))
      .toEqual({ season: 1, episode: 5, resumeSeconds: 0 });
    expect(resumePointFor('tv', [watched({ season: 1, episode: 10, progressSeconds: 2990 })], seasons))
      .toEqual({ season: 2, episode: 1, resumeSeconds: 0 });
    // The next episode's own saved progress is kept.
    const history = [
      watched({ season: 2, episode: 3, progressSeconds: 2990, updatedAt: '2026-12-05T10:00:00Z' }),
      watched({ season: 2, episode: 4, progressSeconds: 420, updatedAt: '2026-12-01T10:00:00Z' }),
    ];
    expect(resumePointFor('tv', history, seasons)).toEqual({ season: 2, episode: 4, resumeSeconds: 420 });
  });

  it('restarts the final episode when the whole show was finished', () => {
    const seasons = [season(1, 10)];
    expect(resumePointFor('tv', [watched({ season: 1, episode: 10, progressSeconds: 2990 })], seasons))
      .toEqual({ season: 1, episode: 10, resumeSeconds: 0 });
  });
});

describe('nextEpisode', () => {
  it('skips empty seasons and assumes another episode when the season list is unknown', () => {
    expect(nextEpisode(1, 10, [season(1, 10), season(2, 0), season(3, 8)])).toEqual({ season: 3, episode: 1 });
    expect(nextEpisode(4, 2)).toEqual({ season: 4, episode: 3 });
    expect(nextEpisode(4, 2, [season(1, 10)])).toEqual({ season: 4, episode: 3 });
  });
});
