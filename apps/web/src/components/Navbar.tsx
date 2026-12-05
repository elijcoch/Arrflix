import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  Bookmark,
  ChevronDown,
  Film,
  Home,
  Lock,
  LogOut,
  MonitorSmartphone,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Radio,
  Sparkles,
  Tv,
  Users,
  X,
} from 'lucide-react';
import type { Profile, User } from '@arrflix/shared';
import { NavWordmark } from './BrandMark';

export type NavTab = 'home' | 'movies' | 'tv' | 'anime' | 'live' | 'my-list' | 'admin';

interface NavbarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  user: User;
  canManage: boolean;
  /** Show the Live TV tab (the server has live TV addons). */
  liveAvailable?: boolean;
  profiles: Profile[];
  activeProfile: Profile;
  onSwitchProfile: (profile: Profile) => void;
  onOpenProfileGate: () => void;
  onOpenPlaybackSettings: () => void;
  onOpenLinkDevice: () => void;
  onSignOut: () => void;
}

const PRIMARY_TABS: Array<{ id: Exclude<NavTab, 'admin'>; label: string; icon: typeof Home }> = [
  { id: 'home', label: 'Home', icon: Home },
  { id: 'movies', label: 'Movies', icon: Film },
  { id: 'tv', label: 'TV Shows', icon: Tv },
  { id: 'anime', label: 'Anime', icon: Sparkles },
  { id: 'live', label: 'Live TV', icon: Radio },
  { id: 'my-list', label: 'My List', icon: Bookmark },
];
const ADMIN_TAB = { id: 'admin', label: 'Admin', icon: ShieldCheck } as const;

export function Navbar({
  activeTab,
  onSelectTab,
  searchQuery,
  onSearchChange,
  user,
  canManage,
  liveAvailable = false,
  profiles,
  activeProfile,
  onSwitchProfile,
  onOpenProfileGate,
  onOpenPlaybackSettings,
  onOpenLinkDevice,
  onSignOut,
}: NavbarProps) {
  const [searchOpen, setSearchOpen] = useState(Boolean(searchQuery));
  const [menuOpen, setMenuOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchButtonRef = useRef<HTMLButtonElement | null>(null);
  const profileButtonRef = useRef<HTMLButtonElement | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const primaryTabs = PRIMARY_TABS.filter((tab) => tab.id !== 'live' || liveAvailable);
  const mobileTabs = canManage ? [...primaryTabs, ADMIN_TAB] : primaryTabs;

  const closeSearch = (restoreFocus = false) => {
    setSearchOpen(false);
    onSearchChange('');
    if (restoreFocus) searchButtonRef.current?.focus();
  };

  const goToTab = (tab: NavTab) => {
    closeSearch();
    onSelectTab(tab);
  };

  useEffect(() => {
    if (!menuOpen) return;
    const handleOutside = (e: PointerEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
        profileButtonRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [menuOpen]);

  return (
    <>
      <header className="site-header fixed inset-x-0 top-0 z-40">
        <div
          aria-hidden="true"
          className="scrim-top site-header-scrim pointer-events-none absolute inset-0 -z-10"
        />
        <div className="catalog-container mx-auto flex h-16 items-center justify-between gap-3 md:grid md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] md:gap-4">
          <button
            type="button"
            onClick={() => goToTab('home')}
            aria-label="Arrflix Home"
            className="flex min-h-11 min-w-11 shrink-0 items-center justify-self-start"
          >
            <NavWordmark />
          </button>

          <div
            className={`flex min-w-0 flex-1 items-center justify-end md:flex-none md:justify-center md:justify-self-center ${
              searchOpen ? 'gap-3 lg:gap-5' : 'gap-1.5 lg:gap-3'
            }`}
          >
            <search className="min-w-0">
              <form
                onSubmit={(e) => e.preventDefault()}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && searchOpen) {
                    event.stopPropagation();
                    event.preventDefault();
                    closeSearch(true);
                  }
                }}
                className={`flex max-w-full items-center rounded-md border transition-[width,background-color,border-color,backdrop-filter] duration-200 ${
                  searchOpen
                    ? 'w-48 border-white/20 bg-white/10 shadow-[inset_0_1px_0_rgb(255_255_255_/_10%)] backdrop-blur-md focus-within:border-white/40 focus-within:bg-white/15 md:w-36 lg:w-44 xl:w-56'
                    : 'w-11 border-transparent bg-transparent'
                }`}
              >
                <button
                  type="button"
                  ref={searchButtonRef}
                  onClick={() => {
                    if (searchOpen) {
                      closeSearch(true);
                      return;
                    }
                    flushSync(() => setSearchOpen(true));
                    searchInputRef.current?.focus();
                  }}
                  aria-label={searchOpen ? 'Close search' : 'Search titles'}
                  aria-expanded={searchOpen}
                  className="focus-inset flex size-11 shrink-0 items-center justify-center rounded-md text-white/90 hover:text-white"
                >
                  <Search className="h-5 w-5" aria-hidden="true" />
                </button>
                {searchOpen && (
                  <>
                    <label htmlFor="navbar-search-input" className="visually-hidden">
                      Search movies, TV shows, and anime
                    </label>
                    <input
                      ref={searchInputRef}
                      id="navbar-search-input"
                      name="q"
                      type="search"
                      value={searchQuery}
                      onChange={(e) => onSearchChange(e.target.value)}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="Search titles"
                      className="min-h-11 min-w-0 flex-1 rounded-md bg-transparent px-1 text-base text-white outline-none placeholder:text-white/80 focus:outline-none focus-visible:outline-none lg:text-sm [&::-webkit-search-cancel-button]:appearance-none"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => {
                          onSearchChange('');
                          searchInputRef.current?.focus();
                        }}
                        aria-label="Clear search"
                        className="focus-inset grid size-11 shrink-0 place-items-center rounded-md text-white/75 hover:text-white"
                      >
                        <X className="h-4 w-4" aria-hidden="true" />
                      </button>
                    )}
                  </>
                )}
              </form>
            </search>

            <nav aria-label="Primary" className="hidden md:block">
              <ul className="flex items-center gap-4 whitespace-nowrap lg:gap-6">
                {primaryTabs.map((tab) => {
                  const isActive = activeTab === tab.id && !searchQuery;
                  return (
                    <li key={tab.id}>
                      <button
                        type="button"
                        aria-current={isActive ? 'page' : undefined}
                        onClick={() => goToTab(tab.id)}
                        className={`nav-link min-h-11 text-sm font-semibold transition-colors ${
                          isActive
                            ? 'text-white'
                            : 'text-[#E5E5E5]/90 hover:text-white'
                        }`}
                      >
                        {tab.label}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </nav>
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2.5 sm:gap-3 md:justify-self-end lg:gap-4">

            {canManage && (
              <button
                type="button"
                onClick={() => goToTab('admin')}
                aria-current={activeTab === 'admin' && !searchQuery ? 'page' : undefined}
                className={`hidden min-h-11 shrink-0 items-center gap-1.5 rounded px-2.5 text-xs font-semibold transition md:inline-flex ${
                  activeTab === 'admin' && !searchQuery
                    ? 'bg-[#E50914] text-white'
                    : 'bg-white/10 text-white/90 hover:bg-white/20'
                }`}
              >
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                Admin
              </button>
            )}

            <div className="relative shrink-0" ref={dropdownRef}>
              <button
                type="button"
                ref={profileButtonRef}
                onClick={() => setMenuOpen((o) => !o)}
                aria-expanded={menuOpen}
                aria-controls="profile-switcher-panel"
                aria-label={`Active profile: ${activeProfile.name}`}
                className="flex min-h-11 items-center gap-1 rounded p-1 transition hover:bg-white/10 sm:gap-2"
              >
                <img
                  src={activeProfile.avatarUrl}
                  alt=""
                  className="h-8 w-8 rounded object-cover"
                />
                <ChevronDown
                  className={`h-4 w-4 text-white transition-transform ${
                    menuOpen ? 'rotate-180' : ''
                  }`}
                  aria-hidden="true"
                />
              </button>

              {menuOpen && (
                <div
                  id="profile-switcher-panel"
                  className="absolute right-0 mt-2 w-56 rounded border border-white/15 bg-[#141414]/95 py-2 shadow-2xl backdrop-blur-md"
                >
                  <div className="border-b border-white/10 px-3 py-2">
                    <p className="truncate text-xs font-semibold text-white">{activeProfile.name}</p>
                    <p className="truncate text-[11px] text-[#B3B3B3]">{user.email}</p>
                  </div>

                  <div className="py-1">
                    {profiles
                      .filter((p) => p.id !== activeProfile.id)
                      .map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => {
                            setMenuOpen(false);
                            profileButtonRef.current?.focus();
                            onSwitchProfile(p);
                          }}
                          className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left text-sm text-[#E5E5E5] transition hover:bg-white/10 hover:text-white"
                        >
                          <img src={p.avatarUrl} alt="" className="h-6 w-6 rounded" />
                          <span className="truncate">{p.name}</span>
                          {p.has_pin && <Lock className="ml-auto size-3.5 text-[#B3B3B3]" aria-label="PIN protected" />}
                        </button>
                      ))}
                  </div>

                  <div className="border-t border-white/10 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenProfileGate();
                      }}
                      className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left text-sm text-[#E5E5E5] transition hover:bg-white/10 hover:text-white"
                    >
                      <Users className="h-4 w-4 text-[#B3B3B3]" aria-hidden="true" />
                      Manage Profiles
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenPlaybackSettings();
                      }}
                      className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left text-sm text-[#E5E5E5] transition hover:bg-white/10 hover:text-white"
                    >
                      <SlidersHorizontal className="h-4 w-4 text-[#B3B3B3]" aria-hidden="true" />
                      Playback Settings
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenLinkDevice();
                      }}
                      className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left text-sm text-[#E5E5E5] transition hover:bg-white/10 hover:text-white"
                    >
                      <MonitorSmartphone className="h-4 w-4 text-[#B3B3B3]" aria-hidden="true" />
                      Link a Device
                    </button>

                    {canManage && (
                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false);
                          goToTab('admin');
                        }}
                        className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left text-sm text-[#E5E5E5] transition hover:bg-white/10 hover:text-white"
                      >
                        <ShieldCheck className="h-4 w-4 text-[#E50914]" aria-hidden="true" />
                        Admin Panel
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={onSignOut}
                      className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left text-sm text-[#E5E5E5] transition hover:bg-white/10 hover:text-white"
                    >
                      <LogOut className="h-4 w-4 text-[#B3B3B3]" aria-hidden="true" />
                      Sign Out
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* Mobile bottom tab bar */}
      <nav
        aria-label="Mobile Navigation"
        className="mobile-tabs fixed inset-x-0 bottom-0 z-40 border-t border-white/10 bg-[#141414]/95 backdrop-blur-md md:hidden"
      >
        <ul className="grid" style={{ gridTemplateColumns: `repeat(${mobileTabs.length}, minmax(0, 1fr))` }}>
          {mobileTabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id && !searchQuery;
            return (
              <li key={tab.id}>
                <button
                  type="button"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => goToTab(tab.id)}
                  className={`focus-inset flex min-h-11 w-full flex-col items-center gap-1 py-2 text-[11px] font-medium transition ${
                    isActive ? 'text-white' : 'text-[#B3B3B3]'
                  }`}
                >
                  <Icon
                    className={`h-5 w-5 ${isActive ? 'text-[#E50914]' : 'text-[#B3B3B3]'}`}
                    aria-hidden="true"
                  />
                  <span>{tab.label === 'TV Shows' ? 'TV' : tab.label}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </nav>
    </>
  );
}
