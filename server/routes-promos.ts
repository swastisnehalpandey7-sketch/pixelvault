import { Router } from 'express';
import { db, paiseToRupees } from './db';
import { requireAuth } from './auth';
import * as limit from './rate-limit';

export const promosRouter = Router();

const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;

export interface PromoRow {
  code: string;
  amount_paise: number;
  max_redemptions: number;
  redeemed_count: number;
  active: number;
  created_at: string;
  expires_at: string | null;
}

export const normalisePromoCode = (raw: unknown): string =>
  String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');

export const promoProblem = (row: PromoRow): string | null => {
  if (!row.active) return 'This promo code is not active.';
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
    return 'This promo code has expired.';
  }
  if (row.redeemed_count >= row.max_redemptions) {
    return 'This promo code has been fully redeemed.';
  }
  return null;
};

export class PromoError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Claims a promo code and credits the buyer's Vault wallet.
 *
 * Everything happens inside one transaction: the redemption insert is the
 * per-account guard (primary key), the counter bump is the stock guard, and
 * either both happen or neither does. Without the transaction a crash between
 * the two would burn a code without paying the customer.
 */
const redeemPromo = db.transaction((code: string, userId: string) => {
  const row = db.prepare('SELECT * FROM promo_codes WHERE code = ?').get(code) as
    | PromoRow
    | undefined;
  if (!row) throw new PromoError(404, 'That promo code does not exist.');

  const problem = promoProblem(row);
  if (problem) throw new PromoError(410, problem);

  const claim = db
    .prepare(
      'INSERT OR IGNORE INTO promo_redemptions (code, user_id, amount_paise, redeemed_at) VALUES (?, ?, ?, ?)'
    )
    .run(code, userId, row.amount_paise, new Date().toISOString());
  if (claim.changes === 0) {
    throw new PromoError(409, 'You have already redeemed this promo code.');
  }

  const bump = db
    .prepare(
      'UPDATE promo_codes SET redeemed_count = redeemed_count + 1 WHERE code = ? AND active = 1 AND redeemed_count < max_redemptions'
    )
    .run(code);
  if (bump.changes === 0) {
    throw new PromoError(410, 'This promo code has been fully redeemed.');
  }

  db.prepare('UPDATE users SET wallet_paise = wallet_paise + ? WHERE id = ?').run(
    row.amount_paise,
    userId
  );
  return row.amount_paise;
});

promosRouter.post('/redeem', requireAuth, (req, res) => {
  const userId = req.authUser!.id;
  const gate = limit.guardEveryCall(req, {
    key: 'promo-redeem',
    limit: 10,
    windowMs: 10 * 60_000,
    userId
  });
  if (gate.limited) {
    res.status(429).json({ error: `Too many attempts. Try again in ${gate.retryAfterSeconds}s.` });
    return;
  }

  const code = normalisePromoCode(req.body?.code);
  if (!CODE_RE.test(code)) {
    res.status(400).json({ error: 'Enter a valid promo code.' });
    return;
  }

  try {
    const amountPaise = redeemPromo(code, userId);
    const fresh = db.prepare('SELECT wallet_paise FROM users WHERE id = ?').get(userId) as {
      wallet_paise: number;
    } | undefined;
    res.json({
      ok: true,
      code,
      amountRupees: paiseToRupees(amountPaise),
      walletBalance: paiseToRupees(fresh?.wallet_paise ?? 0)
    });
  } catch (err) {
    if (err instanceof PromoError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error('[promos] redeem failed', err);
    res.status(500).json({ error: 'Could not redeem this promo code.' });
  }
});
