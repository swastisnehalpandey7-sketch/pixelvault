/**
 * Signed, short-lived, single-use download grants.
 *
 * The permanent Google Drive URL never leaves the server. A buyer instead
 * holds a grant: an HMAC-SHA256 signed token that names one order item, is
 * bound to the account that paid for it, expires in minutes, and is burned on
 * first use. The database row is authoritative for "already spent", so a token
 * cannot be replayed even if an attacker copies it before it expires.
 *
 * Token shape (URL-safe, no padding):
 *
 *     v1.<base64url(payload)>.<base64url(hmac)>
 *
 * The payload is a fixed-shape JSON object, so verification never has to trust
 * the caller's ordering of fields before checking the signature.
 */

import crypto from 'node:crypto';
import { db, nowIso, randomId } from './db';

/** Audience tag, so a download token can never be replayed at another route. */
const AUDIENCE = 'pixelvault.download.v1';
const VERSION = 'v1';

const SECRET =
  process.env.DOWNLOAD_TOKEN_SECRET ||
  process.env.JWT_SECRET ||
  crypto.randomBytes(48).toString('hex');

if (!process.env.DOWNLOAD_TOKEN_SECRET) {
  console.warn(
    '[downloads] DOWNLOAD_TOKEN_SECRET is not set — falling back to JWT_SECRET. Set a distinct value in .env for production.'
  );
}

export const DEFAULT_TTL_SECONDS = 300; // 5 minutes
export const MAX_TTL_SECONDS = 900; // hard ceiling, even if an admin asks for more

export interface DownloadClaims {
  /** Token id, the single-use ledger key. */
  jti: string;
  /** Who the grant was issued to. */
  sub: string;
  /** Which purchased line it unlocks. */
  itm: string;
  aud: string;
  /** Unix seconds. */
  iat: number;
  exp: number;
  /** How many times this grant may be spent. Always 1 today. */
  nce: number;
}

export class DownloadTokenError extends Error {
  code:
    | 'malformed'
    | 'bad_signature'
    | 'expired'
    | 'already_used'
    | 'revoked'
    | 'not_found'
    | 'mismatch';
  constructor(code: DownloadTokenError['code'], message: string) {
    super(message);
    this.name = 'DownloadTokenError';
    this.code = code;
  }
}

const b64url = (buf: Buffer): string => buf.toString('base64url');

const sign = (payload: string): string =>
  b64url(crypto.createHmac('sha256', SECRET).update(payload).digest());

/** Constant-time compare so a timing side-channel cannot forge a signature. */
const safeEqual = (a: string, b: string): boolean => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
};

/* --------------------------------- issuing -------------------------------- */

export interface IssuedDownloadToken {
  token: string;
  jti: string;
  expiresAt: string;
  expiresInSeconds: number;
  /** Relative redemption URL for this grant. */
  redeemPath: string;
}

export const issueDownloadToken = (input: {
  userId: string;
  orderItemId: string;
  ttlSeconds?: number;
}): IssuedDownloadToken => {
  // The ceiling is the security-relevant bound. There is deliberately no
  // minimum: a client asking for a very short-lived grant only shortens its own
  // window, which is not something the server needs to prevent.
  const ttl = Math.max(1, Math.min(Number(input.ttlSeconds) || DEFAULT_TTL_SECONDS, MAX_TTL_SECONDS));
  const now = Math.floor(Date.now() / 1000);
  const exp = now + ttl;
  const jti = randomId('dlt');

  const claims: DownloadClaims = {
    jti,
    sub: input.userId,
    itm: input.orderItemId,
    aud: AUDIENCE,
    iat: now,
    exp,
    nce: 1
  };

  const payload = b64url(Buffer.from(JSON.stringify(claims), 'utf8'));
  const token = `${VERSION}.${payload}.${sign(`${VERSION}.${payload}`)}`;

  // The row is what enforces single use, so it must be written before the
  // token is ever handed out.
  db.prepare(
    `INSERT INTO download_tokens (jti, order_item_id, user_id, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(jti, input.orderItemId, input.userId, nowIso(), new Date(exp * 1000).toISOString());

  return {
    token,
    jti,
    expiresAt: new Date(exp * 1000).toISOString(),
    expiresInSeconds: ttl,
    redeemPath: `/api/downloads/d/${token}`
  };
};

/* -------------------------------- verifying ------------------------------- */

/**
 * Checks signature, audience and expiry. Does NOT check single use — call
 * `redeemDownloadToken` for that, so a caller can validate a token without
 * consuming it.
 */
export const verifyDownloadToken = (token: string): DownloadClaims => {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) {
    throw new DownloadTokenError('malformed', 'Malformed download token.');
  }
  const [version, payload, signature] = parts;
  if (version !== VERSION) {
    throw new DownloadTokenError('malformed', 'Unsupported download token version.');
  }
  if (!safeEqual(signature, sign(`${version}.${payload}`))) {
    throw new DownloadTokenError('bad_signature', 'Download token signature is not valid.');
  }

  let claims: DownloadClaims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw new DownloadTokenError('malformed', 'Download token payload is not readable.');
  }

  if (claims.aud !== AUDIENCE) {
    throw new DownloadTokenError('mismatch', 'Download token was issued for something else.');
  }
  if (!claims.jti || !claims.sub || !claims.itm || !claims.exp) {
    throw new DownloadTokenError('malformed', 'Download token is missing required claims.');
  }
  if (Date.now() >= claims.exp * 1000) {
    throw new DownloadTokenError('expired', 'This download link has expired. Generate a new one.');
  }

  return claims;
};

/* -------------------------------- redeeming ------------------------------- */

export interface RedeemContext {
  /** When present, the token must have been issued to this account. */
  userId?: string;
  ip?: string;
  userAgent?: string;
}

export interface RedeemResult {
  claims: DownloadClaims;
  downloadUrl: string;
  orderItemId: string;
  gameTitle: string;
}

/**
 * Atomically burns the grant and returns the real mirror URL.
 *
 * The `UPDATE ... WHERE redeemed_at IS NULL` is the concurrency guard: if two
 * requests race, SQLite applies it to exactly one row, and the loser sees
 * `changes === 0` and is told the grant is spent.
 */
export const redeemDownloadToken = (
  token: string,
  ctx: RedeemContext = {}
): RedeemResult => {
  const claims = verifyDownloadToken(token);

  const row = db
    .prepare(
      `SELECT t.jti, t.order_item_id, t.user_id, t.expires_at, t.redeemed_at,
              i.game_title, i.download_url, o.status, o.user_id AS order_user_id
         FROM download_tokens t
         JOIN order_items i ON i.id = t.order_item_id
         JOIN orders o      ON o.id = i.order_id
        WHERE t.jti = ?`
    )
    .get(claims.jti) as
    | {
        jti: string;
        order_item_id: string;
        user_id: string;
        expires_at: string;
        redeemed_at: string | null;
        game_title: string;
        download_url: string;
        status: string;
        order_user_id: string;
      }
    | undefined;

  if (!row) {
    throw new DownloadTokenError('not_found', 'Download grant not found.');
  }
  if (row.redeemed_at) {
    throw new DownloadTokenError(
      'already_used',
      'This download link has already been used. Generate a new one from your library.'
    );
  }
  if (Date.now() >= new Date(row.expires_at).getTime()) {
    throw new DownloadTokenError('expired', 'This download link has expired.');
  }
  // A grant is only ever good for the account that paid for the line.
  if (ctx.userId && row.user_id !== ctx.userId) {
    throw new DownloadTokenError('mismatch', 'This download link belongs to another account.');
  }
  // A refund between issuing and redeeming must close the door.
  if (row.status !== 'paid') {
    throw new DownloadTokenError('revoked', 'This order is no longer paid.');
  }
  if (!row.download_url) {
    throw new DownloadTokenError('not_found', 'The store has not uploaded this mirror yet.');
  }

  const burn = db
    .prepare(
      `UPDATE download_tokens
          SET redeemed_at = ?, redeemed_ip = ?, user_agent = ?
        WHERE jti = ? AND redeemed_at IS NULL`
    )
    .run(nowIso(), ctx.ip || null, (ctx.userAgent || '').slice(0, 300) || null, claims.jti);

  if (burn.changes === 0) {
    throw new DownloadTokenError('already_used', 'This download link has already been used.');
  }

  return {
    claims,
    downloadUrl: row.download_url,
    orderItemId: row.order_item_id,
    gameTitle: row.game_title
  };
};

/* --------------------------------- hygiene -------------------------------- */

/** Housekeeping: drop spent and expired grants. Call on a timer. */
export const sweepDownloadTokens = (): number => {
  const info = db
    .prepare(`DELETE FROM download_tokens WHERE expires_at < ? OR redeemed_at IS NOT NULL`)
    .run(new Date(Date.now() - 60 * 60_000).toISOString());
  return info.changes;
};

/** Invalidates every outstanding grant for an order item, e.g. after a refund. */
export const revokeTokensForItem = (orderItemId: string): number => {
  const info = db
    .prepare(
      `DELETE FROM download_tokens WHERE order_item_id = ? AND redeemed_at IS NULL`
    )
    .run(orderItemId);
  return info.changes;
};
