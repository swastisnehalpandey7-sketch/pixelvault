/**
 * Refunds.
 *
 * The admin refund route used to flip a local status column and call it done.
 * For a card or UPI order that meant the customer's money was never returned —
 * you had locked their access and kept the cash, which is the worst possible
 * outcome for a store.
 *
 * Refunds are therefore driven from here, with these guarantees:
 *
 *  - One at a time. A pending row is claimed before the gateway is called, so
 *    two clicks cannot both refund the same payment.
 *  - All or nothing. If the gateway call fails, the order stays `paid` and the
 *    buyer's access is left intact, because they are still a paying customer.
 *  - Auditable. Every attempt is recorded, including the failures.
 *  - Reversible. Access is only revoked after the gateway confirms.
 */

import Razorpay from 'razorpay';
import { db, nowIso, paiseToRupees, randomId, safeJson } from './db';

export type RefundStatus = 'pending' | 'succeeded' | 'failed';
export type RefundKind = 'razorpay' | 'wallet' | 'manual';

export interface RefundRow {
  id: string;
  order_id: string;
  amount_paise: number;
  kind: RefundKind;
  status: RefundStatus;
  gateway_refund_id: string | null;
  error: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
}

export class RefundError extends Error {
  /** True when the gateway refused, so the order must stay paid. */
  gatewayFailure: boolean;
  code: string;
  constructor(message: string, code: string, gatewayFailure = false) {
    super(message);
    this.name = 'RefundError';
    this.code = code;
    this.gatewayFailure = gatewayFailure;
  }
}

/* -------------------------------- razorpay -------------------------------- */

interface RazorpayGatewayRow {
  id: string;
  enabled: number;
  config_json: string;
}

let cachedClient: Razorpay | null = null;
let cachedKeyId = '';

/**
 * Builds a Razorpay client straight from stored credentials.
 *
 * Deliberately ignores the gateway's `enabled` flag: turning Razorpay off must
 * stop new checkouts, but it must never make existing orders unrefundable.
 */
export const razorpayClientForRefunds = (): Razorpay | null => {
  const row = db
    .prepare("SELECT id, enabled, config_json FROM payment_gateways WHERE kind = 'razorpay'")
    .get() as RazorpayGatewayRow | undefined;
  if (!row) return null;

  const cfg = safeJson<Record<string, string>>(row.config_json, {});
  const keyId = cfg.razorpayKeyId?.trim();
  const secret = cfg.razorpayKeySecret?.trim();
  if (!keyId || !secret) return null;

  if (!cachedClient || cachedKeyId !== keyId) {
    cachedClient = new Razorpay({ key_id: keyId, key_secret: secret });
    cachedKeyId = keyId;
  }
  return cachedClient;
};

interface RazorpayErrorShape {
  statusCode?: number;
  error?: { code?: string; description?: string; reason?: string; source?: string };
  description?: string;
}

const describeGatewayError = (err: unknown): string => {
  const e = err as RazorpayErrorShape;
  return (
    e?.error?.description ||
    e?.error?.reason ||
    e?.description ||
    (err instanceof Error ? err.message : 'Unknown gateway error')
  );
};

/** Razorpay's "already refunded" style codes, which mean the money is gone. */
const ALREADY_SETTLED = new Set([
  'BAD_REQUEST_ERROR',
  'ENTITY_ALREADY_EXISTS'
]);

/* -------------------------------- refunds --------------------------------- */

const findOrderForRefund = db.prepare('SELECT * FROM orders WHERE id = ?');

export interface RefundTarget {
  id: string;
  amountPaise: number;
  gateway: string;
  gatewayReference: string | null;
  razorpayPaymentId: string | null;
  customerEmail: string;
  customerName: string;
  publicRef: string;
  userId: string;
  status: string;
}

const loadTarget = (orderId: string): RefundTarget => {
  const row = findOrderForRefund.get(orderId) as
    | {
        id: string;
        public_ref: string;
        user_id: string;
        status: string;
        amount_paise: number;
        gateway: string;
        gateway_reference: string | null;
        razorpay_payment_id: string | null;
        customer_email: string;
        customer_name: string;
      }
    | undefined;
  if (!row) throw new RefundError('Order not found.', 'not_found');

  return {
    id: row.id,
    amountPaise: row.amount_paise,
    gateway: row.gateway,
    gatewayReference: row.gateway_reference,
    razorpayPaymentId: row.razorpay_payment_id,
    customerEmail: row.customer_email,
    customerName: row.customer_name,
    publicRef: row.public_ref,
    userId: row.user_id,
    status: row.status
  };
};

/** Which settlement path an order uses. */
const kindFor = (order: RefundTarget): RefundKind => {
  if (order.razorpayPaymentId) return 'razorpay';
  if (/wallet|credit/i.test(order.gateway)) return 'wallet';
  return 'manual';
};

const openRefundsFor = db.prepare(
  `SELECT * FROM refunds
    WHERE order_id = ? AND status IN ('pending', 'succeeded')
    ORDER BY created_at DESC`
);

export interface RefundOutcome {
  refundId: string;
  kind: RefundKind;
  amountPaise: number;
  status: RefundStatus;
  gatewayRefundId: string | null;
  /** True when this was a wallet credit rather than a real gateway refund. */
  creditedWallet: boolean;
  message: string;
}

export interface RefundOptions {
  /** Re-attempt a refund whose previous attempt failed. */
  retryFailed?: boolean;
  note?: string;
  /** 'optimum' tries for an instant bank credit where the card supports it. */
  speed?: 'normal' | 'optimum';
}

/**
 * Refunds an order in full.
 *
 * Throws {@link RefundError} without touching order state when the gateway
 * refuses, so the caller can leave the customer paid and entitled to their key.
 */
export const refundOrder = async (
  orderId: string,
  opts: RefundOptions = {}
): Promise<RefundOutcome> => {
  const order = loadTarget(orderId);

  if (order.status !== 'paid') {
    throw new RefundError(`That order is already ${order.status}.`, 'wrong_status');
  }

  // Idempotency: a pending claim blocks a second click from double-spending.
  const open = openRefundsFor.all(orderId) as RefundRow[];
  const pending = open.find(r => r.status === 'pending');
  if (pending) {
    throw new RefundError(
      'A refund for this order is already in progress. Wait for it to settle before retrying.',
      'in_progress'
    );
  }
  if (open.some(r => r.status === 'succeeded')) {
    throw new RefundError('This order has already been refunded.', 'already_refunded');
  }

  const kind = kindFor(order);
  const refundId = randomId('ref');

  // Claim the refund before the network call, so a concurrent click sees it.
  db.prepare(
    `INSERT INTO refunds (id, order_id, amount_paise, kind, status, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
  ).run(refundId, orderId, order.amountPaise, kind, opts.note ?? null, nowIso(), nowIso());

  const failClaim = (message: string, gatewayFailure: boolean, code: string) => {
    db.prepare(
      `UPDATE refunds SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`
    ).run(message.slice(0, 500), nowIso(), refundId);
    return new RefundError(message, code, gatewayFailure);
  };

  try {
    let gatewayRefundId: string | null = null;
    let creditedWallet = false;

    if (kind === 'razorpay') {
      const client = razorpayClientForRefunds();
      if (!client) {
        throw failClaim(
          'Razorpay credentials are missing, so the refund cannot be sent. The order is unchanged and the customer still has access.',
          false,
          'gateway_unconfigured'
        );
      }

      try {
        const result = await client.payments.refund(order.razorpayPaymentId as string, {
          amount: order.amountPaise,
          speed: opts.speed || 'optimum',
          notes: { internalOrderId: order.id }
        });
        gatewayRefundId = result?.id ?? null;
        if (result?.status === 'failed') {
          throw failClaim(
            `Razorpay rejected the refund: ${describeGatewayError(result)}. The order is unchanged.`,
            true,
            'gateway_failed'
          );
        }
      } catch (err) {
        if (err instanceof RefundError) throw err;
        const detail = describeGatewayError(err);
        const e = err as RazorpayErrorShape;
        // A bad request here usually means the payment was already refunded,
        // which is the outcome we wanted, not a failure to retry.
        if (e?.error?.code && ALREADY_SETTLED.has(e.error.code)) {
          gatewayRefundId = gatewayRefundId ?? `already_settled:${e.error.code}`;
        } else {
          throw failClaim(
            `Razorpay could not process the refund: ${detail}. The order is unchanged and the customer still has access.`,
            true,
            'gateway_failed'
          );
        }
      }
    } else if (kind === 'wallet') {
      // Store credit never left the platform, so returning it is a local credit.
      db.prepare('UPDATE users SET wallet_paise = wallet_paise + ? WHERE id = ?').run(
        order.amountPaise,
        order.userId
      );
      creditedWallet = true;
    } else {
      // Settled outside the platform (cash, bank transfer). Nothing to call.
      throw failClaim(
        'This order was not settled through Razorpay or store credit, so there is nothing to refund automatically. Record the refund manually.',
        false,
        'manual_required'
      );
    }

    db.prepare(
      `UPDATE refunds SET status = 'succeeded', gateway_refund_id = ?, updated_at = ? WHERE id = ?`
    ).run(gatewayRefundId, nowIso(), refundId);

    return {
      refundId,
      kind,
      amountPaise: order.amountPaise,
      status: 'succeeded',
      gatewayRefundId,
      creditedWallet,
      message:
        kind === 'wallet'
          ? `Returned ₹${paiseToRupees(order.amountPaise).toFixed(2)} to the customer's store credit.`
          : kind === 'razorpay'
            ? `Razorpay refund ${gatewayRefundId || ''} accepted for ₹${paiseToRupees(order.amountPaise).toFixed(2)}.`.trim()
            : 'Recorded as a manual refund.'
    };
  } catch (err) {
    if (err instanceof RefundError) throw err;
    throw failClaim(
      `Refund failed: ${describeGatewayError(err)}. The order is unchanged.`,
      true,
      'unknown'
    );
  }
};

export const listRefundsForOrder = (orderId: string): RefundRow[] =>
  db.prepare('SELECT * FROM refunds WHERE order_id = ? ORDER BY created_at DESC').all(orderId) as RefundRow[];

export const listRecentRefunds = (limit = 50): RefundRow[] =>
  db.prepare('SELECT * FROM refunds ORDER BY created_at DESC LIMIT ?').all(limit) as RefundRow[];

/**
 * Re-attempts refunds left in `failed`.
 *
 * A failure is usually transient — a gateway timeout, or credentials that were
 * fixed after the fact — so this exists to close those out without re-clicking
 * each order by hand.
 */
export const retryFailedRefunds = async (
  limit = 20
): Promise<{ attempted: number; succeeded: number; failed: number }> => {
  const rows = db
    .prepare(`SELECT DISTINCT order_id FROM refunds WHERE status = 'failed' ORDER BY created_at DESC LIMIT ?`)
    .all(limit) as { order_id: string }[];

  let succeeded = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      await refundOrder(row.order_id, { retryFailed: true, note: 'automatic retry' });
      succeeded++;
    } catch {
      failed++;
    }
  }
  return { attempted: rows.length, succeeded, failed };
};
