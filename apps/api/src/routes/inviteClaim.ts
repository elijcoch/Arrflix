import type { ClaimInviteResponse } from '@arrflix/shared';
import { Hono } from 'hono';
import { isAccessConfigured, syncEmailToCloudflareAccessPolicy } from '../lib/access';
import { createSession, setSessionCookie } from '../lib/sessions';
import { isOwnerEmail } from '../lib/owner';
import { WORDMARK_DATA_URI, WORDMARK_HEIGHT, WORDMARK_WIDTH } from '../lib/wordmarkAsset';
import type { AppEnv } from '../types';

export const inviteClaimRoutes = new Hono<AppEnv>();
const tokenPattern = /^[a-f0-9]{48}$/;
const emailPattern = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
const gone = { error: 'This invite link has expired or already been used.' };

function invitePage(available: boolean, nonce: string) {
  const content = available ? `
    <h1>Join Arrflix</h1>
    <p>Enter the email address you’ll use to sign in.</p>
    <form>
      <label for="email">Email address</label>
      <input id="email" name="email" type="email" autocomplete="email" maxlength="254" required>
      <button type="submit" disabled>Continue to Arrflix</button>
    </form>
    <p id="status" role="status"></p>
    <noscript><p>Enable JavaScript to claim this invite.</p></noscript>
    <script nonce="${nonce}">
      const form = document.querySelector('form');
      const status = document.getElementById('status');
      const button = form.querySelector('button');
      button.disabled = false;
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (button.disabled) return;
        button.disabled = true;
        status.textContent = 'Preparing your access…';
        try {
          const result = await fetch(location.pathname + '/claim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: form.elements.email.value }),
          });
          const payload = await result.json();
          if (!result.ok || !payload.ok) {
            status.textContent = payload.error || 'Could not claim the invite. Try again.';
            button.disabled = result.status === 410;
            return;
          }
          form.hidden = true;
          status.textContent = payload.signedIn
            ? 'You’re in! Opening Arrflix…'
            : 'You’re in! Enter your email on the next screen to get your login code.';
          setTimeout(() => location.replace(payload.redirectUrl), 1800);
        } catch {
          status.textContent = 'Could not reach Arrflix. Try again.';
          button.disabled = false;
        }
      });
    </script>` : `
    <h1>Invite Expired or Already Used</h1>
    <p>Ask the person who invited you for a new link.</p>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="dark"><title>${available ? 'Join Arrflix' : 'Invite unavailable'} · Arrflix</title>
  <style nonce="${nonce}">
    *, *::before, *::after { box-sizing: border-box; }
    body { margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 1rem; background: #141414; color: #fff; font: 1rem/1.5 system-ui, sans-serif; }
    main { width: min(100%, 27rem); padding: clamp(1.25rem, 6vw, 2.5rem); border: 1px solid #ffffff24; border-radius: .65rem; background: #181818; }
    .brand { display: block; width: auto; height: 2rem; max-width: 100%; }
    h1 { margin: 1rem 0 .25rem; line-height: 1.15; }
    p { color: #b3b3b3; margin: .6rem 0 0; }
    form { margin-top: 1.5rem; }
    label { display: block; font-weight: 600; }
    input, button { width: 100%; min-height: 44px; border-radius: .25rem; font: inherit; }
    input { margin-top: .4rem; padding: .65rem .75rem; border: 1px solid #888; background: #141414; color: #fff; }
    button { margin-top: 1rem; border: 0; padding: .65rem .75rem; background: #e50914; color: #fff; font-weight: 700; cursor: pointer; }
    button:hover:not(:disabled) { box-shadow: inset 0 0 0 1px #fff9; }
    button:disabled { opacity: .65; cursor: default; }
    :focus-visible { outline: 2px solid #fff; outline-offset: 3px; }
    #status:empty { display: none; }
  </style></head><body><main><img class="brand" src="${WORDMARK_DATA_URI}" width="${WORDMARK_WIDTH}" height="${WORDMARK_HEIGHT}" alt="Arrflix">${content}</main></body></html>`;
}

inviteClaimRoutes.use('/invite/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  c.header('X-Content-Type-Options', 'nosniff');
  await next();
});

inviteClaimRoutes.get('/invite/:token', async (c) => {
  const token = c.req.param('token');
  const available = tokenPattern.test(token) && Boolean(await c.env.DB.prepare(`
    SELECT 1 FROM invites
    WHERE token = ? AND claim_mode = 'link' AND revoked = 0 AND used_by IS NULL
      AND julianday(expires_at) > julianday('now')
      AND (used_at IS NULL OR (claim_id IS NOT NULL AND julianday(used_at) <= julianday('now', '-2 minutes')))
  `).bind(token).first());
  const nonce = crypto.randomUUID();
  c.header('Content-Security-Policy', `default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
  return c.html(invitePage(available, nonce), available ? 200 : 404);
});

inviteClaimRoutes.post('/invite/:token/claim', async (c) => {
  const token = c.req.param('token');
  if (!tokenPattern.test(token)) return c.json(gone, 410);

  const requestOrigin = new URL(c.req.url).origin;
  const redirectUrl = new URL('/', c.env.ALLOWED_ORIGIN?.trim() || requestOrigin).href;
  const origin = c.req.header('Origin');
  if (origin && origin !== requestOrigin) return c.json({ error: 'Open the invite link to claim it.' }, 403);

  const body = await c.req.json<{ email?: unknown }>().catch(() => null);
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!emailPattern.test(email) || email.length > 254 || isOwnerEmail(c.env, email)) {
    return c.json({ error: 'Enter a valid email address for this invite.' }, 400);
  }

  const db = c.env.DB;
  const claimId = crypto.randomUUID();
  const reserved = await db.prepare(`
    UPDATE invites SET email = ?, used_at = CURRENT_TIMESTAMP, claim_id = ?
    WHERE token = ? AND claim_mode = 'link' AND revoked = 0 AND used_by IS NULL
      AND julianday(expires_at) > julianday('now')
      AND (used_at IS NULL OR (claim_id IS NOT NULL AND email = ? AND julianday(used_at) <= julianday('now', '-2 minutes')))
  `).bind(email, claimId, token, email).run();
  if (reserved.meta.changes !== 1) return c.json(gone, 410);

  const release = () => db.prepare(`
    UPDATE invites SET email = NULL, used_at = NULL, claim_id = NULL
    WHERE token = ? AND claim_id = ? AND used_by IS NULL
  `).bind(token, claimId).run();

  try {
    const accessEnabled = isAccessConfigured(c.env);
    const account = await db.prepare('SELECT status FROM users WHERE email = ?').bind(email).first<{ status: string }>();
    if (account?.status === 'revoked') {
      await release();
      return c.json({ error: 'This address cannot claim the invite. Contact the person who invited you.' }, 403);
    }
    // Without Access verifying the address, an invite may only create a new account; otherwise
    // anyone holding a link could type an existing member's email and sign in as them.
    if (account && !accessEnabled) {
      await release();
      return c.json({ error: 'This email already has an Arrflix account. Sign in instead, or ask for a pairing code.' }, 409);
    }

    if (accessEnabled) {
      const { synced } = await syncEmailToCloudflareAccessPolicy(c.env, email);
      if (!synced) {
        await release();
        return c.json({ error: 'Could not set up your sign-in. Try this invite again.' }, 502);
      }
    }

    // The membership and completed claim commit together, after Access accepts the email.
    const [, claimed] = await db.batch([
      db.prepare(`
        INSERT INTO users (id, email, role, status)
        SELECT ?, email, 'member', 'active' FROM invites WHERE token = ? AND claim_id = ? AND revoked = 0
        ON CONFLICT(email) DO NOTHING
      `).bind(crypto.randomUUID(), token, claimId),
      db.prepare(`
        UPDATE invites
        SET used_by = (SELECT id FROM users WHERE email = invites.email AND status = 'active'),
            used_at = CURRENT_TIMESTAMP, claim_id = NULL
        WHERE token = ? AND claim_id = ? AND revoked = 0
          AND EXISTS (SELECT 1 FROM users WHERE email = invites.email AND status = 'active')
      `).bind(token, claimId),
    ]);
    if (claimed?.meta.changes !== 1) {
      await release();
      return c.json(gone, 410);
    }

    if (!accessEnabled) {
      const user = await db.prepare("SELECT id FROM users WHERE email = ? AND status = 'active'").bind(email).first<{ id: string }>();
      if (user) {
        setSessionCookie(c, await createSession(db, user.id, 'Web browser'));
        return c.json({ ok: true, redirectUrl, signedIn: true } satisfies ClaimInviteResponse);
      }
    }
    return c.json({ ok: true, redirectUrl, signedIn: false } satisfies ClaimInviteResponse);
  } catch {
    await release();
    return c.json({ error: 'Could not finish claiming your invite. Try again.' }, 503);
  }
});
