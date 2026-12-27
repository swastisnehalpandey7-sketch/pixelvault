/**
 * Cookie parsing and session-cookie helpers.
 *
 * The session used to live in localStorage, which any injected script could
 * read and exfiltrate. An httpOnly cookie is not reachable from JavaScript at
 * all, so an XSS bug stops being a full account takeover.
 *
 * A hand-rolled parser is used rather than a dependency because Express does not
 * ship one and the surface we need is tiny: read a cookie, and clear it.
 */

import type { NextFunction, Request, Response } from 'express';

export const SESSION_COOKIE = 'pixelvault_session';

/**
 * The cookie name to actually use. When the cookie will be sent with `Secure`
 * (production HTTPS) it gets the `__Host-` prefix, which browsers enforce:
 * a `__Host-` cookie must be Secure, Path=/, and have no Domain attribute, so
 * no sibling subdomain can set or shadow it. Over plain http (local/LAN) the
 * prefix is illegal and the plain name is used instead.
 */
export const sessionCookieName = (): string =>
  cookieSecure() ? `__Host-${SESSION_COOKIE}` : SESSION_COOKIE;

/**
 * Whether to set the `Secure` cookie attribute.
 *
 * A Secure cookie is correct in production, but browsers refuse to store one
 * over plain http:// — which is exactly what a LAN test at http://192.168.x.x
 * is. The flag defaults to on in production and can be forced off for local
 * network testing, which is the only situation where that is acceptable.
 */
export const cookieSecure = (): boolean => {
  const override = process.env.SESSION_COOKIE_SECURE?.trim().toLowerCase();
  if (override === 'false') return false;
  if (override === 'true') return true;
  return process.env.NODE_ENV === 'production';
};

export const parseCookies = (header: string | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const key = part.slice(0, eq).trim();
    const raw = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
};

export const readCookie = (req: Request, name: string): string | null => {
  const jar = (req as Request & { cookies?: Record<string, string> }).cookies;
  if (jar && name in jar) return jar[name] ?? null;
  return parseCookies(req.headers.cookie)[name] ?? null;
};

export interface SessionCookieOptions {
  /** Milliseconds. Defaults to the JWT lifetime. */
  maxAgeMs?: number;
  /** Set false for `npm run dev` so the cookie works over plain http. */
  secure?: boolean;
}

/**
 * Sets the session cookie. `sameSite: 'lax'` still sends it on top-level
 * navigations, which is what a customer returning from a payment redirect
 * needs, while blocking cross-site POSTs — so CSRF on state-changing routes is
 * covered without a token.
 */
export const setSessionCookie = (
  res: Response,
  token: string,
  opts: SessionCookieOptions = {}
): void => {
  res.cookie(sessionCookieName(), token, {
    httpOnly: true,
    secure: opts.secure ?? cookieSecure(),
    sameSite: 'lax',
    path: '/',
    maxAge: opts.maxAgeMs ?? 7 * 24 * 60 * 60_000
  });
};

export const clearSessionCookie = (res: Response): void => {
  res.clearCookie(sessionCookieName(), {
    httpOnly: true,
    secure: cookieSecure(),
    sameSite: 'lax',
    path: '/'
  });
};

/**
 * Populates `req.cookies` from the raw header.
 *
 * Express does not include cookie parsing, and adding a dependency for twenty
 * lines of work is not worth the supply-chain surface. The Google OAuth
 * callback needs this to read its `state` cookie.
 */
export const cookieMiddleware = (req: Request, _res: Response, next: NextFunction): void => {
  (req as Request & { cookies: Record<string, string> }).cookies = parseCookies(req.headers.cookie);
  next();
};
