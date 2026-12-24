import { all, pool, run } from '../db/pg.js';
import { readStock, setStock, setPrices } from './shopify-admin.js';
import { notifySlackError, notifySlackNotice } from './slack.js';
import { ownStock } from './stock.js';

/**
 * Shopify's stock and prices, kept the same as ours.
 *
 * Nothing in the shop reads them once ours are in charge. They are kept
 * right so that switching back is safe on any day, and so that somebody who
 * goes on editing stock in Shopify out of habit is noticed.
 */

const rupees = (paise) => (paise == null ? null : (Number(paise) / 100).toFixed(2));
const oursOf = (v) => [v.stock, rupees(v.price_paise), rupees(v.compare_at_paise)];
const theirsOf = (s) => [s.stock, Number(s.price).toFixed(2), Number(s.compareAt) ? Number(s.compareAt).toFixed(2) : null];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const last = { at: null, error: null, missing: [] };
/** How the last round went, for the dashboard. */
export const mirrorStatus = () => ({ ...last });

/**
 * One round. Throws when Shopify cannot be read or will not take a change.
 *
 * @param {object} db a transaction, when the numbers must not move meanwhile
 * @returns {Promise<number>} how many sizes had to be put right
 */
export async function mirrorToShopify(db = pool) {
    try {
        const theirs = await readStock();
        const { rows } = await db.query(
            `SELECT v.*, p.title FROM product_variants v JOIN products p ON p.id = v.product_id
              WHERE v.shopify_id IS NOT NULL ORDER BY v.id`
        );
        const wrong = [];
        const touched = [];
        for (const v of rows) {
            const size = theirs.get(v.shopify_id);
            if (!size) continue;
            const [ours, now] = [oursOf(v), theirsOf(size)];
            if (same(ours, now)) {
                if (!same(v.shopify_seen, ours)) await db.query('UPDATE product_variants SET shopify_seen = $2 WHERE id = $1', [v.id, JSON.stringify(ours)]);
                continue;
            }
            wrong.push({ v, size, ours });
            // Neither what we want nor what we last left there: somebody else's.
            const changed = [0, 1, 2].filter((i) => v.shopify_seen && now[i] !== ours[i] && now[i] !== v.shopify_seen[i]);
            if (changed.length) touched.push({ v, ours, now, changed });
        }
        last.missing = rows.filter((v) => !theirs.has(v.shopify_id)).map((v) => `${v.title} ${v.size}`);

        await setStock(wrong.filter((w) => w.size.stock !== w.ours[0]).map((w) => ({ size: w.size, stock: w.ours[0] })));
        await setPrices(wrong.filter((w) => !same(theirsOf(w.size).slice(1), w.ours.slice(1)))
            .map((w) => ({ size: w.size, price: w.ours[1], compareAt: w.ours[2] })));
        for (const w of wrong) await db.query('UPDATE product_variants SET shopify_seen = $2 WHERE id = $1', [w.v.id, JSON.stringify(w.ours)]);

        if (touched.length) {
            const list = touched.map(({ v, ours, now, changed }) => {
                const said = changed.map((i) => `${['stock', 'price', 'old price'][i]} ${now[i] ?? 'removed'} (it is ${ours[i] ?? 'none'})`).join(', ');
                return `${v.title} ${v.size}: ${said}`;
            });
            notifySlackNotice(
                `Somebody changed stock or prices in Shopify, where they are no longer used. They have been put back. `
                + `Please make the change in the dashboard, PRODUCTS tab, instead.\n${list.join('\n')}`
            ).catch(() => {});
        }
        Object.assign(last, { at: new Date(), error: null });
        return wrong.length;
    } catch (err) {
        last.error = err.message;
        throw err;
    }
}

/**
 * Pieces came back on an order that was sold here, after a switch back to
 * Shopify. Its number is the one in use, so it has to be raised there.
 */
export async function tellShopify(changes) {
    const real = (changes || []).filter((c) => c.shopifyId && c.change);
    if (!real.length || await ownStock()) return;
    try {
        const theirs = await readStock();
        await setStock(real.filter((c) => theirs.has(c.shopifyId)).map((c) => {
            const size = theirs.get(c.shopifyId);
            return { size, stock: size.stock + c.change };
        }));
    } catch (err) {
        console.error('Shopify was not told about returned stock:', err.message);
        const names = await all('SELECT p.title, v.size FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.shopify_id = ANY($1)',
            [real.map((c) => c.shopifyId)]).catch(() => []);
        notifySlackError(`Put this back in stock in Shopify by hand: ${names.map((n) => `${n.title} ${n.size}`).join(', ')}`, err).catch(() => {});
    }
}

/** Forget what Shopify was last told, so that a first round blames nobody. */
export const forgetSeen = (db = { query: run }) => db.query('UPDATE product_variants SET shopify_seen = NULL WHERE shopify_seen IS NOT NULL');
