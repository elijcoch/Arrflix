/** Resolution tiers a viewer can prefer or cap playback at. */
export type QualityTier = '2160p' | '1080p' | '720p' | '480p';

export type SubtitleMode = 'off' | 'foreign' | 'always';

/** Which live TV channels to list by language: English, Spanish, or every channel. */
export type LiveLanguage = 'en' | 'es' | 'all';

/** Lowest picture quality a live channel must offer to be listed and played. */
export type LiveMinQuality = '1080p' | '720p' | 'any';

export const LIVE_MIN_QUALITIES: LiveMinQuality[] = ['1080p', '720p', 'any'];

/** Countries with free live TV lineups (Samsung TV Plus, Plex, Pluto TV, The Roku Channel). */
export const LIVE_COUNTRIES: Record<string, string> = {
  us: 'United States', ca: 'Canada', gb: 'United Kingdom', au: 'Australia', nz: 'New Zealand',
  de: 'Germany', at: 'Austria', ch: 'Switzerland', fr: 'France', it: 'Italy', es: 'Spain',
  mx: 'Mexico', br: 'Brazil', ar: 'Argentina', cl: 'Chile', in: 'India', kr: 'South Korea',
  no: 'Norway', se: 'Sweden', dk: 'Denmark',
};

/** Minimum picture height for a live quality setting (0 = anything that plays). */
export function liveMinHeight(quality: LiveMinQuality): number {
  return quality === '1080p' ? 1080 : quality === '720p' ? 720 : 0;
}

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
  /**
   * Dynamic range compression ("reduce loud sounds"): quiet dialogue comes up and explosions come
   * down, so nothing needs riding the volume. Applied by the player on every device that allows it.
   */
  dynamicRangeCompression: boolean;
  /** Live TV: channel language to list. */
  liveLanguage: LiveLanguage;
  /** Live TV: hide channels (and stream variants) below this quality. */
  liveMinQuality: LiveMinQuality;
  /** Live TV: addon categories (genres) this profile has hidden. */
  liveHiddenGenres: string[];
  /** Live TV: the country whose free channel lineup to show (ISO 3166-1 alpha-2, lowercase). */
  liveCountry: string;
  /** Live TV: also show other countries' channels a lineup carries (e.g. CBC or BBC News in the US). */
  liveIncludeInternational: boolean;
  /** Live TV: the viewer's area, so local stations come first and other cities' local news is left out. */
  liveLocation: LiveLocation | null;
}

export interface LiveLocation {
  city: string;
  /** State, province, territory or region. */
  region: string;
  postalCode: string;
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
  dynamicRangeCompression: true,
  liveLanguage: 'en',
  liveMinQuality: '1080p',
  liveHiddenGenres: [],
  liveCountry: 'us',
  liveIncludeInternational: false,
  liveLocation: null,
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

function normalizeLiveLocation(raw: unknown): LiveLocation | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const text = (field: unknown, max: number) => (typeof field === 'string' ? field.replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const location = { city: text(value.city, 60), region: text(value.region, 60), postalCode: text(value.postalCode, 12) };
  return location.city || location.region || location.postalCode ? location : null;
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
    dynamicRangeCompression: typeof input.dynamicRangeCompression === 'boolean' ? input.dynamicRangeCompression : d.dynamicRangeCompression,
    // Unset: follow the first audio language (Spanish speakers get Spanish channels).
    liveLanguage: input.liveLanguage === 'en' || input.liveLanguage === 'es' || input.liveLanguage === 'all'
      ? input.liveLanguage
      : languageList(input.audioLanguages, d.audioLanguages)[0] === 'es' ? 'es' : d.liveLanguage,
    liveMinQuality: LIVE_MIN_QUALITIES.includes(input.liveMinQuality as LiveMinQuality)
      ? input.liveMinQuality as LiveMinQuality : d.liveMinQuality,
    liveHiddenGenres: Array.isArray(input.liveHiddenGenres)
      ? [...new Set(input.liveHiddenGenres.filter((genre): genre is string => typeof genre === 'string' && genre.trim().length > 0 && genre.length <= 40)
        .map((genre) => genre.trim()))].slice(0, 40)
      : [],
    liveCountry: typeof input.liveCountry === 'string' && input.liveCountry in LIVE_COUNTRIES ? input.liveCountry : d.liveCountry,
    liveIncludeInternational: typeof input.liveIncludeInternational === 'boolean' ? input.liveIncludeInternational : d.liveIncludeInternational,
    liveLocation: normalizeLiveLocation(input.liveLocation),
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
