/**
 * Download grant endpoints.
 *
 * Issuing a grant requires a session AND proof that the caller paid for that
 * exact order line. Redeeming accepts the signed token alone (it travels in a
 * link the user clicks) but still refuses a token issued to a different
 * account when a session happens to be present.
 */

import { Router } from 'express';
import { Readable } from 'node:stream';
import { db } from './db';
import * as limit from './rate-limit';
import { requireAuth, optionalAuth } from './auth';
import {
  DownloadTokenError,
  issueDownloadToken,
  redeemDownloadToken,
  revokeTokensForItem,
  sweepDownloadTokens,
  DEFAULT_TTL_SECONDS
} from './downloads';
import { maskKey } from './payments';

export const downloadsRouter = Router();

interface FulfillableRow {
  item_id: string;
  game_title: string;
  download_url: string;
  order_user_id: string;
  order_status: string;
  order_ref: string;
}

/** The purchased, paid, still-mirror-backed lines for a buyer. */
const listFulfillable = db.prepare(`
  SELECT i.id AS item_id, i.game_title, i.download_url,
         o.user_id AS order_user_id, o.status AS order_status, o.public_ref AS order_ref
    FROM order_items i
    JOIN orders o ON o.id = i.order_id
   WHERE o.user_id = ?
   ORDER BY o.paid_at DESC
`);

const findFulfillableItem = db.prepare(`
  SELECT i.id AS item_id, i.game_title, i.download_url,
         o.user_id AS order_user_id, o.status AS order_status, o.public_ref AS order_ref
    FROM order_items i
    JOIN orders o ON o.id = i.order_id
   WHERE i.id = ? AND o.user_id = ?
`);

/** Maps a token error onto a status code the UI can act on. */
const statusFor = (err: DownloadTokenError): number => {
  switch (err.code) {
    case 'malformed':
    case 'bad_signature':
    case 'mismatch':
      return 400;
    case 'expired':
      return 410;
    case 'already_used':
    case 'revoked':
      return 409;
    default:
      return 404;
  }
};

/* ------------------------------ issue a grant ----------------------------- */

/**
 * POST /api/downloads/:orderItemId/token
 *
 * Authenticated. Returns a short-lived, single-use grant for one purchased
 * line. The permanent mirror URL is never included.
 */
downloadsRouter.post('/:orderItemId/token', requireAuth, (req, res) => {
  const userId = req.authUser!.id;

  // Minting a grant is cheap, but an unbounded loop would let someone generate
  // unlimited rows. Genuine buyers click this a handful of times an hour.
  const issueLimit = limit.guardEveryCall(req, {
    key: 'grant-issue',
    limit: 30,
    windowMs: 60 * 60_000,
    userId
  });
  if (issueLimit.limited) {
    res
      .status(429)
      .set('Retry-After', String(issueLimit.retryAfterSeconds))
      .json({ error: 'Too many download links generated. Try again in a few minutes.' });
    return;
  }

  const row = findFulfillableItem.get(req.params.orderItemId, userId) as FulfillableRow | undefined;

  if (!row) {
    res.status(404).json({ error: 'That item is not in your library.' });
    return;
  }
  if (row.order_status !== 'paid') {
    res.status(403).json({ error: 'Downloads unlock once the order is paid.' });
    return;
  }
  if (!row.download_url) {
    res.status(409).json({ error: 'The store has not uploaded this mirror yet.' });
    return;
  }

  const ttl = Number(req.body?.ttlSeconds) || DEFAULT_TTL_SECONDS;
  const grant = issueDownloadToken({ userId, orderItemId: row.item_id, ttlSeconds: ttl });

  res.json({
    // A relative path, so the same code works on localhost and behind a proxy.
    grantPath: grant.redeemPath,
    expiresAt: grant.expiresAt,
    expiresInSeconds: grant.expiresInSeconds,
    singleUse: true,
    gameTitle: row.game_title,
    orderRef: row.order_ref
  });
});

/* ------------------------------ redeem a grant ---------------------------- */

/**
 * GET /api/downloads/d/:token
 *
 * `?mode=redirect` (default) sends the browser to the mirror. `?mode=proxy`
 * streams the bytes through the API so the mirror URL is never exposed to the
 * client at all.
 */
downloadsRouter.get('/d/:token', optionalAuth, async (req, res) => {
  try {
    const result = redeemDownloadToken(String(req.params.token || ''), {
      userId: req.authUser?.id,
      ip: req.ip,
      userAgent: req.get('user-agent') || undefined
    });

    const mode = String(req.query.mode || 'redirect');

    if (mode === 'proxy') {
      // The URL stays server-side, which is the only way to truly hide it.
      // Only http/https mirrors are ever fetched, so a misconfigured or
      // attacker-crafted value like file:// or data:// cannot turn the proxy
      // into an arbitrary-scheme reader.
      let mirror: URL;
      try {
        mirror = new URL(result.downloadUrl);
      } catch {
        res.status(502).json({ error: 'The mirror URL is not valid.' });
        return;
      }
      if (mirror.protocol !== 'https:' && mirror.protocol !== 'http:') {
        res.status(502).json({ error: 'The mirror URL is not allowed.' });
        return;
      }
      const upstream = await fetch(mirror, { redirect: 'follow' });
      if (!upstream.ok || !upstream.body) {
        res.status(502).json({ error: 'The mirror did not respond. Try again shortly.' });
        return;
      }
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
      const length = upstream.headers.get('content-length');
      if (length) res.setHeader('Content-Length', length);
      // A grant is spent, so nothing may be cached anywhere.
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${result.gameTitle.replace(/[^\w.-]+/g, '_')}"`.slice(0, 200)
      );
      // Node's Readable is the bridge from a fetch web stream to the Express
      // response; aborting the upstream if the client disconnects mid-transfer.
      const reader = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
      reader.on('error', () => res.destroy());
      res.on('close', () => reader.destroy());
      reader.pipe(res);
      return;
    }

    res.setHeader('Cache-Control', 'no-store, private');
    res.redirect(302, result.downloadUrl);
  } catch (err) {
    if (err instanceof DownloadTokenError) {
      res.status(statusFor(err)).json({ error: err.message, code: err.code });
      return;
    }
    console.error('[downloads] redemption failed', err);
    res.status(500).json({ error: 'Could not start the download.' });
  }
});

/* ------------------------------ key reveal -------------------------------- */

/**
 * POST /api/downloads/:orderItemId/reveal
 *
 * Releases the actual license key for a short window. Order payloads carry a
 * masked key instead, so the real one is never written to localStorage or left
 * in a long-lived JSON payload the browser can cache.
 */
downloadsRouter.post('/:orderItemId/reveal', requireAuth, (req, res) => {
  const userId = req.authUser!.id;

  const revealLimit = limit.guardEveryCall(req, {
    key: 'key-reveal',
    limit: 40,
    windowMs: 60 * 60_000,
    userId
  });
  if (revealLimit.limited) {
    res
      .status(429)
      .set('Retry-After', String(revealLimit.retryAfterSeconds))
      .json({ error: 'Too many reveal requests. Try again in a few minutes.' });
    return;
  }

  const row = db
    .prepare(
      `SELECT i.license_key, i.game_title, o.status
         FROM order_items i
         JOIN orders o ON o.id = i.order_id
        WHERE i.id = ? AND o.user_id = ?`
    )
    .get(req.params.orderItemId, userId) as
    | { license_key: string; game_title: string; status: string }
    | undefined;

  if (!row) {
    res.status(404).json({ error: 'That item is not in your library.' });
    return;
  }
  if (row.status !== 'paid') {
    res.status(403).json({ error: 'That license is no longer active.' });
    return;
  }

  const ttl = Math.max(
    1,
    Math.min(Number(req.body?.ttlSeconds) || 60, 300)
  );
  const grant = issueDownloadToken({ userId, orderItemId: req.params.orderItemId, ttlSeconds: ttl });

  res.json({
    licenseKey: row.license_key,
    masked: maskKey(row.license_key),
    gameTitle: row.game_title,
    grantPath: grant.redeemPath,
    expiresAt: grant.expiresAt,
    expiresInSeconds: ttl
  });
});

/* ----------------------------- manage grants ------------------------------ */

/** GET /api/downloads/mine — what the caller can currently download. */
downloadsRouter.get('/mine', requireAuth, (req, res) => {
  const rows = listFulfillable.all(req.authUser!.id) as FulfillableRow[];
  res.json({
    items: rows.map(r => ({
      orderItemId: r.item_id,
      gameTitle: r.game_title,
      orderRef: r.order_ref,
      // Whether a grant can be minted right now.
      available: r.order_status === 'paid' && Boolean(r.download_url),
      reason:
        r.order_status !== 'paid'
          ? 'Order is not paid'
          : !r.download_url
            ? 'Mirror not uploaded yet'
            : null
    }))
  });
});

/** DELETE /api/downloads/:orderItemId/token — burn outstanding grants. */
downloadsRouter.delete('/:orderItemId/token', requireAuth, (req, res) => {
  const userId = req.authUser!.id;
  const row = findFulfillableItem.get(req.params.orderItemId, userId) as FulfillableRow | undefined;
  if (!row) {
    res.status(404).json({ error: 'That item is not in your library.' });
    return;
  }
  const revoked = revokeTokensForItem(req.params.orderItemId);
  res.json({ ok: true, revoked });
});

/* --------------------------------- upkeep --------------------------------- */

const sweeper = setInterval(() => {
  const removed = sweepDownloadTokens();
  if (removed) console.log(`[downloads] swept ${removed} spent/expired grants`);
}, 5 * 60_000);
sweeper.unref();
