import { Router } from 'express';
import { requireDashboardToken } from '../middleware/adminToken.js';
import { signProductUpload } from '../services/cloudinary.js';
import { listCatalogue, copyFromShopify, createProduct, updateProduct, deleteProduct } from '../services/catalogue.js';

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

router.get('/', (_req, res) => listCatalogue().then((r) => res.json(r)).catch(fail(res, 'list')));

const copy = (what, res, id) => copyFromShopify(id).then((r) => res.json(r)).catch((err) => {
    console.error(`products ${what} failed:`, err.message);
    res.status(502).json({ error: 'The copy did not finish, so nothing was changed. Please try again.' });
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
