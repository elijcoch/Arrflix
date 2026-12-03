import type { MediaItem } from '@arrflix/shared';
import { describe, expect, it } from 'vitest';
import { withComingSoon } from '../src/lib/tmdb';

const item = (id: number, releaseDate: string, popularity = 50): MediaItem => ({
  id, mediaType: 'movie', title: `T${id}`, overview: 'x', posterPath: '/p.jpg', backdropPath: '/b.jpg', releaseDate,
  voteAverage: 7, popularity, genreIds: [], originalLanguage: 'en',
});

describe('coming soon', () => {
  it('moves unreleased titles out of regular rows and the featured spot into one row', () => {
    const catalog = withComingSoon([
      { id: 'trending', title: 'Trending Now', items: [item(1, '2026-12-18', 900), item(2, '2026-06-01')] },
      { id: 'popular', title: 'Popular', items: [item(3, '2025-01-01'), item(4, '2027-02-01', 20)] },
    ], [[item(5, '2026-12-20', 1), item(6, '2026-12-24', 400), item(1, '2026-12-18', 900)]], '2026-12-03');
    expect(catalog.hero?.id).toBe(2);
    expect(catalog.rows.map((row) => row.id)).toEqual(['trending', 'coming-soon', 'popular']);
    expect(catalog.rows[0]!.items.map((i) => i.id)).toEqual([2]);
    expect(catalog.rows[1]!.items.map((i) => i.id)).toEqual([1, 6, 4, 5]); // every unreleased title, most anticipated first
    expect(catalog.rows[2]!.items.map((i) => i.id)).toEqual([3]);
  });
});
