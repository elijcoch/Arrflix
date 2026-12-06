import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CATALOG_REFRESH_INTERVAL_MS,
  type AuthSession,
  type CatalogResponse,
  type MediaDetails,
  type MediaItem,
  type MyListItem,
  type Profile,
  type WatchHistoryItem,
} from '@arrflix/shared';
import { SplashBackdrop, WordmarkLogo } from './components/BrandMark';
import { HeroBillboard, HeroSkeleton } from './components/HeroBillboard';
import { InviteGate } from './components/InviteGate';
import { MediaCard } from './components/MediaCard';
import { ContinueWatchingRow, MediaRow, MediaRowSkeleton } from './components/MediaRow';
import { Navbar, type NavTab } from './components/Navbar';
import { ProfileGate } from './components/ProfileGate';
import { LinkDeviceDialog } from './components/LinkDeviceDialog';
import { PlaybackSettingsDialog } from './components/PlaybackSettingsDialog';
import { SignInGate } from './components/SignInGate';
import { ProfilePinDialog } from './components/ProfilePinDialog';
import { OpeningIntro, ProfileTransition } from './components/SplashScreens';
import { TitleDetailsModal, type PlayLaunchTarget } from './components/TitleDetailsModal';
import { api, ApiError, PROFILE_RELOCK_EVENT, profileUnlockExpiresAt, setProfileUnlock } from './lib/api';
import { resumePointFor } from './lib/resume';

const AdminDashboard = lazy(() =>
  import('./components/AdminDashboard').then((m) => ({ default: m.AdminDashboard })),
);
const LiveTvPage = lazy(() =>
  import('./components/LiveTv').then((m) => ({ default: m.LiveTvPage })),
);
const loadVideoPlayer = () => import('./components/VideoPlayer');
const VideoPlayer = lazy(() => loadVideoPlayer().then((m) => ({ default: m.VideoPlayer })));

/**
 * The player chunk (hls.js included) is the largest in the app. Fetch it while the browser is idle
 * after the catalog loads, so pressing Play doesn't wait on a ~200 kB download. Skipped on data-saver.
 */
function prefetchVideoPlayer() {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (connection?.saveData) return;
  const run = () => { void loadVideoPlayer().catch(() => {}); };
  if ('requestIdleCallback' in window) window.requestIdleCallback(run, { timeout: 5000 });
  else globalThis.setTimeout(run, 2500);
}

const OPENING_PLAYED_KEY = 'arrflix_opening_played';
const ACTIVE_PROFILE_KEY = 'arrflix_active_profile_id';
const MEDIA_GRID_CLASSES =
  'grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 min-[1800px]:grid-cols-8 min-[2400px]:grid-cols-10';
const HERO_SHELF_OVERLAP = '-mt-[min(2.5rem,5svh)] sm:-mt-[min(4rem,7svh)]';

type RequestResult<T> = { key: string; data: T } | { key: string; error: true };
type ProfileDataStatus = 'loading' | 'ready' | 'error';

interface ActionError {
  message: string;
  retry: () => void;
}

function isAdminPath() {
  return /^\/admin\/?$/.test(window.location.pathname);
}

function myListToMediaItem(item: MyListItem): MediaItem {
  return {
    id: item.tmdbId,
    mediaType: item.mediaType,
    title: item.title || `Title #${item.tmdbId}`,
    overview: '',
    posterPath: item.posterPath ?? null,
    backdropPath: item.backdropPath ?? null,
    releaseDate: item.releaseDate ?? null,
    voteAverage: item.voteAverage ?? 0,
    genreIds: [],
    originalLanguage: 'en',
  };
}

function ResourceNotice({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="rounded-lg bg-[#181818] p-5 text-sm text-[#B3B3B3]">
      <p role="status">{message}</p>
      {onRetry && (
        <button type="button" onClick={onRetry} className="mt-3 min-h-11 rounded bg-white px-4 font-semibold text-black hover:bg-white/85">
          Try Again
        </button>
      )}
    </div>
  );
}

export function App() {
  const [showOpening, setShowOpening] = useState<boolean>(
    () => typeof window !== 'undefined' && !window.sessionStorage.getItem(OPENING_PLAYED_KEY),
  );
  const completeOpening = useCallback(() => {
    window.sessionStorage.setItem(OPENING_PLAYED_KEY, '1');
    setShowOpening(false);
  }, []);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [authStatus, setAuthStatus] = useState<
    'loading' | 'ready' | 'signed_out' | 'invite_required' | 'revoked' | 'error'
  >('loading');
  const [authDetails, setAuthDetails] = useState<{ email?: string; message?: string }>({});

  const [activeProfile, setActiveProfile] = useState<Profile | null>(null);
  const currentProfileId = useRef<string | null>(null);
  const [transitioningProfile, setTransitioningProfile] = useState<{ profile: Profile; unlockToken: string | null } | null>(null);
  const [lockedProfile, setLockedProfile] = useState<Profile | null>(null);
  // Set when the active profile's PIN unlock ran out: re-entering the PIN resumes in place.
  const [relockedProfile, setRelockedProfile] = useState<Profile | null>(null);
  const [unlockExpiresAt, setUnlockExpiresAt] = useState<number | null>(null);
  const [playbackSettingsOpen, setPlaybackSettingsOpen] = useState(false);
  const [linkDeviceOpen, setLinkDeviceOpen] = useState(false);
  const [manageProfilesOnOpen, setManageProfilesOnOpen] = useState(false);

  const [requestedTab, setRequestedTab] = useState<NavTab>(() => isAdminPath() ? 'admin' : 'home');
  const canManage = session?.user.role === 'admin' && activeProfile?.is_admin_profile === true;
  // Live TV shows once the server has a live TV addon (and never on Kids profiles).
  const [liveAvailable, setLiveAvailable] = useState(false);
  const activeTab = (requestedTab === 'admin' && !canManage) || (requestedTab === 'live' && !liveAvailable) ? 'home' : requestedTab;

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResult, setSearchResult] = useState<RequestResult<MediaItem[]> | null>(null);
  const [searchAttempt, setSearchAttempt] = useState(0);

  const [catalogResult, setCatalogResult] = useState<RequestResult<CatalogResponse> | null>(null);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const navFocusPending = useRef(false);
  const [continueWatching, setContinueWatching] = useState<WatchHistoryItem[]>([]);
  const [myList, setMyList] = useState<MyListItem[]>([]);
  const [historyStatus, setHistoryStatus] = useState<ProfileDataStatus>('loading');
  const [listStatus, setListStatus] = useState<ProfileDataStatus>('loading');
  const historyRead = useRef(0);
  const listRead = useRef(0);
  const pendingActions = useRef(new Set<string>());
  const [pendingItems, setPendingItems] = useState<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = useState<ActionError | null>(null);

  const [detailsItem, setDetailsItem] = useState<MediaItem | null>(null);
  const [playerTarget, setPlayerTarget] = useState<PlayLaunchTarget | null>(null);
  const detailOpener = useRef<HTMLElement | null>(null);
  const playerOpener = useRef<HTMLElement | null>(null);
  const catalogShellRef = useRef<HTMLDivElement>(null);
  const playerOpen = playerTarget !== null;
  const profileId = activeProfile?.id;
  // Once someone is browsing, warm up the player in the background.
  useEffect(() => { if (profileId) prefetchVideoPlayer(); }, [profileId]);
  useEffect(() => {
    if (!profileId) return;
    let active = true;
    api.liveStatus(profileId)
      .then(({ available }) => { if (active) setLiveAvailable(available); })
      .catch(() => { if (active) setLiveAvailable(false); });
    return () => { active = false; };
  }, [profileId, activeTab === 'admin']);
  const searchTerm = searchQuery.trim();
  const searchKey = JSON.stringify([profileId, searchTerm, searchAttempt]);
  const catalogKey = JSON.stringify([profileId, activeTab, catalogAttempt]);
  const currentSearch = searchResult?.key === searchKey ? searchResult : null;
  const currentCatalog = catalogResult?.key === catalogKey ? catalogResult : null;
  const catalog = currentCatalog && 'data' in currentCatalog ? currentCatalog.data : null;

  useLayoutEffect(() => {
    if (catalogShellRef.current) catalogShellRef.current.inert = playerOpen;
  }, [playerOpen]);

  const isSearching = Boolean(searchTerm);
  useEffect(() => {
    if (isSearching) window.scrollTo({ top: 0, behavior: 'instant' });
  }, [isSearching]);

  const urlInviteToken = useMemo(() => {
    if (typeof window === 'undefined') return '';
    return new URLSearchParams(window.location.search).get('invite') || '';
  }, []);

  const bootstrapSession = useCallback(async () => {
    setAuthStatus('loading');
    try {
      const s = await api.getSession();
      setSession(s);
      setAuthStatus('ready');

      const savedProfileId = window.sessionStorage.getItem(ACTIVE_PROFILE_KEY);
      if (savedProfileId) {
        const matched = s.profiles.find((p) => p.id === savedProfileId);
        if (matched && !matched.has_pin) {
          currentProfileId.current = matched.id;
          setActiveProfile(matched);
        } else {
          window.sessionStorage.removeItem(ACTIVE_PROFILE_KEY);
        }
      }
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === 'INVITE_REQUIRED') {
          const email = (err.details as { email?: string } | undefined)?.email;
          if (urlInviteToken) {
            try {
              const accepted = await api.acceptInvite(urlInviteToken);
              setSession(accepted);
              setAuthStatus('ready');
              window.history.replaceState({}, '', window.location.pathname);
              return;
            } catch (acceptErr) {
              setAuthDetails({
                email,
                message:
                  acceptErr instanceof ApiError ? acceptErr.message : 'Invite could not be redeemed.',
              });
              setAuthStatus('invite_required');
              return;
            }
          }
          setAuthDetails({ email });
          setAuthStatus('invite_required');
          return;
        }
        if (err.code === 'USER_REVOKED') {
          setAuthStatus('revoked');
          return;
        }
        if (err.status === 401) {
          const accessEnabled = (err.details as { accessEnabled?: boolean } | undefined)?.accessEnabled;
          if (!accessEnabled) {
            setAuthStatus('signed_out');
            return;
          }
          setAuthDetails({ message: 'Your Cloudflare Access session expired. Reload the page to sign in again.' });
          setAuthStatus('error');
          return;
        }
        setAuthDetails({ message: err.message });
      } else {
        setAuthDetails({ message: 'Unable to reach Arrflix API.' });
      }
      setAuthStatus('error');
    }
  }, [urlInviteToken]);

  useEffect(() => {
    bootstrapSession();
  }, [bootstrapSession]);

  const selectTab = (tab: NavTab) => {
    if (tab === 'admin' && !canManage) return;
    setSearchQuery('');
    if (tab !== activeTab) {
      navFocusPending.current = true;
      setCatalogResult(null);
    }
    if (tab === 'admin' && !isAdminPath()) window.history.pushState({}, '', '/admin');
    if (tab !== 'admin' && isAdminPath()) window.history.pushState({}, '', '/');
    setRequestedTab(tab);
  };

  useEffect(() => {
    const handlePopState = () => setRequestedTab(isAdminPath() ? 'admin' : 'home');
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    if (!navFocusPending.current || !activeProfile) return;
    navFocusPending.current = false;
    window.scrollTo({ top: 0, behavior: 'instant' });
    document.getElementById('main-content')?.focus({ preventScroll: true });
  }, [activeTab, activeProfile]);

  useEffect(() => {
    if (requestedTab === 'admin' && activeProfile && !canManage) {
      if (isAdminPath()) window.history.replaceState({}, '', '/');
      setRequestedTab('home');
    }
  }, [requestedTab, activeProfile, canManage]);

  // Update browser tab title per active view
  useEffect(() => {
    const labels: Record<NavTab, string> = {
      home: 'Home',
      anime: 'Anime',
      movies: 'Movies',
      tv: 'TV Shows',
      'my-list': 'My List',
      live: 'Live TV',
      admin: 'Admin',
    };
    document.title = activeProfile ? `${labels[activeTab]} — Arrflix` : 'Arrflix';
  }, [activeTab, activeProfile]);

  const loadHistory = useCallback(async (id: string, refresh = false) => {
    const read = ++historyRead.current;
    if (!refresh) setHistoryStatus('loading');
    try {
      const result = await api.getContinueWatching(id);
      if (currentProfileId.current !== id || historyRead.current !== read) return;
      setContinueWatching(result.items);
      setHistoryStatus('ready');
    } catch {
      if (currentProfileId.current === id && historyRead.current === read && !refresh) {
        setHistoryStatus('error');
      }
    }
  }, []);

  const loadMyList = useCallback(async (id: string, refresh = false) => {
    const read = ++listRead.current;
    if (!refresh) setListStatus('loading');
    try {
      const result = await api.getMyList(id);
      if (currentProfileId.current !== id || listRead.current !== read) return;
      setMyList(result.items);
      setListStatus('ready');
    } catch {
      if (currentProfileId.current === id && listRead.current === read) {
        setListStatus((status) => refresh && status === 'ready' ? status : 'error');
      }
    }
  }, []);

  useEffect(() => {
    if (!profileId) return;
    void loadHistory(profileId);
    void loadMyList(profileId);
  }, [profileId, loadHistory, loadMyList]);

  useEffect(() => {
    if (!profileId || activeTab === 'my-list' || activeTab === 'admin' || activeTab === 'live') return;
    const controller = new AbortController();
    const { signal } = controller;
    let pending = false;
    let lastAttempt = 0;
    const refresh = () => {
      if (pending) return;
      pending = true;
      lastAttempt = Date.now();
      void api.getCatalog(activeTab, profileId, signal)
        .then((data) => {
          if (!signal.aborted) setCatalogResult({ key: catalogKey, data });
        })
        .catch((error: unknown) => {
          if (signal.aborted) return;
          const accessDenied = error instanceof ApiError && (error.status === 401 || error.status === 403);
          setCatalogResult((previous) => !accessDenied && previous?.key === catalogKey && 'data' in previous
            ? previous
            : { key: catalogKey, error: true });
        })
        .finally(() => { pending = false; });
    };
    const refreshIfDue = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastAttempt >= CATALOG_REFRESH_INTERVAL_MS) refresh();
    };

    refresh();
    const timer = window.setInterval(refreshIfDue, CATALOG_REFRESH_INTERVAL_MS);
    document.addEventListener('visibilitychange', refreshIfDue);
    window.addEventListener('focus', refreshIfDue);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshIfDue);
      window.removeEventListener('focus', refreshIfDue);
    };
  }, [profileId, activeTab, catalogKey]);

  // Instant debounced TMDB multi-search
  useEffect(() => {
    if (!searchTerm || !profileId) {
      setSearchResult(null);
      return;
    }

    let active = true;
    const timer = window.setTimeout(() => {
      api
        .searchCatalog(searchTerm, profileId)
        .then((res) => {
          if (active) setSearchResult({ key: searchKey, data: res.results });
        })
        .catch(() => {
          if (active) setSearchResult({ key: searchKey, error: true });
        });
    }, 320);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [searchTerm, profileId, searchKey]);

  const myListKeys = useMemo(
    () => new Set(myList.map((i) => `${i.mediaType}:${i.tmdbId}`)),
    [myList],
  );

  const runItemAction = async (key: string, message: string, action: () => Promise<void>) => {
    const pending = pendingActions.current;
    if (pending.has(key)) return;
    pending.add(key);
    setPendingItems(new Set(pending));
    setActionError(null);
    try {
      await action();
    } catch {
      if (pendingActions.current === pending) {
        setActionError({ message, retry: () => void runItemAction(key, message, action) });
      }
    } finally {
      pending.delete(key);
      if (pendingActions.current === pending) setPendingItems(new Set(pending));
    }
  };

  const handleToggleMyList = (item: MediaItem) => {
    if (!profileId) return;
    const key = `${item.mediaType}:${item.id}`;
    const removing = myListKeys.has(key);
    const profileActions = pendingActions.current;
    void runItemAction(key, `Couldn’t ${removing ? 'remove' : 'save'} ${item.title}.`, async () => {
      if (removing) {
        await api.removeFromMyList(item.mediaType, item.id, profileId);
        if (pendingActions.current !== profileActions) return;
        setMyList((prev) => prev.filter((entry) => `${entry.mediaType}:${entry.tmdbId}` !== key));
      } else {
        const { item: saved } = await api.addToMyList({
          profileId,
          tmdbId: item.id,
          mediaType: item.mediaType,
          title: item.title,
          posterPath: item.posterPath,
          backdropPath: item.backdropPath,
          voteAverage: item.voteAverage,
          releaseDate: item.releaseDate,
        });
        if (pendingActions.current !== profileActions) return;
        setMyList((prev) => [saved, ...prev.filter((entry) => `${entry.mediaType}:${entry.tmdbId}` !== key)]);
      }
      void loadMyList(profileId, true);
    });
  };

  const handleRemoveHistory = (item: WatchHistoryItem) => {
    if (!profileId) return;
    const profileActions = pendingActions.current;
    void runItemAction(`history:${item.id}`, 'Couldn’t remove this title from Continue Watching.', async () => {
      await api.removeHistoryItem(item.id, profileId);
      if (pendingActions.current !== profileActions) return;
      setContinueWatching((prev) => prev.filter((entry) => entry.id !== item.id));
      void loadHistory(profileId, true);
    });
  };

  const beginProfileTransition = (profile: Profile, unlockToken: string | null = null) => {
    if (activeProfile) setProfileUnlock(activeProfile.id, null);
    currentProfileId.current = null;
    setActiveProfile(null);
    setManageProfilesOnOpen(false);
    setLockedProfile(null);
    setSearchQuery('');
    setSearchResult(null);
    setCatalogResult(null);
    setContinueWatching([]);
    setMyList([]);
    setHistoryStatus('loading');
    setListStatus('loading');
    pendingActions.current = new Set();
    setPendingItems(new Set());
    setActionError(null);
    setDetailsItem(null);
    setPlayerTarget(null);
    setTransitioningProfile({ profile, unlockToken });
  };

  const handleSelectProfile = (profile: Profile) => {
    if (profile.has_pin) {
      setLockedProfile(profile);
      return;
    }
    beginProfileTransition(profile);
  };

  // Ask for the PIN again when the active profile's unlock runs out, instead of failing every request.
  useEffect(() => {
    if (!activeProfile?.has_pin) return;
    const relock = () => setRelockedProfile(activeProfile);
    const onRelock = (event: Event) => {
      if ((event as CustomEvent<string>).detail === activeProfile.id) relock();
    };
    window.addEventListener(PROFILE_RELOCK_EVENT, onRelock);
    const timer = unlockExpiresAt !== null ? window.setTimeout(relock, Math.max(0, unlockExpiresAt - Date.now())) : null;
    return () => {
      window.removeEventListener(PROFILE_RELOCK_EVENT, onRelock);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [activeProfile, unlockExpiresAt]);

  const completeProfileTransition = useCallback(() => {
    if (!transitioningProfile) return;
    const { profile, unlockToken } = transitioningProfile;
    window.sessionStorage.setItem(ACTIVE_PROFILE_KEY, profile.id);
    currentProfileId.current = profile.id;
    setProfileUnlock(profile.id, unlockToken);
    setUnlockExpiresAt(unlockToken ? profileUnlockExpiresAt(unlockToken) : null);
    navFocusPending.current = true;
    setActiveProfile(profile);
    setTransitioningProfile(null);
  }, [transitioningProfile]);

  const handleLaunchPlay = (target: PlayLaunchTarget) => {
    const focused = document.activeElement;
    playerOpener.current = detailsItem ? detailOpener.current : focused instanceof HTMLElement ? focused : null;
    setDetailsItem(null);
    setPlayerTarget(target);
  };

  const handleOpenTitle = (item: MediaItem) => {
    const focused = document.activeElement;
    detailOpener.current = focused instanceof HTMLElement ? focused : null;
    setDetailsItem(item);
  };

  // Play from a card or the featured banner picks up where this profile left off, the same as
  // Continue Watching: the saved position, or the next episode after a finished one.
  const handleQuickPlayItem = async (item: MediaItem) => {
    const opener = document.activeElement;
    let history: WatchHistoryItem[] = [];
    let details: MediaDetails | null = null;
    if (profileId) {
      try {
        history = (await api.getTitleHistory(item.mediaType, item.id, profileId)).items;
      } catch {
        // Start from the beginning if progress can't be loaded.
      }
    }
    if (profileId && item.mediaType === 'tv' && history.length > 0) {
      details = await api.getMediaDetails(item.mediaType, item.id, profileId).catch(() => null);
    }
    const point = resumePointFor(item.mediaType, history, details?.seasons);
    if (opener instanceof HTMLElement && document.activeElement !== opener) opener.focus({ preventScroll: true });
    handleLaunchPlay({
      item,
      details,
      season: point.season,
      episode: point.episode,
      episodeName: point.episodeName,
      resumeSeconds: point.resumeSeconds,
    });
  };

  const historyMediaItem = (hist: WatchHistoryItem): MediaItem => ({
    id: hist.tmdbId,
    mediaType: hist.mediaType,
    title: hist.title || `Title #${hist.tmdbId}`,
    overview: '',
    posterPath: hist.posterPath ?? null,
    backdropPath: hist.backdropPath ?? null,
    releaseDate: null,
    voteAverage: 0,
    genreIds: [],
    originalLanguage: 'en',
  });

  const handleResumeHistory = (hist: WatchHistoryItem) => {
    const item = historyMediaItem(hist);
    handleLaunchPlay({
      item,
      season: hist.season ?? undefined,
      episode: hist.episode ?? undefined,
      episodeName: hist.episodeName ?? undefined,
      resumeSeconds: hist.progressSeconds,
    });
  };

  if (showOpening) {
    return <OpeningIntro onComplete={completeOpening} />;
  }

  if (authStatus === 'loading') {
    return (
      <main className="relative isolate flex min-h-dvh flex-col items-center justify-center gap-8 px-4">
        <SplashBackdrop />
        <WordmarkLogo className="h-11 w-auto sm:h-14" />
        <div role="status">
          <span className="sr-only">Loading Arrflix</span>
          <div className="size-10 rounded-full border-4 border-white/20 border-t-[#E50914] motion-safe:animate-spin" aria-hidden="true" />
        </div>
      </main>
    );
  }

  if (authStatus === 'signed_out') {
    return <SignInGate onSignedIn={() => void bootstrapSession()} />;
  }

  if (authStatus !== 'ready' || !session) {
    return (
      <InviteGate
        mode={
          authStatus === 'revoked'
            ? 'revoked'
            : authStatus === 'invite_required'
              ? 'invite_required'
              : 'error'
        }
        email={authDetails.email}
        initialToken={urlInviteToken}
        errorMessage={authDetails.message}
        onAccepted={(newSession) => {
          setSession(newSession);
          setAuthStatus('ready');
          window.history.replaceState({}, '', window.location.pathname);
        }}
        onRetry={bootstrapSession}
      />
    );
  }

  if (transitioningProfile) {
    return (
      <ProfileTransition
        profile={transitioningProfile.profile}
        onComplete={completeProfileTransition}
      />
    );
  }

  const relockDialog = relockedProfile && relockedProfile.id === activeProfile?.id && (
    <ProfilePinDialog
      key={`relock-${relockedProfile.id}`}
      profile={relockedProfile}
      onClose={() => {
        setRelockedProfile(null);
        setProfileUnlock(relockedProfile.id, null);
        currentProfileId.current = null;
        window.sessionStorage.removeItem(ACTIVE_PROFILE_KEY);
        setPlayerTarget(null);
        setActiveProfile(null);
      }}
      onVerified={(unlockToken) => {
        setProfileUnlock(relockedProfile.id, unlockToken);
        setUnlockExpiresAt(unlockToken ? profileUnlockExpiresAt(unlockToken) : null);
        setRelockedProfile(null);
      }}
    />
  );

  const pinDialog = lockedProfile && (
    <ProfilePinDialog
      key={lockedProfile.id}
      profile={lockedProfile}
      onClose={() => setLockedProfile(null)}
      onVerified={(unlockToken) => beginProfileTransition(lockedProfile, unlockToken)}
    />
  );

  if (!activeProfile) {
    return (
      <>
        <ProfileGate
          profiles={session.profiles}
          userEmail={session.user.email}
          initiallyManaging={manageProfilesOnOpen}
          onSelectProfile={handleSelectProfile}
          onProfilesChanged={(profiles) => setSession({ ...session, profiles })}
        />
        {pinDialog}
      </>
    );
  }

  const myListMediaItems = myList.map(myListToMediaItem);

  return (
    <div className="min-h-screen bg-[#141414] text-white">
      <div className="catalog-shell" ref={catalogShellRef}>
        <Navbar
          activeTab={activeTab}
          liveAvailable={liveAvailable}
          onSelectTab={selectTab}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          user={session.user}
          canManage={canManage}
          profiles={session.profiles}
          activeProfile={activeProfile}
          onSwitchProfile={handleSelectProfile}
          onSignOut={() => {
            setProfileUnlock(activeProfile.id, null);
            currentProfileId.current = null;
            try {
              for (const storage of [window.sessionStorage, window.localStorage]) {
                storage.removeItem(ACTIVE_PROFILE_KEY);
                storage.removeItem(OPENING_PLAYED_KEY);
              }
            } finally {
              api.signOut()
                .then((result) => { window.location.href = result.redirectTo ?? '/'; })
                .catch(() => { window.location.href = '/'; });
            }
          }}
          onOpenPlaybackSettings={() => setPlaybackSettingsOpen(true)}
          onOpenLinkDevice={() => setLinkDeviceOpen(true)}
          onOpenProfileGate={() => {
            selectTab('home');
            window.sessionStorage.removeItem(ACTIVE_PROFILE_KEY);
            setProfileUnlock(activeProfile.id, null);
            currentProfileId.current = null;
            setManageProfilesOnOpen(true);
            pendingActions.current = new Set();
            setPendingItems(new Set());
            setActionError(null);
            setActiveProfile(null);
          }}
        />

        {linkDeviceOpen && <LinkDeviceDialog onClose={() => setLinkDeviceOpen(false)} />}
        {playbackSettingsOpen && (
          <PlaybackSettingsDialog
            profile={activeProfile}
            onClose={() => setPlaybackSettingsOpen(false)}
            onSaved={(saved) => {
              setActiveProfile(saved);
              setSession({ ...session, profiles: session.profiles.map((entry) => (entry.id === saved.id ? saved : entry)) });
            }}
          />
        )}

        {searchTerm ? (
          <main id="main-content" tabIndex={-1} className="catalog-container page-top">
            <h1 className="mb-6 text-xl font-bold text-white sm:text-2xl">
              Search results for “{searchTerm}”
            </h1>
            {!currentSearch ? (
              <>
                <p role="status" className="sr-only">Searching for {searchTerm}…</p>
                <div aria-hidden="true" className={MEDIA_GRID_CLASSES}>
                  {Array.from({ length: 6 }, (_, index) => (
                    <div key={index} className="aspect-[2/3] rounded bg-white/10 motion-safe:animate-pulse" />
                  ))}
                </div>
              </>
            ) : 'error' in currentSearch ? (
              <ResourceNotice message="Search couldn’t load. Check your connection and try again." onRetry={() => setSearchAttempt((attempt) => attempt + 1)} />
            ) : currentSearch.data.length === 0 ? (
              <ResourceNotice message="No matching titles. Try a shorter title or check the spelling." />
            ) : (
              <div className={MEDIA_GRID_CLASSES}>
                <p role="status" className="sr-only">{currentSearch.data.length} results for {searchTerm}</p>
                {currentSearch.data.map((item, index) => (
                  <MediaCard
                    key={`${item.mediaType}:${item.id}`}
                    item={item}
                    profileId={activeProfile.id}
                    layout="grid"
                    eager={index < 4}
                    featured={catalog?.hero?.id === item.id && catalog.hero.mediaType === item.mediaType}
                    inMyList={myListKeys.has(`${item.mediaType}:${item.id}`)}
                    listPending={pendingItems.has(`${item.mediaType}:${item.id}`)}
                    onPlay={handleQuickPlayItem}
                    onMoreInfo={handleOpenTitle}
                    onToggleMyList={handleToggleMyList}
                  />
                ))}
              </div>
            )}
          </main>
        ) : activeTab === 'live' ? (
          <div className="fixed-header-inset">
            <Suspense fallback={<p role="status" className="catalog-container page-top text-sm text-[#B3B3B3]">Loading Live TV…</p>}>
              <LiveTvPage
                profile={activeProfile}
                onProfileSaved={(saved) => {
                  setActiveProfile(saved);
                  setSession((current) => (current ? { ...current, profiles: current.profiles.map((entry) => (entry.id === saved.id ? saved : entry)) } : current));
                }}
              />
            </Suspense>
          </div>
        ) : activeTab === 'admin' && canManage ? (
          <div id="main-content" tabIndex={-1} className="fixed-header-inset">
            <Suspense fallback={<p role="status" className="catalog-container page-top text-sm text-[#B3B3B3]">Loading Admin Console…</p>}>
              <AdminDashboard currentUser={session.user} profileId={activeProfile.id} />
            </Suspense>
          </div>
        ) : activeTab === 'my-list' ? (
          <main id="main-content" tabIndex={-1} className="catalog-container page-top">
            <h1 className="mb-6 text-2xl font-bold text-white">
              {activeProfile.name}&rsquo;s My List
            </h1>
            {listStatus === 'loading' && myListMediaItems.length === 0 ? (
              <ResourceNotice message="Loading My List…" />
            ) : listStatus === 'error' ? (
              <ResourceNotice message="My List couldn’t load." onRetry={() => void loadMyList(activeProfile.id)} />
            ) : myListMediaItems.length === 0 ? (
              <div className="rounded-lg bg-[#181818] p-5 text-sm text-[#B3B3B3]">
                <p>Use the + button on a title to save it here.</p>
                <button type="button" onClick={() => selectTab('home')} className="mt-3 min-h-11 rounded bg-white px-4 font-semibold text-black hover:bg-white/85">
                  Browse titles
                </button>
              </div>
            ) : (
              <div className={MEDIA_GRID_CLASSES}>
                {myListMediaItems.map((item, index) => (
                  <MediaCard
                    key={`${item.mediaType}:${item.id}`}
                    item={item}
                    profileId={activeProfile.id}
                    layout="grid"
                    eager={index < 4}
                    featured={catalog?.hero?.id === item.id && catalog.hero.mediaType === item.mediaType}
                    inMyList
                    listPending={pendingItems.has(`${item.mediaType}:${item.id}`)}
                    onPlay={handleQuickPlayItem}
                    onMoreInfo={handleOpenTitle}
                    onToggleMyList={handleToggleMyList}
                  />
                ))}
              </div>
            )}
          </main>
        ) : (
          <main id="main-content" tabIndex={-1}>
            {!currentCatalog ? <HeroSkeleton /> : catalog?.hero ? (
              <HeroBillboard
                item={catalog.hero}
                profileId={activeProfile.id}
                inMyList={myListKeys.has(`${catalog.hero.mediaType}:${catalog.hero.id}`)}
                listPending={pendingItems.has(`${catalog.hero.mediaType}:${catalog.hero.id}`)}
                trailerEnabled={!detailsItem && !lockedProfile && !playerOpen}
                onPlay={handleQuickPlayItem}
                onMoreInfo={handleOpenTitle}
                onToggleMyList={handleToggleMyList}
              />
            ) : (
              <div className="page-top" />
            )}

              <div className={`relative z-10 space-y-2 ${!currentCatalog || catalog?.hero ? HERO_SHELF_OVERLAP : ''}`}>
              {activeTab === 'home' && (
                <>
                  {historyStatus === 'error' ? (
                    <div className="catalog-container"><ResourceNotice message="Continue Watching couldn’t load." onRetry={() => void loadHistory(activeProfile.id)} /></div>
                  ) : (
                    <ContinueWatchingRow items={continueWatching} pendingItems={pendingItems} onResume={handleResumeHistory} onRemove={handleRemoveHistory} onDetails={(hist) => handleOpenTitle(historyMediaItem(hist))} />
                  )}
                  {myListMediaItems.length > 0 && (
                    <MediaRow
                      title="My List"
                      items={myListMediaItems}
                      profileId={activeProfile.id}
                      myListKeys={myListKeys}
                      pendingItems={pendingItems}
                      featured={catalog?.hero}
                      onPlay={handleQuickPlayItem}
                      onMoreInfo={handleOpenTitle}
                      onToggleMyList={handleToggleMyList}
                    />
                  )}
                </>
              )}

              {!currentCatalog ? (
                <div role="status" className="space-y-2">
                  <span className="sr-only">Loading catalog…</span>
                  <MediaRowSkeleton />
                  <MediaRowSkeleton />
                  <MediaRowSkeleton />
                </div>
              ) : 'error' in currentCatalog ? (
                <div className="catalog-container"><ResourceNotice message="This catalog couldn’t load." onRetry={() => setCatalogAttempt((attempt) => attempt + 1)} /></div>
              ) : currentCatalog.data.rows.every((row) => row.items.length === 0) ? (
                <div className="catalog-container"><ResourceNotice message="There are no titles in this catalog yet." /></div>
              ) : (
                currentCatalog.data.rows.map((row, index) => (
                  <MediaRow
                    key={row.id}
                    title={row.title}
                    items={row.items}
                    profileId={activeProfile.id}
                    myListKeys={myListKeys}
                    pendingItems={pendingItems}
                    eager={index === 0}
                    featured={catalog?.hero}
                    onPlay={handleQuickPlayItem}
                    onMoreInfo={handleOpenTitle}
                    onToggleMyList={handleToggleMyList}
                  />
                ))
              )}
            </div>
          </main>
        )}

        {actionError && !detailsItem && (
          <div className="action-toast flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-white/15 bg-[#181818] px-4 py-2 text-sm shadow-xl">
            <p role="alert" className="grow">{actionError.message}</p>
            <button type="button" className="min-h-11 px-2 font-semibold" onClick={actionError.retry}>Retry</button>
            <button type="button" className="min-h-11 px-2 text-[#B3B3B3]" onClick={() => setActionError(null)}>Dismiss</button>
          </div>
        )}
      </div>

      <TitleDetailsModal
        item={detailsItem}
        profileId={activeProfile.id}
        featured={Boolean(detailsItem && catalog?.hero?.id === detailsItem.id && catalog.hero.mediaType === detailsItem.mediaType)}
        inMyList={
          detailsItem ? myListKeys.has(`${detailsItem.mediaType}:${detailsItem.id}`) : false
        }
        listPending={detailsItem ? pendingItems.has(`${detailsItem.mediaType}:${detailsItem.id}`) : false}
        actionError={actionError}
        onDismissError={() => setActionError(null)}
        onClose={() => setDetailsItem(null)}
        onSelectTitle={(next) => setDetailsItem(next)}
        onToggleMyList={handleToggleMyList}
        onPlay={handleLaunchPlay}
        features={session.features}
      />
      {pinDialog}
      {relockDialog}

      {playerTarget && (
        <Suspense
          fallback={
            <div role="status" className="player-overlay fixed inset-0 z-50 flex items-center justify-center bg-black text-sm text-[#B3B3B3]">
              Initializing player…
            </div>
          }
        >
          <VideoPlayer
            target={playerTarget}
            profileId={activeProfile.id}
            preferences={activeProfile.preferences}
            onClose={() => {
              setPlayerTarget(null);
              void loadHistory(activeProfile.id, true);
              window.requestAnimationFrame(() => {
                const opener = playerOpener.current;
                (opener?.isConnected ? opener : document.getElementById('main-content'))?.focus({ preventScroll: true });
                playerOpener.current = null;
              });
            }}
            onSwitchTarget={(next) => setPlayerTarget(next)}
            onShowDetails={() => {
              const item = playerTarget.item;
              setPlayerTarget(null);
              void loadHistory(activeProfile.id, true);
              detailOpener.current = playerOpener.current;
              playerOpener.current = null;
              setDetailsItem(item);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
