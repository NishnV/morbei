/**
 * Product photos at the size they are shown.
 *
 * Every image in the app was previously rendered from the raw Shopify CDN URL,
 * which serves the original upload — typically 2000-3000px and several hundred
 * KB. A 400px-wide grid tile on a phone was downloading roughly twenty times
 * the pixels it could display.
 *
 * Photos live in two places while the shop moves off Shopify: its CDN, and our
 * own storage at Cloudinary. Both resize on request. Any other address (local
 * /placeholder.png, imported assets) passes through untouched.
 */

const CDN_HOST = 'cdn.shopify.com';
const OWN_PHOTO = /^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/(?=v\d+\/morbei\/(products|site)\/)/;

/**
 * The sizes our own photos are made in. A new size takes Cloudinary about a
 * second, so the server asks for all of these in advance, and a page is only
 * ever given one of them. Always WebP, because leaving the format to Cloudinary
 * gives iPhones another one, which is larger and would not be ready.
 * Keep in step with SIZES and SITE_SIZES in server/services/cloudinary.js.
 */
const SIZES = [200, 400, 600, 800, 1200, 1600, 2000];
/** The homepage and About photos also come larger. */
const SITE_SIZES = [...SIZES, 2400];
const madeSize = (url, width) => {
    const sizes = url.includes('/morbei/site/') ? SITE_SIZES : SIZES;
    return sizes.find((s) => s >= width) || sizes[sizes.length - 1];
};

/** Widths worth generating for a full-bleed or grid image. */
export const DEFAULT_WIDTHS = [400, 600, 800, 1200, 1600];

function isShopifyCdn(url) {
    return typeof url === 'string' && url.includes(CDN_HOST);
}

const isOwnPhoto = (url) => typeof url === 'string' && OWN_PHOTO.test(url);

/**
 * A photo resized and re-encoded.
 * @param {string} url
 * @param {number} width  target width in CSS pixels
 * @param {{format?: 'webp'|'jpg'|null}} [opts]  null format keeps the original
 */
export function shopifyImage(url, width, { format = 'webp' } = {}) {
    if (isOwnPhoto(url)) return url.replace(OWN_PHOTO, `$&c_limit,w_${madeSize(url, width)},f_webp,q_auto/`);
    if (!isShopifyCdn(url)) return url;
    try {
        const u = new URL(url);
        u.searchParams.set('width', String(Math.round(width)));
        if (format) u.searchParams.set('format', format);
        return u.toString();
    } catch {
        return url; // malformed URL — better to serve the original than nothing
    }
}

/**
 * A srcset across the given widths, so the browser picks by viewport and DPR.
 * Returns undefined for any other URL so the attribute is simply omitted.
 */
export function shopifySrcSet(url, widths = DEFAULT_WIDTHS) {
    if (isOwnPhoto(url)) {
        return [...new Set(widths.map((w) => madeSize(url, w)))].map((w) => `${shopifyImage(url, w)} ${w}w`).join(', ');
    }
    if (!isShopifyCdn(url)) return undefined;
    return widths.map((w) => `${shopifyImage(url, w)} ${w}w`).join(', ');
}
