import { pool } from '../db/pg.js';
import { shopifyHasAccounts } from './account-mode.js';
import { notifySlackError, notifySlackNotice } from './slack.js';

/**
 * SHOPIFY_OFF=true: run without Shopify, as if it had been cancelled.
 *
 * Decided once, at boot, and only if everything it kept is kept here by then.
 * If something is not, the variable is ignored, the shop carries on with
 * Shopify, and /api/health/ready and Slack say what is missing.
 *
 * While it is off:
 *   - every request to Shopify is refused before it leaves (refuseShopify),
 *     and reported the first time, because whatever asked is something that
 *     would break once Shopify is really gone;
 *   - its stock and prices are no longer kept the same as ours, so stock
 *     cannot be given back until the variable is removed;
 *   - the browser is told, in the answer to /api/catalogue, to stop falling
 *     back to it (src/lib/shopify.js);
 *   - the server starts without the SHOPIFY_ variables.
 *
 * Unsetting it puts all of that back, and the next round of shopify-mirror.js
 * brings Shopify's stock and prices up to date.
 */
export const wantedOff = process.env.SHOPIFY_OFF === 'true';

let off = false;
let missing = [];

export const shopifyOff = () => off;

/** What still stands in the way, in the words of the dashboard. For /api/health/ready. */
export const shopifyNeededFor = () => missing;

const CHECKS = [
    ['products (SERVER_CATALOGUE)', () => process.env.SERVER_CATALOGUE === 'true'],
    ['stock and orders (PRODUCTS tab)', 'SELECT 1 FROM shop_mode WHERE own_stock'],
    ['product photos (PRODUCTS tab)', `SELECT 1 WHERE NOT EXISTS (
        SELECT 1 FROM product_images WHERE source_url LIKE '%cdn.shopify.com%' AND (url IS NULL OR NOT sizes_made))`],
    ['homepage photos (PHOTOS tab)', 'SELECT 1 FROM site_photos LIMIT 1'],
    ['the copy of the customers (CUSTOMERS tab)', 'SELECT 1 FROM customer_copies LIMIT 1'],
    ['sign-in (SERVER_LOGIN_CODE)', () => !shopifyHasAccounts()],
];

/** Run once at boot, after the tables exist and before anybody is answered. */
export async function decideShopify() {
    if (!wantedOff) return;
    const found = await Promise.all(CHECKS.map(async ([name, check]) => {
        const done = typeof check === 'string' ? (await pool.query(check)).rowCount > 0 : check();
        return done ? null : name;
    }));
    missing = found.filter(Boolean);
    off = missing.length === 0;
    if (off) {
        console.log('Running without Shopify (SHOPIFY_OFF).');
        return;
    }
    const text = `SHOPIFY_OFF is set, but Shopify is still needed for: ${missing.join(', ')}. The shop carries on with Shopify.`;
    console.warn(text);
    notifySlackNotice(text).catch(() => {});
}

const reported = new Set();

/**
 * The door every request to Shopify goes through.
 *
 * @param {string} what names the request. Never anything about a customer: it goes to Slack.
 */
export function refuseShopify(what) {
    if (!off) return;
    const err = new Error(`Shopify is switched off, so it was not asked (${what})`);
    err.shopifyOff = true;
    if (!reported.has(what)) {
        reported.add(what);
        console.error(err.message);
        notifySlackError('Something still tried to use Shopify, which is switched off. The shop needs a fix here before Shopify is cancelled', err).catch(() => {});
    }
    throw err;
}
