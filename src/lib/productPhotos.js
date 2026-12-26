import { adminAPI } from './api';

/** The free plan refuses photos over 25 megapixels or 10MB. */
const MAX_PIXELS = 24e6;
const MAX_BYTES = 9.5 * 1024 * 1024;

/** A photo straight off the camera is over the limit, so it is made smaller here first. */
async function fitted(file) {
    let picture;
    try {
        picture = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
        return file; // a kind this browser cannot open; the storage may still take it
    }
    const pixels = picture.width * picture.height;
    if (pixels <= MAX_PIXELS && file.size <= MAX_BYTES) return file;
    const scale = Math.min(1, Math.sqrt(MAX_PIXELS / pixels));
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(picture.width * scale);
    canvas.height = Math.floor(picture.height * scale);
    canvas.getContext('2d').drawImage(picture, 0, 0, canvas.width, canvas.height);
    const smaller = await new Promise((done) => { canvas.toBlob(done, 'image/jpeg', 0.92); });
    return smaller || file;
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
    const { secure_url: url, width, height } = await send(file, await fitted(file), sign, 'image');
    return { url, width, height };
}
export const uploadProductPhoto = (file, token) => upload(file, () => adminAPI.products.signPhoto(token));
export const uploadNewsletterPhoto = (file, token) => upload(file, () => adminAPI.newsletter.signPhoto(token));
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
 * A background's average colour, and whether black or white text reads better
 * on it. Read from the stored copy, since a browser cannot open every kind of
 * file it can upload.
 */
export async function groundOf(url) {
    const picture = new Image();
    picture.crossOrigin = 'anonymous';
    picture.src = thumb(url, 200);
    await picture.decode();
    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 32;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(picture, 0, 0, 32, 32);
    const { data } = ctx.getImageData(0, 0, 32, 32);
    const rgb = [0, 0, 0];
    data.forEach((v, i) => { if (i % 4 < 3) rgb[i % 4] += v / 1024; });
    const light = rgb.map((v) => (v / 255) ** 2.2).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    return {
        ground: `#${rgb.map((v) => Math.min(255, Math.round(v)).toString(16).padStart(2, '0')).join('')}`,
        ink: light > 0.18 ? 'dark' : 'light',
    };
}

/** A small version for the dashboard, from wherever the photo is now. */
export function thumb(url, width = 200) {
    if (!url) return '';
    if (url.includes('res.cloudinary.com')) return url.replace('/image/upload/', `/image/upload/c_limit,w_${width},f_webp,q_auto/`);
    if (url.includes('cdn.shopify.com')) return `${url}${url.includes('?') ? '&' : '?'}width=${width}`;
    return url;
}
