import { pool, all, withTransaction } from '../db/pg.js';
import { readCatalogue } from './shopify-admin.js';
import { productColours } from './shopify-storefront.js';
import { storePhoto, isProductPhoto, uploadsConfigured } from './cloudinary.js';

/**
 * Our own copy of the products, which will replace Shopify's.
 *
 * Nothing a customer sees reads these tables yet. Until the shop is switched
 * over, Shopify is what sells and what counts stock, so a copy can be taken
 * as often as wanted: products untouched here follow Shopify in everything,
 * and products edited here keep their edits and take only the stock.
 */

const paise = (amount) => Math.round(Number(amount) * 100);
const lastPart = (gid) => String(gid).split('/').pop();

/* ── Descriptions: stored as HTML, written in the dashboard as plain text ── */

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

export function htmlToText(html) {
    return String(html || '')
        .replace(/\r?\n/g, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|h[1-6])>/gi, '\n\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (e) => ENTITIES[e])
        .replace(/[ \t]*\n[ \t]*/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

export function textToHtml(text) {
    const safe = String(text || '').replace(/\r\n/g, '\n').trim()
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    if (!safe) return '';
    return safe.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('');
}

/* ── Copying from Shopify ── */

/** A Shopify product in our shape, or an error for one we have no place for. */
function fromShopify(p, colours) {
    const unknown = new Set();
    const variants = p.variants.map((v, position) => {
        const options = Object.fromEntries(v.selectedOptions.map((o) => [o.name.toLowerCase(), o.value]));
        for (const o of v.selectedOptions) {
            if (!/^(size|colou?r)$/i.test(o.name) && o.value !== 'Default Title') unknown.add(o.name);
        }
        return {
            shopifyId: v.id,
            size: options.size || '',
            color: options.color || options.colour || '',
            price: paise(v.price),
            compareAt: v.compareAtPrice && paise(v.compareAtPrice) > paise(v.price) ? paise(v.compareAtPrice) : null,
            stock: Number(v.inventoryQuantity) || 0,
            oversell: v.inventoryPolicy === 'CONTINUE',
            sku: v.sku || '',
            position,
        };
    });
    if (unknown.size) throw new Error(`it has a choice other than size and colour (${[...unknown].join(', ')})`);

    const names = [...new Set(variants.map((v) => v.color).filter(Boolean))];
    const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
    const colors = names.map((name, i) => {
        // By name first. Position only when the two lists are the same
        // length, since otherwise it would be a guess.
        const match = colours.find((c) => same(c.label, name)) || (colours.length === names.length ? colours[i] : null);
        return { name, hex: /^#[0-9a-f]{6}$/i.test(match?.hex || '') ? match.hex : '' };
    });

    return {
        shopifyId: p.id,
        handle: p.handle,
        title: p.title,
        status: p.status === 'ACTIVE' ? 'active' : 'hidden',
        descriptionHtml: p.descriptionHtml || '',
        vendor: p.vendor || '',
        productType: p.productType || '',
        tags: p.tags || [],
        seoTitle: p.seo?.title || '',
        seoDescription: p.seo?.description || '',
        details: Object.fromEntries(p.metafields.map((m) => [m.key, m.value])),
        colors,
        createdAt: p.createdAt,
        variants,
        images: p.media.filter((m) => m.image?.url).map((m, position) => ({
            shopifyId: m.id, sourceUrl: m.image.url, alt: m.alt || '', width: m.image.width, height: m.image.height, position,
        })),
        otherMedia: p.media.filter((m) => !m.image?.url).length,
    };
}

async function saveCopy(db, p) {
    const found = (await db.query('SELECT id, edited_at FROM products WHERE shopify_id = $1 FOR UPDATE', [p.shopifyId])).rows[0];
    const keep = Boolean(found?.edited_at);
    let id = found?.id;

    if (!keep) {
        const values = [p.shopifyId, p.handle, p.title, p.status, p.descriptionHtml, p.vendor, p.productType,
            JSON.stringify(p.tags), p.seoTitle, p.seoDescription, JSON.stringify(p.details), JSON.stringify(p.colors), p.createdAt];
        id = (await db.query(
            `INSERT INTO products (shopify_id, handle, title, status, description_html, vendor, product_type,
                                   tags, seo_title, seo_description, details, colors, created_at, copied_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now())
             ON CONFLICT (shopify_id) DO UPDATE SET
                handle = EXCLUDED.handle, title = EXCLUDED.title, status = EXCLUDED.status,
                description_html = EXCLUDED.description_html, vendor = EXCLUDED.vendor,
                product_type = EXCLUDED.product_type, tags = EXCLUDED.tags, seo_title = EXCLUDED.seo_title,
                seo_description = EXCLUDED.seo_description, details = EXCLUDED.details, colors = EXCLUDED.colors,
                created_at = EXCLUDED.created_at, copied_at = now(), version = products.version + 1
             RETURNING id`, values
        )).rows[0].id;
    } else {
        await db.query('UPDATE products SET copied_at = now() WHERE id = $1', [id]);
    }

    for (const v of p.variants) {
        await db.query(
            `INSERT INTO product_variants (product_id, shopify_id, size, color, price_paise, compare_at_paise, stock, oversell, sku, position)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             ON CONFLICT (shopify_id) DO UPDATE SET stock = EXCLUDED.stock, oversell = EXCLUDED.oversell
             ${keep ? '' : `, product_id = EXCLUDED.product_id, size = EXCLUDED.size, color = EXCLUDED.color,
                price_paise = EXCLUDED.price_paise, compare_at_paise = EXCLUDED.compare_at_paise,
                sku = EXCLUDED.sku, position = EXCLUDED.position`}`,
            [id, v.shopifyId, v.size, v.color, v.price, v.compareAt, v.stock, v.oversell, v.sku, v.position]
        );
    }
    if (keep) return { id, keep };

    await db.query(
        'DELETE FROM product_variants WHERE product_id = $1 AND (shopify_id IS NULL OR shopify_id <> ALL($2))',
        [id, p.variants.map((v) => v.shopifyId)]
    );
    for (const m of p.images) {
        // A photo replaced in Shopify keeps its id and changes its address,
        // so a new address means it has to be fetched again.
        await db.query(
            `INSERT INTO product_images (product_id, shopify_id, source_url, alt, width, height, position)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (product_id, shopify_id) DO UPDATE SET
                url = CASE WHEN product_images.source_url = EXCLUDED.source_url THEN product_images.url END,
                source_url = EXCLUDED.source_url, alt = EXCLUDED.alt, position = EXCLUDED.position`,
            [id, m.shopifyId, m.sourceUrl, m.alt, m.width, m.height, m.position]
        );
    }
    await db.query(
        'DELETE FROM product_images WHERE product_id = $1 AND (shopify_id IS NULL OR shopify_id <> ALL($2))',
        [id, p.images.map((m) => m.shopifyId)]
    );
    return { id, keep };
}

/**
 * Take a copy. The words, prices and stock are saved together or not at all;
 * the photos follow in the background, because there are dozens and each is
 * a separate trip.
 *
 * @param {number|null} resetId a product whose edits should be dropped first
 */
export async function copyFromShopify(resetId = null) {
    const [{ products, collections }, colours] = await Promise.all([readCatalogue(), productColours()]);
    if (products.length === 0) throw new Error('Shopify returned no products');

    const problems = [];
    const ready = [];
    for (const p of products) {
        try {
            const ours = fromShopify(p, colours.get(p.id) || []);
            if (ours.otherMedia) problems.push(`${p.title}: ${ours.otherMedia} video or 3D file was left out. Only photos are copied.`);
            ready.push(ours);
        } catch (err) {
            problems.push(`${p.title} was not copied: ${err.message}.`);
        }
    }

    const kept = await withTransaction(async (db) => {
        // Two copies at once would delete each other's rows halfway through.
        await db.query("SELECT pg_advisory_xact_lock(hashtext('catalogue-copy'))");
        if (resetId) await db.query('UPDATE products SET edited_at = NULL WHERE id = $1 AND shopify_id IS NOT NULL', [resetId]);

        const ids = new Map();
        const edited = [];
        for (const p of ready) {
            const taken = (await db.query(
                'SELECT title FROM products WHERE handle = $1 AND shopify_id IS DISTINCT FROM $2', [p.handle, p.shopifyId]
            )).rows[0];
            if (taken) {
                problems.push(`${p.title} was not copied: ${taken.title} here already uses its web address.`);
                continue;
            }
            const saved = await saveCopy(db, p);
            ids.set(p.shopifyId, saved);
            if (saved.keep) edited.push(p.title);
        }

        // First, so one deleted and made again can reuse its web address.
        await db.query('DELETE FROM collections WHERE shopify_id IS NOT NULL AND shopify_id <> ALL($1)', [collections.map((c) => c.id)]);
        for (const c of collections) {
            const { id } = (await db.query(
                `INSERT INTO collections (shopify_id, handle, title, description_html) VALUES ($1,$2,$3,$4)
                 ON CONFLICT (shopify_id) DO UPDATE SET handle = EXCLUDED.handle, title = EXCLUDED.title,
                    description_html = EXCLUDED.description_html RETURNING id`,
                [c.id, c.handle, c.title, c.descriptionHtml || '']
            )).rows[0];
            const follow = [...ids.values()].filter((p) => !p.keep).map((p) => p.id);
            await db.query('DELETE FROM collection_products WHERE collection_id = $1 AND product_id = ANY($2)', [id, follow]);
            for (const [position, gid] of c.productIds.entries()) {
                const p = ids.get(gid);
                if (p && !p.keep) {
                    await db.query('INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1,$2,$3)', [id, p.id, position]);
                }
            }
        }

        // Deleted in Shopify. Hidden rather than deleted, because old orders
        // still point at it.
        const gone = await db.query(
            `UPDATE products SET status = 'hidden', version = version + 1
              WHERE shopify_id IS NOT NULL AND shopify_id <> ALL($1) AND status = 'active' RETURNING title`,
            [products.map((p) => p.id)]
        );
        for (const g of gone.rows) problems.push(`${g.title} is no longer in Shopify, so it is hidden here.`);
        return edited;
    });

    copyPhotos();
    return { products: ready.length, sizes: ready.reduce((n, p) => n + p.variants.length, 0), kept, problems };
}

/* ── Photos ── */

const photoRun = { running: false, again: false, errors: [] };

/** Cloudinary's free plan refuses anything over 25 megapixels or 10MB. */
function fitting({ source_url: url, width, height }) {
    if (width * height <= 24e6) return url;
    const smaller = new URL(url);
    smaller.searchParams.set('width', '4000');
    return smaller.toString();
}

/**
 * Bring over every photo not in our storage yet. What is left is read from
 * the database, so a restart halfway loses nothing: the next copy carries on.
 */
export async function copyPhotos() {
    if (!uploadsConfigured) return;
    if (photoRun.running) {
        photoRun.again = true;
        return;
    }
    photoRun.running = true;
    photoRun.errors = [];
    try {
        const waiting = await all(
            `SELECT i.id, i.shopify_id, i.source_url, i.width, i.height, p.shopify_id AS product, p.title
               FROM product_images i JOIN products p ON p.id = i.product_id
              WHERE i.url IS NULL AND i.source_url IS NOT NULL ORDER BY i.product_id, i.position`
        );
        const next = async () => {
            for (let photo = waiting.shift(); photo; photo = waiting.shift()) {
                try {
                    const stored = await storePhoto(fitting(photo), `${lastPart(photo.product)}-${lastPart(photo.shopify_id)}`);
                    // Only if the photo is still the one that was fetched.
                    await pool.query(
                        'UPDATE product_images SET url = $1, width = $2, height = $3 WHERE id = $4 AND source_url = $5',
                        [stored.url, stored.width, stored.height, photo.id, photo.source_url]
                    );
                } catch (err) {
                    console.error(`photo ${photo.id} (${photo.title}) not copied:`, err.message);
                    photoRun.errors.push(photo.title);
                }
            }
        };
        await Promise.all([next(), next(), next(), next()]);
    } catch (err) {
        console.error('photo copy stopped:', err.message);
        photoRun.errors.push('The photo copy stopped early');
    } finally {
        photoRun.running = false;
    }
    if (photoRun.again) {
        photoRun.again = false;
        await copyPhotos();
    }
}

/* ── Reading ── */

export async function listCatalogue() {
    const [products, variants, images, collections, members] = await Promise.all([
        all('SELECT * FROM products ORDER BY created_at DESC, id DESC'),
        all('SELECT * FROM product_variants ORDER BY position, id'),
        all('SELECT * FROM product_images ORDER BY position, id'),
        all('SELECT id, handle, title FROM collections ORDER BY title'),
        all('SELECT collection_id, product_id FROM collection_products'),
    ]);
    const by = (rows) => {
        const map = new Map();
        for (const r of rows) map.set(r.product_id, [...(map.get(r.product_id) || []), r]);
        return (id) => map.get(id) || [];
    };
    const [variantsOf, imagesOf, collectionsOf] = [by(variants), by(images), by(members)];
    return {
        products: products.map((p) => ({
            id: p.id,
            version: p.version,
            fromShopify: Boolean(p.shopify_id),
            edited: Boolean(p.edited_at),
            handle: p.handle,
            title: p.title,
            status: p.status,
            description: htmlToText(p.description_html),
            seoTitle: p.seo_title,
            seoDescription: p.seo_description,
            details: p.details,
            colors: p.colors,
            variants: variantsOf(p.id).map((v) => ({
                id: v.id, size: v.size, color: v.color, stock: v.stock, fromShopify: Boolean(v.shopify_id),
                price: Number(v.price_paise) / 100,
                compareAt: v.compare_at_paise == null ? null : Number(v.compare_at_paise) / 100,
            })),
            images: imagesOf(p.id).map((i) => ({ id: i.id, url: i.url || i.source_url, alt: i.alt, stored: Boolean(i.url) })),
            collectionIds: collectionsOf(p.id).map((m) => m.collection_id),
        })),
        collections,
        photos: {
            running: photoRun.running,
            left: images.filter((i) => !i.url).length,
            failed: [...new Set(photoRun.errors)],
            configured: uploadsConfigured,
        },
        copiedAt: products.reduce((latest, p) => (p.copied_at > latest ? p.copied_at : latest), null),
    };
}

/* ── Editing ── */

class Refused extends Error {}
const refuse = (message) => { throw new Refused(message); };

const words = (value, max, what) => {
    const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
    if (text.length > max) refuse(`${what} is too long.`);
    return text;
};
const rupees = (value, what) => {
    const n = Number(value);
    if (value === '' || value == null || !Number.isFinite(n) || n <= 0 || n > 1000000) refuse(`${what} needs a price.`);
    return Math.round(n * 100);
};

async function freeHandle(db, title) {
    const base = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'product';
    const used = new Set((await db.query('SELECT handle FROM products WHERE handle = $1 OR handle LIKE $2', [base, `${base}-%`])).rows.map((r) => r.handle));
    for (let n = 1; ; n += 1) {
        const handle = n === 1 ? base : `${base}-${n}`;
        if (!used.has(handle)) return handle;
    }
}

/** A refusal becomes { error } for the person; anything else is a fault. */
const answer = async (work) => {
    try {
        return await work();
    } catch (err) {
        if (err instanceof Refused) return { error: err.message };
        throw err;
    }
};

/** Starts hidden, and stays so until it has a size and a photo. */
export const createProduct = (body) => answer(() => withTransaction(async (db) => {
    const title = words(body?.title, 120, 'The name');
    if (!title) refuse('Give the product a name.');
    const { id } = (await db.query(
        "INSERT INTO products (handle, title, vendor, edited_at) VALUES ($1, $2, 'Morbei', now()) RETURNING id",
        [await freeHandle(db, title), title]
    )).rows[0];
    return { id };
}));

export const updateProduct = (id, body) => answer(() => withTransaction(async (db) => {
    const now = (await db.query('SELECT * FROM products WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!now) refuse('That product no longer exists.');
    if (now.version !== Number(body.version)) {
        refuse('This product changed while you were editing it. Press CANCEL, open it again and redo your change.');
    }

    const title = words(body.title, 120, 'The name');
    if (!title) refuse('Give the product a name.');
    const status = body.status === 'active' ? 'active' : 'hidden';
    const description = words(body.description, 5000, 'The description');
    const details = { ...now.details };
    for (const [key, what] of [['product_measurement', 'The size chart'], ['composition_and_care', 'Composition and care'], ['shipping', 'Shipping']]) {
        details[key] = words(body.details?.[key], 5000, what);
    }

    const colors = (Array.isArray(body.colors) ? body.colors : []).slice(0, 20).map((c) => {
        const name = words(c?.name, 40, 'A colour name');
        if (!name) refuse('Every colour needs a name.');
        return { name, hex: /^#[0-9a-f]{6}$/i.test(c?.hex || '') ? c.hex : '' };
    });
    const colorNames = colors.map((c) => c.name);
    if (new Set(colorNames.map((n) => n.toLowerCase())).size !== colorNames.length) refuse('Two colours have the same name.');

    const have = new Map((await db.query('SELECT * FROM product_variants WHERE product_id = $1', [id])).rows.map((v) => [v.id, v]));
    const variants = (Array.isArray(body.variants) ? body.variants : []).slice(0, 200).map((v) => {
        const old = v?.id == null ? null : have.get(Number(v.id));
        if (v?.id != null && !old) refuse('One of the sizes no longer exists. Open the product again.');
        const size = old?.shopify_id ? old.size : words(v.size, 20, 'A size').toUpperCase();
        if (!size && !old?.shopify_id) refuse('Every size needs a name.');
        const color = words(v.color, 40, 'A colour name');
        if (color ? !colorNames.includes(color) : colors.length) refuse(`Size ${size} needs one of the colours above.`);
        const label = `Size ${size}`;
        const price = rupees(v.price, label);
        const compareAt = v.compareAt === '' || v.compareAt == null ? null : rupees(v.compareAt, label);
        if (compareAt !== null && compareAt <= price) refuse(`${label}: the old price must be higher than the price.`);
        // Shopify is still selling these and counting them down, so a
        // number typed here would be wrong by the next order.
        const stock = old?.shopify_id ? old.stock : Number(v.stock === '' ? 0 : v.stock);
        if (!old?.shopify_id && (!Number.isInteger(stock) || stock < 0 || stock > 100000)) refuse(`${label}: stock must be a whole number.`);
        return { id: old?.id, size, color, price, compareAt, stock };
    });
    const pairs = variants.map((v) => `${v.size}|${v.color}`.toLowerCase());
    if (new Set(pairs).size !== pairs.length) refuse('The same size is listed twice.');
    const staying = new Set(variants.map((v) => v.id));
    for (const v of have.values()) {
        if (v.shopify_id && !staying.has(v.id)) refuse(`Size ${v.size} is on past orders, so it cannot be removed.`);
    }

    const pictures = new Map((await db.query('SELECT * FROM product_images WHERE product_id = $1', [id])).rows.map((i) => [i.id, i]));
    const images = (Array.isArray(body.images) ? body.images : []).slice(0, 40).map((i) => {
        const alt = words(i?.alt, 300, 'A photo description');
        if (i?.id != null) {
            if (!pictures.has(Number(i.id))) refuse('One of the photos no longer exists. Open the product again.');
            return { id: Number(i.id), alt };
        }
        if (!isProductPhoto(i?.url)) refuse('One of the photos did not upload properly. Remove it and add it again.');
        const side = (n) => (Number.isInteger(n) && n > 0 && n < 50000 ? n : null);
        return { url: i.url, alt, width: side(i.width), height: side(i.height) };
    });

    if (status === 'active' && (!variants.length || !images.length)) {
        refuse('A product needs at least one size and one photo before it can be in the shop.');
    }

    await db.query(
        `UPDATE products SET title = $2, status = $3, description_html = $4, seo_title = $5, seo_description = $6,
                details = $7, colors = $8, edited_at = now(), version = version + 1 WHERE id = $1`,
        [id, title, status,
            // Untouched words keep the formatting they came with.
            description === htmlToText(now.description_html) ? now.description_html : textToHtml(description),
            words(body.seoTitle, 200, 'The Google title'), words(body.seoDescription, 500, 'The Google description'),
            JSON.stringify(details), JSON.stringify(colors)]
    );

    await db.query('DELETE FROM product_variants WHERE product_id = $1 AND id <> ALL($2)', [id, variants.map((v) => v.id).filter(Boolean)]);
    for (const [position, v] of variants.entries()) {
        const values = [id, v.size, v.color, v.price, v.compareAt, v.stock, position];
        if (v.id) {
            await db.query(
                `UPDATE product_variants SET size = $2, color = $3, price_paise = $4, compare_at_paise = $5, stock = $6, position = $7
                  WHERE product_id = $1 AND id = $8`, [...values, v.id]
            );
        } else {
            await db.query(
                `INSERT INTO product_variants (product_id, size, color, price_paise, compare_at_paise, stock, position)
                 VALUES ($1,$2,$3,$4,$5,$6,$7)`, values
            );
        }
    }

    await db.query('DELETE FROM product_images WHERE product_id = $1 AND id <> ALL($2)', [id, images.map((i) => i.id).filter(Boolean)]);
    for (const [position, i] of images.entries()) {
        if (i.id) await db.query('UPDATE product_images SET alt = $1, position = $2 WHERE id = $3', [i.alt, position, i.id]);
        else {
            await db.query(
                'INSERT INTO product_images (product_id, url, alt, width, height, position) VALUES ($1,$2,$3,$4,$5,$6)',
                [id, i.url, i.alt, i.width, i.height, position]
            );
        }
    }

    // A product already in a collection keeps its place there; one being
    // added goes to the end.
    const wanted = (Array.isArray(body.collectionIds) ? body.collectionIds : []).map(Number).filter(Number.isInteger);
    await db.query('DELETE FROM collection_products WHERE product_id = $1 AND collection_id <> ALL($2)', [id, wanted]);
    await db.query(
        `INSERT INTO collection_products (collection_id, product_id, position)
         SELECT c.id, $1, COALESCE((SELECT max(position) + 1 FROM collection_products WHERE collection_id = c.id), 0)
           FROM collections c WHERE c.id = ANY($2)
         ON CONFLICT DO NOTHING`, [id, wanted]
    );
    return { ok: true };
}));

/** Only ones made here: anything that came from Shopify may be on an order. */
export async function deleteProduct(id) {
    const { rowCount } = await pool.query('DELETE FROM products WHERE id = $1 AND shopify_id IS NULL', [id]);
    return rowCount > 0;
}
