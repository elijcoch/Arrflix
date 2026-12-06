import { describe, expect, it } from 'vitest';
import {
  formatBytes, formatDurationSeconds, formatRuntime, formatTmdbScore, formatYear, tmdbBackdropUrl, tmdbPosterUrl,
} from './tmdbImages';

describe('TMDB image URLs', () => {
  it('builds sized image URLs and returns null without a path', () => {
    expect(tmdbPosterUrl('/p.jpg')).toBe('https://image.tmdb.org/t/p/w342/p.jpg');
    expect(tmdbBackdropUrl('/b.jpg', 'original')).toBe('https://image.tmdb.org/t/p/original/b.jpg');
    expect(tmdbPosterUrl(null)).toBeNull();
  });
});

describe('formatting', () => {
  it('formats years, scores and runtimes', () => {
    expect(formatYear('1999-03-31')).toBe('1999');
    expect(formatYear(undefined)).toBe('');
    expect(formatTmdbScore(8.24)).toBe('TMDB 8.2/10');
    expect(formatTmdbScore(0)).toBeNull();
    expect(formatTmdbScore(11)).toBeNull();
    expect(formatRuntime(136)).toBe('2h 16m');
    expect(formatRuntime(45)).toBe('45m');
    expect(formatRuntime(0)).toBe('');
  });

  it('formats playback times and file sizes', () => {
    expect(formatDurationSeconds(65)).toBe('1:05');
    expect(formatDurationSeconds(3725.9)).toBe('1:02:05');
    expect(formatDurationSeconds(-5)).toBe('0:00');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('2 KB');
    expect(formatBytes(4.2 * 1024 ** 3)).toBe('4.20 GB');
  });
});
