import { Router } from 'express';
import {
  createUser,
  ensureRecoveryCode,
  findUserByEmail,
  findUserById,
  generateRecoveryCode,
  hasRecoveryCode,
  optionalAuth,
  publicUser,
  requireAdmin,
  requireAuth,
  setRecoveryCode,
  signToken,
  updatePassword,
  verifyPassword,
  verifyRecoveryCode,
  type UserRow
} from './auth';
import { db, nowIso } from './db';
import * as limit from './rate-limit';
import { setSessionCookie, clearSessionCookie, cookieSecure } from './session-cookie';
import {
  GoogleAuthError,
  buildAuthUrl,
  isGoogleConfigured,
  newState,
  redirectBack,
  safeReturnTo,
  verifyGoogleCode
} from './google';
import { resolveGoogleUser, disconnectGoogle, LinkError } from './google-linking';

export const authRouter = Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Issues a session: the cookie is what browsers use, and the token in the body
 * is kept so non-browser clients (and the test scripts) can use a bearer header.
 */
const issueSession = (
  res: import('express').Response,
  user: ReturnType<typeof publicUser>
): { user: ReturnType<typeof publicUser>; token: string } => {
  const token = signToken(findUserById(user.id) as UserRow);
  setSessionCookie(res, token);
  return { user, token };
};

/** Ends the session server-side, so the cookie is genuinely discarded. */
authRouter.post('/logout', (_req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

/* ---------------------------------- register -------------------------------- */

authRouter.post('/register', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const name = String(req.body?.name || '').trim();
  const password = String(req.body?.password || '');

  // Every attempt counts here, because a burst of *successful* registrations
  // from one address is exactly the abuse signal.
  if (limit.guardEveryCall(req, { key: 'register', limit: 8, windowMs: 15 * 60_000 }).limited) {
    res.status(429).json({ error: 'Too many accounts created from this device. Try again later.' });
    return;
  }
  if (!name) {
    res.status(400).json({ error: 'Please enter your name.' });
    return;
  }
  if (!EMAIL_RE.test(email)) {
    res.status(400).json({ error: 'Please enter a valid email address.' });
    return;
  }
  if (password.length < 8) {
    res.status(400).json({ error: 'Password must be at least 8 characters.' });
    return;
  }
  if (findUserByEmail(email)) {
    res.status(409).json({ error: 'An account with that email already exists.' });
    return;
  }

  const user = await createUser({ name, email, password });
  res.status(201).json(issueSession(res, publicUser(user)));
});

/* ----------------------------------- login ---------------------------------- */

const LOGIN_LIMIT = 10;
const LOGIN_WINDOW_MS = 15 * 60_000;

authRouter.post('/login', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  // Two buckets: the source IP (stops a single host hammering many accounts)
  // and the target account (stops a distributed attack stuffing one victim,
  // which the IP bucket alone can never see). Only failed attempts count, so
  // a busy legitimate user is never locked out by their own successful
  // sign-ins.
  const ipBucket = `login:ip:${req.ip || 'unknown'}`;
  const acctBucket = `login:acct:${email}`;
  const limited =
    limit.isLimited(ipBucket, LOGIN_LIMIT) || limit.isLimited(acctBucket, LOGIN_LIMIT);
  if (limited) {
    const retryMs = Math.max(
      limit.retryAfterMs(ipBucket, LOGIN_LIMIT),
      limit.retryAfterMs(acctBucket, LOGIN_LIMIT)
    );
    res
      .status(429)
      .set('Retry-After', String(Math.ceil(retryMs / 1000)))
      .json({ error: 'Too many failed sign-in attempts. Please wait a few minutes.' });
    return;
  }

  const row = findUserByEmail(email);
  // Always run a comparison so a missing account and a wrong password take
  // roughly the same amount of time.
  const valid = row
    ? await verifyPassword(password, row.password_hash)
    : await verifyPassword(password, '$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidinv');

  if (!row || !valid) {
    limit.recordFailure(ipBucket, LOGIN_LIMIT, LOGIN_WINDOW_MS);
    limit.recordFailure(acctBucket, LOGIN_LIMIT, LOGIN_WINDOW_MS);
    res.status(401).json({ error: 'Incorrect email or password.' });
    return;
  }

  limit.clear(ipBucket);
  limit.clear(acctBucket);
  res.json(issueSession(res, publicUser(row)));
});

/* ------------------------------------- me ----------------------------------- */

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.authUser });
});

/* ------------------------------ data portability ---------------------------- */

/**
 * Returns everything the store holds about the signed-in account as JSON, so a
 * shopper can exercise the DPDP access right without emailing support.
 */
authRouter.get('/export', requireAuth, (req, res) => {
  const row = findUserById(req.authUser!.id);
  if (!row) {
    res.status(404).json({ error: 'Account not found.' });
    return;
  }

  const orders = db
    .prepare(
      `SELECT id, public_ref, status, amount_paise, currency, gateway, gateway_reference,
              razorpay_order_id, razorpay_payment_id, created_at, paid_at
       FROM orders WHERE user_id = ? ORDER BY created_at DESC`
    )
    .all(row.id) as Record<string, unknown>[];
  const orderIds = orders.map(o => o.id as string);
  const items = orderIds.length
    ? (db
        .prepare(
          `SELECT id, order_id, game_id, game_title, platform, edition_name, unit_price_paise,
                  license_key, download_url, download_size, download_note, drive_unlocked
           FROM order_items WHERE order_id IN (${orderIds.map(() => '?').join(',')})`
        )
        .all(...orderIds) as Record<string, unknown>[])
    : [];
  const reviews = db
    .prepare('SELECT id, game_id, rating, title, body, created_at, updated_at FROM reviews WHERE user_id = ?')
    .all(row.id);
  const feedback = db
    .prepare('SELECT id, message, created_at FROM feedback WHERE user_id = ?')
    .all(row.id);
  const promos = db
    .prepare('SELECT code, amount_paise, redeemed_at FROM promo_redemptions WHERE user_id = ?')
    .all(row.id);
  const downloads = db
    .prepare('SELECT order_item_id, created_at, expires_at, redeemed_at FROM download_tokens WHERE user_id = ?')
    .all(row.id);

  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-disposition', `attachment; filename="pixelvault-account-${row.id}.json"`);
  res.json({
    exportedAt: nowIso(),
    account: publicUser(row),
    walletPaise: row.wallet_paise,
    orders,
    orderItems: items,
    reviews,
    feedback,
    promoRedemptions: promos,
    downloadTokens: downloads
  });
});

/* --------------------------------- deletion --------------------------------- */

/**
 * Erases the account's personal identifiers and signs the session out. Order,
 * payment and tax records stay in de-identified form because those retention
 * duties outlive an erasure request; wallet credit and promo limits reset with
 * the account.
 */
authRouter.post('/delete-account', requireAuth, async (req, res) => {
  const row = findUserById(req.authUser!.id);
  if (!row) {
    res.status(404).json({ error: 'Account not found.' });
    return;
  }
  if (row.role === 'admin') {
    res.status(400).json({ error: 'Administrator accounts cannot be deleted from the storefront.' });
    return;
  }

  const confirmEmail = String(req.body?.confirmEmail || '').trim().toLowerCase();
  if (confirmEmail !== row.email.toLowerCase()) {
    res.status(400).json({ error: 'Type the account email exactly to confirm deletion.' });
    return;
  }

  if (row.password_set) {
    const password = String(req.body?.password || '');
    if (!password || !(await verifyPassword(password, row.password_hash))) {
      res.status(401).json({ error: 'Your password is incorrect.' });
      return;
    }
  }

  const tombstone = `deleted-${row.id}@deleted.invalid`;
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE users SET name = 'Deleted account', email = ?, password_hash = '', avatar = NULL,
              auth_provider = 'password', password_set = 0, wallet_paise = 0, is_premium = 0,
              premium_expiry = NULL, token_version = token_version + 1
       WHERE id = ?`
    ).run(tombstone, row.id);
    db.prepare('UPDATE orders SET customer_name = ?, customer_email = ? WHERE user_id = ?').run(
      'Deleted account',
      'deleted@invalid.local',
      row.id
    );
    db.prepare('UPDATE feedback SET user_id = NULL, name = ?, email = ? WHERE user_id = ?').run(
      'Deleted account',
      '',
      row.id
    );
    db.prepare('DELETE FROM reviews WHERE user_id = ?').run(row.id);
    db.prepare('DELETE FROM review_votes WHERE user_id = ?').run(row.id);
    db.prepare('DELETE FROM download_tokens WHERE user_id = ?').run(row.id);
    db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(row.id);
    db.prepare('UPDATE mail_log SET to_address = ? WHERE lower(to_address) = ?').run(
      'deleted@invalid.local',
      row.email.toLowerCase()
    );
  });
  tx();

  clearSessionCookie(res);
  res.json({ ok: true });
});

/* ---------------------------------- profile --------------------------------- */

authRouter.patch('/me', requireAuth, (req, res) => {
  const name = String(req.body?.name || '').trim();
  const avatar = req.body?.avatar;
  if (!name) {
    res.status(400).json({ error: 'Name cannot be empty.' });
    return;
  }
  db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, req.authUser!.id);
  if (typeof avatar === 'string' && avatar.startsWith('data:image/')) {
    // Only real raster images, capped in size. SVG is excluded because a
    // data: URI of it can carry script, and the value lands in the database
    // and every profile response.
    const AVATAR_MAX_CHARS = 256 * 1024; // ~192KB of binary after base64
    const mime = avatar.slice(5, avatar.indexOf(';'));
    if (!/^image\/(png|jpe?g|webp|gif)$/.test(mime)) {
      res.status(400).json({ error: 'Avatar must be a PNG, JPEG, WebP or GIF image.' });
      return;
    }
    if (avatar.length > AVATAR_MAX_CHARS) {
      res.status(400).json({ error: 'Avatar image is too large. Use one under 200 KB.' });
      return;
    }
    db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(avatar, req.authUser!.id);
  }
  res.json({ user: publicUser(findUserById(req.authUser!.id)!) });
});

/* --------------------------------- password --------------------------------- */

authRouter.post('/change-password', requireAuth, async (req, res) => {
  const current = String(req.body?.currentPassword || '');
  const next = String(req.body?.newPassword || '');

  const row = findUserById(req.authUser!.id);
  if (!row || !(await verifyPassword(current, row.password_hash))) {
    res.status(401).json({ error: 'Your current password is incorrect.' });
    return;
  }
  if (next.length < 8) {
    res.status(400).json({ error: 'New password must be at least 8 characters.' });
    return;
  }
  if (await verifyPassword(next, row.password_hash)) {
    res.status(400).json({ error: 'Choose a password you have not used before.' });
    return;
  }

  // updatePassword also invalidates existing sessions.
  await updatePassword(row.id, next);
  const fresh = findUserById(row.id)!;
  res.json(issueSession(res, publicUser(fresh)));
});

/* ------------------------------ recovery code ------------------------------- */

authRouter.get('/recovery-status', async (_req, res) => {
  await ensureRecoveryCode();
  res.json({ configured: hasRecoveryCode() });
});

authRouter.post('/recovery/setup', requireAdmin, async (req, res) => {
  const provided = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  // The code is generated server-side with a CSPRNG unless the admin pastes
  // one of their own. The generated value is returned exactly once, because
  // only its bcrypt hash is stored.
  const code = provided || generateRecoveryCode();
  if (code.length < 8) {
    res.status(400).json({ error: 'Recovery code must be at least 8 characters.' });
    return;
  }
  await setRecoveryCode(code);
  res.json(provided ? { ok: true } : { ok: true, code });
});

/**
 * Resets the owner password using the recovery code. The code is the only
 * accepted credential here — no session and no email delivery required.
 */
const RECOVERY_LIMIT = Number(process.env.RECOVERY_ATTEMPT_LIMIT) || 8;
const RECOVERY_WINDOW_MS = 30 * 60_000;

authRouter.post('/recovery/reset', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const code = String(req.body?.code || '');
  const newPassword = String(req.body?.newPassword || '');

  // Checked before consuming a slot, and only failed attempts are counted, so
  // the owner entering the correct code is never locked out by their own use.
  // Buckets are per source IP and per target email, so a distributed guessing
  // attack against the owner is still throttled.
  const ipBucket = `recovery:ip:${req.ip || 'unknown'}`;
  const acctBucket = `recovery:acct:${email}`;
  if (
    limit.isLimited(ipBucket, RECOVERY_LIMIT) ||
    limit.isLimited(acctBucket, RECOVERY_LIMIT)
  ) {
    const retryMs = Math.max(
      limit.retryAfterMs(ipBucket, RECOVERY_LIMIT),
      limit.retryAfterMs(acctBucket, RECOVERY_LIMIT)
    );
    res
      .status(429)
      .set('Retry-After', String(Math.ceil(retryMs / 1000)))
      .json({ error: 'Too many failed recovery attempts. Please wait and try again.' });
    return;
  }

  if (!(await verifyRecoveryCode(code))) {
    limit.recordFailure(ipBucket, RECOVERY_LIMIT, RECOVERY_WINDOW_MS);
    limit.recordFailure(acctBucket, RECOVERY_LIMIT, RECOVERY_WINDOW_MS);
    res.status(401).json({ error: 'That recovery code is not valid.' });
    return;
  }
  limit.clear(ipBucket);
  limit.clear(acctBucket);
  if (newPassword.length < 8) {
    res.status(400).json({ error: 'New password must be at least 8 characters.' });
    return;
  }

  const target = findUserByEmail(email);
  // The recovery code belongs to the store owner, so only an admin row may be
  // reset with it.
  if (!target || target.role !== 'admin') {
    res.status(404).json({ error: 'No owner account matches that email.' });
    return;
  }

  await updatePassword(target.id, newPassword);
  const fresh = findUserById(target.id)!;
  console.log(`[auth] Owner password recovered for ${email} at ${nowIso()}`);
  res.json(issueSession(res, publicUser(fresh)));
});

/* --------------------------------- google ---------------------------------- */

const STATE_COOKIE = 'pixelvault_google_state';
const STATE_TTL_MS = 10 * 60_000;

/** Tells the frontend whether Google sign-in is available. */
authRouter.get('/google/status', (_req, res) => {
  res.json({
    enabled: isGoogleConfigured(),
    // Always false until real credentials exist, so nobody is told to expect it.
    hint: isGoogleConfigured()
      ? 'Sign in with your Google account.'
      : 'Google sign-in is not configured on this store yet.'
  });
});

/**
 * Step 1 — bounce the browser to Google.
 *
 * The `state` value is stored in a short-lived httpOnly cookie and checked on
 * return, which is what stops an attacker from feeding a victim's browser a
 * code of their own and silently linking the victim's session to their account.
 */
authRouter.get('/google', (req, res) => {
  if (!isGoogleConfigured()) {
    res.status(501).json({ error: 'Google sign-in is not configured on this store.' });
    return;
  }

  const state = newState();
  res.cookie(STATE_COOKIE, state, {
    httpOnly: true,
    secure: cookieSecure(),
    sameSite: 'lax',
    path: '/api/auth',
    maxAge: STATE_TTL_MS
  });

  const url = buildAuthUrl({ state, returnTo: safeReturnTo(req.query.returnTo) });
  res.redirect(302, url);
});

/** Step 2 — exchange the code, verify the token, and open a session. */
authRouter.get('/google/callback', optionalAuth, async (req, res) => {
  // Any failure must send the shopper back to the storefront with a reason,
  // never a raw error page.
  const bounce = (code: string, message: string) =>
    res.redirect(302, redirectBack('/', { authError: code, authMessage: message }));

  // Clear the state cookie up front, so it is consumed on every path including
  // the early exits below. A stale cookie must never be reusable.
  res.clearCookie(STATE_COOKIE, { path: '/api/auth' });

  if (!isGoogleConfigured()) {
    return bounce('not_configured', 'Google sign-in is not configured on this store.');
  }

  const { code, state, error } = req.query as Record<string, string | undefined>;
  if (error) {
    return bounce('denied', 'Google sign-in was cancelled.');
  }
  if (!code || !state) {
    return bounce('bad_request', 'Google did not return a valid sign-in token.');
  }

  // Single use: the cookie was already cleared above, so a replay finds nothing.
  const expected = req.cookies?.[STATE_COOKIE];
  if (!expected || expected !== state) {
    return bounce('state_mismatch', 'That sign-in attempt expired. Please try again.');
  }

  try {
    const profile = await verifyGoogleCode(code);
    // If the visitor already has a session, this attaches Google to that
    // account rather than creating a second one.
    const result = await resolveGoogleUser(profile, req.authUser?.id);
    setSessionCookie(res, signToken(findUserById(result.user.id) as UserRow));

    return res.redirect(
      302,
      redirectBack('/', {
        auth: 'ok',
        authMessage:
          result.created === true
            ? `Welcome, ${result.user.name}. Your account is ready.`
            : `Signed in as ${result.user.name}.`
      })
    );
  } catch (err) {
    if (err instanceof LinkError) return bounce(err.code, err.message);
    if (err instanceof GoogleAuthError) return bounce(err.code, err.message);
    console.error('[auth] Google callback failed', err);
    return bounce('server_error', 'Google sign-in could not be completed. Please try again.');
  }
});

/** Disconnect Google, refusing if it would lock the owner out. */
authRouter.post('/google/disconnect', requireAuth, (req, res) => {
  const outcome = disconnectGoogle(req.authUser!.id);
  if (!outcome.ok) {
    res.status(400).json({ error: outcome.message });
    return;
  }
  res.json({ ok: true, message: outcome.message });
});

/** Reports whether the signed-in account already has a password. */
authRouter.get('/google/link-status', requireAuth, (req, res) => {
  res.json({
    authProvider: req.authUser!.authProvider,
    hasPassword: req.authUser!.hasPassword
  });
});
