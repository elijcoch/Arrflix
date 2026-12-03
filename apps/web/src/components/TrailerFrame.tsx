import { useEffect, useRef, useState } from 'react';
import { Volume2, VolumeX } from 'lucide-react';

const YOUTUBE_ORIGIN = 'https://www.youtube-nocookie.com';

interface YoutubePlayer {
  mute: () => void;
  unMute: () => void;
  playVideo: () => void;
  destroy: () => void;
}

interface YoutubeApi {
  Player: new (element: HTMLElement, options: {
    events: {
      onReady: (event: { target: YoutubePlayer }) => void;
      onStateChange: (event: { data: number }) => void;
      onError: () => void;
      onAutoplayBlocked: () => void;
    };
  }) => YoutubePlayer;
  PlayerState: {
    ENDED?: number;
    PLAYING: number;
    PAUSED?: number;
    CUED?: number;
  };
}

let youtubeApiRequest: Promise<YoutubeApi | null> | undefined;

function loadYoutubeApi() {
  const host = window as Window & { YT?: YoutubeApi; onYouTubeIframeAPIReady?: () => void };
  if (host.YT?.Player && host.YT.PlayerState) return Promise.resolve(host.YT);
  if (!youtubeApiRequest) {
    youtubeApiRequest = new Promise((resolve) => {
      const previousCallback = host.onYouTubeIframeAPIReady;
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      host.onYouTubeIframeAPIReady = () => {
        host.onYouTubeIframeAPIReady = previousCallback;
        resolve(host.YT ?? null);
        previousCallback?.();
      };
      script.onerror = () => {
        script.remove();
        host.onYouTubeIframeAPIReady = previousCallback;
        youtubeApiRequest = undefined;
        resolve(null);
      };
      document.head.append(script);
    });
  }
  return youtubeApiRequest;
}

interface TrailerFrameProps {
  videoKey: string | null;
  title: string;
  controlsClassName: string;
}

export function TrailerFrame({ videoKey, title, controlsClassName }: TrailerFrameProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<YoutubePlayer | null>(null);
  const [visible, setVisible] = useState(false);
  const [muted, setMuted] = useState(true);
  const [reduceMotion, setReduceMotion] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  useEffect(() => {
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    const change = (event: MediaQueryListEvent) => setReduceMotion(event.matches);
    preference.addEventListener('change', change);
    return () => preference.removeEventListener('change', change);
  }, []);

  useEffect(() => {
    setVisible(false);
    setMuted(true);
    const frame = frameRef.current;
    if (!frame || !videoKey || reduceMotion) return;

    let active = true;
    let revealTimer: number | null = null;
    const clearReveal = () => {
      if (revealTimer !== null) {
        window.clearTimeout(revealTimer);
        revealTimer = null;
      }
    };

    void loadYoutubeApi().then((api) => {
      if (!active || !api) return;
      const iframe = document.createElement('iframe');
      iframe.title = title;
      iframe.src = `${YOUTUBE_ORIGIN}/embed/${encodeURIComponent(videoKey)}?mute=1&controls=0&rel=0&disablekb=1&fs=0&iv_load_policy=3&cc_load_policy=0&playsinline=1&loop=1&playlist=${encodeURIComponent(videoKey)}&enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}`;
      iframe.allow = 'autoplay; encrypted-media';
      iframe.tabIndex = -1;
      frame.append(iframe);
      playerRef.current = new api.Player(iframe, {
        events: {
          onReady: ({ target }) => {
            if (!active) return;
            target.mute();
            target.playVideo();
          },
          onStateChange: ({ data }) => {
            if (!active) return;
            if (data === api.PlayerState.PLAYING) {
              clearReveal();
              revealTimer = window.setTimeout(() => {
                if (active) setVisible(true);
              }, 650);
              return;
            }
            if (
              data === (api.PlayerState.ENDED ?? 0) ||
              data === (api.PlayerState.PAUSED ?? 2) ||
              data === (api.PlayerState.CUED ?? 5)
            ) {
              clearReveal();
              setVisible(false);
            }
          },
          onError: () => {
            clearReveal();
            if (active) setVisible(false);
          },
          onAutoplayBlocked: () => {
            clearReveal();
            if (active) setVisible(false);
          },
        },
      });
    }).catch(() => {
      clearReveal();
      if (active) setVisible(false);
    });

    return () => {
      active = false;
      clearReveal();
      playerRef.current?.destroy();
      playerRef.current = null;
      frame.replaceChildren();
    };
  }, [videoKey, title, reduceMotion]);

  return (
    <>
      {videoKey && !reduceMotion && (
        <div ref={frameRef} aria-hidden="true" className={`trailer-frame pointer-events-none absolute inset-0 overflow-hidden transition-opacity duration-500 ${visible ? 'opacity-100' : 'opacity-0'}`} />
      )}
      <div className={`pointer-events-none absolute z-20 flex items-center gap-3 ${controlsClassName}`}>
        {videoKey && !reduceMotion && visible && (
          <button
            type="button"
            aria-label={muted ? 'Unmute trailer' : 'Mute trailer'}
            onClick={(event) => {
              event.stopPropagation();
              if (muted) playerRef.current?.unMute();
              else playerRef.current?.mute();
              setMuted(!muted);
            }}
            className="icon-btn-glass pointer-events-auto size-11"
          >
            {muted ? <VolumeX className="size-4" strokeWidth={2.2} aria-hidden="true" /> : <Volume2 className="size-4" strokeWidth={2.2} aria-hidden="true" />}
          </button>
        )}
      </div>
    </>
  );
}
