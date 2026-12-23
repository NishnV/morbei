import { Router } from 'express';
import { requireDashboardToken } from '../middleware/adminToken.js';
import { campaignStatus, sendCampaignTest, startCampaign } from '../services/password-campaign.js';

/** The set-a-password emails, for the dashboard. See services/password-campaign.js. */
const router = Router();
router.use(requireDashboardToken);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const fail = (res, what, status = 500) => (err) => {
    console.error(`password campaign ${what} failed:`, err.message);
    res.status(status).json({ error: status === 502 ? `The email was refused: ${err.message}` : 'Something went wrong' });
};

router.get('/', (_req, res) => campaignStatus().then((s) => res.json(s)).catch(fail(res, 'status')));

router.post('/test', (req, res) => {
    const to = String(req.body?.to || '').trim().toLowerCase();
    if (!EMAIL_RE.test(to)) return res.status(400).json({ error: 'Enter your own email address.' });
    return sendCampaignTest(to).then(() => res.json({ sent: to })).catch(fail(res, 'test', 502));
});

router.post('/send', (req, res) => startCampaign(Number(req.body?.expected))
    .then((r) => (r.error ? res.status(409).json(r) : res.status(202).json(r)))
    .catch(fail(res, 'send')));

export default router;
