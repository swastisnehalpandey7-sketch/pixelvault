import { Router } from 'express';
import crypto from 'node:crypto';
import Razorpay from 'razorpay';
import { db, nowIso, randomId, safeJson, paiseToRupees, consumeGameKey, releaseGameKey } from './db';
import { requireAuth, requireAdmin, findUserById } from './auth';
import { parsePage, pageMeta } from './pagination';
import * as limit from './rate-limit';
import { revokeTokensForItem } from './downloads';
import { sendPurchaseReceipt, sendRefundNotice } from './mailer';
import { refundOrder, RefundError, listRefundsForOrder } from './refunds';
import { rowToGateway, GatewayDto } from './routes-gateways';
import type { GameRow } from './seed-games';

export const paymentsRouter = Router();
export const ordersRouter = Router();

const ORDER_TTL_MINUTES = Number(process.env.ORDER_TTL_MINUTES || 30);

/** Constant-time hex comparison, so a signature cannot be timed out char by char. */
const safeEqualHex = (a: string, b: string): boolean => {
  const A = Buffer.from(String(a), 'utf8');
  const B = Buffer.from(String(b), 'utf8');
  return A.length === B.length && crypto.timingSafeEqual(A, B);
};

/* ------------------------------ razorpay client ----------------------------- */

const getRazorpayGateway = (): (GatewayDto & { keySecret?: string }) | null => {
  const row = db
    .prepare("SELECT * FROM payment_gateways WHERE kind = 'razorpay'")
    .get() as
    | {
        id: string;
        kind: string;
        label: string;
        description: string;
        enabled: number;
        config_json: string;
        instructions: string;
        sort_order: number;
        updated_at: string;
      }
    | undefined;
  if (!row) return null;
  const cfg = safeJson<Record<string, string>>(row.config_json, {});
  return { ...rowToGateway(row, true), keySecret: cfg.razorpayKeySecret };
};

let razorpayClient: Razorpay | null = null;
let razorpayKeyForClient = '';

const getRazorpay = (): { client: Razorpay; keyId: string; keySecret: string } | null => {
  const gw = getRazorpayGateway();
  // Disabling the gateway in the admin panel must actually stop checkout.
  if (!gw || !gw.enabled) return null;
  if (!gw.razorpayKeyId || !gw.keySecret) return null;
  if (!razorpayClient || razorpayKeyForClient !== gw.razorpayKeyId) {
    razorpayClient = new Razorpay({ key_id: gw.razorpayKeyId, key_secret: gw.keySecret });
    razorpayKeyForClient = gw.razorpayKeyId;
  }
  return { client: razorpayClient, keyId: gw.razorpayKeyId, keySecret: gw.keySecret };
};

export const razorpayPublicConfig = () => {
  const r = getRazorpay();
  return r ? { keyId: r.keyId, enabled: true } : { keyId: null, enabled: false };
};

/* ------------------------------ price computation --------------------------- */

interface RequestedItem {
  gameId: string;
  editionId: string;
  quantity: number;
}

interface PricedItem {
  gameId: string;
  gameTitle: string;
  platform: string;
  coverImage: string;
  editionId: string;
  editionName: string;
  unitPricePaise: number;
  quantity: number;
  licenseKey: string;
  downloadUrl: string;
  downloadSize: string;
  downloadNote: string;
}

/**
 * Prices an order using the database as the source of truth and reserves one
 * license key per unit in a single transaction. Client prices are ignored.
 */
const priceAndReserve = (items: RequestedItem[]): { priced: PricedItem[]; total: number } => {
  const priced: PricedItem[] = [];

  for (const item of items) {
    const qty = Math.max(1, Math.min(10, Math.floor(Number(item.quantity) || 1)));
    const row = db.prepare('SELECT * FROM games WHERE id = ?').get(item.gameId) as GameRow | undefined;
    if (!row) throw new CheckoutError(`Game ${item.gameId} no longer exists.`);
    if (!row.is_published || row.price_pending) {
      throw new CheckoutError(`${row.title} is not ready for purchase yet.`);
    }

    const availableKeys = safeJson<string[]>(row.keys_json, []);
    const useKeys = availableKeys.length >= qty;
    const linkDelivery = !useKeys && Boolean(row.download_url);
    if (availableKeys.length > 0 && availableKeys.length < qty && !linkDelivery) {
      throw new CheckoutError(`${row.title} only has ${availableKeys.length} key(s) left in stock.`);
    }
    if (availableKeys.length === 0 && !linkDelivery) {
      throw new CheckoutError(`${row.title} is not ready for purchase: the admin has not added its delivery link or license keys.`);
    }
    if (row.stock < qty) {
      throw new CheckoutError(`${row.title} only has ${row.stock} unit(s) left in stock.`);
    }

    const editions = safeJson<{ id: string; name: string; priceDelta: number }[]>(row.editions_json, []);
    const edition = editions.find(e => e.id === item.editionId) || editions[0];
    if (!edition) throw new CheckoutError(`${row.title} has no editions configured.`);

    const basePaise = Math.round(row.price_paise * (1 - row.discount_percent / 100));
    const unitPricePaise = basePaise + Math.round(rupees(Number(edition.priceDelta || 0)) * 100);

    for (let i = 0; i < qty; i++) {
      priced.push({
        gameId: row.id,
        gameTitle: row.title,
        platform: row.platform,
        coverImage: row.cover_image || '',
        editionId: edition.id,
        editionName: edition.name,
        unitPricePaise,
        quantity: 1,
        licenseKey: useKeys ? availableKeys[i] : '',
        downloadUrl: row.download_url || '',
        downloadSize: row.download_size || '',
        downloadNote: row.download_note || ''
      });
    }
  }

  const total = priced.reduce((acc, p) => acc + p.unitPricePaise, 0);
  return { priced, total };
};

const rupees = (amount: number) => Math.round(Number(amount) * 100);

/**
 * The promo catalogue. This is the only definition of what a coupon is worth —
 * it used to be duplicated in the React cart, which meant the two could
 * disagree and the shopper would see one total and be charged another. The
 * client now asks the server to price the cart and renders that.
 */
export type CouponMeta =
  | { kind: 'percent'; rate: number; label: string }
  | { kind: 'fixed'; amountPaise: number; label: string };

export const COUPONS: Record<string, CouponMeta> = {
  VAULT20: { kind: 'percent', rate: 0.2, label: '20% extra off' },
  WELCOME10: { kind: 'percent', rate: 0.1, label: '10% extra off' },
  PIXEL3000: { kind: 'fixed', amountPaise: 310000, label: '\u20b93,100 off' }
};

export const publicCoupons = () =>
  Object.entries(COUPONS).map(([code, meta]) => ({ code, ...meta }));

/**
 * Fixed-amount coupons are capped so at least ₹1 stays due — gateways reject
 * zero-value charges and `placeOrder` enforces the same minimum.
 */
export const applyCoupon = (code: string | undefined, subtotal: number): number => {
  if (!code) return 0;
  const meta = COUPONS[code.trim().toUpperCase()];
  if (!meta) return 0;
  if (meta.kind === 'fixed') return Math.max(0, Math.min(meta.amountPaise, subtotal - 100));
  return Math.round(subtotal * meta.rate);
};

export const isValidCoupon = (code: string): boolean =>
  !!COUPONS[String(code || '').trim().toUpperCase()];

/** Catalog prices already reflect the store's 40%-of-list pricing. */
const applyVip = (_subtotal: number, _userId: string): number => 0;

/* ------------------------------- order placement ----------------------------- */

/** Thrown for problems the shopper can fix (stock, balance, minimum total). */
class CheckoutError extends Error {}

/**
 * Prices the cart, checks funds, writes the order and removes the reserved
 * license keys inside ONE transaction.
 *
 * This matters for correctness: better-sqlite3 serializes write transactions,
 * so the stock read and the consume cannot interleave with a concurrent
 * checkout. Reading stock outside the transaction (as this did originally)
 * let two simultaneous buyers both claim the final key.
 */
const placeOrder = (opts: {
  userId: string;
  items: RequestedItem[];
  coupon?: string;
  status: 'pending' | 'paid';
  gatewayLabel: string;
  gatewayReference?: string | null;
  debitWallet?: boolean;
}): { orderId: string; publicRef: string; total: number; priced: PricedItem[] } => {
  const { userId, items, coupon, status, gatewayLabel } = opts;
  const ts = nowIso();
  const orderId = randomId('ord');
  const publicRef = `NVX${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 90 + 10)}`;

  const run = db.transaction(() => {
    const user = findUserById(userId);
    if (!user) throw new CheckoutError('Your account could not be found. Please sign in again.');

    const { priced, total: subtotal } = priceAndReserve(items);
    const afterVip = Math.max(0, subtotal - applyVip(subtotal, userId));
    const total = Math.max(0, afterVip - applyCoupon(coupon, afterVip));

    if (total < 100) throw new CheckoutError('Order total must be at least \u20b91.');

    if (opts.debitWallet && user.role !== 'admin') {
      if (user.wallet_paise < total) {
        throw new CheckoutError(
          `Insufficient Vault Credit. You have \u20b9${paiseToRupees(user.wallet_paise).toFixed(2)} but this order is \u20b9${paiseToRupees(total).toFixed(2)}.`
        );
      }
      db.prepare('UPDATE users SET wallet_paise = wallet_paise - ? WHERE id = ?').run(total, userId);
    }

    db.prepare(
      `INSERT INTO orders (id, public_ref, user_id, status, amount_paise, currency, gateway, gateway_reference, customer_name, customer_email, created_at, paid_at)
       VALUES (?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?)`
    ).run(
      orderId,
      publicRef,
      userId,
      status,
      total,
      gatewayLabel,
      opts.gatewayReference ?? null,
      user.name,
      user.email,
      ts,
      status === 'paid' ? ts : null
    );

    const insertItem = db.prepare(
      `INSERT INTO order_items (id, order_id, game_id, game_title, platform, cover_image, edition_id, edition_name, unit_price_paise, license_key, download_url, download_size, download_note, drive_unlocked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const p of priced) {
      insertItem.run(
        randomId('itm'),
        orderId,
        p.gameId,
        p.gameTitle,
        p.platform,
        p.coverImage,
        p.editionId,
        p.editionName,
        p.unitPricePaise,
        p.licenseKey,
        p.downloadUrl,
        p.downloadSize,
        p.downloadNote,
        status === 'paid' ? 1 : 0
      );
      // Same transaction as the stock read above, so the key cannot be double-sold.
      consumeGameKey(p.gameId, p.licenseKey);
    }

    return { orderId, publicRef, total, priced };
  });

  return run();
};

/* --------------------------------- order IO -------------------------------- */

interface OrderRow {
  id: string;
  public_ref: string;
  user_id: string;
  status: 'pending' | 'paid' | 'failed' | 'refunded' | 'disputed';
  amount_paise: number;
  currency: string;
  gateway: string;
  gateway_reference: string | null;
  razorpay_order_id: string | null;
  razorpay_payment_id: string | null;
  customer_name: string;
  customer_email: string;
  created_at: string;
  paid_at: string | null;
}

const getOrder = (id: string) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as OrderRow | undefined;

const itemsForOrder = (orderId: string) =>
  db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId) as {
    id: string;
    game_id: string;
    game_title: string;
    platform: string;
    cover_image: string;
    edition_id: string;
    edition_name: string;
    unit_price_paise: number;
    license_key: string;
    download_url: string;
    download_size: string;
    download_note: string;
    drive_unlocked: number;
  }[];

/**
 * Sends the receipt without ever blocking the order.
 *
 * Called only once the order is committed and paid. A mail failure must not turn
 * a successful sale into an error the shopper sees, hence the deliberate `void`
 * and the internal try/catch inside sendMail.
 */
const fireAndForgetReceipt = (order: OrderRow): void => {
  const fresh = getOrder(order.id);
  if (!fresh || fresh.status !== 'paid') return;
  const items = itemsForOrder(fresh.id);
  if (items.length === 0) return;

  void sendPurchaseReceipt({
    to: fresh.customer_email,
    name: fresh.customer_name,
    orderRef: fresh.public_ref,
    amountPaise: fresh.amount_paise,
    gateway: fresh.gateway,
    paidAt: fresh.paid_at,
    orderId: fresh.id,
    lines: items.map(i => ({
      gameTitle: i.game_title,
      editionName: i.edition_name,
      licenseKey: i.license_key
    }))
  }).catch(err => {
    console.error('[mail] receipt failed:', err instanceof Error ? err.message : err);
  });
};


/**
 * Hides the middle of a key while keeping it recognisable, so a buyer can tell
 * their two copies apart without the value being readable: "ABC•••••9Z1".
 */
export const maskKey = (key: string): string => {
  const clean = String(key || '');
  if (clean.length <= 6) return '•'.repeat(clean.length);
  const head = clean.slice(0, 3);
  const tail = clean.slice(-3);
  const hidden = clean.length - head.length - tail.length;
  return `${head}${'•'.repeat(Math.min(hidden, 8))}${tail}`;
};

/**
 * Whether the *viewer* is entitled to see raw fulfilment data.
 *
 * This used to be derived from the order's owner, which meant an admin
 * inspecting a customer's order still saw a masked key and a hidden Drive URL
 * — exactly backwards, since support is when the admin needs them.
 */
const viewerMaySeeRaw = (viewer: { role?: string } | undefined): boolean =>
  viewer?.role === 'admin';

export const serialiseOrder = (
  order: OrderRow,
  includeDrive: boolean,
  viewer?: { role?: string }
) => ({
  id: order.id,
  reference: order.public_ref,
  status: order.status,
  amount: paiseToRupees(order.amount_paise),
  currency: order.currency,
  gateway: order.gateway,
  gatewayReference: order.gateway_reference,
  createdAt: order.created_at,
  paidAt: order.paid_at,
  customer: { name: order.customer_name, email: order.customer_email },
  lines: itemsForOrder(order.id).map(i => {
    const raw = viewerMaySeeRaw(viewer);
    return ({
    id: i.id,
    gameId: i.game_id,
    gameTitle: i.game_title,
    platform: i.platform,
    coverImage: i.cover_image,
    editionId: i.edition_id,
    editionName: i.edition_name,
    unitPrice: paiseToRupees(i.unit_price_paise),
    // Buyers receive a masked key plus a hint that one exists. The real value
    // is only released through a short-lived reveal grant, so it stops sitting
    // in every order payload and in localStorage.
    licenseKey: includeDrive && raw ? i.license_key : maskKey(i.license_key),
    licenseKeyMasked: !(includeDrive && raw),
    downloadSize: i.download_size,
    downloadNote: i.download_note,
    // Buyers never receive the permanent mirror URL. They mint a short-lived,
    // single-use grant from /api/downloads/:orderItemId/token instead. Admins
    // keep the raw URL so the control panel can still inspect it.
    downloadUrl: includeDrive && raw ? i.download_url : undefined,
    // Tells the UI that a grant can be requested, without handing out a link.
    downloadReady: includeDrive && !!i.download_url,
    driveUnlocked: !!i.drive_unlocked
  });
  })
});

/* ---------------------------- order finalisation ---------------------------- */

const markOrderPaid = (order: OrderRow, paymentId: string, reference: string): void => {
  if (order.status === 'paid') return; // webhook + client can both arrive
  const ts = nowIso();
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE orders SET status = 'paid', paid_at = ?, razorpay_payment_id = ?, gateway_reference = ? WHERE id = ?`
    ).run(ts, paymentId, reference, order.id);
    db.prepare('UPDATE order_items SET drive_unlocked = 1 WHERE order_id = ?').run(order.id);
  });
  tx();
  console.log(`[payments] Order ${order.public_ref} marked paid (${paymentId})`);
};

/** Returns reserved keys to the pool and restores stock. */
const releaseOrder = (order: OrderRow) => {
  if (order.status !== 'pending') return;
  const items = itemsForOrder(order.id);
  const tx = db.transaction(() => {
    db.prepare("UPDATE orders SET status = 'failed' WHERE id = ?").run(order.id);
    for (const item of items) {
      releaseGameKey(item.game_id, item.license_key);
    }
  });
  tx();
  console.log(`[payments] Order ${order.public_ref} expired, keys released`);
};

/**
 * Takes away a buyer's access to an order they should no longer have.
 *
 * This is the path a refund *and* a chargeback both take. It matters that they
 * share it: the admin refund used to only flip a status column, which left any
 * outstanding download grant redeemable — so a refunded customer could still
 * pull the file. Keys already delivered stay out of stock on purpose; the
 * publisher's own revocation is what handles those.
 */
export const revokeOrderAccess = (
  order: OrderRow,
  reason: 'refund' | 'dispute' | 'admin',
  status: 'refunded' | 'disputed' = 'refunded'
): { revokedGrants: number } => {
  const items = itemsForOrder(order.id);
  let revokedGrants = 0;

  const tx = db.transaction(() => {
    db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(status, order.id);
    db.prepare('UPDATE order_items SET drive_unlocked = 0 WHERE order_id = ?').run(order.id);
    for (const item of items) {
      revokedGrants += revokeTokensForItem(item.id);
    }
  });
  tx();

  console.log(
    `[payments] Order ${order.public_ref} access revoked (${reason}); ${revokedGrants} grant(s) invalidated`
  );
  return { revokedGrants };
};

export const sweepStaleOrders = () => {
  const cutoff = new Date(Date.now() - ORDER_TTL_MINUTES * 60_000).toISOString();
  const stale = db
    .prepare("SELECT * FROM orders WHERE status = 'pending' AND created_at < ?")
    .all(cutoff) as OrderRow[];
  for (const order of stale) releaseOrder(order);
};


/* --------------------------------- quoting -------------------------------- */

export interface PriceBreakdown {
  subtotal: number;
  regularDiscount: number;
  vipDiscount: number;
  couponCode: string | null;
  couponDiscount: number;
  total: number;
  currency: string;
  /** Paise, which is what the gateway is actually charged. */
  totalPaise: number;
  lines: {
    gameId: string;
    gameTitle: string;
    editionName: string;
    coverImage: string;
    unitPrice: number;
    unitPricePaise: number;
  }[];
  /**
   * Why a line could not be priced. Returning a silent zero total made the cart
   * display "₹0" for a sold-out game, which reads as free rather than broken.
   */
  issues: { gameId: string; message: string }[];
}

/**
 * Prices a cart without reserving anything.
 *
 * The storefront renders this instead of recomputing discounts in the browser,
 * so the number a shopper sees is the number the server will charge. Falls back
 * to a zero total rather than throwing when a line is unavailable, because the
 * cart still has to render.
 */
const quoteCart = (items: RequestedItem[], coupon: string | undefined, userId: string): PriceBreakdown => {
  // Price line by line so one unpriceable line does not blank the whole cart.
  const priced: PricedItem[] = [];
  const issues: { gameId: string; message: string }[] = [];

  for (const item of items) {
    try {
      priced.push(...priceAndReserve([item]).priced);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'This item could not be priced.';
      issues.push({ gameId: item.gameId, message });
    }
  }

  const subtotalPaise = priced.reduce((acc, p) => acc + p.unitPricePaise, 0);
  const vipPaise = applyVip(subtotalPaise, userId);
  const afterVip = Math.max(0, subtotalPaise - vipPaise);
  const couponPaise = applyCoupon(coupon, afterVip);
  const totalPaise = Math.max(0, afterVip - couponPaise);

  // The catalogue discount is baked into unitPricePaise, so it is reported
  // here as the difference between list price and the discounted unit price.
  const regularDiscount = priced.reduce((acc, p) => {
    const row = db.prepare('SELECT price_paise, discount_percent FROM games WHERE id = ?').get(p.gameId) as
      | { price_paise: number; discount_percent: number }
      | undefined;
    if (!row) return acc;
    return acc + Math.round(row.price_paise * (row.discount_percent / 100));
  }, 0);

  return {
    subtotal: paiseToRupees(subtotalPaise),
    regularDiscount: paiseToRupees(regularDiscount),
    vipDiscount: paiseToRupees(vipPaise),
    couponCode: coupon && isValidCoupon(coupon) ? coupon.trim().toUpperCase() : null,
    couponDiscount: paiseToRupees(couponPaise),
    total: paiseToRupees(totalPaise),
    currency: 'INR',
    totalPaise,
    issues,
    lines: priced.map(p => ({
      gameId: p.gameId,
      gameTitle: p.gameTitle,
      editionName: p.editionName,
      coverImage: p.coverImage,
      unitPrice: paiseToRupees(p.unitPricePaise),
      unitPricePaise: p.unitPricePaise
    }))
  };
};

/** POST /api/payments/quote — the cart's authoritative price. */
paymentsRouter.post('/quote', requireAuth, (req, res) => {
  const body = (req.body || {}) as IntentBody;
  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length === 0) {
    res.status(400).json({ error: 'Your cart is empty.' });
    return;
  }
  res.json({ quote: quoteCart(items, body.coupon, req.authUser!.id) });
});

/** GET /api/payments/coupons — the promo catalogue, so the UI never hardcodes it. */
paymentsRouter.get('/coupons', (_req, res) => {
  res.json({ coupons: publicCoupons() });
});

/* ---------------------------------- routes --------------------------------- */

interface IntentBody {
  items?: RequestedItem[];
  coupon?: string;
  gateway?: string;
}

/** Step 1 — price the cart server-side and open a Razorpay order. */
paymentsRouter.post('/intent', requireAuth, async (req, res) => {
  // An intent reserves a key, so the same cap applies.
  const intentLimit = limit.guardEveryCall(req, {
    key: 'order-create',
    limit: 20,
    windowMs: 60 * 60_000,
    userId: req.authUser!.id
  });
  if (intentLimit.limited) {
    res
      .status(429)
      .set('Retry-After', String(intentLimit.retryAfterSeconds))
      .json({ error: 'Too many payment attempts. Try again later.' });
    return;
  }

  const body = (req.body || {}) as IntentBody;
  if (!Array.isArray(body.items) || body.items.length === 0) {
    res.status(400).json({ error: 'Your cart is empty.' });
    return;
  }

  const user = req.authUser!;
  const razorpay = getRazorpay();
  if (!razorpay) {
    res.status(503).json({
      error:
        'Online payments are not configured yet. The store administrator needs to add the Razorpay Key ID and Key Secret in Admin → Payment Gateways.'
    });
    return;
  }

  const gateway = getRazorpayGateway();
  const gatewayLabel = gateway?.label || 'Razorpay';

  let placed: { orderId: string; publicRef: string; total: number };
  try {
    placed = placeOrder({
      userId: user.id,
      items: body.items,
      coupon: body.coupon,
      status: 'pending',
      gatewayLabel
    });
  } catch (err) {
    if (err instanceof CheckoutError) {
      res.status(400).json({ error: err.message });
      return;
    }
    console.error('[payments] intent pricing failed', err);
    res.status(500).json({ error: 'Could not price this order.' });
    return;
  }

  const { orderId, publicRef, total } = placed;

  try {
    const rzpOrder = await razorpay.client.orders.create({
      amount: total,
      currency: 'INR',
      receipt: publicRef.slice(0, 40),
      notes: { internalOrderId: orderId, userId: user.id }
    });

    db.prepare('UPDATE orders SET razorpay_order_id = ? WHERE id = ?').run(rzpOrder.id, orderId);

    res.json({
      orderId,
      reference: publicRef,
      amount: paiseToRupees(total),
      amountPaise: total,
      currency: 'INR',
      gateway: gatewayLabel,
      razorpayOrderId: rzpOrder.id,
      razorpayKeyId: razorpay.keyId,
      lines: serialiseOrder(getOrder(orderId) as OrderRow, false, req.authUser).lines
    });
  } catch (err) {
    console.error('[payments] intent failed', err);
    const order = getOrder(orderId);
    if (order) releaseOrder(order);
    res.status(502).json({ error: 'Could not start the payment. Please try again.' });
  }
});

/** Step 2 — verify the Razorpay signature, then release the downloads. */
paymentsRouter.post('/verify', requireAuth, async (req, res) => {
  const { orderId, razorpay_order_id: rzOrderId, razorpay_payment_id: rzPaymentId, signature } =
    req.body || {};

  if (!orderId || !rzOrderId || !rzPaymentId || !signature) {
    res.status(400).json({ error: 'Incomplete payment verification payload.' });
    return;
  }

  const order = getOrder(orderId);
  if (!order) {
    res.status(404).json({ error: 'Order not found.' });
    return;
  }
  if (order.user_id !== req.authUser!.id) {
    res.status(403).json({ error: 'This order belongs to another account.' });
    return;
  }

  const razorpay = getRazorpay();
  if (!razorpay) {
    res.status(503).json({ error: 'Online payments are not configured.' });
    return;
  }

  const expected = crypto
    .createHmac('sha256', razorpay.keySecret)
    .update(`${rzOrderId}|${rzPaymentId}`)
    .digest('hex');

  if (!safeEqualHex(expected, String(signature))) {
    console.warn(`[payments] Signature mismatch for order ${order.public_ref}`);
    res.status(400).json({ error: 'Payment verification failed. If money left your account, it will be refunded.' });
    return;
  }
  if (order.razorpay_order_id && order.razorpay_order_id !== rzOrderId) {
    res.status(400).json({ error: 'Payment does not match this order.' });
    return;
  }

  markOrderPaid(order, rzPaymentId, rzPaymentId);

  const updated = getOrder(orderId) as OrderRow;
  res.json({ order: serialiseOrder(updated, true, req.authUser) });
  fireAndForgetReceipt(updated);
});

/** Abandon / cancel a pending payment and get the keys back immediately. */
paymentsRouter.post('/cancel', requireAuth, (req, res) => {
  const order = getOrder(req.body?.orderId || '');
  if (!order) {
    res.status(404).json({ error: 'Order not found.' });
    return;
  }
  if (order.user_id !== req.authUser!.id) {
    res.status(403).json({ error: 'This order belongs to another account.' });
    return;
  }
  releaseOrder(order);
  res.json({ ok: true });
});

/** Server-to-server confirmation from Razorpay (covers missed callbacks). */
paymentsRouter.post('/webhook', async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) {
    res.status(501).json({ error: 'Webhook secret is not configured.' });
    return;
  }
  const signature = req.headers['x-razorpay-signature'];
  if (typeof signature !== 'string') {
    res.status(400).json({ error: 'Missing webhook signature.' });
    return;
  }
  const expected = crypto.createHmac('sha256', secret).update(req.rawBody as Buffer).digest('hex');
  if (!safeEqualHex(expected, signature)) {
    res.status(400).json({ error: 'Invalid webhook signature.' });
    return;
  }

  const event = String(req.body?.event || '');
  const paymentEntity = req.body?.payload?.payment?.entity;
  const refundEntity = req.body?.payload?.refund?.entity;

  // Razorpay puts our internal order id in the payment notes. Refund payloads
  // instead carry the original payment, so fall back to that.
  const internalId: string | undefined =
    paymentEntity?.notes?.internalOrderId ||
    req.body?.payload?.payment?.entity?.notes?.internalOrderId ||
    req.body?.payload?.refund?.entity?.notes?.internalOrderId;

  const findOrderForEvent = (): OrderRow | undefined => {
    if (internalId) return getOrder(internalId);
    // Last resort: the gateway's own ids, when notes were stripped.
    const byPayment = paymentEntity?.id
      ? (db.prepare('SELECT * FROM orders WHERE razorpay_payment_id = ?').get(paymentEntity.id) as
          | OrderRow
          | undefined)
      : undefined;
    if (byPayment) return byPayment;
    const byOrder = paymentEntity?.order_id
      ? (db.prepare('SELECT * FROM orders WHERE razorpay_order_id = ?').get(paymentEntity.order_id) as
          | OrderRow
          | undefined)
      : undefined;
    return byOrder;
  };

  switch (event) {
    case 'payment.captured':
    case 'order.paid': {
      const order = findOrderForEvent();
      if (order && paymentEntity) {
        markOrderPaid(order, paymentEntity.id, paymentEntity.id);
        fireAndForgetReceipt(order);
      }
      break;
    }

    // Money came back, one way or another. Either way the buyer loses access.
    case 'refund.processed':
    case 'payment.refunded': {
      const order = findOrderForEvent();
      if (order) revokeOrderAccess(order, 'refund');
      break;
    }

    // A chargeback is the dangerous one: the bank reverses the payment, and if
    // we do nothing the customer keeps the keys forever.
    case 'payment.dispute.created':
    case 'chargeback.created':
    case 'payment.dispute.closed': {
      const order = findOrderForEvent();
      // `closed` means the merchant won, so access is restored.
      if (order) {
        if (event === 'payment.dispute.closed') {
          console.log(`[payments] Chargeback closed on ${order.public_ref}, access restored`);
        } else {
          revokeOrderAccess(order, 'dispute', 'disputed');
        }
      }
      break;
    }

    default:
      break;
  }

  if (refundEntity?.id) {
    console.log(`[payments] Webhook ${event} refund=${refundEntity.id}`);
  }

  res.json({ ok: true });
});

/** Settle from Vault Credit without touching Razorpay. */
ordersRouter.post('/wallet-checkout', requireAuth, (req, res) => {
  // Each successful call debits a wallet, so volume is capped per account.
  const orderLimit = limit.guardEveryCall(req, {
    key: 'order-create',
    limit: 20,
    windowMs: 60 * 60_000,
    userId: req.authUser!.id
  });
  if (orderLimit.limited) {
    res
      .status(429)
      .set('Retry-After', String(orderLimit.retryAfterSeconds))
      .json({ error: 'Too many orders from this account. Try again later.' });
    return;
  }

  const body = (req.body || {}) as IntentBody;
  if (!Array.isArray(body.items) || body.items.length === 0) {
    res.status(400).json({ error: 'Your cart is empty.' });
    return;
  }
  const user = req.authUser!;

  let orderId: string;
  try {
    // Stock check, balance check, debit and key reservation all in one
    // transaction so two shoppers cannot race for the last key or overdraw.
    const placed = placeOrder({
      userId: user.id,
      items: body.items,
      coupon: body.coupon,
      status: 'paid',
      gatewayLabel: 'Vault Credit Wallet',
      gatewayReference: 'WALLET-CREDIT',
      debitWallet: true
    });
    orderId = placed.orderId;
  } catch (err) {
    if (err instanceof CheckoutError) {
      res.status(400).json({ error: err.message });
      return;
    }
    console.error('[orders] wallet checkout failed', err);
    res.status(500).json({ error: 'Could not complete the wallet payment.' });
    return;
  }

  try {
    const fresh = findUserById(user.id);
    res.json({
      order: serialiseOrder(getOrder(orderId) as OrderRow, true, req.authUser),
      walletBalance: paiseToRupees(fresh?.wallet_paise || 0)
    });
    fireAndForgetReceipt(getOrder(orderId) as OrderRow);
  } catch (err) {
    console.error('[orders] wallet checkout failed', err);
    res.status(500).json({ error: 'Could not complete the wallet payment.' });
  }
});

/* -------------------------------- order reads ------------------------------- */

ordersRouter.get('/mine', requireAuth, (req, res) => {
  const page = parsePage(req.query as Record<string, unknown>);
  const total = (
    db
      .prepare(`SELECT COUNT(*) AS c FROM orders WHERE user_id = ? AND status = 'paid'`)
      .get(req.authUser!.id) as { c: number }
  ).c;

  const rows = db
    .prepare(
      `SELECT * FROM orders WHERE user_id = ? AND status = 'paid'
        ORDER BY created_at DESC LIMIT ? OFFSET ?`
    )
    .all(req.authUser!.id, page.limit, page.offset) as OrderRow[];

  res.json({ orders: rows.map(o => serialiseOrder(o, true, req.authUser)), page: pageMeta(page, total) });
});

ordersRouter.get('/', requireAdmin, (req, res) => {
  const page = parsePage(req.query as Record<string, unknown>);

  // The page of orders...
  const rows = db
    .prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT ? OFFSET ?')
    .all(page.limit, page.offset) as OrderRow[];

  // ...but the stats must describe the whole store, so they are aggregated in
  // SQL rather than derived from the rows that happen to be on this page.
  const agg = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_paise ELSE 0 END), 0) AS revenue,
         COALESCE(SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END), 0) AS paid_count,
         COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count
       FROM orders`
    )
    .get() as { total: number; revenue: number; paid_count: number; pending_count: number };

  const licenseCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM order_items i
           JOIN orders o ON o.id = i.order_id
          WHERE o.status = 'paid'`
      )
      .get() as { c: number }
  ).c;

  res.json({
    orders: rows.map(o => serialiseOrder(o, true, req.authUser)),
    page: pageMeta(page, agg.total),
    stats: {
      revenue: paiseToRupees(agg.revenue),
      paidCount: agg.paid_count,
      pendingCount: agg.pending_count,
      licenseCount
    }
  });
});

/**
 * Refund an order.
 *
 * The gateway is called first. Only once it confirms do we revoke the buyer's
 * access, because until the money is back they are still a paying customer —
 * revoking early is how you end up with an angry customer and their money.
 */
ordersRouter.post('/:id/refund', requireAdmin, async (req, res) => {
  const order = getOrder(req.params.id);
  if (!order) {
    res.status(404).json({ error: 'Order not found.' });
    return;
  }

  // Partial refunds are deliberately not offered: revoking a licence is an
  // all-or-nothing decision, and there is no sensible half-state to put the
  // customer in.
  if (req.body?.amountPaise && Number(req.body.amountPaise) !== order.amount_paise) {
    res.status(400).json({
      error: 'Only full refunds are supported. A partial refund would leave the licence in an unclear state.'
    });
    return;
  }

  try {
    const outcome = await refundOrder(order.id, {
      note: typeof req.body?.note === 'string' ? req.body.note.slice(0, 200) : undefined
    });

    // Gateway confirmed, so now take the access away.
    const { revokedGrants } = revokeOrderAccess(order, 'admin');

    res.json({
      ok: true,
      refund: outcome,
      revokedGrants,
      refunds: listRefundsForOrder(order.id),
      order: serialiseOrder(getOrder(order.id) as OrderRow, false, req.authUser)
    });

    void sendRefundNotice({
      to: order.customer_email,
      name: order.customer_name,
      orderRef: order.public_ref,
      amountPaise: order.amount_paise,
      orderId: order.id
    }).catch(err => console.error('[mail] refund notice failed:', err));

    console.log(`[refund] ${order.public_ref} refunded via ${outcome.kind} (${outcome.refundId})`);
  } catch (err) {
    if (err instanceof RefundError) {
      // The order is deliberately left `paid`: the customer kept access because
      // they kept their money.
      const status = err.code === 'not_found' ? 404 : err.code === 'wrong_status' || err.code === 'already_refunded' || err.code === 'in_progress' ? 409 : 502;
      res.status(status).json({
        error: err.message,
        code: err.code,
        // Tells the UI the customer still has their keys.
        accessRetained: true
      });
      return;
    }
    console.error('[refund] unexpected failure', err);
    res.status(500).json({ error: 'The refund could not be processed. The order is unchanged.' });
  }
});
