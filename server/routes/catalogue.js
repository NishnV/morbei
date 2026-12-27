import { Router } from 'express';
import { servedCatalogue } from '../services/catalogue.js';
import { shopifyOff } from '../services/shopify-switch.js';

/**
 * Every product the shop shows, in one answer, for any visitor.
 *
 * Mounted ahead of CORS and open to every site: it is what the shop's own
 * pages show anyone, and the copy of the site under trial has to read it too.
 * A refusal here is not a fault. It tells the browser to ask Shopify, unless
 * an earlier answer said that it is switched off.
 */
const router = Router();

router.get('/', async (_req, res) => {
    res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' });
    try {
        const body = await servedCatalogue();
        if (!body) return res.status(503).json({ error: 'Not available' });
        return res.json(shopifyOff() ? { ...body, shopifyOff: true } : body); // Express adds an ETag, so a repeat visit is a 304
    } catch (err) {
        console.error('catalogue failed:', err.message);
        return res.status(503).json({ error: 'Not available' });
    }
});

export default router;
