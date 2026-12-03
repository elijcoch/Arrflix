import { Hono } from 'hono';
import { getExecutionContextSafe } from '../lib/edgeCache';
import { fetchAndConvertSubtitleVtt, searchExternalSubtitles } from '../lib/subtitles';
import { getMediaDetails } from '../lib/tmdb';
import { requireActiveUser } from '../middleware/auth';
import type { AppEnv } from '../types';

export const subtitleRoutes = new Hono<AppEnv>();

subtitleRoutes.use('/subtitles/*', requireActiveUser);
subtitleRoutes.use('/subtitles', requireActiveUser);

subtitleRoutes.get('/subtitles', async (c) => {
  const tmdbId = Number.parseInt(c.req.query('tmdbId') || '', 10);
  const mediaType = c.req.query('mediaType') === 'tv' ? 'tv' : 'movie';
  const seasonParam = c.req.query('season');
  const episodeParam = c.req.query('episode');
  const requestedLanguages = (c.req.query('lang') || 'en').toLowerCase();
  const languages = /^[a-z]{2}(,[a-z]{2}){0,4}$/.test(requestedLanguages) ? requestedLanguages : 'en';
  const release = c.req.query('release')?.slice(0, 300) || null;
  const movieHash = c.req.query('hash') || null;
  let imdbId = c.req.query('imdbId') || null;

  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    return c.json({ error: 'Valid tmdbId is required.', code: 'INVALID_INPUT' }, 400);
  }

  const season = seasonParam !== undefined ? Number.parseInt(seasonParam, 10) : undefined;
  const episode = episodeParam !== undefined ? Number.parseInt(episodeParam, 10) : undefined;
  const ctx = getExecutionContextSafe(c);

  if (!imdbId) {
    try {
      const details = await getMediaDetails(c.env, mediaType, tmdbId, false, ctx);
      imdbId = details.imdbId ?? null;
    } catch {
      // Search by tmdbId directly if details unavailable
    }
  }

  const tracks = await searchExternalSubtitles(
    c.env,
    {
      tmdbId,
      mediaType,
      imdbId,
      season: Number.isFinite(season) ? season : undefined,
      episode: Number.isFinite(episode) ? episode : undefined,
      languages,
      release,
      movieHash,
    },
    ctx,
  );

  c.header('Cache-Control', 'private, max-age=1800');
  return c.json({ tracks });
});

subtitleRoutes.get('/subtitles/vtt', async (c) => {
  const provider = c.req.query('provider');
  const fileId = c.req.query('fileId');
  const link = c.req.query('link');
  const seasonParam = c.req.query('season');
  const episodeParam = c.req.query('episode');
  const release = c.req.query('release');
  const season = seasonParam !== undefined ? Number.parseInt(seasonParam, 10) : undefined;
  const episode = episodeParam !== undefined ? Number.parseInt(episodeParam, 10) : undefined;

  if (provider !== 'opensubtitles' && provider !== 'subdl') {
    return c.json({ error: 'Unsupported subtitle provider.', code: 'INVALID_INPUT' }, 400);
  }

  try {
    const vtt = await fetchAndConvertSubtitleVtt(
      c.env,
      {
        provider,
        fileId,
        link,
        season: Number.isFinite(season) ? season : undefined,
        episode: Number.isFinite(episode) ? episode : undefined,
        release: release || undefined,
      },
      getExecutionContextSafe(c),
    );
    return new Response(vtt, {
      status: 200,
      headers: {
        'Content-Type': 'text/vtt; charset=utf-8',
        'Cache-Control': 'private, max-age=3600',
      },
    });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Failed to fetch subtitle track.',
        code: 'SUBTITLE_FETCH_FAILED',
      },
      502,
    );
  }
});
