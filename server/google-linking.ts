/**
 * Google account linking.
 *
 * The dangerous mistake here is treating "Google says this email" as proof of
 * ownership of the local account. A Google account with an unverified email
 * would otherwise be enough to take over any account sharing that address, so
 * linking is deliberately conservative:
 *
 *  - Verified Google email + no local account  -> create a new account.
 *  - Verified Google email + local account     -> link only if already signed
 *                                                   in as that account, or if
 *                                                   the local account is
 *                                                   Google-only.
 *  - Unverified Google email                   -> never linked, never created.
 */

import { db, nowIso, randomId } from './db';
import { findUserByEmail, findUserById, publicUser, unusablePasswordHash, welcomeCreditPaise, type UserRow, type AuthUser } from './auth';
import type { GoogleProfile } from './google';

export class LinkError extends Error {
  status: number;
  code: string;
  constructor(message: string, code: string, status = 409) {
    super(message);
    this.name = 'LinkError';
    this.code = code;
    this.status = status;
  }
}

export interface LinkResult {
  user: AuthUser;
  created: boolean;
  linked: boolean;
  /** True when the person was already signed in, so this attached a provider. */
  attachedToCurrentSession: boolean;
}

const touchLastGoogleSignIn = (userId: string) => {
  db.prepare('UPDATE users SET last_google_sign_in = ? WHERE id = ?').run(nowIso(), userId);
};

export const resolveGoogleUser = async (
  profile: GoogleProfile,
  currentUserId?: string
): Promise<LinkResult> => {
  // An unverified Google email is not a basis for touching any account.
  if (!profile.emailVerified) {
    throw new LinkError(
      'Your Google account has not verified this email address, so it cannot be used to sign in.',
      'email_unverified',
      403
    );
  }

  const existing = findUserByEmail(profile.email);

  // Case 1: a new buyer.
  if (!existing) {
    const id = randomId('usr');
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, avatar, is_premium, premium_expiry,
                          wallet_paise, token_version, created_at, auth_provider, password_set)
       VALUES (?, ?, ?, ?, 'buyer', ?, 0, NULL, ?, 1, ?, 'google', 0)`
    ).run(
      id,
      profile.name || profile.email.split('@')[0],
      profile.email,
      // A hash of a secret nobody holds: this account has no password.
      await unusablePasswordHash(),
      profile.picture || null,
      welcomeCreditPaise(),
      nowIso()
    );
    const created = findUserById(id) as UserRow;
    touchLastGoogleSignIn(id);
    console.log(`[auth] Google sign-in created account ${profile.email}`);
    return {
      user: publicUser(created),
      created: true,
      linked: false,
      attachedToCurrentSession: false
    };
  }

  // Case 2: the account already exists.
  const isGoogleOnly = (existing.auth_provider || 'password') === 'google';

  if (isGoogleOnly) {
    touchLastGoogleSignIn(existing.id);
    return {
      user: publicUser(existing),
      created: false,
      linked: true,
      attachedToCurrentSession: false
    };
  }

  // A password account with the same address. Only attach to it when the
  // person is demonstrably that account's owner, by already being signed in.
  if (!currentUserId || currentUserId !== existing.id) {
    throw new LinkError(
      `An account with ${profile.email} already exists. Sign in with your password first, ` +
        'then connect Google from your profile settings.',
      'account_exists',
      409
    );
  }

  db.prepare(
    `UPDATE users SET auth_provider = 'google', avatar = COALESCE(?, avatar), last_google_sign_in = ?
      WHERE id = ?`
  ).run(profile.picture || null, nowIso(), existing.id);

  const updated = findUserById(existing.id) as UserRow;
  console.log(`[auth] Google connected to existing account ${profile.email}`);
  return {
    user: publicUser(updated),
    created: false,
    linked: true,
    attachedToCurrentSession: true
  };
};

/** Lets a signed-in user disconnect Google, if they have a password to fall back on. */
export const disconnectGoogle = (userId: string): { ok: boolean; message: string } => {
  const row = findUserById(userId);
  if (!row) return { ok: false, message: 'Account not found.' };
  if ((row.auth_provider || 'password') !== 'google') {
    return { ok: false, message: 'This account is not connected to Google.' };
  }

  // Refuse to strand the owner: without a password they could never sign in
  // again once Google is disconnected. This is read from the explicit
  // `password_set` flag rather than guessed from the hash.
  if (row.password_set !== 1) {
    return {
      ok: false,
      message: 'Set a password before disconnecting Google, or you will be locked out.'
    };
  }

  db.prepare(`UPDATE users SET auth_provider = 'password' WHERE id = ?`).run(userId);
  return { ok: true, message: 'Google disconnected. You can sign in with your password.' };
};
