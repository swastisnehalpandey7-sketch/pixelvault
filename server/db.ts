import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const DB_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
const DB_PATH = path.join(DB_DIR, 'pixelvault.db');

fs.mkdirSync(DB_DIR, { recursive: true });

export const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

export const nowIso = () => new Date().toISOString();
export const randomId = (prefix: string) => `${prefix}_${randomBytes(9).toString('hex')}`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  email             TEXT NOT NULL UNIQUE,
  password_hash     TEXT NOT NULL,
  role              TEXT NOT NULL DEFAULT 'buyer',
  avatar            TEXT,
  is_premium        INTEGER NOT NULL DEFAULT 0,
  premium_expiry    TEXT,
  wallet_paise      INTEGER NOT NULL DEFAULT 10000,
  token_version     INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  -- 'password' for the classic flow, 'google' when the account has no usable
  -- password. Google-only rows still carry a password_hash, but it is a random
  -- secret that nobody holds, so password login can never match it.
  auth_provider     TEXT NOT NULL DEFAULT 'password'
);

CREATE TABLE IF NOT EXISTS games (
  id                TEXT PRIMARY KEY,
  slug              TEXT NOT NULL,
  title             TEXT NOT NULL,
  publisher         TEXT,
  developer         TEXT,
  release_year      INTEGER,
  platform          TEXT NOT NULL,
  genres_json       TEXT NOT NULL DEFAULT '[]',
  cover_image       TEXT,
  banner_image      TEXT,
  description       TEXT,
  features_json     TEXT NOT NULL DEFAULT '[]',
  price_paise       INTEGER NOT NULL,
  discount_percent  INTEGER NOT NULL DEFAULT 0,
  is_premium        INTEGER NOT NULL DEFAULT 0,
  is_featured       INTEGER NOT NULL DEFAULT 0,
  is_flash_deal     INTEGER NOT NULL DEFAULT 0,
  is_published      INTEGER NOT NULL DEFAULT 1,
  price_pending     INTEGER NOT NULL DEFAULT 0,
  store_url         TEXT NOT NULL DEFAULT '',
  flash_ends_hours  INTEGER,
  rating            REAL NOT NULL DEFAULT 5,
  rating_count      INTEGER NOT NULL DEFAULT 0,
  metacritic        INTEGER NOT NULL DEFAULT 90,
  stock             INTEGER NOT NULL DEFAULT 0,
  seller_json       TEXT NOT NULL DEFAULT '{}',
  editions_json     TEXT NOT NULL DEFAULT '[]',
  keys_json         TEXT NOT NULL DEFAULT '[]',
  download_url      TEXT NOT NULL DEFAULT '',
  download_size     TEXT,
  download_note     TEXT,
  min_specs_json    TEXT NOT NULL DEFAULT '{}',
  rec_specs_json    TEXT NOT NULL DEFAULT '{}',
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_games_featured ON games(is_featured);
CREATE INDEX IF NOT EXISTS idx_games_flash ON games(is_flash_deal);

CREATE TABLE IF NOT EXISTS payment_gateways (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  label         TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  enabled       INTEGER NOT NULL DEFAULT 0,
  config_json   TEXT NOT NULL DEFAULT '{}',
  instructions  TEXT NOT NULL DEFAULT '',
  sort_order    INTEGER NOT NULL DEFAULT 0,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id                    TEXT PRIMARY KEY,
  public_ref            TEXT NOT NULL UNIQUE,
  user_id               TEXT NOT NULL REFERENCES users(id),
  status                TEXT NOT NULL DEFAULT 'pending',
  amount_paise          INTEGER NOT NULL,
  currency              TEXT NOT NULL DEFAULT 'INR',
  gateway               TEXT NOT NULL,
  gateway_reference     TEXT,
  razorpay_order_id     TEXT,
  razorpay_payment_id   TEXT,
  customer_name         TEXT NOT NULL,
  customer_email        TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  paid_at               TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

CREATE TABLE IF NOT EXISTS order_items (
  id              TEXT PRIMARY KEY,
  order_id        TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  game_id         TEXT NOT NULL,
  game_title      TEXT NOT NULL,
  platform        TEXT,
  cover_image     TEXT,
  edition_id      TEXT,
  edition_name    TEXT NOT NULL,
  unit_price_paise INTEGER NOT NULL,
  license_key     TEXT NOT NULL,
  download_url    TEXT NOT NULL DEFAULT '',
  download_size   TEXT,
  download_note   TEXT,
  drive_unlocked  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_items_user ON order_items(order_id, drive_unlocked);

CREATE TABLE IF NOT EXISTS downloads (
  id            TEXT PRIMARY KEY,
  token         TEXT NOT NULL UNIQUE,
  order_item_id TEXT NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL REFERENCES users(id),
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS downloads (
  id            TEXT PRIMARY KEY,
  token         TEXT NOT NULL UNIQUE,
  order_item_id TEXT NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL REFERENCES users(id),
  created_at    TEXT NOT NULL
);

-- Short-lived, single-use download grants.
--
-- The token itself is an HMAC-signed string, but the row is the source of
-- truth for "has this already been spent". redeemed_at is what makes a grant
-- single-use, and expires_at gives it a hard ceiling regardless of whether
-- the signature is still cryptographically valid.
CREATE TABLE IF NOT EXISTS download_tokens (
  jti           TEXT PRIMARY KEY,
  order_item_id TEXT NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  redeemed_at   TEXT,
  redeemed_ip   TEXT,
  user_agent    TEXT
);
CREATE INDEX IF NOT EXISTS idx_dl_tokens_item ON download_tokens(order_item_id);
CREATE INDEX IF NOT EXISTS idx_dl_tokens_expiry ON download_tokens(expires_at);

-- Every refund attempt, including the ones that failed.
--
-- A pending row is claimed before the gateway is called, which is what stops a
-- double-click refunding twice. Failures are kept so they can be retried once
-- the underlying cause (usually credentials or a timeout) is fixed.
CREATE TABLE IF NOT EXISTS refunds (
  id                TEXT PRIMARY KEY,
  order_id          TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  amount_paise      INTEGER NOT NULL,
  kind              TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending',
  gateway_refund_id TEXT,
  error             TEXT,
  note              TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refunds_order ON refunds(order_id, created_at);
CREATE INDEX IF NOT EXISTS idx_refunds_status ON refunds(status, created_at);

-- Password reset tokens.
--
-- Only the SHA-256 hash is stored, so a leaked database cannot be used to reset
-- anyone's password. used_at makes a token single use and expires_at caps
-- its life regardless of anything else.
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  used_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_pw_reset_user ON password_reset_tokens(user_id, expires_at);

-- Outbound email, kept so a failed or unconfigured send is auditable rather
-- than silently discarded.
CREATE TABLE IF NOT EXISTS mail_log (
  id          TEXT PRIMARY KEY,
  to_address  TEXT NOT NULL,
  subject     TEXT NOT NULL,
  body_text   TEXT NOT NULL,
  body_html   TEXT NOT NULL,
  order_id    TEXT REFERENCES orders(id) ON DELETE SET NULL,
  status      TEXT NOT NULL DEFAULT 'sent',
  detail      TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mail_order ON mail_log(order_id);
CREATE INDEX IF NOT EXISTS idx_mail_status ON mail_log(status, created_at);

CREATE TABLE IF NOT EXISTS store_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- One review per buyer per game. Whether the reviewer is a verified buyer is
-- derived at read time from paid orders, so a refund downgrades the review
-- instead of leaving a stale "verified" flag behind.
CREATE TABLE IF NOT EXISTS reviews (  id            TEXT PRIMARY KEY,
  game_id       TEXT NOT NULL,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating        INTEGER NOT NULL,
  title         TEXT NOT NULL DEFAULT '',
  body          TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
-- A buyer reviews a given title once; posting again edits the same review.
CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_user_game ON reviews(user_id, game_id);
CREATE INDEX IF NOT EXISTS idx_reviews_game ON reviews(game_id, created_at);

CREATE TABLE IF NOT EXISTS review_votes (
  review_id  TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (review_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_votes_user ON review_votes(user_id);

-- General storefront feedback. Kept even when email delivery is unavailable so
-- a message is never lost; the store owner is also notified by mail.
CREATE TABLE IF NOT EXISTS feedback (
  id         TEXT PRIMARY KEY,
  user_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
  name       TEXT NOT NULL DEFAULT '',
  email      TEXT NOT NULL DEFAULT '',
  message    TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback(created_at);

-- Promo codes issue Vault wallet credit. A redemption row is the single-use
-- guard per account, and the counter on the code caps total claims.
CREATE TABLE IF NOT EXISTS promo_codes (
  code            TEXT PRIMARY KEY,
  amount_paise    INTEGER NOT NULL,
  max_redemptions INTEGER NOT NULL DEFAULT 1,
  redeemed_count  INTEGER NOT NULL DEFAULT 0,
  active          INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL,
  expires_at      TEXT
);

CREATE TABLE IF NOT EXISTS promo_redemptions (
  code         TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  amount_paise INTEGER NOT NULL,
  redeemed_at  TEXT NOT NULL,
  PRIMARY KEY (code, user_id)
);

CREATE INDEX IF NOT EXISTS idx_promo_redemptions_user ON promo_redemptions(user_id);
`;

db.exec(SCHEMA);

/** Money is stored in paise (integers) everywhere; the API speaks rupees. */
export const rupeesToPaise = (rupees: number): number => Math.round(Number(rupees) * 100);
export const paiseToRupees = (paise: number): number => Math.round(Number(paise)) / 100;

export const safeJson = <T>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
};

export const readSetting = (key: string): string | null => {
  const row = db.prepare('SELECT value FROM store_settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
};

export const writeSetting = (key: string, value: string) => {
  db.prepare(
    `INSERT INTO store_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, value, nowIso());
};

/**
 * Key based listings cannot promise more stock than the unsold key pool.
 * Link-delivery listings use `stock` as a finite order limit because the same
 * admin supplied download link can fulfill multiple purchases. A missing
 * link does not make that configured capacity purchasable: checkout verifies
 * the delivery method before it accepts payment.
 */
export const syncGameStock = (gameId: string): number => {
  const row = db.prepare('SELECT keys_json, download_url, stock FROM games WHERE id = ?').get(gameId) as
    | { keys_json: string; download_url: string; stock: number }
    | undefined;
  if (!row) return 0;
  const keyCount = safeJson<string[]>(row.keys_json, []).length;
  const stock = Math.max(0, row.download_url ? row.stock : keyCount > 0 ? Math.min(row.stock, keyCount) : 0);
  db.prepare('UPDATE games SET stock = ?, updated_at = ? WHERE id = ?').run(stock, nowIso(), gameId);
  return stock;
};

/** Removes one reserved key from a game's pool and decrements stock. */
export const consumeGameKey = (gameId: string, licenseKey: string): void => {
  const row = db.prepare('SELECT keys_json, stock FROM games WHERE id = ?').get(gameId) as
    | { keys_json: string; stock: number }
    | undefined;
  if (!row) return;
  const remaining = safeJson<string[]>(row.keys_json, []).filter(k => k !== licenseKey);
  db.prepare('UPDATE games SET keys_json = ?, stock = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(remaining),
    Math.max(0, row.stock - 1),
    nowIso(),
    gameId
  );
};

/** Returns a reserved key to the pool after a payment was abandoned. */
export const releaseGameKey = (gameId: string, licenseKey: string): void => {
  const row = db.prepare('SELECT keys_json, stock FROM games WHERE id = ?').get(gameId) as
    | { keys_json: string; stock: number }
    | undefined;
  if (!row) return;
  if (!licenseKey) {
    const game = db.prepare('SELECT download_url, keys_json FROM games WHERE id = ?').get(gameId) as
      | { download_url: string; keys_json: string }
      | undefined;
    if (!game?.download_url) return;
    db.prepare('UPDATE games SET stock = MIN(1000, stock + 1), updated_at = ? WHERE id = ?').run(nowIso(), gameId);
    return;
  }
  const keys = safeJson<string[]>(row.keys_json, []);
  if (keys.includes(licenseKey)) return; // already back in the pool
  db.prepare('UPDATE games SET keys_json = ?, stock = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify([...keys, licenseKey]),
    Math.max(0, row.stock + 1),
    nowIso(),
    gameId
  );
};

export const storeConfig = db.prepare(
  `INSERT INTO payment_gateways (id, kind, label, description, enabled, config_json, instructions, sort_order, updated_at)
   VALUES (@id, @kind, @label, @description, @enabled, @config_json, @instructions, @sort_order, @updated_at)
   ON CONFLICT(id) DO NOTHING`
);

/**
 * One-off data repairs that have to run on existing databases.
 *
 * Migrations are keyed by name and recorded in `store_migrations`, so each runs
 * exactly once even across restarts. Never edit one that has shipped — add a
 * new one instead.
 */
const runMigrations = () => {
  const applied = new Set(
    (db.prepare(`SELECT key FROM store_settings WHERE key LIKE 'migration:%'`).all() as {
      key: string;
    }[]).map(r => r.key)
  );

  const migrate = (name: string, fn: () => void) => {
    const key = `migration:${name}`;
    if (applied.has(key)) return;
    try {
      const tx = db.transaction(fn);
      tx();
      writeSetting(key, nowIso());
      console.log(`[db] applied migration ${name}`);
    } catch (err) {
      // A failed migration must not stop the server from booting.
      console.error(`[db] migration ${name} failed:`, err instanceof Error ? err.message : err);
    }
  };

  // Google sign-in. SQLite cannot add a NOT NULL column with a default to an
  // existing table, so these are added nullable and then backfilled.
  migrate('2026-09-28-google-sign-in', () => {
    const cols = db.prepare('PRAGMA table_info(users)').all() as { name: string }[];
    const has = (name: string) => cols.some(c => c.name === name);

    if (!has('auth_provider')) {
      db.exec(`ALTER TABLE users ADD COLUMN auth_provider TEXT`);
      db.exec(`UPDATE users SET auth_provider = 'password' WHERE auth_provider IS NULL`);
    }
    if (!has('password_set')) {
      // 1 means "this account has a password the owner knows". Tracked
      // explicitly rather than inferred from the hash, because a Google-only
      // account still stores a hash — it just cannot be used.
      db.exec(`ALTER TABLE users ADD COLUMN password_set INTEGER`);
      db.exec(`UPDATE users SET password_set = 1 WHERE password_set IS NULL`);
    }
    if (!has('last_google_sign_in')) {
      db.exec(`ALTER TABLE users ADD COLUMN last_google_sign_in TEXT`);
    }
  });

  // Editorial scores and seller ratings were seeded from invented values and
  // are no longer shown. Buyer ratings come from the reviews table only.
  migrate('2026-11-05-drop-invented-scores', () => {
    db.prepare('UPDATE games SET rating = 0, rating_count = 0, metacritic = 0').run();

    const rows = db.prepare('SELECT id, seller_json FROM games').all() as {
      id: string;
      seller_json: string;
    }[];
    const update = db.prepare('UPDATE games SET seller_json = ? WHERE id = ?');
    for (const row of rows) {
      const seller = safeJson<Record<string, unknown>>(row.seller_json, {});
      update.run(
        JSON.stringify({ ...seller, rating: 'Not rated', salesCount: 0 }),
        row.id
      );
    }
  });

  // The seed used to invent a 4.8 score from 1200 imaginary reviews on every
  // title. Real reviews are the only thing allowed to set these now.
  migrate('2026-09-27-drop-fake-ratings', () => {
    const info = db
      // The exact 4.8/1200 pair on every seeded title is the fingerprint. Real
      // review averages live in the reviews table and are surfaced separately,
      // so zeroing the column loses nothing genuine.
      .prepare(`UPDATE games SET rating = 0, rating_count = 0 WHERE rating_count = 1200 AND rating = 4.8`)
      .run();
    if (info.changes) console.log(`[db] cleared fabricated ratings on ${info.changes} game(s)`);
  });

  // Keep questionable seed listings and their order history, but hide them
  // from shoppers until an operator verifies the actual product and delivery.
  migrate('2026-11-05-publication-review', () => {
    const cols = db.prepare('PRAGMA table_info(games)').all() as { name: string }[];
    if (!cols.some(c => c.name === 'is_published')) {
      db.exec('ALTER TABLE games ADD COLUMN is_published INTEGER NOT NULL DEFAULT 1');
    }
    if (!cols.some(c => c.name === 'price_pending')) {
      db.exec('ALTER TABLE games ADD COLUMN price_pending INTEGER NOT NULL DEFAULT 0');
    }
    db.exec('UPDATE games SET is_published = 0');
  });

  migrate('2026-11-05-price-pending', () => {
    const cols = db.prepare('PRAGMA table_info(games)').all() as { name: string }[];
    if (!cols.some(c => c.name === 'price_pending')) {
      db.exec('ALTER TABLE games ADD COLUMN price_pending INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.some(c => c.name === 'store_url')) {
      db.exec("ALTER TABLE games ADD COLUMN store_url TEXT NOT NULL DEFAULT ''");
    }
  });

  migrate('2026-11-05-coming-soon-catalog', () => {
    const slugs = [
      'baldur-s-gate-3', 'hades-ii', 'red-dead-redemption-2',
      'cyberpunk-2077-ultimate-edition', 'elden-ring'
    ];
    const update = db.prepare(`UPDATE games SET
      seller_json = ?, editions_json = ?, keys_json = '[]', stock = 0,
      price_pending = 1, download_url = '', download_size = '', download_note = '',
      min_specs_json = '{}', rec_specs_json = '{}', updated_at = ?
      WHERE slug = ?`);
    const ts = nowIso();
    const seller = JSON.stringify({ id: 'pixelvault', name: 'PixelVault Store', verified: false, rating: 'Not rated', salesCount: 0 });
    const editions = JSON.stringify([{ id: 'std', name: 'Product details pending', badge: 'Coming soon', priceDelta: 0, features: [] }]);
    for (const slug of slugs) update.run(seller, editions, ts, slug);
  });
};

runMigrations();

export const seedDefaultGateways = () => {
  const ts = nowIso();
  const defaults: {
    id: string;
    kind: string;
    label: string;
    description: string;
    enabled: number;
    config: Record<string, string>;
    instructions: string;
    sortOrder: number;
  }[] = [
    {
      id: 'gw_razorpay',
      kind: 'razorpay',
      label: 'Razorpay (UPI, Cards, Netbanking)',
      description: 'Pay by UPI, debit/credit card, netbanking or any UPI app.',
      enabled: 1,
      config: {
        // Falls back to the .env values until the admin saves them in the panel.
        razorpayKeyId: process.env.RAZORPAY_KEY_ID || '',
        razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET || ''
      },
      instructions:
        'Complete the payment in the secure Razorpay window. Your keys and Google Drive links unlock the moment it succeeds.',
      sortOrder: 0
    },
    {
      id: 'gw_wallet',
      kind: 'wallet',
      label: 'Vault Credit Wallet',
      description: 'Instant settlement from your store credit balance.',
      enabled: 1,
      config: { walletLabel: 'Vault Credit' },
      instructions: 'Balance is deducted the moment your order is placed.',
      sortOrder: 1
    }
  ];
  const tx = db.transaction(() => {
    for (const g of defaults) {
      const row = db.prepare('SELECT config_json FROM payment_gateways WHERE id = ?').get(g.id) as
        | { config_json: string }
        | undefined;
      // Never clobber keys the admin typed into the panel on later boots.
      const config = row
        ? { ...g.config, ...safeJson<Record<string, string>>(row.config_json, {}) }
        : g.config;
      storeConfig.run({
        id: g.id,
        kind: g.kind,
        label: g.label,
        description: g.description,
        enabled: g.enabled,
        config_json: JSON.stringify(config),
        instructions: g.instructions,
        sort_order: g.sortOrder,
        updated_at: ts
      });
    }
  });
  tx();
};
