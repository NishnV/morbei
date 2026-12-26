import crypto from 'node:crypto';

/**
 * Signing for direct-to-Cloudinary uploads.
 *
 * The browser still sends the file straight to Cloudinary — a clip of a
 * damaged garment can be tens of megabytes and has no business travelling
 * through Railway — but it can no longer do so on its own.
 *
 * It used to upload against an *unsigned* preset, which is by definition an
 * open endpoint: the cloud name and preset name are both readable in the page
 * source, so anyone could POST arbitrary files into the account without ever
 * visiting the shop. The 25MB check in the client stopped nothing, because
 * the client is the part an abuser replaces. The preset's own limits were the
 * only real defence, and limits are not access control.
 *
 * Now each upload needs a signature this server produces, and this server
 * only produces one for a caller who has already proved an order number and
 * the email on it. The API secret never leaves Railway.
 */

const CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME;
const API_KEY = process.env.CLOUDINARY_API_KEY;
const API_SECRET = process.env.CLOUDINARY_API_SECRET;
const UPLOAD_PRESET = process.env.CLOUDINARY_UPLOAD_PRESET || 'return';
const FOLDER = process.env.CLOUDINARY_FOLDER || 'morbei/returns';

/**
 * All three are needed. With only the cloud name the old unsigned path would
 * still have worked; this is deliberately stricter, so a half-configured
 * deployment turns uploads off rather than quietly falling back to the open
 * endpoint it is meant to replace.
 */
export const uploadsConfigured = Boolean(CLOUD_NAME && API_KEY && API_SECRET);

/**
 * Cloudinary's scheme: sort the parameters by name, join as a query string,
 * append the API secret, and SHA-1 the result. `file`, `api_key`,
 * `resource_type` and `cloud_name` are excluded by their spec.
 */
function sign(params) {
    const toSign = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
    return crypto.createHash('sha1').update(toSign + API_SECRET).digest('hex');
}

/**
 * Everything signed here is therefore fixed: a caller cannot move the upload
 * to another folder or swap the preset without invalidating the signature.
 */
export function signUpload() {
    if (!uploadsConfigured) return null;

    const params = {
        folder: FOLDER,
        timestamp: Math.floor(Date.now() / 1000),
        upload_preset: UPLOAD_PRESET,
    };

    const signature = sign(params);

    return {
        cloudName: CLOUD_NAME,
        apiKey: API_KEY,
        uploadPreset: UPLOAD_PRESET,
        folder: FOLDER,
        timestamp: params.timestamp,
        signature,
    };
}

/* ── Product photos ── */

const PRODUCT_FOLDER = 'morbei/products';
const SITE_FOLDER = 'morbei/site';
const NEWSLETTER_FOLDER = 'morbei/newsletter';

/** For the dashboard's own uploads: pictures only, into one folder. */
function signPhotoUpload(folder) {
    if (!uploadsConfigured) return null;
    const params = {
        allowed_formats: 'jpg,png,webp,avif,heic',
        folder,
        timestamp: Math.floor(Date.now() / 1000),
    };
    return { cloudName: CLOUD_NAME, fields: { ...params, api_key: API_KEY, signature: sign(params) } };
}
export const signProductUpload = () => signPhotoUpload(PRODUCT_FOLDER);
export const signSiteUpload = () => signPhotoUpload(SITE_FOLDER);
export const signNewsletterUpload = () => signPhotoUpload(NEWSLETTER_FOLDER);

/** Whether a photo address is one of ours, before it is written down. */
function isOurs(url, folder) {
    return typeof url === 'string' && url.length < 500
        && url.startsWith(`https://res.cloudinary.com/${CLOUD_NAME}/image/upload/`)
        && url.includes(`/${folder}/`) && !/[\s"'<>]/.test(url);
}
export const isProductPhoto = (url) => isOurs(url, PRODUCT_FOLDER);
export const isSitePhoto = (url) => isOurs(url, SITE_FOLDER);
export const isNewsletterPhoto = (url) => isOurs(url, NEWSLETTER_FOLDER);

/**
 * Have Cloudinary fetch a photo from another address. The name is fixed by
 * the caller, so doing it twice replaces the file instead of adding a second.
 */
export async function storePhoto(sourceUrl, name, folder = PRODUCT_FOLDER) {
    const params = { public_id: `${folder}/${name}`, timestamp: Math.floor(Date.now() / 1000) };
    const body = new FormData();
    for (const [k, v] of Object.entries({ ...params, api_key: API_KEY, signature: sign(params), file: sourceUrl })) {
        body.append(k, v);
    }
    const res = await fetch(`https://api.cloudinary.com/v1_1/${CLOUD_NAME}/image/upload`, {
        method: 'POST', body, signal: AbortSignal.timeout(60000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.secure_url) throw new Error(`Cloudinary ${res.status}: ${data?.error?.message || 'no answer'}`);
    return { url: data.secure_url, width: data.width, height: data.height };
}

/** Keep in step with SIZES in src/utils/shopifyImage.js. */
const SIZES = [200, 400, 600, 800, 1200, 1600, 2000];
/** The top of the homepage fills the screen, so it needs one more. */
export const SITE_SIZES = [...SIZES, 2400];

/** Ask for a photo in every size the shop shows. True once all of them exist. */
export async function makeSizes(url, sizes = SIZES) {
    for (const width of sizes) {
        try {
            const res = await fetch(url.replace('/image/upload/', `/image/upload/c_limit,w_${width},f_webp,q_auto/`), {
                signal: AbortSignal.timeout(30000),
            });
            await res.arrayBuffer();
            if (!res.ok) return false;
        } catch {
            return false;
        }
    }
    return true;
}
