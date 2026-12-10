import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { get, run } from '../db/pg.js';
import { notifySlackError } from '../services/slack.js';

/**
 * "Tell us how we did" — the five faces in the delivery email.
 *
 * The email cannot collect anything itself: no mail client runs scripts and
 * none will POST a form anywhere useful. So each face is a link carrying the
 * rating, and this is where the click lands.
 *
 * The token names the order and nothing else. It is signed rather than
 * stored because there is nothing to revoke: a stale feedback link lets
 * someone rate an order that is already theirs to rate, which costs nobody
 * anything. That is the opposite of the password-setup link, which is kept
 * in the database precisely so it can be spent.
 *
 * Signed with a key derived from JWT_SECRET rather than JWT_SECRET itself,
 * so a feedback link can never be presented as a session.
 */

const FEEDBACK_TTL = '60d';
const feedbackSecret = () => `${process.env.JWT_SECRET}:order-feedback`;

export function signFeedbackToken(orderId) {
    return jwt.sign({ orderId, typ: 'order-feedback' }, feedbackSecret(), { expiresIn: FEEDBACK_TTL });
}

function orderIdFromToken(token) {
    if (typeof token !== 'string' || !token) return null;
    try {
        const payload = jwt.verify(token, feedbackSecret());
        return payload.typ === 'order-feedback' ? Number(payload.orderId) : null;
    } catch {
        return null;   // expired, tampered with, or not a feedback token
    }
}

const router = Router();

/**
 * What the page needs before it shows anything: is this link good, which
 * order is it about, and has this customer already answered?
 *
 * The order number is returned so the page can say which order is being
 * rated. Nothing else about the order is exposed — the token is a bearer
 * credential sitting in an inbox, and it should buy as little as possible.
 */
router.post('/check', async (req, res) => {
    try {
        const orderId = orderIdFromToken(req.body?.token);
        if (!orderId) return res.status(410).json({ valid: false });

        const order = await get(
            'SELECT shopify_order_number FROM orders WHERE id = $1', [orderId]
        );
        if (!order) return res.status(410).json({ valid: false });

        const existing = await get(
            'SELECT rating, comment FROM order_feedback WHERE order_id = $1', [orderId]
        );
        return res.json({
            valid: true,
            orderNumber: order.shopify_order_number,
            rating: existing?.rating ?? null,
            comment: existing?.comment ?? null,
        });
    } catch (err) {
        console.error('feedback check failed:', err.message);
        return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
});

router.post('/', async (req, res) => {
    try {
        const orderId = orderIdFromToken(req.body?.token);
        if (!orderId) return res.status(410).json({ error: 'linkExpired' });

        const rating = Number(req.body?.rating);
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            return res.status(400).json({ error: 'Please choose a rating.' });
        }
        // Trimmed and capped rather than refused: a customer who writes an
        // essay has said something worth keeping, and bouncing them for
        // length after they have typed it is a poor way to collect feedback.
        const comment = String(req.body?.comment || '').trim().slice(0, 2000) || null;

        // Upsert on the order: tapping a face in the email and then changing
        // the answer on the page is one opinion, not two.
        await run(
            `INSERT INTO order_feedback (order_id, rating, comment)
             VALUES ($1, $2, $3)
             ON CONFLICT (order_id) DO UPDATE SET
                rating = EXCLUDED.rating,
                comment = COALESCE(EXCLUDED.comment, order_feedback.comment),
                updated_at = now()`,
            [orderId, rating, comment]
        );

        // Tell the store, but only when it is worth interrupting them for.
        // A five-star rating with no comment is not news; a low one, or any
        // rating someone took the trouble to explain, is.
        if (rating <= 3 || comment) {
            const order = await get(
                'SELECT shopify_order_number FROM orders WHERE id = $1', [orderId]
            );
            const num = order?.shopify_order_number || orderId;
            notifySlackError(
                `Order #${num}: ${rating}/5${comment ? ' with a comment' : ''}`,
                new Error(comment || `rated ${rating} out of 5`)
            ).catch(() => {});
        }

        return res.json({ ok: true });
    } catch (err) {
        console.error('feedback submit failed:', err);
        return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
});

export default router;
