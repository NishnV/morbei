import crypto from 'crypto';
import { run } from '../db/pg.js';
import { setMarketingConsentRevoked } from './shopify-admin.js';
import { notifySlackError } from './slack.js';
import { shopifyHasAccounts } from './account-mode.js';

/**
 * Unsubscribe links, shared by the welcome email and every newsletter.
 *
 * They must work from an email client with no session, so the token is an
 * HMAC of the address rather than a stored secret — no lookup table,
 * nothing to leak, and it can't be guessed or enumerated.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function unsubscribeToken(email) {
    return crypto
        .createHmac('sha256', process.env.JWT_SECRET)
        .update(`unsubscribe:${email}`)
        .digest('hex')
        .slice(0, 32);
}

/** Does this token belong to this address? Timing-safe. */
export function validUnsubscribe(email, token) {
    if (!EMAIL_RE.test(email) || !token) return false;
    const a = Buffer.from(String(token));
    const b = Buffer.from(unsubscribeToken(email));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const siteBase = () => (process.env.CLIENT_URL || '').split(',')[0].trim().replace(/\/$/, '');

/** The page a person lands on from the link in the footer. */
export function unsubscribeUrl(email, base = siteBase()) {
    if (!base) return null;
    return `${base}/unsubscribe?email=${encodeURIComponent(email)}&token=${unsubscribeToken(email)}`;
}

/**
 * The address a mail client POSTs to when its own Unsubscribe button is
 * used (RFC 8058). Has to be this server, not the storefront: it is a POST
 * with no page in between, and the storefront is static files.
 */
export function oneClickUrl(email, apiBase) {
    if (!apiBase) return null;
    return `${apiBase.replace(/\/$/, '')}/api/newsletter/unsubscribe?email=${encodeURIComponent(email)}&token=${unsubscribeToken(email)}`;
}

/**
 * Record a withdrawal of consent.
 *
 * An upsert, not an update: an address that subscribed by ticking the box
 * at signup lives only in Shopify, so an UPDATE here matched nothing and the
 * withdrawal rested entirely on a best-effort Shopify call. Now there is
 * always a local row saying when consent was withdrawn, and the newsletter
 * audience checks it whatever Shopify says.
 */
export async function recordUnsubscribe(email) {
    await run(
        `INSERT INTO newsletter (email, source, unsubscribed_at) VALUES ($1, 'unsubscribe', now())
         ON CONFLICT (email) DO UPDATE SET unsubscribed_at = now()
         WHERE newsletter.unsubscribed_at IS NULL`,
        [email]
    );
    // Shopify holds marketing consent for its own tools, so reflect it there
    // too — best-effort, the local record is already written.
    if (!shopifyHasAccounts()) return;
    setMarketingConsentRevoked(email).catch((err) => {
        console.error('Shopify unsubscribe sync failed:', err.message);
        notifySlackError('newsletter unsubscribe → Shopify sync failed', err).catch(() => {});
    });
}
