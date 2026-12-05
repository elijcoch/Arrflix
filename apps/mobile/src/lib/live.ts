import type { LiveChannel } from '@arrflix/shared';
import type { ArrflixApi } from './api';

/** The channel list the live player steps through (the channels listed on the guide page). */
const lineups = new WeakMap<ArrflixApi, LiveChannel[]>();

export function setLiveChannelList(api: ArrflixApi, channels: LiveChannel[]) {
  lineups.set(api, channels);
}

export function liveChannelList(api: ArrflixApi): LiveChannel[] {
  return lineups.get(api) ?? [];
}

export function qualityLabel(height: number | null | undefined): string | null {
  if (!height || height <= 0) return null;
  return height >= 2160 ? '4K' : `${height}p`;
}
