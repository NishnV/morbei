import { Router } from 'express';
import { requireDashboardToken } from '../middleware/adminToken.js';
import { listSamples, renderSample, sendSample } from '../services/email-samples.js';

/** The email tester, for the dashboard. See services/email-samples.js. */
const router = Router();
router.use(requireDashboardToken);

const EMAIL_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

router.get('/', (_req, res) => res.json({ emails: listSamples() }));

router.get('/:id', async (req, res) => {
    try {
        const message = await renderSample(req.params.id);
        if (!message) return res.status(404).json({ error: 'No such email' });
        return res.json({ subject: message.subject, html: message.html });
    } catch (err) {
        console.error('email preview failed:', err);
        return res.status(500).json({ error: 'This email could not be shown.' });
    }
});

router.post('/:id/test', async (req, res) => {
    const to = String(req.body?.to || '').trim().toLowerCase();
    if (!EMAIL_RE.test(to) || to.length > 254) return res.status(400).json({ error: 'Enter one email address.' });
    try {
        const sent = await sendSample(req.params.id, to);
        if (!sent) return res.status(404).json({ error: 'No such email' });
        return res.json(sent);
    } catch (err) {
        console.error('email test failed:', err.message);
        return res.status(502).json({ error: `The email was not sent: ${err.message}` });
    }
});

export default router;
