/**
 * Outbound email.
 *
 * Delivery is deliberately non-blocking and failure-tolerant: a receipt that
 * cannot be sent is logged and recorded, but it must never fail an order that
 * has already been paid for. Losing money over a flaky SMTP server would be
 * the worst possible outcome, so every send is wrapped and swallowed.
 *
 * Two transports:
 *  - SMTP via nodemailer, when SMTP_HOST is set
 *  - otherwise, receipts are written to the console and a row in the log table
 *    so a developer can see exactly what would have gone out
 */

import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import { db, nowIso } from './db';

export type MailStatus = 'sent' | 'logged' | 'failed' | 'skipped';

export interface MailResult {
  status: MailStatus;
  detail?: string;
}

let transporter: Transporter | null | undefined;

const getTransporter = (): Transporter | null => {
  if (transporter !== undefined) return transporter;
  const host = process.env.SMTP_HOST?.trim();
  if (!host) {
    transporter = null;
    return transporter;
  }
  transporter = nodemailer.createTransport({
    host,
    port: Number(process.env.SMTP_PORT) || 587,
    secure: (Number(process.env.SMTP_PORT) || 587) === 465,
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      : undefined
  });
  return transporter;
};

const from = () =>
  process.env.MAIL_FROM?.trim() ||
  `PixelVault <${process.env.SMTP_USER?.trim() || 'no-reply@localhost'}>`;

const storeName = () => process.env.STORE_NAME?.trim() || 'PixelVault';

const escapeHtml = (raw: string): string =>
  raw.replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string
  );

interface SendOptions {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Correlates the mail with the order that caused it. */
  orderId?: string;
  /** Lets the owner hit "reply" and answer the person directly. */
  replyTo?: string;
}

export const sendMail = async (opts: SendOptions): Promise<MailResult> => {
  const smtp = getTransporter();
  if (!smtp) {
    // No SMTP configured: keep the body so it is not silently lost.
    db.prepare(
      `INSERT INTO mail_log (id, to_address, subject, body_text, body_html, order_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'logged', ?)`
    ).run(
      `mail_${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`,
      opts.to,
      opts.subject,
      opts.text,
      opts.html,
      opts.orderId ?? null,
      nowIso()
    );
    console.log(`[mail] SMTP not configured — logged "${opts.subject}" for ${opts.to}`);
    return { status: 'logged' };
  }

  try {
    await smtp.sendMail({
      from: from(),
      to: opts.to,
      subject: opts.subject,
      text: opts.text,
      html: opts.html,
      replyTo: opts.replyTo
    });
    return { status: 'sent' };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    db.prepare(
      `INSERT INTO mail_log (id, to_address, subject, body_text, body_html, order_id, status, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'failed', ?, ?)`
    ).run(
      `mail_${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`,
      opts.to,
      opts.subject,
      opts.text,
      opts.html,
      opts.orderId ?? null,
      detail.slice(0, 500),
      nowIso()
    );
    console.error(`[mail] could not send "${opts.subject}" to ${opts.to}: ${detail}`);
    return { status: 'failed', detail };
  }
};

/* -------------------------------- feedback -------------------------------- */

export interface FeedbackMailInput {
  id: string;
  name: string;
  email: string;
  message: string;
  createdAt: string;
  userId?: string | null;
}

export const feedbackNotification = (
  fb: FeedbackMailInput
): { subject: string; text: string; html: string } => {
  const who = fb.name.trim() || 'Anonymous';
  const contact = fb.email.trim() || 'not provided';
  const subject = `New ${storeName()} feedback from ${who}`;
  const text = [
    `New feedback received on ${storeName()}.`,
    '',
    `Name: ${who}`,
    `Email: ${contact}`,
    `When: ${fb.createdAt}`,
    `Reference: ${fb.id}`,
    fb.userId ? `Account: ${fb.userId}` : 'Account: not signed in',
    '',
    fb.message
  ].join('\n');
  const html = `
    <div style="font-family:Inter,Arial,sans-serif;color:#111;line-height:1.5">
      <h2 style="margin:0 0 12px">New feedback for ${escapeHtml(storeName())}</h2>
      <p style="margin:0 0 4px"><strong>Name:</strong> ${escapeHtml(who)}</p>
      <p style="margin:0 0 4px"><strong>Email:</strong> ${escapeHtml(contact)}</p>
      <p style="margin:0 0 4px"><strong>When:</strong> ${escapeHtml(fb.createdAt)}</p>
      <p style="margin:0 0 4px"><strong>Reference:</strong> ${escapeHtml(fb.id)}</p>
      <p style="margin:0 0 12px"><strong>Account:</strong> ${escapeHtml(fb.userId || 'not signed in')}</p>
      <div style="white-space:pre-wrap;border:1px solid #ddd;border-radius:8px;padding:12px">${escapeHtml(fb.message)}</div>
    </div>`;
  return { subject, text, html };
};

/* -------------------------------- receipts -------------------------------- */

export interface ReceiptLine {
  gameTitle: string;
  editionName: string;
  licenseKey: string;
}

const rupees = (paise: number) => (Math.round(paise) / 100).toFixed(2);

/**
 * Purchase receipt listing the delivered keys.
 *
 * The keys are emailed in plaintext on purpose — that is the whole point of a
 * receipt, and the buyer already has them. Note that the email therefore
 * contains the real licence keys, so it is worth warning customers that the
 * message is sensitive.
 */
export const sendPurchaseReceipt = async (input: {
  to: string;
  name: string;
  orderRef: string;
  amountPaise: number;
  gateway: string;
  paidAt: string | null;
  lines: ReceiptLine[];
  orderId: string;
}): Promise<MailResult> => {
  const subject = `Your PixelVault receipt ${input.orderRef}`;

  const rows = input.lines
    .map(
      l =>
        `  ${l.gameTitle} — ${l.editionName}\n    Key: ${l.licenseKey}`
    )
    .join('\n\n');

  const text = [
    `Hi ${input.name},`,
    '',
    `Thanks for your order. Here is your receipt.`,
    '',
    `Order:      ${input.orderRef}`,
    `Paid via:   ${input.gateway}`,
    `Date:       ${input.paidAt ? new Date(input.paidAt).toUTCString() : new Date().toUTCString()}`,
    `Total:      INR ${rupees(input.amountPaise)}`,
    '',
    'Your license keys:',
    '',
    rows,
    '',
    'Download links are available any time from My Library in the store. Each',
    'download link is signed, expires after a few minutes and works once, so',
    'always generate a fresh one from your library.',
    '',
    'This email contains your license keys. Please keep it private.',
    '',
    `— ${storeName()}`
  ].join('\n');

  const html = `
<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#09090b;color:#f4f4f5;padding:32px;border-radius:12px">
  <h1 style="font-size:20px;margin:0 0 4px">Thanks for your order</h1>
  <p style="color:#a1a1aa;font-size:14px;margin:0 0 24px">Order ${escapeHtml(input.orderRef)}</p>
  <table style="width:100%;font-size:14px;border-collapse:collapse;margin-bottom:24px">
    <tr><td style="color:#a1a1aa;padding:4px 0">Paid via</td><td style="text-align:right">${escapeHtml(input.gateway)}</td></tr>
    <tr><td style="color:#a1a1aa;padding:4px 0">Total</td><td style="text-align:right;font-weight:700">INR ${rupees(input.amountPaise)}</td></tr>
  </table>
  <h2 style="font-size:14px;margin:0 0 8px">Your license keys</h2>
  ${input.lines
    .map(
      l => `<div style="background:#18181b;border:1px solid #27272a;border-radius:8px;padding:12px;margin-bottom:8px">
        <div style="font-weight:600;font-size:14px">${escapeHtml(l.gameTitle)}</div>
        <div style="color:#a1a1aa;font-size:12px;margin-bottom:6px">${escapeHtml(l.editionName)}</div>
        <code style="font-family:ui-monospace,monospace;color:#a78bfa;font-size:14px">${escapeHtml(l.licenseKey)}</code>
      </div>`
    )
    .join('')}
  <p style="color:#a1a1aa;font-size:12px;line-height:1.6;margin-top:24px">
    Download links are always generated fresh from My Library. Each one is signed,
    expires after a few minutes, and can be used once.
  </p>
  <p style="color:#71717a;font-size:11px;margin-top:16px">
    This email contains your license keys. Please keep it private.
  </p>
</div>`;

  return sendMail({ to: input.to, subject, text, html, orderId: input.orderId });
};

/** Confirmation that an admin refunded an order. */
export const sendRefundNotice = async (input: {
  to: string;
  name: string;
  orderRef: string;
  amountPaise: number;
  orderId: string;
}): Promise<MailResult> => {
  const subject = `Refund issued for order ${input.orderRef}`;
  const text = [
    `Hi ${input.name},`,
    '',
    `We have refunded order ${input.orderRef} for INR ${rupees(input.amountPaise)}.`,
    '',
    'The download links for that order no longer work, and the licenses have',
    'been returned to the store. Refunds usually reach your account within 5-10',
    'business days depending on your bank.',
    '',
    'If you did not request this, please reply to this email.',
    '',
    `— ${storeName()}`
  ].join('\n');

  const html = `<div style="font-family:system-ui,-apple-system,sans-serif;background:#09090b;color:#f4f4f5;padding:32px;border-radius:12px">
  <h1 style="font-size:20px;margin:0 0 16px">Refund issued</h1>
  <p style="font-size:14px;color:#d4d4d8;line-height:1.6">
    We have refunded order <strong>${escapeHtml(input.orderRef)}</strong> for
    <strong>INR ${rupees(input.amountPaise)}</strong>. The download links for that order no
    longer work.
  </p>
  <p style="font-size:13px;color:#a1a1aa">Refunds usually reach your account within 5-10 business days.</p>
</div>`;

  return sendMail({ to: input.to, subject, text, html, orderId: input.orderId });
};

/**
 * Password reset link.
 *
 * The link carries a bearer token, so the text is written to make that obvious
 * and to warn about the expiry. Nothing about the account is revealed beyond
 * the address the request was sent to.
 */
export const sendPasswordReset = async (input: {
  to: string;
  name: string;
  link: string;
  validForMinutes: number;
}): Promise<MailResult> => {
  const subject = `Reset your PixelVault password`;

  const text = [
    `Hi ${input.name},`,
    '',
    'Someone asked to reset the password on your PixelVault account. If that was',
    'you, use this link. It works once and expires in',
    `${input.validForMinutes} minutes.`,
    '',
    input.link,
    '',
    'If you did not ask for this you can ignore this email — nothing has',
    'changed and your password still works.',
    '',
    `— ${storeName()}`
  ].join('\n');

  const html = `
<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#09090b;color:#f4f4f5;padding:32px;border-radius:12px;max-width:520px">
  <h1 style="font-size:20px;margin:0 0 16px">Reset your password</h1>
  <p style="font-size:14px;color:#d4d4d8;line-height:1.6;margin:0 0 16px">
    Someone asked to reset the password on your PixelVault account. If that was you,
    use the button below. It works once and expires in ${input.validForMinutes} minutes.
  </p>
  <a href="${escapeHtml(input.link)}"
     style="display:inline-block;background:#a78bfa;color:#0a0a0a;font-weight:700;text-decoration:none;
            padding:12px 20px;border-radius:10px;font-size:14px;margin-bottom:20px">
    Choose a new password
  </a>
  <p style="font-size:11px;color:#71717a;line-height:1.6;margin:0 0 12px">
    If the button does not work, paste this into your browser:<br>
    <span style="color:#a78bfa;word-break:break-all">${escapeHtml(input.link)}</span>
  </p>
  <p style="font-size:12px;color:#71717a;line-height:1.6;margin:0">
    If you did not ask for this, ignore this email. Nothing has changed.
  </p>
</div>`;

  return sendMail({ to: input.to, subject, text, html });
};

/** Sent when a password reset is requested for a Google-only account. */
export const sendGoogleOnlyNotice = async (input: {
  to: string;
  name: string;
  signInUrl: string;
}): Promise<MailResult> => {
  const subject = `Your PixelVault account uses Google sign-in`;
  const text = [
    `Hi ${input.name},`,
    '',
    'Someone tried to reset the password on your PixelVault account, but it is',
    'connected to Google and has no password to reset.',
    '',
    'Sign in with Google instead, or set a password from your profile if you',
    'would like a fallback.',
    '',
    input.signInUrl,
    '',
    'If this was not you, no action is needed.',
    '',
    `— ${storeName()}`
  ].join('\n');

  const html = `
<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#09090b;color:#f4f4f5;padding:32px;border-radius:12px;max-width:520px">
  <h1 style="font-size:20px;margin:0 0 16px">This account uses Google sign-in</h1>
  <p style="font-size:14px;color:#d4d4d8;line-height:1.6;margin:0 0 16px">
    There is no password to reset on this account. Sign in with Google instead.
  </p>
  <a href="${escapeHtml(input.signInUrl)}"
     style="display:inline-block;background:#a78bfa;color:#0a0a0a;font-weight:700;text-decoration:none;
            padding:12px 20px;border-radius:10px;font-size:14px">Open PixelVault</a>
</div>`;

  return sendMail({ to: input.to, subject, text, html });
};
