import type { MediaType } from './media';

export type StreamQuality = '2160p' | '1080p' | '720p' | '480p' | 'unknown';
export type StreamVideoCodec = 'h264' | 'hevc' | 'av1' | 'unknown';
export type StreamAudioCodec = 'aac' | 'ac3' | 'eac3' | 'dts' | 'flac' | 'unknown';
export type StreamAudioProfile = 'dual' | 'en' | 'ja' | 'multi' | 'other';
export type StreamProvider =
  | 'jellyfin'
  | 'torbox_search'
  | 'torbox_usenet'
  | 'torrentio'
  | 'comet'
  | 'mediafusion'
  | 'stremthru'
  | 'nyaa'
  | 'subsplease'
  | 'tokyotosho'
  | 'knaben'
  | 'torrentscsv'
  | 'torrentsdb'
  | 'zilean';
export type PlaybackFormat = 'hls' | 'direct';
export type DebridProviderId = 'torbox' | 'realdebrid' | 'alldebrid' | 'premiumize';
export type LibraryProviderId = 'jellyfin';
export type RequestProviderId = 'overseerr' | 'arr';
/** Where a playable stream came from. */
export type PlaybackBackendId = DebridProviderId | LibraryProviderId;

/** Which optional integrations this server has configured, so clients can tailor the UI. */
export interface ServerFeatures {
  debrid: DebridProviderId | null;
  library: LibraryProviderId | null;
  requests: RequestProviderId | null;
}

/** Media-server availability for one title. */
export interface LibraryStatus {
  inLibrary: boolean;
  requestable: boolean;
  /** Already requested or being downloaded by the *arr stack. */
  requested: boolean;
}

export interface MediaRequestResponse {
  ok: true;
  message: string;
}

export const DEBRID_PROVIDER_LABELS: Record<DebridProviderId, string> = {
  torbox: 'TorBox',
  realdebrid: 'Real-Debrid',
  alldebrid: 'AllDebrid',
  premiumize: 'Premiumize',
};

export interface StreamSource {
  id: string;
  provider: StreamProvider;
  /** `library` = the title already on the owner's media server (Jellyfin/Emby). */
  sourceType: 'torrent' | 'usenet' | 'library';
  title: string;
  infoHash: string | null;
  magnetOrLink?: string | null;
  torrentId?: number | null;
  usenetId?: number | null;
  fileId?: number | null;
  fileName?: string | null;
  sizeBytes: number;
  quality: StreamQuality;
  videoCodec: StreamVideoCodec;
  audioCodec: StreamAudioCodec;
  audioProfile: StreamAudioProfile;
  cached: boolean;
  seeders: number;
  score: number;
  releaseGroup?: string | null;
  trackers?: string[];
}

/** The exact video file being played, used to find subtitles timed for it. */
export interface PlaybackFile {
  name: string;
  size: number;
  /** OpenSubtitles fingerprint of the file, when the debrid service reports one. */
  movieHash?: string | null;
}

/**
 * How sure we are that an external subtitle lines up with the playing file:
 * `hash` (made for this exact file), `release` (same release group and source), or null (unverified).
 */
export type SubtitleSync = 'hash' | 'release' | null;

export interface SubtitleTrack {
  id: string;
  /** Language tag reported by the provider. */
  language: string;
  label: string;
  format: 'vtt' | 'srt' | 'embedded';
  url: string;
  source: 'opensubtitles' | 'subdl' | 'embedded';
  isDefault?: boolean;
  hearingImpaired?: boolean;
  synced?: SubtitleSync;
}

export interface StreamAudioTrack {
  index: number;
  language: string;
  label: string;
  codec?: string;
  isDefault?: boolean;
  secondary?: boolean;
}

export interface StreamResolveRequest {
  tmdbId: number;
  mediaType: MediaType;
  season?: number;
  episode?: number;
  episodeName?: string;
  preferredSourceId?: string;
  preferredAudioIndex?: number;
  profileId?: string;
  isAnime?: boolean;
  imdbId?: string | null;
  title?: string;
  year?: number | null;
  /** The viewer explicitly started a search for an upcoming title. */
  searchEarly?: boolean;
  /** Ask for the source's direct file link instead of transcoded HLS (fallback when HLS segments fail). */
  directPlayback?: boolean;
}

export interface StreamResolveReadyResponse {
  status: 'ready';
  playbackUrl: string;
  playbackFormat: PlaybackFormat;
  /** Temporary receiver URL for streams that otherwise require the browser session. */
  castPlaybackUrl?: string;
  selectedSource: StreamSource;
  alternatives: StreamSource[];
  provider: PlaybackBackendId;
  downloadId: string;
  fileId: string;
  mediaType: StreamSource['sourceType'];
  audioTracks?: StreamAudioTrack[];
  selectedAudioIndex?: number;
  file?: PlaybackFile;
}

export interface StreamResolveDownloadingResponse {
  status: 'downloading';
  provider: DebridProviderId;
  downloadId: string;
  mediaType: 'torrent' | 'usenet';
  progress: number;
  downloadState: string;
  selectedSource: StreamSource;
  alternatives: StreamSource[];
}

export type StreamResolveResponse =
  | StreamResolveReadyResponse
  | StreamResolveDownloadingResponse;

export interface DownloadStatus {
  downloadId: string;
  mediaType: 'torrent' | 'usenet';
  name: string;
  progress: number;
  downloadSpeed: number;
  uploadSpeed: number;
  seeds: number;
  etaSeconds: number | null;
  downloadState: string;
  ready: boolean;
  playbackUrl?: string | null;
  playbackFormat?: PlaybackFormat | null;
  castPlaybackUrl?: string;
  fileId?: string | null;
  audioTracks?: StreamAudioTrack[];
  selectedAudioIndex?: number;
  file?: PlaybackFile;
  error?: string;
}

/** Error code when the provider confirms this download has failed. */
export const DOWNLOAD_FAILED = 'DOWNLOAD_FAILED';

export function isFailedDownloadState(state: string): boolean {
  return /\b(failed|error|cancelled|canceled|missing|expired)\b/i.test(state.replace(/_/g, ' '));
}

export type StreamQualityWarningReason = 'theater_cam' | 'below_1080p';

export interface StreamQualityWarning {
  reason: StreamQualityWarningReason;
  badgeLabel: string;
  headline: string;
  summary: string;
}

const MEDIA_EXT_PATTERN = /\.(mp4|mkv|webm|m4v|mov|avi|ts|srt|vtt)$/i;
const UNSAFE_OR_NON_FEATURE_PATTERN =
  /([\u202a-\u202e\u2066-\u2069]|\.(?:exe|scr|lnk|bat|cmd|msi|com|apk|rar|7z|zip|iso)(?:\.(?:mkv|mp4|avi|m4v|webm|mov))?\s*(?:$|[\r\n&])|(?<![a-z0-9])(?:official[\s._-]+)?(?:trailers?|teasers?|tlr\d*|tsr\d*(?:\.\d+)?|sneak[\s._-]?peek|tv[\s._-]?spot|featurettes?|promos?|ncop\d*|nced\d*|samples?)(?![a-z0-9]))/i;
const THEATER_CAPTURE_EXPLICIT_PATTERN =
  /\b(camrip|cam-?rip|hdcam|hd-?cam|hdts|hd-?ts|telesync|tele-?sync|hdtc|hd-?tc|telecine|screener|dvdscr|bdscr|webscr|workprint|pdvd|predvd|hqcam|hq-?cam|hqts|hq-?ts|1xbet)\b/i;
const THEATER_CAPTURE_SHORT_TAG_PATTERN = /(?:^|[\s._\[(-])(cam|ts|tc)(?=$|[\s._\])-])/i;

/**
 * Detect fake executable/archive bait, bidi spoofing, and trailer/teaser/sample releases. Executable and
 * archive extensions only count at the end of a name (or right before a video extension, as in
 * "Film.exe.mkv"), so a site prefix like "www.Torrenting.com - Movie"
 * isn't mistaken for a program.
 */
export function hasUnsafeOrNonFeatureTags(...labels: Array<string | null | undefined>): boolean {
  return labels.some((raw) => Boolean(raw && UNSAFE_OR_NON_FEATURE_PATTERN.test(raw)));
}

/** Detect camera/theater/screener capture release tags without false-flagging `.ts` extensions or title-initial "Cam". */
export function hasTheaterCaptureTags(...labels: Array<string | null | undefined>): boolean {
  for (const raw of labels) {
    if (!raw) continue;
    const withoutExt = raw.replace(MEDIA_EXT_PATTERN, ' ');
    if (THEATER_CAPTURE_EXPLICIT_PATTERN.test(withoutExt)) {
      return true;
    }
    const shortMatch = withoutExt.match(THEATER_CAPTURE_SHORT_TAG_PATTERN);
    if (shortMatch && (shortMatch.index ?? 0) > 0) {
      return true;
    }
  }
  return false;
}

const CAST_UNFRIENDLY_VIDEO = /\b(hdr|hdr10|hdr10\+|hdr10plus|dv|dovi|dolby[\s._-]?vision|10[\s._-]?bit|hi10p?|12[\s._-]?bit)\b/i;
const CAST_UNFRIENDLY_AUDIO = /\b(dts|dts[\s._-]?hd|dts[\s._-]?x|truehd|atmos[\s._-]?truehd|flac|pcm|lpcm|opus)\b/i;
const CAST_FILE_SUFFIX = /\.(mp4|m4v|mkv|webm|ts|m2ts|avi|mov|wmv|flv|iso|mpg|mpeg)$/i;

type CastSourceFile = Pick<StreamSource, 'title' | 'fileName'>;
type CastPlayback = { format: PlaybackFormat; fileName?: string | null; url?: string | null };

/** The resolved file and URL take precedence over the release's advertised filename. */
export function castFileExtension(source: CastSourceFile | null, playback?: CastPlayback): string | undefined {
  const path = playback?.url?.split(/[?#]/, 1)[0];
  for (const name of [playback?.fileName, path, source?.fileName, source?.title]) {
    const extension = name?.trim().match(CAST_FILE_SUFFIX)?.[1];
    if (extension) return extension.toLowerCase();
  }
  return undefined;
}

/**
 * Conservative compatibility badge for common Cast receivers. Unresolved releases need a known
 * MP4 container. A resolved HLS stream uses its playlist even if the original file is an MKV.
 */
export function isCastable(
  source: CastSourceFile & Pick<StreamSource, 'sourceType' | 'quality' | 'videoCodec' | 'audioCodec'>,
  playback?: CastPlayback,
): boolean {
  // Jellyfin's HLS profile converts the library copy to H.264/AAC when needed.
  if (source.sourceType === 'library' && playback?.format !== 'direct') return true;
  if (playback?.format !== 'hls') {
    const extension = castFileExtension(source, playback);
    if (extension !== 'mp4' && extension !== 'm4v') return false;
  }
  if (source.videoCodec !== 'h264') return false;
  if (source.quality === '2160p') return false;
  if (source.audioCodec === 'dts' || source.audioCodec === 'flac') return false;
  const label = `${source.title} ${source.fileName ?? ''}`;
  if (CAST_UNFRIENDLY_VIDEO.test(label) || CAST_UNFRIENDLY_AUDIO.test(label)) return false;
  return true;
}

/** Assess whether a resolved stream should warn the user before playback begins. */
export function assessStreamQualityWarning(
  source: Pick<StreamSource, 'title' | 'fileName' | 'quality'>,
): StreamQualityWarning | null {
  const isTheaterCam = hasTheaterCaptureTags(source.title, source.fileName);
  const qualityLabel = source.quality !== 'unknown' ? source.quality.toUpperCase() : null;

  if (isTheaterCam) {
    return {
      reason: 'theater_cam',
      badgeLabel: qualityLabel ? `${qualityLabel} · Theater Capture` : 'Theater Capture',
      headline: 'Low-quality theater capture',
      summary:
        qualityLabel === '1080P' || qualityLabel === '2160P'
          ? `Even though this file is labeled ${qualityLabel}, it looks like a theater camera or pre-retail rip (CAM / Telesync / Screener) with noticeably degraded picture and audio.`
          : 'This release appears to be a theater camera or pre-retail rip (CAM / Telesync / Screener) with noticeably degraded picture and audio.',
    };
  }

  if (source.quality === '720p' || source.quality === '480p') {
    return {
      reason: 'below_1080p',
      badgeLabel: `${source.quality.toUpperCase()} SD/HD`,
      headline: `Stream is below 1080p (${source.quality.toUpperCase()})`,
      summary: `The best available stream for this title is ${source.quality.toUpperCase()}, which is lower than 1080p Full HD and may look softer on larger displays.`,
    };
  }

  return null;
}

/** What a debrid download is doing right now, in words a viewer understands. */
export function describeDownloadStage(download: {
  state: string;
  progress: number;
  speed?: number;
  seeds?: number;
  isTorrent?: boolean;
}): string {
  const state = download.state || '';
  if (isFailedDownloadState(state)) return 'Download failed';
  if (download.progress >= 1 || /\b(uploading|completed?|cached|seeding)\b/i.test(state)) return 'Download finished. Preparing the stream…';
  if (/meta|checking/i.test(state)) return 'Getting the release details…';
  if (/queued|pending/i.test(state)) return 'Queued, starting in a moment…';
  if (!download.speed && download.progress <= 0) {
    return download.isTorrent && !download.seeds ? 'Looking for people sharing this release…' : 'Starting the download…';
  }
  return 'Downloading';
}
