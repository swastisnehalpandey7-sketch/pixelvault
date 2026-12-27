/**
 * Regression test for the last-key race.
 *
 * Two shoppers hitting wallet checkout at the same instant for a game with a
 * single remaining key must not both succeed. Pricing, the balance check, the
 * debit and the key reservation all have to happen in one transaction.
 *
 * Usage: npx tsx scripts/test-concurrent-checkout.ts   (server must be running)
 */

const BASE = process.env.API_URL || 'http://localhost:8787/api';

const adminEmail = process.env.ADMIN_EMAIL || 'pswasti63@gmail.com';
const adminPassword = process.env.ADMIN_PASSWORD || 'Vault@Admin2026';
const BUYER = { email: 'smoke@buyer.dev', password: 'Buyer@12345' };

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
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {})
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json };
};

const credits = async (token: string) => {
  const me = await api('/auth/me', { token });
  return Number(me.body?.user?.walletBalance || 0);
};

const main = async () => {
  console.log('\nConcurrent checkout — last key must sell exactly once\n');

  const login = await api('/auth/login', {
    method: 'POST',
    body: { email: adminEmail, password: adminPassword }
  });
  if (login.status !== 200) throw new Error(`Admin login failed: ${login.body?.error}`);
  const adminToken = login.body.token;

  // Wallet checkout only runs for signed-in buyers, so use the admin as the buyer.
  await api(`/admin/users/${login.body.user.id}/wallet`, {
    method: 'POST',
    token: adminToken,
    body: { amountRupees: 5000 }
  });
  const balance = await credits(adminToken);

  // A game with exactly one key in stock.
  const created = await api('/games', {
    method: 'POST',
    token: adminToken,
    body: {
      title: 'Concurrency Probe',
      platform: 'PC',
      genres: ['Test'],
      originalPrice: 100,
      discountPercent: 0,
      stock: 1,
      keys: ['ONLY-KEY-0001'],
      editions: [{ id: 'std', name: 'Standard', priceDelta: 0 }],

      features: [],
      isPremiumTier: false,
      isFeatured: false,
      isFlashDeal: false,
      description: 'Temporary test title',
      releaseYear: 2026,
      rating: 5
    }
  });
  if (created.status !== 200 && created.status !== 201) {
    throw new Error(`Could not create the probe game: ${created.body?.error}`);
  }
  const gameId = created.body.game.id;
  const editionId = created.body.game.editions[0].id;

  // Two buyers, two requests, fired together.
  // Reuse the smoke-test buyer so repeated runs do not trip the register rate limit.
  const buyer = await api('/auth/login', {
    method: 'POST',
    body: { email: BUYER.email, password: BUYER.password }
  });
  if (buyer.status !== 200) throw new Error(`Buyer login failed: ${buyer.body?.error}`);
  const buyerToken = buyer.body.token;
  await api(`/admin/users/${buyer.body.user.id}/wallet`, {
    method: 'POST',
    token: adminToken,
    body: { amountRupees: 1000 }
  });

  const attempt = (token: string) =>
    api('/orders/wallet-checkout', {
      method: 'POST',
      token,
      body: { items: [{ gameId, editionId, quantity: 1 }] }
    });

  const [a, b] = await Promise.all([attempt(adminToken), attempt(buyerToken)]);
  const successes = [a, b].filter(r => r.status === 200).length;

  check('exactly one concurrent checkout succeeds', successes === 1, `statuses ${a.status}/${b.status}`);

  const rejected = [a, b].find(r => r.status !== 200);
  check(
    'the loser gets a readable out-of-stock message',
    /stock|left in stock/i.test(rejected?.body?.error || ''),
    rejected?.body?.error || 'no error body'
  );

  const after = await api(`/games/${gameId}`, { token: adminToken });
  const remaining = after.body?.game?.availableKeys?.length;
  const stock = after.body?.game?.stock;
  check('the key pool is empty, not negative', remaining === 0, `${remaining} left, stock=${stock}`);

  // Cleanup: drop the probe game and reset the buyer's wallet.
  await api(`/games/${gameId}`, { method: 'DELETE', token: adminToken });
  await api(`/admin/users/${buyer.body.user.id}/wallet`, {
    method: 'POST',
    token: adminToken,
    body: { amountRupees: 0 }
  });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch(err => {
  console.error('\nFAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
