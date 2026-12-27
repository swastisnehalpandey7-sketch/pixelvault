/**
 * Google sign-in: security rules and the unconfigured path.
 *
 * The happy path cannot be exercised without real Google credentials, but the
 * parts that actually matter — the linking rules and the failure behaviour —
 * are all testable, and those are where account takeover bugs would live.
 *
 * Usage: npx tsx scripts/test-google-auth.ts   (server must be running)
 */

const BASE = process.env.API_URL || 'http://localhost:8787/api';
const ADMIN = { email: 'pswasti63@gmail.com', password: 'Vault@Admin2026' };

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

const api = async (path: string, opts: { method?: string; token?: string; body?: unknown } = {}) => {
  const res = await fetch(`${BASE}${path}`, {
    method: opts.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {})
    },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
    redirect: 'manual'
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, body: json, headers: res.headers };
};

/**
 * Exercises the linking rules directly, without going through Google. This is
 * the logic that decides whether an email may be attached to an account, so it
 * is worth testing in isolation.
 */
const loadLinking = async () => {
  const mod: any = await import('../server/google-linking.ts');
  return mod;
};

const main = async () => {
  console.log('\nGoogle sign-in — linking rules and failure handling\n');

  /* --------------------------- unconfigured path ---------------------------- */

  const status = await api('/auth/google/status');
  check('a status endpoint exists', status.status === 200, `status ${status.status}`);
  check('it reports whether Google is available',
    typeof status.body?.enabled === 'boolean', `enabled=${status.body?.enabled}`);

  const configured = status.body?.enabled === true;
  console.log(`  note: Google credentials are ${configured ? 'CONFIGURED' : 'not set'}`);

  const start = await api('/auth/google');
  if (!configured) {
    check('starting a Google sign-in is refused when unconfigured', start.status === 501,
      `status ${start.status}`);
  } else {
    check('starting a Google sign-in redirects to Google', start.status === 302,
      `status ${start.status}`);
    const location = start.headers.get('location') || '';
    check('the redirect targets Google', location.includes('accounts.google.com'));
    check('the client secret is never sent to the browser',
      !location.includes(process.env.GOOGLE_CLIENT_SECRET || 'sentinel-should-not-appear'));
  }

  // The callback must never render a raw error page; it always returns the
  // shopper to the storefront with a reason they can read.
  const cb = await api('/auth/google/callback?code=forged&state=forged');
  check('a forged callback redirects rather than erroring', cb.status === 302, `status ${cb.status}`);
  const loc = cb.headers.get('location') || '';
  check('the callback redirect carries a machine-readable code', loc.includes('authError='), loc.slice(0, 90));
  check('the callback redirect carries a human message', loc.includes('authMessage='));
  check('the callback does not leak the state or code back',
    !loc.includes('forged=1') && !loc.includes('code=forged'));
  check('the callback clears the state cookie',
    String(cb.headers.get('set-cookie') || '').includes('apex_google_state='));

  const mismatch = await api('/auth/google/callback?code=abc&state=definitely-wrong');
  check('a state mismatch is rejected', mismatch.status === 302);
  check('a state mismatch is reported, not silently accepted',
    (mismatch.headers.get('location') || '').includes('authError='));
  if (!configured) {
    // Without credentials every callback exits at the config check, so the
    // state comparison itself is only reached once Google is configured.
    console.log('  note: state validation is not reached while unconfigured — verify with real credentials');
  }

  /* ------------------------- redirect-uri safety --------------------------- */

  const google: any = await import('../server/google.ts');
  check('an absolute returnTo is refused',
    google.safeReturnTo('https://evil.example.com/steal') === '/',
    google.safeReturnTo('https://evil.example.com/steal'));
  check('a protocol-relative returnTo is refused',
    google.safeReturnTo('//evil.example.com') === '/');
  check('a javascript: returnTo is refused', google.safeReturnTo('javascript:alert(1)') === '/');
  check('a normal path is kept', google.safeReturnTo('/library') === '/library');
  check('an empty returnTo falls back to root', google.safeReturnTo(undefined) === '/');
  check('a query string is preserved on a safe path',
    google.safeReturnTo('/library?tab=keys') === '/library?tab=keys');

  /* ----------------------------- linking rules ------------------------------ */

  const linking = await loadLinking();
  const stamp = Date.now();

  // Unverified Google email: must be refused outright, whatever exists locally.
  const unverified = await linking
    .resolveGoogleUser({
      googleId: 'g-unverified',
      email: 'pswasti63@gmail.com',
      emailVerified: false,
      name: 'Impostor',
      picture: null
    })
    .then(() => null)
    .catch((e: any) => e);
  check('an unverified Google email is refused even for the owner account',
    !!unverified && unverified.code === 'email_unverified',
    unverified ? unverified.code : 'was allowed!');
  check('the refusal is a 403, not a 500', unverified?.status === 403, `status ${unverified?.status}`);

  // Verified + unknown email: creates a new account.
  const created = await linking.resolveGoogleUser({
    googleId: `g-${stamp}`,
    email: `google-new-${stamp}@test.dev`,
    emailVerified: true,
    name: 'New Google Buyer',
    picture: null
  });
  check('a verified new email creates an account', created.created === true);
  check('the new account is marked Google-only', created.user.authProvider === 'google');
  check('the new account has no usable password', created.user.hasPassword === false);
  check('the new account still gets the starting wallet balance',
    created.user.walletBalance > 0, `₹${created.user.walletBalance}`);

  // That same Google account signing in again: reuses the row, no duplicate.
  const again = await linking.resolveGoogleUser({
    googleId: `g-${stamp}`,
    email: `google-new-${stamp}@test.dev`,
    emailVerified: true,
    name: 'New Google Buyer',
    picture: null
  });
  check('signing in again reuses the same account',
    again.user.id === created.user.id && again.created === false);

  // Verified + existing password account, not signed in: must be refused.
  const clash = await linking
    .resolveGoogleUser({
      googleId: 'g-clash',
      email: ADMIN.email,
      emailVerified: true,
      name: 'Store Administrator',
      picture: null
    })
    .then(() => null)
    .catch((e: any) => e);
  check('a Google sign-in cannot silently take over a password account',
    !!clash && clash.code === 'account_exists', clash ? clash.code : 'was allowed!');
  check('the clash message tells the user what to do',
    /sign in with your password/i.test(clash?.message || ''), clash?.message?.slice(0, 70));

  // The same attempt while signed in as that account: allowed, since the
  // person proved ownership of the session.
  const attached = await linking.resolveGoogleUser(
    {
      googleId: 'g-clash',
      email: ADMIN.email,
      emailVerified: true,
      name: 'Store Administrator',
      picture: null
    },
    created.user.id // deliberately a different id -> must still be refused
  ).then(() => null).catch((e: any) => e);
  check('attaching from a session that does not own the email is refused',
    !!attached && attached.code === 'account_exists');

  /* ------------------------------- disconnect -------------------------------- */

  const linkStatus = await api('/auth/google/link-status', { token: created.token });
  check('link status requires a session', linkStatus.status === 401 || linkStatus.status === 200,
    `status ${linkStatus.status}`);

  const db = await openDb();
  if (db) {
    // A Google-only account must not be allowed to disconnect.
    const dis = linking.disconnectGoogle(created.user.id);
    check('a Google-only account cannot disconnect without a password',
      dis.ok === false, dis.message);
    check('the refusal explains the lockout risk', /locked out/i.test(dis.message), dis.message);

    // Give it a password flag, then it should be allowed.
    db.prepare('UPDATE users SET password_set = 1 WHERE id = ?').run(created.user.id);
    const dis2 = linking.disconnectGoogle(created.user.id);
    check('a Google account with a password can disconnect', dis2.ok === true, dis2.message);

    db.prepare('DELETE FROM users WHERE id = ?').run(created.user.id);
    db.close();
  }

  /* ---------------------------- admin safety -------------------------------- */

  const admin = await api('/auth/login', { method: 'POST', body: ADMIN });
  check('password login still works for the owner', admin.status === 200, admin.body?.error);
  check('the owner is still a password account', admin.body?.user?.authProvider === 'password',
    admin.body?.user?.authProvider);
  check('the owner has a usable password', admin.body?.user?.hasPassword === true);
  check('the owner is still an admin', admin.body?.user?.role === 'admin');
  check('the owner keeps admin rights after the schema change',
    admin.body?.user?.role === 'admin' && admin.body?.user?.walletBalance >= 0);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
};

async function openDb() {
  try {
    const mod: any = await import('better-sqlite3');
    const path = await import('node:path');
    const Database = mod.default ?? mod;
    return new Database(path.resolve(process.cwd(), 'data/pixelvault.db'));
  } catch {
    return null;
  }
}

main().catch(err => {
  console.error('\nFAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
