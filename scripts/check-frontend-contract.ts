/**
 * Exercises the API exactly the way the admin panel's React code does, to
 * confirm/refute frontend hypotheses. Throwaway diagnostic.
 *
 *   ./scripts/with-server.sh scripts/check-frontend-contract.ts
 */

const API = 'http://127.0.0.1:8787/api';
const ADMIN = { email: 'pswasti63@gmail.com', password: 'Vault@Admin2026' };

const call = async (path: string, opts: { method?: string; token?: string; body?: unknown } = {}) => {
  const res = await fetch(`${API}${path}`, {
    method: opts.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {})
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {})
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { status: res.status, body: json };
};

const main = async () => {
  const login = await call('/auth/login', { method: 'POST', body: ADMIN });
  const token = login.body.token;
  console.log('login', login.status);

  /* ---- 1. GamesTab.handleSave: PUT the whole game minus availableKeys ---- */
  const created = await call('/games', {
    method: 'POST',
    token,
    body: {
      title: `UI Contract ${Date.now()}`,
      platform: 'Steam',
      genres: ['Action RPG', 'Action Adventure'],
      originalPrice: 1000,
      discountPercent: 10,
      stock: 2,
      keys: ['UC-1', 'UC-2'],
      description: 'x',
      features: ['a', 'b'],
      releaseYear: 2026,
      rating: 4.5
    }
  });
  const id = created.body.game.id;
  console.log('\n== created ==', created.status, 'stock', created.body.game.stock,
    'keys', created.body.game.availableKeys, 'genres', created.body.game.genres);

  // Exactly what GameContext.updateGameDetails sends: whole game, no availableKeys.
  const { availableKeys, ...editable } = created.body.game;
  const saved = await call(`/games/${id}`, {
    method: 'PUT',
    token,
    body: { ...editable, stock: 999, genres: ['Sci-Fi Shooter'] }
  });
  console.log('\n== save (stock 999, genres collapsed to 1) ==');
  console.log('  status', saved.status);
  console.log('  server stock   ->', saved.body.game.stock, '(client sent 999)');
  console.log('  server genres  ->', JSON.stringify(saved.body.game.genres));
  console.log('  server keys    ->', JSON.stringify(saved.body.game.availableKeys));

  // Does the response carry availableKeys at all (so a resync would fix it)?
  console.log('  response has availableKeys?', Array.isArray(saved.body.game.availableKeys));

  /* ---- 2. Restock: does the response let the UI refresh its vault list? ---- */
  const restock = await call(`/games/${id}/keys`, { method: 'POST', token, body: { keys: 'UC-3\nUC-4' } });
  console.log('\n== restock ==', restock.status,
    'stock', restock.body.stock,
    'game.availableKeys', JSON.stringify(restock.body.game.availableKeys));

  const remove = await call(`/games/${id}/keys`, { method: 'DELETE', token, body: { keys: ['UC-4'] } });
  console.log('== withdraw ==', remove.status, 'stock', remove.body.stock,
    'game.availableKeys', JSON.stringify(remove.body.game.availableKeys));

  // Re-saving the form after a restock: the stale draft still holds stock 999 / old keys.
  const stale = await call(`/games/${id}`, { method: 'PUT', token, body: { ...editable, stock: 999 } });
  console.log('== re-save stale draft (stock 999) ==', 'server stock ->', stale.body.game.stock);

  await call(`/games/${id}`, { method: 'DELETE', token });

  /* ---- 3. Gateways: is `configured` returned but dropped by the client? ---- */
  const gw = await call('/gateways/status/all', { token });
  console.log('\n== gateways (admin) ==');
  for (const g of gw.body.gateways) {
    console.log(`  ${g.id} kind=${g.kind} label="${g.label}" configured=${g.configured} keyId=${g.razorpayKeyId ?? '-'}`);
  }

  // Round-trip a razorpay secret exactly as PaymentsTab does.
  const rz = gw.body.gateways.find((g: any) => g.kind === 'razorpay');
  if (rz) {
    const put = await call(`/gateways/${rz.id}`, {
      method: 'PUT',
      token,
      body: { ...rz, razorpayKeyId: rz.razorpayKeyId || 'rzp_live_test123', razorpayKeySecret: 'super_secret_value' }
    });
    console.log('  after saving key+secret -> status', put.status,
      '| response.configured =', put.body.gateway.configured,
      '| response has secret =', 'razorpayKeySecret' in (put.body.gateway || {}));
    const reread = await call('/gateways/status/all', { token });
    const rz2 = reread.body.gateways.find((g: any) => g.id === rz.id);
    console.log('  re-read /status/all    -> configured =', rz2.configured,
      '(client never receives razorpayKeySecret, so it cannot recompute "ready")');
  }

  /* ---- 4. What the Games tab reads for stock on an existing seed game ---- */
  const list = await call('/games?limit=3', { token });
  for (const g of list.body.games) {
    console.log(`\n  seed "${g.title}": stock=${g.stock} keys=${(g.availableKeys || []).length} genres=${JSON.stringify(g.genres)}`);
  }
};

main().catch(e => {
  console.error('FAILED', e);
  process.exit(1);
});
