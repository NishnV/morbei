import { pool } from '../db/pg.js';

/**
 * Stock and order numbers kept here, in place of Shopify's.
 *
 * SHIPPED DARK. Until somebody presses the switch in the PRODUCTS tab (see
 * services/stock-switch.js) Shopify counts the stock and numbers the orders,
 * and none of this is used.
 *
 * The switch is a row in the database and not an environment variable: a
 * deploy runs two servers side by side for a while, and two servers that
 * disagree about who is counting would sell the same piece twice.
 *
 * Everything that sells, returns or edits stock takes the shop-mode lock
 * first (lockMode), then the sizes in order of id. That order is what keeps
 * two of them from waiting for each other.
 *
 * A piece being paid for is not taken off the stock number. It is set aside
 * in stock_holds, which runs out by itself, and comes off once it is paid.
 */

/** How long a piece is set aside. The payment window closes when it ends. */
export const HOLD_MINUTES = 15;
// A payment made in the last seconds still has to reach us.
const GRACE_MINUTES = 2;

/* ── Which of the two is in charge ── */

/** Whether stock and orders are ours. For decisions that change nothing. */
export async function ownStock(db = pool) {
    const { rows } = await db.query('SELECT own_stock FROM shop_mode');
    return rows[0]?.own_stock === true;
}

/** The same, and it stays the answer until this transaction ends. */
export async function lockMode(db) {
    await db.query("SELECT pg_advisory_xact_lock_shared(hashtext('shop-mode'))");
    return ownStock(db);
}

/** For the switch alone: waits for everything under way, and holds up the rest. */
export const lockForSwitch = (db) => db.query("SELECT pg_advisory_xact_lock(hashtext('shop-mode'))");

/* ── Names for things ── */

// Shopify's ids stay on what came from there, because past orders, bags and
// wishlists refer to them. What is made here gets one of the same shape.
export const productKey = (p) => p.shopify_id || `gid://morbei/Product/${p.id}`;
export const variantKey = (v) => v.shopify_id || `gid://morbei/ProductVariant/${v.id}`;
/** Replacement orders were once written down with the bare number. */
export const isShopifyKey = (key) => /^(gid:\/\/shopify\/ProductVariant\/)?\d+$/.test(String(key));

export const optionsOf = (v) => {
    const options = [['Size', v.size], ['Color', v.color]].filter(([, value]) => value).map(([name, value]) => ({ name, value }));
    return options.length ? options : [{ name: 'Title', value: 'Default Title' }];
};

const parse = (json) => { try { return JSON.parse(json || '[]'); } catch { return []; } };

const COLUMNS = `v.*, p.title, p.status AS product_status,
    (SELECT COALESCE(CASE WHEN i.sizes_made THEN i.url END, i.source_url, i.url)
       FROM product_images i WHERE i.product_id = p.id ORDER BY i.position, i.id LIMIT 1) AS image`;

/** The sizes behind these keys, as a map. `lock` keeps them still until the transaction ends. */
async function findVariants(db, keys, lock = false) {
    const ours = [];
    const theirs = [];
    for (const key of keys.map(String)) {
        const own = key.match(/^gid:\/\/morbei\/ProductVariant\/(\d{1,9})$/);
        if (own) ours.push(Number(own[1]));
        else if (isShopifyKey(key)) theirs.push(`gid://shopify/ProductVariant/${key.split('/').pop()}`);
    }
    const { rows } = await db.query(
        `SELECT ${COLUMNS} FROM product_variants v JOIN products p ON p.id = v.product_id
          WHERE (v.id = ANY($1) AND v.shopify_id IS NULL) OR v.shopify_id = ANY($2) ORDER BY v.id${lock ? ' FOR UPDATE OF v' : ''}`,
        [ours, theirs]
    );
    const found = new Map(rows.map((v) => [variantKey(v), v]));
    return { get: (key) => found.get(/^\d+$/.test(key) ? `gid://shopify/ProductVariant/${key}` : String(key)), rows };
}

/** Pieces set aside, by size, leaving out this customer's own. */
async function heldBy(db, ids, exceptUser = 0) {
    const { rows } = await db.query(
        `SELECT variant_id, sum(quantity)::int AS n FROM stock_holds
          WHERE variant_id = ANY($1) AND expires_at > clock_timestamp() AND user_id <> $2 GROUP BY variant_id`,
        [ids, exceptUser]
    );
    return new Map(rows.map((r) => [r.variant_id, r.n]));
}

const wantedOf = (lines) => {
    const wanted = new Map();
    for (const l of lines) wanted.set(String(l.variantId), (wanted.get(String(l.variantId)) || 0) + (Number(l.quantity) || 1));
    return wanted;
};

/* ── Changing a stock number ── */

/** The only way a stock number changes, so that the history is always complete. */
export async function changeStock(db, variantId, change, reason, { orderId = null, returnId = null } = {}) {
    if (!change) return;
    const { rows } = await db.query('UPDATE product_variants SET stock = stock + $2 WHERE id = $1 RETURNING stock', [variantId, change]);
    if (!rows.length) return;
    await db.query(
        'INSERT INTO stock_moves (variant_id, change, stock_after, reason, order_id, return_id) VALUES ($1,$2,$3,$4,$5,$6)',
        [variantId, change, rows[0].stock, reason, orderId, returnId]
    );
}

/* ── Selling ── */

/**
 * What a bag costs and whether it can be had, from our own tables. Only the
 * size and the quantity are taken from the browser.
 *
 * In a transaction with `lock`, the answer stays true until it ends, and
 * holdStock can act on it.
 */
export async function checkBag(db, lines, { userId = 0, lock = false } = {}) {
    const found = await findVariants(db, lines.map((l) => l.variantId), lock);
    const held = await heldBy(db, found.rows.map((v) => v.id), userId);
    const wanted = wantedOf(lines);
    return lines.map((line) => {
        const v = found.get(String(line.variantId));
        if (!v || v.product_status !== 'active') {
            return { inStock: false, remaining: 0, waiting: false, priced: { variantId: line.variantId, title: v?.title || line.title, quantity: line.quantity, price: 0 } };
        }
        const aside = held.get(v.id) || 0;
        const remaining = Math.max(0, v.stock - aside);
        const inStock = v.oversell || remaining >= wanted.get(String(line.variantId));
        return {
            inStock,
            remaining,
            // There are enough, but someone is paying for them right now.
            waiting: !inStock && v.stock >= wanted.get(String(line.variantId)),
            id: v.id,
            priced: {
                variantId: variantKey(v),
                title: v.title,
                quantity: line.quantity,
                price: Number(v.price_paise) / 100,
                image: v.image,
                selectedOptions: optionsOf(v),
            },
        };
    });
}

/** Set a checked bag aside. Whatever this customer had set aside before is let go. */
export async function holdStock(db, orderId, userId, checked) {
    await db.query('DELETE FROM stock_holds WHERE user_id = $1', [userId]);
    const total = new Map();
    for (const c of checked) total.set(c.id, (total.get(c.id) || 0) + c.priced.quantity);
    await db.query(
        `INSERT INTO stock_holds (order_id, variant_id, user_id, quantity, expires_at)
         SELECT $1, v, $2, q, clock_timestamp() + make_interval(mins => $5::int) FROM unnest($3::int[], $4::int[]) AS t(v, q)`,
        [orderId, userId, [...total.keys()], [...total.values()], HOLD_MINUTES + GRACE_MINUTES]
    );
}

export const releaseHold = (orderId, db = pool) => db.query('DELETE FROM stock_holds WHERE order_id = $1', [orderId]);

/** Holds that have run out already count for nothing. This only clears them away. */
export const clearOldHolds = () => pool.query("DELETE FROM stock_holds WHERE expires_at < now() - interval '1 hour'");

/**
 * Take a paid order's pieces off the stock. `short` is what was not there to
 * take: someone who pays after their hold ran out may find it sold.
 * `changes` is for a caller who has to tell Shopify too.
 */
export async function takeStock(db, order) {
    const lines = parse(order.items);
    const wanted = wantedOf(lines);
    const found = await findVariants(db, [...wanted.keys()], true);
    const held = await heldBy(db, found.rows.map((v) => v.id), order.user_id);
    const short = [];
    const changes = [];
    for (const [key, quantity] of wanted) {
        const v = found.get(key);
        const free = !v ? 0 : v.oversell ? quantity : Math.max(0, v.stock - (held.get(v.id) || 0));
        const taken = Math.min(quantity, free);
        if (v && taken) {
            await changeStock(db, v.id, -taken, 'sold', { orderId: order.id });
            changes.push({ shopifyId: v.shopify_id, change: -taken });
        }
        if (taken < quantity) {
            const line = lines.find((l) => String(l.variantId) === key);
            const options = (line.selectedOptions || []).map((o) => o.value).filter((x) => x && x !== 'Default Title').join(' / ');
            short.push(`${line.title}${options ? ` (${options})` : ''} × ${quantity - taken}`);
        }
    }
    await releaseHold(order.id, db);
    return { short, changes };
}

/** The next order number, or null while Shopify still gives them out. */
export async function nextOrderNumber(db = pool) {
    const { rows } = await db.query('UPDATE shop_mode SET last_order_number = last_order_number + 1 RETURNING last_order_number');
    return rows.length ? Number(rows[0].last_order_number) : null;
}

/* ── Putting back ── */

/**
 * A cancelled order's pieces, back on the shelf: exactly as many as were
 * taken. One sold through Shopify was counted there, all of it.
 *
 * Returns what changed, for a caller who has to tell Shopify too.
 */
export async function putBackOrder(db, order) {
    const back = [];
    if (order.shopify_order_id) {
        const wanted = wantedOf(parse(order.items));
        const found = await findVariants(db, [...wanted.keys()], true);
        for (const [key, quantity] of wanted) if (found.get(key)) back.push({ v: found.get(key), quantity });
    } else {
        const { rows } = await db.query(
            `SELECT v.id, v.shopify_id, m.taken FROM product_variants v
               JOIN (SELECT variant_id, -sum(change)::int AS taken FROM stock_moves WHERE order_id = $1 GROUP BY variant_id) m ON m.variant_id = v.id
              WHERE m.taken > 0 ORDER BY v.id FOR UPDATE OF v`, [order.id]
        );
        for (const v of rows) back.push({ v, quantity: v.taken });
    }
    for (const { v, quantity } of back) await changeStock(db, v.id, quantity, 'cancelled', { orderId: order.id });
    await releaseHold(order.id, db);
    return back.map(({ v, quantity }) => ({ shopifyId: v.shopify_id, change: quantity }));
}

/** A returned piece, back on the shelf, once. Null when the size no longer exists. */
export async function putBackReturn(db, row, quantity) {
    const once = await db.query('UPDATE returns SET restocked_at = now() WHERE id = $1 AND restocked_at IS NULL', [row.id]);
    if (!once.rowCount) return [];
    const v = (await findVariants(db, [row.variant_id], true)).rows[0];
    if (!v) return null;
    await changeStock(db, v.id, quantity, 'returned', { returnId: row.id });
    return [{ shopifyId: v.shopify_id, change: quantity }];
}

/* ── Sizes ── */

/** Every size of the same piece in the same colour, with what is free of each. */
async function sizeRun(db, key, lock = false) {
    const v = (await findVariants(db, [key])).rows[0];
    if (!v?.size) return null;
    const { rows } = await db.query(
        `SELECT ${COLUMNS} FROM product_variants v JOIN products p ON p.id = v.product_id
          WHERE v.product_id = $1 AND v.color = $2 AND v.size <> '' ORDER BY ${lock ? 'v.id FOR UPDATE OF v' : 'v.position, v.id'}`,
        [v.product_id, v.color]
    );
    const held = await heldBy(db, rows.map((r) => r.id));
    return rows.map((r) => ({ ...r, free: r.oversell || r.stock - (held.get(r.id) || 0) > 0 }));
}

/** For the returns form. The same answer sizeOptionsForVariant gives from Shopify. */
export async function sizesFor(key) {
    const run = await sizeRun(pool, key);
    return run?.length ? run.map((v) => ({ size: v.size, available: v.free })) : null;
}

/** The size to send for an exchange, kept still until the transaction ends. */
export async function sizeToSend(db, key, wantedSize) {
    const run = await sizeRun(db, key, true);
    if (!run) return { error: 'Could not find the original product.' };
    const same = (a, b) => a.trim().toUpperCase() === String(b).trim().toUpperCase();
    const v = run.find((r) => same(r.size, wantedSize));
    if (!v) return { error: `${run[0].title} is not available in ${wantedSize}.` };
    if (!v.free) return { error: `${v.title} is out of stock in ${wantedSize}.` };
    return { variant: v };
}

/* ── The parcel ── */

/**
 * How far an order has got: what was written down here, over what Shopify
 * says about it (null when it was not asked, or does not have the order).
 */
export const parcelOf = (o, theirs = null) => ({
    fulfillmentStatus: o.shipped_at || o.delivered_at ? 'fulfilled' : theirs?.fulfillmentStatus || null,
    shipmentStatus: o.delivered_at ? 'delivered' : theirs?.shipmentStatus || null,
    trackingNumber: o.tracking_number || theirs?.trackingNumber || null,
    trackingCompany: o.tracking_company || theirs?.trackingCompany || null,
    trackingUrl: o.tracking_url || theirs?.trackingUrl || null,
});

/* ── History, for the dashboard ── */

export async function stockHistory(productId) {
    const { rows } = await pool.query(
        `SELECT m.change, m.stock_after AS "after", m.reason, m.created_at AS "at", v.size, v.color,
                COALESCE(o.shopify_order_number, r.shopify_order_number)::int AS "orderNumber"
           FROM stock_moves m JOIN product_variants v ON v.id = m.variant_id
           LEFT JOIN orders o ON o.id = m.order_id LEFT JOIN returns r ON r.id = m.return_id
          WHERE v.product_id = $1 ORDER BY m.id DESC LIMIT 100`, [productId]
    );
    return rows;
}
