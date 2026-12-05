interface CastMediaStatus {
  media: { contentId: string; duration?: number | null } | null;
  playerState: string;
  idleReason?: string;
  currentTime?: number;
  getEstimatedTime?(): number;
  addUpdateListener(listener: (alive: boolean) => void): void;
  removeUpdateListener(listener: (alive: boolean) => void): void;
}

interface CastSession {
  getMediaSession(): CastMediaStatus | null;
  loadMedia(request: unknown): Promise<void>;
}

interface CastContext {
  setOptions(options: { receiverApplicationId: string; autoJoinPolicy: string }): void;
  requestSession(): Promise<void>;
  getCastState(): string;
  getCurrentSession(): CastSession | null;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

declare global {
  interface Window {
    __onGCastApiAvailable?: (isAvailable: boolean) => void;
    cast?: {
      framework: {
        CastContext: { getInstance(): CastContext };
        CastContextEventType: { SESSION_STATE_CHANGED: string };
      };
    };
    chrome?: {
      cast?: {
        isAvailable: boolean;
        AutoJoinPolicy: { ORIGIN_SCOPED: string };
        media: {
          DEFAULT_MEDIA_RECEIVER_APP_ID: string;
          MediaInfo: new (contentId: string, contentType: string) => {
            metadata: unknown;
            streamType: string;
            hlsSegmentFormat?: string;
            hlsVideoSegmentFormat?: string;
          };
          GenericMediaMetadata: new () => {
            title: string;
            subtitle?: string;
            images?: Array<{ url: string }>;
          };
          LoadRequest: new (mediaInfo: unknown) => {
            currentTime: number;
            autoplay: boolean;
          };
          StreamType: { BUFFERED: string };
          HlsSegmentFormat: { FMP4: string };
          HlsVideoSegmentFormat: { FMP4: string };
        };
      };
    };
  }
}

export interface WebKitVideoElement extends HTMLVideoElement {
  webkitShowPlaybackTargetPicker?: () => void;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
}

let castContext: CastContext | null = null;
let castLoader: Promise<CastContext | null> | null = null;

export function isAirPlaySupported(videoEl: HTMLVideoElement | null): boolean {
  return typeof (videoEl as WebKitVideoElement | null)?.webkitShowPlaybackTargetPicker === 'function';
}

function initializeCast(): CastContext | null {
  const framework = window.cast?.framework;
  const sdk = window.chrome?.cast;
  if (!framework || !sdk?.isAvailable) return null;
  const context = framework.CastContext.getInstance();
  context.setOptions({
    receiverApplicationId: sdk.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
    autoJoinPolicy: sdk.AutoJoinPolicy.ORIGIN_SCOPED,
  });
  return context;
}

/** Preload discovery and allow retry after an SDK load failure. */
export function ensureGoogleCastSdk(): Promise<CastContext | null> {
  if (!window.isSecureContext) return Promise.resolve(null);
  if (castContext) return Promise.resolve(castContext);
  if (castLoader) return castLoader;

  castLoader = new Promise<CastContext | null>((resolve) => {
    const existing = initializeCast();
    if (existing) {
      resolve(existing);
      return;
    }

    const script = document.createElement('script');
    const finish = (context: CastContext | null) => {
      window.clearTimeout(timeout);
      if (!context) script.remove();
      if (window.__onGCastApiAvailable === onAvailable) delete window.__onGCastApiAvailable;
      resolve(context);
    };
    const onAvailable = (available: boolean) => {
      try {
        finish(available ? initializeCast() : null);
      } catch {
        finish(null);
      }
    };
    const timeout = window.setTimeout(() => finish(null), 10_000);
    window.__onGCastApiAvailable = onAvailable;
    script.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
    script.async = true;
    script.onerror = () => finish(null);
    document.head.appendChild(script);
  }).then((context) => {
    castContext = context;
    return context;
  }).finally(() => {
    castLoader = null;
  });
  return castLoader;
}

function errorCode(error: unknown) {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'code' in error) return error.code;
  return undefined;
}

async function openCastPicker(context: CastContext) {
  try {
    await context.requestSession();
  } catch (error) {
    switch (errorCode(error)) {
      case 'cancel':
        return false;
      case 'receiver_unavailable':
        throw new Error('No Google Cast devices found. Check that your TV is on and on the same Wi-Fi as this device.');
      case 'timeout':
        throw new Error('The TV took too long to connect. Try casting again.');
      default:
        throw new Error('Could not connect to the TV. Try casting again.');
    }
  }
  return true;
}

function getConnectedSession(context: CastContext) {
  return context.getCastState() === 'CONNECTED' ? context.getCurrentSession() : null;
}

function waitForCastSession(context: CastContext, eventType: string, signal: AbortSignal) {
  return new Promise<CastSession>((resolve, reject) => {
    const cleanup = () => {
      window.clearTimeout(timeout);
      context.removeEventListener(eventType, check);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    const check = () => {
      const session = getConnectedSession(context);
      if (session) {
        cleanup();
        resolve(session);
      }
    };
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error('The TV did not finish connecting. Open Cast and choose the TV again.'));
    }, 12_000);
    context.addEventListener(eventType, check);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    else check();
  });
}

function loadReceiverMedia(context: CastContext, session: CastSession, request: unknown, url: string, signal: AbortSignal) {
  return new Promise<CastMediaStatus>((resolve, reject) => {
    const cleanup = () => {
      window.clearInterval(interval);
      window.clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
    };
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    let loaded = false;
    const check = () => {
      if (getConnectedSession(context) !== session) {
        fail(new Error('The TV disconnected before playback started.'));
        return;
      }
      if (!loaded) return;
      const media = session.getMediaSession();
      if (media?.media?.contentId !== url) return;
      if (media.playerState === 'PLAYING') {
        cleanup();
        resolve(media);
      }
      else if (media.playerState === 'IDLE' && media.idleReason === 'ERROR') {
        fail(new Error('The TV could not play this stream. Try another source.'));
      }
    };
    const interval = window.setInterval(check, 250);
    const timeout = window.setTimeout(() => fail(new Error('The TV connected, but playback did not start. Try another source.')), 30_000);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    void Promise.resolve().then(() => {
      signal.throwIfAborted();
      return session.loadMedia(request);
    }).then(() => {
      loaded = true;
      if (!signal.aborted) check();
    }, () => fail(new Error('The TV could not load this stream. Try another source.')));
  });
}

export async function castMediaUrl(params: {
  url: string;
  contentType: string;
  fragments?: { video: boolean; audio: boolean };
  title: string;
  subtitle?: string;
  posterUrl?: string | null;
  getCurrentTime: () => number;
  signal: AbortSignal;
  onLoading: () => void;
  onStopped: (failed: boolean) => void;
  /**
   * The TV's playback position, every few seconds and once more when casting ends (`final`).
   * Keeps reporting after the returned unwatch is called (the player closed while the TV plays).
   */
  onProgress?: (seconds: number, duration: number, final: boolean) => void;
}): Promise<(() => void) | null> {
  const context = castContext;
  if (!context) {
    const ready = await ensureGoogleCastSdk().catch(() => null);
    if (ready) throw new Error('Cast is ready. Select Cast again to choose your TV.');
    throw new Error('Google Cast is unavailable in this browser. Open Arrflix in Chrome over HTTPS.');
  }
  const framework = window.cast?.framework;
  const sdk = window.chrome?.cast;
  if (!framework || !sdk) {
    throw new Error('Google Cast is unavailable in this browser. Open Arrflix in Chrome over HTTPS.');
  }
  params.signal.throwIfAborted();
  // The device picker must open from the original click. Its promise can settle before the session is ready.
  let session = getConnectedSession(context);
  const eventType = framework.CastContextEventType.SESSION_STATE_CHANGED;
  if (!session) {
    if (!await openCastPicker(context)) return null;
    session = await waitForCastSession(context, eventType, params.signal);
  }
  params.signal.throwIfAborted();
  params.onLoading();

  const mediaInfo = new sdk.media.MediaInfo(params.url, params.contentType);
  mediaInfo.streamType = sdk.media.StreamType.BUFFERED;
  if (params.fragments?.video) mediaInfo.hlsVideoSegmentFormat = sdk.media.HlsVideoSegmentFormat.FMP4;
  if (params.fragments?.audio) mediaInfo.hlsSegmentFormat = sdk.media.HlsSegmentFormat.FMP4;
  const metadata = new sdk.media.GenericMediaMetadata();
  metadata.title = params.title;
  if (params.subtitle) metadata.subtitle = params.subtitle;
  if (params.posterUrl) metadata.images = [{ url: params.posterUrl }];
  mediaInfo.metadata = metadata;

  const request = new sdk.media.LoadRequest(mediaInfo);
  request.autoplay = true;
  request.currentTime = params.getCurrentTime();
  const media = await loadReceiverMedia(context, session, request, params.url, params.signal);
  const unwatch = () => {
    media.removeUpdateListener(onMediaUpdate);
    context.removeEventListener(eventType, onSessionUpdate);
  };
  const stop = (failed: boolean) => {
    unwatch();
    params.onStopped(failed);
  };
  const onMediaUpdate = (alive: boolean) => {
    if (!alive || media.playerState === 'IDLE') stop(media.idleReason === 'ERROR');
  };
  const onSessionUpdate = () => {
    if (getConnectedSession(context) !== session) stop(false);
  };
  media.addUpdateListener(onMediaUpdate);
  context.addEventListener(eventType, onSessionUpdate);
  if (params.onProgress) trackCastProgress(context, session, params.url, params.onProgress);
  return unwatch;
}

const CAST_PROGRESS_INTERVAL_MS = 10_000;
let castProgressTracker: (() => void) | null = null;

/**
 * Reports the TV's position for the cast media `url` until it stops playing it: the session
 * disconnects, the TV goes idle, or something else is cast. One tracker at a time.
 */
function trackCastProgress(context: CastContext, session: CastSession, url: string, report: NonNullable<Parameters<typeof castMediaUrl>[0]['onProgress']>) {
  castProgressTracker?.();
  let seconds = -1;
  let duration = 0;
  let reported = -1;
  const read = () => {
    const media = session.getMediaSession();
    if (!media || media.media?.contentId !== url) return null;
    return media;
  };
  const sample = () => {
    const media = read();
    if (!media) return false;
    if (media.playerState === 'IDLE') {
      // Played to the end: record it as finished rather than the position the TV resets to.
      if (media.idleReason === 'FINISHED' && duration > 0) seconds = duration;
      return false;
    }
    const time = media.getEstimatedTime?.() ?? media.currentTime ?? 0;
    if (Number.isFinite(time) && time > 0) seconds = time;
    const total = media.media?.duration;
    if (typeof total === 'number' && Number.isFinite(total) && total > 0) duration = total;
    return true;
  };
  const tick = () => {
    const alive = getConnectedSession(context) === session && sample();
    if (!alive) {
      stop();
      return;
    }
    if (seconds > 0 && Math.abs(seconds - reported) >= 1) {
      reported = seconds;
      report(seconds, duration, false);
    }
  };
  const interval = window.setInterval(tick, CAST_PROGRESS_INTERVAL_MS);
  const stop = () => {
    window.clearInterval(interval);
    if (castProgressTracker === stop) castProgressTracker = null;
    if (seconds > 0) report(seconds, duration, true);
  };
  castProgressTracker = stop;
  sample();
}

export async function showCastPicker() {
  if (castContext) await openCastPicker(castContext);
}
