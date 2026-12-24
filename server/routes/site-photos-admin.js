import { Router } from 'express';
import { requireDashboardToken } from '../middleware/adminToken.js';
import { signSiteUpload } from '../services/cloudinary.js';
import { copySitePhotos, isPlace, listSitePhotos, setSitePhoto } from '../services/site-photos.js';

/** The PHOTOS tab. The rules are in services/site-photos.js. */
const router = Router();
router.use(requireDashboardToken);

const fail = (res, message) => (err) => {
    console.error('site photos:', err.message);
    res.status(500).json({ error: message });
};
const send = (res) => (r) => res.status(r.error ? 400 : 200).json(r);

router.get('/', (_req, res) => listSitePhotos().then(send(res)).catch(fail(res, 'Something went wrong')));
router.post('/copy', (_req, res) => copySitePhotos().then(send(res))
    .catch(fail(res, 'The copy did not finish, so nothing was changed. Please try again.')));
router.post('/signature', (_req, res) => {
    const signed = signSiteUpload();
    return signed ? res.json(signed) : res.status(503).json({ error: 'Photo storage is not set up on the server.' });
});
router.put('/:slot', (req, res) => (isPlace(req.params.slot)
    ? setSitePhoto(req.params.slot, req.body).then(send(res)).catch(fail(res, 'Something went wrong'))
    : res.status(404).json({ error: 'No such place' })));

export default router;
