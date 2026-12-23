import { Router } from 'express';
import { requireDashboardToken } from '../middleware/adminToken.js';
import { listCodes, createCode, updateCode, deleteCode } from '../services/discount.js';

/** Discount codes, for the dashboard. The rules are in services/discount.js. */
const router = Router();
router.use(requireDashboardToken);

const fail = (res, what) => (err) => {
    console.error(`discount ${what} failed:`, err.message);
    res.status(500).json({ error: 'Something went wrong' });
};
const idOf = (req) => (/^\d{1,9}$/.test(req.params.id) ? Number(req.params.id) : null);

router.get('/', (_req, res) => listCodes().then((codes) => res.json({ codes })).catch(fail(res, 'list')));

router.post('/', (req, res) => createCode(req.body)
    .then((r) => (r.error ? res.status(400).json(r) : res.status(201).json(r)))
    .catch(fail(res, 'create')));

router.patch('/:id', (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(400).json({ error: 'Bad id' });
    return updateCode(id, req.body || {}).then(() => res.json({ ok: true })).catch(fail(res, 'update'));
});

router.delete('/:id', (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(400).json({ error: 'Bad id' });
    return deleteCode(id)
        .then((ok) => (ok ? res.json({ ok: true })
            : res.status(409).json({ error: 'Orders have used this code, so it cannot be deleted. Switch it off instead.' })))
        .catch(fail(res, 'delete'));
});

export default router;
