import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Info, Play, X } from 'lucide-react';
import type { MediaItem, WatchHistoryItem } from '@arrflix/shared';
import { tmdbBackdropUrl, tmdbPosterUrl } from '../lib/tmdbImages';
import { carouselCardWidth, MediaCard } from './MediaCard';

const rowHeadingClassName = 'text-base font-bold tracking-tight text-[#E5E5E5] sm:text-xl';
const rowCardsClassName = 'catalog-rail flex gap-2.5 py-2 sm:gap-3';

function ScrollableRow({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  const railRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ previous: false, next: false });

  useEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const update = () => {
      const previous = rail.scrollLeft > 2;
      const next = rail.scrollLeft < rail.scrollWidth - rail.clientWidth - 2;
      setEdges((current) => current.previous === previous && current.next === next ? current : { previous, next });
    };
    const resize = new ResizeObserver(update);
    resize.observe(rail);
    rail.addEventListener('scroll', update, { passive: true });
    update();
    return () => {
      resize.disconnect();
      rail.removeEventListener('scroll', update);
    };
  }, [count]);

  const page = (direction: -1 | 1) => {
    const rail = railRef.current;
    if (!rail) return;
    const cardWidth = rail.firstElementChild?.getBoundingClientRect().width ?? 0;
    rail.scrollBy({ left: direction * Math.max(cardWidth, rail.clientWidth - cardWidth) });
  };

  return (
    <section className="py-3 sm:py-4">
      <div className="catalog-container mb-2 flex min-h-7 items-center justify-between md:min-h-11">
        <h2 className={rowHeadingClassName}>{title}</h2>
        {(edges.previous || edges.next) && (
          <div className="hidden items-center gap-1 md:flex">
            <button type="button" aria-label={`Previous titles in ${title}`} aria-disabled={!edges.previous} onClick={() => { if (edges.previous) page(-1); }} className="row-arrow">
              <ChevronLeft className="size-5" aria-hidden="true" />
            </button>
            <button type="button" aria-label={`Next titles in ${title}`} aria-disabled={!edges.next} onClick={() => { if (edges.next) page(1); }} className="row-arrow">
              <ChevronRight className="size-5" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
      <div
        ref={railRef}
        role="group"
        aria-label={title}
        tabIndex={edges.previous || edges.next ? 0 : undefined}
        className={`focus-inset snap-x snap-proximity overflow-x-auto scroll-smooth ${rowCardsClassName}`}
      >
        {children}
      </div>
    </section>
  );
}

export function MediaRowSkeleton() {
  return (
    <div aria-hidden="true" className="overflow-hidden py-3 sm:py-4">
      <div className="catalog-container mb-2 flex min-h-7 items-center md:min-h-11">
        <div className="h-5 w-36 rounded bg-white/10 motion-safe:animate-pulse" />
      </div>
      <div className={rowCardsClassName}>
        {Array.from({ length: 10 }, (_, index) => (
          <div
            key={index}
            className={`aspect-[2/3] shrink-0 rounded bg-white/10 motion-safe:animate-pulse ${carouselCardWidth}`}
          />
        ))}
      </div>
    </div>
  );
}

interface MediaRowProps {
  title: string;
  items: MediaItem[];
  profileId?: string;
  myListKeys: Set<string>;
  pendingItems: ReadonlySet<string>;
  featured?: MediaItem | null;
  eager?: boolean;
  onPlay: (item: MediaItem) => void;
  onMoreInfo: (item: MediaItem) => void;
  onToggleMyList: (item: MediaItem) => void;
}

export function MediaRow({
  title,
  items,
  profileId,
  myListKeys,
  pendingItems,
  featured,
  eager = false,
  onPlay,
  onMoreInfo,
  onToggleMyList,
}: MediaRowProps) {
  if (items.length === 0) return null;

  return (
    <ScrollableRow title={title} count={items.length}>
      {items.map((item, index) => (
        <MediaCard
          key={`${item.mediaType}:${item.id}`}
          item={item}
          profileId={profileId}
          eager={eager && index < 4}
          featured={featured?.id === item.id && featured.mediaType === item.mediaType}
          inMyList={myListKeys.has(`${item.mediaType}:${item.id}`)}
          listPending={pendingItems.has(`${item.mediaType}:${item.id}`)}
          onPlay={onPlay}
          onMoreInfo={onMoreInfo}
          onToggleMyList={onToggleMyList}
        />
      ))}
    </ScrollableRow>
  );
}

interface ContinueWatchingRowProps {
  items: WatchHistoryItem[];
  pendingItems: ReadonlySet<string>;
  onResume: (item: WatchHistoryItem) => void;
  onRemove: (item: WatchHistoryItem) => void;
  /** Open the movie's or series' details page. */
  onDetails: (item: WatchHistoryItem) => void;
}

export function ContinueWatchingRow({ items, pendingItems, onResume, onRemove, onDetails }: ContinueWatchingRowProps) {
  if (items.length === 0) return null;

  return (
    <ScrollableRow title="Continue Watching" count={items.length}>
      {items.map((item, index) => {
        const title = item.title || `Title #${item.tmdbId}`;
        const pct =
          item.durationSeconds > 0
            ? Math.min(100, Math.round((item.progressSeconds / item.durationSeconds) * 100))
            : 0;
        const img =
          tmdbBackdropUrl(item.backdropPath, 'w780') || tmdbPosterUrl(item.posterPath, 'w342');
        return (
          <div
            key={item.id}
            className="group relative w-60 shrink-0 snap-start overflow-hidden rounded bg-[#181818] sm:w-72 min-[1800px]:w-[16vw]!"
          >
            <button
              type="button"
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                onResume(item);
              }}
              aria-label={`Resume ${title}${item.season !== null && item.episode !== null ? `, season ${item.season}, episode ${item.episode}` : ''}${pct ? `, ${pct}% watched` : ''}`}
              className="focus-inset relative block aspect-video w-full overflow-hidden bg-[#232323]"
            >
              {img && (
                <img
                  src={img}
                  alt=""
                  loading={index < 2 ? 'eager' : 'lazy'}
                  decoding="async"
                  className="h-full w-full object-cover transition duration-300 group-hover:scale-105 group-hover:brightness-75"
                />
              )}
              <div className="absolute inset-0 flex items-center justify-center opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100 any-pointer-coarse:opacity-100">
                <span className="flex h-12 w-12 items-center justify-center rounded-full border-2 border-white bg-black/65 text-white">
                  <Play className="h-5 w-5 fill-white" aria-hidden="true" />
                </span>
              </div>
              <div className="absolute inset-x-0 bottom-0 h-1 bg-white/25">
                <div className="h-full bg-[#E50914]" style={{ width: `${pct}%` }} />
              </div>
            </button>

            <button
              type="button"
              onClick={() => onRemove(item)}
              aria-label={`Remove ${title} from Continue Watching`}
              aria-disabled={pendingItems.has(`history:${item.id}`) || undefined}
              aria-busy={pendingItems.has(`history:${item.id}`) || undefined}
              className="absolute top-2 right-2 flex size-11 items-center justify-center rounded-full bg-black/75 text-white/90 transition hover:bg-black hover:text-white pointer-fine:opacity-0 pointer-fine:group-focus-within:opacity-100 pointer-fine:group-hover:opacity-100 any-pointer-coarse:opacity-100! aria-disabled:text-white/60"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            <div className="flex items-center gap-1 py-2 pl-3 pr-1.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-white">{title}</p>
                <p className="truncate text-xs text-[#B3B3B3]">
                  {item.mediaType === 'tv' && item.season !== null && item.episode !== null
                    ? `S${item.season} · E${item.episode}${item.episodeName ? ` — ${item.episodeName}` : ''}`
                    : `${pct}% watched`}
                </p>
              </div>
              <button
                type="button"
                onClick={() => onDetails(item)}
                aria-label={`More info about ${title}`}
                title="More info"
                className="flex size-10 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] transition hover:bg-white/10 hover:text-white"
              >
                <Info className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>
          </div>
        );
      })}
    </ScrollableRow>
  );
}
