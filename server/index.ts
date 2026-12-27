import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { db, seedDefaultGateways } from './db';
import { ensureAdminUser, ensureRecoveryCode } from './auth';
import { authRouter } from './routes-auth';
import { gamesRouter, seedCatalogIfEmpty, seedMissingGames } from './routes-games';
import { reviewsRouter } from './routes-reviews';
import { feedbackRouter } from './routes-feedback';
import { promosRouter } from './routes-promos';
import { downloadsRouter } from './routes-downloads';
import { cookieMiddleware } from './session-cookie';
import { gatewaysRouter } from './routes-gateways';
import { settingsRouter } from './routes-settings';
import { adminRouter } from './routes-admin';
import { ordersRouter, paymentsRouter, razorpayPublicConfig, sweepStaleOrders } from './payments';
import { isGoogleConfigured } from './google';

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(here, '..');
const PORT = Number(process.env.PORT || 8787);
const isProd = process.env.NODE_ENV === 'production';

const app = express();

app.disable('x-powered-by');
// Trust X-Forwarded-For only when a reverse proxy is explicitly declared.
// With this off, a client cannot spoof its IP through the header, so every
// IP-based rate limit (login, recovery, registration) holds. Deployments
// behind nginx set TRUST_PROXY=true in their environment file.
app.set('trust proxy', process.env.TRUST_PROXY?.trim().toLowerCase() === 'true' ? 1 : false);

// The webhook route verifies Razorpay's HMAC over the untouched body, so the
// raw buffer has to be kept alongside the parsed JSON.
app.use(
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      (req as express.Request).rawBody = buf;
    }
  })
);
app.use(express.urlencoded({ extended: false }));

const allowedOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

// In production the SPA is served from this same origin, so no cross-origin
// access is needed. An empty CORS_ORIGINS therefore means "no CORS headers"
// rather than "reflect any origin".
app.use(
  cors({
    origin: allowedOrigins.length ? allowedOrigins : isProd ? false : true,
    credentials: true
  })
);

// Cookies are parsed by hand so req.cookies is available everywhere.
app.use(cookieMiddleware);

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  // Defends in depth behind the SameSite cookie: the SPA never embeds
  // third-party scripts beyond Razorpay's checkout, loads Google Fonts, and
  // shows images from arbitrary https mirrors (covers, avatars).
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' https://checkout.razorpay.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: blob: https:",
      "connect-src 'self' https://api.razorpay.com https://*.razorpay.com",
      "frame-src 'self' https://api.razorpay.com https://*.razorpay.com",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'"
    ].join('; ')
  );
  next();
});

/**
 * Rejects cross-origin state-changing requests in production.
 *
 * SameSite=lax already stops the browser from attaching the session cookie to
 * a cross-site POST; this is the second lock. Requests without an Origin
 * header (server-to-server webhooks, CLI scripts, the bearer-token test
 * suite) pass untouched, and development is exempt so the Vite dev server on
 * another port keeps working.
 */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
app.use((req, res, next) => {
  if (!isProd || SAFE_METHODS.has(req.method)) {
    next();
    return;
  }
  const origin = req.headers.origin;
  if (!origin) {
    next();
    return;
  }
  const sameOrigin = origin === `${req.protocol}://${req.headers.host}`;
  if (!sameOrigin && !allowedOrigins.includes(origin)) {
    res.status(403).json({ error: 'Cross-origin request rejected.' });
    return;
  }
  next();
});

/* ---------------------------------- routes ---------------------------------- */

app.get('/api/health', (_req, res) => {
  // Deliberately does not include the Razorpay key id or any store secrets:
  // this endpoint is public and unauthenticated. The key id only ever goes out
  // on the authenticated checkout intent, where Razorpay's widget needs it.
  res.json({
    ok: true,
    service: 'pixel-vault-api',
    games: (db.prepare('SELECT COUNT(*) AS c FROM games').get() as { c: number }).c,
    orders: (db.prepare('SELECT COUNT(*) AS c FROM orders').get() as { c: number }).c,
    razorpay: { enabled: razorpayPublicConfig().enabled }
  });
});

app.use('/api/auth', authRouter);
app.use('/api/games', gamesRouter);
app.use('/api', reviewsRouter);
app.use('/api/feedback', feedbackRouter);
app.use('/api/promos', promosRouter);
app.use('/api/downloads', downloadsRouter);
app.use('/api/gateways', gatewaysRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/payments', paymentsRouter);
app.use('/api/orders', ordersRouter);
app.use('/api/admin', adminRouter);

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Unknown API endpoint.' });
});

/* ----------------------- static build (production) -------------------------- */

const distDir = path.join(rootDir, 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir, { index: false, maxAge: '1h' }));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
} else if (isProd) {
  console.warn('[server] dist/ is missing — run "npm run build" before starting in production.');
}

/* --------------------------------- errors ----------------------------------- */

app.use(
  (err: Error & { status?: number; code?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[server] unhandled error', err);
    if (res.headersSent) return;
    const status = err.status || (err.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 409 : 500);
    res.status(status).json({
      error: status === 500 ? 'Something went wrong on the server.' : err.message
    });
  }
);

/* --------------------------------- startup ---------------------------------- */

const start = async () => {
  seedDefaultGateways();
  await ensureAdminUser();
  await ensureRecoveryCode();
  seedCatalogIfEmpty();
// Tops the catalogue up when new titles are added to the seed.
seedMissingGames();
  sweepStaleOrders();

  // Reclaim keys from abandoned payments.
  setInterval(sweepStaleOrders, 5 * 60_000).unref();

  app.listen(PORT, '0.0.0.0', () => {
    const rzp = razorpayPublicConfig();
    const googleReady = isGoogleConfigured();
    console.log('');
    console.log('  PixelVault API ready');
    console.log(`  → http://localhost:${PORT}/api/health`);
    console.log(`  → razorpay: ${rzp.enabled && rzp.keyId ? `configured (${rzp.keyId.slice(0, 8)}••••)` : 'NOT CONFIGURED — set keys in Admin → Payment Gateways'}`);
    console.log(`  → google sign-in: ${googleReady ? 'enabled' : 'NOT CONFIGURED — set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env'}`);
    console.log(`  → database: ${process.env.DATA_DIR || path.join(rootDir, 'data')}`);
    console.log('');
  });
};

start().catch(err => {
  console.error('[server] failed to start', err);
  process.exit(1);
});
