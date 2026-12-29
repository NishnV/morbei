import express from 'express';
import cors from 'cors';
import compression from 'compression';
import helmet from 'helmet';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { initDB, pool } from './db/pg.js';
import authRoutes from './routes/auth.js';
import paymentRoutes from './routes/payment.js';
import orderRoutes from './routes/orders.js';
import shippingRoutes from './routes/shipping.js';
import contactRoutes from './routes/contact.js';
import eventsRoutes from './routes/events.js';
import returnsRoutes from './routes/returns.js';
import feedbackRoutes from './routes/feedback.js';
import adminRoutes from './routes/admin.js';
import newsletterAdminRoutes from './routes/newsletter-admin.js';
import newsletterRoutes from './routes/newsletter.js';
import { resumeInterruptedSends } from './services/newsletter.js';
import wishlistRoutes from './routes/wishlist.js';
import { notifySlackError } from './services/slack.js';
import { startReconciler } from './services/reconcile.js';
import { welcomeOffer } from './services/discount.js';
import discountsAdminRoutes from './routes/discounts-admin.js';
import emailsAdminRoutes from './routes/emails-admin.js';
import productsAdminRoutes from './routes/products-admin.js';
import catalogueRoutes from './routes/catalogue.js';
import { startCatalogueSync } from './services/catalogue.js';
import sitePhotosRoutes from './routes/site-photos.js';
import sitePhotosAdminRoutes from './routes/site-photos-admin.js';
import customersAdminRoutes from './routes/customers-admin.js';
import { startOldPhotos } from './services/site-photos.js';
import { paymentStatus } from './services/razorpay.js';
import { startBackups, backupStatus } from './services/backup.js';
import accountRoutes from './routes/account.js';
import { forgetCopies } from './services/address-book.js';
import { signInStatus } from './services/account-mode.js';
import { checkGoogle, googleClientId, googleStatus } from './services/google-sign-in.js';
import { adminToken, tokenStatus } from './services/shopify-token.js';
import { decideShopify, shopifyNeededFor, shopifyOff, wantedOff } from './services/shopify-switch.js';
import { ownStock } from './services/stock.js';
import { SHOPIFY_API_VERSION } from './services/shopify-version.js';
import { verifyMail, mailTarget } from './services/mailer.js';

const app = express();
const PORT = process.env.PORT || 4000;

// Fail fast on missing configuration — a half-configured payment server
// is worse than one that refuses to boot.
const REQUIRED_ENV = [
  'DATABASE_URL',
  'JWT_SECRET',
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
];
const SHOPIFY_ENV = ['SHOPIFY_STORE_DOMAIN', 'SHOPIFY_STOREFRONT_TOKEN'];
const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
const missingShopify = SHOPIFY_ENV.filter((k) => !process.env[k]);

// Admin access comes either from client credentials, which the server
// exchanges for a fresh token whenever it needs one, or from a token pasted
// into SHOPIFY_ADMIN_TOKEN. The pasted kind expires after 24 hours on this
// app and has taken checkout down once already, so it is accepted but
// complained about rather than listed as the requirement.
if (!(process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET)) {
  if (!process.env.SHOPIFY_ADMIN_TOKEN) missingShopify.push('SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET (or SHOPIFY_ADMIN_TOKEN)');
  else if (!wantedOff) console.warn(
    'Using SHOPIFY_ADMIN_TOKEN. This app issues tokens that expire every 24 hours, so this '
    + 'will stop working within a day and take checkout with it. Set SHOPIFY_CLIENT_ID and '
    + 'SHOPIFY_CLIENT_SECRET instead and the server will keep its own token current.'
  );
}
// With SHOPIFY_OFF, whether these are needed is known once the database has been
// read: see below, before the server starts listening.
if (!wantedOff) missing.push(...missingShopify);
if (missing.length > 0) {
  console.error(`Missing required environment variables: ${missing.join(', ')}`);
  process.exit(1);
}
if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
  console.warn('RAZORPAY_WEBHOOK_SECRET not set — the payment webhook will reject all events until configured');
}
// Nothing checked this, and REQUIRED_ENV does not list it, so a short token
// was silently accepted on the most powerful surface in the system.
const ADMIN_TOKEN_MIN_LENGTH = 32;
if (process.env.ADMIN_DASHBOARD_TOKEN && process.env.ADMIN_DASHBOARD_TOKEN.length < ADMIN_TOKEN_MIN_LENGTH) {
    console.warn(
        `ADMIN_DASHBOARD_TOKEN is ${process.env.ADMIN_DASHBOARD_TOKEN.length} characters — `
        + `use at least ${ADMIN_TOKEN_MIN_LENGTH}. It reads every customer's address and can issue refunds.`
    );
}
if (!process.env.SLACK_WEBHOOK_URL) {
  console.warn('SLACK_WEBHOOK_URL not set — server error alerts will not be sent to Slack');
}
// The From address falls back to SMTP_USER, which exists only because this
// store used to send over SMTP. Once those variables are cleared, nothing
// would supply one and every message would go out from "MORBEI <undefined>".
if (!process.env.MAIL_FROM && !process.env.SMTP_USER) {
  console.warn('Neither MAIL_FROM nor SMTP_USER is set — outgoing mail has no From address');
}

// Railway/Vercel sit behind a proxy — needed for correct client IPs in rate limiting
app.set('trust proxy', 1);

app.use(helmet());
// Order list responses carry full item JSON per order and were going out uncompressed.
app.use(compression());

// Ahead of CORS and the limits below: open to anyone, like the shop itself,
// and answered from memory.
app.use('/api/catalogue', catalogueRoutes);
app.use('/api/site-photos', sitePhotosRoutes);
// Whether the sign-in page has a Google button. The client ID is public.
app.get('/api/auth/google', (_req, res) => {
  res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' });
  res.json({ clientId: googleClientId() });
});

const allowedOrigins = (process.env.CLIENT_URL || 'http://localhost:5173')
  .split(',')
  .map(s => s.trim().replace(/\/$/, ''));

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
}));

// Keep the raw body around — Razorpay webhook signatures are computed over it
app.use(express.json({
  limit: '200kb',
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));

// Rate limits: generous globally, strict where abuse hurts.
// message must be JSON — the frontend parses every response as JSON.
const limitMsg = { error: 'Too many requests, please try again shortly' };
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  // Generous on purpose. Browsing never touches this server (the storefront
  // talks to Shopify directly), so this budget is only spent on real intent —
  // and Indian mobile carriers run large-scale CGNAT, which can put a whole
  // city's shoppers behind one address. 300 was low enough to start 429-ing
  // paying customers during a busy hour.
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: limitMsg,
  // Razorpay's webhook is the safety net for payments where the customer closed
  // the tab before /verify ran. It arrives from a small pool of Razorpay IPs, so
  // under load it would burn the shared per-IP budget and get 429'd — dropping
  // exactly the notifications we most need during a sale.
  // Analytics is chatty by design — several events per session — and must
  // never spend the budget a checkout needs. It carries its own limit below.
  // One-click unsubscribes are POSTed by the mail providers' own servers, so
  // many recipients share a handful of Google and Apple addresses. They get
  // their own budget below rather than spending each other's.
  skip: (req) => req.path === '/payment/webhook' || req.path.startsWith('/events')
    || req.path === '/newsletter/unsubscribe',
});
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false, message: limitMsg });
const contactLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, message: limitMsg });

// Checkout attempts are keyed per authenticated user rather than per IP —
// shared office wifi and mobile-carrier NAT put many real shoppers behind one
// address, and throttling them collectively would block genuine purchases.
const checkoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: limitMsg,
  // ipKeyGenerator, not a bare req.ip: it collapses an IPv6 address to its /64
  // subnet. A raw IPv6 address is effectively unlimited — a client can source
  // each request from a different address in a range it already owns and never
  // hit the limit. express-rate-limit rejects a bare req.ip here for that reason.
  keyGenerator: (req) => req.headers.authorization?.slice(7, 60) || ipKeyGenerator(req.ip),
});

app.use('/api', apiLimiter);
app.use('/api/auth', authLimiter);
// Tighter than the rest of /api/auth, because this one posts mail to an
// address a stranger chose. The per-address limits in routes/auth.js are the
// real control — they survive a restart and cannot be dodged by changing IP —
// but this bounds how much one source can send in total. Not lower: Indian
// carrier NAT puts a great many shoppers behind one address, and a limit that
// stops a real customer verifying is a limit that stops a sale.
app.use('/api/auth/email/code', rateLimit({
    windowMs: 60 * 60 * 1000, max: 15, standardHeaders: true, legacyHeaders: false, message: limitMsg,
}));
// Login, keyed on the address being tried rather than the IP alone.
// Indian carrier NAT and office Wi-Fi put many shoppers behind one address,
// and the 60-per-15-minutes that covers the rest of /api/auth is sized for
// verification codes: under it, a few households sharing an IP could lock
// each other out of signing in. Keying on IP plus email keeps the brake on
// guessing one account's password while leaving everyone else alone.
app.use('/api/auth/login', rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${String(req.body?.email || '').toLowerCase()}`,
    standardHeaders: true,
    legacyHeaders: false,
    message: limitMsg,
}));
// And on the address alone, for guessing spread over many sources. High
// enough that a customer who has forgotten theirs never meets it.
app.use('/api/auth/login', rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    keyGenerator: (req) => String(req.body?.email || '').trim().toLowerCase().slice(0, 254),
    standardHeaders: false,
    legacyHeaders: false,
    message: limitMsg,
}));
// Password reset, which posts mail to an address a stranger chose — the same
// hazard as the verification code, so the same shape of limit. The per-address
// budget in routes/auth.js is the real control (it survives a restart and
// cannot be dodged by changing IP); this bounds one source's total.
app.use('/api/auth/password-reset/request', rateLimit({
    windowMs: 60 * 60 * 1000, max: 15, standardHeaders: true, legacyHeaders: false, message: limitMsg,
}));
app.use('/api/contact', contactLimiter);
app.use('/api/payment/create-order', checkoutLimiter);
// Answers yes or no to a guessed word, so guessing must not be cheap. Only
// wrong codes count: checkout asks again about a good one as the bag changes.
app.use('/api/payment/discount', rateLimit({
    windowMs: 15 * 60 * 1000, max: 30, skipSuccessfulRequests: true,
    standardHeaders: true, legacyHeaders: false, message: { error: 'Too many tries. Please wait a few minutes.' },
}));
// Generous: a real session fires a handful of these, and Indian carrier NAT
// puts many shoppers on one address. Bounded so an open endpoint cannot be
// used to fill the table.
app.use('/api/events', rateLimit({ windowMs: 15 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false, message: limitMsg }));
// The return lookup takes an order number and an email and says whether they
// go together, which is a guessing game if it is cheap to play. Tight enough
// that walking the order-number range is not worth the effort, loose enough
// that a shopper mistyping their own number a few times is fine.
app.use('/api/returns', rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, message: limitMsg }));
app.use('/api/feedback', rateLimit({ windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false, message: limitMsg }));
// Same shape of question as the return lookup — an order number and an email,
// answered yes or no — so it needs the same tight budget. Walking the order
// number range must not be cheap.
app.use('/api/orders/lookup', rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, message: limitMsg }));

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/account', accountRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/shipping', shippingRoutes);
app.use('/api/contact', contactRoutes);
app.use('/api/events', eventsRoutes);
app.use('/api/returns', returnsRoutes);
app.use('/api/feedback', feedbackRoutes);

// Admin surface: the funnel and the returns queue, behind
// ADMIN_DASHBOARD_TOKEN (see middleware/adminToken.js).
// The one endpoint guarded by a single shared secret had no limiter of its
// own, so it inherited the global 1000 per 15 minutes — roughly 96,000 guesses
// a day per address — while returns and the order lookup, which are far less
// powerful, were each capped at 30. This token reads every customer's address
// and issues refunds.
//
// Only failed requests count. A wrong token is a 401, so guessing is still
// capped at 30 per 15 minutes; but the newsletter composer previews as the
// owner types and polls while it sends, and counting those spent the whole
// budget in a minute of real use.
app.use('/api/dashboard', rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: limitMsg,
}));
app.use('/api/dashboard/newsletter', newsletterAdminRoutes);
app.use('/api/dashboard/discounts', discountsAdminRoutes);
app.use('/api/dashboard/emails', emailsAdminRoutes);
app.use('/api/dashboard/products', productsAdminRoutes);
app.use('/api/dashboard/site-photos', sitePhotosAdminRoutes);
app.use('/api/dashboard/customers', customersAdminRoutes);
app.use('/api/dashboard', adminRoutes);
app.use('/api/newsletter', rateLimit({ windowMs: 15 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false, message: limitMsg }));
app.use('/api/newsletter', newsletterRoutes);

app.use('/api/wishlist', wishlistRoutes);

// Liveness — the process is up and serving. This is what Railway's deploy
// healthcheck gates on, so it must not depend on anything that could make a
// good deploy look bad.
app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

// Readiness — the process is up AND can reach its database. Point external
// uptime monitoring at this one: a server that has lost Postgres answers every
// real request with a 500 while /api/health cheerfully reports 'ok'.
app.get('/api/health/ready', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    // Whether the welcome email's discount line is going out, which is
    // otherwise only visible in the boot log. Status, never the code itself:
    // this endpoint is public, and a discount code published on it is a
    // discount code anyone can find without ever opening an email.
    const welcomeDiscount = (await welcomeOffer()) ? 'active' : 'off';
    // Shopify is as load-bearing as Postgres here — checkout prices every
    // cart against the Admin API — and its credential expires daily on this
    // app. A readiness check that says 'ok' while that is dead is the check
    // that let a day-long checkout outage go unnoticed.
    let shopify = shopifyOff() ? 'off' : 'ok';
    if (!shopifyOff()) try {
      const r = await fetch(
        `https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/shop.json?fields=id`,
        { headers: { 'X-Shopify-Access-Token': await adminToken() } }
      );
      if (!r.ok) shopify = r.status === 401 ? 'unauthorised' : `error ${r.status}`;
    } catch {
      shopify = 'unreachable';
    }
    // Keys Razorpay refuses mean nobody can pay. 'unreachable' is only reported:
    // that may be one slow answer.
    const money = await paymentStatus();
    const ok = ['ok', 'off'].includes(shopify) && money.payments !== 'refused';
    const body = { status: ok ? 'ok' : 'degraded', db: 'ok', shopify, ...money, auth: tokenStatus(), welcomeDiscount, stock: await ownStock() ? 'ours' : 'shopify', signIn: signInStatus(), google: await googleStatus(), backup: await backupStatus() };
    // SHOPIFY_OFF is set but was not followed, and this is why.
    if (shopifyNeededFor().length) body.shopifyNeededFor = shopifyNeededFor();
    res.status(ok ? 200 : 503).json(body);
  } catch (err) {
    console.error('Readiness check failed:', err.message);
    res.status(503).json({ status: 'degraded', db: 'unreachable' });
  }
});

// Central error handler — never leak internals to clients
app.use((err, _req, res, _next) => {
  if (err.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'Origin not allowed' });
  }
  console.error('Unhandled error:', err);
  notifySlackError('Unhandled error', err).catch(() => {});
  res.status(500).json({ error: 'Something went wrong' });
});

// Ensure tables exist before accepting traffic
initDB()
  .then(forgetCopies)
  .then(decideShopify)
  .then(() => {
    if (!shopifyOff() && missingShopify.length) {
      console.error(`Missing required environment variables: ${missingShopify.join(', ')}. Shopify is still needed for: ${shopifyNeededFor().join(', ')}`);
      process.exit(1);
    }
    const server = app.listen(PORT, () => console.log(`MORBEI server running on port ${PORT}`));

    // Prove the mail path before a customer needs it. Non-blocking: a store
    // that cannot send email should still take orders, but it should say so
    // loudly rather than discovering it one failed confirmation at a time.
    verifyMail().then((err) => {
      if (!err) return console.log(`Mail ready (${mailTarget})`);
      console.error(`Mail unusable (${mailTarget}): ${err.message}`);
      notifySlackError(`Mail unusable at boot (${mailTarget})`, err).catch(() => {});
    });
    // Safety net below the webhook: recovers orders where money was captured
    // but fulfilment never completed. Runs shortly after boot, then hourly.
    startReconciler();
    checkGoogle(); // does nothing until the GOOGLE_ variables are set
    startCatalogueSync(); // does nothing unless SERVER_CATALOGUE is on
    startOldPhotos();
    startBackups(); // does nothing until the BACKUP_ variables are set

    // A redeploy in the middle of a newsletter send kills the sender; carry
    // on from the delivery log, which knows exactly who is still waiting.
    resumeInterruptedSends().catch((err) =>
      console.error('Newsletter resume check failed:', err.message));

    // Every redeploy sends SIGTERM. Without a handler the process dies
    // instantly, killing whatever was in flight — including a /verify that has
    // taken the customer's money and is partway through creating the Shopify
    // order. The reconciler would eventually recover that, but finishing the
    // request is better than recovering from it.
    let shuttingDown = false;
    const shutdown = (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`${signal} received — draining in-flight requests`);

      server.close(() => {
        pool.end()
          .catch((err) => console.error('Error closing Postgres pool:', err.message))
          .finally(() => process.exit(0));
      });

      // A wedged connection must not hold the deploy open until the platform
      // SIGKILLs us; give real work a window, then go.
      setTimeout(() => {
        console.error('Shutdown timed out — exiting with requests still open');
        process.exit(1);
      }, 15000).unref();
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  })
  .catch((err) => {
    console.error('Database init failed:', err);
    process.exit(1);
  });
