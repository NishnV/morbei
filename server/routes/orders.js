import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { get, all, run } from '../db/pg.js';
import { getCachedTracking } from '../services/order-tracking.js';
import { notifySlackError } from '../services/slack.js';
import { orderMoney } from '../services/order-money.js';
import { ownStock, parcelOf } from '../services/stock.js';

const router = Router();

function serializeOrder(o) {
    return {
        id: o.id,
        orderNumber: o.shopify_order_number ? Number(o.shopify_order_number) : null,
        status: o.status,
        totalAmount: Number(o.total_amount) / 100,
        discountCode: o.discount_code,
        discountAmount: Number(o.discount_paise || 0) / 100,
        shippingAmount: orderMoney(o).shippingPaise / 100,
        shippingMethod: o.shipping_method,
        estimatedDelivery: o.estimated_delivery,
        shippingAddress: JSON.parse(o.shipping_address || '{}'),
        items: JSON.parse(o.items || '[]'),
        razorpayOrderId: o.razorpay_order_id,
        shopifyOrderId: o.shopify_order_id,
        shiprocketOrderId: o.shiprocket_order_id,
        awb: o.shiprocket_awb,
        refundId: o.refund_id,
        // Free, sent for a return. Not something to cancel for a refund.
        isReplacement: Boolean(o.replacement_for_order_id),
        createdAt: o.created_at,
        deliveredAt: o.delivered_at,
    };
}

// Orders delivered long ago will never change again; skip the lookup entirely.
const TRACKING_MAX_AGE_DAYS = 60;

// Attach how far the parcel has got: what we wrote down, and for orders made
// in Shopify, what it says, for as long as orders are kept there.
async function withTracking(row) {
    const order = serializeOrder(row);
    if (order.status === 'cancelled') return order;
    const known = { ...order, ...parcelOf(row) };
    if (!order.shopifyOrderId || await ownStock()) return known;

    // Already known to have landed — the state cannot change again, and the
    // local column answers the question without an external call.
    if (order.deliveredAt) return known;

    const ageDays = (Date.now() - new Date(order.createdAt).getTime()) / 86400000;
    if (ageDays > TRACKING_MAX_AGE_DAYS) return known;

    const tracking = await getCachedTracking(order.shopifyOrderId);
    if (!tracking) return known;
    const parcel = parcelOf(row, tracking);

    // The first time Shopify reports a delivery, write it down. The returns
    // window is measured from this timestamp and nothing else sets it, so
    // without this the seven days could never start counting.
    if (parcel.shipmentStatus === 'delivered') {
        const deliveredAt = new Date().toISOString();
        run('UPDATE orders SET delivered_at = now() WHERE id = $1 AND delivered_at IS NULL', [order.id])
            .catch(err => console.error(`Could not record delivery for order ${order.id}:`, err.message));
        return { ...order, ...parcel, deliveredAt };
    }

    return { ...order, ...parcel };
}

// List all orders for authenticated user
/**
 * POST /api/orders/lookup — an order number and an email, for a guest.
 *
 * A guest checkout issues a session token, but it lives in the browser that
 * placed the order: a different device, or a cleared cache, and there is no
 * way back to the order at all. This is the same pair the returns flow
 * already asks for, answered with the same tracking the signed-in page shows.
 *
 * Deliberately a POST: an order number and an email in a query string end up
 * in browser history, server logs and any referrer sent to a third party.
 */
router.post('/lookup', async (req, res) => {
    try {
        const raw = String(req.body?.orderNumber ?? '').replace(/[^0-9]/g, '');
        const number = parseInt(raw, 10);
        const email = String(req.body?.email ?? '').trim();
        if (!Number.isFinite(number) || !email) {
            return res.status(400).json({ error: 'An order number and an email are required.' });
        }

        const order = await get(
            `SELECT o.*
               FROM orders o
               JOIN users u ON u.id = o.user_id
              WHERE o.shopify_order_number = $1
                AND lower(COALESCE(o.email, u.email)) = lower($2)
                AND o.razorpay_payment_id IS NOT NULL`,
            [number, email]
        );

        // One answer for "no such order" and "wrong email", so the endpoint
        // cannot be walked to discover which order numbers exist.
        if (!order) {
            return res.status(404).json({ error: 'We could not find an order with those details.' });
        }

        const full = await withTracking(order);

        // Least privilege for an unauthenticated caller, as a list of what
        // may go out rather than of what may not.
        //
        // This used to strip four internal ids and return everything else —
        // which included the customer's name, street address and phone
        // number. An email address is not a secret and order numbers are
        // sequential, so for a shop with a few dozen orders the thirty tries
        // this endpoint allows were enough to walk the whole range: knowing
        // someone's email was knowing where they live.
        //
        // Where the parcel is, and what is in it, is what the page is for.
        // The destination is given as far as the city, which is enough for
        // the customer to recognise their own order and no use to anyone
        // else. The full address is on the signed-in order page.
        const addr = full.shippingAddress || {};
        res.json({
            id: full.id,
            orderNumber: full.orderNumber,
            status: full.status,
            shippingMethod: full.shippingMethod,
            createdAt: full.createdAt,
            deliveredAt: full.deliveredAt,
            fulfillmentStatus: full.fulfillmentStatus || null,
            shipmentStatus: full.shipmentStatus || null,
            trackingNumber: full.trackingNumber || null,
            trackingCompany: full.trackingCompany || null,
            trackingUrl: full.trackingUrl || null,
            items: (full.items || []).map((i) => ({
                title: i.title,
                quantity: i.quantity,
                image: i.image || null,
                selectedOptions: i.selectedOptions || [],
            })),
            shippingAddress: {
                city: addr.city || null,
                state: addr.state || null,
                zip: addr.zip || null,
                country: addr.country || null,
            },
        });
    } catch (err) {
        console.error('order lookup failed:', err.message);
        res.status(500).json({ error: 'Something went wrong' });
    }
});

router.get('/', authenticate, async (req, res) => {
    try {
        // Exclude 'pending' orders — those are checkouts that were started but
        // never paid (abandoned). Customers should only see real orders.
        const orders = await all(
            // A guest session sees only what it bought. It was issued on an
            // unverified email, so the user row it resolves to may belong to
            // someone else entirely.
            `SELECT * FROM orders
              WHERE user_id = $1 AND status <> 'pending'
                ${req.user.gsid ? 'AND guest_session_id = $2' : ''}
              ORDER BY created_at DESC`,
            req.user.gsid ? [req.user.id, req.user.gsid] : [req.user.id]
        );
        const enriched = await Promise.all(orders.map(withTracking));
        res.json(enriched);
    } catch (err) {
        console.error(err);
        notifySlackError('list orders failed', err).catch(() => {});
        res.status(500).json({ error: 'Something went wrong' });
    }
});

// Get single order
router.get('/:id', authenticate, async (req, res) => {
    try {
        const order = await get(
            // Guest sessions are scoped to the orders they placed; see
            // signToken. A signed-in customer is scoped by user_id alone.
            `SELECT * FROM orders WHERE id = $1 AND user_id = $2
                ${req.user.gsid ? 'AND guest_session_id = $3' : ''}`,
            req.user.gsid ? [req.params.id, req.user.id, req.user.gsid] : [req.params.id, req.user.id]
        );
        if (!order) return res.status(404).json({ error: 'Order not found' });
        res.json(await withTracking(order));
    } catch (err) {
        console.error(err);
        notifySlackError('get order failed', err).catch(() => {});
        res.status(500).json({ error: 'Something went wrong' });
    }
});

export default router;
