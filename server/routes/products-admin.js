import { Router } from 'express';
import { requireDashboardToken } from '../middleware/adminToken.js';
import { signProductUpload } from '../services/cloudinary.js';
import { listCatalogue, copyFromShopify, createProduct, updateProduct, deleteProduct, KeptHere } from '../services/catalogue.js';
import { stockHistory } from '../services/stock.js';
import { switchBack, switchOn, switchStatus } from '../services/stock-switch.js';

/** Our own products, for the dashboard. The rules are in services/catalogue.js. */
const router = Router();
router.use(requireDashboardToken);

const fail = (res, what) => (err) => {
    console.error(`products ${what} failed:`, err.message);
    res.status(500).json({ error: 'Something went wrong' });
};
const send = (res, good = 200) => (r) => res.status(r.error ? 400 : good).json(r);

router.param('id', (req, res, next, id) => (
    /^\d{1,9}$/.test(id) ? next() : res.status(400).json({ error: 'Bad id' })
));

router.get('/', (_req, res) => Promise.all([listCatalogue(), switchStatus()])
    .then(([list, stock]) => res.json({ ...list, stock })).catch(fail(res, 'list')));

// Who keeps the stock and the orders. The body says which way, so that a
// page left open since before a change cannot undo it by accident.
router.post('/stock-switch', (req, res) => {
    if (typeof req.body?.own !== 'boolean') return res.status(400).json({ error: 'Bad request' });
    return (req.body.own ? switchOn() : switchBack()).then(send(res)).catch(fail(res, 'stock switch'));
});
router.get('/:id/stock-history', (req, res) => stockHistory(Number(req.params.id))
    .then((moves) => res.json({ moves })).catch(fail(res, 'stock history')));

const copy = (what, res, id) => copyFromShopify(id).then((r) => res.json(r)).catch((err) => {
    if (err instanceof KeptHere) return res.status(409).json({ error: err.message });
    console.error(`products ${what} failed:`, err.message);
    return res.status(502).json({ error: 'The copy did not finish, so nothing was changed. Please try again.' });
});
router.post('/copy', (_req, res) => copy('copy', res, null));
router.post('/:id/reset', (req, res) => copy('reset', res, Number(req.params.id)));

router.post('/photo-signature', (_req, res) => {
    const signed = signProductUpload();
    return signed ? res.json(signed) : res.status(503).json({ error: 'Photo storage is not set up on the server.' });
});

router.post('/', (req, res) => createProduct(req.body).then(send(res, 201)).catch(fail(res, 'create')));
router.put('/:id', (req, res) => updateProduct(Number(req.params.id), req.body || {}).then(send(res)).catch(fail(res, 'update')));
router.delete('/:id', (req, res) => deleteProduct(Number(req.params.id))
    .then((ok) => (ok ? res.json({ ok: true }) : res.status(409).json({ error: 'This one may be on past orders. Hide it instead.' })))
    .catch(fail(res, 'delete')));

export default router;
