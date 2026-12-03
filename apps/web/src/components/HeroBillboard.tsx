import { useEffect, useRef, useState } from 'react';
import { CalendarClock, Check, Info, Play, Plus } from 'lucide-react';
import type { MediaDetails, MediaItem } from '@arrflix/shared';
import { api } from '../lib/api';
import {
  formatTmdbScore,
  formatYear,
  upcomingReleaseLabel,
  tmdbBackdropUrl,
} from '../lib/tmdbImages';
import { RibbonBadge } from './BrandMark';
import { TrailerFrame } from './TrailerFrame';

interface HeroBillboardProps {
  item: MediaItem;
  profileId?: string;
  inMyList: boolean;
  listPending: boolean;
  trailerEnabled: boolean;
  onPlay: (item: MediaItem) => void;
  onMoreInfo: (item: MediaItem) => void;
  onToggleMyList: (item: MediaItem) => void;
}

export function HeroSkeleton() {
  return (
    <div aria-hidden="true" className="billboard flex flex-col bg-gradient-to-t from-[#141414] to-[#232323]">
      <div className="catalog-container flex w-full flex-1 flex-col justify-end gap-4 pt-[calc(5rem+var(--safe-top))] pb-16 motion-safe:animate-pulse sm:pt-24 sm:pb-24">
        <span className="h-8 w-2/3 max-w-96 rounded bg-white/10 sm:h-12" />
        <span className="h-4 w-1/2 max-w-64 rounded bg-white/10" />
        <span className="h-11 w-48 rounded bg-white/10" />
      </div>
    </div>
  );
}

export function HeroBillboard({
  item,
  profileId,
  inMyList,
  listPending,
  trailerEnabled,
  onPlay,
  onMoreInfo,
  onToggleMyList,
}: HeroBillboardProps) {
  const [details, setDetails] = useState<MediaDetails | null>(null);
  const [inView, setInView] = useState(false);
  const heroRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const hero = heroRef.current;
    if (!hero) return;
    const observer = new IntersectionObserver(([entry]) => setInView(entry.intersectionRatio >= 0.2), { threshold: 0.2 });
    observer.observe(hero);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let active = true;
    setDetails(null);

    api
      .getMediaDetails(item.mediaType, item.id, profileId)
      .then((d) => {
        if (!active) return;
        setDetails(d);
      })
      .catch(() => {
        // Keep backdrop fallback when trailer metadata fails
      });

    return () => {
      active = false;
    };
  }, [item.id, item.mediaType, profileId]);

  const metadata = details?.id === item.id && details.mediaType === item.mediaType ? details : null;
  const trailerKey = trailerEnabled && inView ? metadata?.videos?.[0]?.key ?? null : null;
  const backdropUrl = tmdbBackdropUrl(item.backdropPath);
  const score = formatTmdbScore(item.voteAverage);
  const isLongTitle = item.title.length > 26;
  const upcoming = upcomingReleaseLabel(item.releaseDate);

  return (
    <section
      ref={heroRef}
      aria-label={`Featured title: ${item.title}`}
      className="billboard relative flex w-full flex-col overflow-hidden bg-[#141414]"
    >
      {/* LCP Hero Backdrop */}
      {backdropUrl && (
        <img
          src={backdropUrl}
          alt=""
          srcSet={`${tmdbBackdropUrl(item.backdropPath, 'w780')} 780w, ${backdropUrl} 1280w`}
          sizes="100vw"
          {...({ fetchpriority: 'high' } as Record<string, string>)}
          className="absolute inset-0 h-full w-full object-cover object-center"
        />
      )}

      <TrailerFrame
        key={trailerKey}
        videoKey={trailerKey}
        title={`${item.title} trailer preview`}
        controlsClassName="hero-trailer-controls"
      />

      {/* Cinematic Netflix Vignette */}
      <div className="billboard-gradient pointer-events-none absolute inset-0" />

      {/* Content Overlay */}
      <div className="catalog-container relative z-10 flex w-full flex-1 flex-col justify-end pt-[calc(5rem+var(--safe-top))] pb-16 sm:pt-24 sm:pb-24">
        <div className="max-w-2xl sm:pr-16">
          <div className="mb-2 flex items-center gap-3"><RibbonBadge /></div>

          <h1
            className={`py-0.5 text-balance font-black tracking-tight text-white drop-shadow-lg ${
              isLongTitle
                ? 'text-2xl leading-[1.15] sm:text-4xl sm:leading-[1.1] lg:text-5xl lg:leading-[1.1]'
                : 'text-3xl leading-[1.12] sm:text-5xl sm:leading-[1.08] lg:text-6xl lg:leading-[1.08]'
            }`}
          >
            {item.title}
          </h1>

          <div className="mt-3 flex flex-wrap items-center gap-3 text-xs font-semibold text-[#E5E5E5] sm:text-sm">
            {score && <span className="text-[#B9EDC5]">{score}</span>}
            {item.releaseDate && <span>{formatYear(item.releaseDate)}</span>}
            {metadata?.contentRating && (
              <span className="border border-white/40 px-1.5 py-0.5 text-[11px]">
                {metadata.contentRating}
              </span>
            )}
            <span className="rounded border border-white/30 px-1.5 py-0.5 text-[11px] uppercase">
              {item.mediaType === 'tv' ? 'Series' : 'Movie'}
            </span>
          </div>

          <p className="billboard-overview mt-3 line-clamp-2 max-w-xl text-pretty text-sm leading-relaxed text-[#E5E5E5] sm:line-clamp-3 sm:text-base">
            {item.overview}
          </p>

          <div className="mt-4 flex flex-wrap items-center gap-2 sm:mt-6 sm:gap-3">
            {upcoming ? (
              <span className="inline-flex min-h-11 items-center gap-2 rounded-md bg-white/90 px-4 text-sm font-bold text-black shadow-sm sm:px-7 sm:py-3 sm:text-base">
                <CalendarClock className="h-5 w-5" aria-hidden="true" />
                {upcoming}
              </span>
            ) : (
              <button
                type="button"
                onClick={(event) => {
                  event.currentTarget.focus({ preventScroll: true });
                  onPlay(item);
                }}
                className="inline-flex min-h-11 items-center gap-2 rounded-md bg-white px-4 text-sm font-bold text-black shadow-sm transition hover:bg-white/90 active:scale-[0.97] sm:px-7 sm:py-3 sm:text-base"
              >
                <Play className="h-5 w-5 fill-black" aria-hidden="true" />
                Play
              </button>
            )}

            <button
              type="button"
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                onMoreInfo(item);
              }}
              className="inline-flex min-h-11 items-center gap-2 rounded-md bg-white/15 px-4 text-sm font-bold text-white backdrop-blur-md ring-1 ring-inset ring-white/12 transition hover:bg-white/25 active:scale-[0.97] sm:px-6 sm:py-3 sm:text-base"
            >
              <Info className="h-5 w-5" aria-hidden="true" />
              More Info
            </button>

            <button
              type="button"
              onClick={() => onToggleMyList(item)}
              aria-label={inMyList ? `Remove ${item.title} from My List` : `Add ${item.title} to My List`}
              aria-disabled={listPending || undefined}
              aria-busy={listPending || undefined}
              className="icon-btn-glass size-11 aria-disabled:opacity-60"
            >
              {inMyList ? (
                <Check className="h-5 w-5 text-white" strokeWidth={2.2} aria-hidden="true" />
              ) : (
                <Plus className="h-5 w-5 text-white" strokeWidth={2.2} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      </div>

    </section>
  );
}
