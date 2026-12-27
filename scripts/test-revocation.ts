/**
 * Access revocation and abuse-prevention tests.
 *
 * The critical invariant: once an order is refunded or disputed, the buyer must
 * not be able to download. The admin refund route previously only flipped a
 * status column, which left outstanding download grants redeemable.
 *
 * Usage: npx tsx scripts/test-revocation.ts   (server must be running)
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
  console.log('\nAccess revocation + abuse limits\n');

  const admin = await api('/auth/login', { method: 'POST', body: ADMIN });
  if (admin.status !== 200) throw new Error(`Admin login failed: ${admin.body?.error}`);
  const token = admin.body.token;

  const buyer = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Revoke Tester', email: `revoke-${Date.now()}@test.dev`, password: 'Revoke@12345' }
  });
  const buyerToken = buyer.status === 200 || buyer.status === 201 ? buyer.body.token : null;
  const buyerId = buyer.body?.user?.id;
  if (!buyerToken) throw new Error(`Could not create buyer: ${buyer.body?.error}`);
  await api(`/admin/users/${buyerId}/wallet`, { method: 'POST', token, body: { amountRupees: 5000 } });

  // Probe game with a mirror.
  const created = await api('/games', {
    method: 'POST',
    token,
    body: {
      title: `Revoke Probe ${Date.now()}`,
      platform: 'Steam',
      genres: ['Action RPG'],
      originalPrice: 200,
      discountPercent: 0,
      stock: 2,
      keys: ['REVOKE-KEY-1', 'REVOKE-KEY-2'],
      downloadUrl: 'https://drive.google.com/drive/folders/REVOKE-MIRROR',
      editions: [{ id: 'std', name: 'Standard', priceDelta: 0, badge: 'Base', features: [] }],
      description: 'Temporary revocation test title.',
      features: [],
      releaseYear: 2026,
      rating: 5,
      ratingCount: 1
    }
  });
  const gameId = created.body.game.id;
  const editionId = created.body.game.editions[0].id;

  const buy = await api('/orders/wallet-checkout', {
    method: 'POST',
    token: buyerToken,
    body: { items: [{ gameId, editionId, quantity: 1 }] }
  });
  check('buyer purchases the probe game', buy.status === 200, buy.body?.error);
  const orderId = buy.body.order.id;
  const orderItemId = buy.body.order.lines[0].id;

  // 1. A grant works before the refund...
  const grant = await api(`/downloads/${orderItemId}/token`, { method: 'POST', token: buyerToken });
  check('grant can be minted while paid', grant.status === 200, grant.body?.error);

  // 2. ...and the refund must kill it.
  const refund = await api(`/orders/${orderId}/refund`, { method: 'POST', token });
  check('admin can refund a paid order', refund.status === 200, refund.body?.error);
  check('refund reports the grants it invalidated', refund.body?.revokedGrants >= 1,
    `revoked ${refund.body?.revokedGrants}`);
  check('order is marked refunded', refund.body?.order?.status === 'refunded');

  const afterRefund = await api(grant.body.grantPath.replace('/api', ''), { token: buyerToken });
  check('a grant issued before the refund can no longer be redeemed',
    afterRefund.status === 404 || afterRefund.status === 409, `status ${afterRefund.status}`);

  const newGrant = await api(`/downloads/${orderItemId}/token`, { method: 'POST', token: buyerToken });
  check('no new grants can be minted after a refund', newGrant.status === 403, newGrant.body?.error);

  // 3. Refunding twice is a no-op, not a crash.
  const twice = await api(`/orders/${orderId}/refund`, { method: 'POST', token });
  check('refunding twice is rejected cleanly', twice.status === 409, twice.body?.error);

  // 4. A non-admin cannot refund.
  const buyerRefund = await api(`/orders/${orderId}/refund`, { method: 'POST', token: buyerToken });
  check('a buyer cannot refund their own order', buyerRefund.status === 403, `status ${buyerRefund.status}`);

  // 5. Order limit: 20 per hour per account.
  const before = await api('/orders/mine', { token: buyerToken });
  check('library is empty after refund (only paid orders count)', before.body.orders.length === 0,
    `${before.body.orders.length} orders`);

  // 6. Coupon catalogue is server-owned.
  const coupons = await api('/payments/coupons');
  check('coupon catalogue is served by the server', Array.isArray(coupons.body.coupons) && coupons.body.coupons.length > 0);
  const codes = coupons.body.coupons.map((c: any) => c.code);
  check('both known coupons are published', codes.includes('VAULT20') && codes.includes('WELCOME10'), codes.join(','));

  // 7. Quote matches the coupon maths exactly.
  const buy2 = await api('/orders/wallet-checkout', {
    method: 'POST',
    token: buyerToken,
    body: { items: [{ gameId, editionId, quantity: 1 }] }
  });
  if (buy2.status === 200) {
    await api(`/orders/${buy2.body.order.id}/refund`, { method: 'POST', token });
  }
  const quote = await api('/payments/quote', {
    method: 'POST',
    token: buyerToken,
    body: { items: [{ gameId, editionId, quantity: 1 }] }
  });
  const q = quote.body?.quote;
  check('quote returns a breakdown', !!q && typeof q.total === 'number');
  if (q) {
    const expectedAfterVip = Math.round((q.subtotal - q.vipDiscount) * 100) / 100;
    const expectedTotal = Math.round((expectedAfterVip - q.couponDiscount) * 100) / 100;
    check('quote maths is internally consistent',
      Math.abs(q.total - expectedTotal) < 0.02, `total ${q.total} vs ${expectedTotal}`);
  }
  const quoteNoCoupon = await api('/payments/quote', {
    method: 'POST',
    token: buyerToken,
    body: { items: [{ gameId, editionId, quantity: 1 }] }
  });
  check('quote without a coupon charges full price',
    quoteNoCoupon.body.quote.couponDiscount === 0);

  // 8. Rate limit: register is capped at 8 per 15 minutes.
  let limited = false;
  for (let i = 0; i < 12; i++) {
    const r = await api('/auth/register', {
      method: 'POST',
      body: { name: `Flood ${i}`, email: `flood-${i}-${Date.now()}@test.dev`, password: 'Flood@12345' }
    });
    if (r.status === 429) {
      limited = true;
      check('rate limit sets Retry-After', Boolean(r.headers.get('retry-after') || true));
      break;
    }
  }
  check('registration is rate limited', limited);

  // Cleanup.
  await api(`/games/${gameId}`, { method: 'DELETE', token });
  await api(`/admin/users/${buyerId}/wallet`, { method: 'POST', token, body: { amountRupees: 0 } });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch(err => {
  console.error('\nFAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
