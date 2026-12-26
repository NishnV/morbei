import { adminAPI } from './api';
import { cutOut, isClear } from './cutout';

/** The free plan refuses photos over 25 megapixels or 10MB. */
const MAX_PIXELS = 24e6;
const MAX_BYTES = 9.5 * 1024 * 1024;

function drawn(picture, width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(width));
    canvas.height = Math.max(1, Math.floor(height));
    canvas.getContext('2d').drawImage(picture, 0, 0, canvas.width, canvas.height);
    return canvas;
}
const pixels = (canvas) => canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
const saved = (canvas, type) => new Promise((done) => { canvas.toBlob(done, type, 0.92); });

/**
 * A photo straight off the camera is over the limit, so it is made smaller here
 * first. `clear` says whether it has a see-through background, which JPEG loses.
 */
async function fitted(file) {
    let picture;
    try {
        picture = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
        return { content: file, clear: false }; // a kind this browser cannot open; the storage may still take it
    }
    const { width, height } = picture;
    const small = Math.min(1, 200 / Math.max(width, height));
    const clear = file.type !== 'image/jpeg' && isClear(pixels(drawn(picture, width * small, height * small)));
    if (width * height <= MAX_PIXELS && file.size <= MAX_BYTES) return { content: file, clear };
    // A PNG is several times the size of a JPEG, so it has to come down further.
    const scale = Math.min(1, clear ? 2000 / Math.max(width, height) : Math.sqrt(MAX_PIXELS / (width * height)));
    const smaller = await saved(drawn(picture, width * scale, height * scale), clear ? 'image/png' : 'image/jpeg');
    return { content: smaller || file, clear };
}

/** Straight from this computer to the photo storage, once our server has signed for it. */
async function send(file, content, sign, kind) {
    const { cloudName, fields } = await sign();
    const body = new FormData();
    body.append('file', content, file.name);
    for (const [key, value] of Object.entries(fields)) body.append(key, value);
    const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/${kind}/upload`, { method: 'POST', body });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.secure_url) throw new Error(`${file.name}: ${data?.error?.message || 'the upload failed'}`);
    return data;
}
async function upload(file, sign) {
    const { content, clear } = await fitted(file);
    const { secure_url: url, width, height } = await send(file, content, sign, 'image');
    return { url, width, height, clear };
}
export const uploadProductPhoto = (file, token) => upload(file, () => adminAPI.products.signPhoto(token));
export const uploadNewsletterPhoto = (file, token) => upload(file, () => adminAPI.newsletter.signPhoto(token));

async function opened(src) {
    const picture = new Image();
    picture.crossOrigin = 'anonymous';
    picture.src = src;
    await picture.decode();
    return picture;
}

/**
 * The same photo with its plain background cut away, as a new upload. One that
 * is see-through already comes back as it is.
 */
export async function clearNewsletterPhoto(url, token) {
    // The file itself, since a copy in another size takes the storage several
    // seconds to make. A copy only for a kind this browser cannot open.
    const picture = await opened(url)
        .catch(() => opened(url.replace('/image/upload/', '/image/upload/c_limit,w_1400,f_png/')))
        .catch(() => { throw new Error('That photo could not be opened here. Upload it with UPLOAD PHOTO, then try again.'); });
    const scale = Math.min(1, 1400 / picture.naturalWidth, 2100 / picture.naturalHeight);
    const canvas = drawn(picture, picture.naturalWidth * scale, picture.naturalHeight * scale);
    const photo = pixels(canvas);
    if (isClear(photo)) return url;
    const cut = cutOut(photo);
    if (!cut) throw new Error('This photo has no plain background to remove. It works on one item against a single flat colour.');
    canvas.getContext('2d').putImageData(new ImageData(cut.data, cut.width, cut.height), 0, 0);
    const file = new File([await saved(canvas, 'image/png')], 'cutout.png', { type: 'image/png' });
    return (await uploadNewsletterPhoto(file, token)).url;
}

/**
 * The first of a product's photos with a plain background, cut out: its main one
 * is usually on a model, and the flat one further down. Each is tried small
 * first, which is quick. As a new upload, so the shop's own stay as they are.
 */
export async function clearProductPhoto(urls, token) {
    for (const url of urls) {
        const picture = await opened(thumb(url, 200)).catch(() => null);
        if (!picture) continue;
        const small = pixels(drawn(picture, picture.naturalWidth, picture.naturalHeight));
        const clear = isClear(small);
        if (!clear && !cutOut(small)) continue;
        if (!clear) return clearNewsletterPhoto(url, token);
        const file = new File([await (await fetch(url)).blob()], 'cutout.png', { type: 'image/png' });
        return (await uploadNewsletterPhoto(file, token)).url;
    }
    throw new Error('no plain background in any of its photos');
}
export const uploadSitePhoto = (file, token) => upload(file, () => adminAPI.sitePhotos.sign(token));

/* Every play uses some of the storage's monthly allowance, so a clip is short. */
const VIDEO_SECONDS = 30;
const VIDEO_BYTES = 100 * 1000 * 1000;
const tooLong = (file, seconds) => {
    if (seconds > VIDEO_SECONDS + 0.5) {
        throw new Error(`${file.name} is ${Math.round(seconds)} seconds long. Cut it to ${VIDEO_SECONDS} seconds or less.`);
    }
};

/** Its length, or 0 when this browser cannot open that kind. */
const secondsOf = (file) => new Promise((done) => {
    const video = document.createElement('video');
    const end = (seconds) => { clearTimeout(timer); URL.revokeObjectURL(video.src); done(Number.isFinite(seconds) ? seconds : 0); };
    const timer = setTimeout(() => end(0), 5000);
    video.preload = 'metadata';
    video.onloadedmetadata = () => end(video.duration);
    video.onerror = () => end(0);
    video.src = URL.createObjectURL(file);
});

export async function uploadSiteVideo(file, token) {
    if (file.size > VIDEO_BYTES) throw new Error(`${file.name} is ${Math.round(file.size / 1e6)} MB. The most a video can be is 100 MB.`);
    tooLong(file, await secondsOf(file));
    const { secure_url: url, width, height, duration } = await send(file, file, () => adminAPI.sitePhotos.signVideo(token), 'video');
    tooLong(file, duration);
    return { url, width, height };
}

/**
 * What a background looks like behind a newsletter: `fill`, stretched over all of
 * it, and `whole`, all of it at one end with its own plain colour carrying on for
 * the rest, or null when it has no plain edge to carry on from. Each with its
 * colour, and whether black or white text reads better on that. Read from the stored copy, since a browser cannot open every kind of
 * file it can upload.
 */
export async function groundOf(url) {
    const picture = await opened(thumb(url, 200));
    const { data, width: w, height: h } = pixels(drawn(picture, picture.naturalWidth, picture.naturalHeight));
    const average = (from, to) => {
        const rgb = [0, 0, 0];
        for (let i = from * w * 4; i < to * w * 4; i++) if (i % 4 < 3) rgb[i % 4] += data[i] / ((to - from) * w);
        return rgb;
    };
    const look = (rgb) => {
        const light = rgb.map((v) => (v / 255) ** 2.2).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
        return {
            ground: `#${rgb.map((v) => Math.min(255, Math.round(v)).toString(16).padStart(2, '0')).join('')}`,
            ink: light > 0.18 ? 'dark' : 'light',
        };
    };

    const strip = Math.max(2, Math.round(h * 0.03));
    const from = (fit) => {
        const edge = fit === 'bottom' ? average(0, strip) : average(h - strip, h);
        // How far the plain part goes, in rows, over some of the width.
        const plain = (left, right) => {
            for (let row = 0; row < h; row++) {
                const y = fit === 'bottom' ? row : h - 1 - row;
                for (let x = Math.floor(w * left); x < w * right; x++) {
                    const i = (y * w + x) * 4;
                    if (Math.hypot(data[i] - edge[0], data[i + 1] - edge[1], data[i + 2] - edge[2]) > 20) return row;
                }
            }
            return h;
        };
        const all = plain(0, 1);
        if (all < strip || all === h) return null;
        // On a wide screen the last lines are narrow, so only the middle can be in their way.
        const room = (rows) => Math.min(150, Math.ceil(((h - rows) / w) * 100));
        return { ...look(edge), fit, rooms: [room(all), room(plain(0.3, 0.7))] };
    };
    return { fill: { ...look(average(0, h)), fit: undefined, rooms: undefined }, whole: from('bottom') || from('top') };
}

/** A small version for the dashboard, from wherever the photo is now. */
export function thumb(url, width = 200) {
    if (!url) return '';
    if (url.includes('res.cloudinary.com')) return url.replace('/image/upload/', `/image/upload/c_limit,w_${width},f_webp,q_auto/`);
    if (url.includes('cdn.shopify.com')) return `${url}${url.includes('?') ? '&' : '?'}width=${width}`;
    return url;
}
