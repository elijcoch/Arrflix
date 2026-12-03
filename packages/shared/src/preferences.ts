/** Resolution tiers a viewer can prefer or cap playback at. */
export type QualityTier = '2160p' | '1080p' | '720p' | '480p';

export type SubtitleMode = 'off' | 'foreign' | 'always';

/**
 * Per-profile playback preferences. They steer which release is picked, which audio track
 * plays, and which subtitles load by default.
 */
export interface PlaybackPreferences {
  /** ISO 639-1 audio languages, most preferred first. */
  audioLanguages: string[];
  /** Prefer the title's original-language audio (e.g. Korean for Parasite) over a dub. */
  preferOriginalAudio: boolean;
  /** ISO 639-1 subtitle languages, most preferred first. */
  subtitleLanguages: string[];
  /** `foreign`: show subtitles only when the audio isn't in one of `audioLanguages`. */
  subtitleMode: SubtitleMode;
  preferredQuality: QualityTier;
  /** Releases above this resolution are only used when nothing else is available. */
  maxQuality: QualityTier;
  allowHdr: boolean;
  /** Dolby Vision without an HDR10 fallback layer fails or shows wrong colors in many browsers. */
  allowDolbyVision: boolean;
  /** Average bitrate cap for streaming (Mbps); 0 means no cap. */
  maxBitrateMbps: number;
}

export const QUALITY_TIERS: QualityTier[] = ['2160p', '1080p', '720p', '480p'];

export const DEFAULT_PLAYBACK_PREFERENCES: PlaybackPreferences = {
  audioLanguages: ['en'],
  preferOriginalAudio: false,
  subtitleLanguages: ['en'],
  subtitleMode: 'foreign',
  preferredQuality: '1080p',
  maxQuality: '2160p',
  allowHdr: true,
  allowDolbyVision: false,
  maxBitrateMbps: 40,
};

/** Languages offered in preference pickers (ISO 639-1 → English name). */
export const PREFERENCE_LANGUAGES: Record<string, string> = {
  en: 'English', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese', ru: 'Russian',
  uk: 'Ukrainian', pl: 'Polish', nl: 'Dutch', sv: 'Swedish', no: 'Norwegian', da: 'Danish', fi: 'Finnish',
  tr: 'Turkish', ar: 'Arabic', he: 'Hebrew', hi: 'Hindi', ta: 'Tamil', te: 'Telugu', ja: 'Japanese',
  ko: 'Korean', zh: 'Chinese', th: 'Thai', vi: 'Vietnamese', id: 'Indonesian', cs: 'Czech', hu: 'Hungarian',
  el: 'Greek', ro: 'Romanian',
};

function isLanguageCode(value: unknown): value is string {
  return typeof value === 'string' && value in PREFERENCE_LANGUAGES;
}

function languageList(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback;
  const list = [...new Set(value.filter(isLanguageCode))].slice(0, 5);
  return list.length > 0 ? list : fallback;
}

/** Coerce stored or user-supplied JSON into valid preferences, filling gaps with defaults. */
export function normalizePlaybackPreferences(raw: unknown): PlaybackPreferences {
  const input = raw && typeof raw === 'object' ? (raw as Partial<Record<keyof PlaybackPreferences, unknown>>) : {};
  const d = DEFAULT_PLAYBACK_PREFERENCES;
  const tier = (value: unknown, fallback: QualityTier) =>
    QUALITY_TIERS.includes(value as QualityTier) ? (value as QualityTier) : fallback;
  let preferredQuality = tier(input.preferredQuality, d.preferredQuality);
  const maxQuality = tier(input.maxQuality, d.maxQuality);
  if (QUALITY_TIERS.indexOf(preferredQuality) < QUALITY_TIERS.indexOf(maxQuality)) preferredQuality = maxQuality;
  const bitrate = Number(input.maxBitrateMbps);
  return {
    audioLanguages: languageList(input.audioLanguages, d.audioLanguages),
    preferOriginalAudio: typeof input.preferOriginalAudio === 'boolean' ? input.preferOriginalAudio : d.preferOriginalAudio,
    subtitleLanguages: languageList(input.subtitleLanguages, d.subtitleLanguages),
    subtitleMode: input.subtitleMode === 'off' || input.subtitleMode === 'always' || input.subtitleMode === 'foreign'
      ? input.subtitleMode : d.subtitleMode,
    preferredQuality,
    maxQuality,
    allowHdr: typeof input.allowHdr === 'boolean' ? input.allowHdr : d.allowHdr,
    allowDolbyVision: typeof input.allowDolbyVision === 'boolean' ? input.allowDolbyVision : d.allowDolbyVision,
    maxBitrateMbps: Number.isFinite(bitrate) && bitrate >= 0 ? Math.min(Math.round(bitrate), 200) : d.maxBitrateMbps,
  };
}

/**
 * Audio languages to aim for when playing a specific title: the original language first when the
 * profile prefers original audio (or for anime, where Japanese is a common fallback).
 */
export function audioLanguagesForTitle(prefs: PlaybackPreferences, originalLanguage?: string | null, isAnime = false): string[] {
  const list = [...prefs.audioLanguages];
  const original = originalLanguage?.toLowerCase();
  if (original && prefs.preferOriginalAudio) list.unshift(original);
  else if (original === 'ja' && isAnime) list.push('ja');
  return [...new Set(list)];
}
