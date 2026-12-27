/**
 * End-to-end API check against a running server (npm run dev:api).
 * Run with: npx tsx scripts/smoke.ts
 */
const API = process.env.API_URL || 'http://localhost:8787';

let passed = 0;
let failed = 0;

const check = (name: string, ok: boolean, detail = '') => {
  if (ok) {
    passed++;
    console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

const call = async (
  path: string,
  opts: { method?: string; token?: string; body?: unknown } = {}
): Promise<{ status: number; json: any }> => {
  const res = await fetch(`${API}${path}`, {
    method: opts.method || 'GET',
    headers: {
      'content-type': 'application/json',
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {})
    },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {})
  });
  const text = await res.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, json };
};

const ADMIN = { email: 'pswasti63@gmail.com', password: 'Vault@Admin2026' };
const BUYER = { name: 'Smoke Buyer', email: 'smoke@buyer.dev', password: 'Buyer@12345' };
// Asserted to never appear in any buyer-facing payload.
const TEST_DRIVE_URL = 'https://drive.google.com/drive/folders/smoke-test';

console.log('\nPixelVault API smoke test\n');

/* ------------------------------- public reads ------------------------------- */

const health = await call('/api/health');
check('health endpoint responds', health.status === 200 && health.json.ok === true);

const anonGames = await call('/api/games');
const games = anonGames.json.games || [];
check('catalog is seeded', games.length > 0, `${games.length} games`);
check(
  'public catalog hides the license key vault',
  games.every((g: any) => !('availableKeys' in g))
);
check(
  'public catalog hides the Drive mirror link',
  games.every((g: any) => !('downloadUrl' in g)),
  'size metadata is still shown'
);

const detail = await call(`/api/games/${games[0].id}`);
check('game detail responds', detail.status === 200);
check('game detail hides keys + drive link', !('availableKeys' in detail.json.game) && !('downloadUrl' in detail.json.game));

/* ---------------------------------- auth ------------------------------------ */

const badLogin = await call('/api/auth/login', { method: 'POST', body: { ...ADMIN, password: 'wrong' } });
check('wrong password is rejected', badLogin.status === 401);

const adminLogin = await call('/api/auth/login', { method: 'POST', body: ADMIN });
const adminToken = adminLogin.json.token;
check('admin can sign in', Boolean(adminToken));
check('admin login has admin role', adminLogin.json.user?.role === 'admin');

// Reuse the buyer across runs.
let buyerToken = '';
const buyerLogin = await call('/api/auth/login', { method: 'POST', body: BUYER });
if (buyerLogin.status === 200) {
  buyerToken = buyerLogin.json.token;
} else {
  const reg = await call('/api/auth/register', { method: 'POST', body: BUYER });
  buyerToken = reg.json.token;
}
check('buyer account works', Boolean(buyerToken));

const me = await call('/api/auth/me', { token: buyerToken });
const buyerId = me.json.user?.id;
check('bearer token resolves a session', me.status === 200 && Boolean(buyerId));

/* ----------------------------------- RBAC ----------------------------------- */

check('buyer cannot read admin stats', (await call('/api/admin/stats', { token: buyerToken })).status === 403);
check('admin can read admin stats', (await call('/api/admin/stats', { token: adminToken })).status === 200);
check(
  'buyer cannot create games',
  (await call('/api/games', { method: 'POST', token: buyerToken, body: { title: 'Hack' } })).status === 403
);
check('anonymous cannot create games', (await call('/api/games', { method: 'POST', body: { title: 'Hack' } })).status === 401);

/* ------------------------------ admin sees keys ----------------------------- */

const adminGames = await call('/api/games', { token: adminToken });
const adminView = adminGames.json.games[0];
check('admin view includes the key vault', Array.isArray(adminView.availableKeys));
check('admin view includes the Drive link', typeof adminView.downloadUrl === 'string');

/* ----------------------------- create a test game --------------------------- */

const stamp = Date.now().toString(36);
const created = await call('/api/games', {
  method: 'POST',
  token: adminToken,
  body: {
    title: `Smoke Test Game ${stamp}`,
    publisher: 'Test Publisher',
    platform: 'Steam',
    originalPrice: 1000,
    discountPercent: 0,
    stock: 5,
    keys: 'SMOKE-KEY-1\nSMOKE-KEY-2\nSMOKE-KEY-3\nSMOKE-KEY-4\nSMOKE-KEY-5',
    downloadUrl: TEST_DRIVE_URL,
    downloadSize: '10 GB',
    editions: [{ id: 'std', name: 'Standard Edition', priceDelta: 0, features: ['Base key'] }]
  }
});
const testGame = created.json.game;
check('admin can create a game', created.status === 201 && Boolean(testGame?.id));
check('stock is clamped to the key pool', testGame?.stock === 5, `stock=${testGame?.stock}`);
check('keys were parsed from the textarea', testGame?.availableKeys?.length === 5);

/* -------------------------------- price math -------------------------------- */

const wallet = await call(`/api/admin/users/${buyerId}/wallet`, {
  method: 'POST',
  token: adminToken,
  body: { amountRupees: 5000 }
});
check('admin can top up a wallet', wallet.status === 200);

const free = await call('/api/orders/wallet-checkout', {
  method: 'POST',
  token: buyerToken,
  body: { items: [{ gameId: testGame.id, editionId: 'std', quantity: 1 }], coupon: 'NOPE' }
});
check('unknown coupon is ignored, not applied', free.status === 200 && free.json.order.amount === 1000, `₹${free.json.order?.amount}`);

const discounted = await call('/api/orders/wallet-checkout', {
  method: 'POST',
  token: buyerToken,
  body: { items: [{ gameId: testGame.id, editionId: 'std', quantity: 1 }], coupon: 'VAULT20' }
});
check('VAULT20 coupon takes 20% off', discounted.json.order?.amount === 800, `₹${discounted.json.order?.amount}`);

const tooMany = await call('/api/orders/wallet-checkout', {
  method: 'POST',
  token: buyerToken,
  body: { items: [{ gameId: testGame.id, editionId: 'std', quantity: 10 }] }
});
check('cannot buy more keys than exist', tooMany.status === 400, tooMany.json.error);

const fakePrice = await call('/api/orders/wallet-checkout', {
  method: 'POST',
  token: buyerToken,
  body: {
    items: [{ gameId: testGame.id, editionId: 'std', quantity: 1, price: 1, originalPrice: 1 }],
    coupon: 'FREE'
  }
});
check(
  'client-supplied prices are ignored',
  fakePrice.status === 200 && fakePrice.json.order.amount === 1000,
  `₹${fakePrice.json.order?.amount}`
);

/* --------------------------- keys + drive unlock --------------------------- */

const afterBuys = (await call('/api/games', { token: adminToken })).json.games.find(
  (g: any) => g.id === testGame.id
);
check('purchased keys left the pool', afterBuys.availableKeys.length === 2, `${afterBuys.availableKeys.length} left`);
check('stock tracks the key pool', afterBuys.stock === 2, `stock=${afterBuys.stock}`);

const library = await call('/api/orders/mine', { token: buyerToken });
// Buyers are told a download is ready but never receive the permanent mirror
// URL — that now comes from a short-lived signed grant instead.
const allUnlocked = library.json.orders.every((o: any) => o.lines.every((l: any) => l.driveUnlocked && l.downloadReady));
check('paid orders report the download as ready', library.json.orders.length > 0 && allUnlocked);
check(
  'paid orders withhold the raw Drive link from buyers',
  !JSON.stringify(library.json).includes(TEST_DRIVE_URL)
);
check(
  'paid orders include the license key',
  library.json.orders.every((o: any) => o.lines.every((l: any) => typeof l.licenseKey === 'string' && l.licenseKey))
);

/* -------------------------------- refunds ----------------------------------- */

const paidOrder = library.json.orders[0];
const refund = await call(`/api/orders/${paidOrder.id}/refund`, { method: 'POST', token: adminToken });
check('admin can refund an order', refund.status === 200);
const afterRefund = await call('/api/orders/mine', { token: buyerToken });
const stillListed = afterRefund.json.orders.some((o: any) => o.id === paidOrder.id);
check('refunded orders disappear from the library', !stillListed);

/* ----------------------------- razorpay gating ------------------------------ */

const intent = await call('/api/payments/intent', {
  method: 'POST',
  token: buyerToken,
  body: { items: [{ gameId: testGame.id, editionId: 'std', quantity: 1 }] }
});
check(
  'razorpay checkout is refused while unconfigured',
  intent.status === 503,
  intent.json.error?.slice(0, 60)
);

const badVerify = await call('/api/payments/verify', {
  method: 'POST',
  token: buyerToken,
  body: { orderId: 'nope', razorpay_order_id: 'a', razorpay_payment_id: 'b', signature: 'c' }
});
check('verify rejects unknown orders', badVerify.status === 404);

/* --------------------------------- gateways --------------------------------- */

const anonGateways = await call('/api/gateways');
check('buyers can list gateways', anonGateways.status === 200);
check('gateway list never leaks the key secret', anonGateways.json.gateways.every((g: any) => !('razorpayKeySecret' in g)));

const gwEdit = await call('/api/gateways/gw_razorpay', {
  method: 'PUT',
  token: adminToken,
  body: { label: 'Razorpay Updated', razorpayKeyId: 'rzp_test_123' }
});
check('admin can edit a gateway', gwEdit.status === 200 && gwEdit.json.gateway.label === 'Razorpay Updated');
check('admin response includes the key id', gwEdit.json.gateway.razorpayKeyId === 'rzp_test_123');

const nested = await call('/api/gateways/gw_razorpay', {
  method: 'PUT',
  token: adminToken,
  body: { config: { payeeName: 'Vault Owner' } }
});
check('nested config payloads are accepted', nested.status === 200 && nested.json.gateway.payeeName === 'Vault Owner');

const gwStatus = await call('/api/gateways/status/all', { token: adminToken });
const rz = gwStatus.json.gateways.find((g: any) => g.kind === 'razorpay');
check('gateway reports unconfigured without a secret', rz?.configured === false);

// Put the gateway back the way it was so reruns start clean.
await call('/api/gateways/gw_razorpay', {
  method: 'PUT',
  token: adminToken,
  body: { label: 'Razorpay (UPI, Cards, Netbanking)', razorpayKeyId: '', payeeName: '' }
});

/* ------------------------------ recovery code ------------------------------- */

const status = await call('/api/auth/recovery-status');
check('recovery code is configured', status.json.configured === true);

const wrongCode = await call('/api/auth/recovery/reset', {
  method: 'POST',
  body: { email: ADMIN.email, code: 'WRONG-CODE', newPassword: 'NewAdmin@2026' }
});
check('wrong recovery code is rejected', wrongCode.status === 401);

const notOwner = await call('/api/auth/recovery/reset', {
  method: 'POST',
  body: { email: BUYER.email, code: 'NVX-VAULT-2026', newPassword: 'Hijacked@2026' }
});
check('recovery code cannot reset a buyer account', notOwner.status === 404);

const buyerStill = await call('/api/auth/login', { method: 'POST', body: BUYER });
check('buyer password was not changed by recovery attempt', buyerStill.status === 200);

/* ---------------------------------- cleanup --------------------------------- */

await call(`/api/games/${testGame.id}`, { method: 'DELETE', token: adminToken });
const gone = await call(`/api/games/${testGame.id}`);
check('admin can delete a game', gone.status === 404);

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
