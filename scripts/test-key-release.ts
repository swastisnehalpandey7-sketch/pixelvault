/**
 * Abandoned-payment key release.
 *
 * A pending order holds a reserved license key. If the shopper never pays and
 * cancels (or the stale-order sweep fires), that key must go back into the pool
 * so it can be sold again. This writes a pending order directly to simulate an
 * intent that was created but abandoned, then cancels it through the API.
 *
 * Run with: npx tsx scripts/test-key-release.ts  (server must be running)
 */
import Database from 'better-sqlite3';
import path from 'node:path';

const DB_PATH = path.resolve(process.cwd(), 'data/pixelvault.db');
const db = new Database(DB_PATH);
const API = process.env.API_URL || 'http://localhost:8787';
const ADMIN = { email: 'pswasti63@gmail.com', password: 'Vault@Admin2026' };

const post = (p: string, body: unknown, token?: string) =>
  fetch(`${API}${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  });

const json = async (res: Response) => res.json() as Promise<any>;

// Admin session, used to create and later clean up the probe game.
const adminLogin = await post('/api/auth/login', ADMIN);
const admin = await json(adminLogin);
if (!admin.token) throw new Error(`admin login failed: ${admin.error}`);

// Buyer session.
const BUYER = { email: 'release@test.dev', password: 'Buyer@12345' };
let buyerAuth = await json(await post('/api/auth/login', BUYER));
if (!buyerAuth.token) {
  buyerAuth = await json(await post('/api/auth/register', { name: 'Release Tester', ...BUYER }));
}
if (!buyerAuth.token) throw new Error(`buyer sign-in failed: ${buyerAuth.error}`);
const buyerId: string = buyerAuth.user.id;

// Give the buyer credit so the probe purchase can settle instantly.
await post(`/api/admin/users/${buyerId}/wallet`, { amountRupees: 2000 }, admin.token);

// A dedicated probe game, so the test never depends on catalog stock that
// earlier runs may have consumed.
const created = await json(
  await post(
    '/api/games',
    {
      title: `Key Release Probe ${Date.now()}`,
      platform: 'Steam',
      genres: ['Action RPG'],
      originalPrice: 100,
      discountPercent: 0,
      stock: 2,
      keys: ['RELEASE-KEY-A', 'RELEASE-KEY-B'],
      editions: [{ id: 'std', name: 'Standard', priceDelta: 0, badge: 'Base', features: [] }],
      description: 'Temporary key-release test title.',
      features: [],
      releaseYear: 2026,
      rating: 5,
      ratingCount: 1
    },
    admin.token
  )
);
if (!created.game) throw new Error(`could not create probe game: ${created.error}`);

const gameId: string = created.game.id;
const editionId: string = created.game.editions[0].id;
const game = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId) as {
  id: string;
  title: string;
  keys_json: string;
  download_url: string;
  download_size: string;
  stock: number;
};

const before = { keys: (JSON.parse(game.keys_json) as string[]).length, stock: game.stock };

// Simulate a Razorpay intent that reserved a key but never got paid.
const orderId = 'ord_test_' + Date.now().toString(36);
db.prepare(
  `INSERT INTO orders (id, public_ref, user_id, status, amount_paise, currency, gateway, customer_name, customer_email, created_at, razorpay_order_id)
   VALUES (?, ?, ?, 'pending', 499900, 'INR', 'Razorpay', 'Release Tester', ?, ?, ?)`
).run(
  orderId,
  'NVXT' + Date.now().toString(36).toUpperCase().slice(-6),
  buyerId,
  BUYER.email,
  new Date().toISOString(),
  'order_test_' + Date.now().toString(36)
);

const reserved = (JSON.parse(game.keys_json) as string[])[0];
const remaining = (JSON.parse(game.keys_json) as string[]).filter(k => k !== reserved);
db.prepare('UPDATE games SET keys_json = ?, stock = ? WHERE id = ?').run(
  JSON.stringify(remaining),
  remaining.length,
  game.id
);
db.prepare(
  `INSERT INTO order_items (id, order_id, game_id, game_title, edition_id, edition_name, unit_price_paise, license_key, download_url, download_size, drive_unlocked)
   VALUES (?, ?, ?, ?, 'std', 'Standard Edition', 499900, ?, ?, ?, 0)`
).run(
  'itm_test_' + Date.now().toString(36),
  orderId,
  game.id,
  game.title,
  reserved,
  game.download_url,
  game.download_size
);

const held = db.prepare('SELECT keys_json, stock FROM games WHERE id = ?').get(game.id) as {
  keys_json: string;
  stock: number;
};

console.log(`\n${game.title}`);
console.log(`  before reservation: ${before.keys} keys / stock ${before.stock}`);
console.log(`  while pending:      ${JSON.parse(held.keys_json).length} keys / stock ${held.stock}`);

const cancel = await post('/api/payments/cancel', { orderId }, buyerAuth.token);
console.log(`  cancel status:      ${cancel.status} ${JSON.stringify(await json(cancel))}`);

const after = db.prepare('SELECT keys_json, stock FROM games WHERE id = ?').get(game.id) as {
  keys_json: string;
  stock: number;
};
const restored: string[] = JSON.parse(after.keys_json);
const order = db.prepare('SELECT status FROM orders WHERE id = ?').get(orderId) as { status: string };

console.log(`  after cancel:       ${restored.length} keys / stock ${after.stock}`);
console.log(`  order status:       ${order.status}`);

const ok =
  restored.length === before.keys &&
  restored.includes(reserved) &&
  after.stock === before.stock &&
  order.status === 'failed';

console.log(ok ? '\n  PASS: reserved key was returned to the pool' : '\n  FAIL: key not restored');

// Cleanup: drop the synthetic order and the probe game.
db.prepare('DELETE FROM orders WHERE id = ?').run(orderId);
await fetch(`${API}/api/games/${gameId}`, {
  method: 'DELETE',
  headers: { authorization: `Bearer ${admin.token}` }
});
await post(`/api/admin/users/${buyerId}/wallet`, { amountRupees: 0 }, admin.token);

process.exit(ok ? 0 : 1);
