/**
 * Admin catalogue management tests.
 *
 * These cover three regressions that made the admin panel look broken:
 *
 *  1. `updateGame` never wrote `keys_json`, so a full form save silently
 *     discarded any keys the admin had added.
 *  2. `syncGameStock` is `min(stock, keyCount)`, so adding keys could never
 *     *raise* stock — restocking did nothing.
 *  3. A partial update (e.g. the Drive-link editor) treated a missing
 *     `availableKeys` as empty and wiped the whole pool.
 *
 * Usage: npx tsx scripts/test-admin-catalogue.ts   (server must be running)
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

const keyCount = (g: any) => (g?.availableKeys || []).length;

const main = async () => {
  console.log('\nAdmin catalogue — restock, partial saves, stock integrity\n');

  const admin = await api('/auth/login', { method: 'POST', body: ADMIN });
  if (admin.status !== 200) throw new Error(`Admin login failed: ${admin.body?.error}`);
  const token = admin.body.token;

  const created = await api('/games', {
    method: 'POST',
    token,
    body: {
      title: `Admin Probe ${Date.now()}`,
      platform: 'Steam',
      genres: ['Action RPG'],
      originalPrice: 500,
      discountPercent: 10,
      stock: 2,
      keys: ['ADMIN-K1', 'ADMIN-K2'],
      editions: [{ id: 'std', name: 'Standard', priceDelta: 0, badge: 'Base', features: [] }],
      description: 'Temporary admin test title.',
      features: [],
      releaseYear: 2026,
      rating: 4.2,
      ratingCount: 12
    }
  });
  if (!created.body.game) throw new Error(`Could not create probe: ${created.body?.error}`);
  const id = created.body.game.id;
  const read = async () => (await api(`/games/${id}`, { token })).body.game;

  check('probe starts with 2 keys in stock', keyCount(await read()) === 2, `${keyCount(await read())} keys`);

  /* -------------------------- 1. restocking raises stock ---------------------- */

  const restock = await api(`/games/${id}/keys`, {
    method: 'POST',
    token,
    body: { keys: 'ADMIN-K3\nADMIN-K4\nADMIN-K5' }
  });
  check('restock accepts a pasted blob of keys', restock.status === 200, restock.body?.error);
  check('restock reports how many were added', restock.body?.added === 3, `added ${restock.body?.added}`);
  const afterRestock = await read();
  check('restock raises the key pool', keyCount(afterRestock) === 5, `${keyCount(afterRestock)} keys`);
  check('restock raises stock to match', afterRestock.stock === 5, `stock ${afterRestock.stock}`);
  check('restock response carries the whole game', Boolean(restock.body?.game));

  /* -------------------------- 2. duplicates are refused ----------------------- */

  const dup = await api(`/games/${id}/keys`, { method: 'POST', token, body: { keys: 'ADMIN-K3' } });
  check('a duplicate key is rejected', dup.status === 409, dup.body?.error);
  check('the pool is unchanged after a rejection', keyCount(await read()) === 5);

  const empty = await api(`/games/${id}/keys`, { method: 'POST', token, body: { keys: '   ' } });
  check('an empty paste is rejected', empty.status === 400, empty.body?.error);

  /* ------------------------- 3. partial saves keep the pool ------------------- */

  // This is what the Drive-link editor sends: two fields, no keys.
  const linkOnly = await api(`/games/${id}`, {
    method: 'PUT',
    token,
    body: { downloadUrl: 'https://drive.google.com/drive/folders/ADMIN-PROBE' }
  });
  check('a partial save succeeds', linkOnly.status === 200, linkOnly.body?.error);
  const afterPartial = await read();
  check('a partial save does NOT wipe the key pool', keyCount(afterPartial) === 5,
    `${keyCount(afterPartial)} keys`);
  check('a partial save keeps stock correct', afterPartial.stock === 5, `stock ${afterPartial.stock}`);
  check('a partial save still applies its field',
    afterPartial.downloadUrl === 'https://drive.google.com/drive/folders/ADMIN-PROBE');

  /* --------------------- 4. a full save can add keys too ---------------------- */

  const full = await api(`/games/${id}`, {
    method: 'PUT',
    token,
    body: {
      availableKeys: ['ADMIN-K1', 'ADMIN-K2', 'ADMIN-K3', 'ADMIN-K4', 'ADMIN-K5', 'ADMIN-K6'],
      stock: 6,
      title: 'Admin Probe (edited)'
    }
  });
  check('a full save persists the edited key pool', keyCount(full.body?.game) === 6,
    `${keyCount(full.body?.game)} keys`);
  check('a full save persists the edited stock', full.body?.game?.stock === 6);
  check('a full save persists the edited title', full.body?.game?.title === 'Admin Probe (edited)');

  /* --------------------------- 5. withdrawing keys --------------------------- */

  const withdraw = await api(`/games/${id}/keys`, {
    method: 'DELETE',
    token,
    body: { keys: ['ADMIN-K6'] }
  });
  check('withdrawing a key works', withdraw.status === 200, withdraw.body?.error);
  check('the withdrawn key is returned', withdraw.body?.removed?.[0] === 'ADMIN-K6');
  const afterWithdraw = await read();
  check('withdrawing lowers the pool', keyCount(afterWithdraw) === 5, `${keyCount(afterWithdraw)} keys`);
  check('withdrawing lowers stock', afterWithdraw.stock === 5, `stock ${afterWithdraw.stock}`);

  const withdrawMissing = await api(`/games/${id}/keys`, {
    method: 'DELETE',
    token,
    body: { keys: ['NOT-A-REAL-KEY'] }
  });
  check('withdrawing an unknown key is refused', withdrawMissing.status === 404);

  /* ------------------------- 6. stock cannot exceed keys --------------------- */

  const inflate = await api(`/games/${id}`, {
    method: 'PUT',
    token,
    body: { stock: 999, availableKeys: ['ADMIN-K1', 'ADMIN-K2'] }
  });
  check('stock cannot be inflated past the key pool', inflate.body?.game?.stock === 2,
    `asked 999, got ${inflate.body?.game?.stock}`);

  /* ------------------------- 7. the editorial rating ------------------------- */

  const rated = await api(`/games/${id}`, {
    method: 'PUT',
    token,
    body: { availableKeys: ['ADMIN-K1', 'ADMIN-K2'], rating: 3.7, ratingCount: 41 }
  });
  check('the editorial rating is editable', rated.body?.game?.rating === 3.7,
    `rating ${rated.body?.game?.rating}`);
  check('the rating count is editable', rated.body?.game?.ratingCount === 41,
    `count ${rated.body?.game?.ratingCount}`);

  /* --------------------------- 8. authorisation ----------------------------- */

  const anon = await api(`/games/${id}/keys`, { method: 'POST', body: { keys: 'NOPE' } });
  check('restocking requires admin', anon.status === 401, `status ${anon.status}`);

  /* --------------------------- 9. new games exist --------------------------- */

  const catalogue = await api('/games?limit=100');
  const titles = catalogue.body.games.map((g: any) => g.title);
  check('the catalogue has grown past the original 8', catalogue.body.games.length >= 15,
    `${catalogue.body.games.length} titles`);
  const expected = [
    'The Witcher 4: Sirens of the Deep',
    'Helldivers II: Democracy Void',
    'Frostpunk 2: Beyond the Ice',
    'Cruise Zero: Apex Circuit',
    'Ashenfall: Last Light Keep'
  ];
  for (const t of expected) {
    check(`"${t}" is in the catalogue`, titles.includes(t));
  }

  // Cleanup.
  await api(`/games/${id}`, { method: 'DELETE', token });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch(err => {
  console.error('\nFAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
