import type { NextFunction, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { db, nowIso, randomId, readSetting, writeSetting } from './db';
import { sessionCookieName, readCookie } from './session-cookie';
import { loyaltyProfileFor, type LoyaltyProfile } from './loyalty';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'buyer';
  avatar: string | null;
  isPremium: boolean;
  premiumExpiry: string | null;
  walletBalance: number;
  createdAt: string;
  /** Derived from paid orders and reviews, so it is never stale. */
  loyalty: LoyaltyProfile;
  /** How this account signs in. A 'google' account has no usable password. */
  authProvider: 'password' | 'google';
  /** False when the account can only be reached through Google. */
  hasPassword: boolean;
}

/**
 * Session signing key.
 *
 * There used to be a fallback that generated a random secret when this was
 * unset, logging everyone out on every restart. That is a foot-gun, not a
 * safety net: in production it should refuse to start rather than silently
 * break every session. Development keeps the convenience, clearly flagged.
 */
const resolveJwtSecret = (): string => {
  const fromEnv = process.env.JWT_SECRET?.trim();
  if (fromEnv) {
    console.log('[auth] Using JWT_SECRET from the environment');
    return fromEnv;
  }

  const isProd = process.env.NODE_ENV === 'production';
  if (isProd) {
    throw new Error(
      'JWT_SECRET is not set. Generate one with:\n  openssl rand -hex 48\nand add it to .env before starting in production.'
    );
  }

  const generated = crypto.randomBytes(48).toString('hex');
  console.warn(
    '[auth] JWT_SECRET is not set — using an ephemeral secret for development. ' +
      'Every restart will sign all users out. Set JWT_SECRET in .env.'
  );
  return generated;
};

const JWT_SECRET = resolveJwtSecret();

export const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';

const DEFAULT_AVATAR =
  'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=150&q=80';

export interface UserRow {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  role: 'admin' | 'buyer';
  avatar: string | null;
  is_premium: number;
  premium_expiry: string | null;
  wallet_paise: number;
  token_version: number;
  created_at: string;
  auth_provider: 'password' | 'google';
  /** False for Google-only accounts, so they are never asked for a password. */
  password_set: number;
  last_google_sign_in: string | null;
}

export const publicUser = (row: UserRow): AuthUser => ({
  id: row.id,
  name: row.name,
  email: row.email,
  role: row.role,
  avatar: row.avatar || DEFAULT_AVATAR,
  isPremium: !!row.is_premium,
  premiumExpiry: row.premium_expiry,
  walletBalance: Math.round(row.wallet_paise) / 100,
  createdAt: row.created_at,
  loyalty: loyaltyProfileFor(row.id),
  authProvider: (row.auth_provider as 'password' | 'google') || 'password',
  hasPassword: row.password_set === 1
});

export const hashPassword = (plain: string) => bcrypt.hash(plain, 12);

/**
 * A hash of a random secret for accounts that have no password.
 *
 * The column is NOT NULL, so rather than leaving it empty (which would make
 * password verification error out) each Google account gets its own unguessable
 * hash. Nobody holds the plaintext, so the password path can never succeed for
 * it, and changing to a real password later just overwrites the row.
 */
export const unusablePasswordHash = (): Promise<string> =>
  bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
export const verifyPassword = (plain: string, hash: string) => bcrypt.compare(plain, hash);

export const signToken = (user: UserRow): string =>
  jwt.sign({ sub: user.id, role: user.role, tv: user.token_version }, JWT_SECRET, {
    // `expiresIn` is typed as a template-literal union, so a plain string from
    // the env needs a narrowing cast.
    expiresIn: JWT_EXPIRES_IN as jwt.SignOptions['expiresIn']
  });

export const findUserByEmail = (email: string): UserRow | undefined =>
  db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim().toLowerCase()) as
    | UserRow
    | undefined;

export const findUserById = (id: string): UserRow | undefined =>
  db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;

/**
 * Store credit granted to a brand-new account.
 *
 * The storefront advertises this welcome perk, so the default matches the UI.
 * Production deployments that cannot verify email ownership should set
 * WELCOME_CREDIT_PAISE=0, because without verification anyone can mass-register
 * and harvest the bonus.
 */
export const welcomeCreditPaise = (): number => {
  const parsed = Number(process.env.WELCOME_CREDIT_PAISE);
  if (!Number.isFinite(parsed)) return 10000;
  return Math.max(0, Math.round(parsed));
};

/** Creates the store owner account from .env on first boot. */
export const ensureAdminUser = async () => {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (!email) {
    console.warn(
      '[auth] ADMIN_EMAIL is not set. Set ADMIN_EMAIL/ADMIN_PASSWORD in .env to create the owner account.'
    );
    return;
  }
  const existing = findUserByEmail(email);

  if (existing) {
    if (existing.role !== 'admin') {
      db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(existing.id);
      console.log(`[auth] Promoted ${email} to admin`);
    }
    return;
  }

  const password = process.env.ADMIN_PASSWORD;
  if (!password) {
    console.warn(
      `[auth] No admin account exists and ADMIN_PASSWORD is unset. Set ADMIN_EMAIL/ADMIN_PASSWORD in .env to create the owner account.`
    );
    return;
  }

  const id = randomId('usr');
  db.prepare(
    `INSERT INTO users (id, name, email, password_hash, role, avatar, is_premium, premium_expiry, wallet_paise, token_version, created_at)
     VALUES (?, ?, ?, ?, 'admin', ?, 1, 'Lifetime', 5000000, 1, ?)`
  ).run(id, process.env.ADMIN_NAME || 'Store Administrator', email, await hashPassword(password), DEFAULT_AVATAR, nowIso());

  console.log(`[auth] Created admin account ${email}`);
};

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      authUser?: AuthUser;
      /** Raw body buffer, only populated for the Razorpay webhook route. */
      rawBody?: Buffer;
    }
  }
}

/**
 * Reads the session token from the httpOnly cookie, falling back to a bearer
 * header. The header path is kept so the test scripts and any mobile/native
 * client can still authenticate without a cookie jar.
 */
const readToken = (req: Request): string | null => {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) return header.slice(7).trim();
  return readCookie(req, sessionCookieName());
};

export const requireAuth = (req: Request, res: Response, next: NextFunction) => {
  const token = readToken(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  try {
    const payload = jwt.verify(token, JWT_SECRET) as { sub: string; tv: number };
    const row = findUserById(payload.sub);
    if (!row || row.token_version !== payload.tv) {
      res.status(401).json({ error: 'Session expired. Please sign in again.' });
      return;
    }
    req.authUser = publicUser(row);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired session.' });
  }
};

export const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
  requireAuth(req, res, () => {
    if (req.authUser?.role !== 'admin') {
      res.status(403).json({ error: 'Administrator access required.' });
      return;
    }
    next();
  });
};

/**
 * Populates req.authUser when a valid token is present but never blocks the
 * request. Used by public catalog routes so an admin can preview the same
 * payload buyers get, plus the restricted fields.
 */
export const optionalAuth = (req: Request, _res: Response, next: NextFunction) => {
  const token = readToken(req);
  if (!token) {
    next();
    return;
  }
  try {
    const payload = jwt.verify(token, JWT_SECRET) as { sub: string; tv: number };
    const row = findUserById(payload.sub);
    if (row && row.token_version === payload.tv) {
      req.authUser = publicUser(row);
    }
  } catch {
    // An invalid token is simply treated as anonymous.
  }
  next();
};

/** Bumps token_version so every existing JWT for the user stops working. */
export const revokeAllSessions = (userId: string) => {
  db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(userId);
};

/**
 * Sets a new password and invalidates every existing session.
 *
 * The token_version bump lives here rather than at each call site, so changing
 * a password always signs out other devices. It used to be a separate
 * `revokeAllSessions` call that a new caller could simply forget.
 */
export const updatePassword = async (userId: string, newPassword: string) => {
  // Hash first: the transaction itself is synchronous, and doing the expensive
  // bcrypt work outside it keeps the write lock held for as short as possible.
  const hashed = await hashPassword(newPassword);
  const tx = db.transaction(() => {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashed, userId);
    db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(userId);
  });
  tx();
};

/* ------------------------------ recovery code ------------------------------- */

const RECOVERY_KEY = 'admin_recovery_hash';

const normaliseCode = (code: string) => code.trim().toUpperCase().replace(/\s+/g, '-');

/**
 * Ambiguous characters (0/O, 1/I) are excluded from the alphabet, and the
 * randomness comes from crypto.randomBytes — never Math.random, whose output
 * is predictable. The code replaces the owner's password, so it must be
 * unguessable by construction.
 */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const generateRecoveryCode = (): string => {
  const group = () =>
    Array.from(crypto.randomBytes(4), b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  return `NVX-${group()}-${group()}-${group()}`;
};

/** The recovery code is stored only as a bcrypt hash, never in plain text. */
export const setRecoveryCode = async (code: string) => {
  writeSetting(RECOVERY_KEY, await hashPassword(normaliseCode(code)));
};

export const verifyRecoveryCode = async (code: string) => {
  const stored = readSetting(RECOVERY_KEY);
  if (!stored) return false;
  return bcrypt.compare(normaliseCode(code), stored);
};

export const hasRecoveryCode = () => Boolean(readSetting(RECOVERY_KEY));

/** Seeds the recovery code on first boot so the owner is never locked out. */
export const ensureRecoveryCode = async () => {
  if (hasRecoveryCode()) return;
  const code = process.env.ADMIN_RECOVERY_CODE;
  if (!code) {
    console.warn(
      '[auth] No admin recovery code is set. Set ADMIN_RECOVERY_CODE in .env or generate one from Admin → Settings.'
    );
    return;
  }
  await setRecoveryCode(code);
  console.log('[auth] Admin recovery code initialised from .env');
};

export const createUser = async (input: {
  name: string;
  email: string;
  password: string;
  role?: 'admin' | 'buyer';
}): Promise<UserRow> => {
  const id = randomId('usr');
  const created = nowIso();
  db.prepare(
    `INSERT INTO users (id, name, email, password_hash, role, avatar, is_premium, premium_expiry, wallet_paise, token_version, created_at, auth_provider, password_set)
     VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, 1, ?, 'password', 1)`
  ).run(
    id,
    input.name.trim(),
    input.email.trim().toLowerCase(),
    await hashPassword(input.password),
    input.role || 'buyer',
    DEFAULT_AVATAR,
    welcomeCreditPaise(),
    created
  );
  return findUserById(id) as UserRow;
};
