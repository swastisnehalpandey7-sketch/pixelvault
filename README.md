# PixelVault

A storefront for PC game license keys. Customers pay first (Razorpay or store
credit) and only then get the license key plus the Google Drive mirror link.

The React/Vite frontend talks to an Express + SQLite API. There is no local
storage catalogue: games, keys, gateways, orders and wallet balances all live in
the server database, so every browser sees the same store.

## Requirements

- Node.js 20+
- A Razorpay account (only needed for card/UPI online payments)

## Install

```bash
npm install --legacy-peer-deps
cp .env.example .env
```

`--legacy-peer-deps` is required because Vite 8 and the root `esbuild` pin
disagree on peer ranges.

## Configure

Edit `.env`. The important values:

| Variable | Purpose |
| --- | --- |
| `PORT` | API port, default `8787` |
| `DATABASE_PATH` | SQLite file, default `./data/nexusvault.db` |
| `JWT_SECRET` | Signs session tokens. Change it. |
| `ADMIN_EMAIL` | Store owner account, default `pswasti63@gmail.com` |
| `ADMIN_PASSWORD` | First-boot password, default `Vault@Admin2026` |
| `ADMIN_RECOVERY_CODE` | One-time admin lockout code, default `NVX-VAULT-2026` |
| `CORS_ORIGINS` | Comma-separated origins. Empty means no cross-origin access in production. |
| `RAZORPAY_WEBHOOK_SECRET` | Verifies Razorpay webhook signatures |
| `DOWNLOAD_TOKEN_SECRET` | Signs download grants. Different from `JWT_SECRET`. |
| `SMTP_HOST` / `SMTP_USER` / `SMTP_PASS` | Transactional email. Without it, receipts go to the `mail_log` table. |
| `MAIL_FROM` / `STORE_NAME` | Used in receipt emails. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Optional Google sign-in. Empty hides the button. |
| `GOOGLE_REDIRECT_URI` / `STOREFRONT_URL` | OAuth callback and post-login landing. Derived from `PORT` if unset. |

The admin account is created on first boot only. Later runs read the account
from the database, so changing `ADMIN_PASSWORD` later has no effect — use
**Admin → Settings** instead.

## Develop

Two processes:

```bash
npm run dev:api    # Express + SQLite on :8787
npm run dev        # Vite on :3000, proxying /api to :8787
```

Open http://localhost:3000.

## Production

```bash
npm run build       # builds the frontend into dist/
npm start           # serves the API and dist/ from one origin on :8787
```

`npm start` runs in `NODE_ENV=production`, so the API serves `dist/` as a SPA
and sends no CORS headers unless `CORS_ORIGINS` is set. Put it behind a TLS
reverse proxy (nginx, Caddy) and forward `X-Forwarded-Proto`.

The database lives in `data/` and is git-ignored. `npm run clean` does **not**
delete it; use `npm run db:reset` if you really want to start over.

## Payment gateways

Checkout supports two live paths:

- **Razorpay** — the hosted checkout window. The server creates the order,
  Razorpay collects the money, the client returns the signature, and the server
  verifies it before releasing anything.
- **Vault Credit** — the in-store wallet, debited server-side.

Configure Razorpay under **Admin → Payment Gateways** by pasting the Key ID and
Key Secret. The secret is write-only: it is stored hashed-free in the database,
never returned by the API, and leaving the field blank on a later save keeps the
existing secret. Disabling the gateway immediately blocks new checkouts.

To confirm payments without the browser, set `RAZORPAY_WEBHOOK_SECRET` and point
a Razorpay webhook at `POST /api/payments/webhook` for the `payment.captured`
event. The webhook and the client verification are idempotent.

## Tests

Start the API first, then:

```bash
npm run lint               # tsc --noEmit across client and server
npm run check:boot         # every server module must actually load
npm run test:smoke         # 45 end-to-end API checks
npm run test:key-release   # abandoned payment returns the key to stock
npm run test:concurrency   # two buyers cannot both win the last key
npm run test:reviews       # 23 checks on reviews and badges
npm run test:downloads     # 35 checks on grants, masking and key reveal
npm run test:revocation    # 17 checks on access revocation and abuse limits
npm run test:refunds       # 23 checks on gateway refunds and failure handling
```

All of these need the API running (`npm run dev:api` or `npm start`).

`check:boot` is not redundant with `lint`. `tsc` accepted an `export export`
sequence that esbuild rejects at runtime, so a server with a syntax error could
pass the type check. Always run both.

## Accent theming

The interface accent is defined once, as a ramp of CSS custom properties
(`--a200` … `--a950`). Tailwind's `violet` palette is re-pointed at those
variables, so every `violet-*` class in the components follows the ramp with no
component changes.

`AccentScroll` drives the ramp from scroll position: **violet at the top,
magenta in the middle, orange at the bottom.** The blend goes through a magenta
waypoint on purpose — interpolating violet to orange directly in RGB passes
through a muddy grey at the midpoint, because they sit on opposite sides of the
colour wheel.

Progress is spring-smoothed, so a flick-scroll eases into the new hue instead of
snapping. Under `prefers-reduced-motion` the page simply stays violet and no
scroll listener is attached at all.

Amber (ratings, VIP) and rose (wishlist, errors) are deliberately **not** part
of the shift. They are semantic: if they moved too, a star rating could stop
looking like a star rating halfway down the page.

## Local network access

To test on a phone or another laptop, run the production build so everything is
served from a single port:

```bash
npm run build
SESSION_COOKIE_SECURE=false npm start
```

Then open `http://<your-lan-ip>:8787` on the other device. Find the IP with
`ip -4 addr show scope global`.

`SESSION_COOKIE_SECURE=false` is required for this and **only** for this. A
`Secure` cookie is ignored by browsers over plain `http://`, so without it login
silently fails on other devices. It is correct to leave the flag on (the default
in production) for anything behind TLS.

If devices cannot connect, check the firewall and router client isolation:

```bash
sudo ufw allow 8787/tcp
```

Guest WiFi and some corporate routers isolate clients from each other, and no
amount of firewall work will help there.

## Deploying

See `deploy/README-deploy.md` for the full walkthrough. The short version:

```bash
sudo mkdir -p /etc/pixelvault
sudo cp deploy/pixelvault.env /etc/pixelvault/env
sudo nano /etc/pixelvault/env          # JWT_SECRET, DOWNLOAD_TOKEN_SECRET, admin creds
sudo chown root:pixelvault /etc/pixelvault/env && sudo chmod 640 /etc/pixelvault/env

sudo cp deploy/pixelvault.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now pixelvault

sudo cp deploy/nginx.conf /etc/nginx/sites-available/pixelvault
sudo ln -s /etc/nginx/sites-available/pixelvault /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d yourdomain.com
```

Or with Docker:

```bash
docker build -t pixelvault .
docker run -d --name pixelvault \
  -p 8787:8787 \
  -v /srv/pixelvault/data:/app/data \
  -v /srv/pixelvault/env:/app/.env:ro \
  --env-file /srv/pixelvault/env \
  pixelvault
```

The image runs as a non-root user, declares a healthcheck, and keeps the
database on a volume so a redeploy cannot lose orders.

## Backups

`data/` holds every order, key and review, and it is git-ignored — so losing
the disk loses the business. Back it up:

```bash
./scripts/backup-db.sh                      # -> data/backups/
./scripts/restore-db.sh data/backups/pixelvault-*.db.gz
```

The script uses `sqlite3 .backup` so a snapshot taken while the server is serving
traffic is still consistent, then verifies the result with an integrity check
and a table presence check before deleting anything. Cron entry, keeping 14 daily
and 8 weekly snapshots:

```
17 3 * * *  /opt/pixelvault/scripts/backup-db.sh >> /var/log/pixelvault-backup.log 2>&1
```

## Google sign-in

Optional. When `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set, a
"Continue with Google" button appears on both the login page and the sign-in
panel. When they are empty the button does not render at all and
`/api/auth/google` returns 501, so nobody is offered a dead end.

Setup: create an OAuth client of type *Web application* in the Google Cloud
console, then register the callback exactly:

```
http://localhost:8787/api/auth/google/callback     # development
https://yourdomain.com/api/auth/google/callback    # production
```

The exchange happens on the API, never in the browser, because it needs the
client secret.

Two rules are worth knowing, since they are the ones that stop account
takeover:

- **The id_token is verified against Google's live JWKS**, with the audience
  pinned to your client id and the algorithm pinned to RS256. Decoding the
  token and reading `email` without checking the signature would let anyone mint
  a token for the owner address and sign in as the store administrator.
- **An account is only linked by email when Google says that email is
  verified.** If an address already belongs to a password account, a Google
  sign-in for that address is refused unless the visitor is *already signed in*
  as that account. Linking is otherwise available from the profile panel, once
  ownership is proven.

Google-only accounts have no password. They still carry a `password_hash` column
value, but it is a random secret nobody holds, so the password path can never
match it — and the UI never asks such an account for a password. For the same
reason, disconnecting Google is refused until the account has a password set, so
the owner cannot lock themselves out.

## Refunds

The refund button calls the payment gateway. It does not just flip a status
column, which is what it used to do — for a card order that meant the customer's
access was revoked and their money was never returned.

The order of operations is deliberate:

1. A `pending` row is written to `refunds` **before** the gateway is called. That
   is the idempotency guard: two clicks cannot both refund the same payment.
2. The gateway is called. Wallet orders credit store credit back locally, since
   that money never left the platform.
3. **Only after the gateway confirms** is the buyer's access revoked — download
   grants invalidated, Drive links locked, keys withheld.

If the gateway refuses, the order stays `paid` and the customer keeps their
keys. That is the correct outcome: until the money is back they are still a
paying customer. The failure is recorded with its reason, and the admin panel
can retry from **Admin → Orders** once the cause is fixed.

Disabling Razorpay in the admin panel stops new checkouts but deliberately does
**not** make existing orders unrefundable — refunds build their client straight
from stored credentials.

Partial refunds are refused rather than half-implemented: revoking a licence is
an all-or-nothing decision and there is no sensible state in between.

## Security notes

What the codebase now does, and why:

- **Sessions are httpOnly cookies.** They used to live in localStorage, where any
  injected script could read them. `sameSite=lax` also covers CSRF on
  state-changing routes.
- **License keys and Drive URLs are never in a payload.** Orders carry a masked
  key and a `downloadReady` flag. The real values come from short-lived,
  single-use grants, and a refund or chargeback revokes every outstanding one.
- **Only verified buyers can review**, and that is recomputed on read, so a
  refund strips the claim.
- **Pricing is server-owned.** The cart renders `POST /api/payments/quote`.
  Coupons and the VIP rate used to be duplicated in the browser.
- **Game edits are a single UPDATE.** `updateGame` used to `DELETE` the row and
  re-`INSERT` it, which could drop a row a concurrent purchase was using.
- **The API refuses to start in production without a real `JWT_SECRET`** instead
  of generating an ephemeral one and logging everyone out.
- **Ratings are real.** The seed used to invent a 4.8 score from 1200 imaginary
  reviews on every title.

## Reviews and loyalty badges

Only verified buyers can review a title. The check is re-run on every read, so
refunding an order immediately turns the review back into an unverified one
rather than leaving a stale claim in the wild. A buyer gets one review per game
and posting again edits it.

Badges are derived from paid orders and review activity rather than stored, so
they cannot drift out of sync. Refund an order or delete a review and the badge
wall recomputes on the next read. The profile arrives on every auth response
under `user.loyalty`:

- **Collector** — First Key, Triple Threat, Vault Builder, Apex Collector,
  Legendary Archive (key count)
- **Community critic** — Break Ice, Voice of the Vault, Respected Reviewer,
  Community Anchor (reviews written, helpful votes received)
- **Spender** — Four Figure Club, High Roller
- **Loyalty** — Repeat Customer

Tiers (Bronze → Silver → Gold → Platinum → Apex Elite) are driven by how many
badges are earned. Locked badges stay visible with their progress so the wall
reads as a goal rather than a list of things you cannot have.

Badges appear in two places: the collapsible badge wall in **My Library**, and
next to each reviewer's name in a game's review list.

## Download grants

The permanent Google Drive URL is never sent to a buyer. Not in the order
payload, not in the catalogue, not in the library — nothing.

Instead, a buyer holds a **grant**: an HMAC-SHA256 signed token that names one
purchased order line, is bound to the account that paid for it, expires in
minutes, and is spent on first use.

```
POST /api/downloads/:orderItemId/token   ->  { grantPath, expiresAt, singleUse: true }
GET  /api/downloads/d/:token             ->  302 to the mirror
GET  /api/downloads/d/:token?mode=proxy  ->  streams the bytes, URL never exposed
```

A grant cannot be replayed, forged, stolen by another account, or used after a
refund. `redeemed_at` in the database is the real single-use guard — the
signature only proves the token is authentic, not that it is unspent — and the
`UPDATE ... WHERE redeemed_at IS NULL` means two simultaneous redemptions of the
same grant can only ever produce one download.

The UI mints a fresh grant every time someone clicks download, so a link shared
out of the browser self-destructs within minutes.

**One caveat worth knowing:** the default `redirect` mode sends a 302, so the
Drive URL is visible in the address bar and devtools to whoever follows it. The
`proxy` mode genuinely hides it but streams 70 GB through the API, which is not
practical. For a real deployment, put Cloudflare R2 or an S3 presigned URL in
front of the mirror and proxy mode becomes cheap.

## How key access works

1. The server prices the cart. Client-supplied prices are ignored.
2. Inside one transaction it re-checks stock, writes the order and removes the
   reserved keys, so the last key can only be sold once.
3. Razorpay collects the payment; the server verifies the signature.
4. Only then does the order carry the license key and the Drive URL.

A pending order that is cancelled or times out has its keys returned to the pool
automatically. Public catalogue responses never contain keys or Drive links.
