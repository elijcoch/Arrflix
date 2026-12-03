// Google Cast Web Sender SDK & Safari AirPlay helpers

declare global {
  interface Window {
    __onGCastApiAvailable?: (isAvailable: boolean) => void;
    cast?: {
      framework: {
        CastContext: {
          getInstance(): {
            setOptions(opts: { receiverApplicationId: string; autoJoinPolicy: string }): void;
            requestSession(): Promise<void>;
            getCurrentSession(): {
              loadMedia(req: unknown): Promise<void>;
            } | null;
          };
        };
        CastContextEventType: {
          SESSION_STATE_CHANGED: string;
        };
      };
    };
    chrome?: {
      cast?: {
        AutoJoinPolicy: { ORIGIN_SCOPED: string };
        media: {
          DEFAULT_MEDIA_RECEIVER_APP_ID: string;
          MediaInfo: new (contentId: string, contentType: string) => {
            metadata: unknown;
            streamType: string;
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
        };
      };
    };
  }
}

export interface WebKitVideoElement extends HTMLVideoElement {
  webkitShowPlaybackTargetPicker?: () => void;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
}

let castLoaderPromise: Promise<boolean> | null = null;

/** Check whether the current Safari/WebKit browser supports native AirPlay target picking. */
export function isAirPlaySupported(videoEl: HTMLVideoElement | null): boolean {
  if (!videoEl) return false;
  return typeof (videoEl as WebKitVideoElement).webkitShowPlaybackTargetPicker === 'function';
}

/** Lazily load Google Cast Web Sender SDK once when casting is requested or mounted. */
export function ensureGoogleCastSdk(): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false);
  if (window.cast?.framework && window.chrome?.cast) {
    return Promise.resolve(true);
  }
  if (castLoaderPromise) {
    return castLoaderPromise;
  }

  castLoaderPromise = new Promise<boolean>((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[data-arrflix-cast-sdk="true"]',
    );
    if (existing) {
      window.setTimeout(() => resolve(Boolean(window.cast?.framework)), 1500);
      return;
    }

    const timeout = window.setTimeout(() => resolve(false), 4500);

    window.__onGCastApiAvailable = (isAvailable: boolean) => {
      window.clearTimeout(timeout);
      if (isAvailable && window.cast?.framework && window.chrome?.cast) {
        try {
          window.cast.framework.CastContext.getInstance().setOptions({
            receiverApplicationId: window.chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
            autoJoinPolicy: window.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
          });
          resolve(true);
          return;
        } catch {
          resolve(false);
          return;
        }
      }
      resolve(false);
    };

    const script = document.createElement('script');
    script.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
    script.async = true;
    script.dataset.arrflixCastSdk = 'true';
    script.onerror = () => {
      window.clearTimeout(timeout);
      resolve(false);
    };
    document.head.appendChild(script);
  });

  return castLoaderPromise;
}

/** Launch a Chromecast session and load the direct/HLS playback URL onto the receiver. */
export async function castMediaUrl(params: {
  url: string;
  format: 'hls' | 'direct';
  title: string;
  subtitle?: string;
  posterUrl?: string | null;
  currentTime?: number;
}): Promise<void> {
  const ready = await ensureGoogleCastSdk();
  if (!ready || !window.cast?.framework || !window.chrome?.cast) {
    throw new Error('Google Cast is only supported in Chromium-based browsers on HTTPS/localhost.');
  }

  const context = window.cast.framework.CastContext.getInstance();
  await context.requestSession();
  const session = context.getCurrentSession();
  if (!session) {
    throw new Error('No active Chromecast session.');
  }

  const contentType = params.format === 'hls' ? 'application/x-mpegURL' : 'video/mp4';
  const mediaInfo = new window.chrome.cast.media.MediaInfo(params.url, contentType);
  mediaInfo.streamType = window.chrome.cast.media.StreamType.BUFFERED;

  const metadata = new window.chrome.cast.media.GenericMediaMetadata();
  metadata.title = params.title;
  if (params.subtitle) metadata.subtitle = params.subtitle;
  if (params.posterUrl) metadata.images = [{ url: params.posterUrl }];
  mediaInfo.metadata = metadata;

  const loadReq = new window.chrome.cast.media.LoadRequest(mediaInfo);
  loadReq.autoplay = true;
  loadReq.currentTime = params.currentTime ?? 0;
  await session.loadMedia(loadReq);
}
