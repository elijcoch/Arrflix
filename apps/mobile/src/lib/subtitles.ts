import { normalizeTrackLanguage, type PlaybackPreferences, type SubtitleTrack } from '@arrflix/shared';

/** One timed caption. Times are in seconds. */
export type Cue = { start: number; end: number; text: string };

function seconds(stamp: string): number | null {
  const match = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(stamp.trim());
  if (!match) return null;
  const [, hours = '0', minutes, secs, fraction] = match;
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(secs) + Number(fraction!.padEnd(3, '0')) / 1000;
}

/** Strip WebVTT/SRT markup (<i>, <c.color>, {\an8}) so captions render as plain text. */
function plain(text: string) {
  return text
    .replace(/<[^>]+>/g, '')
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .trim();
}

/** Parse WebVTT (or SRT, which differs only in its header and comma decimals) into sorted cues. */
export function parseCaptions(source: string): Cue[] {
  const cues: Cue[] = [];
  const blocks = source.replace(/\r\n?/g, '\n').replace(/^﻿/, '').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n');
    const timing = lines.findIndex((line) => line.includes('-->'));
    if (timing < 0) continue;
    const [from, to] = lines[timing]!.split('-->');
    const start = seconds(from ?? '');
    const end = seconds((to ?? '').trim().split(/\s+/)[0] ?? '');
    const text = plain(lines.slice(timing + 1).join('\n'));
    if (start === null || end === null || end <= start || !text) continue;
    cues.push({ start, end, text });
  }
  return cues.sort((a, b) => a.start - b.start);
}

/** The caption on screen at `time`, found by binary search over the sorted cues. */
export function cueAt(cues: Cue[], time: number): string | null {
  let low = 0;
  let high = cues.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (cues[mid]!.start <= time) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (found < 0) return null;
  // Overlapping cues (e.g. two speakers) are shown together.
  const lines: string[] = [];
  for (let index = found; index >= 0 && index > found - 4; index -= 1) {
    const cue = cues[index]!;
    if (cue.start <= time && cue.end > time) lines.unshift(cue.text);
  }
  return lines.length ? lines.join('\n') : null;
}

/**
 * The subtitle to turn on by default, following the profile's subtitle setting:
 * `always` picks the best track in a preferred language, `foreign` only does so when the playing
 * audio isn't one of the profile's audio languages, and `off` picks nothing.
 * Only tracks known to line up with this file (`synced`) are chosen automatically.
 */
export function defaultSubtitle(
  tracks: SubtitleTrack[],
  preferences: Pick<PlaybackPreferences, 'subtitleMode' | 'subtitleLanguages' | 'audioLanguages'>,
  audioLanguage: string | null,
): SubtitleTrack | null {
  if (preferences.subtitleMode === 'off') return null;
  if (preferences.subtitleMode === 'foreign' && audioLanguage && preferences.audioLanguages.includes(audioLanguage)) return null;
  for (const language of preferences.subtitleLanguages) {
    const match = tracks.find((track) => track.synced && normalizeTrackLanguage(track.language, track.label) === language);
    if (match) return match;
  }
  return null;
}
