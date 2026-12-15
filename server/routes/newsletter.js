import { Router } from 'express';
import { validUnsubscribe, recordUnsubscribe } from '../services/unsubscribe.js';
import { notifySlackError } from '../services/slack.js';

const router = Router();

/**
 * POST /api/newsletter/unsubscribe — the one-click unsubscribe of RFC 8058.
 *
 * What Gmail and Apple Mail call when someone presses the Unsubscribe button
 * they show beside the sender. The address and the HMAC token are in the
 * query string of the List-Unsubscribe header; the body is only
 * "List-Unsubscribe=One-Click". No page, no confirmation: the standard
 * requires that the POST alone is enough.
 *
 * Kept off /api/contact on purpose: that path is limited to 10 an hour per
 * IP, and these POSTs come from the mail providers' own servers, so a
 * handful of Gmail users unsubscribing would have locked the rest out.
 */
router.post('/unsubscribe', async (req, res) => {
    try {
        const email = String(req.query.email || '').trim().toLowerCase();
        const token = String(req.query.token || '');
        if (!validUnsubscribe(email, token)) return res.status(400).json({ error: 'Invalid unsubscribe link' });
        await recordUnsubscribe(email);
        res.json({ success: true });
    } catch (err) {
        console.error('one-click unsubscribe failed:', err);
        notifySlackError('newsletter one-click unsubscribe failed', err).catch(() => {});
        res.status(500).json({ error: 'Something went wrong' });
    }
});

export default router;
