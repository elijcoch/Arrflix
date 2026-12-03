import { upcomingReleaseLabel } from '@arrflix/shared';
import { describe, expect, it } from 'vitest';

describe('upcoming releases', () => {
  const now = new Date(2026, 11, 3, 12);
  it('labels titles that are not out yet and leaves released ones playable', () => {
    expect(upcomingReleaseLabel('2026-12-16', now)).toMatch(/^Coming December 16$/);
    expect(upcomingReleaseLabel('2027-05-01', now)).toMatch(/^Coming May 1, 2027$/);
    expect(upcomingReleaseLabel('2026-12-03', now)).toBeNull();
    expect(upcomingReleaseLabel('2025-07-11', now)).toBeNull();
    expect(upcomingReleaseLabel(null, now)).toBeNull();
  });
});
