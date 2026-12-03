export { upcomingReleaseLabel } from '@arrflix/shared';
const TMDB_IMG_BASE = 'https://image.tmdb.org/t/p';

export function tmdbPosterUrl(path: string | null | undefined, size: 'w342' | 'w500' = 'w342'): string | null {
  return path ? `${TMDB_IMG_BASE}/${size}${path}` : null;
}

export function tmdbBackdropUrl(
  path: string | null | undefined,
  size: 'w780' | 'w1280' | 'original' = 'w1280',
): string | null {
  return path ? `${TMDB_IMG_BASE}/${size}${path}` : null;
}

export function tmdbProfileUrl(path: string | null | undefined): string | null {
  return path ? `${TMDB_IMG_BASE}/w185${path}` : null;
}

export function formatYear(dateString: string | null | undefined): string {
  if (!dateString) return '';
  return dateString.slice(0, 4);
}

export function formatTmdbScore(voteAverage: number | undefined): string | null {
  if (!voteAverage || !Number.isFinite(voteAverage) || voteAverage < 0 || voteAverage > 10) return null;
  return `TMDB ${voteAverage.toFixed(1)}/10`;
}

export function formatRuntime(minutes: number | null | undefined): string {
  if (!minutes || minutes <= 0) return '';
  const hrs = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
}

export function formatDurationSeconds(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** i;
  return `${value.toFixed(i >= 2 ? 2 : 0)} ${units[i]}`;
}
