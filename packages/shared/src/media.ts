export type MediaType = 'movie' | 'tv';

export interface Genre {
  id: number;
  name: string;
}

export interface CastMember {
  id: number;
  name: string;
  character: string;
  profilePath: string | null;
}

export interface VideoItem {
  id: string;
  key: string;
  name: string;
  site: string;
  type: string;
  official: boolean;
}

export interface MediaItem {
  id: number;
  mediaType: MediaType;
  title: string;
  originalTitle?: string;
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  releaseDate: string | null;
  voteAverage: number;
  voteCount?: number;
  popularity?: number;
  genreIds: number[];
  originalLanguage: string;
  adult?: boolean;
  isAnime?: boolean;
}

export interface SeasonSummary {
  id: number;
  seasonNumber: number;
  name: string;
  overview: string;
  posterPath: string | null;
  episodeCount: number;
  airDate: string | null;
}

export interface EpisodeItem {
  id: number;
  episodeNumber: number;
  seasonNumber: number;
  name: string;
  overview: string;
  stillPath: string | null;
  runtime: number | null;
  airDate: string | null;
  voteAverage?: number;
}

export interface SeasonDetails {
  id: number;
  seasonNumber: number;
  name: string;
  overview: string;
  episodes: EpisodeItem[];
}

export interface MediaDetails extends MediaItem {
  tagline?: string | null;
  runtime?: number | null;
  status?: string;
  genres: Genre[];
  imdbId?: string | null;
  alternativeTitles?: string[];
  numberOfSeasons?: number;
  numberOfEpisodes?: number;
  seasons?: SeasonSummary[];
  cast: CastMember[];
  videos: VideoItem[];
  recommendations: MediaItem[];
  contentRating?: string | null;
}

export interface CatalogRow {
  id: string;
  title: string;
  items: MediaItem[];
}

export interface CatalogResponse {
  hero: MediaItem | null;
  rows: CatalogRow[];
}

/** How often a visible catalog checks the server for new rows and rankings. */
export const CATALOG_REFRESH_INTERVAL_MS = 15 * 60_000;

export interface SearchResponse {
  page: number;
  totalPages: number;
  totalResults: number;
  results: MediaItem[];
}

/**
 * "Coming December 16" for a title whose release (movie) or premiere (series) is still ahead, else null.
 * Nothing can be streamed before then, so the Play button is replaced by this label.
 */
export function upcomingReleaseLabel(releaseDate: string | null | undefined, now = new Date()): string | null {
  const match = releaseDate?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const release = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (release <= today) return null;
  const sameYear = release.getFullYear() === today.getFullYear();
  return `Coming ${release.toLocaleDateString(undefined, { month: 'long', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) })}`;
}
