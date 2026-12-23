/**
 * Just enough of the S3 protocol to keep a file somewhere else: put, get and
 * list. Backblaze B2, Cloudflare R2 and Amazon all speak it, so where the
 * backups live is a setting and not a decision written into the code.
 */
import crypto from 'node:crypto';

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
// encodeURIComponent leaves !'()* alone; the signature expects them encoded.
const encode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** AWS Signature Version 4. Returns the headers to send, Authorization included. */
export function sign({ method, host, path, query = {}, headers = {}, body = '', region, keyId, secret, now = new Date() }) {
    const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
    const day = stamp.slice(0, 8);
    const payload = sha256(body);
    const all = { ...headers, host, 'x-amz-content-sha256': payload, 'x-amz-date': stamp };
    const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
    const names = Object.keys(lower).sort();
    const search = Object.keys(query).sort().map((k) => `${encode(k)}=${encode(query[k])}`).join('&');
    const canonical = [
        method, path.split('/').map(encode).join('/'), search,
        ...names.map((n) => `${n}:${lower[n]}`), '', names.join(';'), payload,
    ].join('\n');
    const scope = `${day}/${region}/s3/aws4_request`;
    const key = ['s3', 'aws4_request'].reduce(hmac, hmac(hmac(`AWS4${secret}`, day), region));
    const signature = hmac(key, ['AWS4-HMAC-SHA256', stamp, scope, sha256(canonical)].join('\n')).toString('hex');
    return {
        search,
        headers: { ...all, Authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/${scope},SignedHeaders=${names.join(';')},Signature=${signature}` },
    };
}

export function s3({ endpoint, bucket, keyId, secret, region }) {
    const url = new URL(/^https?:\/\//.test(endpoint) ? endpoint : `https://${endpoint}`);
    // s3.eu-central-003.backblazeb2.com and s3.ap-south-1.amazonaws.com name
    // their region; Cloudflare has only one, called auto.
    const where = region || /^s3\.([a-z0-9-]+)\.(?:backblazeb2|amazonaws)\.com$/.exec(url.hostname)?.[1] || 'auto';

    async function call(method, key, { query, body } = {}) {
        const path = `/${bucket}${key ? `/${key}` : ''}`;
        const signed = sign({ method, host: url.host, path, query, body, region: where, keyId, secret });
        delete signed.headers.host; // fetch sets it, to the same value
        const target = `${url.origin}${path.split('/').map(encode).join('/')}${signed.search ? `?${signed.search}` : ''}`;
        const res = await fetch(target, { method, headers: signed.headers, body, signal: AbortSignal.timeout(120_000) });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            const code = /<Code>([^<]+)/.exec(text)?.[1] || '';
            const why = /<Message>([^<]+)/.exec(text)?.[1] || '';
            throw new Error(`Backup storage answered ${res.status} ${code} to ${method}: ${why}`.trim());
        }
        return Buffer.from(await res.arrayBuffer());
    }

    return {
        put: (key, body) => call('PUT', key, { body }),
        get: (key) => call('GET', key),
        /** Newest last. Asks again until there are no more pages. */
        async list(prefix) {
            const found = [];
            let next;
            do {
                const query = { 'list-type': '2', prefix, ...(next ? { 'continuation-token': next } : {}) };
                const xml = (await call('GET', '', { query })).toString();
                for (const [, item] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
                    found.push({ key: /<Key>([^<]+)/.exec(item)[1], size: Number(/<Size>(\d+)/.exec(item)?.[1] || 0) });
                }
                next = /<NextContinuationToken>([^<]+)/.exec(xml)?.[1];
            } while (next);
            return found.sort((a, b) => (a.key < b.key ? -1 : 1));
        },
    };
}
