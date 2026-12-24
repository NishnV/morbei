import { Router } from 'express';
import { servedSitePhotos } from '../services/site-photos.js';

/**
 * The homepage and About photos, for any visitor. Open to every site for the
 * same reasons as the catalogue. 404 means Shopify still has them, so the
 * browser asks there; after any other failure it keeps the photos it has.
 */
const router = Router();

router.get('/', async (_req, res) => {
    res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' });
    try {
        const photos = await servedSitePhotos();
        return photos ? res.json({ photos }) : res.status(404).json({ error: 'Not kept here' });
    } catch (err) {
        console.error('site photos failed:', err.message);
        return res.status(503).json({ error: 'Not available' });
    }
});

export default router;
