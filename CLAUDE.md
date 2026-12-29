# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

MORBEI — a fashion e-commerce store. Two apps in one repo, each with its own package.json:

- **Root** — React 19 SPA (Vite, react-router-dom, plain CSS files per page). Served by Railway as a static website (service `morbei-website-trial`), which reads `vercel.json` for rewrites and headers and deploys from `main`. An Edge Rule there sends morbei.com to www.morbei.com. The domain's DNS, email records included, is still at Vercel, and Vercel still builds a spare copy.
- **server/** — Express 5 backend (ESM). Deployed to Railway with Railway Postgres.

No test suite exists.

## Commands

```bash
# Frontend (repo root)
npm run dev        # Vite dev server
npm run build      # production build
npm run lint       # eslint

# Backend
cd server && npm run dev   # node --env-file=.env --watch index.js (needs server/.env)
```

Node 20 (`.nvmrc`). Backend refuses to boot if any required env var is missing (see `REQUIRED_ENV` in [server/index.js](server/index.js)) — locally it needs a running Postgres (`DATABASE_URL`).

## Architecture: hybrid Shopify + custom checkout

Shopify is the **product system** (catalog, inventory, orders of record) and **identity system** (customer accounts, password reset). The custom backend exists for one reason: owning checkout with Razorpay instead of Shopify's checkout.

The frontend talks to **two backends**:

1. **Shopify Storefront API directly** — products, collections, cart, customer auth. Client in [src/lib/shopify.js](src/lib/shopify.js), queries in [src/graphql/](src/graphql/), consumed via hooks in [src/hooks/](src/hooks/). Raw Shopify responses are flattened by [src/utils/normalizeProduct.js](src/utils/normalizeProduct.js) — components only ever see that flat shape.
   Products, search and the bag go through `shopFetch` in [src/lib/catalogue.js](src/lib/catalogue.js), which answers the same queries in the same shape from our own database when the server allows it (`SERVER_CATALOGUE=true` on Railway) and from Shopify otherwise. Keep both working until Shopify is cancelled. Prices and stock come from whoever keeps them (next section).
2. **Express backend** via [src/lib/api.js](src/lib/api.js) — payments, orders, wishlist sync, contact, shipping/tracking.

Photos that are not product photos (homepage, About, sign-in) are changed in the dashboard's PHOTOS tab, where a homepage one can also be a video, and explained in [SITE_IMAGES.md](SITE_IMAGES.md); Shopify is asked for them only until they have been copied. Orders and wishlists keep a photo address from the day they were made: [server/services/site-photos.js](server/services/site-photos.js) changes old Shopify ones for ours.

### Who keeps stock and orders

Either Shopify or our own database, decided by one row, `shop_mode.own_stock` (no row means Shopify). It is changed only by the button in the dashboard's PRODUCTS tab ([server/services/stock-switch.js](server/services/stock-switch.js)), never by an environment variable: two servers run side by side during a deploy and must agree. `/api/health/ready` shows `stock: ours | shopify`. Both ways have to keep working until Shopify is cancelled.

Rules, all in [server/services/stock.js](server/services/stock.js):
- Anything that sells, cancels, refunds, exchanges or edits stock starts its transaction with `lockMode(db)` and acts on what it returns. Then it locks sizes in id order. `nextOrderNumber` comes last.
- `changeStock` is the only way a stock number changes; it writes the history in `stock_moves`.
- A piece being paid for is held for 15 minutes in `stock_holds`. Free to sell = stock less other people's holds.
- Things made here have ids like `gid://morbei/ProductVariant/12`. Never assume an id is Shopify's: use `isShopifyKey`, `variantKey`, `productKey`.
- Once order numbers have been given out here they always are, even after going back to Shopify.
- While ours are in charge, [server/services/shopify-mirror.js](server/services/shopify-mirror.js) keeps Shopify's stock and prices the same, so going back is safe, and undoes and reports edits made in Shopify.

### Who keeps customers' accounts

Either Shopify or this server, decided by two Railway variables and explained in [server/services/account-mode.js](server/services/account-mode.js). `/api/health/ready` shows `signIn`.

- **Neither set:** Shopify checks passwords. The browser holds a Shopify token and exchanges it (`POST /api/auth/shopify-login`) for our own JWT. Two tokens exist; don't confuse them.
- **`SERVER_ACCOUNTS=true`** (needs `SERVER_ADDRESS_BOOK`): we check passwords ([server/services/accounts.js](server/services/accounts.js)) and the browser holds only our JWT (30 days, renewed on visits). Shopify is asked only about a password we don't have or don't recognise, and is still told of new accounts and passwords, so unsetting it goes back. Browsers signed in the old way change over by themselves.
- **`SERVER_LOGIN_CODE=true` as well:** Shopify is not asked or told anything about customers, and an account whose password we never had gets a six-digit code by email when its owner tries to sign in. The newsletter list is then read from our own table alone. No way back. Before it: COPY FROM SHOPIFY in the dashboard's CUSTOMERS tab ([server/services/customer-copy.js](server/services/customer-copy.js)) brings the accounts, addresses and newsletter answers only Shopify has. It reads only, emails nobody and can be pressed again; press it once more just before the switch.

Our JWT is `morbei_token` in localStorage, attached by `apiFetch`. "Signed in with our session" means that token belongs to an account and there is no Shopify token. All of it is in [src/context/AuthContext.jsx](src/context/AuthContext.jsx). `users.password` never holds a password, only the kind of row (`!guest` or `!shopify`, which means any account); the hash is in `users.password_hash`. Bumping `users.token_version` ends every session; a new password does that.

**Sign in with Google** ([server/services/google-sign-in.js](server/services/google-sign-in.js), [src/lib/googleSignIn.js](src/lib/googleSignIn.js)) is on when `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set and Shopify no longer has the accounts. The page goes to Google and back to `/profile`; `users.google_id` is who they are. It opens an account that already has the address only when Google runs that mailbox (Gmail, Workspace) or an emailed code has proved it: keep that. Not offered inside Instagram and other apps, where Google refuses. `/api/health/ready` shows `google`.

Customers are never emailed about passwords unless they have just tried to sign in or asked for a reset.

### Running without Shopify

`SHOPIFY_OFF=true` on Railway runs the shop as if Shopify had been cancelled ([server/services/shopify-switch.js](server/services/shopify-switch.js)). It is followed only if everything Shopify kept is kept here by the time the server starts; otherwise the shop carries on with Shopify and `/api/health/ready` lists what is missing in `shopifyNeededFor`. When it is followed, `shopify` there says `off`. Unsetting it goes back.

- Every request to Shopify goes through `refuseShopify`, which stops it and tells Slack the first time. A new call to Shopify must start with it too.
- The browser learns it from `/api/catalogue` and remembers it (`shopifyOff` in [src/lib/shopify.js](src/lib/shopify.js)). It then waits for our server instead of falling back.
- The `SHOPIFY_` variables are not needed while it is followed.

### The money path (handle with care)

Flow in [server/routes/payment.js](server/routes/payment.js):
- `POST /create-order` — server takes the real prices from the Shopify Admin API, or from our own tables when stock is kept here (and holds the pieces), and computes the total itself. **Never trust client-sent prices/amounts.**
- `POST /verify` (browser) and `POST /webhook` (Razorpay `payment.captured`) can both attempt fulfillment. Idempotency is enforced by atomically claiming the order: `UPDATE ... SET status='processing' WHERE status='pending'` — only one caller wins. With stock kept here, claiming, taking the stock and giving the number are one transaction, straight to `paid` (`claimOrder` in [server/services/fulfillment.js](server/services/fulfillment.js)). Anything on this path must stay safe to trigger twice.
- There can be two Razorpay accounts ([server/services/razorpay.js](server/services/razorpay.js)): `RAZORPAY_*` takes all new payments, `RAZORPAY_OLD_*` (the one before it) is kept so that what it sold can still be refunded. Go through that file for every Razorpay call; it finds which account has a payment. Never trust an empty list of payments without fetching the order first: Razorpay answers "none" for another account's order. Refunds come out of the balance of the account that was paid. `/api/health/ready` shows `payments` and `earlierPayments`.
- The webhook HMAC is verified over the **raw** request body (re-serializing JSON changes bytes) with a timing-safe compare.
- The local `orders` table tracks the payment lifecycle (`pending → processing → paid/cancelled`), which exists *before* a Shopify order does; if Shopify order creation fails after payment, the owner gets an "ACTION NEEDED" email rather than a silent stuck order. Someone who pays after their hold ran out for a piece that has since sold gets an order marked `stock_short`, and the team a "SOLD OUT BUT PAID" alert.
- Cancelling, by the customer or from the dashboard, is [server/services/cancel.js](server/services/cancel.js) and nothing else.

Fulfillment is **manual by design**: paid orders email the store with items/size/color/address/phone. [server/services/shiprocket.js](server/services/shiprocket.js) is intentionally dormant — the upgrade path, not dead code.

### Backend conventions

- Postgres via `pg` pool in [server/db/pg.js](server/db/pg.js); schema created by `initDB()` on boot. Gotcha: Postgres returns `BIGINT` as a **string** in JS — `Number()` before comparing amounts.
- Backups: [server/services/backup.js](server/services/backup.js) sends an encrypted copy of every table outside Railway every six hours, once the `BACKUP_` variables are set, and reads it back before calling it good. `/api/health/ready` shows `backup: ok | late | waiting | off`. To restore: [server/scripts/restore-backup.mjs](server/scripts/restore-backup.mjs), into a new empty database only.
- Error hygiene: log the real error server-side, return a generic message to the client (raw `err.message` leaked internals before).
- All user-supplied content going into emails must be HTML-escaped (the contact form is unauthenticated).
- CORS is exact-origin match against `CLIENT_URL`; rate limits via express-rate-limit return JSON, not plain text.

## Frontend responsive system

There are exactly **two designs**, switched primarily by orientation: portrait handhelds (phones + iPads upright) get the mobile design; anything landscape (iPads sideways, laptops) gets the desktop design.

- Breakpoints are `@custom-media` tokens in [src/styles/breakpoints.css](src/styles/breakpoints.css), injected into every CSS file at build time by postcss (`postcss.config.js`) — **never write raw orientation/width media queries in page CSS; use the tokens** (`--mobile`, `--phone`, `--tablet`, `--touch-landscape`, `--narrow-desktop*`, etc.).
- [src/lib/viewport.js](src/lib/viewport.js) mirrors these tokens for JS (`matchMedia`) — keep the two files in sync when changing breakpoints.

Other frontend notes:

- Global state via contexts in [src/context/](src/context/): Auth (Shopify customer + backend JWT exchange), Cart (Shopify cart), Shop (wishlist — localStorage first, merged with server on login — and cart drawer), Loading.
- Per-route document titles live in `ROUTE_TITLES` in [src/App.jsx](src/App.jsx) — add an entry when adding a route.
- Razorpay's script is **not** globally loaded; Checkout lazy-loads it. Don't reintroduce it in index.html.

## Reference

`PROJECT_SUMMARY.md` (untracked, repo root) documents the full architecture rationale, deployment env vars for Railway/Vercel, and launch-verification steps — read it before touching payments, auth, or deployment.
