import crypto from 'node:crypto';
import { all, get, run, withTransaction } from '../db/pg.js';
import { listSiteImages } from './shopify-storefront.js';
import {
    storePhoto, makeSizes, isSitePhoto, isSiteVideo, uploadsConfigured, videoAddresses, videoReady, SITE_SIZES,
} from './cloudinary.js';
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
 *
 * A homepage place can hold a video too, and shows either one. Its photo is
 * kept, for switching back and for a browser that cannot play the video.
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
const takesVideo = (place) => place?.page === 'HOMEPAGE';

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

const videoOf = (r) => (r?.video_url ? videoAddresses(r.video_url, r.video_width, r.video_height) : null);

/** Every photo by slot, or null while Shopify still has them. `video` is there when it is to be shown. */
export async function servedSitePhotos() {
    if (!served || Date.now() - servedAt > SERVED_FOR_MS) {
        const mine = all('SELECT * FROM site_photos');
        served = mine;
        servedAt = Date.now();
        mine.catch(() => { if (served === mine) served = null; });
    }
    const rows = await served;
    return rows.length ? Object.fromEntries(rows.map((r) => [r.slot, {
        url: r.url, alt: r.alt, width: r.width, height: r.height, ...(r.show_video && r.video_url ? { video: videoOf(r) } : {}),
    }])) : null;
}

/* ── For the dashboard ── */

export async function listSitePhotos() {
    const rows = new Map((await all('SELECT * FROM site_photos')).map((r) => [r.slot, r]));
    return {
        copied: rows.size > 0,
        configured: uploadsConfigured,
        photos: PLACES.map((p) => {
            const row = rows.get(p.slot);
            return {
                ...p,
                url: row?.url || null,
                takesVideo: takesVideo(p),
                video: videoOf(row),
                showsVideo: Boolean(row?.show_video && row.video_url),
                updatedAt: row?.updated_at || null,
            };
        }),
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

const isSize = (...numbers) => numbers.every((n) => Number.isInteger(n) && n > 0 && n < 50000);

export async function setSitePhoto(slot, { url, width, height } = {}) {
    if (!isSitePhoto(url) || !isSize(width, height)) {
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

/** Answers { waiting } until the video is ready to be shown, and is then asked again. */
export async function setSiteVideo(slot, { url, width, height } = {}) {
    if (!takesVideo(PLACES.find((p) => p.slot === slot))) return { error: 'Only the homepage can show a video.' };
    if (!isSiteVideo(url) || !isSize(width, height)) return { error: 'That is not a video from our storage.' };
    if (!await get('SELECT 1 FROM site_photos WHERE slot = $1', [slot])) return { error: 'Put a photo there first.' };
    if (!await videoReady(url, width, height)) return { waiting: true };
    await run(
        `UPDATE site_photos SET video_url = $2, video_width = $3, video_height = $4, show_video = true, updated_at = now()
          WHERE slot = $1`,
        [slot, url, width, height]
    );
    served = null;
    return { ok: true };
}

export async function showSiteVideo(slot, show) {
    const { rowCount } = await run(
        'UPDATE site_photos SET show_video = $2, updated_at = now() WHERE slot = $1 AND video_url IS NOT NULL', [slot, show]
    );
    if (!rowCount) return { error: 'There is no video there yet.' };
    served = null;
    return { ok: true };
}

/* ── Shopify addresses written down long ago ── */

const OLD = 'cdn.shopify.com';
const isOld = (value) => /^(https?:)?\/\/cdn\.shopify\.com\//.test(value);
// A file of this shop's and nothing else: a wishlist is written by the browser.
const OLD_FILE = /^https:\/\/cdn\.shopify\.com\/s\/files\/1\/0740\/8159\/9662\/(files|products)\/[\w.-]+$/;
const AT_ONCE = 30;
const fileOf = (url) => String(url).split('?')[0];
const last = (key) => String(key).split('/').pop();

/**
 * The same value with every Shopify photo in it changed for what photoFor
 * says: another address, null when the photo is gone, undefined to leave it.
 */
function changed(value, photoFor) {
    if (typeof value === 'string') {
        const photo = isOld(value) ? photoFor(value) : undefined;
        return photo === undefined ? value : photo;
    }
    if (Array.isArray(value)) {
        return value.map((v) => [v, changed(v, photoFor)]).filter(([was, is]) => is !== null || was === null).map(([, is]) => is);
    }
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, changed(v, photoFor)]));
    return value;
}

/**
 * A photo of something that is no longer in the shop: copied to our storage,
 * or null when Shopify has not got it either. Undefined when that could not be
 * found out, so that it is tried again.
 */
async function rescue(file) {
    if (!OLD_FILE.test(file)) return undefined;
    try {
        const res = await fetch(file, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
        if (res.status === 404 || res.status === 410) return null;
        if (!res.ok || !uploadsConfigured) return undefined;
        const name = `old-${crypto.createHash('sha1').update(file).digest('hex').slice(0, 16)}`;
        const stored = await storePhoto(file, name);
        return await makeSizes(stored.url) ? stored.url : undefined;
    } catch (err) {
        console.error('Old photo not copied:', err.message);
        return undefined;
    }
}

/**
 * Orders and wishlists keep the photo's address from the day they were made.
 * Each is changed for our copy of that photo or, if the product has had new
 * photos since, for the product's first one. When the product has left the
 * shop its photo is copied, or taken out if it no longer exists: the pages
 * have something to show in its place. Safe to run again and again.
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

    const rows = [
        ...orders.map((o) => ({
            table: 'orders', column: 'items', id: o.id, text: o.items,
            make: (items, photoFor) => items.map((i) => changed(i, photoFor(ofVariant.get(String(i.variantId))))),
        })),
        ...saved.map((w) => ({
            table: 'wishlist', column: 'product_data', id: w.id, text: w.product_data,
            make: (data, photoFor) => changed(data, photoFor(ofProduct.get(String(w.product_id)))),
        })),
    ];
    const made = ({ text, make }, photoFor) => {
        try { return JSON.stringify(make(JSON.parse(text), photoFor)); } catch { return text; }
    };

    const rest = new Map();
    const photoFor = (productId) => (url) => {
        const ours = same.get(fileOf(url)) || firstOf(productId);
        if (!ours && !rest.has(fileOf(url))) rest.set(fileOf(url), undefined);
        return ours || rest.get(fileOf(url));
    };
    for (const row of rows) made(row, photoFor); // finds out which are left over
    for (const file of [...rest.keys()].slice(0, AT_ONCE)) rest.set(file, await rescue(file));

    let done = 0;
    let left = 0;
    for (const row of rows) {
        const text = made(row, photoFor);
        if (text.includes(OLD)) left += 1;
        if (text === row.text) continue;
        // Only if nobody has changed the row since it was read.
        const { rowCount } = await run(
            `UPDATE ${row.table} SET ${row.column} = $1 WHERE id = $2 AND ${row.column} = $3`, [text, row.id, row.text]
        );
        done += rowCount;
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
