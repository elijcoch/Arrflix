<h1 align="center">
  <img src="apps/web/public/assets/wordmark.png" alt="Arrflix" width="360">
</h1>

A private, invite-only streaming app with a Netflix-style interface for your family and friends. Browse movies, TV and anime from TMDB, and play them from **your own media server** (Jellyfin/Emby), a **debrid service** (TorBox, Real-Debrid, Premiumize, AllDebrid), or both.

- **Web app** (React) and **iPhone app** (Expo), sharing one API
- **Profiles** with PINs, Kids profiles (rating-filtered), Continue Watching and My List
- **Per-profile playback settings**: audio/subtitle language, original-language audio, quality, bandwidth, HDR/Dolby Vision
- **Smart source picking**: matches the right title and episode (including anime absolute numbering), prefers streamable encodes in your language, avoids remuxes, fake upscales and camera rips
- **Library first**: titles you already own play from your server; missing ones can be requested through Jellyseerr/Overseerr or Radarr/Sonarr
- **Invite-only accounts**: single-use invite links, email sign-in codes, device pairing codes; optional Cloudflare Access in front
- **Admin console**: members, invites, debrid downloads and automatic cleanup

> Arrflix doesn't host or index any media. You're responsible for making sure that what you stream through it is content you have the right to access in your country.

## How it runs

Arrflix is a single [Cloudflare Worker](https://developers.cloudflare.com/workers/) (API + web app) backed by D1 (SQLite) and KV. Video never passes through the Worker for debrid playback; media-server playlists and segments are proxied so your server's API key stays private.

Choose one:

| | **Cloudflare (recommended)** | **Docker (fully self-hosted)** |
|---|---|---|
| Cost | Cloudflare free plan | Your hardware |
| Domain | Free `*.workers.dev` address or any domain | Your LAN; add a reverse proxy for HTTPS |
| Reaching a local Jellyfin | Via [Cloudflare Tunnel](#reaching-a-local-media-server) or a public URL | Directly on your network |

## Quick start: Cloudflare

You need Node.js 22+, a free [Cloudflare account](https://dash.cloudflare.com/sign-up) and a free [TMDB API key](https://www.themoviedb.org/settings/api).

```bash
git clone https://github.com/elijcoch/arrflix.git
cd arrflix
npm ci
npx wrangler login

# Required secrets
cd apps/api
npx wrangler secret put OWNER_EMAIL       # your email; this account becomes the admin
npx wrangler secret put TMDB_API_KEY
npx wrangler secret put OWNER_LOGIN_CODE  # a long random phrase for your first sign-in
# Playback: at least one of these (see Configuration)
npx wrangler secret put TORBOX_API_KEY
cd ../..

npm run deploy   # builds the web app, deploys the Worker (creating D1 + KV), applies migrations
```

Wrangler prints your address (e.g. `https://arrflix.<you>.workers.dev`). Open it, choose **Owner code**, and sign in with `OWNER_EMAIL` and `OWNER_LOGIN_CODE`. Then invite people from **Admin → Invites**.

The first `wrangler secret put` may ask to create the Worker; answer yes. To use your own domain, add it under **Workers & Pages → arrflix → Settings → Domains & Routes**.

**Deploy from GitHub instead:** add `CLOUDFLARE_API_TOKEN` (template "Edit Cloudflare Workers", plus D1 edit) and `CLOUDFLARE_ACCOUNT_ID` as repository secrets. The **Deploy to Cloudflare** workflow then deploys each push to `main` once CI passes on it. Worker secrets are still set once with `wrangler secret put`.

## Quick start: Docker

```bash
git clone https://github.com/elijcoch/arrflix.git
cd arrflix
cp .env.example .env    # fill in OWNER_EMAIL, TMDB_API_KEY, OWNER_LOGIN_CODE and your media server/debrid keys
docker compose up -d
```

Open `http://<server-ip>:8787` and sign in with the owner code. This runs the same Worker code in [workerd](https://github.com/cloudflare/workerd), Cloudflare's open-source runtime, with the database stored in the `arrflix-data` volume. Put a reverse proxy (Caddy, Nginx Proxy Manager, Traefik) with HTTPS in front if you use it outside your home network.

Sign-in attempts are rate-limited per client IP. Behind a reverse proxy, every request comes from the proxy's address, so set `CLIENT_IP_HEADER` in `.env` to the header your proxy uses for the visitor's address: `X-Forwarded-For` (Caddy, Traefik, Nginx Proxy Manager), `X-Real-IP`, or `CF-Connecting-IP` for a Cloudflare Tunnel. Only set it when port 8787 is reachable through that proxy alone, since anyone connecting directly could otherwise choose their own IP. Live TV streams are never fetched from private network addresses (your LAN, `localhost`, Docker service names), so an addon whose streams are served from your own network won't play.

## Configuration

Set these as Worker secrets (`npx wrangler secret put NAME`), in `.env` for Docker, or in `apps/api/.dev.vars` for local development.

### Required

| Name | Description |
|---|---|
| `OWNER_EMAIL` | Your email. This account is the admin and the only one that can invite others. |
| `TMDB_API_KEY` | TMDB v3 API key or v4 read access token. |

### Playback (at least one)

| Name | Description |
|---|---|
| `JELLYFIN_URL`, `JELLYFIN_API_KEY` | Jellyfin or Emby server and an API key (Dashboard → API Keys). Owned titles play from here first. |
| `TORBOX_API_KEY` | [TorBox](https://torbox.app). Supports torrents and Usenet, with server-side transcoding for best browser compatibility. |
| `REALDEBRID_API_KEY` | [Real-Debrid](https://real-debrid.com/apitoken) private API token. |
| `PREMIUMIZE_API_KEY` | [Premiumize](https://www.premiumize.me/account) API key. |
| `ALLDEBRID_API_KEY` | [AllDebrid](https://alldebrid.com/apikeys). AllDebrid blocks requests from server IPs, so it generally works only with the Docker self-host. |
| `DEBRID_PROVIDER` | Which debrid service to use when several keys are set: `torbox`, `realdebrid`, `premiumize`, `alldebrid`. |
| `DEBRID_CLEANUP_TTL_HOURS` | Remove debrid downloads older than this (default `48`). Titles being watched are kept. **This cleans the whole account**, including downloads you added outside Arrflix. |

### Requests for missing titles (optional)

| Name | Description |
|---|---|
| `OVERSEERR_URL`, `OVERSEERR_API_KEY` | Jellyseerr or Overseerr. Recommended when you already use it. |
| `RADARR_URL`, `RADARR_API_KEY` | Radarr for movies (uses its first quality profile and root folder unless `RADARR_QUALITY_PROFILE_ID` / `RADARR_ROOT_FOLDER` are set). |
| `SONARR_URL`, `SONARR_API_KEY` | Sonarr for shows (`SONARR_QUALITY_PROFILE_ID` / `SONARR_ROOT_FOLDER` optional). |
| `ALLOW_MEMBER_REQUESTS` | `false` to let only the owner request titles. |

### Sign-in (optional)

| Name | Description |
|---|---|
| `OWNER_LOGIN_CODE` | Lets the owner sign in with email + this code. Useful before email is set up. |
| `RESEND_API_KEY`, `EMAIL_FROM` | Email sign-in codes via [Resend](https://resend.com) (free tier). Without email, people sign in through their invite link and pair more devices with **Link a device**. |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | Put [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-apps/) in front of Arrflix as an extra layer. Requests must then carry a valid Access token. |
| `CF_API_TOKEN`, `CF_ACCOUNT_ID`, `CF_ACCESS_APP_ID` | With Access: add and remove invited emails from the Access allow policy automatically. |
| `OWNER_PROFILE_NAME` | Name of the owner's first profile (default `Owner`; can be renamed later). |
| `ALLOWED_ORIGIN` | Public origin used in invite links when it differs from the request origin. |

If Cloudflare Access protects your site and you use Google Cast, create a separate Access application with a Bypass policy scoped to `your-domain/api/cast/media/*`. The receiver uses that path to fetch media without a browser session. Arrflix validates a time-limited signature for the selected stream on every request.

### Subtitles (optional)

`OPENSUBTITLES_API_KEY` ([OpenSubtitles](https://www.opensubtitles.com/consumers)) and `SUBDL_API_KEY` ([SubDL](https://subdl.com/panel/api)) add external subtitles in each profile's languages.

### Release sources (optional)

Arrflix searches Torrentio, StremThru, TorrentsDB, Knaben, Torrents-CSV, Zilean (hashes Debrid Media Manager users have cached), TorBox's own search (with TorBox) and, for anime, Nyaa, SubsPlease and TokyoTosho. Set `TORRENTSDB_URL` or `ZILEAN_URL` to use your own instance, or to `off` to skip one. Releases your debrid service doesn't have yet are added to it and downloaded. The public Comet and MediaFusion instances refuse unconfigured requests; to include them, configure your own and set `COMET_URL` / `MEDIAFUSION_URL` to the addon URL (the part before `/manifest.json`).

### Live TV (optional)

Live TV has two built-in sources:

- **Free US TV**: the US channels of Samsung TV Plus, Plex, The Roku Channel and Pluto TV, which are
  free, ad-supported services streaming their own US feeds (mostly 1080p), with guide listings from
  Pluto TV and Plex. Channel data comes from [i.mjh.nz](https://github.com/matthuisman/i.mjh.nz).
  `npm run deploy` rebuilds the lineup; `npm run live:lineup` refreshes it on its own
  (`npm run live:lineup:local --workspace=@arrflix/api` for local development).
- **USA TV Next** (`LIVE_TV_ADDONS` in `apps/api/wrangler.jsonc`): community-collected streams,
  including cable networks. English profiles only get its US and English-language feeds.

More Stremio addons with `tv` catalogs can be added under Admin → Live TV, along with an XMLTV
guide feed. Each profile picks its country, channel language, minimum quality and categories in
Live TV settings, and can add a city, state/province or ZIP/postal code: matching local news
stations (US and Canada) are listed first and marked Local.

## Reaching a local media server

The Cloudflare Worker has to reach Jellyfin over the internet. The simplest safe way is a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/get-started/create-remote-tunnel/): install `cloudflared` next to Jellyfin, publish it on a hostname such as `jellyfin.example.com`, and set `JELLYFIN_URL` to that address. Requests and Radarr/Sonarr work the same way. Library playback is proxied through the Worker, so it uses Cloudflare bandwidth. If your library is large or your upload is slow, the Docker self-host keeps everything on your network.

## iPhone and Android apps

See [`apps/mobile/README.md`](apps/mobile/README.md). **Android:** run the **Build Arrflix Android APK** workflow (optionally with your server address) and open the APK on your phone, or build it yourself. **iPhone:** run the **Build unsigned Arrflix iOS IPA** workflow (optionally with your server address) and sideload the result, or build with Xcode/EAS. Sign in with an email code, a device code from **Link a device**, or the owner code.

## Development

```bash
npm ci
cp apps/api/.dev.vars.example apps/api/.dev.vars   # fill in at least OWNER_EMAIL and TMDB_API_KEY
npm run db:migrate:local
npm run dev:api    # Worker on http://127.0.0.1:8787
npm run dev:web    # Vite on http://localhost:5173 (proxies /api)
```

With `DEV_USER_EMAIL` set, local requests are signed in automatically as that email (only on localhost and private IPs, and never when Cloudflare Access is configured).

```bash
npm run typecheck   # all workspaces
npm test            # API tests (Vitest in workerd)
npm run build       # web app
npm run build:api   # Worker bundle (dry run)
```

Project layout: `apps/api` (Hono Worker, D1 migrations, tests), `apps/web` (React + Vite + Tailwind), `apps/mobile` (Expo), `packages/shared` (types shared by all three).
