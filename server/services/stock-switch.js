import { all, get, pool, withTransaction } from '../db/pg.js';
import { catalogueEnabled, copyFromShopify, forgetServed, KeptHere, syncSoon } from './catalogue.js';
import { grantedScopes, latestOrderNumber, listOrdersTracking, readStock, setPrices, setStock } from './shopify-admin.js';
import { forgetSeen, mirrorStatus, mirrorToShopify } from './shopify-mirror.js';
import { notifySlackNotice } from './slack.js';
import { shopifyOff } from './shopify-switch.js';
import { lockForSwitch, ownStock } from './stock.js';

/**
 * Moving stock and orders from Shopify to here, and back.
 *
 * Both directions do the slow, doubtful work first and flip last, inside one
 * transaction that nothing can sell during. If anything is wrong, nothing
 * has changed.
 */

class Refused extends Error {}
const refuse = (message) => { throw new Refused(message); };

const answer = async (work) => {
    try {
        return await work();
    } catch (err) {
        if (err instanceof Refused) return { error: err.message };
        if (err instanceof KeptHere) return { error: 'Stock and orders are already kept here.' };
        console.error('stock switch failed:', err.message);
        return { error: `Nothing was changed. Shopify or the database did not answer as expected: ${err.message}` };
    }
};

const NEEDED = {
    write_inventory: 'change stock',
    write_products: 'change prices',
    read_orders: 'read orders',
};

/** For the dashboard: who is in charge, and what would stop a change. */
export async function switchStatus() {
    const own = await ownStock();
    const row = await get('SELECT changed_at FROM shop_mode');
    return { own, since: own ? row.changed_at : null, mirror: own ? mirrorStatus() : null, shopifyOff: shopifyOff() };
}

/** Something under way that was started under one system and must end under it. */
async function refuseIfBusy(db) {
    const one = async (sql) => (await db.query(sql)).rows[0]?.n;
    if (await one("SELECT count(*)::int AS n FROM orders WHERE status = 'processing'")) {
        refuse('An order is being made this moment. Try again in a minute.');
    }
    const cancelling = await one("SELECT max(COALESCE(shopify_order_number, id))::int AS n FROM orders WHERE cancel_claimed_at IS NOT NULL AND status <> 'cancelled'");
    if (cancelling) refuse(`Order #${cancelling} is being cancelled. Try again when that has finished.`);
    if (await one(
        `SELECT count(*)::int AS n FROM returns
          WHERE status = 'received' AND GREATEST(refund_claimed_at, exchange_claimed_at) > now() - interval '10 minutes'`
    )) refuse('A refund or an exchange is being made this moment. Try again in a minute.');
}

/** Write down how old orders were shipped, which so far only Shopify knows. */
async function keepShipping() {
    const waiting = await all('SELECT id, shopify_order_id, created_at FROM orders WHERE shopify_order_id IS NOT NULL AND shipped_at IS NULL');
    if (!waiting.length) return;
    const tracking = await listOrdersTracking(250);
    for (const o of waiting) {
        const t = tracking.get(String(o.shopify_order_id));
        if (t?.fulfillmentStatus !== 'fulfilled') continue;
        await pool.query(
            `UPDATE orders SET shipped_at = $2, tracking_company = $3, tracking_number = $4, tracking_url = $5
              WHERE id = $1 AND shipped_at IS NULL`,
            [o.id, t.shippedAt || o.created_at, t.trackingCompany, t.trackingNumber, t.trackingUrl]
        );
    }
}

export const switchOn = () => answer(async () => {
    if (await ownStock()) refuse('Stock and orders are already kept here.');
    if (!catalogueEnabled()) refuse('The shop has to be showing our own products first (SERVER_CATALOGUE).');

    const granted = await grantedScopes();
    const missing = Object.keys(NEEDED).filter((s) => !granted.includes(s));
    if (missing.length) {
        refuse(`Shopify has not given us permission to ${missing.map((s) => NEEDED[s]).join(' or to ')}. Add ${missing.join(' and ')} to the app in Shopify, then try again.`);
    }

    const copy = await copyFromShopify();
    if (copy.skipped.length) refuse(`Not every product could be copied: ${copy.skipped.join(' ')}`);
    await keepShipping();

    // A rehearsal: one size, the numbers it already has. Whether Shopify lets
    // us write is what a way back depends on, so it is found out now.
    const before = [...(await readStock()).values()];
    if (!before.length) refuse('Shopify returned no sizes.');
    const uncounted = before.filter((s) => !s.tracked || !s.locationId);
    if (uncounted.length) refuse(`Shopify is not counting the stock of ${uncounted.length} size(s). Turn on "track quantity" for every size there, then try again.`);
    await setStock([{ size: before[0], stock: before[0].stock }]);
    await setPrices([{ size: before[0], price: before[0].price, compareAt: before[0].compareAt }]);

    const started = await withTransaction(async (db) => {
        await lockForSwitch(db);
        if (await ownStock(db)) refuse('Stock and orders are already kept here.');
        await refuseIfBusy(db);
        // Shopify hears about a returned piece just after its refund.
        const refunded = await db.query("SELECT 1 FROM returns WHERE status = 'refunded' AND updated_at > now() - interval '1 minute' LIMIT 1");
        if (refunded.rowCount) refuse('A refund was made in the last minute. Try again in a minute.');

        // Nobody can buy from here on, so these are the numbers to start with.
        const theirs = await readStock();
        const ours = (await db.query('SELECT id, shopify_id FROM product_variants WHERE shopify_id IS NOT NULL ORDER BY id FOR UPDATE')).rows;
        const known = new Set(ours.map((v) => v.shopify_id));
        if ([...theirs.keys()].some((id) => !known.has(id))) refuse('A size was added in Shopify just now. Try again.');
        for (const v of ours) {
            const s = theirs.get(v.shopify_id);
            // Gone from Shopify, so nothing of it can be sold.
            await db.query(
                `UPDATE product_variants SET stock = $2, oversell = COALESCE($3, false), price_paise = COALESCE($4, price_paise),
                        compare_at_paise = CASE WHEN $4::bigint IS NULL THEN compare_at_paise ELSE $5 END, shopify_seen = NULL WHERE id = $1`,
                [v.id, s ? s.stock : 0, s?.oversell ?? null, s ? Math.round(Number(s.price) * 100) : null,
                    s && Number(s.compareAt) > Number(s.price) ? Math.round(Number(s.compareAt) * 100) : null]
            );
        }
        await db.query("INSERT INTO stock_moves (variant_id, change, stock_after, reason) SELECT id, 0, stock, 'start' FROM product_variants ORDER BY id");

        const highest = (await db.query(
            `SELECT GREATEST((SELECT max(shopify_order_number) FROM orders), (SELECT max(shopify_order_number) FROM returns),
                             (SELECT max(replacement_order_number) FROM returns), $1::bigint, 1000) AS n`,
            [await latestOrderNumber()]
        )).rows[0].n;
        const { rows } = await db.query(
            `INSERT INTO shop_mode (id, own_stock, last_order_number) VALUES (1, true, $1)
             ON CONFLICT (id) DO UPDATE SET own_stock = true, changed_at = now(),
                last_order_number = GREATEST(shop_mode.last_order_number, EXCLUDED.last_order_number)
             RETURNING last_order_number`, [highest]
        );
        return { nextOrder: Number(rows[0].last_order_number) + 1, sizes: ours.length };
    });

    forgetServed();
    syncSoon();
    notifySlackNotice(
        `Stock and orders are now kept in our own dashboard. The next order is #${started.nextOrder}. `
        + 'Change stock and prices in the PRODUCTS tab from now on, not in Shopify.'
    ).catch(() => {});
    return started;
});

export const switchBack = () => answer(async () => {
    if (!await ownStock()) refuse('Shopify is already keeping the stock and orders.');
    if (shopifyOff()) refuse('Shopify is switched off. Remove SHOPIFY_OFF in Railway and deploy first.');
    // Most of the writing, while the shop is still open.
    await mirrorToShopify();

    const onlyHere = await withTransaction(async (db) => {
        await lockForSwitch(db);
        if (!await ownStock(db)) refuse('Shopify is already keeping the stock and orders.');
        await refuseIfBusy(db);
        await mirrorToShopify(db);
        if (await mirrorToShopify(db)) refuse('Shopify did not keep the stock numbers it was sent. Try again in a minute.');
        await db.query('UPDATE shop_mode SET own_stock = false, changed_at = now()');
        await forgetSeen(db);
        return (await db.query(
            `SELECT DISTINCT p.title FROM products p JOIN product_variants v ON v.product_id = p.id
              WHERE v.shopify_id IS NULL AND p.status = 'active' ORDER BY p.title`
        )).rows.map((p) => p.title);
    });
    const gone = mirrorStatus().missing;

    forgetServed();
    syncSoon();
    notifySlackNotice('Stock and orders are back in Shopify. Change stock and prices there from now on, and ship new orders as before.').catch(() => {});
    return { onlyHere, gone };
});
