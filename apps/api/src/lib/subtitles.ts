import { normalizeTrackLanguage, type SubtitleSync, type SubtitleTrack } from '@arrflix/shared';
import type { AppBindings } from '../types';
import { getEdgeCache, setEdgeCache } from './edgeCache';

const SUBTITLE_LIST_TTL_SECONDS = 21600; // 6 hours
const SUBTITLE_VTT_TTL_SECONDS = 86400; // 24 hours

interface OpenSubtitlesSearchItem {
  id: string;
  attributes?: {
    language?: string;
    hearing_impaired?: boolean;
    ai_translated?: boolean;
    machine_translated?: boolean;
    from_trusted?: boolean;
    download_count?: number;
    ratings?: number;
    fps?: number;
    release?: string;
    moviehash_match?: boolean;
    files?: Array<{ file_id?: number; file_name?: string }>;
  };
}

interface SubDlSubtitleItem {
  release_name?: string;
  name?: string;
  lang?: string;
  season?: number;
  episode?: number;
  hi?: boolean;
  download_link?: string;
  url?: string;
}

export interface CachedSubtitleCandidate {
  track: SubtitleTrack;
  releaseName: string;
  hi: boolean;
  aiTranslated: boolean;
  trusted: boolean;
  downloads: number;
  ratings: number;
  /** Individual release/file names the provider lists for this subtitle. */
  releaseNames?: string[];
  /** OpenSubtitles confirmed this subtitle was made for the exact playing file. */
  hashMatch?: boolean;
}

interface ZipEntry {
  fileName: string;
  compressionMethod: number;
  compressedSize: number;
  localHeaderOffset: number;
  dataStart?: number;
}

type ReleaseFormat = 'web' | 'bluray' | 'hdtv' | 'dvd' | 'cam' | null;

const NON_GROUP_TOKENS = new Set([
  '1080p', '1080i', '2160p', '4k', 'uhd', '720p', '480p', '576p', 'fhd', 'hd',
  'web', 'dl', 'webdl', 'webrip', 'bluray', 'bdrip', 'brrip', 'bdremux', 'remux',
  'hdtv', 'dvdrip', 'hdrip', 'cam', 'hdcam', 'telesync', 'hdts', 'screener',
  'x264', 'h264', 'avc', 'x265', 'h265', 'hevc', 'av1', '10bit', '8bit',
  'aac', 'ac3', 'eac3', 'ddp5', 'ddp', 'dts', 'truehd', 'flac', 'dual', 'multi',
  'audio', 'eng', 'english', 'sub', 'subs', 'sdh', 'srt', 'vtt', 'mkv', 'mp4', 'avi',
]);

function extractReleaseFormat(text: string): ReleaseFormat {
  if (/\b(cam|camrip|hdcam|ts|telesync|hdts|tc|telecine|screener|dvdscr|workprint)\b/i.test(text)) {
    return 'cam';
  }
  if (/\b(blu[-._ ]?ray|bd(?:rip|remux)?|brrip|remux)\b/i.test(text)) {
    return 'bluray';
  }
  if (/\b(web[-._ ]?(?:dl|rip)|webdl|webrip|\bweb\b|amzn|nf|netflix|dsnp|atvp|hmax|pcok|hulu|crunchyroll)\b/i.test(text)) {
    return 'web';
  }
  if (/\b(hdtv|pdtv|tvrip)\b/i.test(text)) {
    return 'hdtv';
  }
  if (/\b(dvd(?:rip)?|hdrip)\b/i.test(text)) {
    return 'dvd';
  }
  return null;
}

function extractReleaseTokens(text: string): Set<string> {
  const cleaned = text.toLowerCase().replace(/\.[a-z0-9]{2,4}$/i, '');
  const tokens = cleaned.match(/[a-z0-9]{2,}/g) ?? [];
  return new Set(tokens.filter((token) => !NON_GROUP_TOKENS.has(token) && !/^(?:19|20)\d{2}$/.test(token)));
}

function extractReleaseGroup(text: string): string | null {
  const stem = text.trim().replace(/\.(?:mkv|mp4|avi|m4v|webm|srt|vtt)$/i, '');
  const dashGroup = stem.match(/-([a-z0-9]{2,16})$/i)?.[1]?.toLowerCase();
  if (dashGroup && !NON_GROUP_TOKENS.has(dashGroup)) {
    return dashGroup;
  }
  const bracketGroup = stem.match(/^\[([a-z0-9._-]{2,20})\]/i)?.[1]?.toLowerCase();
  if (bracketGroup && !NON_GROUP_TOKENS.has(bracketGroup)) {
    return bracketGroup;
  }
  return null;
}

function scoreSubtitleCandidate(
  candidate: CachedSubtitleCandidate,
  streamRelease?: string | null,
): number {
  let score = 0;
  if (candidate.aiTranslated) score -= 35;
  if (candidate.hi) score -= 12;
  if (candidate.trusted) score += 10;
  score += Math.min(10, Math.floor(Math.log10(Math.max(1, candidate.downloads)) * 2.5));
  score += Math.min(8, Math.max(0, candidate.ratings));

  const target = streamRelease?.trim();
  if (!target) return score;

  const subRelease = candidate.releaseName;
  const targetFormat = extractReleaseFormat(target);
  const subFormat = extractReleaseFormat(subRelease);
  if (targetFormat && subFormat) {
    score += targetFormat === subFormat ? 30 : -45;
  }

  const targetGroup = extractReleaseGroup(target);
  const subGroup = extractReleaseGroup(subRelease);
  if (targetGroup && subGroup) {
    if (targetGroup === subGroup) {
      score += 70;
    }
  } else if (targetGroup && subRelease.toLowerCase().includes(targetGroup)) {
    score += 45;
  }

  const targetTokens = extractReleaseTokens(target);
  const subTokens = extractReleaseTokens(subRelease);
  let shared = 0;
  for (const token of targetTokens) {
    if (subTokens.has(token)) shared += 1;
  }
  score += Math.min(25, shared * 8);

  return score;
}

function releaseStem(text: string): string {
  return text.toLowerCase().replace(/\.(?:mkv|mp4|avi|m4v|webm|srt|vtt|ass|ssa)$/i, '').replace(/[^a-z0-9]+/g, '');
}

/**
 * Whether a subtitle is known to line up with the playing file. Timing differs between sources (web vs
 * Blu-ray cuts, different frame rates), so only an OpenSubtitles hash match, the same release, or the
 * same group on the same source counts.
 */
export function subtitleSync(
  candidate: Pick<CachedSubtitleCandidate, 'releaseName' | 'releaseNames' | 'hashMatch'>,
  streamRelease?: string | null,
): SubtitleSync {
  if (candidate.hashMatch) return 'hash';
  const target = streamRelease?.trim();
  if (!target) return null;
  const names = (candidate.releaseNames ?? []).filter(Boolean);
  if (names.length === 0) names.push(candidate.releaseName);
  const targetStem = releaseStem(target);
  if (targetStem.length >= 8 && names.some((name) => releaseStem(name) === targetStem)) return 'release';

  const targetGroup = extractReleaseGroup(target);
  if (!targetGroup) return null;
  const targetFormat = extractReleaseFormat(target);
  return names.some((name) => {
    if (extractReleaseGroup(name) !== targetGroup) return false;
    const subFormat = extractReleaseFormat(name);
    return !(targetFormat && subFormat && targetFormat !== subFormat);
  }) ? 'release' : null;
}

/** Decode raw subtitle bytes handling UTF-16 BOMs, UTF-8, and Windows-1252 fallback. */
export function decodeSubtitleBytes(rawBytes: ArrayBuffer): string {
  const bytes = new Uint8Array(rawBytes);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

function padVttTimestamp(raw: string): string {
  const parts = raw.trim().replace(',', '.').split(':');
  const secMs = (parts.pop() ?? '00.000').split('.');
  const sec = (secMs[0] ?? '00').padStart(2, '0');
  const ms = (secMs[1] ?? '000').slice(0, 3).padEnd(3, '0');
  if (parts.length === 1) {
    const mins = parts[0]!.padStart(2, '0');
    return `00:${mins}:${sec}.${ms}`;
  }
  const hrs = (parts[0] ?? '00').padStart(2, '0');
  const mins = (parts[1] ?? '00').padStart(2, '0');
  return `${hrs}:${mins}:${sec}.${ms}`;
}

const SRT_TIMING_LINE =
  /^((?:\d{1,2}:)?\d{1,2}:\d{2}[,.]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{1,2}:\d{2}[,.]\d{1,3})(.*)$/;

/** Convert SRT subtitle text into browser-ready WebVTT format. */
export function convertSrtToVtt(rawContent: string): string {
  const normalized = rawContent
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  if (normalized.startsWith('WEBVTT')) {
    return normalized + '\n';
  }

  const lines = normalized.split('\n');
  const converted: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    const timingMatch = trimmed.match(SRT_TIMING_LINE);
    if (timingMatch) {
      // Ensure cues stay cleanly separated even when source SRT omits blank lines
      const prev = converted[converted.length - 1];
      if (prev !== undefined && prev !== '') {
        if (/^\d+$/.test(prev)) {
          converted.pop();
        }
        if (converted.length > 0 && converted[converted.length - 1] !== '') {
          converted.push('');
        }
      }
      const start = padVttTimestamp(timingMatch[1]!);
      const end = padVttTimestamp(timingMatch[2]!);
      const tail = timingMatch[3]?.trim();
      const settings = tail && /^(?:align|line|position|size|vertical):/i.test(tail) ? ` ${tail}` : '';
      converted.push(`${start} --> ${end}${settings}`);
      continue;
    }

    // Strip SSA/ASS inline override codes like {\an8} that show literally in WebVTT
    converted.push(lines[i]!.replace(/\{\\[^}]+\}/g, ''));
  }

  return `WEBVTT\n\n${converted.join('\n')}\n`;
}

function parseZipEntriesFromCentralDirectory(bytes: Uint8Array, view: DataView): ZipEntry[] | null {
  const minEocd = Math.max(0, bytes.length - 65557);
  let eocdOffset = -1;
  for (let pos = bytes.length - 22; pos >= minEocd; pos -= 1) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) return null;

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (cdOffset >= bytes.length) return null;

  const decoder = new TextDecoder('utf-8');
  const entries: ZipEntry[] = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries && cursor + 46 <= bytes.length; i += 1) {
    if (view.getUint32(cursor, true) !== 0x02014b50) break;
    const compressionMethod = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const fileNameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameStart = cursor + 46;
    const fileName = decoder.decode(bytes.subarray(nameStart, nameStart + fileNameLen));
    entries.push({ fileName, compressionMethod, compressedSize, localHeaderOffset });
    cursor = nameStart + fileNameLen + extraLen + commentLen;
  }

  return entries.length > 0 ? entries : null;
}

function parseZipEntriesFromLocalHeaders(bytes: Uint8Array, view: DataView): ZipEntry[] {
  const decoder = new TextDecoder('utf-8');
  const entries: ZipEntry[] = [];
  let offset = 0;

  while (offset + 30 <= bytes.length) {
    if (view.getUint32(offset, true) !== 0x04034b50) break;
    const flags = view.getUint16(offset + 6, true);
    const compressionMethod = view.getUint16(offset + 8, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const fileNameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);

    const nameStart = offset + 30;
    const dataStart = nameStart + fileNameLen + extraLen;
    const fileName = decoder.decode(bytes.subarray(nameStart, nameStart + fileNameLen));
    if ((flags & 0x08) !== 0 && compressedSize === 0) break;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.length) break;

    entries.push({ fileName, compressionMethod, compressedSize, localHeaderOffset: offset, dataStart });
    offset = dataEnd;
  }

  return entries;
}

function scoreZipSubtitleEntry(
  fileName: string,
  options?: { season?: number; episode?: number; release?: string },
): number {
  const base = fileName.split(/[\\/]/).pop() || fileName;
  if (/^__MACOSX\//i.test(fileName) || base.startsWith('._')) return -100_000;
  let score = 0;

  if (/\bforced\b/i.test(base)) score -= 40;
  if (/\b(sdh|hi)\b/i.test(base)) score -= 10;

  if (typeof options?.season === 'number' && typeof options?.episode === 'number') {
    const s = options.season;
    const e = options.episode;
    const sStr = String(s);
    const eStr = String(e);
    const sxxeyy = new RegExp(`(?:^|[\\s._\\[(-])(?:s0?${sStr}[\\s._-]*e0*${eStr}|0?${sStr}x0*${eStr})(?!\\d)`, 'i');
    const epOnly = new RegExp(`(?:^|[\\s._\\[(-])(?:ep?|episode)[\\s._-]*0*${eStr}(?!\\d)|(?:^|[\\s._-])0*${eStr}(?=$|[\\s._\\[(-])`, 'i');
    const anyEpisodeMarker = base.match(/(?:^|[\s._\[(-])s(\d{1,2})[\s._-]*e(\d{1,4})(?!\d)/i)
      ?? base.match(/(?:^|[\s._\[(-])(\d{1,2})x(\d{1,4})(?!\d)/i);

    if (sxxeyy.test(fileName)) {
      score += 1000;
    } else if (anyEpisodeMarker) {
      score -= 1000;
    } else if (s > 0 && epOnly.test(base)) {
      score += 400;
    } else {
      const anyNumberMatch = base.match(/(?:^|[\s._-])(?:ep?|episode)?[\s._-]*(\d{1,3})(?=$|[\s._-])/i);
      if (anyNumberMatch && Number.parseInt(anyNumberMatch[1]!, 10) !== e) {
        score -= 500;
      }
    }
  }

  if (options?.release) {
    const targetFormat = extractReleaseFormat(options.release);
    const entryFormat = extractReleaseFormat(base);
    if (targetFormat && entryFormat) {
      score += targetFormat === entryFormat ? 40 : -30;
    }
    const group = extractReleaseGroup(options.release);
    if (group && base.toLowerCase().includes(group)) score += 60;
  }

  return score;
}

/** Extract the best matching .srt or .vtt file from a ZIP buffer (matching episode/release when packed). */
export async function extractSubtitleFromZip(
  buffer: ArrayBuffer,
  options?: { season?: number; episode?: number; release?: string },
): Promise<string | null> {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  const entries =
    parseZipEntriesFromCentralDirectory(bytes, view) ??
    parseZipEntriesFromLocalHeaders(bytes, view);

  const subtitleEntries = entries
    .filter((entry) => /\.(srt|vtt)$/i.test(entry.fileName) && entry.compressedSize > 0)
    .sort((a, b) => scoreZipSubtitleEntry(b.fileName, options) - scoreZipSubtitleEntry(a.fileName, options));

  for (const chosen of subtitleEntries) {
    let dataStart = chosen.dataStart;
    if (dataStart === undefined) {
      const lh = chosen.localHeaderOffset;
      if (lh + 30 > bytes.length || view.getUint32(lh, true) !== 0x04034b50) continue;
      const fnLen = view.getUint16(lh + 26, true);
      const exLen = view.getUint16(lh + 28, true);
      dataStart = lh + 30 + fnLen + exLen;
    }

    const dataEnd = dataStart + chosen.compressedSize;
    if (dataEnd > bytes.length) continue;

    const payload = bytes.subarray(dataStart, dataEnd);
    if (chosen.compressionMethod === 0) {
      const copy = new Uint8Array(payload.byteLength);
      copy.set(payload);
      return decodeSubtitleBytes(copy.buffer);
    }
    if (chosen.compressionMethod === 8) {
      const ds = new DecompressionStream('deflate-raw');
      const stream = new Blob([payload]).stream().pipeThrough(ds);
      const decompressed = await new Response(stream).arrayBuffer();
      return decodeSubtitleBytes(decompressed);
    }
  }

  return null;
}

export async function searchExternalSubtitles(
  env: AppBindings,
  params: {
    tmdbId: number;
    mediaType: 'movie' | 'tv';
    imdbId?: string | null;
    season?: number;
    episode?: number;
    languages?: string;
    release?: string | null;
    /** OpenSubtitles fingerprint of the playing file. */
    movieHash?: string | null;
  },
  ctx?: ExecutionContext,
): Promise<SubtitleTrack[]> {
  const langs = (params.languages || 'en').toLowerCase();
  const movieHash = /^[0-9a-f]{16}$/i.test(params.movieHash ?? '') ? params.movieHash!.toLowerCase() : null;
  const cacheKey = [
    'subs:pool:v4',
    params.mediaType,
    params.tmdbId,
    params.season ?? '-',
    params.episode ?? '-',
    langs,
    movieHash ?? '-',
  ].join(':');

  let candidates = await getEdgeCache<CachedSubtitleCandidate[]>(cacheKey);

  if (!candidates) {
    candidates = [];

    // 1. OpenSubtitles REST API v1
    const osKey = env.OPENSUBTITLES_API_KEY?.trim();
    if (osKey && !osKey.startsWith('your_')) {
      try {
        const osUrl = new URL('https://api.opensubtitles.com/api/v1/subtitles');
        if (params.imdbId) {
          osUrl.searchParams.set('imdb_id', params.imdbId.replace(/^tt/, ''));
        } else {
          osUrl.searchParams.set('tmdb_id', String(params.tmdbId));
        }
        if (params.mediaType === 'tv' && params.season !== undefined && params.episode !== undefined) {
          osUrl.searchParams.set('season_number', String(params.season));
          osUrl.searchParams.set('episode_number', String(params.episode));
        }
        osUrl.searchParams.set('languages', langs);
        if (movieHash) osUrl.searchParams.set('moviehash', movieHash);

        const res = await fetch(osUrl.toString(), {
          headers: {
            'Api-Key': osKey,
            'Content-Type': 'application/json',
            'User-Agent': 'Arrflix v1.0',
          },
        });

        if (res.ok) {
          const json = (await res.json()) as { data?: OpenSubtitlesSearchItem[] };
          // Hash matches first: they were timed against this exact file.
          const items = [...(json.data ?? [])].sort((a, b) =>
            Number(Boolean(b.attributes?.moviehash_match)) - Number(Boolean(a.attributes?.moviehash_match)));
          for (const item of items.slice(0, 30)) {
            const file = item.attributes?.files?.[0];
            if (!file?.file_id) continue;
            const lang = item.attributes?.language || 'en';
            const releaseLabel = item.attributes?.release || file.file_name || 'OpenSubtitles';
            candidates.push({
              track: {
                id: `os_${file.file_id}`,
                language: lang,
                label: `${lang.toUpperCase()} — ${releaseLabel.slice(0, 48)}`,
                format: 'vtt',
                url: `/api/subtitles/vtt?provider=opensubtitles&fileId=${file.file_id}`,
                source: 'opensubtitles',
                hearingImpaired: Boolean(item.attributes?.hearing_impaired),
              },
              releaseName: `${item.attributes?.release ?? ''} ${file.file_name ?? ''}`.trim(),
              releaseNames: [item.attributes?.release ?? '', file.file_name ?? ''].filter(Boolean),
              hashMatch: Boolean(item.attributes?.moviehash_match),
              hi: Boolean(item.attributes?.hearing_impaired),
              aiTranslated: Boolean(item.attributes?.ai_translated || item.attributes?.machine_translated),
              trusted: Boolean(item.attributes?.from_trusted),
              downloads: Number(item.attributes?.download_count || 0),
              ratings: Number(item.attributes?.ratings || 0),
            });
          }
        }
      } catch (err) {
        console.error(
          JSON.stringify({
            message: 'opensubtitles search failed',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }

    // 2. SubDL REST API v1
    const subdlKey = env.SUBDL_API_KEY?.trim();
    if (subdlKey && !subdlKey.startsWith('optional_')) {
      try {
        const subdlUrl = new URL('https://api.subdl.com/api/v1/subtitles');
        subdlUrl.searchParams.set('api_key', subdlKey);
        if (params.imdbId) {
          subdlUrl.searchParams.set('imdb_id', params.imdbId);
        } else {
          subdlUrl.searchParams.set('tmdb_id', String(params.tmdbId));
        }
        subdlUrl.searchParams.set('type', params.mediaType);
        subdlUrl.searchParams.set('languages', langs.toUpperCase());
        if (params.mediaType === 'tv' && params.season !== undefined && params.episode !== undefined) {
          subdlUrl.searchParams.set('season_number', String(params.season));
          subdlUrl.searchParams.set('episode_number', String(params.episode));
        }

        const res = await fetch(subdlUrl.toString(), { headers: { Accept: 'application/json' } });
        if (res.ok) {
          const json = (await res.json()) as { status?: boolean; subtitles?: SubDlSubtitleItem[] };
          for (const [idx, item] of (json.subtitles ?? []).slice(0, 15).entries()) {
            const dlLink =
              item.download_link || (item.url ? `https://dl.subdl.com${item.url}` : null);
            if (!dlLink) continue;

            const vttParams = new URLSearchParams({ provider: 'subdl', link: dlLink });
            if (params.mediaType === 'tv' && params.season !== undefined && params.episode !== undefined) {
              vttParams.set('season', String(params.season));
              vttParams.set('episode', String(params.episode));
            }
            const langLabel = item.lang || 'English';
            const releaseLabel = (item.release_name || item.name || 'SubDL').slice(0, 44);

            candidates.push({
              track: {
                id: `subdl_${idx}_${dlLink.slice(-12)}`,
                language: normalizeTrackLanguage(langLabel),
                label: `${langLabel} — ${releaseLabel}`,
                format: 'vtt',
                url: `/api/subtitles/vtt?${vttParams.toString()}`,
                source: 'subdl',
                hearingImpaired: Boolean(item.hi),
              },
              releaseName: `${item.release_name || ''} ${item.name || ''}`.trim(),
              releaseNames: [item.release_name ?? '', item.name ?? ''].filter(Boolean),
              hi: Boolean(item.hi),
              aiTranslated: false,
              trusted: false,
              downloads: 0,
              ratings: 0,
            });
          }
        }
      } catch (err) {
        console.error(
          JSON.stringify({
            message: 'subdl search failed',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }

    if (candidates.length > 0) {
      await setEdgeCache(cacheKey, candidates, SUBTITLE_LIST_TTL_SECONDS, ctx);
    }
  }

  if (candidates.length === 0) return [];

  return selectSyncedSubtitles(candidates, params.release);
}

const SYNC_RANK: Record<string, number> = { hash: 0, release: 1, none: 2 };

/**
 * Keep only subtitles known to line up with the playing file. A language with no verified match keeps
 * its single best guess (labeled as possibly out of sync) so it can still be picked by hand, but it is
 * never chosen automatically.
 */
export function selectSyncedSubtitles(candidates: CachedSubtitleCandidate[], release?: string | null): SubtitleTrack[] {
  const scored = candidates.map((entry) => ({
    entry,
    sync: subtitleSync(entry, release),
    score: scoreSubtitleCandidate(entry, release),
  }));
  scored.sort((a, b) => SYNC_RANK[a.sync ?? 'none']! - SYNC_RANK[b.sync ?? 'none']! || b.score - a.score);

  const verifiedLanguages = new Set(
    scored.filter((item) => item.sync).map((item) => normalizeTrackLanguage(item.entry.track.language)),
  );
  const guessedLanguages = new Set<string>();
  const kept = scored.filter((item) => {
    if (item.sync) return true;
    const language = normalizeTrackLanguage(item.entry.track.language);
    if (verifiedLanguages.has(language) || guessedLanguages.has(language)) return false;
    guessedLanguages.add(language);
    return true;
  });

  return kept.map((item, index): SubtitleTrack => ({
    ...item.entry.track,
    label: item.sync ? item.entry.track.label : `${item.entry.track.label} (may be out of sync)`,
    synced: item.sync,
    isDefault: index === 0 && item.sync !== null,
  }));
}

/** Download an external subtitle (OpenSubtitles or SubDL) server-side and convert to WebVTT. */
export async function fetchAndConvertSubtitleVtt(
  env: AppBindings,
  params: {
    provider: 'opensubtitles' | 'subdl';
    fileId?: string;
    link?: string;
    season?: number;
    episode?: number;
    release?: string;
  },
  ctx?: ExecutionContext,
): Promise<string> {
  const cacheKey = [
    'subs:vtt:v2',
    params.provider,
    params.fileId || params.link || '',
    params.season ?? '-',
    params.episode ?? '-',
  ].join(':');
  const cached = await getEdgeCache<string>(cacheKey);
  if (cached) {
    return cached;
  }

  let rawBytes: ArrayBuffer;

  if (params.provider === 'opensubtitles') {
    const osKey = env.OPENSUBTITLES_API_KEY?.trim();
    const fileId = Number.parseInt(params.fileId || '', 10);
    if (!osKey || osKey.startsWith('your_') || !Number.isFinite(fileId)) {
      throw new Error('OpenSubtitles download unavailable');
    }

    const dlRes = await fetch('https://api.opensubtitles.com/api/v1/download', {
      method: 'POST',
      headers: {
        'Api-Key': osKey,
        'Content-Type': 'application/json',
        'User-Agent': 'Arrflix v1.0',
      },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ file_id: fileId }),
    });

    if (!dlRes.ok) {
      throw new Error(`OpenSubtitles download grant failed (${dlRes.status})`);
    }
    const dlJson = (await dlRes.json()) as { link?: string };
    if (!dlJson.link) {
      throw new Error('OpenSubtitles download link missing');
    }

    const fileRes = await fetch(dlJson.link, { signal: AbortSignal.timeout(8000) });
    if (!fileRes.ok) {
      throw new Error(`Failed to fetch OpenSubtitles file (${fileRes.status})`);
    }
    rawBytes = await fileRes.arrayBuffer();
  } else {
    const rawLink = params.link?.trim() || '';
    let parsed: URL;
    try {
      parsed = new URL(rawLink);
    } catch {
      throw new Error('Invalid SubDL subtitle URL');
    }
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'https:' || (host !== 'subdl.com' && !host.endsWith('.subdl.com'))) {
      throw new Error('Blocked untrusted subtitle domain');
    }

    const fileRes = await fetch(parsed.toString(), { signal: AbortSignal.timeout(8000) });
    if (!fileRes.ok) {
      throw new Error(`Failed to fetch SubDL file (${fileRes.status})`);
    }
    rawBytes = await fileRes.arrayBuffer();
  }

  // Detect ZIP magic header (PK\x03\x04) vs plain text SRT/VTT
  const headerBytes = new Uint8Array(rawBytes.slice(0, 4));
  let subtitleText: string | null = null;

  if (headerBytes[0] === 0x50 && headerBytes[1] === 0x4b) {
    subtitleText = await extractSubtitleFromZip(rawBytes, {
      season: params.season,
      episode: params.episode,
      release: params.release,
    });
    if (!subtitleText) {
      throw new Error('No .srt or .vtt file found inside subtitle archive');
    }
  } else {
    subtitleText = decodeSubtitleBytes(rawBytes);
  }

  const vtt = convertSrtToVtt(subtitleText);
  await setEdgeCache(cacheKey, vtt, SUBTITLE_VTT_TTL_SECONDS, ctx);
  return vtt;
}
