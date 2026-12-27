/**
 * Storefront feedback.
 *
 * Anyone can send a message; it is stored locally and emailed to the store
 * owner. Delivery is best-effort (see mailer.ts) so a mail outage never makes
 * the form fail for the person writing it.
 */

import { Router } from 'express';
import { db, nowIso, randomId } from './db';
import { optionalAuth } from './auth';
import { feedbackNotification, sendMail } from './mailer';
import * as limit from './rate-limit';

export const feedbackRouter = Router();

const MAX_MESSAGE = 4000;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const ownerAddress = () =>
  (process.env.FEEDBACK_EMAIL || process.env.ADMIN_EMAIL || 'pswasti63@gmail.com').trim();

feedbackRouter.post('/', optionalAuth, async (req, res) => {
  const gate = limit.guardEveryCall(req, { key: 'feedback', limit: 5, windowMs: 60 * 60_000 });
  if (gate.limited) {
    res.status(429).json({ error: 'Too many messages from this address. Please try again later.' });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
  const email = typeof body.email === 'string' ? body.email.trim().slice(0, 200) : '';

  if (message.length < 3) {
    res.status(400).json({ error: 'Please write a short message first.' });
    return;
  }
  if (message.length > MAX_MESSAGE) {
    res.status(400).json({ error: `Please keep feedback under ${MAX_MESSAGE} characters.` });
    return;
  }
  if (email && !EMAIL_RE.test(email)) {
    res.status(400).json({ error: 'That email address does not look valid.' });
    return;
  }

  const user = req.authUser;
  const senderName = name || user?.name || '';
  const senderEmail = email || user?.email || '';
  const id = randomId('fb');
  const createdAt = nowIso();

  db.prepare(
    `INSERT INTO feedback (id, user_id, name, email, message, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, user?.id ?? null, senderName, senderEmail, message, createdAt);

  const mail = feedbackNotification({
    id,
    name: senderName,
    email: senderEmail,
    message,
    createdAt,
    userId: user?.id ?? null
  });
  const result = await sendMail({
    to: ownerAddress(),
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    replyTo: senderEmail || undefined
  });

  res.status(201).json({ ok: true, id, delivered: result.status === 'sent' });
});
