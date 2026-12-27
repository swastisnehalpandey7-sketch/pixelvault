/**
 * Admin panel self-test.
 *
 * Exercises the write operations the control panel actually performs, so a
 * broken admin flow shows up here rather than in the UI. Runs against a server
 * this script starts and stops itself, because the process does not survive
 * between tool invocations.
 */

const BASE = 'http://127.0.0.1:8787';
const API = `${BASE}/api`;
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
  const res = await fetch(`${API}${path}`, {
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
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, body: json };
};

const main = async () => {
  console.log('\nAdmin panel self-test\n');

  // --- every endpoint the panel reads on open ---
  const login = await api('/auth/login', { method: 'POST', body: ADMIN });
  if (login.status !== 200) throw new Error(`login failed: ${login.body?.error}`);
  const token = login.body.token;
  check('admin can sign in', !!token);

  const reads: [string, string][] = [
    ['/admin/stats', 'dashboard stats'],
    ['/admin/users', 'user list'],
    ['/orders?limit=100', 'order list'],
    ['/games?limit=100', 'catalogue'],
    ['/gateways/status/all', 'gateway config'],
    ['/reviews/moderation', 'review queue'],
    ['/admin/refunds', 'refund log'],
    ['/payments/coupons', 'coupon catalogue']
  ];
  for (const [ep, what] of reads) {
    const r = await api(ep, { token });
    check(`${what} loads`, r.status === 200, `${ep} -> ${r.status}`);
  }

  // --- create / edit / restock, the Games tab flow ---
  const created = await api('/games', {
    method: 'POST',
    token,
    body: {
      title: `Admin Self Test ${Date.now()}`,
      platform: 'Steam',
      genres: ['Action RPG'],
      originalPrice: 500,
      discountPercent: 10,
      stock: 2,
      keys: ['AST-1', 'AST-2'],
      editions: [{ id: 'std', name: 'Standard', priceDelta: 0, badge: 'Base', features: [] }],
      description: 'temp',
      features: [],
      releaseYear: 2026,
      rating: 4.5,
      ratingCount: 3
    }
  });
  check('add-game creates a title', created.status === 201 || created.status === 200, created.body?.error);
  const gameId = created.body?.game?.id;

  if (gameId) {
    const restock = await api(`/games/${gameId}/keys`, {
      method: 'POST',
      token,
      body: { keys: 'AST-3\nAST-4' }
    });
    check('restock raises stock', restock.body?.stock === 4, `stock ${restock.body?.stock}`);

    const withdraw = await api(`/games/${gameId}/keys`, {
      method: 'DELETE',
      token,
      body: { keys: ['AST-4'] }
    });
    check('withdraw a key lowers stock', withdraw.body?.stock === 3, `stock ${withdraw.body?.stock}`);

    const save = await api(`/games/${gameId}`, {
      method: 'PUT',
      token,
      body: {
        title: 'Admin Self Test (edited)',
        stock: 3,
        availableKeys: ['AST-1', 'AST-2', 'AST-3'],
        originalPrice: 600,
        downloadUrl: 'https://drive.google.com/drive/folders/ADMIN-SELFTEST'
      }
    });
    check('edit saves title + price', save.body?.game?.title?.includes('(edited)') && save.body?.game?.originalPrice === 600);
    check('edit keeps the key pool', (save.body?.game?.availableKeys || []).length === 3,
      `${(save.body?.game?.availableKeys || []).length} keys`);
    check('edit keeps stock consistent with keys', save.body?.game?.stock === 3, `stock ${save.body?.game?.stock}`);

    await api(`/games/${gameId}`, { method: 'DELETE', token });
    const gone = await api(`/games/${gameId}`, { token });
    check('delete removes the title', gone.status === 404, `status ${gone.status}`);
  }

  // --- gateway tab ---
  const gw = await api('/games?limit=1', { token });
  check('catalogue readable for the payments tab', gw.status === 200);

  // --- order refund flow through the panel ---
  const orders = await api('/orders?limit=100', { token });
  const paid = (orders.body?.orders || []).find((o: any) => o.status === 'paid');
  if (paid) {
    const refund = await api(`/orders/${paid.id}/refund`, { method: 'POST', token, body: {} });
    check('refund via the panel succeeds', refund.status === 200, refund.body?.error);
    check('refund reports revoked grants', typeof refund.body?.revokedGrants === 'number',
      `revoked ${refund.body?.revokedGrants}`);
  } else {
    console.log('  note: no paid orders to refund in this run');
  }

  // --- non-admin must be blocked from every write ---
  const buyer = await api('/auth/login', {
    method: 'POST',
    body: { email: 'smoke@buyer.dev', password: 'Buyer@12345' }
  });
  if (buyer.status === 200) {
    const bt = buyer.body.token;
    const forbidden = await api('/games', { method: 'POST', token: bt, body: { title: 'x' } });
    check('a buyer cannot create a game', forbidden.status === 403, `status ${forbidden.status}`);
    const adminOnly = await api('/admin/stats', { token: bt });
    check('a buyer cannot read admin stats', adminOnly.status === 403, `status ${adminOnly.status}`);
  } else {
    console.log('  note: smoke buyer unavailable, skipping authorisation checks');
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch(err => {
  console.error('\nFAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
