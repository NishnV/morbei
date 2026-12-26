/**
 * Cuts a photo out of its plain background, here in the browser.
 *
 * Works on what a shop photo is: one garment on one flat colour. The background
 * is what can be reached from the edges of the photo without crossing the
 * garment, plus any gap inside it (between a strap and a neckline) that is just
 * as flat and the same colour. A soft shadow is kept, as a shadow, so it falls on
 * whatever is put behind. `null` when the background is not plain.
 */

/**
 * How far from the background's colour a photo's edges may be and still be plain.
 * What then counts as background is set by its own grain, as white cloth on white
 * is only a few shades away.
 */
const NEAR = 20;
/** A gap inside the garment has to match far better, or white cloth would go too. */
const SAME = 6;
/**
 * A shadow is the background's own colour, only darker, and it fades slowly: a
 * few shades from one pixel to the next, where the edge of cloth jumps.
 */
const SHADE_STEP = 10;
/** How far it may lean to one colour: less where it is faint, as off-white cloth is. */
const SHADE_TINT = [0.025, 0.045];
const DARKEST = 0.55;
/** The pixels along the outline that are part garment, part background. */
const RIM = 3;
/** Grain in the background, which is not a shadow. */
const GRAIN = 0.03;

const median = (list) => list.sort((a, b) => a - b)[list.length >> 1];

export const isClear = ({ data }) => {
    let clear = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] < 128) clear++;
    return clear > data.length / 4 / 100;
};

export function cutOut({ data, width: w, height: h }) {
    const n = w * h;
    const edge = [];
    for (let x = 0; x < w; x++) edge.push(x, n - w + x);
    for (let y = 1; y < h - 1; y++) edge.push(y * w, y * w + w - 1);
    const back = [0, 1, 2].map((c) => median(edge.map((p) => data[p * 4 + c])));

    const off = new Float32Array(n);
    for (let p = 0; p < n; p++) {
        off[p] = Math.hypot(data[p * 4] - back[0], data[p * 4 + 1] - back[1], data[p * 4 + 2] - back[2]);
    }
    const plain = edge.map((p) => off[p]).filter((d) => d < NEAR).sort((a, b) => a - b);
    if (plain.length < edge.length * 0.8) return null;
    const near = Math.min(NEAR, Math.max(SAME, plain[Math.floor(plain.length * 0.98)] * 1.5 + 2));

    // 0 garment, 1 background.
    const mask = new Uint8Array(n);
    const queue = new Int32Array(n);
    const fill = (from, joins) => {
        let end = 0;
        for (const p of from) if (!mask[p] && joins(p, p)) { mask[p] = 1; queue[end++] = p; }
        for (let i = 0; i < end; i++) {
            const p = queue[i];
            const x = p % w;
            for (const q of [x > 0 ? p - 1 : p, x < w - 1 ? p + 1 : p, p >= w ? p - w : p, p < n - w ? p + w : p]) {
                if (!mask[q] && joins(q, p)) {
                    mask[q] = 1;
                    queue[end++] = q;
                }
            }
        }
        return end;
    };
    const shaded = (q, p) => {
        const parts = back.map((b, c) => data[q * 4 + c] / Math.max(b, 1));
        const most = Math.max(...parts);
        return most <= 1 && most > DARKEST && most - Math.min(...parts) < SHADE_TINT[most < 0.9 ? 1 : 0]
            && Math.abs(data[q * 4 + 1] - data[p * 4 + 1]) <= SHADE_STEP;
    };
    fill(edge, (q, p) => off[q] < near || (q !== p && shaded(q, p)));

    const smallest = n * 0.0002;
    for (let p = 0; p < n; p++) {
        if (mask[p] || off[p] >= SAME) continue;
        const size = fill([p], (q) => off[q] < SAME);
        let sum = 0;
        for (let i = 0; i < size; i++) sum += off[queue[i]];
        // Not a gap: put it back, marked so it is not tried again.
        if (size < smallest || sum / size > SAME / 2) for (let i = 0; i < size; i++) mask[queue[i]] = 2;
    }
    // Whatever stands alone and is as small as a speck is dirt or grain, not garment.
    for (let p = 0; p < n; p++) {
        if (mask[p]) continue;
        const size = fill([p], () => true);
        if (size >= smallest) for (let i = 0; i < size; i++) mask[queue[i]] = 3;
    }
    for (let p = 0; p < n; p++) if (mask[p] > 1) mask[p] = 0;

    // How deep into the garment each pixel is, as far as it matters.
    const deep = RIM + 3;
    const depth = new Uint8Array(n).fill(deep);
    let ring = [];
    for (let p = 0; p < n; p++) if (mask[p]) { depth[p] = 0; ring.push(p); }
    for (let d = 1; d < deep; d++) {
        const next = [];
        for (const p of ring) {
            const x = p % w;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const q = p + dy * w + dx;
                    if (x + dx < 0 || x + dx >= w || q < 0 || q >= n || depth[q] !== deep) continue;
                    depth[q] = d;
                    next.push(q);
                }
            }
        }
        ring = next;
    }

    const out = new Uint8ClampedArray(data);
    let kept = 0;
    for (let p = 0; p < n; p++) {
        const i = p * 4;
        if (!depth[p]) {
            // Darker than the background by the same amount in every colour: a shadow.
            const dark = 1 - Math.max(...back.map((b, c) => data[i + c] / Math.max(b, 1)));
            out[i] = out[i + 1] = out[i + 2] = 0;
            out[i + 3] = 255 * Math.max(0, (dark - GRAIN) / (1 - GRAIN));
            continue;
        }
        kept++;
        if (depth[p] > RIM) continue;
        // The garment's own colour, from just inside, says how much of this pixel is garment.
        const cloth = [0, 0, 0];
        let count = 0;
        const x = p % w;
        const y = (p - x) / w;
        for (let v = Math.max(0, y - deep); v <= Math.min(h - 1, y + deep); v++) {
            for (let u = Math.max(0, x - deep); u <= Math.min(w - 1, x + deep); u++) {
                const q = v * w + u;
                if (depth[q] <= RIM) continue;
                for (let c = 0; c < 3; c++) cloth[c] += data[q * 4 + c];
                count++;
            }
        }
        if (!count) continue;
        const line = cloth.map((v, c) => v / count - back[c]);
        const long = line.reduce((s, v) => s + v * v, 0);
        if (long < 40 * 40) {
            // White on white: too alike to tell the shares apart, so only smooth the outline.
            let inside = 0;
            for (let dy = -2; dy <= 2; dy++) {
                for (let dx = -2; dx <= 2; dx++) {
                    if (x + dx >= 0 && x + dx < w && y + dy >= 0 && y + dy < h && depth[p + dy * w + dx]) inside++;
                }
            }
            out[i + 3] = 255 * Math.min(1, Math.max(0, (inside / 25 - 0.35) / 0.35));
            continue;
        }
        const share = line.reduce((s, v, c) => s + v * (data[i + c] - back[c]), 0) / long;
        if (share >= 0.95) continue;
        const a = Math.max(0, share);
        out[i + 3] = 255 * a;
        // Take the background's part of the colour out, or it stays as a pale outline.
        for (let c = 0; c < 3; c++) out[i + c] = a > 0.1 ? back[c] + (data[i + c] - back[c]) / a : cloth[c] / count;
    }
    return kept > n * 0.01 && kept < n * 0.97 ? { data: out, width: w, height: h } : null;
}
