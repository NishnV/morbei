import express, { Router } from 'express';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { get, run } from '../db/pg.js';
import { notifySlackError } from '../services/slack.js';
import { siteLink } from '../services/email.js';

/**
 * "Tell us how we did" — the five faces in the delivery email.
 *
 * Each face is a link carrying the rating, and this is where the click lands.
 * The email can also hold a form (feedbackForm in services/email.js), which
 * most mail apps can submit, though not Outlook; see emailFeedback below.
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

// Trimmed and capped rather than refused: a customer who writes an essay has
// said something worth keeping, and bouncing them for length after they have
// typed it is a poor way to collect feedback.
const commentOf = (text) => String(text || '').trim().slice(0, 2000) || null;

/** An answer somebody pressed SUBMIT on, on the page or in the email. */
async function saveAnswer(orderId, rating, comment) {
    // Upsert on the order: tapping a face in the email and then changing the
    // answer on the page is one opinion, not two.
    await run(
        `INSERT INTO order_feedback (order_id, rating, comment, source)
         VALUES ($1, $2, $3, 'page')
         ON CONFLICT (order_id) DO UPDATE SET
            rating = EXCLUDED.rating,
            comment = COALESCE(EXCLUDED.comment, order_feedback.comment),
            source = 'page',
            updated_at = now()`,
        [orderId, rating, comment]
    );

    // Tell the store, but only when it is worth interrupting them for. A
    // five-star rating with no comment is not news; a low one, or any rating
    // someone took the trouble to explain, is.
    if (rating <= 3 || comment) {
        const order = await get('SELECT shopify_order_number FROM orders WHERE id = $1', [orderId]);
        const num = order?.shopify_order_number || orderId;
        notifySlackError(
            `Order #${num}: ${rating}/5${comment ? ' with a comment' : ''}`,
            new Error(comment || `rated ${rating} out of 5`)
        ).catch(() => {});
    }
}

/**
 * The form inside the delivery email. A mail app posts it as a plain web form
 * and opens whatever comes back, so the answer is always a page of the site:
 * a thank-you, or the feedback page itself when something is missing.
 *
 * Mounted ahead of the CORS check, because the request comes from wherever
 * the customer reads their mail. The signed token is what lets it in.
 *
 * What they wrote travels after a #, which browsers never send to a server.
 */
export const emailFeedback = Router();
const page = (query, comment) => siteLink(`/feedback?${new URLSearchParams(query)}${comment ? `#c=${encodeURIComponent(comment)}` : ''}`);
emailFeedback.use(express.urlencoded({ extended: false, limit: '60kb' }));
emailFeedback.use(rateLimit({
    windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
    handler: (req, res) => res.redirect(303, page({ t: String(req.body?.t || '') }, commentOf(req.body?.comment))),
}));
emailFeedback.post('/', async (req, res) => {
    const token = String(req.body?.t || '');
    const comment = commentOf(req.body?.comment);
    const rating = Number(req.body?.rating);
    const chosen = Number.isInteger(rating) && rating >= 1 && rating <= 5;
    try {
        const orderId = orderIdFromToken(token);
        if (orderId === null) return res.redirect(303, page({ t: '' }));
        if (!chosen) return res.redirect(303, page({ t: token, from: 'email' }, comment));
        // The email tester's made-up order: show what arrived, save nothing.
        if (orderId === 0) return res.redirect(303, page({ sent: 'test', r: rating }, comment));
        const order = await get('SELECT id FROM orders WHERE id = $1', [orderId]);
        if (!order) return res.redirect(303, page({ t: '' }));
        await saveAnswer(orderId, rating, comment);
        return res.redirect(303, page({ sent: 1, r: rating }));
    } catch (err) {
        console.error('feedback from email failed:', err);
        // The page can still save it: the face is in the link, the words after the #.
        return res.redirect(303, page({ t: token, from: 'email', ...(chosen ? { r: rating } : {}) }, comment));
    }
});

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
        // The email tester's made-up order works like a real one but saves nothing.
        if (orderId === 0) return res.json({ valid: true, test: true, orderNumber: null, rating: null, comment: null, source: null });
        if (!orderId) return res.status(410).json({ valid: false });

        const order = await get(
            'SELECT shopify_order_number FROM orders WHERE id = $1', [orderId]
        );
        if (!order) return res.status(410).json({ valid: false });

        const found = await get('SELECT * FROM order_feedback WHERE order_id = $1', [orderId]);
        // A scanner's taps are not an answer.
        const existing = found?.source === 'scan' ? null : found;
        return res.json({
            valid: true,
            orderNumber: order.shopify_order_number,
            rating: existing?.rating ?? null,
            comment: existing?.comment ?? null,
            source: existing?.source ?? null,
        });
    } catch (err) {
        console.error('feedback check failed:', err.message);
        return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
});

router.post('/', async (req, res) => {
    try {
        const orderId = orderIdFromToken(req.body?.token);
        if (orderId === null) return res.status(410).json({ error: 'linkExpired' });

        const rating = Number(req.body?.rating);
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            return res.status(400).json({ error: 'Please choose a rating.' });
        }
        if (orderId === 0) return res.json({ ok: true, saved: false, rating });

        // A face tapped in the email, saved as the page opens. Tapping and
        // closing the page is the most common answer there is, and it used to
        // record nothing until SUBMIT.
        //
        // It may replace an earlier tap but never a submitted answer, which
        // was deliberate.
        //
        // Some mail scanners open every link in a message to vet it, which
        // taps all five faces within a second or two. A person taps one; to
        // tap a different face they have to go back to the email, which
        // nobody does inside ten seconds. So a different rating arriving
        // within ten seconds of a tap marks the answer 'scan': hidden from
        // the dashboard, treated as no answer by the page, and replaced by
        // the next tap that comes after a pause. One statement, so a scanner
        // opening all five links at once cannot race it.
        //
        // A tap never reaches Slack either way: a scanner must not be able to
        // post a run of one-star alerts.
        if (req.body?.source === 'tap') {
            const saved = await get(
                `INSERT INTO order_feedback (order_id, rating, source)
                 VALUES ($1, $2, 'tap')
                 ON CONFLICT (order_id) DO UPDATE SET
                    rating = EXCLUDED.rating,
                    source = CASE
                        WHEN order_feedback.updated_at > now() - interval '10 seconds'
                         AND (order_feedback.source = 'scan' OR order_feedback.rating <> EXCLUDED.rating)
                        THEN 'scan' ELSE 'tap' END,
                    updated_at = now()
                  WHERE order_feedback.source IN ('tap', 'scan')
                 RETURNING *`,
                [orderId, rating]
            );
            if (saved) {
                return res.json({ ok: true, saved: saved.source === 'tap', rating: saved.source === 'tap' ? saved.rating : null });
            }
            // A submitted answer is already on record; it stands.
            const kept = await get('SELECT * FROM order_feedback WHERE order_id = $1', [orderId]);
            return res.json({ ok: true, saved: false, rating: kept?.rating ?? null });
        }
        const comment = commentOf(req.body?.comment);

        await saveAnswer(orderId, rating, comment);
        return res.json({ ok: true });
    } catch (err) {
        console.error('feedback submit failed:', err);
        return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
});

export default router;
