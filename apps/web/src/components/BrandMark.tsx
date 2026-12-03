import { useState } from 'react';

export function WordmarkLogo({ className = 'h-10 sm:h-12 w-auto' }: { className?: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span className="inline-block select-none text-3xl font-black tracking-[0.2em] text-[#E50914] sm:text-4xl">
        ARRFLIX
      </span>
    );
  }
  return (
    <img
      src="/assets/wordmark.png"
      alt="Arrflix"
      className={`${className} select-none`}
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

export function NavWordmark() {
  const [desktopFailed, setDesktopFailed] = useState(false);
  const [mobileFailed, setMobileFailed] = useState(false);

  return (
    <>
      {desktopFailed ? (
        <span className="hidden select-none text-xl font-black tracking-[0.18em] text-[#E50914] md:inline-block">
          ARRFLIX
        </span>
      ) : (
        <img
          src="/assets/nav-logo.png"
          alt="Arrflix"
          className="hidden h-8 w-auto select-none object-contain md:block lg:h-9"
          draggable={false}
          onError={() => setDesktopFailed(true)}
        />
      )}

      {mobileFailed ? (
        <span className="inline-flex h-8 w-8 select-none items-center justify-center rounded bg-[#E50914] text-lg font-black text-white md:hidden">
          A
        </span>
      ) : (
        <img
          src="/assets/icon-192.png"
          alt="Arrflix"
          className="h-8 w-8 select-none object-contain md:hidden"
          draggable={false}
          onError={() => setMobileFailed(true)}
        />
      )}
    </>
  );
}

export function RibbonBadge({ compact = false }: { compact?: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="inline-flex items-center gap-2" aria-label={compact ? 'Featured' : undefined} role={compact ? 'img' : undefined}>
      {failed ? (
        <span className="inline-flex h-5 w-4 items-center justify-center rounded-xs bg-[#E50914] text-xs font-black text-white">
          A
        </span>
      ) : (
        <img
          src="/assets/icon-ribbon.png"
          alt=""
          className="h-5 w-5 object-contain"
          onError={() => setFailed(true)}
        />
      )}
      {!compact && <span className="text-[11px] font-bold uppercase tracking-[0.2em] text-[#E5E5E5]">Featured</span>}
    </span>
  );
}

export function SplashBackdrop() {
  const [failed, setFailed] = useState(false);
  return (
    <div className="pointer-events-none fixed inset-0 -z-10 overflow-hidden bg-[#141414]">
      {!failed && (
        <img
          src="/assets/splashscreen.jpg"
          alt=""
          className="h-full w-full scale-105 object-cover opacity-55"
          onError={() => setFailed(true)}
        />
      )}
      <div className="absolute inset-0 bg-black/75" />
      <div
        className="absolute inset-0"
        style={{
          background:
            'radial-gradient(circle at center, rgba(20,20,20,0.25) 0%, rgba(10,10,10,0.92) 80%)',
        }}
      />
    </div>
  );
}
