/**
 * Download grant security tests.
 *
 * Verifies that the permanent mirror URL is never handed to a buyer, and that
 * a grant is short-lived, bound to the paying account, and spent on first use.
 *
 * Usage: npx tsx scripts/test-download-tokens.ts   (server must be running)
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

const main = async () => {
  console.log('\nDownload grants — signed, short-lived, single use\n');

  const admin = await api('/auth/login', { method: 'POST', body: ADMIN });
  if (admin.status !== 200) throw new Error(`Admin login failed: ${admin.body?.error}`);
  const adminToken = admin.body.token;

  // Two distinct buyers, so we can prove a grant is bound to its owner.
  // Registration is rate limited per IP, so fall back to the two accounts that
  // always exist: the owner and the smoke-test buyer.
  const SHARED = [
    { email: 'smoke@buyer.dev', password: 'Buyer@12345' },
    ADMIN
  ];

  const mkBuyer = async (label: string, index: number) => {
    const res = await api('/auth/register', {
      method: 'POST',
      body: { name: `Grant ${label}`, email: `grant-${label}-${Date.now()}@test.dev`, password: 'Grant@12345' }
    });
    if (res.status === 200 || res.status === 201) {
      return { token: res.body.token, id: res.body.user.id };
    }
    const shared = await api('/auth/login', { method: 'POST', body: SHARED[index] });
    if (shared.status !== 200) {
      throw new Error(`Could not obtain buyer ${label}: ${res.body?.error} / ${shared.body?.error}`);
    }
    return { token: shared.body.token, id: shared.body.user.id };
  };

  const buyerA = await mkBuyer('a', 0);
  const buyerB = await mkBuyer('b', 1);
  for (const b of [buyerA, buyerB]) {
    await api(`/admin/users/${b.id}/wallet`, { method: 'POST', token: adminToken, body: { amountRupees: 5000 } });
  }

  // Probe game with a real-looking mirror URL we can assert is never leaked.
  const SECRET_URL = 'https://drive.google.com/drive/folders/SUPER-SECRET-MIRROR-ID';
  const created = await api('/games', {
    method: 'POST',
    token: adminToken,
    body: {
      title: `Grant Probe ${Date.now()}`,
      platform: 'Steam',
      genres: ['Action RPG'],
      originalPrice: 300,
      discountPercent: 0,
      stock: 3,
      keys: ['GRANT-KEY-1', 'GRANT-KEY-2', 'GRANT-KEY-3'],
      downloadUrl: SECRET_URL,
      downloadSize: '70.0 GB',
      downloadNote: 'Test mirror',
      editions: [{ id: 'std', name: 'Standard', priceDelta: 0, badge: 'Base', features: [] }],
      description: 'Temporary grant test title.',
      features: [],
      releaseYear: 2026,
      rating: 4.5,
      ratingCount: 5
    }
  });
  if (created.status !== 201 && created.status !== 200) {
    throw new Error(`Could not create probe game: ${created.body?.error}`);
  }
  const gameId = created.body.game.id;
  const editionId = created.body.game.editions[0].id;

  // Buyer A buys it.
  const buy = await api('/orders/wallet-checkout', {
    method: 'POST',
    token: buyerA.token,
    body: { items: [{ gameId, editionId, quantity: 1 }] }
  });
  check('buyer A purchases the probe game', buy.status === 200, buy.body?.error);
  const orderItemId = buy.body?.order?.lines?.[0]?.id;
  check('order line carries an id for grant issuance', Boolean(orderItemId));

  // 1. The buyer's own library must NOT contain the raw mirror URL.
  const myOrders = await api('/orders/mine', { token: buyerA.token });
  const line = myOrders.body.orders[0].lines[0];
  check('buyer never receives the raw mirror URL', !line.downloadUrl, line.downloadUrl || 'absent');
  check('buyer is told a download is ready', line.downloadReady === true);
  const serialised = JSON.stringify(myOrders.body);
  check('the secret URL appears nowhere in the buyer payload', !serialised.includes('SUPER-SECRET-MIRROR-ID'));

  // 2. The catalogue payload is clean for buyers too.
  const cat = await api('/games', { token: buyerA.token });
  check('catalogue hides the mirror URL from buyers', !JSON.stringify(cat.body).includes('SUPER-SECRET-MIRROR-ID'));

  // 3. Issuing requires authentication.
  const noAuth = await api(`/downloads/${orderItemId}/token`, { method: 'POST' });
  check('issuing a grant requires a session', noAuth.status === 401, noAuth.body?.error);

  // 4. Another buyer cannot mint a grant for someone else's line.
  const wrongUser = await api(`/downloads/${orderItemId}/token`, { method: 'POST', token: buyerB.token });
  check('a non-owner cannot mint a grant', wrongUser.status === 404, wrongUser.body?.error);

  // 5. Issue a grant and check its shape.
  const grant = await api(`/downloads/${orderItemId}/token`, { method: 'POST', token: buyerA.token });
  check('owner can mint a grant', grant.status === 200, grant.body?.error);
  check('grant is advertised as single use', grant.body?.singleUse === true);
  check('grant has a short lifetime', grant.body?.expiresInSeconds <= 900, `${grant.body?.expiresInSeconds}s`);
  check('grant does not embed the mirror URL', !JSON.stringify(grant.body).includes('SUPER-SECRET-MIRROR-ID'));
  const grantPath: string = grant.body.grantPath;
  check('grant path is a signed token URL', /^\/api\/downloads\/d\/v1\./.test(grantPath || ''), grantPath);

  // 6. Tampering is rejected.
  const tampered = grantPath.replace(/\.[^.]+$/, '.AAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  const tamperedRes = await api(tampered.replace('/api', ''));
  check('a tampered signature is rejected', tamperedRes.status === 400, tamperedRes.body?.error);

  // 7. An already-expired grant is refused. Mint one with a tiny TTL.
  const shortGrant = await api(`/downloads/${orderItemId}/token`, {
    method: 'POST',
    token: buyerA.token,
    body: { ttlSeconds: 1 }
  });
  await new Promise(r => setTimeout(r, 1600));
  const expired = await api(shortGrant.body.grantPath.replace('/api', ''));
  check('an expired grant is refused with 410', expired.status === 410, expired.body?.error);

  // 8. First redemption succeeds and burns the grant.
  const first = await api(grantPath.replace('/api', ''), { token: buyerA.token });
  check('first redemption succeeds', first.status === 302, `status ${first.status}`);
  const location = first.headers.get('location') || '';
  check('redemption resolves to the real mirror', location.includes('SUPER-SECRET-MIRROR-ID'), location.slice(0, 60));

  // 9. Replay is refused.
  const replay = await api(grantPath.replace('/api', ''), { token: buyerA.token });
  check('a spent grant cannot be replayed', replay.status === 409, replay.body?.error);
  check('replay explains it was already used', /already been used/i.test(replay.body?.error || ''));

  // 10. A grant issued to A is not usable by B.
  const grant2 = await api(`/downloads/${orderItemId}/token`, { method: 'POST', token: buyerA.token });
  const stolen = await api(grant2.body.grantPath.replace('/api', ''), { token: buyerB.token });
  check("another account cannot redeem someone else's grant", stolen.status === 400, stolen.body?.error);
  const grant2still = await api(grant2.body.grantPath.replace('/api', ''), { token: buyerA.token });
  check('the blocked attempt did not burn the grant', grant2still.status === 302, `status ${grant2still.status}`);

  // 11. Revoking clears outstanding grants.
  const grant3 = await api(`/downloads/${orderItemId}/token`, { method: 'POST', token: buyerA.token });
  const revoke = await api(`/downloads/${orderItemId}/token`, { method: 'DELETE', token: buyerA.token });
  check('owner can revoke outstanding grants', revoke.status === 200 && revoke.body?.revoked >= 1, JSON.stringify(revoke.body));
  const afterRevoke = await api(grant3.body.grantPath.replace('/api', ''), { token: buyerA.token });
  check('a revoked grant is refused', afterRevoke.status === 404, afterRevoke.body?.error);

  // 12. Refunding invalidates future grants.
  const buy2 = await api('/orders/wallet-checkout', {
    method: 'POST',
    token: buyerB.token,
    body: { items: [{ gameId, editionId, quantity: 1 }] }
  });
  const bItem = buy2.body?.order?.lines?.[0]?.id;
  const beforeRefund = await api(`/downloads/${bItem}/token`, { method: 'POST', token: buyerB.token });
  check('buyer B can mint a grant after paying', beforeRefund.status === 200, beforeRefund.body?.error);
  const bOrder = buy2.body.order.id;
  await api(`/orders/${bOrder}/refund`, { method: 'POST', token: adminToken });
  const afterRefund = await api(`/downloads/${bItem}/token`, { method: 'POST', token: buyerB.token });
  check('a refunded line cannot mint new grants', afterRefund.status === 403, afterRefund.body?.error);
  const stale = await api(beforeRefund.body.grantPath.replace('/api', ''), { token: buyerB.token });
  check('a grant from before the refund is refused', stale.status === 409 || stale.status === 404, `status ${stale.status}`);

  // 12b. License keys are masked in payloads and only released on demand.
  const maskedLine = myOrders.body.orders.flatMap((o: any) => o.lines)[0];
  check('buyer sees a masked license key',
    /•/.test(maskedLine.licenseKey), maskedLine.licenseKey);
  check('the payload does not contain the raw key',
    !JSON.stringify(myOrders.body).includes('GRANT-KEY-1'));
  const revealed = await api(`/downloads/${maskedLine.id}/reveal`, {
    method: 'POST',
    token: buyerA.token
  });
  check('reveal returns the real key', revealed.body?.licenseKey === 'GRANT-KEY-1',
    revealed.body?.licenseKey || revealed.body?.error);
  check('reveal also reports a masked form for reference',
    /•/.test(revealed.body?.masked || ''), revealed.body?.masked);
  check('reveal grants a short window', revealed.body?.expiresInSeconds <= 300,
    `${revealed.body?.expiresInSeconds}s`);
  const revealByOther = await api(`/downloads/${maskedLine.id}/reveal`, {
    method: 'POST',
    token: buyerB.token
  });
  check('another account cannot reveal this key', revealByOther.status === 404,
    `status ${revealByOther.status}`);

  // 12c. The admin still sees raw keys, for fulfilment work.
  // Paginated, so ask for a page big enough to contain the probe order.
  const adminView = await api('/orders?limit=100', { token: adminToken });
  const adminLines = adminView.body.orders.flatMap((o: any) => o.lines);
  const adminHasRaw = adminLines.some((l: any) => l.licenseKey === 'GRANT-KEY-1' && !/•/.test(l.licenseKey));
  check('admin views still see the raw key', adminHasRaw);

  // 13. /downloads/mine reports the entitlement list without URLs.
  const mine = await api('/downloads/mine', { token: buyerA.token });
  check('entitlement list is available', mine.status === 200 && Array.isArray(mine.body.items));
  check('entitlement list leaks no URL', !JSON.stringify(mine.body).includes('SUPER-SECRET-MIRROR-ID'));

  // Cleanup.
  await api(`/games/${gameId}`, { method: 'DELETE', token: adminToken });
  for (const b of [buyerA, buyerB]) {
    await api(`/admin/users/${b.id}/wallet`, { method: 'POST', token: adminToken, body: { amountRupees: 0 } });
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch(err => {
  console.error('\nFAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
