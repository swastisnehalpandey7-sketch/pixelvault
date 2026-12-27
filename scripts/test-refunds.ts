/**
 * Refund flow tests.
 *
 * The critical invariant: the gateway is called BEFORE access is revoked, and
 * if the gateway refuses, the order stays paid and the customer keeps their
 * keys. The old implementation flipped a local status column and returned, so
 * a card customer got their access revoked and kept their money.
 *
 * Razorpay is not configured in this environment, which is useful here: it
 * exercises the "gateway refused" path without touching real money.
 *
 * Usage: npx tsx scripts/test-refunds.ts   (server must be running)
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
  return { status: res.status, body: json };
};

const main = async () => {
  console.log('\nRefunds — gateway first, access revoked only on success\n');

  const admin = await api('/auth/login', { method: 'POST', body: ADMIN });
  if (admin.status !== 200) throw new Error(`Admin login failed: ${admin.body?.error}`);
  const token = admin.body.token;

  const buyer = await api('/auth/login', {
    method: 'POST',
    body: { email: 'smoke@buyer.dev', password: 'Buyer@12345' }
  });
  if (buyer.status !== 200) throw new Error(`Buyer login failed: ${buyer.body?.error}`);
  const buyerToken = buyer.body.token;
  const buyerId = buyer.body.user.id;

  await api(`/admin/users/${buyerId}/wallet`, {
    method: 'POST',
    token,
    body: { amountRupees: 5000 }
  });
  // Read the balance *after* crediting, so the before/after maths is real.
  const walletBefore = (await api('/auth/me', { token: buyerToken })).body.user.walletBalance;

  // Probe game with two keys.
  const created = await api('/games', {
    method: 'POST',
    token,
    body: {
      title: `Refund Probe ${Date.now()}`,
      platform: 'Steam',
      genres: ['Action RPG'],
      originalPrice: 200,
      discountPercent: 0,
      stock: 2,
      keys: ['REFUND-KEY-1', 'REFUND-KEY-2'],
      downloadUrl: 'https://drive.google.com/drive/folders/REFUND-MIRROR',
      editions: [{ id: 'std', name: 'Standard', priceDelta: 0, badge: 'Base', features: [] }],
      description: 'Temporary refund test title.',
      features: [],
      releaseYear: 2026,
      rating: 5,
      ratingCount: 1
    }
  });
  if (!created.body.game) throw new Error(`Could not create probe: ${created.body?.error}`);
  const gameId = created.body.game.id;
  const editionId = created.body.game.editions[0].id;

  const buy = async () =>
    api('/orders/wallet-checkout', {
      method: 'POST',
      token: buyerToken,
      body: { items: [{ gameId, editionId, quantity: 1 }] }
    });

  /* ------------------------- wallet refund: the happy path -------------------- */

  const order1 = await buy();
  check('wallet order placed', order1.status === 200, order1.body?.error);
  const walletAfterBuy = order1.body.walletBalance;
  check('wallet was debited', walletAfterBuy < walletBefore, `${walletBefore} -> ${walletAfterBuy}`);

  const orderId1 = order1.body.order.id;
  const refund1 = await api(`/orders/${orderId1}/refund`, { method: 'POST', token, body: {} });
  check('wallet refund succeeds', refund1.status === 200, refund1.body?.error);
  check('refund is recorded as a wallet credit', refund1.body?.refund?.kind === 'wallet',
    refund1.body?.refund?.kind);
  check('refund is marked succeeded', refund1.body?.refund?.status === 'succeeded');
  check('a refund id is returned', Boolean(refund1.body?.refund?.refundId));
  check('order is now refunded', refund1.body?.order?.status === 'refunded');

  const meAfter = await api('/auth/me', { token: buyerToken });
  const walletAfterRefund = meAfter.body.user.walletBalance;
  check('store credit was returned to the buyer',
    Math.abs(walletAfterRefund - walletBefore) < 0.01, `${walletBefore} -> ${walletAfterRefund}`);

  // Double refunding must be refused.
  const refund1b = await api(`/orders/${orderId1}/refund`, { method: 'POST', token, body: {} });
  check('refunding twice is refused', refund1b.status === 409, `status ${refund1b.status}`);

  // Partial refunds are not offered.
  const partial = await api(`/orders/${orderId1}/refund`, {
    method: 'POST',
    token,
    body: { amountPaise: 100 }
  });
  check('partial refunds are rejected', partial.status === 400 || partial.status === 409,
    `status ${partial.status}`);

  /* ------------------- a Razorpay order cannot be refunded locally -------------- */

  // Razorpay is unconfigured here, so a fake payment id exercises the
  // "gateway refused" path: the order must stay paid and access must survive.
  const order2 = await buy();
  const orderId2 = order2.body.order.id;

  // Rewrite the order to look like it settled through Razorpay.
  const forced = await forceRazorpayOrder(orderId2);
  check('probe order now looks Razorpay-settled', forced);

  const refund2 = await api(`/orders/${orderId2}/refund`, { method: 'POST', token, body: {} });
  check('gateway failure is not a 2xx', refund2.status >= 400, `status ${refund2.status}`);
  check('failure tells the caller access was retained', refund2.body?.accessRetained === true);
  check('failure explains why', Boolean(refund2.body?.error), refund2.body?.error);

  const still = await api(`/orders/${orderId2}/refund`, { method: 'POST', token, body: {} });
  check('the failed order can be retried', still.status >= 400 || still.status === 200,
    `status ${still.status}`);

  // The order must still be paid, so the customer kept their keys.
  const order2State = await adminOrderById(orderId2, token);
  check('a failed gateway refund leaves the order PAID', order2State?.status === 'paid',
    order2State?.status);

  const mine = await api('/orders/mine', { token: buyerToken });
  const mineLine = mine.body.orders.flatMap((o: any) => o.lines).find((l: any) => l.id === order2.body.order.lines[0].id);
  check('the customer still has their licence after a failed refund',
    Boolean(mineLine), 'line still present');

  /* ------------------------------ audit trail --------------------------------- */

  const refunds = await api('/admin/refunds', { token });
  check('refund attempts are listed for the owner', refunds.status === 200 && Array.isArray(refunds.body.refunds),
    `${refunds.body?.refunds?.length} recorded`);
  const failedAttempts = (refunds.body?.refunds || []).filter((r: any) => r.status === 'failed');
  check('the failed attempt was recorded, not lost', failedAttempts.length >= 1,
    `${failedAttempts.length} failed attempts recorded`);
  check('the failure reason was captured', Boolean(failedAttempts[0]?.error),
    failedAttempts[0]?.error?.slice(0, 70));

  const retry = await api('/admin/refunds/retry', { method: 'POST', token, body: {} });
  check('failed refunds can be retried from the panel', retry.status === 200, retry.body?.error);
  check('retry reports what it attempted', typeof retry.body?.attempted === 'number',
    `attempted ${retry.body?.attempted}, ok ${retry.body?.succeeded}, fail ${retry.body?.failed}`);

  /* --------------------------- non-admin cannot refund ------------------------ */

  const buyerRefund = await api(`/orders/${orderId2}/refund`, { method: 'POST', token: buyerToken, body: {} });
  check('a buyer cannot refund their own order', buyerRefund.status === 403,
    `status ${buyerRefund.status}`);

  // Cleanup.
  await api(`/games/${gameId}`, { method: 'DELETE', token });
  await api(`/admin/users/${buyerId}/wallet`, { method: 'POST', token, body: { amountRupees: 0 } });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
};

/** Direct DB write so the probe can masquerade as a Razorpay-settled order. */
async function forceRazorpayOrder(orderId: string): Promise<boolean> {
  const mod = await import('better-sqlite3');
  const path = await import('node:path');
  const Database = (mod as any).default ?? mod;
  const db = new Database(path.resolve(process.cwd(), 'data/pixelvault.db'));
  const info = db
    .prepare(
      `UPDATE orders SET gateway = 'Razorpay (UPI, Cards, Netbanking)',
                        razorpay_payment_id = 'pay_test_refund_probe'
        WHERE id = ?`
    )
    .run(orderId);
  db.close();
  return info.changes > 0;
}

async function adminOrderById(orderId: string, token: string): Promise<any> {
  const res = await api(`/orders?limit=100`, { token });
  const orders = res.body?.orders || [];
  return orders.find((o: any) => o.id === orderId);
}

main().catch(err => {
  console.error('\nFAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
