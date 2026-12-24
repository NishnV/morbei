import { all, get, run, withTransaction } from '../db/pg.js';
import { listSiteImages } from './shopify-storefront.js';
import { storePhoto, makeSizes, isSitePhoto, uploadsConfigured, SITE_SIZES } from './cloudinary.js';
import { productKey, variantKey } from './stock.js';

/**
 * Photos that do not belong to a product: the homepage, About, the account page.
 *
 * They were kept in Shopify. COPY FROM SHOPIFY in the dashboard's PHOTOS tab
 * brings all of them over at once, and from then on the shop shows ours. Until
 * then the table is empty, the shop is told so, and it asks Shopify as before.
 *
 * A photo is only written down once it exists in every size the shop shows,
 * so a customer never waits for one to be made.
 */

/** Where each photo goes. The slot names are also in the pages, on <SiteImage>. */
const PLACES = [
    { slot: 'home-hero', page: 'HOMEPAGE', name: 'Top of the homepage', hint: 'Wide, at least 2400 pixels across. Phones show only the middle.' },
    { slot: 'home-editorial-left', page: 'HOMEPAGE', name: 'Second screen, left', hint: 'Upright. On phones this is the only one of the two shown.' },
    { slot: 'home-editorial-right', page: 'HOMEPAGE', name: 'Second screen, right', hint: 'Upright. Not shown on phones.' },
    { slot: 'home-category-dresses', page: 'HOMEPAGE', name: 'Dresses', hint: 'Upright.' },
    { slot: 'home-category-tops', page: 'HOMEPAGE', name: 'Tops', hint: 'Upright.' },
    { slot: 'home-category-bottoms', page: 'HOMEPAGE', name: 'Bottoms', hint: 'Upright. Goes across the whole screen on phones.' },
    { slot: 'about-design', page: 'ABOUT', name: 'Our design', hint: 'Upright.' },
    { slot: 'about-craft', page: 'ABOUT', name: 'Our craft', hint: 'Upright.' },
    { slot: 'about-standards', page: 'ABOUT', name: 'Our standards', hint: 'Upright.' },
    { slot: 'account-side', page: 'SIGN-IN', name: 'Beside the sign-in form', hint: 'Upright.' },
];
export const isPlace = (slot) => PLACES.some((p) => p.slot === slot);

class Refused extends Error {}
const refused = (err) => {
    if (err instanceof Refused) return { error: err.message };
    throw err;
};

/* ── What the shop is given ── */

/** Another server may have made a change that is not heard about here. */
const SERVED_FOR_MS = 60 * 1000;
let served = null;
let servedAt = 0;

/** Every photo by slot, or null while Shopify still has them. */
export async function servedSitePhotos() {
    if (!served || Date.now() - servedAt > SERVED_FOR_MS) {
        const mine = all('SELECT slot, url, alt, width, height FROM site_photos');
        served = mine;
        servedAt = Date.now();
        mine.catch(() => { if (served === mine) served = null; });
    }
    const rows = await served;
    return rows.length ? Object.fromEntries(rows.map(({ slot, ...photo }) => [slot, photo])) : null;
}

/* ── For the dashboard ── */

export async function listSitePhotos() {
    const rows = new Map((await all('SELECT * FROM site_photos')).map((r) => [r.slot, r]));
    return {
        copied: rows.size > 0,
        configured: uploadsConfigured,
        photos: PLACES.map((p) => ({ ...p, url: rows.get(p.slot)?.url || null, updatedAt: rows.get(p.slot)?.updated_at || null })),
    };
}

/** Cloudinary's free plan refuses anything over 25 megapixels. */
function fitting({ url, width, height }) {
    if (width * height <= 24e6) return url;
    const smaller = new URL(url);
    smaller.searchParams.set('width', '4000');
    return smaller.toString();
}

let copying = null;

/** All of them or none: with some missing, the shop would show old pictures in their place. */
async function copyAll() {
    if (!uploadsConfigured) throw new Refused('Photo storage is not set up on the server.');
    if (await get('SELECT 1 FROM site_photos LIMIT 1')) throw new Refused('The photos are already here. Change them one by one.');
    const waiting = (await listSiteImages()).filter((i) => isPlace(i.slot));
    if (!waiting.length) throw new Refused('Shopify gave no photos, so nothing was changed.');
    const total = waiting.length;
    const ready = [];
    const next = async () => {
        for (let image = waiting.shift(); image; image = waiting.shift()) {
            const stored = await storePhoto(fitting(image), image.slot, 'morbei/site');
            if (!await makeSizes(stored.url, SITE_SIZES)) throw new Error(`${image.slot}: not every size could be made`);
            ready.push({ ...stored, slot: image.slot, alt: image.alt });
        }
    };
    await Promise.all([next(), next(), next(), next()]);
    await withTransaction(async (db) => {
        for (const p of ready) {
            await db.query(
                `INSERT INTO site_photos (slot, url, alt, width, height) VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (slot) DO NOTHING`, // someone pressed it twice
                [p.slot, p.url, p.alt, p.width, p.height]
            );
        }
    });
    served = null;
    return { copied: total };
}

export function copySitePhotos() {
    copying ||= copyAll().catch(refused).finally(() => { copying = null; });
    return copying;
}

export async function setSitePhoto(slot, { url, width, height } = {}) {
    if (!isSitePhoto(url) || ![width, height].every((n) => Number.isInteger(n) && n > 0 && n < 50000)) {
        return { error: 'That is not a photo from our storage.' };
    }
    if (!await get('SELECT 1 FROM site_photos LIMIT 1')) return { error: 'Copy the photos from Shopify first.' };
    if (!await makeSizes(url, SITE_SIZES)) return { error: 'The photo could not be prepared, so nothing was changed. Please try again.' };
    // The description was of the old photo. Each page has one to fall back on.
    await run(
        `INSERT INTO site_photos (slot, url, width, height) VALUES ($1, $2, $3, $4)
         ON CONFLICT (slot) DO UPDATE SET url = EXCLUDED.url, width = EXCLUDED.width, height = EXCLUDED.height, alt = '', updated_at = now()`,
        [slot, url, width, height]
    );
    served = null;
    return { ok: true };
}

/* ── Shopify addresses written down long ago ── */

const OLD = 'cdn.shopify.com';
const fileOf = (url) => String(url).split('?')[0];
const last = (key) => String(key).split('/').pop();

/** The same value with every Shopify photo in it changed for ours. What we do not have is left. */
function changed(value, photoFor) {
    if (typeof value === 'string') return value.includes(OLD) ? photoFor(value) || value : value;
    if (Array.isArray(value)) return value.map((v) => changed(v, photoFor));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, changed(v, photoFor)]));
    return value;
}

/**
 * Orders and wishlists keep the photo's address from the day they were made.
 * Each is changed for our copy of that photo or, if the product has had new
 * photos since, for the product's first one. Safe to run again and again.
 */
export async function replaceOldPhotos() {
    const [orders, saved] = await Promise.all([
        all('SELECT id, items FROM orders WHERE items LIKE $1', [`%${OLD}%`]),
        all('SELECT id, product_id, product_data FROM wishlist WHERE product_data LIKE $1', [`%${OLD}%`]),
    ]);
    if (!orders.length && !saved.length) return { changed: 0, left: 0 };

    const [photos, products, variants] = await Promise.all([
        all('SELECT product_id, source_url, url FROM product_images WHERE url IS NOT NULL AND sizes_made ORDER BY position, id'),
        all('SELECT id, shopify_id FROM products'),
        all('SELECT id, shopify_id, product_id FROM product_variants'),
    ]);
    const same = new Map(photos.filter((p) => p.source_url).map((p) => [fileOf(p.source_url), p.url]));
    const firstOf = (id) => photos.find((p) => p.product_id === id)?.url;
    // Both have been written with and without the part before the number.
    const byKey = (rows, keyOf, id) => new Map(rows.flatMap((r) => [[keyOf(r), r[id]], ...(r.shopify_id ? [[last(r.shopify_id), r[id]]] : [])]));
    const ofVariant = byKey(variants, variantKey, 'product_id');
    const ofProduct = byKey(products, productKey, 'id');

    let done = 0;
    let left = 0;
    // Only if nobody has changed the row since it was read.
    const write = async (table, column, row, make) => {
        let text;
        try {
            text = JSON.stringify(make(JSON.parse(row[column])));
        } catch {
            left += 1;
            return;
        }
        if (text.includes(OLD)) left += 1;
        if (text === row[column]) return;
        const { rowCount } = await run(`UPDATE ${table} SET ${column} = $1 WHERE id = $2 AND ${column} = $3`, [text, row.id, row[column]]);
        done += rowCount;
    };
    for (const o of orders) {
        await write('orders', 'items', o, (items) => items.map((i) => (
            changed(i, (url) => same.get(fileOf(url)) || firstOf(ofVariant.get(String(i.variantId))))
        )));
    }
    for (const w of saved) {
        await write('wishlist', 'product_data', w, (data) => (
            changed(data, (url) => same.get(fileOf(url)) || firstOf(ofProduct.get(String(w.product_id))))
        ));
    }
    return { changed: done, left };
}

export function startOldPhotos() {
    const go = () => replaceOldPhotos()
        .then((r) => { if (r.changed || r.left) console.log(`Old photo addresses: ${r.changed} changed, ${r.left} still Shopify's`); })
        .catch((err) => console.error('Old photo addresses not changed:', err.message));
    setTimeout(go, 20 * 1000).unref();
    // A wishlist kept in a browser can bring more when its owner signs in.
    setInterval(go, 6 * 60 * 60 * 1000).unref();
}
