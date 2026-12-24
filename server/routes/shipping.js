import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { cancelAndRefund } from '../services/cancel.js';
import { notifySlackError } from '../services/slack.js';
import { get } from '../db/pg.js';

const router = Router();

// GET /api/shipping/track-order/:orderId — get order status from DB
router.get('/track-order/:orderId', authenticate, async (req, res) => {
    try {
        const order = await get(
            // Guest sessions are scoped to the orders they placed; see
            // signToken. A signed-in customer is scoped by user_id alone.
            `SELECT * FROM orders WHERE id = $1 AND user_id = $2
                ${req.user.gsid ? 'AND guest_session_id = $3' : ''}`,
            req.user.gsid
                ? [req.params.orderId, req.user.id, req.user.gsid]
                : [req.params.orderId, req.user.id]
        );
        if (!order) return res.status(404).json({ error: 'Order not found' });

        res.json({
            status: order.status,
            orderId: order.id,
            shopifyOrderId: order.shopify_order_id,
            shippingMethod: order.shipping_method,
            createdAt: order.created_at,
        });
    } catch (err) {
        console.error(err);
        notifySlackError('track-order failed', err).catch(() => {});
        res.status(500).json({ error: 'Something went wrong' });
    }
});

// POST /api/shipping/cancel/:orderId — cancel an order and refund the payment.
// Allowed only before the order ships; refunds are automatic and idempotent.
router.post('/cancel/:orderId', authenticate, async (req, res) => {
    try {
        const order = await get(
            // Guest sessions are scoped to the orders they placed; see
            // signToken. A signed-in customer is scoped by user_id alone.
            `SELECT * FROM orders WHERE id = $1 AND user_id = $2
                ${req.user.gsid ? 'AND guest_session_id = $3' : ''}`,
            req.user.gsid
                ? [req.params.orderId, req.user.id, req.user.gsid]
                : [req.params.orderId, req.user.id]
        );
        if (!order) return res.status(404).json({ error: 'Order not found' });
        const { status, body } = await cancelAndRefund(order);
        res.status(status).json(body);
    } catch (err) {
        console.error(err);
        notifySlackError('order cancel failed', err).catch(() => {});
        res.status(500).json({ error: 'Something went wrong' });
    }
});

export default router;
