import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { runDebridCleanup } from './lib/debridAdmin';
import { authMiddleware } from './middleware/auth';
import { adminRoutes } from './routes/admin';
import { castMediaRoutes } from './routes/castMedia';
import { authRoutes } from './routes/auth';
import { historyRoutes } from './routes/history';
import { inviteClaimRoutes } from './routes/inviteClaim';
import { libraryRoutes } from './routes/library';
import { liveRoutes } from './routes/live';
import { myListRoutes } from './routes/myList';
import { profileRoutes } from './routes/profiles';
import { sessionRoutes } from './routes/session';
import { streamRoutes } from './routes/stream';
import { subtitleRoutes } from './routes/subtitles';
import { tmdbRoutes } from './routes/tmdb';
import type { AppEnv } from './types';

export const app = new Hono<AppEnv>();

app.route('/', castMediaRoutes);

app.use('/api/*', async (c, next) => {
  const allowedOrigin = c.env.ALLOWED_ORIGIN?.trim();
  if (!allowedOrigin) {
    await next();
    return;
  }

  const corsMiddleware = cors({
    origin: allowedOrigin,
    allowHeaders: ['Content-Type', 'Authorization', 'Cf-Access-Jwt-Assertion', 'X-Dev-User-Email', 'X-Profile-Id', 'X-Profile-Unlock'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
  });
  return corsMiddleware(c, next);
});

app.use('/api/*', async (c, next) => {
  const path = c.req.path;
  if (
    path.startsWith('/api/auth') ||
    path.startsWith('/api/invite') ||
    path.startsWith('/api/profiles') ||
    path.startsWith('/api/my-list') ||
    path.startsWith('/api/history') ||
    path.startsWith('/api/admin') ||
    path.startsWith('/api/stream')
  ) {
    c.header('Cache-Control', 'no-store');
  }
  await next();
});

app.get('/api/health', async (c) => {
  const row = await c.env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>();

  return c.json({
    ok: row?.ok === 1,
    service: c.env.APP_NAME || 'Arrflix',
    timestamp: new Date().toISOString(),
  });
});

app.route('/api', inviteClaimRoutes);
app.route('/api', sessionRoutes);
app.use('/api/*', authMiddleware);

app.route('/api', authRoutes);
app.route('/api', profileRoutes);
app.route('/api', historyRoutes);
app.route('/api', myListRoutes);
app.route('/api', tmdbRoutes);
app.route('/api', streamRoutes);
app.route('/api', subtitleRoutes);
app.route('/api', libraryRoutes);
app.route('/api', liveRoutes);
app.route('/api', adminRoutes);

app.notFound((c) => {
  return c.json({ error: 'API route not found.', code: 'NOT_FOUND' }, 404);
});

app.onError((err, c) => {
  console.error(
    JSON.stringify({
      message: 'unhandled api error',
      path: c.req.path.startsWith('/api/invite/') ? '/api/invite/[token]' : c.req.path,
      method: c.req.method,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  return c.json({ error: 'Internal server error.', code: 'INTERNAL_ERROR' }, 500);
});

export default {
  fetch: app.fetch,
  async scheduled(
    controller: ScheduledController,
    env: AppEnv['Bindings'],
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      runDebridCleanup(env)
        .then((result) => {
          console.log(
            JSON.stringify({
              message: 'scheduled debrid cleanup completed',
              cron: controller.cron,
              ...result,
            }),
          );
        })
        .catch((err) => {
          console.error(
            JSON.stringify({
              message: 'scheduled debrid cleanup failed',
              cron: controller.cron,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }),
    );
  },
} satisfies ExportedHandler<AppEnv['Bindings']>;
