/**
 * Regression test: the Google callback must honour the session the visitor
 * already has.
 *
 * The bug this guards against was in the route wiring, not in the linking
 * rules. `/google/callback` reads `req.authUser?.id` to decide whether a
 * Google sign-in may attach to the signed-in account, but `optionalAuth` — the
 * only middleware that populates `req.authUser` without rejecting the request —
 * was not in the route's chain. Every callback therefore passed `undefined`,
 * and a buyer who signed in with their password and then connected Google was
 * bounced with `account_exists` instead of having it linked.
 *
 * This cannot be caught by scripts/test-google-auth.ts: that suite exercises
 * the linking rules by calling `resolveGoogleUser()` directly, passing
 * `currentUserId` by hand, and its HTTP callback checks all exit before the
 * session is ever read.
 *
 * Reaching the callback with a real session needs a `code` that Google accepts,
 * which is why the Google endpoints are faked here. Nothing in our own modules
 * is stubbed — `google.ts` runs its genuine JWKS fetch and RS256 signature
 * verification against a locally generated key, so a broken signature check
 * would still fail this test.
 *
 * Usage: npx tsx scripts/test-google-session-link.ts   (no server needed)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import jwt from 'jsonwebtoken';

/* ------------------------- environment, before imports --------------------- */

// db.ts reads DATA_DIR at import time and auth.ts resolves JWT_SECRET at
// import time, so both must be in place before anything below is imported.
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-google-link-'));
process.env.DATA_DIR = DATA_DIR;
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-only-secret-not-used-anywhere-else-0123456789';
// Non-empty, so isGoogleConfigured() is true and the callback gets past its
// first guard and actually reaches the session read.
process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.SESSION_COOKIE_SECURE = 'false';
process.env.STOREFRONT_URL = 'http://localhost:5173';

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID!;
const USER_EMAIL = 'link-test-user@test.dev';
const USER_PASSWORD = 'Str0ngTestPassw0rd!';

/* ------------------------------ fake Google -------------------------------- */

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'test-signing-key-1';
const jwk = publicKey.export({ format: 'jwk' }) as crypto.JsonWebKey;

const signIdToken = (email: string) =>
  jwt.sign(
    {
      sub: 'google-subject-link-test',
      email,
      email_verified: true,
      name: 'Link Test',
      picture: 'https://example.test/avatar.png'
    },
    privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    { algorithm: 'RS256', keyid: KID, issuer: 'https://accounts.google.com', audience: CLIENT_ID }
  );

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

let idTokenFor = USER_EMAIL;
/** Set to bypass normal minting, so a forged token can be served instead. */
let idTokenOverride: (() => string) | null = null;

const installGoogleStub = () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const id_token = idTokenOverride ? idTokenOverride() : signIdToken(idTokenFor);
      return json({ id_token, access_token: 'fake-access-token' });
    }
    if (url.startsWith('https://www.googleapis.com/oauth2/v3/certs')) {
      return json({ keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] });
    }
    if (url.startsWith('https://openidconnect.googleapis.com/v1/userinfo')) {
      return new Response('{}', { status: 500 });
    }
    // Everything else — this test's own requests to the local server — passes
    // straight through.
    return realFetch(input, init);
  }) as typeof fetch;
};

/* --------------------------------- harness --------------------------------- */

let passed = 0;
let failed = 0;

const check = (label: string, ok: boolean, detail = '') => {
  if (ok) {
    passed++;
    console.log(`  PASS  ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const cookieValue = (setCookies: string[], name: string): string | null => {
  const raw = setCookies.find(c => c.startsWith(`${name}=`));
  if (!raw) return null;
  return decodeURIComponent(raw.split(';')[0].slice(name.length + 1));
};

const main = async () => {
  console.log('\nGoogle callback — the existing session must be honoured\n');
  installGoogleStub();

  const express = (await import('express')).default;
  const { cookieMiddleware } = await import('../server/session-cookie.ts');
  const { authRouter } = await import('../server/routes-auth.ts');
  const { createUser, signToken, findUserByEmail } = await import('../server/auth.ts');

  // Only the auth router is mounted: the session cookie and the route's own
  // middleware chain are what is under test.
  const app = express();
  app.use(express.json());
  app.use(cookieMiddleware);
  app.use('/api/auth', authRouter);

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}/api/auth`;

  try {
    const user = await createUser({ name: 'Link Test', email: USER_EMAIL, password: USER_PASSWORD });
    const session = signToken(user);

    /* -------------------- signed in as the owner of the email ---------------- */

    const start = await fetch(`${base}/google`, {
      headers: { cookie: `apex_session=${session}` },
      redirect: 'manual'
    });
    check('the sign-in start redirects to Google', start.status === 302, `status ${start.status}`);

    const stateCookies = start.headers.getSetCookie();
    const state = cookieValue(stateCookies, 'apex_google_state');
    check('a state cookie is issued', !!state);

    const callback = await fetch(
      `${base}/google/callback?code=fake-authorization-code&state=${encodeURIComponent(state!)}`,
      { headers: { cookie: `apex_session=${session}; apex_google_state=${state}` }, redirect: 'manual' }
    );
    const location = callback.headers.get('location') || '';

    check('the callback redirects', callback.status === 302, `status ${callback.status}`);
    check(
      'the session is honoured — Google attaches to the signed-in account',
      location.includes('auth=ok'),
      location.slice(0, 100)
    );
    check('it is not refused as an account clash', !location.includes('account_exists'));
    check(
      'a fresh session cookie is issued',
      cookieValue(callback.headers.getSetCookie(), 'apex_session') !== null
    );

    const linked = findUserByEmail(USER_EMAIL)!;
    check('the account is now Google-connected', linked.auth_provider === 'google',
      `auth_provider=${linked.auth_provider}`);
    check('the password still works as a fallback', linked.password_set === 1);

    /* ------------------- same attempt with no session cookie ----------------- */

    const strangerEmail = 'link-test-stranger@test.dev';
    await createUser({ name: 'Link Stranger', email: strangerEmail, password: USER_PASSWORD });
    idTokenFor = strangerEmail;

    const anonStart = await fetch(`${base}/google`, { redirect: 'manual' });
    const anonState = cookieValue(anonStart.headers.getSetCookie(), 'apex_google_state');
    const anonCallback = await fetch(
      `${base}/google/callback?code=fake-authorization-code&state=${encodeURIComponent(anonState!)}`,
      { headers: { cookie: `apex_google_state=${anonState}` }, redirect: 'manual' }
    );
    const anonLocation = anonCallback.headers.get('location') || '';

    check(
      'without a session the same attempt is still refused',
      anonLocation.includes('authError=account_exists'),
      anonLocation.slice(0, 100)
    );
    check(
      'the refused account is left as a password account',
      findUserByEmail(strangerEmail)!.auth_provider === 'password'
    );

    /* ------------------------------ signature check ------------------------- */

    // If the stub were being trusted blindly this would pass; proving the
    // verification is real means tampering has to fail it.
    idTokenFor = 'tamper@test.dev';
    const tamperStart = await fetch(`${base}/google`, { redirect: 'manual' });
    const tamperState = cookieValue(tamperStart.headers.getSetCookie(), 'apex_google_state');
    idTokenOverride = () =>
      jwt.sign(
        { sub: 'x', email: 'tamper@test.dev', email_verified: true, name: 'T', picture: 'p' },
        crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
          .export({ type: 'pkcs8', format: 'pem' }) as string,
        { algorithm: 'RS256', keyid: KID, issuer: 'https://accounts.google.com', audience: CLIENT_ID }
      );
    const tamperCallback = await fetch(
      `${base}/google/callback?code=fake&state=${encodeURIComponent(tamperState!)}`,
      { headers: { cookie: `apex_google_state=${tamperState}` }, redirect: 'manual' }
    );
    idTokenOverride = null;
    check(
      'a token signed by an unknown key is rejected',
      (tamperCallback.headers.get('location') || '').includes('authError='),
      (tamperCallback.headers.get('location') || '').slice(0, 90)
    );
  } finally {
    server.close();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
};

main().catch(err => {
  console.error(err);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  process.exit(1);
});
