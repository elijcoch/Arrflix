import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { CalendarClock, Check, ChevronDown, Play, Plus } from 'lucide-react';
import type { MediaDetails, MediaItem } from '@arrflix/shared';
import { api } from '../lib/api';
import {
  formatTmdbScore,
  formatYear,
  tmdbBackdropUrl,
  upcomingReleaseLabel,
  tmdbPosterUrl,
} from '../lib/tmdbImages';
import { TrailerFrame } from './TrailerFrame';
import { RibbonBadge } from './BrandMark';

interface MediaCardProps {
  item: MediaItem;
  profileId?: string;
  inMyList: boolean;
  listPending: boolean;
  eager?: boolean;
  featured?: boolean;
  layout?: 'carousel' | 'grid';
  onPlay: (item: MediaItem) => void;
  onMoreInfo: (item: MediaItem) => void;
  onToggleMyList: (item: MediaItem) => void;
}

// Cards keep a fixed size up to large desktops, then scale with the window on very wide screens.
export const carouselCardWidth = 'w-[clamp(7.5rem,38vw,10rem)] sm:w-44 lg:w-48 min-[1800px]:w-[10.5vw]!';

export function MediaCard({
  item,
  profileId,
  inMyList,
  listPending,
  eager = false,
  featured = false,
  layout = 'carousel',
  onPlay,
  onMoreInfo,
  onToggleMyList,
}: MediaCardProps) {
  const [hovered, setHovered] = useState(false);
  const [previewMounted, setPreviewMounted] = useState(false);
  const [details, setDetails] = useState<MediaDetails | null>(null);
  const [failedPoster, setFailedPoster] = useState<string | null>(null);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const posterRef = useRef<HTMLButtonElement>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const detailsPending = useRef(false);
  const timerRef = useRef<number>();

  const posterUrl = tmdbPosterUrl(item.posterPath, 'w342');
  const backdropUrl = tmdbBackdropUrl(item.backdropPath || item.posterPath, 'w780');
  const trailerKey = details?.videos?.[0]?.key ?? null;
  const score = formatTmdbScore(item.voteAverage);
  const year = formatYear(item.releaseDate);
  // Not out yet: there's nothing to play, so the card shows the release date and opens the details instead.
  const upcoming = upcomingReleaseLabel(item.releaseDate);

  useLayoutEffect(() => {
    if (previewRef.current) previewRef.current.inert = !hovered;
  }, [hovered, previewMounted]);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  useEffect(() => {
    if (hovered || !previewMounted) return;
    const timer = window.setTimeout(() => setPreviewMounted(false), 300);
    return () => window.clearTimeout(timer);
  }, [hovered, previewMounted]);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const poster = posterRef.current;
    const preview = previewRef.current;
    if (!hovered || !anchor || !poster || !preview) return;

    const gutter = 8;
    const viewport = document.documentElement;
    const anchorBox = poster.getBoundingClientRect();
    const rowBox = anchor.parentElement!.getBoundingClientRect();
    const visibleLeft = Math.max(0, rowBox.left);
    const visibleRight = Math.min(viewport.clientWidth, rowBox.right);
    const isVisibleNeighbor = (neighbor: Element | null) => {
      if (!neighbor) return false;
      const box = neighbor.getBoundingClientRect();
      const center = (box.left + box.right) / 2;
      return Math.abs(box.top - anchorBox.top) < 1 && center >= visibleLeft && center <= visibleRight;
    };
    const width = preview.offsetWidth;
    const height = preview.offsetHeight;
    const centeredLeft = anchorBox.left + (anchorBox.width - width) / 2;
    const centeredTop = anchorBox.top + (anchorBox.height - height) / 2;
    const isFirst = !isVisibleNeighbor(anchor.previousElementSibling);
    const isLast = !isVisibleNeighbor(anchor.nextElementSibling);
    let left = centeredLeft;
    let origin = 'center';
    if (centeredLeft < gutter || (isFirst && !isLast)) {
      left = anchorBox.left;
      origin = 'left';
    } else if (centeredLeft + width > viewport.clientWidth - gutter || (isLast && !isFirst)) {
      left = anchorBox.right - width;
      origin = 'right';
    }
    preview.style.transformOrigin = `${origin} center`;
    preview.style.left = `${Math.max(gutter, Math.min(left, viewport.clientWidth - width - gutter))}px`;
    preview.style.top = `${Math.max(gutter, Math.min(centeredTop, viewport.clientHeight - height - gutter))}px`;

    const dismiss = () => {
      window.clearTimeout(timerRef.current);
      if (preview.contains(document.activeElement)) posterRef.current?.focus({ preventScroll: true });
      setHovered(false);
    };
    const handleScroll = (event: Event) => {
      if (event.target !== preview) dismiss();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      dismiss();
    };

    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [hovered, previewMounted]);

  const handlePointerEnter = (event: PointerEvent<HTMLDivElement>) => {
    if (
      event.pointerType === 'touch' ||
      !window.matchMedia('(min-width: 768px) and (hover: hover)').matches
    ) return;
    window.clearTimeout(timerRef.current);
    if (hovered) return;
    timerRef.current = window.setTimeout(() => {
      setPreviewMounted(true);
      setHovered(true);
      if (!details && !detailsPending.current) {
        detailsPending.current = true;
        api
          .getMediaDetails(item.mediaType, item.id, profileId)
          .then(setDetails)
          .catch(() => {})
          .finally(() => { detailsPending.current = false; });
      }
    }, 350);
  };

  const handlePointerLeave = (event: PointerEvent<HTMLDivElement>) => {
    const target = event.relatedTarget;
    if (
      target instanceof Node &&
      (anchorRef.current?.contains(target) || previewRef.current?.contains(target))
    ) return;
    window.clearTimeout(timerRef.current);
    if (hovered) timerRef.current = window.setTimeout(() => setHovered(false), 100);
  };

  const openTitle = (action: (item: MediaItem) => void) => {
    window.clearTimeout(timerRef.current);
    if (previewRef.current?.contains(document.activeElement)) {
      posterRef.current?.focus({ preventScroll: true });
    }
    setHovered(false);
    action(item);
  };

  const quickActions = (preview = false) => (
    <>
      <button
        type="button"
        tabIndex={preview ? -1 : undefined}
        onClick={(event) => {
          event.stopPropagation();
          openTitle(upcoming ? onMoreInfo : onPlay);
        }}
        aria-label={upcoming ? `${item.title}: ${upcoming}` : `Play ${item.title}`}
        title={upcoming ?? undefined}
        className="card-action icon-btn-primary"
      >
        {upcoming
          ? <CalendarClock className="size-4" aria-hidden="true" />
          : <Play className="size-4 translate-x-[1px] fill-black" aria-hidden="true" />}
      </button>
      <button
        type="button"
        tabIndex={preview ? -1 : undefined}
        onClick={(event) => {
          event.stopPropagation();
          if (!listPending) onToggleMyList(item);
        }}
        aria-label={inMyList ? `Remove ${item.title} from My List` : `Add ${item.title} to My List`}
        aria-disabled={listPending || undefined}
        aria-busy={listPending || undefined}
        className="card-action icon-btn-surface aria-disabled:opacity-60"
      >
        {inMyList ? <Check className="size-4" strokeWidth={2.2} aria-hidden="true" /> : <Plus className="size-4" strokeWidth={2.2} aria-hidden="true" />}
      </button>
    </>
  );

  return (
    <div
      ref={anchorRef}
      className={`relative ${layout === 'grid' ? 'min-w-0' : `shrink-0 snap-start ${carouselCardWidth}`}`}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <div className="relative">
        <button
          ref={posterRef}
          type="button"
          onClick={() => openTitle(onMoreInfo)}
          aria-label={`${item.title}${year ? `, ${year}` : ''}${featured ? ', Featured' : ''}`}
          className={`focus-inset relative block aspect-[2/3] w-full cursor-pointer overflow-hidden rounded bg-[#232323] transition duration-200 ${
            hovered ? 'opacity-0' : 'hover:brightness-110'
          }`}
        >
          {posterUrl && failedPoster !== posterUrl ? (
            <img
              src={posterUrl}
              alt=""
              loading={eager ? 'eager' : 'lazy'}
              decoding="async"
              onError={() => setFailedPoster(posterUrl)}
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center bg-gradient-to-t from-black/80 to-[#232323] p-3 text-center">
              <span className="line-clamp-4 text-sm font-semibold text-white">{item.title}</span>
            </div>
          )}

          {featured && (
            <div aria-hidden="true" className="pointer-events-none absolute top-1.5 left-1.5 drop-shadow">
              <RibbonBadge compact />
            </div>
          )}
        </button>

        <div
          className={`pointer-events-none absolute inset-x-0 bottom-0 flex justify-center gap-2 rounded-b bg-gradient-to-t from-black to-black/55 p-2 opacity-0 transition-opacity ${
            hovered ? '' : 'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100'
          }`}
        >
          {quickActions()}
        </div>
      </div>
      {(upcoming || year) && <p aria-hidden="true" className={`mt-1.5 text-xs font-medium ${upcoming ? 'text-white' : 'text-[#B3B3B3]'}`}>{upcoming ?? year}</p>}

      {previewMounted && createPortal(
        <div
          ref={previewRef}
          data-open={hovered || undefined}
          aria-hidden={!hovered || undefined}
          onClick={() => openTitle(onMoreInfo)}
          onPointerEnter={() => window.clearTimeout(timerRef.current)}
          onPointerLeave={handlePointerLeave}
          className={`media-card-preview fixed z-30 max-h-[calc(100dvh-1rem)] w-[22rem] lg:w-[25rem] max-w-[calc(100dvw-1rem)] cursor-pointer overflow-x-hidden overflow-y-auto rounded-lg bg-[#181818] shadow-[0_18px_48px_rgba(0,0,0,0.88)] ring-1 ring-white/10 ${hovered ? '' : 'pointer-events-none'}`}
        >
          <div className="relative isolate aspect-video w-full overflow-hidden bg-[#181818]">
            {backdropUrl && (
              <img
                src={backdropUrl}
                alt=""
                {...({ fetchpriority: 'low' } as Record<string, string>)}
                className="block h-full w-full object-cover"
              />
            )}
            {hovered && trailerKey && (
              <TrailerFrame key={trailerKey} videoKey={trailerKey} title={`${item.title} preview`} controlsClassName="top-3 right-3" />
            )}
            <div className="pointer-events-none absolute -inset-x-0.5 -bottom-0.5 z-10 h-20 bg-gradient-to-t from-[#181818] from-12% via-[#181818]/55 to-transparent" />
          </div>

          <div className="relative z-10 -mt-1.5 bg-[#181818] px-4 pt-3 pb-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">{quickActions(true)}</div>
              <button
                type="button"
                tabIndex={-1}
                aria-label={`More details for ${item.title}`}
                className="card-action icon-btn-surface"
              >
                <ChevronDown className="h-4 w-4" strokeWidth={2.2} aria-hidden="true" />
              </button>
            </div>

            <p className="mt-3 truncate text-base font-bold text-white">{item.title}</p>
            {(score || year) && (
              <div className="mt-1 flex items-center gap-2 text-[13px] text-[#B3B3B3]">
                {score && <span className="font-semibold text-[#B9EDC5]">{score}</span>}
                {upcoming ? <span className="font-semibold text-white">{upcoming}</span> : year && <span>{year}</span>}
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
