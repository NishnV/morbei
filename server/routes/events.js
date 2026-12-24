import { Router } from 'express';
import { run, all } from '../db/pg.js';
import { variantKey } from '../services/stock.js';

const router = Router();

/**
 * Funnel events, recorded first-party.
 *
 * Unauthenticated by necessity — the whole point is to measure people who
 * have not signed in. That makes it the one write endpoint a stranger can
 * reach, so it is deliberately narrow: a fixed list of event names, every
 * string truncated, no free text stored, and nothing here can affect an
 * order. The worst a flood achieves is noise in a chart.
 */

// Meta's standard event names, which are also the funnel we report on.
// Anything else is dropped rather than stored, so a typo in a future caller
// shows up as a missing number instead of a new row nobody queries.
const ALLOWED = new Set(['PageView', 'ViewContent', 'AddToCart', 'InitiateCheckout', 'Purchase']);

const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);

router.post('/', async (req, res) => {
    // Answer before writing. This is called from sendBeacon during page
    // unload; the browser does not wait for the response and the shopper
    // must never wait for analytics.
    res.status(204).end();

    try {
        const { event, path, visitorId, sessionId, value, currency, productHandle, eventId } = req.body || {};
        if (!ALLOWED.has(event)) return;

        await run(
            `INSERT INTO site_events
               (event, path, visitor_id, session_id, product_handle, value_rupees, currency, event_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
                event,
                str(path, 200),
                str(visitorId, 64),
                str(sessionId, 64),
                str(productHandle, 120),
                Number.isFinite(value) && value >= 0 && value < 10_000_000 ? value : null,
                str(currency, 8),
                str(eventId, 80),
            ]
        );
    } catch (err) {
        // Never alerts. A dropped analytics row is not worth waking anyone.
        console.error('site_events insert failed:', err.message);
    }
});

/**
 * The overview, aggregated. Sales come from the orders table rather than
 * from site_events: a paid order is a fact, while a Purchase beacon is a
 * request that may never have been sent.
 *
 * Days are the shop's days, midnight to midnight in India, today included.
 * One day means the last 24 hours.
 */
export async function funnelSummary(days = 7) {
    const n = Number(days);
    const since = n === 1 ? "now() - interval '1 day'"
        : `(date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') - interval '${n - 1} days') AT TIME ZONE 'Asia/Kolkata'`;
    const day = (column) => `to_char(${column} AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')`;

    const [events, tracking, orders, daily, products, sizes] = await Promise.all([
        all(`SELECT event,
                    COUNT(*)::int                      AS events,
                    COUNT(DISTINCT session_id)::int    AS sessions,
                    COUNT(DISTINCT visitor_id)::int    AS visitors
             FROM site_events
             WHERE created_at > ${since}
             GROUP BY event`),
        // Visits have only been counted since this day. Orders from before it
        // must not be divided by visits that were never recorded.
        all('SELECT min(created_at) AS first FROM site_events'),
        // razorpay_payment_id, not status: payment is captured before
        // fulfilment runs, and a fulfilment that failed sets status back to
        // 'pending'. Those are real purchases and must not vanish from the
        // conversion rate.
        all(`SELECT o.total_amount, o.items, o.status, o.created_at, ${day('o.created_at')} AS day,
                    COALESCE((SELECT SUM(r.refund_amount_paise) FROM returns r
                               WHERE r.order_id = o.id AND r.status = 'refunded'), 0) AS refunded
             FROM orders o
             WHERE o.created_at > ${since} AND o.razorpay_payment_id IS NOT NULL
               AND o.is_test = false
               -- A free replacement carries the parent's payment id so the
               -- returns lookup can find it. It is not a second sale.
               AND o.replacement_for_order_id IS NULL`),
        all(`SELECT ${day('created_at')} AS day,
                    COUNT(DISTINCT session_id)::int     AS sessions,
                    COUNT(*) FILTER (WHERE event = 'ViewContent')::int      AS view_content,
                    COUNT(*) FILTER (WHERE event = 'AddToCart')::int        AS add_to_cart,
                    COUNT(*) FILTER (WHERE event = 'InitiateCheckout')::int AS initiate_checkout
             FROM site_events
             WHERE created_at > ${since}
             GROUP BY 1 ORDER BY 1`),
        // Which products pull interest, and which of them convert it. A
        // product with many views and no adds is a different problem from one
        // nobody opens: the first is the page or the price, the second is the
        // photograph or where it sits in the grid.
        all(`SELECT product_handle,
                    COUNT(*) FILTER (WHERE event = 'ViewContent')::int                   AS views,
                    COUNT(DISTINCT session_id) FILTER (WHERE event = 'ViewContent')::int AS view_sessions,
                    COUNT(*) FILTER (WHERE event = 'AddToCart')::int                     AS adds
             FROM site_events
             WHERE created_at > ${since} AND product_handle IS NOT NULL
             GROUP BY product_handle
             HAVING COUNT(*) FILTER (WHERE event = 'ViewContent') > 0
                 OR COUNT(*) FILTER (WHERE event = 'AddToCart') > 0
             ORDER BY views DESC, adds DESC
             LIMIT 25`),
        all('SELECT v.id, v.shopify_id, p.handle, p.title FROM product_variants v JOIN products p ON p.id = v.product_id'),
    ]);

    const by = Object.fromEntries(events.map((r) => [r.event, r]));
    const sessions = Math.max(...events.map((r) => r.sessions), 0);
    const visitors = Math.max(...events.map((r) => r.visitors), 0);
    const pct = (part, whole) => (whole > 0 ? +((part / whole) * 100).toFixed(2) : 0);

    // A cancelled order gave its money back, so it is not a sale.
    const kept = orders.filter((o) => o.status !== 'cancelled');
    const net = (o) => Number(o.total_amount) - Number(o.refunded);
    const sum = (list, of) => list.reduce((total, o) => total + of(o), 0);
    const purchases = kept.length;
    const revenuePaise = sum(kept, net);

    const first = tracking[0]?.first;
    const tracked = first ? kept.filter((o) => new Date(o.created_at) >= new Date(first)).length : 0;

    const productOf = new Map(sizes.map((v) => [variantKey(v), v]));
    const sold = new Map();
    for (const o of kept) {
        let items = [];
        try { items = JSON.parse(o.items || '[]'); } catch { /* best effort */ }
        for (const i of items) {
            const handle = productOf.get(String(i.variantId))?.handle;
            if (handle) sold.set(handle, (sold.get(handle) || 0) + (Number(i.quantity) || 1));
        }
    }
    const titles = new Map(sizes.map((v) => [v.handle, v.title]));

    // Every day, the quiet ones too: a chart that leaves them out shows a
    // steadier shop than there is.
    const visits = new Map(daily.map((d) => [d.day, d]));
    const shopDay = (at) => new Date(at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const everyDay = [];
    for (let back = n - 1; back >= 0; back -= 1) {
        const key = shopDay(Date.now() - back * 86400000);
        const placed = kept.filter((o) => o.day === key);
        if (!placed.length && (!first || key < shopDay(first))) continue;
        everyDay.push({
            sessions: 0, view_content: 0, add_to_cart: 0, initiate_checkout: 0,
            ...visits.get(key), day: key, orders: placed.length, salesRupees: Math.round(sum(placed, net) / 100),
        });
    }

    return {
        days: n,
        sessions,
        visitors,
        viewContentSessions: by.ViewContent?.sessions || 0,
        addToCartSessions: by.AddToCart?.sessions || 0,
        initiateCheckoutSessions: by.InitiateCheckout?.sessions || 0,
        purchases,
        // How many Purchase beacons reached us. The same track() call feeds
        // Meta, so fewer of these than orders placed means sales the ads
        // were never told about.
        purchaseEvents: by.Purchase?.events || 0,
        placed: orders.length,
        cancelled: orders.length - purchases,
        // What was kept: cancelled orders left out, refunds taken off.
        revenueRupees: Math.round(revenuePaise / 100),
        refundedRupees: Math.round(sum(kept, (o) => Number(o.refunded)) / 100),
        averageRupees: purchases ? Math.round(sum(kept, (o) => Number(o.total_amount)) / purchases / 100) : 0,
        // Only when the period asked for reaches back further than the counting.
        visitsSince: first && Date.now() - new Date(first) < (n - 1) * 86400000 ? shopDay(first) : null,
        // Sessions, not visitors: the usual e-commerce convention, and the one
        // the step-to-step rates below are consistent with.
        purchaseConversionRate: pct(tracked, sessions),
        stepConversion: {
            sessionToProduct: pct(by.ViewContent?.sessions || 0, sessions),
            productToCart: pct(by.AddToCart?.sessions || 0, by.ViewContent?.sessions || 0),
            cartToCheckout: pct(by.InitiateCheckout?.sessions || 0, by.AddToCart?.sessions || 0),
            checkoutToPurchase: pct(tracked, by.InitiateCheckout?.sessions || 0),
        },
        daily: everyDay,
        products: products.map((p) => ({
            handle: p.product_handle,
            title: titles.get(p.product_handle) || null,
            views: p.views,
            viewSessions: p.view_sessions,
            adds: p.adds,
            addRate: pct(p.adds, p.views),
            sold: sold.get(p.product_handle) || 0,
        })),
    };
}

export default router;
