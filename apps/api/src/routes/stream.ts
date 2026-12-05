import { Hono } from 'hono';
import {
  audioLanguagesForTitle,
  DOWNLOAD_FAILED,
  type MediaDetails,
  type SeasonDetails,
  type StreamResolveReadyResponse,
  type StreamResolveRequest,
  type StreamSource,
} from '@arrflix/shared';
import { labelHasPhrase, resolveEpisodeNumbering } from '../lib/anime';
import { createCastPlaybackUrl } from '../lib/castPlayback';
import { getExecutionContextSafe } from '../lib/edgeCache';
import { resolveRequestedProfileKidsMode } from '../lib/profilePin';
import { discoverRankedSources, resolveEpisodeIdentity, type ScrapeQuery } from '../lib/scraper';
import { getMediaDetails, getNamesakeEpisodeTitles, getSeasonDetails, KidsRestrictedError } from '../lib/tmdb';
import { DebridDownloadFailedError, InvalidVideoSourceError, tryGetDebridProvider } from '../lib/debrid';
import { selectBestVideoFile } from '../lib/ranker';
import { findLibraryMatch, isJellyfinConfigured, libraryAudioLanguages, libraryPlaybackUrl, libraryStreamSource } from '../lib/library/jellyfin';
import { activeRequestProvider } from '../lib/library/requests';
import { proxyDirectDownload, proxyHlsManifest } from '../lib/debrid/torbox';
import {
  getDownloadProgressAndMaybeResolve,
  markActiveWatchHash,
  resolveOrQueueSource,
} from '../lib/streamResolver';
import { requireActiveUser } from '../middleware/auth';
import type { AppBindings, AppEnv } from '../types';

export const streamRoutes = new Hono<AppEnv>();

streamRoutes.use('/stream/*', requireActiveUser);

function formatReleaseDate(date?: string | null): string {
  const parsed = date && /^\d{4}-\d{2}-\d{2}/.test(date) ? new Date(`${date.slice(0, 10)}T12:00:00Z`) : null;
  return parsed
    ? parsed.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
    : 'soon';
}

streamRoutes.post('/stream/resolve', async (c) => {
  const user = c.get('user')!;
  const body = await c.req.json<StreamResolveRequest>().catch(() => null);
  if (
    !body ||
    !Number.isInteger(body.tmdbId) ||
    body.tmdbId <= 0 ||
    (body.mediaType !== 'movie' && body.mediaType !== 'tv')
  ) {
    return c.json({ error: 'Invalid stream resolution request.', code: 'INVALID_INPUT' }, 400);
  }

  if (
    body.mediaType === 'tv' &&
    (!Number.isInteger(body.season) || body.season! < 0 || !Number.isInteger(body.episode) || body.episode! <= 0)
  ) {
    return c.json(
      { error: 'TV stream resolution requires valid season and episode numbers.', code: 'INVALID_INPUT' },
      400,
    );
  }

  const provider = tryGetDebridProvider(c.env);
  const libraryEnabled = isJellyfinConfigured(c.env);
  if (!provider && !libraryEnabled) {
    return c.json({ error: 'No media server or debrid service is configured on this server.', code: 'DEBRID_NOT_CONFIGURED' }, 503);
  }

  const profileMode = await resolveRequestedProfileKidsMode(
    c.env.DB,
    user.id,
    c.req.header('X-Profile-Id') || body.profileId,
    c.req.header('X-Profile-Unlock'),
  );
  if (!profileMode.ok) {
    return c.json({ error: 'Profile access denied.', code: 'FORBIDDEN' }, 403);
  }

  let details: MediaDetails | null = null;
  const ctx = getExecutionContextSafe(c);
  // Episode names and air dates sharpen file matching and place anime episodes in the right cour.
  // Fetched alongside the title details instead of after them.
  const seasonDetailsPromise: Promise<SeasonDetails | null> = body.mediaType === 'tv' && typeof body.season === 'number'
    ? getSeasonDetails(c.env, body.tmdbId, body.season, ctx).catch(() => null)
    : Promise.resolve(null);

  if (profileMode.kidsSafe) {
    try {
      details = await getMediaDetails(c.env, body.mediaType, body.tmdbId, true, ctx);
    } catch (err) {
      const message =
        err instanceof KidsRestrictedError
          ? err.message
          : 'Unable to verify content rating for this Kids profile.';
      return c.json({ error: message, code: 'KIDS_RESTRICTED' }, 403);
    }
  } else {
    try {
      details = await getMediaDetails(c.env, body.mediaType, body.tmdbId, false, ctx);
    } catch {
      // Proceed even if TMDB details lookup fails when caller supplied basic metadata
    }
  }

  const imdbId = details?.imdbId ?? (typeof body.imdbId === 'string' ? body.imdbId : undefined);
  const title = details?.title ?? (typeof body.title === 'string' ? body.title : undefined);
  const resolvedIsAnime = details?.isAnime ?? Boolean(body.isAnime);
  const year = details?.releaseDate ? Number(details.releaseDate.slice(0, 4)) : body.year;
  const seasonAirDate = details?.seasons?.find((season) => season.seasonNumber === body.season)?.airDate;
  const runtimeMinutes = body.mediaType === 'movie' ? details?.runtime : undefined;
  const isUnreleased = body.mediaType === 'movie' && Boolean(
    details?.releaseDate && Date.parse(details.releaseDate) > Date.now(),
  );
  const seasonDetails = await seasonDetailsPromise;

  const matchedEpisode =
    body.mediaType === 'tv' && typeof body.episode === 'number'
      ? seasonDetails?.episodes?.find((ep) => ep.episodeNumber === body.episode)
      : undefined;
  const episodeName = matchedEpisode?.name?.trim() || body.episodeName?.trim() || undefined;
  const episodeYear =
    matchedEpisode?.airDate && /^\d{4}/.test(matchedEpisode.airDate)
      ? Number(matchedEpisode.airDate.slice(0, 4))
      : undefined;

  const numbering =
    body.mediaType === 'tv'
      ? resolveEpisodeNumbering(
          details?.seasons,
          body.season,
          body.episode,
          seasonDetails?.episodes,
        )
      : { isRolling: false };

  const audioLanguages = audioLanguagesForTitle(profileMode.preferences, details?.originalLanguage, resolvedIsAnime);

  // The owner's own media server copy plays first (full quality, no debrid slot used) when it has the
  // profile's audio language. Release sources are still searched so there's always a choice, and a
  // release in the right language wins when the library copy doesn't have it.
  let librarySource: StreamSource | null = null;
  let libraryMatch: Awaited<ReturnType<typeof findLibraryMatch>> = null;
  let libraryFirst = false;
  if (libraryEnabled) {
    const match = await findLibraryMatch(c.env, {
      mediaType: body.mediaType, tmdbId: body.tmdbId, title, season: body.season, episode: body.episode,
    }).catch((err) => {
      console.error(JSON.stringify({ message: 'library lookup failed', error: err instanceof Error ? err.message : String(err) }));
      return null;
    });
    librarySource = match ? libraryStreamSource(match) : null;
    libraryMatch = match;
    // Files that don't label their audio are assumed to be in the title's original language, the
    // same rule release ranking uses for untagged releases (so an unlabeled anime file is Japanese).
    const libraryLanguages = match ? (libraryAudioLanguages(match) ?? [details?.originalLanguage ?? 'und']) : [];
    const libraryHasPreferredAudio = !audioLanguages[0] || libraryLanguages.includes(audioLanguages[0]);
    libraryFirst = Boolean(match && librarySource && (
      body.preferredSourceId === librarySource.id || (!body.preferredSourceId && libraryHasPreferredAudio)
    ));
    if (match && librarySource && !provider) {
      return c.json(await libraryReadyResponse(c.env, match, librarySource, audioLanguages));
    }
    if (!provider) {
      const requestable = activeRequestProvider(c.env) !== null;
      return c.json({
        error: requestable
          ? 'This title isn’t in your library yet. Request it from the title page.'
          : 'This title isn’t in your library.',
        code: 'NOT_IN_LIBRARY',
        details: { requestable },
      }, 404);
    }
  }
  if (!provider) {
    return c.json({ error: 'No debrid service is configured on this server.', code: 'DEBRID_NOT_CONFIGURED' }, 503);
  }

  const namesakeEpisodeTitles = body.mediaType === 'tv' && title && typeof body.season === 'number' && body.season > 0 &&
    typeof body.episode === 'number'
    ? await getNamesakeEpisodeTitles(c.env, { tmdbId: body.tmdbId, title, season: body.season, episode: body.episode, episodeName }, ctx)
    : [];
  const scrapeQuery: ScrapeQuery = {
      tmdbId: body.tmdbId,
      imdbId,
      mediaType: body.mediaType,
      season: body.season,
      episode: body.episode,
      relativeEpisode: numbering.relativeEpisode,
      absoluteEpisode: numbering.absoluteEpisode,
      episodeName,
      episodeYear,
      isRolling: numbering.isRolling,
      title,
      originalTitle: details?.originalTitle ?? null,
      alternativeTitles: details?.alternativeTitles,
      year,
      seasonYear: seasonAirDate ? Number(seasonAirDate.slice(0, 4)) : undefined,
      isAnime: resolvedIsAnime,
      runtimeMinutes,
      isUnreleased,
      originalLanguage: details?.originalLanguage ?? null,
      namesakeEpisodeTitles,
      episodeAirDate: matchedEpisode?.airDate ?? null,
      episodeRuntimeMinutes: matchedEpisode?.runtime ?? details?.runtime ?? null,
      seasonEpisodes: seasonDetails?.episodes?.map((ep) => ({ episodeNumber: ep.episodeNumber, airDate: ep.airDate })),
      tmdbSeasons: details?.seasons?.map((season) => season.seasonNumber),
  };
  const [ranked, identity] = await Promise.all([
    discoverRankedSources(c.env, scrapeQuery, ctx, profileMode.preferences),
    resolveEpisodeIdentity(scrapeQuery, ctx),
  ]);

  if (libraryFirst && libraryMatch && librarySource) {
    return c.json(await libraryReadyResponse(c.env, libraryMatch, librarySource, audioLanguages, ranked));
  }
  if (ranked.length === 0 && libraryMatch && librarySource) {
    return c.json(await libraryReadyResponse(c.env, libraryMatch, librarySource, audioLanguages));
  }
  if (ranked.length === 0) {
    return c.json(
      {
        error: isUnreleased
          ? body.searchEarly
            ? `No early copy of ${title ?? 'this title'} has turned up yet. It comes out ${formatReleaseDate(details?.releaseDate)}; try again later.`
            : `${title ?? 'This title'} comes out ${formatReleaseDate(details?.releaseDate)}. Copies usually appear once it reaches theaters or streaming.`
          : `No sources playable with ${provider.label} were found for this title.`,
        code: 'NO_SOURCES_FOUND',
      },
      404,
    );
  }

  const fileMatch = {
    absoluteEpisode: numbering.absoluteEpisode,
    relativeEpisode: numbering.relativeEpisode,
    episodeName,
    title,
    isAnime: resolvedIsAnime,
    runtimeMinutes,
    alternateEpisodes: identity.aliases,
    rejectFile: identity.otherArcPhrases.length
      ? (path: string) => labelHasPhrase(path, identity.otherArcPhrases)
      : undefined,
  };

  // Skip cached releases whose file list has no video for this movie/episode (e.g. a .zip batch),
  // so they are never added to the debrid account or shown as options.
  let playable = ranked;
  if (provider.cachedFiles) {
    const probe = ranked.filter((s) => s.cached && s.infoHash && s.sourceType !== 'library').slice(0, 10);
    const lists = await provider.cachedFiles('torrent', probe.filter((s) => s.sourceType === 'torrent').map((s) => s.infoHash!));
    const unplayable = new Set(probe
      .filter((s) => {
        const files = lists.get(s.infoHash!.toLowerCase());
        return files && files.length > 0 && !selectBestVideoFile(files, body.season, body.episode, fileMatch);
      })
      .map((s) => s.id));
    playable = ranked.filter((s) => !unplayable.has(s.id));
  }
  // Nothing better turned up: play the library copy after all.
  if (playable.length === 0 && libraryMatch && librarySource) {
    return c.json(await libraryReadyResponse(c.env, libraryMatch, librarySource, audioLanguages));
  }
  // Every release found is a pack without this video, a trailer, or bait such as a disguised .exe.
  if (playable.length === 0) {
    return c.json({
      error: isUnreleased
        ? `${title ?? 'This title'} comes out ${formatReleaseDate(details?.releaseDate)}. Only fake or incomplete releases exist so far.`
        : 'Only fake or incomplete releases were found for this title.',
      code: 'NO_SOURCES_FOUND',
    }, 404);
  }

  // Source IDs include the scraper that found the release, and a later search can surface the same
  // torrent through another one, so fall back to matching the torrent itself.
  const requestedHash = body.preferredSourceId?.match(/(?:^|_)([a-f0-9]{40})(?:_|$)/i)?.[1]?.toLowerCase();
  const preferred = body.preferredSourceId
    ? playable.find((s) => s.id === body.preferredSourceId) ??
      (requestedHash ? playable.find((s) => s.infoHash?.toLowerCase() === requestedHash) : undefined)
    : undefined;
  if (body.preferredSourceId && !preferred) {
    return c.json({ error: 'That source is no longer available. Pick another one.', code: 'SOURCE_UNAVAILABLE', details: { alternatives: playable } }, 404);
  }
  // A source the viewer picked is tried on its own, so a failure is reported instead of silently
  // playing a different release.
  const attemptOrder = preferred ? [preferred] : playable;
  const clientIp = c.req.header('CF-Connecting-IP') || undefined;
  const MAX_ATTEMPTS = 3;
  let lastError: unknown;

  // If a release turns out not to contain a playable file, quietly move on to the next one.
  for (const [attempt, source] of attemptOrder.slice(0, MAX_ATTEMPTS).entries()) {
    const alternatives = [...playable.filter((s) => s.id !== source.id), ...(librarySource ? [librarySource] : [])];
    try {
      const resolved = await resolveOrQueueSource(c.env, source, alternatives, {
        season: body.season,
        episode: body.episode,
        relativeEpisode: numbering.relativeEpisode,
        absoluteEpisode: numbering.absoluteEpisode,
        episodeName,
        title,
        clientIp,
        preferredAudioIndex: body.preferredAudioIndex,
        preferredAudioLanguages: audioLanguages,
        directPlayback: body.directPlayback === true,
        isAnime: resolvedIsAnime,
        runtimeMinutes,
        alternateEpisodes: identity.aliases,
        otherArcPhrases: identity.otherArcPhrases,
        ctx,
      }, provider);
      if (resolved.status === 'ready') {
        resolved.castPlaybackUrl = await createCastPlaybackUrl(c.env, resolved.playbackUrl);
      }
      return c.json(resolved);
    } catch (err) {
      lastError = err;
      console.error(JSON.stringify({
        message: 'stream resolution failed',
        tmdbId: body.tmdbId,
        sourceId: source.id,
        attempt: attempt + 1,
        error: err instanceof Error ? err.message : String(err),
      }));
      if (!(err instanceof InvalidVideoSourceError)) break;
    }
  }

  return c.json(
    {
      error: lastError instanceof Error ? lastError.message : `Failed to resolve stream via ${provider.label}.`,
      code: 'STREAM_RESOLVE_FAILED',
      details: { alternatives: playable.slice(1) },
    },
    502,
  );
});

streamRoutes.get('/stream/status/:downloadId', async (c) => {
  const downloadId = c.req.param('downloadId');
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(downloadId)) {
    return c.json({ error: 'Invalid download ID.', code: 'INVALID_INPUT' }, 400);
  }
  const provider = tryGetDebridProvider(c.env);
  if (!provider) {
    return c.json({ error: 'No debrid service is configured on this server.', code: 'DEBRID_NOT_CONFIGURED' }, 503);
  }

  const mediaType = c.req.query('mediaType') === 'usenet' ? 'usenet' : 'torrent';
  const seasonParam = c.req.query('season');
  const episodeParam = c.req.query('episode');
  const season = seasonParam !== undefined ? Number.parseInt(seasonParam, 10) : undefined;
  const episode = episodeParam !== undefined ? Number.parseInt(episodeParam, 10) : undefined;
  const clientIp = c.req.header('CF-Connecting-IP') || undefined;

  try {
    const status = await getDownloadProgressAndMaybeResolve(c.env, downloadId, mediaType, {
      season: Number.isFinite(season) ? season : undefined,
      episode: Number.isFinite(episode) ? episode : undefined,
      clientIp,
    }, provider);
    if (!status) return c.json({ error: `${provider.label} download not found.`, code: 'NOT_FOUND' }, 404);
    status.castPlaybackUrl = await createCastPlaybackUrl(c.env, status.playbackUrl);
    return c.json(status);
  } catch (err) {
    if (err instanceof DebridDownloadFailedError) {
      return c.json({ error: `${provider.label} could not finish this download.`, code: DOWNLOAD_FAILED }, 409);
    }
    return c.json({ error: `${provider.label} download status is temporarily unavailable.`, code: 'DEBRID_UNAVAILABLE' }, 503);
  }
});

/** Relay a direct download whose real URL carries a secret, passing Range requests through for seeking. */
streamRoutes.get('/stream/direct/:handle', (c) => proxyDirectDownload(c.env, c.req.param('handle'), c.req.header('Range')));

streamRoutes.get('/stream/hls/:manifestId/playlist.m3u8', (c) => proxyHlsManifest(c.env, c.req.param('manifestId').trim()));

streamRoutes.post('/stream/heartbeat', async (c) => {
  const body = await c.req.json<{ infoHash?: string }>().catch(() => ({}) as { infoHash?: string });
  if (body.infoHash) {
    await markActiveWatchHash(c.env.CACHE, body.infoHash);
  }
  return c.json({ ok: true });
});

async function libraryReadyResponse(
  env: AppBindings,
  match: NonNullable<Awaited<ReturnType<typeof findLibraryMatch>>>,
  source: StreamSource,
  audioLanguages: string[],
  alternatives: StreamSource[] = [],
): Promise<StreamResolveReadyResponse> {
  const playbackUrl = await libraryPlaybackUrl(env, match, audioLanguages);
  return {
    status: 'ready',
    provider: 'jellyfin',
    playbackUrl,
    playbackFormat: 'hls',
    castPlaybackUrl: await createCastPlaybackUrl(env, playbackUrl),
    selectedSource: source,
    alternatives,
    downloadId: match.itemId,
    fileId: match.mediaSource.Id,
    mediaType: 'library',
  };
}
