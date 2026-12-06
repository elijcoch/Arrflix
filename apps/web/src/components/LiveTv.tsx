import {
  type LiveChannel, type LiveLanguage, type LiveMinQuality, type LiveResolveResponse,
  type LiveStream, type PlaybackPreferences, type Profile,
  LIVE_COUNTRIES,
} from '@arrflix/shared';
import {
  ArrowLeft, ChevronDown, ChevronUp, Loader2, Maximize, Minimize, Pause, Play, Radio, RotateCcw,
  Search, Settings2, SlidersHorizontal, Tv, Volume2, VolumeX, X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useDynamicRangeCompression, webAudioHandlesNativeHls } from '../lib/audioCompression';
import { api, ApiError } from '../lib/api';
import { LiveGuide } from './LiveGuide';

type LoadState<T> = { status: 'loading' } | { status: 'ready'; data: T } | { status: 'error'; message: string };

function message(error: unknown) {
  return error instanceof ApiError ? error.message : 'Live TV couldn’t load. Try again.';
}

export function LiveTvPage({ profile, onProfileSaved }: { profile: Profile; onProfileSaved(profile: Profile): void }) {
  const prefs = profile.preferences;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [playing, setPlaying] = useState<{ channel: LiveChannel; list: LiveChannel[] } | null>(null);
  const guideKey = JSON.stringify([profile.id, prefs.liveLanguage, prefs.liveMinQuality, prefs.liveHiddenGenres, prefs.liveCountry, prefs.liveIncludeInternational, prefs.liveLocation]);

  return (
    <main id="main-content" tabIndex={-1} className="catalog-container page-top flex h-dvh min-h-[25rem] flex-col pb-[calc(4rem+var(--safe-bottom))] md:pb-4">
      <div className="mb-3 flex shrink-0 items-center justify-between gap-3 md:mb-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-[#E50914]/15 text-[#FF5C66]">
            <Radio className="size-5" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h1 className="text-xl font-bold text-white md:text-2xl">Live TV</h1>
            <p className="truncate text-xs text-[#B3B3B3]">{LIVE_COUNTRIES[prefs.liveCountry]} · {prefs.liveMinQuality === 'any' ? 'Any quality' : `${prefs.liveMinQuality}+`}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          aria-label="Live TV settings"
          title="Live TV settings"
          className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-xl border border-white/15 bg-[#1C1C1C] px-3 text-sm font-semibold text-[#E5E5E5] hover:border-white/50 hover:text-white"
        >
          <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
          <span>Settings</span>
        </button>
      </div>

      <LiveGuide key={guideKey} profileId={profile.id} onPlay={(channel, list) => setPlaying({ channel, list })} />

      {settingsOpen ? (
        <LiveSettingsDialog profile={profile} onClose={() => setSettingsOpen(false)} onSaved={onProfileSaved} />
      ) : null}

      {playing ? (
        <LivePlayer
          profileId={profile.id}
          channel={playing.channel}
          list={playing.list}
          onChannel={(channel) => setPlaying((current) => (current ? { ...current, channel } : current))}
          onClose={() => setPlaying(null)}
          compressAudio={prefs.dynamicRangeCompression}
        />
      ) : null}
    </main>
  );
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
function LiveSettingsDialog({ profile, onClose, onSaved }: {
  profile: Profile; onClose(): void; onSaved(profile: Profile): void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [genres, setGenres] = useState<string[]>([]);
  const [draft, setDraft] = useState<Pick<PlaybackPreferences, 'liveLanguage' | 'liveMinQuality' | 'liveHiddenGenres' | 'liveCountry' | 'liveIncludeInternational' | 'liveLocation'>>({
    liveCountry: profile.preferences.liveCountry,
    liveIncludeInternational: profile.preferences.liveIncludeInternational,
    liveLocation: profile.preferences.liveLocation,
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
  useEffect(() => {
    const controller = new AbortController();
    void api.liveHome(profile.id, controller.signal)
      .then(({ genres }) => { if (!controller.signal.aborted) setGenres(genres); })
      .catch(() => {});
    return () => controller.abort();
  }, [profile.id]);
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
  const location = draft.liveLocation ?? { city: '', region: '', postalCode: '' };
  const setLocation = (field: keyof typeof location, value: string) => setDraft((current) => {
    const next = { ...(current.liveLocation ?? { city: '', region: '', postalCode: '' }), [field]: value };
    return { ...current, liveLocation: next.city.trim() || next.region.trim() || next.postalCode.trim() ? next : null };
  });
  const regionLabel = draft.liveCountry === 'us' ? 'State or territory' : draft.liveCountry === 'ca' ? 'Province or territory' : 'Region';
  const postalLabel = draft.liveCountry === 'us' ? 'ZIP code' : 'Postal code';
  const field = 'min-h-11 w-full rounded-md border border-white/15 bg-black/40 px-3 text-sm text-white placeholder:text-[#6E6E6E] focus:border-white focus:outline-none';
  const segment = (active: boolean) => `min-h-10 flex-1 rounded px-3 text-sm font-semibold transition ${active ? 'bg-white text-black' : 'text-[#E5E5E5] hover:bg-white/10'}`;
  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      aria-labelledby="live-settings-title"
      className="m-auto max-h-[calc(100dvh-2rem-var(--safe-top)-var(--safe-bottom))] w-[min(94vw,34rem)] overflow-hidden rounded-2xl border border-white/15 bg-[#181818] p-0 text-white shadow-2xl backdrop:bg-black/70 open:flex open:flex-col"
    >
      <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-2 sm:px-5">
        <h2 id="live-settings-title" className="text-lg font-bold">Live TV settings</h2>
        <button type="button" onClick={() => dialogRef.current?.close()} aria-label="Close" className="rounded p-2 text-[#B3B3B3] hover:bg-white/10 hover:text-white"><X className="h-5 w-5" aria-hidden="true" /></button>
      </div>
      <div className="min-h-0 space-y-5 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
        <fieldset>
          <legend className="mb-2 text-sm font-semibold">Country</legend>
          <select
            value={draft.liveCountry}
            onChange={(event) => setDraft((current) => ({ ...current, liveCountry: event.target.value }))}
            aria-label="Country"
            className="min-h-11 w-full rounded-md border border-white/15 bg-black/40 px-3 text-sm text-white focus:border-white focus:outline-none"
          >
            {Object.entries(LIVE_COUNTRIES).map(([code, name]) => <option key={code} value={code}>{name}</option>)}
          </select>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <input value={location.city} onChange={(event) => setLocation('city', event.target.value)} placeholder="City" aria-label="City" autoComplete="address-level2" maxLength={60} className={`${field} col-span-2`} />
            <input value={location.region} onChange={(event) => setLocation('region', event.target.value)} placeholder={regionLabel} aria-label={regionLabel} autoComplete="address-level1" maxLength={60} className={field} />
            <input value={location.postalCode} onChange={(event) => setLocation('postalCode', event.target.value)} placeholder={postalLabel} aria-label={postalLabel} autoComplete="postal-code" maxLength={12} className={field} />
          </div>
          <p className="mt-2 text-xs text-[#8C8C8C]">Optional. Your area’s local stations show first, marked Local, even without guide listings or below your minimum quality. Any one field is enough.</p>
          <label className="mt-3 flex items-start gap-3 text-sm text-white">
            <input
              type="checkbox"
              checked={draft.liveIncludeInternational}
              onChange={(event) => setDraft((current) => ({ ...current, liveIncludeInternational: event.target.checked }))}
              className="mt-0.5 h-5 w-5 accent-[#E50914]"
            />
            <span>Include international news<span className="block text-xs text-[#8C8C8C]">Other countries’ news channels the lineup carries, such as CBC News or BBC News in the US.</span></span>
          </label>
        </fieldset>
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
          <p className="mt-2 text-xs text-[#8C8C8C]">{QUALITY_OPTIONS.find((option) => option.value === draft.liveMinQuality)?.hint}. The guide shows channels with an available stream that meets your minimum.</p>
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
      </div>
      {error ? <p role="alert" className="shrink-0 px-4 pt-2 text-sm text-[#FFA970] sm:px-5">{error}</p> : null}
      <div className="flex shrink-0 justify-end gap-2 border-t border-white/10 px-4 py-3 sm:px-5">
        <button type="button" onClick={() => dialogRef.current?.close()} className="min-h-11 rounded px-4 text-sm font-semibold text-[#E5E5E5] hover:bg-white/10">Cancel</button>
        <button type="button" onClick={save} disabled={saving} className="min-h-11 rounded bg-white px-5 text-sm font-semibold text-black hover:bg-white/85 disabled:opacity-60">{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </dialog>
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
async function attachStream(video: HTMLVideoElement, stream: LiveStream, signal: AbortSignal, onFatal: () => void): Promise<Engine> {
  const target = new URL(stream.relayUrl, window.location.origin);
  if (target.origin !== window.location.origin || !target.pathname.startsWith('/api/live/relay/')) throw new Error('Invalid live stream link.');
  const url = target.toString();
  if (stream.format === 'hls') {
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url;
      return { destroy: () => { video.removeAttribute('src'); video.load(); } };
    }
    const { default: Hls } = await import('hls.js');
    signal.throwIfAborted();
    if (!Hls.isSupported()) throw new Error('This browser can’t play HLS.');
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
    signal.throwIfAborted();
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

function LivePlayer({ profileId, channel, list, onChannel, onClose, compressAudio }: {
  profileId: string;
  compressAudio: boolean;
  channel: LiveChannel;
  list: LiveChannel[];
  onChannel(channel: LiveChannel): void;
  onClose(): void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // Live streams come through Arrflix's relay, so Web Audio can process them (not Safari's native HLS).
  useDynamicRangeCompression(videoRef, compressAudio, webAudioHandlesNativeHls());
  const [resolved, setResolved] = useState<LoadState<LiveResolveResponse>>({ status: 'loading' });
  const [selection, setSelection] = useState({ index: 0, revision: 0, failed: new Set<number>() });
  const { index: streamIndex, revision, failed: failedStreams } = selection;
  const [buffering, setBuffering] = useState(true);
  const [paused, setPaused] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [panel, setPanel] = useState<'channels' | 'streams' | null>(null);
  const [channelQuery, setChannelQuery] = useState('');
  const [attempt, setAttempt] = useState(0);
  const hideTimer = useRef<number | null>(null);
  const index = useMemo(() => list.findIndex((entry) => entry.id === channel.id), [channel.id, list]);
  const visibleChannels = useMemo(() => {
    const search = channelQuery.trim().toLowerCase();
    return search ? list.filter(({ name }) => name.toLowerCase().includes(search)) : list;
  }, [channelQuery, list]);
  const closePanel = () => { setPanel(null); setChannelQuery(''); };
  useEffect(() => {
    const controller = new AbortController();
    setResolved({ status: 'loading' });
    setSelection((current) => ({ index: 0, revision: current.revision + 1, failed: new Set() }));
    api.liveResolve(profileId, channel.id, controller.signal)
      .then((data) => { if (!controller.signal.aborted) setResolved({ status: 'ready', data }); })
      .catch((error) => { if (!controller.signal.aborted) setResolved({ status: 'error', message: message(error) }); });
    return () => controller.abort();
  }, [channel.id, profileId, attempt]);

  const streams = useMemo(() => (resolved.status === 'ready' && resolved.data.channel.id === channel.id ? playableFirst(resolved.data.streams) : []), [channel.id, resolved]);
  const stream = streams[streamIndex];
  const allFailed = resolved.status === 'ready' && resolved.data.channel.id === channel.id && !stream;

  const failStream = useCallback(() => {
    setSelection((current) => {
      if (current.revision !== revision) return current;
      const failed = new Set(current.failed).add(current.index);
      const next = streams.findIndex((_, candidate) => !failed.has(candidate));
      return { index: next, revision: current.revision + 1, failed };
    });
  }, [revision, streams]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !stream) return;
    const controller = new AbortController();
    const { signal } = controller;
    let engine: Engine | null = null;
    let autoplayBlocked = false;
    let hasPlayed = false;
    setBuffering(true);
    const onError = () => { if (!signal.aborted) failStream(); };
    const onPlaying = () => { hasPlayed = true; autoplayBlocked = false; };
    attachStream(video, stream, signal, onError)
      .then((attached) => {
        if (signal.aborted) attached.destroy();
        else {
          engine = attached;
          void video.play().catch((failure: unknown) => {
            if (signal.aborted) return;
            if (failure instanceof DOMException && failure.name === 'NotAllowedError') {
              autoplayBlocked = true;
              setPaused(true);
              setBuffering(false);
            } else if (!(failure instanceof DOMException && failure.name === 'AbortError')) onError();
          });
        }
      })
      .catch(onError);
    video.addEventListener('error', onError);
    video.addEventListener('ended', onError);
    video.addEventListener('playing', onPlaying);
    // Some streams load but never start (an undecodable codec, a stuck ad break): if the picture
    // hasn't moved for 20 seconds while it should be playing, try the channel's next stream.
    let lastTime = -1;
    let lastProgress = Date.now();
    const watchdog = window.setInterval(() => {
      if (signal.aborted) return;
      if (Math.abs(video.currentTime - lastTime) > 0.1) {
        lastTime = video.currentTime;
        lastProgress = Date.now();
        return;
      }
      if (autoplayBlocked || (hasPlayed && video.paused && video.readyState >= 2)) { lastProgress = Date.now(); return; }
      if (Date.now() - lastProgress > 20000) onError();
    }, 2500);
    return () => {
      controller.abort();
      window.clearInterval(watchdog);
      video.removeEventListener('error', onError);
      video.removeEventListener('ended', onError);
      video.removeEventListener('playing', onPlaying);
      engine?.destroy();
    };
  }, [stream, failStream]);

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
      if (panel) closePanel();
      else if (!document.fullscreenElement) onClose();
      return;
    }
    if (event.target instanceof HTMLInputElement) return;
    if (event.key === ' ' || event.key === 'k') {
      if (event.key === ' ' && event.target instanceof HTMLElement && event.target.closest('button, input')) return;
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
      onFocusCapture={showControls}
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
            <div className="mt-4 flex flex-wrap justify-center gap-3">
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

      <div className={`pointer-events-none absolute inset-0 flex flex-col justify-between transition-opacity duration-300 has-[:focus-visible]:opacity-100 ${controlsVisible || paused || panel || failure ? 'opacity-100' : 'opacity-0'}`}>
        <div className="scrim-top pointer-events-auto flex items-center gap-2 pl-[max(.5rem,var(--safe-left))] pr-[max(.5rem,var(--safe-right))] pt-[max(.5rem,var(--safe-top))] pb-10 sm:gap-3 sm:pb-14">
          <button type="button" onClick={onClose} aria-label="Close live TV" className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-white/15">
            <ArrowLeft className="h-6 w-6" aria-hidden="true" />
          </button>
          {logo ? <img src={logo} alt="" className="h-8 w-10 shrink-0 rounded object-contain sm:h-9 sm:w-14" /> : null}
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-2 truncate text-lg font-bold">
              <span className="rounded bg-[#E50914] px-1.5 py-0.5 text-[10px] font-bold tracking-wide">LIVE</span>
              <span className="truncate">{channel.name}</span>
            </p>
            {stream && stream.title !== channel.name ? <p className="truncate text-xs text-[#B3B3B3]">{stream.title}</p> : null}
          </div>
        </div>

        <div className="scrim-bottom pointer-events-auto flex flex-wrap items-center gap-0.5 pl-[max(.5rem,var(--safe-left))] pr-[max(.5rem,var(--safe-right))] pt-10 pb-[max(.5rem,var(--safe-bottom))] sm:gap-2 sm:pt-14">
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
            <button type="button" onClick={() => panel === 'channels' ? closePanel() : setPanel('channels')} aria-label="Channels" aria-pressed={panel === 'channels'} className="inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded px-2 text-sm font-semibold hover:bg-white/15">
              <Tv className="size-5" aria-hidden="true" /><span className="hidden sm:inline">Channels</span>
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
        <aside aria-label={panel === 'channels' ? 'Channels' : 'Streams'} className="absolute right-[max(.5rem,var(--safe-right))] bottom-[calc(3.75rem+var(--safe-bottom))] z-10 flex max-h-[min(32rem,calc(100%-8rem))] w-88 max-w-[calc(100%-1rem-var(--safe-left)-var(--safe-right))] flex-col overflow-hidden rounded-xl border border-white/15 bg-[#181818]/95 shadow-2xl backdrop-blur-md">
          <div className="flex items-center justify-between border-b border-white/10 p-3">
            <p className="text-xs font-bold uppercase tracking-wider text-[#B3B3B3]">{panel === 'channels' ? 'Channels' : 'Streams'}</p>
            <button type="button" onClick={closePanel} aria-label="Close panel" className="flex size-11 items-center justify-center rounded-lg hover:bg-white/10"><X className="size-4" aria-hidden="true" /></button>
          </div>
          {panel === 'channels' && list.length > 6 ? (
            <label className="mx-3 mt-2 flex shrink-0 items-center gap-2 rounded-lg border border-white/15 px-3 focus-within:border-white/60">
              <Search className="size-4 shrink-0 text-[#B3B3B3]" aria-hidden="true" />
              <input type="search" value={channelQuery} onChange={(event) => setChannelQuery(event.target.value)} aria-label="Find a channel" placeholder="Find a channel" className="min-h-11 min-w-0 flex-1 bg-transparent outline-none" />
            </label>
          ) : null}
          <div className="overflow-y-auto p-2">
            {panel === 'channels' && !visibleChannels.length ? <p className="p-3 text-sm text-[#B3B3B3]">No matching channels.</p> : null}
            {panel === 'channels' ? visibleChannels.map((entry) => (
              <button
                key={entry.id}
                type="button"
                aria-current={entry.id === channel.id}
                onClick={() => { onChannel(entry); closePanel(); }}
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
                  setSelection((current) => {
                    if (current.index === entryIndex) return current;
                    const failed = new Set(current.failed);
                    failed.delete(entryIndex);
                    return { index: entryIndex, revision: current.revision + 1, failed };
                  });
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
