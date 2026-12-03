import {
  audioLanguagesForTitle,
  DEFAULT_PLAYBACK_PREFERENCES,
  hasTheaterCaptureTags,
  type PlaybackPreferences,
  hasUnsafeOrNonFeatureTags,
  type StreamAudioCodec,
  type StreamAudioProfile,
  type StreamQuality,
  type StreamSource,
  type StreamVideoCodec,
} from '@arrflix/shared';

export interface RawCandidateSource {
  id: string;
  provider: StreamSource['provider'];
  sourceType: 'torrent' | 'usenet';
  title: string;
  releaseTitle?: string;
  infoHash: string | null;
  magnetOrLink?: string | null;
  fileId?: number | null;
  fileName?: string | null;
  sizeBytes: number;
  cached: boolean;
  seeders: number;
  trackers?: string[];
}

const SAMPLE_TAG_PATTERN = /\bsample\b/i;
const ANIME_RELEASE_GROUP_PATTERN =
  /\b(subsplease|erai-raws|judas|ember|asw|toonshub|horriblesubs|varyg|dkb|akihito|golumpa|smol)\b/i;
const MULTI_SUB_PATTERN = /\b(multi[\s._-]?subs?|eng[\s._-]?subs?|english[\s._-]?subbed)\b/i;

export function parseQuality(title: string): StreamQuality {
  if (/\b(2160p|4k|uhd)\b/i.test(title)) return '2160p';
  if (/\b(1080p|1080i|fhd)\b/i.test(title)) return '1080p';
  if (/\b(720p|hd)\b/i.test(title)) return '720p';
  if (/\b(480p|576p|360p|240p|sd|dvdrip|vcd)\b/i.test(title)) return '480p';
  return 'unknown';
}

export function parseVideoCodec(title: string): StreamVideoCodec {
  if (/\b(h\.?264|x264|avc)\b/i.test(title)) return 'h264';
  if (/\b(h\.?265|x265|hevc)\b/i.test(title)) return 'hevc';
  if (/\b(av1)\b/i.test(title)) return 'av1';
  return 'unknown';
}

export function parseAudioCodec(title: string): StreamAudioCodec {
  if (/\b(aac)\b/i.test(title)) return 'aac';
  if (/\b(eac3|e-ac-3|ddp|dd\+)\b/i.test(title)) return 'eac3';
  if (/\b(ac3|dd5\.1)\b/i.test(title)) return 'ac3';
  if (/\b(dts|dts-hd|truehd)\b/i.test(title)) return 'dts';
  if (/\b(flac)\b/i.test(title)) return 'flac';
  return 'unknown';
}

/** Release-name language tokens → ISO 639-1. Two-letter codes are excluded (they collide with words like "It"). */
const LANGUAGE_TOKENS: Record<string, string> = {
  eng: 'en', english: 'en', ita: 'it', italian: 'it', fre: 'fr', fra: 'fr', french: 'fr', vff: 'fr', vfi: 'fr',
  vfq: 'fr', truefrench: 'fr', ger: 'de', deu: 'de', german: 'de', spa: 'es', esp: 'es', spanish: 'es',
  latino: 'es', castellano: 'es', lat: 'es', rus: 'ru', russian: 'ru', ukr: 'uk', ukrainian: 'uk', jap: 'ja',
  jpn: 'ja', japanese: 'ja', kor: 'ko', korean: 'ko', hin: 'hi', hindi: 'hi', tam: 'ta', tamil: 'ta', tel: 'te',
  telugu: 'te', por: 'pt', portuguese: 'pt', pol: 'pl', polish: 'pl', chi: 'zh', chs: 'zh', cht: 'zh',
  mandarin: 'zh', cantonese: 'zh', tur: 'tr', turkish: 'tr', ara: 'ar', arabic: 'ar', dutch: 'nl', nld: 'nl',
  swe: 'sv', swedish: 'sv', nor: 'no', dan: 'da', fin: 'fi', cze: 'cs', hun: 'hu', gre: 'el', rum: 'ro',
  tha: 'th', vie: 'vi', heb: 'he', tagalog: 'tl', filipino: 'tl', tgl: 'tl', indonesian: 'id',
  malay: 'ms', bengali: 'bn', malayalam: 'ml', kannada: 'kn',
  marathi: 'mr', punjabi: 'pa', urdu: 'ur', persian: 'fa', farsi: 'fa', thai: 'th', vietnamese: 'vi',
  hebrew: 'he', greek: 'el', czech: 'cs', hungarian: 'hu', romanian: 'ro', norwegian: 'no', danish: 'da',
  finnish: 'fi', brazilian: 'pt', ptbr: 'pt', dublado: 'pt', catalan: 'ca', bulgarian: 'bg',
  serbian: 'sr', croatian: 'hr', slovak: 'sk', slovenian: 'sl', lithuanian: 'lt', latvian: 'lv', estonian: 'et',
  icelandic: 'is',
};
const SUB_MARKERS = new Set(['sub', 'subs', 'subbed', 'subtitle', 'subtitles', 'subtitled', 'multisub', 'multisubs', 'msubs', 'esub', 'esubs', 'vostfr', 'softsub', 'hardsub']);

export interface ReleaseLanguages {
  /** Audio languages in the order the release lists them (first is usually the default track). */
  audio: string[];
  subs: string[];
  multi: boolean;
  dual: boolean;
}

/** Read audio and subtitle languages from a release name ("Ita Eng" = audio, "Sub Ita Eng" = subtitles). */
export function parseReleaseLanguages(label: string): ReleaseLanguages {
  const tokens = label.toLowerCase().split(/[^a-z0-9+]+/).filter(Boolean).map((t) => t.replace(/^\d+x(?=[a-z])/, ''));
  const audio: string[] = [];
  const subs: string[] = [];
  let multi = false;
  let dual = false;
  let run: string[] = [];
  let inSubs = false;
  const flush = (asSubs: boolean) => {
    for (const lang of run) {
      const target = asSubs ? subs : audio;
      if (!target.includes(lang)) target.push(lang);
    }
    run = [];
  };
  for (const token of tokens) {
    if (token === 'dual' || token === 'dualaudio') { dual = true; flush(inSubs); inSubs = false; continue; }
    if (token === 'multi' || token === 'multilang' || token === 'multiaudio') { multi = true; flush(inSubs); inSubs = false; continue; }
    if (SUB_MARKERS.has(token)) {
      // "Eng Subs": a lone language right before the marker names the subtitles; "Ita Eng Subs" lists audio.
      flush(run.length === 1);
      if (token === 'esub' || token === 'esubs') { if (!subs.includes('en')) subs.push('en'); }
      inSubs = true;
      continue;
    }
    const lang = LANGUAGE_TOKENS[token];
    if (lang) { run.push(lang); continue; }
    flush(inSubs);
    inSubs = false;
  }
  flush(inSubs);
  return { audio, subs, multi, dual: dual || (audio.includes('en') && audio.includes('ja')) };
}

/**
 * Words that only show up when a release (or its episode title) is written in that language.
 * Ambiguous short words shared with English or each other ("a", "on", "la", "de") are left out.
 */
const TITLE_LANGUAGE_WORDS: Record<string, string[]> = {
  it: ['il', 'gli', 'della', 'dello', 'delle', 'degli', 'nel', 'nella', 'una', 'uno', 'col', 'sono', 'che', 'addio', 'villaggio', 'episodio', 'stagione', 'ita'],
  es: ['los', 'las', 'una', 'del', 'por', 'que', 'pueblo', 'episodio', 'temporada', 'adiós', 'adios', 'castellano', 'latino'],
  fr: ['les', 'des', 'une', 'avec', 'pour', 'dans', 'est', 'village', 'adieu', 'épisode', 'episode', 'saison', 'vostfr', 'vff'],
  de: ['der', 'die', 'das', 'und', 'mit', 'ein', 'eine', 'von', 'zum', 'dorf', 'folge', 'staffel', 'abschied', 'german'],
  pt: ['os', 'um', 'uma', 'com', 'para', 'aldeia', 'episódio', 'temporada', 'adeus', 'dublado', 'legendado'],
};

/**
 * Guess the language a release title is written in (beyond the standard English scene format),
 * from words that are distinctive to one language. Returns null for English or unclear titles.
 */
export function detectTitleLanguage(label: string): string | null {
  const words = new Set(label.toLowerCase().split(/[^a-zà-ÿ]+/).filter(Boolean));
  let best: { lang: string; hits: number } | null = null;
  for (const [lang, list] of Object.entries(TITLE_LANGUAGE_WORDS)) {
    const hits = list.filter((word) => words.has(word)).length;
    if (hits >= 2 && (!best || hits > best.hits)) best = { lang, hits };
  }
  return best?.lang ?? null;
}

/** Coarse audio profile kept for display and anime ranking. */
export function parseAudioProfile(title: string): StreamAudioProfile {
  const langs = parseReleaseLanguages(title);
  if (langs.dual) return 'dual';
  if (langs.multi || langs.audio.length > 1) return 'multi';
  if (langs.audio[0] === 'en' || /\b(dub|dubbed)\b/i.test(title)) return 'en';
  if (langs.audio[0] === 'ja') return 'ja';
  return 'other';
}

export function parseReleaseGroup(title: string): string | null {
  const bracketed = title.trim().match(/^\[([A-Za-z0-9._-]{2,20})\]/);
  if (bracketed?.[1]) return bracketed[1];
  const match = title.trim().match(/-([A-Za-z0-9]{2,16})(?:\.[a-z0-9]{2,4})?$/);
  return match?.[1] ?? null;
}

const REMUX_PATTERN = /\b(remux|bdremux|bdmv|iso|complete[\s._-]?bluray|untouched)\b/i;
const DOLBY_VISION_PATTERN = /\b(dv|dovi|dolby[\s._-]?vision|dv[\s._-]?p[578]|p5)\b/i;
const HDR10_PATTERN = /\b(hdr|hdr10|hdr10\+|hdr10plus)\b/i;
const FAKE_QUALITY_PATTERN = /\b(ai[\s._-]?upscaled?|upscaled?|upscale|60fps|interpolated|fake[\s._-]?4k)\b/i;
const PACK_PATTERN = /\b(complete|season[\s._-]?\d+|s\d{1,2}(?![\s._-]?e\d))\b/i;
const QUALITY_ORDER: StreamQuality[] = ['2160p', '1080p', '720p', '480p'];

export interface RankOptions {
  isAnime?: boolean;
  limit?: number;
  preferences?: PlaybackPreferences;
  /** Movie runtime or typical episode length, used to estimate bitrate. */
  runtimeMinutes?: number | null;
  originalLanguage?: string | null;
  mediaType?: 'movie' | 'tv';
  /** Extra score for a candidate, e.g. anime releases that name the requested arc. */
  bonus?: (candidate: RawCandidateSource) => number;
}

function qualityScore(quality: StreamQuality, prefs: PlaybackPreferences): number {
  if (quality === 'unknown') return 1_200;
  const rank = QUALITY_ORDER.indexOf(quality);
  const preferred = QUALITY_ORDER.indexOf(prefs.preferredQuality);
  const max = QUALITY_ORDER.indexOf(prefs.maxQuality);
  if (rank < max) return -12_000; // above the profile's cap: last resort only
  if (rank === preferred) return 5_000;
  if (rank < preferred) return 3_800; // between preferred and cap
  return [2_600, 1_200, 400][rank - preferred - 1] ?? 400;
}

/** Acceptable average bitrate bands (Mbps) for each resolution, and the sweet spot inside each. */
const BITRATE_BANDS: Record<Exclude<StreamQuality, 'unknown'>, [number, number]> = {
  '2160p': [10, 35],
  '1080p': [3, 15],
  '720p': [1.5, 7],
  '480p': [0.6, 3],
};
const BITRATE_SWEET_SPOT: Record<Exclude<StreamQuality, 'unknown'>, [number, number]> = {
  '2160p': [16, 30],
  '1080p': [6, 12],
  '720p': [3, 5],
  '480p': [1.2, 2],
};

function bitrateScore(candidate: RawCandidateSource, quality: StreamQuality, label: string, options: RankOptions, prefs: PlaybackPreferences): number {
  if (candidate.sizeBytes <= 0) return 0;
  const minutes = options.runtimeMinutes && options.runtimeMinutes > 0
    ? options.runtimeMinutes
    : options.mediaType === 'tv' ? (options.isAnime ? 24 : 45) : 110;
  const mbps = (candidate.sizeBytes * 8) / (minutes * 60) / 1e6;
  // Season packs report the whole pack's size; bitrate can't be judged from it.
  if (options.mediaType === 'tv' && !candidate.fileName && PACK_PATTERN.test(label) && mbps > 25) return 0;
  let score = 0;
  if (prefs.maxBitrateMbps > 0 && mbps > prefs.maxBitrateMbps) {
    score -= 4_000 + Math.min(4_000, Math.round((mbps - prefs.maxBitrateMbps) * 80));
  }
  if (quality !== 'unknown') {
    const [low, high] = BITRATE_BANDS[quality];
    const [idealLow, idealHigh] = BITRATE_SWEET_SPOT[quality];
    if (mbps >= idealLow && mbps <= idealHigh) score += 2_000;
    else if (mbps >= low && mbps < idealLow) score += 1_000 + Math.round(1_000 * (mbps - low) / (idealLow - low));
    else if (mbps > idealHigh && mbps <= high) score += 1_400;
    else if (mbps < low / 2) score -= 1_500; // suspiciously small for its label
    else if (mbps < low) score -= 400; // heavily compressed (e.g. 2 GB for a 2-hour 1080p film)
  }
  return score;
}

function audioLanguageScore(langs: ReleaseLanguages, wanted: string[], options: RankOptions): number {
  const original = options.originalLanguage?.toLowerCase();
  if (options.isAnime) {
    // A viewer who wants a dub first: the dub outweighs picture quality and fansub reputation.
    if (wanted[0] && wanted[0] !== 'ja') {
      if (langs.dual || langs.audio.includes(wanted[0])) return langs.audio[0] === wanted[0] || langs.dual ? 7_000 : 6_000;
      if (langs.audio.length === 0) return langs.multi ? 2_600 : 1_500;
      return langs.audio.some((lang) => wanted.includes(lang)) ? 2_200 : 300;
    }
    if (langs.dual) return 4_500;
    if (langs.audio.length === 0) return langs.multi ? 2_600 : 1_500; // untagged fansubs are Japanese audio
    if (langs.audio[0] === wanted[0]) return 3_000;
    if (langs.audio.some((lang) => wanted.includes(lang))) return 2_200;
    return 300;
  }
  if (langs.audio.length === 0) {
    if (langs.dual || langs.multi) return 1_600;
    // Untagged releases almost always carry the original-language track.
    return !original || wanted.includes(original) ? 2_400 : 700;
  }
  if (langs.audio[0] === wanted[0]) return 2_800;
  if (wanted.includes(langs.audio[0]!)) return 2_400;
  // Wanted language is a secondary track: playable, but the player may start on the wrong one.
  if (langs.audio.some((lang) => wanted.includes(lang))) return 1_300;
  return -3_000;
}

/**
 * 0: the release carries the viewer's preferred audio language; 1: only another language on their
 * profile (e.g. Japanese-only fansubs for an English-first viewer); 2: none of their languages.
 * Untagged releases are assumed to carry the original language (Japanese for anime).
 */
export function audioLanguageTier(label: string, options: RankOptions = {}): 0 | 1 | 2 {
  const prefs = options.preferences ?? DEFAULT_PLAYBACK_PREFERENCES;
  const wanted = audioLanguagesForTitle(prefs, options.originalLanguage, options.isAnime);
  const primary = wanted[0];
  const original = (options.originalLanguage || (options.isAnime ? 'ja' : '')).toLowerCase();
  const langs = parseReleaseLanguages(label);
  let audio = langs.audio;
  if (langs.dual && audio.length < 2) {
    // Untagged "dual audio" anime is Japanese + English; otherwise it's the original plus the tagged dub
    // (e.g. "Dual-Lat" is Spanish + original), so English is only assumed when no other dub is named.
    const namesOtherDub = audio.some((lang) => lang !== original && lang !== 'en');
    audio = [...new Set([...audio, original, ...(options.isAnime && !namesOtherDub ? ['en'] : [])].filter(Boolean))];
  }
  if (audio.length === 0) audio = langs.multi ? [] : original ? [original] : [];
  if (primary && audio.includes(primary)) return 0;
  if (audio.length === 0) return langs.multi ? 1 : 0; // unknown language: don't bury it
  return audio.some((lang) => wanted.includes(lang)) ? 1 : 2;
}

/**
 * Score a candidate release for the viewer's preferences and reliable streaming.
 * Dead torrents sink; otherwise resolution vs. preference,
 * audio language, streamable bitrate, HDR/Dolby Vision compatibility, codecs, and swarm health.
 */
export function scoreStreamCandidate(
  candidate: RawCandidateSource,
  options: RankOptions = {},
): Omit<StreamSource, 'score'> & { score: number } {
  const prefs = options.preferences ?? DEFAULT_PLAYBACK_PREFERENCES;
  const combinedLabel = `${candidate.title} ${candidate.fileName || ''}`;
  const quality = parseQuality(combinedLabel);
  const videoCodec = parseVideoCodec(combinedLabel);
  const audioCodec = parseAudioCodec(combinedLabel);
  const languages = parseReleaseLanguages(combinedLabel);
  const audioProfile = parseAudioProfile(combinedLabel);
  const wanted = audioLanguagesForTitle(prefs, options.originalLanguage, options.isAnime);

  let score = 0;

  // Debrid downloads of healthy torrents finish in moments, so being cached is only a tiebreaker;
  // a torrent nobody is sharing can't download at all.
  if (candidate.cached) {
    score += 400;
  } else if (candidate.sourceType === 'torrent' && candidate.seeders <= 0) {
    score -= 40_000;
  } else if (candidate.sizeBytes > 0) {
    // Downloads are fast, but a whole-season pack still takes far longer than one episode.
    score -= Math.min(3_000, Math.round((candidate.sizeBytes / 1e9) * 120));
  }

  if (hasTheaterCaptureTags(candidate.title, candidate.fileName) || SAMPLE_TAG_PATTERN.test(combinedLabel)) {
    score -= 30_000;
  }
  if (FAKE_QUALITY_PATTERN.test(combinedLabel)) score -= 6_000;

  score += qualityScore(quality, prefs);
  score += bitrateScore(candidate, quality, combinedLabel, options, prefs);
  if (REMUX_PATTERN.test(combinedLabel)) score -= 1_500;

  if (DOLBY_VISION_PATTERN.test(combinedLabel) && !prefs.allowDolbyVision) {
    // Hybrid DV+HDR10 releases fall back to HDR10; DV-only (profile 5) breaks colors in browsers.
    score -= HDR10_PATTERN.test(combinedLabel) ? 1_200 : 6_000;
  }
  if (!prefs.allowHdr && (HDR10_PATTERN.test(combinedLabel) || DOLBY_VISION_PATTERN.test(combinedLabel))) {
    score -= 3_000;
  }

  const videoWeights: Record<StreamVideoCodec, number> = { h264: 2_500, hevc: 900, av1: 600, unknown: 750 };
  score += videoWeights[videoCodec];
  // Playback is remuxed or transcoded to HLS, so container and audio codec matter far less than picture quality.
  const audioCodecWeights: Record<StreamAudioCodec, number> = { aac: 700, ac3: 450, eac3: 450, flac: 300, dts: 250, unknown: 450 };
  score += audioCodecWeights[audioCodec];

  score += audioLanguageScore(languages, wanted, options);
  // A title written in another language (e.g. an Italian episode name) usually means that language's
  // audio or subtitles come first, even when the release is labeled "MultiLang".
  const titleLanguage = detectTitleLanguage(combinedLabel);
  if (titleLanguage && !wanted.includes(titleLanguage) && titleLanguage !== options.originalLanguage?.toLowerCase()) {
    score -= 5_000;
  }
  if (options.isAnime) {
    if (MULTI_SUB_PATTERN.test(combinedLabel)) score += 1_100;
    if (ANIME_RELEASE_GROUP_PATTERN.test(combinedLabel)) score += 1_800;
  }

  if (/\.mp4\b/i.test(combinedLabel)) score += 150;

  if (candidate.sourceType === 'usenet') {
    score += candidate.cached ? 2_200 : 1_100;
  } else if (candidate.seeders > 0) {
    score += Math.min(1_800, Math.round(Math.log2(candidate.seeders + 1) * 180));
  }

  return {
    id: candidate.id,
    provider: candidate.provider,
    sourceType: candidate.sourceType,
    title: candidate.title,
    infoHash: candidate.infoHash,
    magnetOrLink: candidate.magnetOrLink ?? null,
    fileId: candidate.fileId ?? null,
    fileName: candidate.fileName ?? null,
    sizeBytes: candidate.sizeBytes,
    quality,
    videoCodec,
    audioCodec,
    audioProfile,
    cached: candidate.cached,
    seeders: candidate.seeders,
    score,
    releaseGroup: parseReleaseGroup(candidate.title),
    trackers: candidate.trackers,
  };
}

/**
 * Rank, deduplicate by infoHash/id, and keep the best cached sources plus
 * healthy uncached/Usenet fallback candidates so playable options are never starved.
 */
export function rankStreamSources(
  candidates: RawCandidateSource[],
  options: RankOptions = {},
): StreamSource[] {
  const limit = options.limit ?? 20;
  const scored = candidates.map((c) => {
    const item = scoreStreamCandidate(c, options);
    const extra = options.bonus?.(c) ?? 0;
    return extra ? { ...item, score: item.score + extra } : item;
  });
  scored.sort((a, b) => b.score - a.score);

  const seen = new Set<string>();
  const deduped: StreamSource[] = [];

  for (const item of scored) {
    const key = item.infoHash
      ? `hash:${item.infoHash.toLowerCase()}`
      : item.sourceType === 'usenet' && item.magnetOrLink
        ? `nzb:${item.magnetOrLink}`
        : `id:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }

  // Theater captures (CAM/TS/screener) are a last resort: any proper release, even one that still has to
  // download, comes first. The player warns before a capture starts playing.
  // Audio language outranks everything else: first releases that have the viewer's preferred language,
  // then other languages on their profile, then the rest. Within each group the best release (already
  // sorted by score) comes first, and theater captures come after proper releases.
  const isCapture = (item: StreamSource) => hasTheaterCaptureTags(item.title, item.fileName);
  const isDead = (item: StreamSource) => !item.cached && item.sourceType === 'torrent' && item.seeders <= 0;
  const tierOf = (item: StreamSource) => audioLanguageTier(`${item.title} ${item.fileName ?? ''}`, options);
  const ordered: StreamSource[][] = [];
  for (const languageTier of [0, 1, 2]) {
    for (const capture of [false, true]) {
      ordered.push(deduped.filter((item) => tierOf(item) === languageTier && isCapture(item) === capture));
    }
  }
  const playable = ordered.flatMap((group) => group.filter((item) => item.cached || !isDead(item)));
  if (playable.length > 0) {
    return playable.slice(0, limit);
  }

  return ordered.flatMap((group) => group.filter(isDead)).slice(0, Math.min(limit, 5));
}

const VIDEO_EXT_PATTERN = /\.(mp4|mkv|webm|m4v|mov|avi|ts)$/i;
const EXTRA_DIR_PATTERN = /(?:^|[\\/])(extras?|bonus|featurettes?|trailers?|teasers?|samples?|menus?|ncops?|nceds?)[\\/]/i;
const EXTRA_FILE_PATTERN =
  /(?:^|[\s._\[(-])(sample|ncop\d*|nced\d*|creditless|trailer|teaser|tlr\d*|tsr\d*(?:\.\d+)?|sneak[\s._-]?peek|tv[\s._-]?spot|featurette|promo|clip|behind[\s._-]?the[\s._-]?scenes|interview|menu|pv\d+)(?:[\s._\])-]|$)/i;
export const MIN_FEATURE_MOVIE_BYTES = 20_000_000;
const TECH_NOISE_PATTERN =
  /(\[[a-f0-9]{6,8}\]|\b(2160p|1080p|720p|480p|576p|4k|uhd|fhd|h\.?264|x264|avc|h\.?265|x265|hevc|av1|10bit|8bit|aac\d*(?:\.\d)?|ddp?\d*(?:\.\d)?|ac3|eac3|dts(?:-hd)?|truehd|flac|\d\.\d|web-?dl|webrip|bluray|bdrip|dvdrip|hdrip)\b|\((?:19|20)\d{2}\)|\b(?:19|20)\d{2}\b)/gi;

export interface VideoFileCandidate {
  id: string;
  name: string;
  short_name?: string;
  size: number;
  infected?: boolean;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

function stripTechNoise(filename: string): string {
  return filename
    .replace(VIDEO_EXT_PATTERN, '')
    .replace(TECH_NOISE_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractExplicitSeason(pathText: string): number | null {
  const match = pathText.match(/(?:\bs|\bseason[\s._-]?|\bseries[\s._-]?)0?(\d{1,2})(?=[e\s._\\/-]|$)/i);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function matchLargest(files: VideoFileCandidate[]): VideoFileCandidate | null {
  if (files.length === 0) return null;
  return [...files].sort((a, b) => b.size - a.size)[0]!;
}

const SPECIAL_DIR_PATTERN = /(?:^|[\\/])(specials?|sps?|ovas?|oads?|s0?0)[\\/]/i;
const SPECIAL_TAG_PATTERN = /\b(s0?0(?:[\s._-]*e\d+)?|0x\d+|specials?|ovas?|oads?|sp[\s._-]*\d+)\b/i;
const SPECIAL_STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'and', 'or', 'in', 'on', 'at', 'for', 'with', 'by', 'from', 'into', 'is', 'episode', 'special', 'part',
]);

function normalizeSpecialWords(text: string): string {
  return text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\p{M}'\u2019]/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Build normalized title phrases for matching TMDB Season 0 Special names against releases/files. */
export function buildSpecialTitlePhrases(
  episodeName?: string | null,
  showTitle?: string | null,
): string[] {
  const rawName = episodeName?.trim();
  if (!rawName) return [];

  const normFull = normalizeSpecialWords(rawName);
  const normShow = showTitle ? normalizeSpecialWords(showTitle) : '';
  const phrases = new Set<string>();

  const addPhrase = (candidate: string) => {
    const clean = normalizeSpecialWords(candidate);
    if (!clean) return;
    const words = clean.split(' ').filter((w) => w && !SPECIAL_STOPWORDS.has(w));
    if (words.length >= 2 || (words.length === 1 && words[0]!.length >= 4 && !/^\d+$/.test(words[0]!))) {
      phrases.add(clean);
    }
  };

  addPhrase(normFull);
  if (normShow && normFull.startsWith(`${normShow} `)) {
    addPhrase(normFull.slice(normShow.length).trim());
  }

  const colonSplit = rawName.split(/\s*[:–—-]\s*/).filter(Boolean);
  if (colonSplit.length >= 2) {
    const head = normalizeSpecialWords(colonSplit[0]!);
    const tail = normalizeSpecialWords(colonSplit.slice(1).join(' '));
    if (normShow && head === normShow) {
      addPhrase(tail);
      if (colonSplit.length >= 3) {
        addPhrase(colonSplit[1]!);
        addPhrase(`${normShow} ${colonSplit[1]!}`);
      }
    } else if (tail.split(' ').length >= 4) {
      if (head.split(' ').length >= 2) {
        addPhrase(head);
      } else if (normShow) {
        addPhrase(`${normShow} ${head}`);
      }
    }
  }

  return Array.from(phrases).sort((a, b) => b.length - a.length);
}

/** Extract high-signal indexer search queries for a TMDB Season 0 Special episode. */
export function extractSpecialSearchQueries(
  showTitle: string,
  episodeName?: string | null,
): string[] {
  const cleanShow = showTitle.trim();
  const rawEp = episodeName?.trim();
  if (!cleanShow || !rawEp || !/[a-z0-9]{2,}/i.test(rawEp)) return [];

  const normShow = normalizeSpecialWords(cleanShow);
  const segments = rawEp.split(/\s*[:–—-]\s*/).map((s) => s.trim()).filter(Boolean);
  const queries: string[] = [];
  const seen = new Set<string>();
  const push = (q: string) => {
    const clean = q.replace(/[^\p{L}\p{N}\s:!-]+/gu, ' ').replace(/\s+/g, ' ').trim();
    if (!clean || seen.has(clean.toLowerCase())) return;
    seen.add(clean.toLowerCase());
    queries.push(clean);
  };

  if (segments.length >= 2 && normalizeSpecialWords(segments[0]!) === normShow) {
    const core =
      segments.length >= 3 && segments[2]!.split(/\s+/).length >= 4 ? segments[1]! : segments.slice(1).join(' ');
    push(`${cleanShow} ${core}`);
  } else if (segments.length >= 2 && segments.slice(1).join(' ').split(/\s+/).length >= 4) {
    const head = segments[0]!;
    if (normalizeSpecialWords(head).startsWith(normShow)) {
      push(head);
    } else {
      push(`${cleanShow} ${head}`);
    }
  }

  const conciseFull = rawEp.split(/\s+/).slice(0, 7).join(' ');
  if (normalizeSpecialWords(conciseFull).startsWith(normShow)) {
    push(conciseFull);
  } else {
    push(`${cleanShow} ${conciseFull}`);
  }

  return queries.slice(0, 2);
}

/** Match a release name or file path strictly as a Season 0 Special (never main-series Ep N). */
export function matchesSpecialEpisodeLabel(
  label: string,
  params: {
    episode?: number;
    episodeName?: string | null;
    showTitle?: string | null;
    allowPackMatch?: boolean;
  },
): boolean {
  const e = params.episode;
  const fullPath = label.trim();
  const baseName = getBasename(fullPath);
  const cleanedFull = stripTechNoise(fullPath).replace(/\[[a-f0-9]{6,8}\]/gi, ' ');
  const cleanedBase = stripTechNoise(baseName).replace(/\[[a-f0-9]{6,8}\]/gi, ' ');
  const pathSeason = extractExplicitSeason(fullPath);
  const baseSeason = extractExplicitSeason(baseName);
  const inSpecialDir = SPECIAL_DIR_PATTERN.test(fullPath);

  if (typeof e === 'number' && Number.isInteger(e) && e > 0) {
    const eStr = escapeRegExp(String(e));
    const explicitSpecialPatterns = [
      new RegExp(`\\bs0?0[\\s._-]*e0*${eStr}(?!\\d)`, 'i'),
      new RegExp(`(?:^|[\\s._\\[(-])0x0*${eStr}(?!\\d)`, 'i'),
      new RegExp(`\\b(?:season|series)[\\s._-]*0[\\s._-]*(?:e|ep|episode)?[\\s._-]*0*${eStr}(?!\\d)`, 'i'),
      new RegExp(`(?:^|[\\s._\\[(-])(?:specials?|sp|ova|oad)[\\s._-]*0*${eStr}(?:v\\d+)?(?=$|[\\s._\\[(-]|[\\])])`, 'i'),
    ];
    if (explicitSpecialPatterns.some((re) => re.test(cleanedFull))) {
      return true;
    }

    if (inSpecialDir && (baseSeason === null || baseSeason === 0)) {
      const folderEpPatterns = [
        new RegExp(`(?:^|[\\s._\\[(-])(?:e|ep|episode)[\\s._-]*0*${eStr}(?!\\d)`, 'i'),
        new RegExp(`(?:^|[\\s._-])0*${eStr}(?:v\\d+)?(?=$|[\\s._\\[(-])`, 'i'),
      ];
      if (folderEpPatterns.some((re) => re.test(cleanedBase))) {
        return true;
      }
    }

    if (params.allowPackMatch) {
      for (const rangeMatch of cleanedFull.matchAll(
        /(?:s0?0[\s._-]*e|specials?[\s._-]*|sp[\s._-]*|ova[\s._-]*)(\d{1,4})\s*[-~–]\s*(?:s0?0[\s._-]*e|specials?[\s._-]*|sp[\s._-]*|ova[\s._-]*)?(\d{1,4})(?=$|[\s._\])-])/gi,
      )) {
        const start = Number.parseInt(rangeMatch[1]!, 10);
        const end = Number.parseInt(rangeMatch[2]!, 10);
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          return e >= start && e <= end;
        }
      }
    }
  }

  const hasSpecialMarker = SPECIAL_TAG_PATTERN.test(fullPath);
  const conflictingSeason = params.allowPackMatch
    ? pathSeason !== null && pathSeason > 0 && !hasSpecialMarker
    : (pathSeason !== null && pathSeason > 0 && !inSpecialDir) || (baseSeason !== null && baseSeason > 0);
  const hasExplicitRegularEpisode =
    /(?:^|[\s._\[(-])(?:s0?[1-9]\d*[\s._-]*e|(?:ep|episode)[\s._-]*)\d{1,4}\b/i.test(cleanedBase) ||
    /\s-\s*\d{1,4}(?:v\d+)?(?=\s|$|[\[(])/i.test(cleanedBase);

  if (conflictingSeason || hasExplicitRegularEpisode) {
    return false;
  }

  const phrases = buildSpecialTitlePhrases(params.episodeName, params.showTitle);
  if (phrases.length > 0) {
    const paddedNorm = ` ${normalizeSpecialWords(cleanedFull)} `;
    if (phrases.some((phrase) => paddedNorm.includes(` ${phrase} `))) {
      return true;
    }
  }

  if (params.allowPackMatch && hasSpecialMarker) {
    return /\b(complete|batch|collection|all specials|specials|ovas|oads|s0?0)\b/i.test(cleanedFull);
  }

  return false;
}

/** Pick the best matching video file inside a torrent/usenet pack for a movie or TV/anime episode. */
export function selectBestVideoFile(
  files: VideoFileCandidate[],
  season?: number,
  episode?: number,
  options: {
    absoluteEpisode?: number;
    relativeEpisode?: number;
    episodeName?: string | null;
    title?: string | null;
    isAnime?: boolean;
    runtimeMinutes?: number | null;
    /** Other season/episode labels for the same episode (e.g. S02E01 for TMDB S1E25). */
    alternateEpisodes?: Array<[season: number, episode: number]>;
    /** Rejects files that belong to a different arc (checked against the file name and its folder). */
    rejectFile?: (fileAndFolder: string) => boolean;
  } = {},
): VideoFileCandidate | null {
  const allVideos = files.filter((f) => VIDEO_EXT_PATTERN.test(f.name || f.short_name || '') &&
    !options.rejectFile?.((f.name || f.short_name || '').split(/[\\/]/).slice(-2).join(' ')));
  if (allVideos.length === 0) {
    return null;
  }

  const nonExtras = allVideos.filter((f) => {
    const fullName = f.name || '';
    const baseName = getBasename(f.short_name || fullName);
    return (
      !f.infected &&
      !hasUnsafeOrNonFeatureTags(fullName, f.short_name) &&
      !EXTRA_DIR_PATTERN.test(fullName) &&
      !EXTRA_FILE_PATTERN.test(baseName)
    );
  });
  // Never fall back to trailers/teasers/samples when every video in a pack is an extra
  if (nonExtras.length === 0) {
    return null;
  }

  let videoFiles = nonExtras;
  const isFeatureFilm =
    season === undefined &&
    episode === undefined &&
    (options.runtimeMinutes == null || options.runtimeMinutes >= 45);
  if (isFeatureFilm) {
    const featureSized = videoFiles.filter((f) => !f.size || f.size >= MIN_FEATURE_MOVIE_BYTES);
    if (featureSized.length === 0) {
      return null;
    }
    videoFiles = featureSized;
  }

  if (typeof season === 'number' && typeof episode === 'number') {
    // Season 0 Specials must never fall back to main-series episode numbers or wrong-season packs
    if (season === 0) {
      return matchLargest(
        videoFiles.filter((f) =>
          matchesSpecialEpisodeLabel(f.name || f.short_name || '', {
            episode,
            episodeName: options.episodeName,
            showTitle: options.title,
            allowPackMatch: false,
          }),
        ),
      );
    }

    const s = escapeRegExp(String(season));
    const e = escapeRegExp(String(episode));
    const sPad = escapeRegExp(String(season).padStart(2, '0'));
    const ePad = escapeRegExp(String(episode).padStart(2, '0'));

    // 1. Explicit SxxExx / XxYY / Season+Episode match across path
    const explicitSeasonPatterns = [
      new RegExp(`s0*${s}[\\s._-]*e0*${e}(?!\\d)`, 'i'),
      new RegExp(`\\b0?${s}x0*${e}(?!\\d)`, 'i'),
      new RegExp(`\\bs${sPad}e${ePad}(?!\\d)`, 'i'),
      new RegExp(`season[\\s._-]*0?${s}.*?(?:episode|ep)[\\s._-]*0?${e}(?!\\d)`, 'i'),
    ];
    for (const [aliasSeason, aliasEpisode] of options.alternateEpisodes ?? []) {
      explicitSeasonPatterns.push(
        new RegExp(`s0*${aliasSeason}[\\s._-]*e0*${aliasEpisode}(?!\\d)`, 'i'),
        new RegExp(`(?:^|[\\s._\\[(-])s0*${aliasSeason}[\\s._]*-[\\s._]*0*${aliasEpisode}(?:v\\d)?(?!\\d)`, 'i'),
      );
    }
    for (const pattern of explicitSeasonPatterns) {
      const hit = matchLargest(videoFiles.filter((f) => pattern.test(`${f.name || ''} ${f.short_name || ''}`)));
      if (hit) return hit;
    }

    // 2. Match absolute episode number (including canonical anime S01E<abs> like "One Piece S01E1180.mkv")
    const abs = options.absoluteEpisode;
    if (typeof abs === 'number' && Number.isInteger(abs) && abs > 0 && (abs !== episode || options.isAnime)) {
      const a = escapeRegExp(String(abs));
      const absPatterns = [
        new RegExp(`(?:^|[\\s._\\[(-])(?:s0*1[\\s._-]*)?(?:e|ep|episode)[\\s._-]*0*${a}(?!\\d)`, 'i'),
        new RegExp(`(?:^|[\\s._])-[\\s._]*0*${a}(?:v\\d+)?(?=[\\s._\\[(-]|$)`, 'i'),
        new RegExp(`[\\[\\(]0*${a}(?:v\\d+)?[\\]\\)]`, 'i'),
        new RegExp(`(?:^|[\\s._-])0*${a}(?:v\\d+)?(?=[\\s._\\[(-]|$)`, 'i'),
      ];
      for (const pattern of absPatterns) {
        const hit = matchLargest(
          videoFiles.filter((f) => pattern.test(stripTechNoise(getBasename(f.short_name || f.name)))),
        );
        if (hit) return hit;
      }
    }

    // 3. Relative episode matching (using explicit relativeEpisode for rolling seasons, or requested episode)
    const relEp = options.relativeEpisode ?? episode;
    const r = escapeRegExp(String(relEp));
    const seasonCompatible = videoFiles.filter((f) => {
      const explicitSeason = extractExplicitSeason(f.name || f.short_name || '');
      return explicitSeason === null || explicitSeason === season;
    });
    if (seasonCompatible.length > 0) {
      const relativePatterns = [
        new RegExp(`(?:^|[\\s._\\[(-])(?:s0*${s}[\\s._-]*)?(?:e|ep|episode)[\\s._-]*0*${r}(?!\\d)`, 'i'),
        new RegExp(`(?:^|[\\s._])-[\\s._]*0*${r}(?:v\\d+)?(?=[\\s._\\[(-]|$)`, 'i'),
        new RegExp(`[\\[\\(]0*${r}(?:v\\d+)?[\\]\\)]`, 'i'),
        new RegExp(`(?:^|[\\s._-])0*${r}(?:v\\d+)?(?=[\\s._\\[(-]|$)`, 'i'),
      ];
      for (const pattern of relativePatterns) {
        const hit = matchLargest(
          seasonCompatible.filter((f) => pattern.test(stripTechNoise(getBasename(f.short_name || f.name)))),
        );
        if (hit) return hit;
      }
    }

    // A multi-file pack without a match (or wrong-season file) cannot be resolved to the requested episode.
    if (videoFiles.length > 1 || seasonCompatible.length === 0) {
      return null;
    }
  }

  return matchLargest(videoFiles);
}
