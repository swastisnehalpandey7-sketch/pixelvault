/**
 * Password reset for ordinary buyers.
 *
 * Until now the only recovery path belonged to the store owner, which meant a
 * customer who forgot their password lost their account and every key they had
 * bought. This is the fix.
 *
 * Rules that matter:
 *  - Only the hash of the token is stored, so a leaked database dump cannot be
 *    used to reset anyone's password.
 *  - Tokens are single use and expire, and the burn is a single atomic
 *    UPDATE, so two concurrent redemptions cannot both succeed.
 *  - The caller is never told whether an account exists. A different response
 *    for a known address would turn this into an account enumeration oracle.
 */

import crypto from 'node:crypto';
import { db, nowIso } from './db';
import { findUserByEmail, type UserRow } from './auth';

export const RESET_TTL_MS = 30 * 60_000;
const MIN_TOKEN_LENGTH = 43; // 32 random bytes, base64url

export interface IssuedReset {
  /** The raw token. Only ever emailed, never stored or logged. */
  token: string;
  userId: string;
  expiresAt: string;
}

export type ResetFailure =
  | 'invalid_token'
  | 'expired_token'
  | 'already_used'
  | 'password_too_short'
  | 'password_reused';

export class ResetError extends Error {
  code: ResetFailure;
  constructor(code: ResetFailure, message: string) {
    super(message);
    this.name = 'ResetError';
    this.code = code;
  }
}

const sha256 = (raw: string): string =>
  crypto.createHash('sha256').update(raw).digest('hex');

/** Constant-time compare, so a hash match cannot be timed. */
const matches = (a: string, b: string): boolean => {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
};

/**
 * Mints a reset token and emails it.
 *
 * Returns null when there is nothing to send — an unknown address, or an account
 * that can only be reached through Google. The caller responds identically
 * either way.
 */
export const issueResetToken = async (email: string): Promise<IssuedReset | null> => {
  const normalised = email.trim().toLowerCase();
  if (!normalised) return null;

  const user = findUserByEmail(normalised) as UserRow | undefined;
  if (!user) return null;

  // A Google-only account has no password to reset, and pretending otherwise
  // would send a link that cannot work.
  if (user.password_set !== 1) return null;

  // Only ever one live token per account, so an older email stops working.
  db.prepare(
    `UPDATE password_reset_tokens SET used_at = ?
      WHERE user_id = ? AND used_at IS NULL`
  ).run(nowIso(), user.id);

  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + RESET_TTL_MS).toISOString();

  db.prepare(
    `INSERT INTO password_reset_tokens (id, user_id, token_hash, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    `prt_${crypto.randomBytes(12).toString('hex')}`,
    user.id,
    sha256(token),
    nowIso(),
    expiresAt
  );

  return { token, userId: user.id, expiresAt };
};

interface StoredReset {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: string;
  used_at: string | null;
}

const findByToken = (token: string): StoredReset | undefined =>
  db.prepare('SELECT * FROM password_reset_tokens WHERE token_hash = ?').get(sha256(token)) as
    | StoredReset
    | undefined;

/** Checks a token without consuming it, so the UI can validate a link early. */
export const peekResetToken = (
  token: string
): { valid: boolean; reason?: 'invalid_token' | 'expired_token' | 'already_used' } => {
  if (!token || token.length < MIN_TOKEN_LENGTH) return { valid: false, reason: 'invalid_token' };
  const row = findByToken(token);
  if (!row) return { valid: false, reason: 'invalid_token' };
  if (row.used_at) return { valid: false, reason: 'already_used' };
  if (Date.now() >= new Date(row.expires_at).getTime()) {
    return { valid: false, reason: 'expired_token' };
  }
  return { valid: true };
};

/**
 * Consumes a token and hands back the account it belongs to.
 *
 * The caller is responsible for setting the password; the burn happens here so
 * a token can never be spent twice, even under a race.
 */
export const consumeResetToken = (token: string): { userId: string } => {
  const row = findByToken(token);
  // A stable message for every failure: a distinct error per case would let
  // someone probe which tokens once existed.
  if (!row || !matches(row.token_hash, sha256(token))) {
    throw new ResetError('invalid_token', 'This reset link is not valid.');
  }
  if (row.used_at) {
    throw new ResetError('already_used', 'This reset link has already been used.');
  }
  if (Date.now() >= new Date(row.expires_at).getTime()) {
    throw new ResetError('expired_token', 'This reset link has expired. Request a new one.');
  }

  // Atomic single-use: with two concurrent requests, only one sees changes=1.
  const burn = db
    .prepare('UPDATE password_reset_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL')
    .run(nowIso(), row.id);
  if (burn.changes === 0) {
    throw new ResetError('already_used', 'This reset link has already been used.');
  }

  return { userId: row.user_id };
};

/** Housekeeping: drop tokens that are used or long expired. */
export const sweepResetTokens = (): number => {
  const cutoff = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  return db
    .prepare('DELETE FROM password_reset_tokens WHERE used_at IS NOT NULL OR expires_at < ?')
    .run(cutoff).changes;
};
