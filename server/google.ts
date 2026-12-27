/**
 * Google sign-in (OpenID Connect authorization code flow).
 *
 * Two rules shaped this:
 *
 *  1. The id_token is verified against Google's live JWKS. Decoding it and
 *     reading the `email` claim without checking the signature would let
 *     anyone mint a token for admin@yourdomain.com and sign in as the owner.
 *  2. An account is only linked by email when Google asserts that email is
 *     verified. Otherwise signing in with an unverified Google account could
 *     silently take over the matching local account.
 */

import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo';
/** Google has published both spellings; accepting either avoids a
 * spurious failure if they change. */
const ISSUERS: [string, ...string[]] = ['accounts.google.com', 'https://accounts.google.com'];

export const GOOGLE_SCOPES = ['openid', 'email', 'profile'];

export interface GoogleProfile {
  googleId: string;
  email: string;
  emailVerified: boolean;
  name: string;
  picture: string | null;
}

export class GoogleAuthError extends Error {
  status: number;
  code: string;
  constructor(message: string, code: string, status = 400) {
    super(message);
    this.name = 'GoogleAuthError';
    this.code = code;
    this.status = status;
  }
}

export const isGoogleConfigured = (): boolean =>
  Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim());

/**
 * Where Google sends the browser back to.
 *
 * Defaults to the API, not the SPA, because the callback needs the client
 * secret to exchange the code. The API then redirects to the storefront.
 */
export const googleRedirectUri = (): string => {
  const explicit = process.env.GOOGLE_REDIRECT_URI?.trim();
  if (explicit) return explicit;
  const port = process.env.PORT || '8787';
  return `http://localhost:${port}/api/auth/google/callback`;
};

/** The storefront, after the callback has finished its work. */
const storefrontOrigin = (): string => {
  const explicit = process.env.STOREFRONT_URL?.trim();
  if (explicit) return explicit.replace(/\/$/, '');
  const port = process.env.PORT || '8787';
  return `http://localhost:${port}`;
};

/* ------------------------------ JWKS caching ------------------------------ */

interface Jwk { kid: string; kty: string; alg?: string; use?: string; n: string; e: string }

let cachedKeys: { byKid: Map<string, crypto.KeyObject>; fetchedAt: number } | null = null;
const JWKS_TTL_MS = 60 * 60_000;

/** Google's signing keys rotate rarely, so an hour of caching is plenty. */
const getSigningKeys = async (): Promise<Map<string, crypto.KeyObject>> => {
  if (cachedKeys && Date.now() - cachedKeys.fetchedAt < JWKS_TTL_MS) {
    return cachedKeys.byKid;
  }

  const res = await fetch(JWKS_URL);
  if (!res.ok) {
    throw new GoogleAuthError('Could not reach Google to verify the token.', 'jwks_unavailable', 502);
  }
  const body = (await res.json()) as { keys?: Jwk[] };
  const byKid = new Map<string, crypto.KeyObject>();

  for (const jwk of body.keys || []) {
    if (jwk.kty !== 'RSA') continue;
    try {
      // Node can build a public key straight from the JWK, so no PEM juggling.
      const key = crypto.createPublicKey({
        key: jwk as unknown as crypto.JsonWebKey,
        format: 'jwk'
      });
      byKid.set(jwk.kid, key);
    } catch {
      // A key we cannot parse is simply skipped; another kid may still work.
    }
  }

  if (byKid.size === 0) {
    throw new GoogleAuthError('Google returned no usable signing keys.', 'jwks_empty', 502);
  }

  cachedKeys = { byKid, fetchedAt: Date.now() };
  return byKid;
};

/* --------------------------------- flow ----------------------------------- */

export interface GoogleStartParams {
  /** Opaque value echoed back by Google, verified on return. */
  state: string;
  /** Where the user should land afterwards. */
  returnTo?: string;
}

export const buildAuthUrl = (params: GoogleStartParams): string => {
  const url = new URL(AUTH_ENDPOINT);
  url.searchParams.set('client_id', process.env.GOOGLE_CLIENT_ID!.trim());
  url.searchParams.set('redirect_uri', googleRedirectUri());
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', GOOGLE_SCOPES.join(' '));
  url.searchParams.set('state', params.state);
  // Only ever ask for a fresh consent for an unlinked account.
  url.searchParams.set('prompt', 'select_account');
  url.searchParams.set('access_type', 'offline');
  return url.toString();
};

const exchangeCode = async (code: string): Promise<{ id_token: string; access_token: string }> => {
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID!.trim(),
      client_secret: process.env.GOOGLE_CLIENT_SECRET!.trim(),
      redirect_uri: googleRedirectUri(),
      grant_type: 'authorization_code'
    })
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new GoogleAuthError(
      `Google rejected the sign-in (${res.status}).`,
      'token_exchange_failed',
      502
    );
  }
  return (await res.json()) as { id_token: string; access_token: string };
};

/**
 * Verifies the id_token and returns the claims.
 *
 * The audience must be our own client id, or a token minted for a different app
 * would be accepted.
 */
const verifyIdToken = async (idToken: string): Promise<Record<string, unknown>> => {
  const decoded = jwt.decode(idToken, { complete: true });
  const kid = decoded?.header?.kid;
  const alg = decoded?.header?.alg;
  if (!kid) {
    throw new GoogleAuthError('The token from Google is malformed.', 'malformed_token');
  }
  // 'none' would let anyone skip signature verification entirely.
  if (alg !== 'RS256') {
    throw new GoogleAuthError('Unexpected token signing algorithm.', 'bad_algorithm');
  }

  const keys = await getSigningKeys();
  const key = keys.get(kid);
  if (!key) {
    // A newly rotated key would be a cache miss; refetch once before giving up.
    cachedKeys = null;
    const refreshed = await getSigningKeys();
    if (!refreshed.get(kid)) {
      throw new GoogleAuthError('Unknown signing key from Google.', 'unknown_kid');
    }
    return jwt.verify(idToken, refreshed.get(kid)!.export({ type: 'spki', format: 'pem' }) as string, {
      algorithms: ['RS256'],
      audience: process.env.GOOGLE_CLIENT_ID!.trim(),
      issuer: ISSUERS
    }) as Record<string, unknown>;
  }

  return jwt.verify(idToken, key.export({ type: 'spki', format: 'pem' }) as string, {
    algorithms: ['RS256'],
    audience: process.env.GOOGLE_CLIENT_ID!.trim(),
    issuer: ISSUERS
  }) as Record<string, unknown>;
};

/** Falls back to userinfo when a claim is missing from the id_token. */
const fetchUserInfo = async (accessToken: string): Promise<Record<string, unknown> | null> => {
  try {
    const res = await fetch(USERINFO_ENDPOINT, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
};

export const verifyGoogleCode = async (code: string): Promise<GoogleProfile> => {
  if (!isGoogleConfigured()) {
    throw new GoogleAuthError(
      'Google sign-in is not configured on this store.',
      'not_configured',
      501
    );
  }

  const { id_token: idToken, access_token: accessToken } = await exchangeCode(code);
  const claims = await verifyIdToken(idToken);

  const email = String(claims.email || '').trim().toLowerCase();
  if (!email) {
    throw new GoogleAuthError('Google did not return an email address.', 'no_email');
  }

  let emailVerified = claims.email_verified === true || claims.email_verified === 'true';
  let name = String(claims.name || '').trim();
  let picture = (claims.picture as string) || null;
  const googleId = String(claims.sub || '').trim();
  if (!googleId) {
    throw new GoogleAuthError('Google did not return a subject id.', 'no_subject');
  }

  // Older responses can omit claims; ask the userinfo endpoint rather than
  // creating an account with a blank name.
  if (!name || !picture) {
    const info = await fetchUserInfo(accessToken);
    if (info) {
      name = name || String(info.name || '').trim();
      picture = picture || (info.picture as string) || null;
      if (info.email_verified !== undefined) {
        emailVerified = info.email_verified === true || info.email_verified === 'true';
      }
    }
  }

  return { googleId, email, emailVerified, name, picture };
};

/* ------------------------- state / CSRF protection ------------------------- */

export const newState = (): string => crypto.randomBytes(24).toString('base64url');

/**
 * Where to send the browser once the callback is done.
 *
 * Only same-site paths are honoured, so a crafted `returnTo` cannot bounce
 * someone to an attacker's domain after login.
 */
export const safeReturnTo = (value: unknown): string => {
  const raw = String(value || '').trim();
  if (!raw) return '/';
  // Reject absolute URLs and protocol-relative ones.
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) return '/';
  return raw.startsWith('/') ? raw : '/';
};

export const redirectBack = (returnTo: string, query: Record<string, string> = {}): string => {
  const url = new URL(safeReturnTo(returnTo), storefrontOrigin());
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.toString();
};
