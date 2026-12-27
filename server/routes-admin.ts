import { Router } from 'express';
import { retryFailedRefunds, listRecentRefunds } from './refunds';
import { db, paiseToRupees } from './db';
import { findUserById, publicUser, requireAdmin, type UserRow } from './auth';
import { listGames } from './routes-games';
import { serialiseOrder, razorpayPublicConfig } from './payments';
import { normalisePromoCode, type PromoRow } from './routes-promos';

export const adminRouter = Router();

adminRouter.use(requireAdmin);

/* ---------------------------------- users ----------------------------------- */

adminRouter.get('/users', (_req, res) => {
  const rows = db.prepare('SELECT * FROM users ORDER BY created_at ASC').all() as UserRow[];
  res.json({
    users: rows.map(row => ({
      ...publicUser(row),
      walletPaise: row.wallet_paise,
      tokenVersion: row.token_version
    }))
  });
});

adminRouter.post('/users/:id/role', (req, res) => {
  const role = req.body?.role === 'admin' ? 'admin' : 'buyer';
  if (req.params.id === req.authUser!.id && role !== 'admin') {
    res.status(400).json({ error: 'You cannot remove your own admin access.' });
    return;
  }
  const info = db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, req.params.id);
  if (info.changes === 0) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }
  res.json({ ok: true, role });
});

adminRouter.post('/users/:id/wallet', (req, res) => {
  const paise = Math.max(0, Math.round(Number(req.body?.amountRupees || 0) * 100));
  const info = db.prepare('UPDATE users SET wallet_paise = ? WHERE id = ?').run(paise, req.params.id);
  if (info.changes === 0) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }
  res.json({ ok: true, walletBalance: paiseToRupees(paise) });
});

adminRouter.post('/users/:id/premium', (req, res) => {
  const isPremium = req.body?.isPremium ? 1 : 0;
  const expiry = isPremium ? String(req.body?.expiry || 'Lifetime') : null;
  const info = db
    .prepare('UPDATE users SET is_premium = ?, premium_expiry = ? WHERE id = ?')
    .run(isPremium, expiry, req.params.id);
  if (info.changes === 0) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }
  res.json({ ok: true, isPremium: !!isPremium, expiry });
});

/* -------------------------------- dashboard --------------------------------- */

adminRouter.get('/stats', (_req, res) => {
  const paid = db.prepare("SELECT * FROM orders WHERE status = 'paid'").all() as {
    amount_paise: number;
    id: string;
  }[];
  const revenue = paid.reduce((a, o) => a + o.amount_paise, 0);
  const gameCount = (db.prepare('SELECT COUNT(*) AS c FROM games').get() as { c: number }).c;
  const keyCount = (
    db
      .prepare("SELECT COUNT(*) AS c FROM order_items WHERE drive_unlocked = 1")
      .get() as { c: number }
  ).c;
  const userCount = (db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c;
  const pending = (
    db.prepare("SELECT COUNT(*) AS c FROM orders WHERE status = 'pending'").get() as { c: number }
  ).c;

  res.json({
    revenue: paiseToRupees(revenue),
    paidOrders: paid.length,
    gameCount,
    keysDelivered: keyCount,
    userCount,
    pendingOrders: pending,
    razorpay: razorpayPublicConfig()
  });
});

/** Everything the admin dashboard needs in one round trip. */
adminRouter.get('/overview', (_req, res) => {
  const orders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 50').all() as Parameters<
    typeof serialiseOrder
  >[0][];
  res.json({
    games: listGames(),
    // The admin router is behind requireAdmin, so raw keys and Drive URLs are
    // appropriate here for fulfilment and support.
    orders: orders.map(o => serialiseOrder(o, true, { role: 'admin' }))
  });
});

/* --------------------------------- refunds --------------------------------- */

/**
 * Recent refund attempts, so the owner can see what the gateway actually did
 * rather than trusting the order status alone.
 */
adminRouter.get('/refunds', (_req, res) => {
  res.json({ refunds: listRecentRefunds(100) });
});

/**
 * Re-attempt refunds that failed.
 *
 * Failures are nearly always transient — a gateway timeout, or credentials
 * fixed after the fact — so this closes them out without clicking each order.
 */
adminRouter.post('/refunds/retry', async (_req, res) => {
  try {
    const outcome = await retryFailedRefunds(20);
    res.json({ ok: true, ...outcome });
  } catch (err) {
    console.error('[refunds] retry sweep failed', err);
    res.status(500).json({ error: 'The retry sweep failed.' });
  }
});

/* ---------------------------------- promos ---------------------------------- */

const PROMO_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;

const serialisePromo = (row: PromoRow) => ({
  code: row.code,
  amountRupees: paiseToRupees(row.amount_paise),
  maxRedemptions: row.max_redemptions,
  redeemedCount: row.redeemed_count,
  active: !!row.active,
  createdAt: row.created_at,
  expiresAt: row.expires_at
});

const randomPromoCode = (): string => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 8; i += 1) {
    suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `PIXEL${suffix}`;
};

adminRouter.get('/promos', (_req, res) => {
  const rows = db
    .prepare('SELECT * FROM promo_codes ORDER BY created_at DESC')
    .all() as PromoRow[];
  res.json({ promos: rows.map(serialisePromo) });
});

adminRouter.post('/promos', (req, res) => {
  const amountPaise = Math.round(Number(req.body?.amountRupees || 0) * 100);
  if (!Number.isFinite(amountPaise) || amountPaise < 100 || amountPaise > 10_000_000) {
    res.status(400).json({ error: 'Credit must be between ₹1 and ₹1,00,000.' });
    return;
  }

  const maxRedemptions = Math.floor(Number(req.body?.maxRedemptions ?? 1));
  if (!Number.isFinite(maxRedemptions) || maxRedemptions < 1 || maxRedemptions > 10_000) {
    res.status(400).json({ error: 'Uses must be between 1 and 10,000.' });
    return;
  }

  const requested = normalisePromoCode(req.body?.code);
  if (requested && !PROMO_CODE_RE.test(requested)) {
    res.status(400).json({
      error: 'Codes can use letters, numbers, dashes and underscores (3–32 characters).'
    });
    return;
  }
  const code = requested || randomPromoCode();

  let expiresAt: string | null = null;
  if (req.body?.expiresAt) {
    const parsed = Date.parse(String(req.body.expiresAt));
    if (Number.isNaN(parsed)) {
      res.status(400).json({ error: 'Expiry date is not valid.' });
      return;
    }
    expiresAt = new Date(parsed).toISOString();
  }

  try {
    const createdAt = new Date().toISOString();
    db.prepare(
      'INSERT INTO promo_codes (code, amount_paise, max_redemptions, redeemed_count, active, created_at, expires_at) VALUES (?, ?, ?, 0, 1, ?, ?)'
    ).run(code, amountPaise, maxRedemptions, createdAt, expiresAt);
    const row = db.prepare('SELECT * FROM promo_codes WHERE code = ?').get(code) as PromoRow;
    res.status(201).json({ promo: serialisePromo(row) });
  } catch (err) {
    if (err instanceof Error && /UNIQUE/i.test(err.message)) {
      res.status(409).json({ error: 'A promo code with that code already exists.' });
      return;
    }
    console.error('[promos] create failed', err);
    res.status(500).json({ error: 'Could not create the promo code.' });
  }
});

adminRouter.post('/promos/:code/active', (req, res) => {
  const code = normalisePromoCode(req.params.code);
  const row = db.prepare('SELECT * FROM promo_codes WHERE code = ?').get(code) as
    | PromoRow
    | undefined;
  if (!row) {
    res.status(404).json({ error: 'Promo code not found.' });
    return;
  }
  const active = req.body?.active === undefined ? !row.active : !!req.body.active;
  db.prepare('UPDATE promo_codes SET active = ? WHERE code = ?').run(active ? 1 : 0, code);
  res.json({ ok: true, code, active });
});
