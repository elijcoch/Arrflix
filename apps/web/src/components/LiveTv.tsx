import {
  type LiveChannel, type LiveCheckStatus, type LiveLanguage, type LiveMinQuality, type LiveResolveResponse, type LiveRow,
  type LiveStream, type PlaybackPreferences, type Profile,
} from '@arrflix/shared';
import {
  ArrowLeft, ChevronDown, ChevronUp, Loader2, Maximize, Minimize, Pause, Play, Radio, RotateCcw, Search,
  Settings2, SlidersHorizontal, Tv, Volume2, VolumeX, X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { api, ApiError } from '../lib/api';

type LoadState<T> = { status: 'loading' } | { status: 'ready'; data: T } | { status: 'error'; message: string };

function message(error: unknown) {
  return error instanceof ApiError ? error.message : 'Live TV couldn’t load. Try again.';
}

type Check = { status: LiveCheckStatus; quality: number | null };

/**
 * Checks channels' stream quality in the background (12 per request, 3 requests at a time) so
 * channels below the profile's minimum disappear and the rest get a quality badge. The server
 * keeps results for a day, so this mostly runs on the first visit.
 */
function useQualityChecks(profileId: string, generation: number) {
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const queued = useRef(new Set<string>());
  const queue = useRef<string[]>([]);
  const running = useRef(0);
  const retries = useRef(new Map<string, number>());

  useEffect(() => {
    queued.current = new Set();
    queue.current = [];
    retries.current = new Map();
    setChecks({});
  }, [profileId, generation]);

  const pump = useCallback(() => {
    while (running.current < 3 && queue.current.length) {
      const batch = queue.current.splice(0, 12);
      running.current += 1;
      const startedFor = generation;
      api.liveCheck(profileId, batch)
        .then(({ results }) => {
          if (startedFor !== generation) return;
          setChecks((current) => ({ ...current, ...results }));
          // Still unknown (the request's probe budget ran out): ask again after the rest, a few times.
          for (const id of batch) {
            const tries = retries.current.get(id) ?? 0;
            if (results[id]?.status !== 'unknown' || tries >= 3) continue;
            retries.current.set(id, tries + 1);
            queue.current.push(id);
          }
        })
        .catch(() => undefined)
        .finally(() => { running.current -= 1; pump(); });
    }
  }, [profileId, generation]);

  const request = useCallback((channels: LiveChannel[]) => {
    const fresh = channels.filter((channel) => channel.quality == null && !queued.current.has(channel.id));
    if (!fresh.length) return;
    for (const channel of fresh) queued.current.add(channel.id);
    queue.current.push(...fresh.map((channel) => channel.id));
    pump();
  }, [pump]);

  /** Channels without the ones found below the minimum, tagged with their quality. */
  const visible = useCallback((channels: LiveChannel[]) => channels.flatMap((channel) => {
    const check = checks[channel.id];
    if (check?.status === 'below') return [];
    return [check?.quality && !channel.quality ? { ...channel, quality: check.quality } : channel];
  }), [checks]);

  return { request, visible };
}

/** Live TV: channels from the server's live TV addons, in rows like the catalog, plus a live player. */
export function LiveTvPage({ profile, onProfileSaved }: { profile: Profile; onProfileSaved(profile: Profile): void }) {
  const profileId = profile.id;
  const prefs = profile.preferences;
  const [home, setHome] = useState<LoadState<{ configured: boolean; rows: LiveRow[]; genres: string[] }>>({ status: 'loading' });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<LoadState<LiveChannel[]> | null>(null);
  const [expanded, setExpanded] = useState<{ row: LiveRow; genre: string | null; state: LoadState<LiveRow> } | null>(null);
  const [playing, setPlaying] = useState<{ channel: LiveChannel; list: LiveChannel[] } | null>(null);

  const prefsKey = `${prefs.liveLanguage}|${prefs.liveMinQuality}|${prefs.liveHiddenGenres.join(',')}`;
  const generation = useMemo(() => hashString(prefsKey) + attempt, [prefsKey, attempt]);
  const quality = useQualityChecks(profileId, generation);

  useEffect(() => {
    let active = true;
    setHome({ status: 'loading' });
    setExpanded(null);
    api.liveHome(profileId)
      .then((data) => { if (active) setHome({ status: 'ready', data }); })
      .catch((error) => { if (active) setHome({ status: 'error', message: message(error) }); });
    return () => { active = false; };
  }, [profileId, generation]);

  // Check quality of every channel on screen that hasn't been checked yet.
  useEffect(() => {
    const channels = [
      ...(home.status === 'ready' ? home.data.rows.flatMap((row) => row.channels) : []),
      ...(results?.status === 'ready' ? results.data : []),
      ...(expanded?.state.status === 'ready' ? expanded.state.data.channels : []),
    ];
    if (channels.length) quality.request(channels);
  }, [home, results, expanded, quality]);

  const hidden = new Set(prefs.liveHiddenGenres.map((genre) => genre.toLowerCase()));

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setResults(null);
      return;
    }
    let active = true;
    setResults({ status: 'loading' });
    const timer = window.setTimeout(() => {
      api.liveSearch(profileId, q)
        .then(({ channels }) => { if (active) setResults({ status: 'ready', data: channels }); })
        .catch((error) => { if (active) setResults({ status: 'error', message: message(error) }); });
    }, 350);
    return () => { active = false; window.clearTimeout(timer); };
  }, [profileId, query, generation]);

  const openRow = useCallback((row: LiveRow, genre: string | null = null) => {
    setExpanded({ row, genre, state: { status: 'loading' } });
    api.liveCatalog(profileId, row.id, genre ?? undefined)
      .then(({ row: full }) => setExpanded((current) => (current?.row.id === row.id && current.genre === genre ? { ...current, state: { status: 'ready', data: full } } : current)))
      .catch((error) => setExpanded((current) => (current?.row.id === row.id ? { ...current, state: { status: 'error', message: message(error) } } : current)));
  }, [profileId]);

  const play = (channel: LiveChannel, list: LiveChannel[]) => setPlaying({ channel, list: list.length ? list : [channel] });

  return (
    <main id="main-content" tabIndex={-1} className="catalog-container page-top pb-16">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <h1 className="flex items-center gap-3 text-2xl font-bold text-white">
          <Radio className="h-6 w-6 text-[#E50914]" aria-hidden="true" /> Live TV
        </h1>
        {home.status === 'ready' && home.data.configured ? (
          <div className="flex w-full max-w-md items-center gap-2">
          <label className="relative min-w-0 flex-1">
            <span className="sr-only">Search channels</span>
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#B3B3B3]" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search channels"
              className="min-h-11 w-full rounded border border-white/15 bg-black/40 pl-9 pr-3 text-sm text-white placeholder:text-[#8C8C8C] focus:border-white focus:outline-none"
            />
          </label>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            aria-label="Live TV settings"
            title="Live TV settings"
            className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded border border-white/15 px-3 text-sm font-semibold text-[#E5E5E5] hover:border-white/50 hover:text-white"
          >
            <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
            <span className="hidden sm:inline">{prefs.liveMinQuality === 'any' ? 'Any quality' : `${prefs.liveMinQuality}+`}</span>
          </button>
          </div>
        ) : null}
      </div>

      {home.status === 'loading' ? (
        <p role="status" className="flex items-center gap-2 text-sm text-[#B3B3B3]"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading channels…</p>
      ) : home.status === 'error' ? (
        <Notice text={home.message} action={{ label: 'Try again', onClick: () => setAttempt((value) => value + 1) }} />
      ) : !home.data.configured ? (
        <Notice text="No live TV sources yet. An admin can add a live TV addon (any Stremio addon with TV channels) under Admin → Live TV." />
      ) : results ? (
        <section aria-label="Channel search results">
          {results.status === 'loading' ? <p role="status" className="text-sm text-[#B3B3B3]">Searching…</p>
            : results.status === 'error' ? <Notice text={results.message} />
              : results.data.length === 0 ? <Notice text={`No channels match “${query.trim()}”.`} />
                : <ChannelGrid channels={quality.visible(results.data)} onPlay={(channel) => play(channel, quality.visible(results.data))} />}
        </section>
      ) : expanded ? (
        <section aria-labelledby="live-row-heading">
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <button type="button" onClick={() => setExpanded(null)} className="inline-flex min-h-11 items-center gap-2 rounded px-2 text-sm font-semibold text-[#E5E5E5] hover:bg-white/10">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" /> All channels
            </button>
            <h2 id="live-row-heading" className="text-xl font-bold text-white">{expanded.row.title}</h2>
          </div>
          {expanded.row.genres.length > 0 ? (
            <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label="Filter by category">
              {[null, ...expanded.row.genres.filter((genre) => !hidden.has(genre.toLowerCase()))].map((genre) => (
                <button
                  key={genre ?? 'all'}
                  type="button"
                  aria-pressed={expanded.genre === genre}
                  onClick={() => openRow(expanded.row, genre)}
                  className={`min-h-9 rounded-full border px-3 text-xs font-semibold ${expanded.genre === genre ? 'border-white bg-white text-black' : 'border-white/20 text-[#E5E5E5] hover:border-white/50'}`}
                >
                  {genre ?? 'All'}
                </button>
              ))}
            </div>
          ) : null}
          {expanded.state.status === 'loading' ? <p role="status" className="text-sm text-[#B3B3B3]">Loading channels…</p>
            : expanded.state.status === 'error' ? <Notice text={expanded.state.message} />
              : <ChannelGrid channels={quality.visible(expanded.state.data.channels)} onPlay={(channel) => play(channel, expanded.state.status === 'ready' ? quality.visible(expanded.state.data.channels) : [])} />}
        </section>
      ) : home.data.rows.length === 0 ? (
        <Notice
          text={prefs.liveMinQuality !== 'any' || prefs.liveLanguage !== 'all'
            ? 'No channels match your Live TV settings right now. Try a lower minimum quality or more languages.'
            : 'Your live TV sources didn’t return any channels right now.'}
          action={{ label: 'Live TV settings', onClick: () => setSettingsOpen(true) }}
        />
      ) : (
        <div className="space-y-8">
          {home.data.rows.map((row) => ({ row, channels: quality.visible(row.channels) })).filter(({ channels }) => channels.length > 0).map(({ row, channels }) => (
            <section key={`${row.id}:${row.genre ?? ''}`} aria-labelledby={`live-${row.id}-${row.genre ?? ''}`}>
              <div className="mb-3 flex items-end justify-between gap-4">
                <h2 id={`live-${row.id}-${row.genre ?? ''}`} className="text-lg font-bold text-white">
                  {row.title}
                  {row.title !== row.addonName ? <span className="ml-2 text-xs font-normal text-[#8C8C8C]">{row.addonName}</span> : null}
                </h2>
                {row.total > row.channels.length || row.genres.length ? (
                  <button type="button" onClick={() => openRow(row, row.genre ?? null)} className="min-h-9 shrink-0 rounded px-2 text-sm font-semibold text-[#B3B3B3] hover:bg-white/10 hover:text-white">
                    View all{row.total > row.channels.length ? ` ${row.total}` : ''}
                  </button>
                ) : null}
              </div>
              <div className="no-scrollbar -mx-1 flex snap-x gap-3 overflow-x-auto px-1 pb-2">
                {channels.map((channel) => (
                  <div key={channel.id} className="w-44 shrink-0 snap-start sm:w-52">
                    <ChannelCard channel={channel} onPlay={() => play(channel, channels)} />
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      {settingsOpen ? (
        <LiveSettingsDialog
          profile={profile}
          genres={home.status === 'ready' ? home.data.genres : []}
          onClose={() => setSettingsOpen(false)}
          onSaved={onProfileSaved}
        />
      ) : null}

      {playing ? (
        <LivePlayer
          profileId={profileId}
          channel={playing.channel}
          list={playing.list}
          onChannel={(channel) => setPlaying((current) => (current ? { ...current, channel } : current))}
          onClose={() => setPlaying(null)}
        />
      ) : null}
    </main>
  );
}

function hashString(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) hash = (hash * 31 + value.charCodeAt(i)) | 0;
  return hash * 1000;
}

const LANGUAGE_OPTIONS: Array<{ value: LiveLanguage; label: string }> = [
  { value: 'en', label: 'English' }, { value: 'es', label: 'Spanish' }, { value: 'all', label: 'Both' },
];
const QUALITY_OPTIONS: Array<{ value: LiveMinQuality; label: string; hint: string }> = [
  { value: '1080p', label: '1080p', hint: 'Only Full HD or better' },
  { value: '720p', label: '720p', hint: 'HD or better' },
  { value: 'any', label: 'Any', hint: 'Every channel that plays' },
];

/** Per-profile Live TV settings: channel language, minimum quality, and which categories to show. */
function LiveSettingsDialog({ profile, genres, onClose, onSaved }: {
  profile: Profile; genres: string[]; onClose(): void; onSaved(profile: Profile): void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<Pick<PlaybackPreferences, 'liveLanguage' | 'liveMinQuality' | 'liveHiddenGenres'>>({
    liveLanguage: profile.preferences.liveLanguage,
    liveMinQuality: profile.preferences.liveMinQuality,
    liveHiddenGenres: profile.preferences.liveHiddenGenres,
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  const hidden = new Set(draft.liveHiddenGenres.map((genre) => genre.toLowerCase()));
  const toggleGenre = (genre: string) => setDraft((current) => ({
    ...current,
    liveHiddenGenres: hidden.has(genre.toLowerCase())
      ? current.liveHiddenGenres.filter((entry) => entry.toLowerCase() !== genre.toLowerCase())
      : [...current.liveHiddenGenres, genre],
  }));
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const { profile: saved } = await api.updateProfile(profile.id, { preferences: draft });
      onSaved(saved);
      dialogRef.current?.close();
    } catch (err) {
      setError(err instanceof ApiError
        ? err.code === 'PROFILE_LOCKED' ? 'Unlock this profile with its PIN, then try again.' : err.message
        : 'Couldn’t save Live TV settings.');
    } finally {
      setSaving(false);
    }
  };
  const segment = (active: boolean) => `min-h-10 flex-1 rounded px-3 text-sm font-semibold transition ${active ? 'bg-white text-black' : 'text-[#E5E5E5] hover:bg-white/10'}`;
  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      aria-labelledby="live-settings-title"
      className="m-auto w-[min(92vw,30rem)] rounded-lg bg-[#181818] p-0 text-white shadow-2xl backdrop:bg-black/70"
    >
      <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
        <h2 id="live-settings-title" className="text-lg font-bold">Live TV settings</h2>
        <button type="button" onClick={() => dialogRef.current?.close()} aria-label="Close" className="rounded p-2 text-[#B3B3B3] hover:bg-white/10 hover:text-white"><X className="h-5 w-5" aria-hidden="true" /></button>
      </div>
      <div className="space-y-6 px-5 py-5">
        <fieldset>
          <legend className="mb-2 text-sm font-semibold">Channel language</legend>
          <div className="flex gap-1 rounded-md bg-black/40 p-1">
            {LANGUAGE_OPTIONS.map((option) => (
              <button key={option.value} type="button" aria-pressed={draft.liveLanguage === option.value} onClick={() => setDraft((current) => ({ ...current, liveLanguage: option.value }))} className={segment(draft.liveLanguage === option.value)}>
                {option.label}
              </button>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend className="mb-2 text-sm font-semibold">Minimum quality</legend>
          <div className="flex gap-1 rounded-md bg-black/40 p-1">
            {QUALITY_OPTIONS.map((option) => (
              <button key={option.value} type="button" aria-pressed={draft.liveMinQuality === option.value} onClick={() => setDraft((current) => ({ ...current, liveMinQuality: option.value }))} className={segment(draft.liveMinQuality === option.value)}>
                {option.label}
              </button>
            ))}
          </div>
          <p className="mt-2 text-xs text-[#8C8C8C]">{QUALITY_OPTIONS.find((option) => option.value === draft.liveMinQuality)?.hint}. Channels without a stream this good are hidden, and lower-quality versions of a stream are skipped.</p>
        </fieldset>
        {genres.length > 0 ? (
          <fieldset>
            <legend className="mb-2 text-sm font-semibold">Categories</legend>
            <div className="flex flex-wrap gap-2">
              {genres.map((genre) => {
                const shown = !hidden.has(genre.toLowerCase());
                return (
                  <button key={genre} type="button" aria-pressed={shown} onClick={() => toggleGenre(genre)} className={`min-h-9 rounded-full border px-3 text-xs font-semibold ${shown ? 'border-white bg-white text-black' : 'border-white/20 text-[#8C8C8C] hover:border-white/50'}`}>
                    {genre}
                  </button>
                );
              })}
            </div>
          </fieldset>
        ) : null}
        {error ? <p role="alert" className="text-sm text-[#E87C03]">{error}</p> : null}
      </div>
      <div className="flex justify-end gap-2 border-t border-white/10 px-5 py-4">
        <button type="button" onClick={() => dialogRef.current?.close()} className="min-h-11 rounded px-4 text-sm font-semibold text-[#E5E5E5] hover:bg-white/10">Cancel</button>
        <button type="button" onClick={save} disabled={saving} className="min-h-11 rounded bg-white px-5 text-sm font-semibold text-black hover:bg-white/85 disabled:opacity-60">{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </dialog>
  );
}

function Notice({ text, action }: { text: string; action?: { label: string; onClick(): void } }) {
  return (
    <div className="rounded-lg bg-[#181818] p-5 text-sm text-[#B3B3B3]">
      <p>{text}</p>
      {action ? (
        <button type="button" onClick={action.onClick} className="mt-3 min-h-11 rounded bg-white px-4 font-semibold text-black hover:bg-white/85">{action.label}</button>
      ) : null}
    </div>
  );
}

function ChannelGrid({ channels, onPlay }: { channels: LiveChannel[]; onPlay(channel: LiveChannel): void }) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
      {channels.map((channel) => <ChannelCard key={channel.id} channel={channel} onPlay={() => onPlay(channel)} />)}
    </div>
  );
}

function ChannelCard({ channel, onPlay }: { channel: LiveChannel; onPlay(): void }) {
  const [failed, setFailed] = useState(false);
  const image = channel.logo ?? channel.poster;
  return (
    <button
      type="button"
      onClick={onPlay}
      aria-label={`Watch ${channel.name} live`}
      className="group block w-full text-left focus-visible:outline-none"
    >
      <span className="relative flex aspect-video w-full items-center justify-center overflow-hidden rounded bg-gradient-to-br from-[#2a2a2a] to-[#111] ring-white transition group-hover:brightness-125 group-focus-visible:ring-2">
        {image && !failed ? (
          <img src={image} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} className={`h-full w-full ${channel.logo ? 'object-contain p-4' : 'object-cover'}`} />
        ) : (
          <Tv className="h-8 w-8 text-white/40" aria-hidden="true" />
        )}
        <span className="absolute left-2 top-2 rounded bg-[#E50914] px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-white">LIVE</span>
        {channel.quality ? (
          <span className="absolute right-2 top-2 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-white ring-1 ring-white/25">
            {channel.quality >= 2160 ? '4K' : `${channel.quality}p`}
          </span>
        ) : null}
      </span>
      <span className="mt-1.5 block truncate text-sm font-semibold text-[#E5E5E5]">{channel.name}</span>
      {channel.genres.length ? <span className="block truncate text-xs text-[#8C8C8C]">{channel.genres.join(' · ')}</span> : null}
    </button>
  );
}

type Engine = { destroy(): void };

/** Whether this browser can decode a stream's video codec (unknown codecs are assumed fine). */
function canDecode(stream: LiveStream): boolean {
  if (!stream.codec || typeof MediaSource === 'undefined') return true;
  try {
    return MediaSource.isTypeSupported(`video/mp4; codecs="${stream.codec}"`);
  } catch {
    return true;
  }
}

/** Streams this browser can decode first (HEVC often isn't), keeping the server's order otherwise. */
function playableFirst(streams: LiveStream[]): LiveStream[] {
  const playable = streams.filter(canDecode);
  return playable.length ? [...playable, ...streams.filter((stream) => !canDecode(stream))] : streams;
}

/** Attach a live stream to the video element: hls.js, mpegts.js or the browser itself. */
async function attachStream(video: HTMLVideoElement, stream: LiveStream, onFatal: () => void): Promise<Engine> {
  const url = new URL(stream.relayUrl, window.location.origin).toString();
  if (stream.format === 'hls') {
    if (video.canPlayType('application/vnd.apple.mpegurl') && !/Android|Chrome/i.test(navigator.userAgent)) {
      video.src = url;
      return { destroy: () => { video.removeAttribute('src'); video.load(); } };
    }
    const { default: Hls } = await import('hls.js');
    const hls = new Hls({ liveSyncDurationCount: 3, maxBufferLength: 30, enableWorker: true });
    let recoveries = 0;
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR && recoveries < 2) {
        recoveries += 1;
        hls.recoverMediaError();
        return;
      }
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && recoveries < 2) {
        recoveries += 1;
        hls.startLoad();
        return;
      }
      onFatal();
    });
    hls.loadSource(url);
    hls.attachMedia(video);
    return { destroy: () => hls.destroy() };
  }
  if (stream.format === 'mpegts') {
    const { default: mpegts } = await import('mpegts.js');
    if (!mpegts.getFeatureList().mseLivePlayback) throw new Error('This browser can’t play this channel’s stream format.');
    const player = mpegts.createPlayer({ type: 'mpegts', isLive: true, url }, {
      enableWorker: true, liveBufferLatencyChasing: true, lazyLoad: false,
    });
    player.on(mpegts.Events.ERROR, () => onFatal());
    player.attachMediaElement(video);
    player.load();
    return { destroy: () => { player.pause(); player.unload(); player.detachMediaElement(); player.destroy(); } };
  }
  video.src = url;
  return { destroy: () => { video.removeAttribute('src'); video.load(); } };
}

function LivePlayer({ profileId, channel, list, onChannel, onClose }: {
  profileId: string;
  channel: LiveChannel;
  list: LiveChannel[];
  onChannel(channel: LiveChannel): void;
  onClose(): void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [resolved, setResolved] = useState<LoadState<LiveResolveResponse>>({ status: 'loading' });
  const [streamIndex, setStreamIndex] = useState(0);
  const [failedStreams, setFailedStreams] = useState<Set<number>>(new Set());
  const [buffering, setBuffering] = useState(true);
  const [paused, setPaused] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [panel, setPanel] = useState<'channels' | 'streams' | null>(null);
  const [attempt, setAttempt] = useState(0);
  const hideTimer = useRef<number | null>(null);
  const index = useMemo(() => list.findIndex((entry) => entry.id === channel.id), [channel.id, list]);
  const failedRef = useRef(failedStreams);
  failedRef.current = failedStreams;

  useEffect(() => {
    let active = true;
    setResolved({ status: 'loading' });
    setStreamIndex(0);
    setFailedStreams(new Set());
    api.liveResolve(profileId, channel.id)
      .then((data) => { if (active) setResolved({ status: 'ready', data }); })
      .catch((error) => { if (active) setResolved({ status: 'error', message: message(error) }); });
    return () => { active = false; };
  }, [channel.id, profileId, attempt]);

  const streams = useMemo(() => (resolved.status === 'ready' ? playableFirst(resolved.data.streams) : []), [resolved]);
  const stream = streams[streamIndex];
  const allFailed = streams.length > 0 && failedStreams.size >= streams.length;

  // When a stream fails, move to the next one the channel offers.
  const failStream = useCallback((failedIndex: number) => {
    setFailedStreams((current) => new Set(current).add(failedIndex));
    setStreamIndex((current) => (current === failedIndex && failedIndex + 1 < streams.length ? failedIndex + 1 : current));
  }, [streams.length]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !stream || failedRef.current.has(streamIndex)) return;
    let engine: Engine | null = null;
    let cancelled = false;
    setBuffering(true);
    const current = streamIndex;
    attachStream(video, stream, () => { if (!cancelled) failStream(current); })
      .then((attached) => {
        if (cancelled) attached.destroy();
        else {
          engine = attached;
          void video.play().catch(() => setPaused(true));
        }
      })
      .catch(() => { if (!cancelled) failStream(current); });
    const onError = () => { if (!cancelled) failStream(current); };
    video.addEventListener('error', onError);
    // Some streams load but never start (an undecodable codec, a stuck ad break): if the picture
    // hasn't moved for 20 seconds while it should be playing, try the channel's next stream.
    let lastTime = -1;
    let lastProgress = Date.now();
    const watchdog = window.setInterval(() => {
      if (cancelled) return;
      if (video.currentTime > lastTime + 0.1) {
        lastTime = video.currentTime;
        lastProgress = Date.now();
        return;
      }
      const userPaused = video.paused && video.readyState >= 2;
      if (userPaused) { lastProgress = Date.now(); return; }
      if (Date.now() - lastProgress > 20000) failStream(current);
    }, 2500);
    return () => {
      cancelled = true;
      window.clearInterval(watchdog);
      video.removeEventListener('error', onError);
      engine?.destroy();
    };
  }, [stream, streamIndex, failStream]);

  const showControls = useCallback(() => {
    setControlsVisible(true);
    if (hideTimer.current) window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setControlsVisible(false), 3000);
  }, []);
  useEffect(() => {
    showControls();
    return () => { if (hideTimer.current) window.clearTimeout(hideTimer.current); };
  }, [showControls]);

  useEffect(() => {
    const onChange = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  useEffect(() => { rootRef.current?.focus(); }, []);

  const step = (by: number) => {
    if (list.length < 2) return;
    const next = list[(index + by + list.length) % list.length];
    if (next) onChannel(next);
  };
  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => {});
    else video.pause();
  };
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void rootRef.current?.requestFullscreen().catch(() => {});
  };
  const onKeyDown = (event: ReactKeyboardEvent) => {
    showControls();
    if (event.key === 'Escape') {
      if (panel) setPanel(null);
      else if (!document.fullscreenElement) onClose();
    } else if (event.key === ' ' || event.key === 'k') {
      event.preventDefault();
      togglePlay();
    } else if (event.key === 'm') setMuted((value) => !value);
    else if (event.key === 'f') toggleFullscreen();
    else if (event.key === 'ArrowUp' || event.key === 'PageUp') { event.preventDefault(); step(-1); }
    else if (event.key === 'ArrowDown' || event.key === 'PageDown') { event.preventDefault(); step(1); }
  };

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = muted;
    video.volume = volume;
  }, [muted, volume]);

  const info = resolved.status === 'ready' ? resolved.data.channel : channel;
  const logo = channel.logo ?? info.logo ?? channel.poster;
  const failure = resolved.status === 'error' ? resolved.message
    : allFailed ? 'This channel isn’t playing right now. Try again, or pick another channel.' : null;

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label={`${channel.name} live`}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onMouseMove={showControls}
      onTouchStart={showControls}
      className={`fixed inset-0 z-[60] bg-black text-white outline-none ${controlsVisible ? '' : 'cursor-none'}`}
    >
      <video
        ref={videoRef}
        className="h-full w-full object-contain"
        playsInline
        autoPlay
        onClick={togglePlay}
        onWaiting={() => setBuffering(true)}
        onPlaying={() => { setBuffering(false); setPaused(false); }}
        onPause={() => setPaused(true)}
      />

      {(buffering || resolved.status === 'loading') && !failure ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <Loader2 className="h-12 w-12 animate-spin text-white/90" aria-label="Loading channel" />
        </div>
      ) : null}

      {failure ? (
        <div className="absolute inset-0 flex items-center justify-center bg-black/80 p-6">
          <div className="max-w-sm text-center">
            <p className="text-lg font-semibold">{failure}</p>
            <div className="mt-4 flex justify-center gap-3">
              <button type="button" onClick={() => setAttempt((value) => value + 1)} className="inline-flex min-h-11 items-center gap-2 rounded bg-white px-4 font-semibold text-black hover:bg-white/85">
                <RotateCcw className="h-4 w-4" aria-hidden="true" /> Try again
              </button>
              {list.length > 1 ? (
                <button type="button" onClick={() => setPanel('channels')} className="min-h-11 rounded border border-white/30 px-4 font-semibold hover:bg-white/10">Channels</button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      <div className={`pointer-events-none absolute inset-0 flex flex-col justify-between transition-opacity duration-300 ${controlsVisible || paused || panel ? 'opacity-100' : 'opacity-0'}`}>
        <div className="pointer-events-auto flex items-center gap-3 bg-gradient-to-b from-black/80 to-transparent p-4">
          <button type="button" onClick={onClose} aria-label="Close live TV" className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-white/15">
            <ArrowLeft className="h-6 w-6" aria-hidden="true" />
          </button>
          {logo ? <img src={logo} alt="" className="h-9 w-14 rounded object-contain" /> : null}
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-2 truncate text-lg font-bold">
              <span className="rounded bg-[#E50914] px-1.5 py-0.5 text-[10px] font-bold tracking-wide">LIVE</span>
              <span className="truncate">{channel.name}</span>
            </p>
            {stream && stream.title !== channel.name ? <p className="truncate text-xs text-[#B3B3B3]">{stream.title}</p> : null}
          </div>
        </div>

        <div className="pointer-events-auto flex flex-wrap items-center gap-2 bg-gradient-to-t from-black/85 to-transparent p-4">
          <IconAction label={paused ? 'Play' : 'Pause'} onClick={togglePlay}>
            {paused ? <Play className="h-6 w-6" aria-hidden="true" /> : <Pause className="h-6 w-6" aria-hidden="true" />}
          </IconAction>
          {list.length > 1 ? (
            <>
              <IconAction label="Previous channel" onClick={() => step(-1)}><ChevronUp className="h-6 w-6" aria-hidden="true" /></IconAction>
              <IconAction label="Next channel" onClick={() => step(1)}><ChevronDown className="h-6 w-6" aria-hidden="true" /></IconAction>
            </>
          ) : null}
          <IconAction label={muted ? 'Unmute' : 'Mute'} onClick={() => setMuted((value) => !value)}>
            {muted || volume === 0 ? <VolumeX className="h-6 w-6" aria-hidden="true" /> : <Volume2 className="h-6 w-6" aria-hidden="true" />}
          </IconAction>
          <input
            type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume} aria-label="Volume"
            onChange={(event) => { setVolume(Number(event.target.value)); setMuted(Number(event.target.value) === 0); }}
            className="hidden w-24 accent-[#E50914] sm:block"
          />
          <div className="flex-1" />
          {list.length > 1 ? (
            <button type="button" onClick={() => setPanel(panel === 'channels' ? null : 'channels')} aria-pressed={panel === 'channels'} className="min-h-11 rounded px-3 text-sm font-semibold hover:bg-white/15">
              Channels
            </button>
          ) : null}
          {streams.length > 1 ? (
            <IconAction label="Streams" onClick={() => setPanel(panel === 'streams' ? null : 'streams')}><Settings2 className="h-6 w-6" aria-hidden="true" /></IconAction>
          ) : null}
          <IconAction label={fullscreen ? 'Exit full screen' : 'Full screen'} onClick={toggleFullscreen}>
            {fullscreen ? <Minimize className="h-6 w-6" aria-hidden="true" /> : <Maximize className="h-6 w-6" aria-hidden="true" />}
          </IconAction>
        </div>
      </div>

      {panel ? (
        <aside className="absolute bottom-20 right-4 top-20 z-10 flex w-80 max-w-[calc(100%-2rem)] flex-col overflow-hidden rounded-lg border border-white/15 bg-[#181818]/95 shadow-2xl backdrop-blur-md">
          <div className="flex items-center justify-between border-b border-white/10 p-3">
            <p className="text-xs font-bold uppercase tracking-wider text-[#B3B3B3]">{panel === 'channels' ? 'Channels' : 'Streams'}</p>
            <button type="button" onClick={() => setPanel(null)} aria-label="Close" className="flex h-9 w-9 items-center justify-center rounded hover:bg-white/10"><X className="h-4 w-4" aria-hidden="true" /></button>
          </div>
          <div className="overflow-y-auto p-2">
            {panel === 'channels' ? list.map((entry) => (
              <button
                key={entry.id}
                type="button"
                aria-current={entry.id === channel.id}
                onClick={() => { onChannel(entry); setPanel(null); }}
                className={`flex min-h-11 w-full items-center gap-3 rounded px-2 text-left text-sm ${entry.id === channel.id ? 'bg-[#E50914]/20 text-white' : 'text-[#E5E5E5] hover:bg-white/10'}`}
              >
                {entry.logo ?? entry.poster ? <img src={entry.logo ?? entry.poster ?? ''} alt="" loading="lazy" className="h-7 w-10 shrink-0 rounded object-contain" /> : <Tv className="h-5 w-10 shrink-0 text-white/40" aria-hidden="true" />}
                <span className="truncate">{entry.name}</span>
              </button>
            )) : streams.map((entry, entryIndex) => (
              <button
                key={entry.id}
                type="button"
                aria-pressed={entryIndex === streamIndex}
                onClick={() => {
                  setFailedStreams((current) => { const next = new Set(current); next.delete(entryIndex); return next; });
                  setStreamIndex(entryIndex);
                  setPanel(null);
                }}
                className={`flex min-h-11 w-full flex-col items-start justify-center rounded px-2 text-left text-sm ${entryIndex === streamIndex ? 'bg-[#E50914]/20' : 'hover:bg-white/10'}`}
              >
                <span className="truncate">{entry.title}</span>
                <span className="text-xs text-[#8C8C8C]">{entry.format === 'hls' ? 'HLS' : entry.format === 'mpegts' ? 'MPEG-TS' : 'Direct'}{failedStreams.has(entryIndex) ? ' · didn’t play' : ''}</span>
              </button>
            ))}
          </div>
        </aside>
      ) : null}
    </div>
  );
}

function IconAction({ label, onClick, children }: { label: string; onClick(): void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label} className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-white/15">
      {children}
    </button>
  );
}
