import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, Check, Download, Library, Play, Plus, Search, X } from 'lucide-react';
import type {
  EpisodeItem,
  LibraryStatus,
  MediaDetails,
  MediaItem,
  SeasonDetails,
  ServerFeatures,
  WatchHistoryItem,
} from '@arrflix/shared';
import { useModalDialog } from '../hooks/useModalDialog';
import { resumePointFor, resumePosition } from '../lib/resume';
import { api, ApiError } from '../lib/api';
import {
  formatTmdbScore,
  formatRuntime,
  formatYear,
  upcomingReleaseLabel,
  tmdbBackdropUrl,
  tmdbPosterUrl,
  tmdbProfileUrl,
} from '../lib/tmdbImages';
import { RibbonBadge } from './BrandMark';
import { TrailerFrame } from './TrailerFrame';

export interface PlayLaunchTarget {
  item: MediaItem;
  details?: MediaDetails | null;
  season?: number;
  episode?: number;
  episodeName?: string;
  resumeSeconds?: number;
  /** Look for an early copy of a title that isn't out yet. */
  searchEarly?: boolean;
}

interface TitleDetailsModalProps {
  item: MediaItem | null;
  profileId: string;
  featured: boolean;
  inMyList: boolean;
  listPending: boolean;
  actionError: { message: string; retry: () => void } | null;
  onDismissError: () => void;
  onClose: () => void;
  onSelectTitle: (item: MediaItem) => void;
  onToggleMyList: (item: MediaItem) => void;
  onPlay: (target: PlayLaunchTarget) => void;
  features: ServerFeatures;
}

type DetailsContentProps = Omit<TitleDetailsModalProps, 'item'> & { item: MediaItem };
type RequestState<T> = { data: T } | { error: true } | { restricted: string } | null;


function DetailsNotice({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm text-[#B3B3B3]">
      <p role="status">{message}</p>
      {retry && (
        <button type="button" onClick={retry} className="min-h-11 rounded border border-white/30 px-3 text-white hover:border-white">Try Again</button>
      )}
    </div>
  );
}

export function TitleDetailsModal({ item, onClose, ...props }: TitleDetailsModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useModalDialog(dialogRef, Boolean(item), onClose);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog?.open) {
      dialog.scrollTop = 0;
      dialog.querySelector<HTMLElement>('#details-modal-title')?.focus({ preventScroll: true });
    }
  }, [item?.id, item?.mediaType, props.profileId]);

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby="details-modal-title"
      className="title-details-dialog w-full overflow-y-auto rounded-lg text-white shadow-2xl"
    >
      {item && (
        <TitleDetailsContent
          key={JSON.stringify([props.profileId, item.mediaType, item.id])}
          {...props}
          item={item}
          onClose={() => dialogRef.current?.close()}
        />
      )}
    </dialog>
  );
}

function TitleDetailsContent({
  item, profileId, featured, inMyList, listPending, actionError, onDismissError,
  onClose, onSelectTitle, onToggleMyList, onPlay, features,
}: DetailsContentProps) {
  const [library, setLibrary] = useState<LibraryStatus | null>(null);
  const [requestState, setRequestState] = useState<{ pending: boolean; message: string | null; failed: boolean }>(
    { pending: false, message: null, failed: false },
  );
  const libraryOnly = !features.debrid && Boolean(features.library);

  useEffect(() => {
    if (!features.library && !features.requests) return;
    let active = true;
    setLibrary(null);
    setRequestState({ pending: false, message: null, failed: false });
    api.getLibraryStatus(item.mediaType, item.id)
      .then((status) => { if (active) setLibrary(status); })
      .catch(() => {});
    return () => { active = false; };
  }, [item.mediaType, item.id, features.library, features.requests]);

  const requestTitle = () => {
    setRequestState({ pending: true, message: null, failed: false });
    api.requestMedia(profileId, { mediaType: item.mediaType, tmdbId: item.id })
      .then((res) => {
        setRequestState({ pending: false, message: res.message, failed: false });
        setLibrary((current) => (current ? { ...current, requested: true } : current));
      })
      .catch((err) => setRequestState({
        pending: false, failed: true, message: err instanceof ApiError ? err.message : 'Could not send the request.',
      }));
  };

  const [detailRequest, setDetailRequest] = useState<RequestState<MediaDetails>>(null);
  const [historyRequest, setHistoryRequest] = useState<RequestState<WatchHistoryItem[]>>(null);
  const [seasonRequest, setSeasonRequest] = useState<{ season: number; result: RequestState<SeasonDetails> } | null>(null);
  const [seasonChoice, setSeasonChoice] = useState<number | null>(null);
  const [detailsAttempt, setDetailsAttempt] = useState(0);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const [seasonAttempt, setSeasonAttempt] = useState(0);
  const details = detailRequest && 'data' in detailRequest ? detailRequest.data : null;
  const restrictedMessage =
    detailRequest && 'restricted' in detailRequest ? detailRequest.restricted : null;
  const history = historyRequest && 'data' in historyRequest ? historyRequest.data : null;
  const historyMap = useMemo(() => new Map(history?.map((entry) =>
    [entry.mediaType === 'tv' ? String(entry.season) + ':' + String(entry.episode) : 'movie', entry],
  )), [history]);
  const seasons = details?.mediaType === 'tv' ? details.seasons : undefined;
  // Where Play resumes: the last episode watched, or the one after it if it was finished.
  const resumePoint = history ? resumePointFor(item.mediaType, history, seasons) : null;
  const latest = resumePoint?.season != null ? { season: resumePoint.season, episode: resumePoint.episode } : undefined;
  const defaultSeason = seasons?.find((season) => season.seasonNumber === latest?.season)
    ?? seasons?.find((season) => season.seasonNumber > 0) ?? seasons?.[0];
  const selectedSeason = seasonChoice ?? defaultSeason?.seasonNumber;
  const currentSeason = seasonRequest?.season === selectedSeason ? seasonRequest?.result : null;
  const episodes = currentSeason && 'data' in currentSeason ? currentSeason.data.episodes : null;

  useEffect(() => {
    let active = true;
    void api.getMediaDetails(item.mediaType, item.id, profileId)
      .then((data) => { if (active) setDetailRequest({ data }); })
      .catch((err) => {
        if (!active) return;
        if (err instanceof ApiError && err.code === 'KIDS_RESTRICTED') {
          setDetailRequest({ restricted: err.message });
        } else {
          setDetailRequest({ error: true });
        }
      });
    return () => { active = false; };
  }, [item.mediaType, item.id, profileId, detailsAttempt]);

  useEffect(() => {
    let active = true;
    void api.getTitleHistory(item.mediaType, item.id, profileId)
      .then(({ items }) => { if (active) setHistoryRequest({ data: items }); })
      .catch((err) => {
        if (!active) return;
        if (err instanceof ApiError && err.code === 'KIDS_RESTRICTED') {
          setHistoryRequest({ data: [] });
        } else {
          setHistoryRequest({ error: true });
        }
      });
    return () => { active = false; };
  }, [item.mediaType, item.id, profileId, historyAttempt]);

  useEffect(() => {
    if (item.mediaType !== 'tv' || selectedSeason === undefined) return;
    let active = true;
    void api.getSeasonDetails(item.id, selectedSeason, profileId)
      .then((data) => { if (active) setSeasonRequest({ season: selectedSeason, result: { data } }); })
      .catch((err) => {
        if (!active) return;
        if (err instanceof ApiError && err.code === 'KIDS_RESTRICTED') {
          setSeasonRequest({ season: selectedSeason, result: { restricted: err.message } });
        } else {
          setSeasonRequest({ season: selectedSeason, result: { error: true } });
        }
      });
    return () => { active = false; };
  }, [item.mediaType, item.id, selectedSeason, profileId, seasonAttempt]);

  const episodeTarget = (episode: EpisodeItem): PlayLaunchTarget => ({
    item,
    details,
    season: episode.seasonNumber,
    episode: episode.episodeNumber,
    episodeName: episode.name,
    resumeSeconds: resumePosition(historyMap.get(String(episode.seasonNumber) + ':' + String(episode.episodeNumber))),
  });

  const primaryEpisode = episodes?.find((episode) =>
    episode.seasonNumber === latest?.season && episode.episodeNumber === latest.episode,
  ) ?? episodes?.[0];
  const target = item.mediaType === 'movie'
    ? { item, details, resumeSeconds: resumePosition(historyMap.get('movie')) }
    : primaryEpisode ? episodeTarget(primaryEpisode) : null;
  const playLabel = target?.resumeSeconds ? 'Resume' : 'Play';
  // Nothing can stream before release; for series, the first episode's air date decides.
  const upcoming = upcomingReleaseLabel(item.mediaType === 'tv' ? (primaryEpisode?.airDate ?? details?.releaseDate ?? item.releaseDate) : (details?.releaseDate ?? item.releaseDate));
  const score = formatTmdbScore(details?.voteAverage ?? item.voteAverage);
  const trailerKey = details?.videos?.[0]?.key ?? null;
  const backdropUrl = tmdbBackdropUrl(details?.backdropPath ?? item.backdropPath);

  return (
    <div>
      <div className="pointer-events-none sticky top-0 z-30 h-0">
        <button type="button" onClick={onClose} aria-label="Close details dialog" className="details-close pointer-events-auto absolute grid size-11 place-items-center rounded-full bg-[#181818]/95 text-white transition hover:bg-[#232323]">
          <X className="size-5" aria-hidden="true" />
        </button>
      </div>

      {/* Header Backdrop / Trailer */}
      <div className="relative bg-[#181818]">
        <div className="relative aspect-video w-full overflow-hidden bg-black">
          {backdropUrl && (
            <img
              src={backdropUrl}
              alt=""
              {...({ fetchpriority: 'low' } as Record<string, string>)}
              className="h-full w-full object-cover"
            />
          )}

          {trailerKey && (
            <TrailerFrame
              key={trailerKey}
              videoKey={trailerKey}
              title={`${item.title} trailer`}
              controlsClassName="right-4 bottom-4 sm:right-10 sm:bottom-8"
            />
          )}

          <div className="pointer-events-none absolute -inset-x-px -bottom-px top-0 z-10 bg-black/20" />
          <div className="scrim-bottom pointer-events-none absolute -inset-x-px -bottom-px z-10 h-3/4 [--scrim-alpha:1] [--scrim-rgb:24_24_24]" />
        </div>

        <div className={`details-heading relative z-10 sm:absolute sm:right-10 sm:bottom-8 sm:left-10 ${trailerKey ? 'sm:pr-14' : ''}`}>
          <div>
            {featured && (
              <div className="mb-2">
                <RibbonBadge />
              </div>
            )}
            <h1
              id="details-modal-title"
              tabIndex={-1}
              className={`text-balance font-black leading-[1.12] tracking-tight text-white drop-shadow ${
                item.title.length > 26
                  ? 'text-xl sm:text-3xl sm:leading-[1.1]'
                  : 'text-2xl sm:text-4xl sm:leading-[1.1]'
              }`}
            >
              {item.title}
            </h1>
            {!restrictedMessage && (
              <div className="mt-4 flex flex-wrap items-center gap-3">
                {upcoming && (
                  <span className="inline-flex min-h-11 items-center gap-2 rounded-md bg-white/90 px-6 text-sm font-bold text-black shadow-sm">
                    <CalendarClock className="h-4 w-4" aria-hidden="true" />
                    {upcoming}
                  </span>
                )}
                {upcoming && (
                  <button
                    type="button"
                    disabled={!historyRequest}
                    // A series that hasn't premiered may have no episode list yet: look for its first episode.
                    onClick={() => onPlay({ ...(target ?? { item, details, season: 1, episode: 1 }), searchEarly: true })}
                    className="inline-flex min-h-11 items-center gap-2 rounded-md bg-white/15 px-4 text-sm font-semibold text-white backdrop-blur transition hover:bg-white/25 disabled:opacity-55"
                  >
                    <Search className="h-4 w-4" aria-hidden="true" />
                    Search for an early copy
                  </button>
                )}
                {!upcoming && (!libraryOnly || library?.inLibrary) && <button
                  type="button"
                  disabled={!historyRequest || !target}
                  onClick={() => { if (target) onPlay(target); }}
                  className="inline-flex min-h-11 items-center gap-2 rounded-md bg-white px-6 text-sm font-bold text-black shadow-sm transition hover:bg-white/90 active:scale-[0.97] disabled:opacity-55"
                >
                  <Play className="h-4 w-4 fill-black" aria-hidden="true" />
                  {primaryEpisode ? `${playLabel} S${primaryEpisode.seasonNumber} · E${primaryEpisode.episodeNumber}` : playLabel}
                </button>}

                {library?.inLibrary && (
                  <span className="inline-flex min-h-11 items-center gap-2 rounded-md border border-white/25 px-3 text-sm font-semibold text-white">
                    <Library className="h-4 w-4" aria-hidden="true" />
                    In your library
                  </span>
                )}
                {library && !library.inLibrary && library.requestable && (
                  <button
                    type="button"
                    onClick={requestTitle}
                    disabled={requestState.pending || library.requested}
                    className="inline-flex min-h-11 items-center gap-2 rounded-md bg-white/15 px-4 text-sm font-semibold text-white backdrop-blur transition hover:bg-white/25 disabled:opacity-70"
                  >
                    {library.requested ? <Check className="h-4 w-4" aria-hidden="true" /> : <Download className="h-4 w-4" aria-hidden="true" />}
                    {library.requested ? 'Requested' : requestState.pending ? 'Requesting…' : 'Request'}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => onToggleMyList(item)}
                  aria-label={inMyList ? 'Remove from My List' : 'Add to My List'}
                  aria-disabled={listPending || undefined}
                  aria-busy={listPending || undefined}
                  className="icon-btn-glass size-11 aria-disabled:opacity-60"
                >
                  {inMyList ? (
                    <Check className="h-5 w-5" strokeWidth={2.2} aria-hidden="true" />
                  ) : (
                    <Plus className="h-5 w-5" strokeWidth={2.2} aria-hidden="true" />
                  )}
                </button>
              </div>
            )}
            {requestState.message && (
              <p role={requestState.failed ? 'alert' : 'status'} className={`mt-3 text-sm ${requestState.failed ? 'text-[#ff8b8f]' : 'text-[#E5E5E5]'}`}>
                {requestState.message}
              </p>
            )}
            {libraryOnly && library && !library.inLibrary && !library.requestable && (
              <p className="mt-3 text-sm text-[#B3B3B3]">This title isn’t in your library.</p>
            )}
          </div>
        </div>
      </div>

      {/* Body Metadata + Cast + Episode Drawer */}
      <div className="details-body relative z-10 -mt-1 space-y-6 bg-[#181818] sm:space-y-8 sm:p-10">
        {actionError && (
          <div className="flex flex-wrap items-center gap-x-4 rounded-md border border-white/15 bg-[#232323] px-4 py-2 text-sm">
            <p role="alert" className="grow">{actionError.message}</p>
            <button type="button" className="min-h-11 px-2 font-semibold" onClick={actionError.retry}>Retry</button>
            <button type="button" className="min-h-11 px-2 text-[#B3B3B3]" onClick={onDismissError}>Dismiss</button>
          </div>
        )}
        <div className="grid gap-6 md:grid-cols-3">
          <div className="space-y-3 md:col-span-2">
            <div className="flex flex-wrap items-center gap-3 text-sm font-semibold">
              {score && <span className="text-[#B9EDC5]">{score}</span>}
              {(details?.releaseDate || item.releaseDate) && <span>{formatYear(details?.releaseDate ?? item.releaseDate)}</span>}
              {details?.contentRating && (
                <span className="border border-white/40 px-1.5 py-0.5 text-xs">
                  {details.contentRating}
                </span>
              )}
              {details?.mediaType === 'movie' && details.runtime && (
                <span className="text-[#B3B3B3]">{formatRuntime(details.runtime)}</span>
              )}
              {details?.mediaType === 'tv' && details.numberOfSeasons && (
                <span className="text-[#B3B3B3]">
                  {details.numberOfSeasons}{' '}
                  {details.numberOfSeasons === 1 ? 'Season' : 'Seasons'}
                </span>
              )}
            </div>

            {details?.tagline && (
              <p className="text-sm italic text-white/75">{details.tagline}</p>
            )}

            <p className="text-sm leading-relaxed text-[#E5E5E5] sm:text-base">
              {details?.overview || item.overview || 'No synopsis available.'}
            </p>
          </div>

          <div className="space-y-3 text-xs leading-relaxed text-[#B3B3B3] sm:text-sm">
            {details && details.cast.length > 0 && (
              <p>
                <span className="text-white/60">Cast: </span>
                <span className="text-white/90">
                  {details.cast
                    .slice(0, 6)
                    .map((c) => c.name)
                    .join(', ')}
                </span>
              </p>
            )}
            {details && details.genres.length > 0 && (
              <p>
                <span className="text-white/60">Genres: </span>
                <span className="text-white/90">
                  {details.genres.map((g) => g.name).join(', ')}
                </span>
              </p>
            )}
          </div>
        </div>

        {!detailRequest && <DetailsNotice message="Loading details…" />}
        {detailRequest && 'restricted' in detailRequest && (
          <DetailsNotice message={detailRequest.restricted} />
        )}
        {detailRequest && 'error' in detailRequest && (
          <DetailsNotice message="Title details couldn’t load." retry={() => { setDetailRequest(null); setDetailsAttempt((attempt) => attempt + 1); }} />
        )}
        {historyRequest && 'error' in historyRequest && !restrictedMessage && (
          <DetailsNotice message="Watch progress couldn’t load." retry={() => { setHistoryRequest(null); setHistoryAttempt((attempt) => attempt + 1); }} />
        )}

        {/* Episode Drawer & Season Selector */}
        {details?.mediaType === 'tv' && (
          <section aria-label="Episodes" className="border-t border-white/10 pt-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <h2 className="text-xl font-bold text-white">Episodes</h2>
              {seasons && seasons.length > 0 && <div className="min-w-0 max-w-full">
                <label htmlFor="season-selector" className="visually-hidden">
                  Select Season
                </label>
                <select
                  id="season-selector"
                  value={selectedSeason}
                  onChange={(event) => {
                    setSeasonChoice(Number(event.currentTarget.value));
                    setSeasonRequest(null);
                  }}
                  className="season-selector min-h-11 max-w-full rounded border border-white/35 bg-[#232323] px-4 py-2 text-base font-semibold text-white focus:border-white sm:text-sm"
                >
                  {seasons.map((s) => (
                    <option key={s.id} value={s.seasonNumber}>
                      {s.name} ({s.episodeCount} Episodes)
                    </option>
                  ))}
                </select>
              </div>}
            </div>

            {selectedSeason === undefined || episodes?.length === 0 ? (
              <div className="mt-4"><DetailsNotice message="No episodes are listed for this selection." /></div>
            ) : currentSeason && 'restricted' in currentSeason ? (
              <div className="mt-4"><DetailsNotice message={currentSeason.restricted} /></div>
            ) : currentSeason && 'error' in currentSeason ? (
              <div className="mt-4"><DetailsNotice message="This season couldn’t load." retry={() => { setSeasonRequest(null); setSeasonAttempt((attempt) => attempt + 1); }} /></div>
            ) : !episodes ? (
              <div className="mt-4"><DetailsNotice message="Loading episodes…" /></div>
            ) : (
              <ul className="mt-4 divide-y divide-white/10">
                {episodes.map((ep) => {
                  const saved = historyMap.get(`${ep.seasonNumber}:${ep.episodeNumber}`);
                  const pct =
                    saved && saved.durationSeconds > 0
                      ? Math.min(
                          100,
                          Math.round((saved.progressSeconds / saved.durationSeconds) * 100),
                        )
                      : 0;
                  const stillUrl = tmdbBackdropUrl(ep.stillPath, 'w780');

                  return (
                    <li key={ep.id}>
                      <button
                        type="button"
                        disabled={!historyRequest || Boolean(upcomingReleaseLabel(ep.airDate))}
                        title={upcomingReleaseLabel(ep.airDate)?.replace('Coming', 'Airs') ?? undefined}
                        onClick={() => onPlay(episodeTarget(ep))}
                        className="group flex w-full items-center gap-3 rounded-md py-3 text-left transition hover:bg-white/5 disabled:opacity-75 sm:gap-4 sm:px-3"
                      >
                        <span className="hidden w-6 shrink-0 text-center text-lg font-bold text-[#B3B3B3] sm:inline">
                          {ep.episodeNumber}
                        </span>

                        <div className="relative aspect-video w-[min(34%,7rem)] shrink-0 overflow-hidden rounded bg-[#232323] sm:w-40">
                          {stillUrl ? (
                            <img
                              src={stillUrl}
                              alt=""
                              loading="lazy"
                              className="h-full w-full object-cover transition group-hover:brightness-75"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center text-xs text-[#B3B3B3]">
                              Episode {ep.episodeNumber}
                            </div>
                          )}
                          <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center opacity-0 transition group-hover:opacity-100 group-focus-visible:opacity-100">
                            <span className="flex h-10 w-10 items-center justify-center rounded-full border border-white bg-black/70 text-white">
                              <Play className="h-4 w-4 fill-white" aria-hidden="true" />
                            </span>
                          </span>
                          {pct > 0 && (
                            <>
                              <span className="sr-only">{pct}% watched.</span>
                              <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-1 bg-white/25">
                                <span className="block h-full bg-[#E50914]" style={{ width: `${pct}%` }} />
                              </span>
                            </>
                          )}
                        </div>

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <p className="truncate text-sm font-bold text-white sm:text-base">
                              <span className="mr-1.5 text-[#B3B3B3] sm:hidden">
                                {ep.episodeNumber}.
                              </span>
                              {ep.name}
                            </p>
                            {ep.runtime && (
                              <span className="shrink-0 text-xs text-[#B3B3B3]">
                                {ep.runtime}m
                              </span>
                            )}
                          </div>
                          <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-[#B3B3B3] sm:text-sm">
                            {ep.overview || 'No episode description available.'}
                          </p>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        {/* Cast Strip */}
        {details && details.cast.length > 0 && (
          <section aria-label="Cast" className="border-t border-white/10 pt-6">
            <h2 className="mb-3 text-lg font-bold text-white">Cast</h2>
            <div className="flex gap-3 overflow-x-auto pb-2">
              {details.cast.slice(0, 10).map((person) => {
                const photo = tmdbProfileUrl(person.profilePath);
                return (
                  <div key={person.id} className="w-24 shrink-0 text-center">
                    <div className="mx-auto h-20 w-20 overflow-hidden rounded-full bg-[#232323]">
                      {photo ? (
                        <img
                          src={photo}
                          alt={person.name}
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center text-sm font-bold text-white/50">
                          {person.name.charAt(0)}
                        </div>
                      )}
                    </div>
                    <p className="mt-2 truncate text-xs font-semibold text-white">
                      {person.name}
                    </p>
                    <p className="truncate text-[11px] text-[#B3B3B3]">{person.character}</p>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Recommendations */}
        {details && details.recommendations.length > 0 && (
          <section aria-label="More Like This" className="border-t border-white/10 pt-6">
            <h2 className="mb-3 text-lg font-bold text-white">More Like This</h2>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
              {details.recommendations.slice(0, 8).map((rec) => {
                const poster = tmdbPosterUrl(rec.posterPath, 'w342');
                return (
                  <button
                    key={`${rec.mediaType}:${rec.id}`}
                    type="button"
                    onClick={() => onSelectTitle(rec)}
                    className="group overflow-hidden rounded bg-[#232323] text-left transition hover:ring-1 hover:ring-white/50"
                  >
                    <div className="aspect-[2/3] w-full bg-[#141414]">
                      {poster ? (
                        <img
                          src={poster}
                          alt={rec.title}
                          loading="lazy"
                          className="h-full w-full object-cover transition group-hover:scale-105"
                        />
                      ) : (
                        <div className="flex h-full items-center justify-center p-2 text-center text-xs">
                          {rec.title}
                        </div>
                      )}
                    </div>
                    <p className="truncate px-2.5 py-2 text-xs font-semibold text-white">
                      {rec.title}
                    </p>
                  </button>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
