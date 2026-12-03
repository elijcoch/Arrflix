import type { SeasonSummary, WatchHistoryItem } from '@arrflix/shared';

/** Seconds to resume from, or 0 when there's no meaningful progress or it was watched to the end. */
export function resumePosition(saved: WatchHistoryItem | undefined): number {
  if (!saved || saved.progressSeconds <= 10) return 0;
  if (isFinished(saved)) return 0;
  return saved.progressSeconds;
}

/** Watched to (nearly) the end: credits are usually the last few percent. */
export function isFinished(saved: WatchHistoryItem): boolean {
  if (saved.durationSeconds <= 0) return false;
  return saved.progressSeconds >= saved.durationSeconds - 60 || saved.progressSeconds / saved.durationSeconds >= 0.93;
}

export interface ResumePoint {
  season?: number;
  episode?: number;
  episodeName?: string;
  resumeSeconds: number;
}

/**
 * Where "Play" should pick up for a title: a movie at its saved position; a series at the most recently
 * watched episode, or the next one when that episode was finished; otherwise the beginning.
 */
export function resumePointFor(
  mediaType: 'movie' | 'tv',
  history: WatchHistoryItem[],
  seasons?: SeasonSummary[],
): ResumePoint {
  if (mediaType === 'movie') {
    return { resumeSeconds: resumePosition(history.find((entry) => entry.mediaType === 'movie')) };
  }
  const episodes = history.filter((entry) => entry.season != null && entry.episode != null);
  const latest = episodes.reduce<WatchHistoryItem | undefined>(
    (previous, entry) => (!previous || entry.updatedAt > previous.updatedAt ? entry : previous),
    undefined,
  );
  if (!latest) return { season: 1, episode: 1, resumeSeconds: 0 };
  if (!isFinished(latest)) {
    return { season: latest.season!, episode: latest.episode!, episodeName: latest.episodeName ?? undefined, resumeSeconds: resumePosition(latest) };
  }
  const next = nextEpisode(latest.season!, latest.episode!, seasons);
  if (!next) return { season: latest.season!, episode: latest.episode!, resumeSeconds: 0 };
  const saved = episodes.find((entry) => entry.season === next.season && entry.episode === next.episode);
  return { ...next, resumeSeconds: resumePosition(saved) };
}

/** The episode after this one, crossing into the next season; null at the end of the show (or when unknown). */
export function nextEpisode(season: number, episode: number, seasons?: SeasonSummary[]): { season: number; episode: number } | null {
  const current = seasons?.find((entry) => entry.seasonNumber === season);
  if (!seasons || !current) return { season, episode: episode + 1 };
  if (current.episodeCount > episode) return { season, episode: episode + 1 };
  const following = seasons
    .filter((entry) => entry.seasonNumber > season && entry.episodeCount > 0)
    .sort((a, b) => a.seasonNumber - b.seasonNumber)[0];
  return following ? { season: following.seasonNumber, episode: 1 } : null;
}
