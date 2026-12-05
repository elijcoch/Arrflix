import type { MediaItem, MediaType, MyListItem, WatchHistoryItem } from '@arrflix/shared';
import type { Href } from 'expo-router';

export type Cover = {
  id: number;
  mediaType: MediaType;
  title: string;
  posterPath?: string | null;
  backdropPath?: string | null;
  releaseDate?: string | null;
  progress?: number;
  episodeLabel?: string;
  season?: number;
  episode?: number;
};

export function fromSaved(item: MyListItem | WatchHistoryItem): Cover {
  const cover: Cover = {
    id: item.tmdbId, mediaType: item.mediaType, title: item.title || 'Untitled',
    posterPath: item.posterPath, backdropPath: item.backdropPath,
  };
  if ('progressSeconds' in item) {
    cover.progress = watchedFraction(item);
    if (item.season !== null && item.episode !== null) {
      cover.season = item.season;
      cover.episode = item.episode;
      cover.episodeLabel = `S${item.season} E${item.episode}`;
    }
  } else {
    cover.releaseDate = item.releaseDate;
  }
  return cover;
}

export function watchedFraction(item?: WatchHistoryItem) {
  return item && item.durationSeconds > 0 ? item.progressSeconds / item.durationSeconds : 0;
}

export function canResume(item?: WatchHistoryItem): item is WatchHistoryItem {
  return Boolean(item && item.progressSeconds > 0 && watchedFraction(item) < 0.95);
}

export function tmdbImage(path: string | null | undefined, size: 'w185' | 'w342' | 'w780' | 'w1280') {
  return path?.startsWith('/') && !path.startsWith('//') ? `https://image.tmdb.org/t/p/${size}${path}` : undefined;
}

export function titleHref(item: Pick<Cover, 'id' | 'mediaType' | 'season' | 'episode'>): Href {
  return {
    pathname: '/title/[type]/[id]',
    params: {
      type: item.mediaType, id: String(item.id),
      ...(item.season === undefined || item.episode === undefined ? {} : { season: String(item.season), episode: String(item.episode) }),
    },
  };
}

/** `from: 'title'` when opened from the title's own page, so the player's info button goes back to it. */
export function playerHref(item: Pick<MediaItem, 'id' | 'mediaType'>, season?: number, episode?: number, from?: 'title'): Href {
  return {
    pathname: '/player/[type]/[id]',
    params: {
      type: item.mediaType, id: String(item.id),
      ...(from ? { from } : {}),
      ...(season === undefined || episode === undefined ? {} : { season: String(season), episode: String(episode) }),
    },
  };
}

export function readTitleParams(params: { type?: string; id?: string }): { id: number; type: MediaType } | null {
  const id = Number(params.id);
  const type = params.type;
  return (type === 'tv' || type === 'movie') && Number.isSafeInteger(id) && id > 0 ? { id, type } : null;
}

export function readEpisodeParams(params: { season?: string; episode?: string }) {
  if (!params.season || !params.episode) return null;
  const season = Number(params.season);
  const episode = Number(params.episode);
  return Number.isSafeInteger(season) && season >= 0 && Number.isSafeInteger(episode) && episode > 0
    ? { season, episode } : null;
}
