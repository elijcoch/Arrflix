import { useCallback, useEffect, useRef, useState } from 'react';
import { SplashBackdrop, WordmarkLogo } from './BrandMark';

interface SplashScreenProps {
  source: '/assets/opening.mp4' | '/assets/splash.mp4';
  limit: number;
  profile?: { name: string; avatarUrl: string };
  onComplete: () => void;
}

function SplashScreen({ source, limit, profile, onComplete }: SplashScreenProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const fadeTimer = useRef<number>();
  const finishing = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [finishingVideo, setFinishingVideo] = useState(false);
  const [motion] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)'));

  const finish = useCallback(() => {
    if (finishing.current) return;
    finishing.current = true;
    setFinishingVideo(true);
    videoRef.current?.pause();
    fadeTimer.current = window.setTimeout(onComplete, motion.matches ? 0 : 220);
  }, [onComplete, motion]);

  useEffect(() => {
    let active = true;
    finishing.current = false;
    const video = videoRef.current;
    const deadline = window.setTimeout(finish, motion.matches ? 0 : limit);
    const handleMotion = (event: MediaQueryListEvent) => { if (event.matches) finish(); };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        finish();
      }
    };
    motion.addEventListener('change', handleMotion);
    window.addEventListener('keydown', handleKeyDown);

    if (video && !motion.matches) {
      video.muted = !profile;
      video.play().catch(() => {
        if (!active || finishing.current) return;
        if (video.muted) {
          finish();
          return;
        }
        video.muted = true;
        video.play().catch(() => { if (active) finish(); });
      });
    }

    return () => {
      active = false;
      motion.removeEventListener('change', handleMotion);
      window.removeEventListener('keydown', handleKeyDown);
      window.clearTimeout(deadline);
      window.clearTimeout(fadeTimer.current);
    };
  }, [finish, limit, motion, profile]);

  const videoOpacity = playing && !finishingVideo ? 'opacity-100' : 'opacity-0';

  return (
    <main className="fixed inset-0 z-50 isolate max-h-dvh overflow-hidden bg-[#141414]" onClick={finish}>
      <SplashBackdrop />
      <div aria-hidden="true" className={`absolute inset-0 bg-black transition-opacity duration-200 ${videoOpacity}`} />
      <div className="splash-layout relative grid h-full grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto]">
        <div className="relative grid min-h-0 place-items-center">
          {profile ? (
            <img src={profile.avatarUrl} alt="" className="size-14 rounded-md border border-white/60 shadow-xl" />
          ) : (
            <WordmarkLogo className="h-11 w-auto max-w-full object-contain sm:h-14" />
          )}
          {!motion.matches && (
            <video
              ref={videoRef}
              src={source}
              playsInline
              preload="auto"
              aria-hidden="true"
              onPlaying={() => setPlaying(true)}
              onEnded={finish}
              onError={finish}
              className={`absolute inset-0 size-full bg-black object-contain transition-opacity duration-200 ${videoOpacity}`}
            />
          )}
        </div>
        {profile && (
          <p role="status" className="mx-4 my-3 justify-self-center rounded bg-black/80 px-3 py-1.5 text-center text-sm font-medium wrap-anywhere">
            Loading {profile.name}…
          </p>
        )}
      </div>
    </main>
  );
}

export function OpeningIntro({ onComplete }: { onComplete: () => void }) {
  return <SplashScreen source="/assets/opening.mp4" limit={5000} onComplete={onComplete} />;
}

export function ProfileTransition({ profile, onComplete }: { profile: { name: string; avatarUrl: string }; onComplete: () => void }) {
  return <SplashScreen source="/assets/splash.mp4" limit={3600} profile={profile} onComplete={onComplete} />;
}
