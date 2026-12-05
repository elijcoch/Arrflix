import type { User } from '@arrflix/shared';

export interface OptionalRuntimeSecrets {
  /** Required: TMDB v3 API key or v4 read access token. */
  TMDB_API_KEY?: string;
  OWNER_EMAIL?: string;
  OWNER_PROFILE_NAME?: string;
  /** Optional: public origin (e.g. https://stream.example.com) for invite links and cross-origin clients. */
  ALLOWED_ORIGIN?: string;
  /** Built-in sign-in: email codes via Resend (https://resend.com). */
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  /** Optional fallback sign-in code for the owner (useful before email is set up). */
  OWNER_LOGIN_CODE?: string;
  /** Local media server (Jellyfin or Emby) reachable from the Worker, e.g. through Cloudflare Tunnel. */
  JELLYFIN_URL?: string;
  JELLYFIN_API_KEY?: string;
  /** Requests for missing titles: Overseerr/Jellyseerr, or Radarr/Sonarr directly. */
  OVERSEERR_URL?: string;
  OVERSEERR_API_KEY?: string;
  RADARR_URL?: string;
  RADARR_API_KEY?: string;
  RADARR_QUALITY_PROFILE_ID?: string;
  RADARR_ROOT_FOLDER?: string;
  SONARR_URL?: string;
  SONARR_API_KEY?: string;
  SONARR_QUALITY_PROFILE_ID?: string;
  SONARR_ROOT_FOLDER?: string;
  /** Set to "false" so only the owner can request titles (default: all members can). */
  ALLOW_MEMBER_REQUESTS?: string;
  DEV_USER_EMAIL?: string;
  DEBRID_PROVIDER?: string;
  DEBRID_CLEANUP_TTL_HOURS?: string;
  TORBOX_API_KEY?: string;
  REALDEBRID_API_KEY?: string;
  ALLDEBRID_API_KEY?: string;
  PREMIUMIZE_API_KEY?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  OPENSUBTITLES_API_KEY?: string;
  /** Your own configured Comet / MediaFusion Stremio addon URLs (the public instances need a config). */
  COMET_URL?: string;
  MEDIAFUSION_URL?: string;
  /** Zilean (Debrid Media Manager hash index) base URL; defaults to a public instance. Set to "off" to disable. */
  ZILEAN_URL?: string;
  /** TorrentsDB Stremio addon base URL; defaults to https://torrentsdb.com. Set to "off" to disable. */
  TORRENTSDB_URL?: string;
  /** Live TV addon manifest URLs available to everyone, comma or newline separated (more can be added in Admin). */
  LIVE_TV_ADDONS?: string;
  SUBDL_API_KEY?: string;
  CF_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  CF_ACCESS_APP_ID?: string;
}

export type AppBindings = Env & OptionalRuntimeSecrets;

export interface AppVariables {
  authEmail: string;
  user: User | null;
  devMode: boolean;
  /** Set when the request was authenticated with an Arrflix session (not Cloudflare Access). */
  sessionToken: string | null;
}

export interface AppEnv {
  Bindings: AppBindings;
  Variables: AppVariables;
}
