import { Router } from 'express';
import { get, all, run } from '../db/pg.js';
import { requireDashboardToken } from '../middleware/adminToken.js';
import { findProducts } from '../services/catalogue.js';
import {
    normalizeContent, previewNewsletter, resolveAudience, publicCampaign, campaignStats,
    sendTest, startSend, stopSend, listBackgrounds, addBackground, removeBackground,
} from '../services/newsletter.js';
import { signNewsletterUpload } from '../services/cloudinary.js';

/**
 * The newsletter composer's API, under /api/dashboard/newsletter.
 *
 * Drafts are saved as the owner types. A draft can be previewed, tested and
 * sent; once a send has started its content is frozen, because a resumed
 * send must be the same email the first half of the list received.
 */

const router = Router();
router.use(requireDashboardToken);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const fail = (res, label) => (err) => {
    console.error(`newsletter ${label} failed:`, err);
    res.status(500).json({ error: 'Something went wrong' });
};

const idOf = (req) => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
};

// The public address of this server, for the one-click unsubscribe header.
// trust proxy is set, so behind Railway this reads https.
const apiBase = (req) => (process.env.PUBLIC_API_URL?.trim() || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

router.get('/campaigns', async (req, res) => {
    try {
        const rows = await all(
            `SELECT c.*,
                    count(d.id)::int AS total,
                    count(d.id) FILTER (WHERE d.status = 'sent')::int AS sent,
                    count(d.id) FILTER (WHERE d.status = 'failed')::int AS failed,
                    count(d.id) FILTER (WHERE d.status = 'skipped')::int AS skipped,
                    count(d.id) FILTER (WHERE d.status = 'queued')::int AS queued
               FROM newsletter_campaigns c
               LEFT JOIN newsletter_deliveries d ON d.campaign_id = c.id
              GROUP BY c.id
              ORDER BY c.updated_at DESC
              LIMIT 50`
        );
        res.json({
            campaigns: rows.map((r) => publicCampaign(r, {
                total: r.total, sent: r.sent, failed: r.failed, skipped: r.skipped, queued: r.queued,
            })),
        });
    } catch (err) { fail(res, 'list')(err); }
});

// POST /campaigns — a new draft, empty, from a template's fields, or a copy
// of an earlier newsletter (`from`).
router.post('/campaigns', async (req, res) => {
    try {
        let content = normalizeContent(req.body?.content || {});
        const from = Number(req.body?.from);
        if (Number.isInteger(from) && from > 0) {
            const src = await get('SELECT content FROM newsletter_campaigns WHERE id = $1', [from]);
            if (!src) return res.status(404).json({ error: 'No such newsletter' });
            content = normalizeContent(src.content);
        }
        const row = await get(
            `INSERT INTO newsletter_campaigns (content) VALUES ($1::jsonb) RETURNING *`,
            [JSON.stringify(content)]
        );
        res.status(201).json({ campaign: publicCampaign(row, await campaignStats(row.id)) });
    } catch (err) { fail(res, 'create')(err); }
});

router.get('/campaigns/:id', async (req, res) => {
    try {
        const id = idOf(req);
        const row = id && await get('SELECT * FROM newsletter_campaigns WHERE id = $1', [id]);
        if (!row) return res.status(404).json({ error: 'No such newsletter' });
        res.json({ campaign: publicCampaign(row, await campaignStats(id)) });
    } catch (err) { fail(res, 'read')(err); }
});

router.put('/campaigns/:id', async (req, res) => {
    try {
        const id = idOf(req);
        if (!id) return res.status(404).json({ error: 'No such newsletter' });
        const content = normalizeContent(req.body?.content || {});
        const row = await get(
            `UPDATE newsletter_campaigns SET content = $2::jsonb, updated_at = now()
              WHERE id = $1 AND status = 'draft' RETURNING *`,
            [id, JSON.stringify(content)]
        );
        if (!row) {
            const exists = await get('SELECT status FROM newsletter_campaigns WHERE id = $1', [id]);
            return exists
                ? res.status(409).json({ error: 'This newsletter has started sending, so it can no longer be edited. Duplicate it instead.' })
                : res.status(404).json({ error: 'No such newsletter' });
        }
        res.json({ campaign: publicCampaign(row) });
    } catch (err) { fail(res, 'save')(err); }
});

// Only a draft that never started sending can be deleted: a sent
// newsletter's delivery log is the record of who was emailed.
router.delete('/campaigns/:id', async (req, res) => {
    try {
        const id = idOf(req);
        const r = id && await run(
            `DELETE FROM newsletter_campaigns c WHERE c.id = $1 AND c.status = 'draft'
               AND NOT EXISTS (SELECT 1 FROM newsletter_deliveries d WHERE d.campaign_id = c.id)`,
            [id]
        );
        if (!r?.rowCount) return res.status(409).json({ error: 'Only an unsent draft can be deleted.' });
        res.json({ deleted: true });
    } catch (err) { fail(res, 'delete')(err); }
});

// POST /preview — the email exactly as it would be sent, from unsaved
// fields, with what is wrong with it.
router.post('/preview', async (req, res) => {
    try {
        res.json(await previewNewsletter(req.body?.content || {}));
    } catch (err) { fail(res, 'preview')(err); }
});

router.post('/campaigns/:id/test', async (req, res) => {
    try {
        const id = idOf(req);
        if (!id) return res.status(404).json({ error: 'No such newsletter' });
        const raw = Array.isArray(req.body?.to) ? req.body.to : String(req.body?.to || '').split(/[,\s]+/);
        const to = [...new Set(raw.map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
        if (to.length === 0) return res.status(400).json({ error: 'Enter an email address to send the test to.' });
        if (to.length > 3) return res.status(400).json({ error: 'A test goes to three addresses at most.' });
        const bad = to.find((e) => !EMAIL_RE.test(e) || e.length > 254);
        if (bad) return res.status(400).json({ error: `${bad} is not an email address.` });

        const r = await sendTest(id, to);
        res.status(r.status).json(r);
    } catch (err) { fail(res, 'test')(err); }
});

router.post('/campaigns/:id/send', async (req, res) => {
    try {
        const id = idOf(req);
        if (!id) return res.status(404).json({ error: 'No such newsletter' });
        const r = await startSend(id, { expectedCount: req.body?.expectedCount, apiBase: apiBase(req) });
        res.status(r.status).json(r);
    } catch (err) { fail(res, 'send')(err); }
});

router.post('/campaigns/:id/stop', async (req, res) => {
    try {
        const id = idOf(req);
        if (!id || !(await stopSend(id))) return res.status(409).json({ error: 'This newsletter is not sending.' });
        res.json({ stopped: true });
    } catch (err) { fail(res, 'stop')(err); }
});

// Pictures go straight from the browser to the photo storage, once signed for.
router.post('/photo-signature', (_req, res) => {
    const signed = signNewsletterUpload();
    return signed ? res.json(signed) : res.status(503).json({ error: 'Photo storage is not set up on the server.' });
});

router.get('/backgrounds', async (_req, res) => {
    try {
        res.json({ backgrounds: await listBackgrounds() });
    } catch (err) { fail(res, 'backgrounds')(err); }
});

router.post('/backgrounds', async (req, res) => {
    try {
        const r = await addBackground(req.body);
        res.status(r.error ? 400 : 201).json(r);
    } catch (err) { fail(res, 'background')(err); }
});

router.delete('/backgrounds/:id', async (req, res) => {
    try {
        await removeBackground(idOf(req));
        res.json({ removed: true });
    } catch (err) { fail(res, 'background removal')(err); }
});

// Who would get it now, without the addresses themselves.
router.get('/audience', async (req, res) => {
    try {
        const a = await resolveAudience();
        res.json({ total: a.total, footer: a.footer, account: a.account, both: a.both, unsubscribed: a.unsubscribed });
    } catch (err) {
        console.error('newsletter audience failed:', err.message);
        res.status(502).json({ error: 'Could not read the subscriber list from Shopify.' });
    }
});

router.get('/products', async (req, res) => {
    try {
        res.json({ products: await findProducts(String(req.query.q || '')) });
    } catch (err) {
        console.error('newsletter product search failed:', err.message);
        res.status(502).json({ error: 'Could not search the products.' });
    }
});

export default router;
