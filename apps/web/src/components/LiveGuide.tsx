import {
  appendLiveGuideBatch, LIVE_GUIDE_SLOT_MS, LIVE_GUIDE_WINDOW_MS, liveGuideStart,
  type LiveChannel, type LiveGuideResponse, type LiveProgramme,
} from '@arrflix/shared';
import { ChevronLeft, ChevronRight, Loader2, Play, Search, Tv } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';

const SLOT_COUNT = LIVE_GUIDE_WINDOW_MS / LIVE_GUIDE_SLOT_MS;
const channelWidth = 'w-28 shrink-0 sm:w-[168px]';
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

const listingsMessage: Record<Exclude<LiveGuideResponse['listings'], 'ready'>, string> = {
  unconfigured: 'Programme listings will appear when an addon supplies a schedule or an admin adds an XMLTV feed.',
  unavailable: 'The programme feed is unavailable right now. Try again shortly.',
  empty: 'No USA TV channels have an available stream that meets your minimum quality right now.',
};

type GuideLoad = { key: string; page: number; attempt: number; data?: LiveGuideResponse; error?: string };

export function LiveGuide({ profileId, onPlay }: { profileId: string; onPlay(channel: LiveChannel, list: LiveChannel[]): void }) {
  const [now, setNow] = useState(Date.now);
  const [from, setFrom] = useState(() => liveGuideStart(now));
  const [cursor, setCursor] = useState<{ key: string; page: number }>();
  const [query, setQuery] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [revision, setRevision] = useState(0);
  const [load, setLoad] = useState<GuideLoad>();
  const [selection, setSelected] = useState<{ channel: LiveChannel; programme: LiveProgramme }>();
  const scroller = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const search = query.trim();
  const key = JSON.stringify([profileId, from, search, revision]);
  const page = cursor?.key === key ? cursor.page : 0;
  const current = load?.key === key ? load : undefined;
  const guide = current?.data;
  const loading = current?.page !== page || current.attempt !== attempt;
  const error = loading ? undefined : current.error;
  const hasMore = Boolean(guide && guide.page + 1 < guide.pageCount);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api.liveGuide(profileId, from, page, search, controller.signal)
        .then((batch) => {
          if (controller.signal.aborted) return;
          setLoad((previous) => ({ key, page, attempt, data: appendLiveGuideBatch(previous?.key === key ? previous.data : undefined, batch) }));
        })
        .catch((failure: unknown) => {
          if (controller.signal.aborted) return;
          const error = failure instanceof ApiError ? failure.message : 'The guide couldn’t load.';
          setLoad((previous) => ({ key, page, attempt, data: previous?.key === key ? previous.data : undefined, error }));
        });
    }, search && page === 0 ? 250 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [attempt, from, key, page, profileId, search]);

  useEffect(() => { if (scroller.current) scroller.current.scrollTop = 0; }, [key]);

  useEffect(() => {
    if (!hasMore || loading || error || !sentinel.current || !scroller.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) setCursor({ key, page: page + 1 });
    }, { root: scroller.current, rootMargin: '0px 0px 160px 0px' });
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [error, hasMore, key, loading, page]);

  const move = (next: number) => { setFrom(next); setRevision((value) => value + 1); setSelected(undefined); };
  const rows = guide?.rows.filter(({ programmes }) => programmes.length > 0) ?? [];
  const channels = rows.map(({ channel }) => channel);
  const selected = rows.some(({ channel, programmes }) => channel.id === selection?.channel.id &&
    programmes.some((item) => item.id === selection.programme.id && item.startsAt === selection.programme.startsAt)) ? selection : undefined;
  const slots = Array.from({ length: SLOT_COUNT }, (_, index) => from + index * LIVE_GUIDE_SLOT_MS);
  const nowLeft = ((now - from) / LIVE_GUIDE_WINDOW_MS) * 100;

  return (
    <section aria-label="Live TV programme guide" className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <div className="flex min-h-11 items-center gap-1 rounded border border-white/15 bg-[#181818] px-1">
          <button type="button" aria-label="Earlier listings" disabled={from - LIVE_GUIDE_WINDOW_MS < now - 7 * 3_600_000} onClick={() => move(from - LIVE_GUIDE_WINDOW_MS)} className={arrow}>
            <ChevronLeft className="h-5 w-5" aria-hidden="true" />
          </button>
          <p className="px-2 text-sm font-semibold text-white">{day.format(from)} · {time.format(from)}–{time.format(from + LIVE_GUIDE_WINDOW_MS)}</p>
          <button type="button" aria-label="Later listings" disabled={from + LIVE_GUIDE_WINDOW_MS > now + 72 * 3_600_000} onClick={() => move(from + LIVE_GUIDE_WINDOW_MS)} className={arrow}>
            <ChevronRight className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        <button type="button" onClick={() => move(liveGuideStart(Date.now()))} className="min-h-11 rounded border border-white/15 px-4 text-sm font-semibold text-white hover:bg-white/10">Now</button>
        <label className="relative ml-auto w-full sm:w-60">
          <span className="sr-only">Find a channel in the guide</span>
          <Search className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-[#B3B3B3]" aria-hidden="true" />
          <input
            type="search" value={query}
            onChange={(event) => { setQuery(event.target.value); setSelected(undefined); }}
            placeholder="Find a channel"
            className="min-h-11 w-full rounded border border-white/15 bg-[#181818] pl-9 pr-3 text-sm text-white outline-none focus:border-white"
          />
        </label>
      </div>

      <div ref={scroller} className="min-h-0 flex-1 overflow-auto overscroll-contain rounded-lg border border-white/15 bg-[#161616]" tabIndex={0} aria-label="Channel schedule">
        {rows.length ? (
          <div className="relative min-w-[43rem]">
            <div className="sticky top-0 z-20 flex h-11 border-b border-white/15 bg-[#222]" aria-hidden="true">
              <div className={`sticky left-0 z-10 flex items-center border-r border-white/15 bg-[#222] px-3 text-xs font-semibold text-white ${channelWidth}`}>Channel</div>
              {slots.map((slot) => (
                <div key={slot} className="flex min-w-0 flex-1 items-center border-r border-white/10 px-3 text-xs text-[#D0D0D0]">{time.format(slot)}</div>
              ))}
            </div>
            {rows.map(({ channel, programmes }) => (
              <div key={channel.id} className="flex h-16 border-b border-white/10">
                <button
                  type="button" onClick={() => onPlay(channel, channels)} aria-label={`Watch ${channel.name} live`}
                  className={`sticky left-0 z-10 flex items-center gap-2 border-r border-white/15 bg-[#242424] px-3 text-left text-sm font-semibold text-white hover:bg-[#343434] ${channelWidth}`}
                >
                  {channel.logo ?? channel.poster ? <img src={channel.logo ?? channel.poster ?? ''} alt="" loading="lazy" className="h-8 w-8 shrink-0 object-contain sm:w-10" /> : <Tv className="h-5 w-5 shrink-0 text-white/55" aria-hidden="true" />}
                  <span className="min-w-0">
                    <span className="block truncate">{channel.name}</span>
                    {channel.local ? <span className="text-[11px] font-semibold uppercase tracking-wide text-[#46D369]">Local</span> : null}
                  </span>
                </button>
                <div className="relative min-w-0 flex-1" style={{ backgroundImage: 'linear-gradient(to right, #FFFFFF15 1px, transparent 1px)', backgroundSize: `${100 / SLOT_COUNT}% 100%` }}>
                  {programmes.map((item) => {
                    const left = ((Math.max(item.startsAt, from) - from) / LIVE_GUIDE_WINDOW_MS) * 100;
                    const right = ((Math.min(item.endsAt, from + LIVE_GUIDE_WINDOW_MS) - from) / LIVE_GUIDE_WINDOW_MS) * 100;
                    const airing = item.startsAt <= now && item.endsAt > now;
                    return (
                      <button key={`${item.id}:${item.startsAt}`} type="button"
                        aria-label={item.noListings ? `Watch ${channel.name} live (no guide listings)` : `${channel.name}, ${item.title}, ${time.format(item.startsAt)} to ${time.format(item.endsAt)}`}
                        aria-pressed={item.noListings ? undefined : selected?.channel.id === channel.id && selected.programme.id === item.id}
                        onClick={() => (item.noListings ? onPlay(channel, channels) : setSelected({ channel, programme: item }))}
                        className={`absolute inset-y-1 overflow-hidden rounded border px-2 text-left hover:border-white/50 ${item.noListings ? 'border-white/5 bg-[#1F1F1F]' : airing ? 'border-[#EF414A]/60 bg-[#321D20]' : 'border-white/10 bg-[#272727]'}`}
                        style={{ left: `calc(${left}% + 1px)`, width: `max(1px, calc(${right - left}% - 2px))` }}>
                        <span className={`block truncate text-xs font-semibold ${item.noListings ? 'text-[#B3B3B3]' : 'text-white'}`}>{item.title}</span>
                        <span className="block truncate text-[11px] text-[#8C8C8C]">{item.noListings ? 'No guide listings' : `${time.format(item.startsAt)}–${time.format(item.endsAt)}`}</span>
                      </button>
                    );
                  })}
                  {nowLeft >= 0 && nowLeft < 100 ? (
                    <div className="pointer-events-none absolute inset-y-0 z-[5] w-px bg-[#EF414A]" style={{ left: `${nowLeft}%` }} aria-hidden="true" />
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        ) : null}
        <div ref={sentinel} className="sticky left-0">
          {error ? (
            <div className="flex flex-wrap items-center gap-3 p-4 text-sm text-[#E5E5E5]" role="alert">
              {error}
              <button type="button" className="min-h-10 rounded border border-white/20 px-3 font-semibold" onClick={() => setAttempt((value) => value + 1)}>Try again</button>
            </div>
          ) : loading || hasMore ? (
            <p role="status" className="flex items-center gap-2 p-4 text-sm text-[#B3B3B3]">
              {loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
              {rows.length ? (loading ? 'Checking more channels…' : <span className="sr-only">Scroll for more channels</span>) : 'Checking available channels…'}
            </p>
          ) : !rows.length && guide ? (
            <p role="status" className="p-4 text-sm text-[#B3B3B3]">
              {search && guide.listings === 'empty'
                ? 'No channels with available streams and listings match your search.'
                : listingsMessage[guide.listings === 'ready' ? 'empty' : guide.listings]}
            </p>
          ) : null}
        </div>
      </div>
      {selected ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-white/15 bg-[#181818] p-4">
          <div>
            <p className="text-sm font-semibold text-white">{selected.programme.title}</p>
            <p className="text-xs text-[#B3B3B3]">{selected.channel.name} · {time.format(selected.programme.startsAt)}–{time.format(selected.programme.endsAt)}</p>
            {selected.programme.description ? <p className="mt-1 text-sm text-[#D0D0D0]">{selected.programme.description}</p> : null}
          </div>
          <button type="button" onClick={() => onPlay(selected.channel, channels)} className="flex min-h-11 items-center gap-2 rounded bg-white px-4 text-sm font-semibold text-black">
            <Play className="h-4 w-4" aria-hidden="true" /> Watch channel
          </button>
        </div>
      ) : null}
    </section>
  );
}

const arrow = 'inline-flex min-h-10 min-w-10 items-center justify-center rounded text-white hover:bg-white/10 disabled:opacity-35';
