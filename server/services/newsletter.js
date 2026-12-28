import crypto from 'crypto';
import { get, all, run } from '../db/pg.js';
import { deliver, deliverBatch, BATCH_SIZE } from './mailer.js';
import { renderNewsletter, NEWSLETTER_BOXES, NEWSLETTER_SENDER, newsletterBackground, newsletterGround, siteLink } from './email.js';
import { describeDiscountCode } from './discount.js';
import { listMarketingConsent } from './shopify-admin.js';
import { findProductsByIds } from './catalogue.js';
import { isNewsletterPhoto } from './cloudinary.js';
import { unsubscribeUrl, oneClickUrl } from './unsubscribe.js';
import { shopifyHasAccounts } from './account-mode.js';
import { notifySlackError, notifySlackNotice } from './slack.js';

/**
 * Newsletters composed in the dashboard: what goes in one, who gets it, and
 * how it is sent without ever mailing anyone twice.
 *
 * The rules that matter:
 *
 *   - Products and prices are read from Shopify, and the discount from our own
 *     codes, when the email
 *     is rendered, never trusted from the saved draft. A code that does not
 *     work at the till, or a product that is no longer for sale, stops the
 *     send rather than going out.
 *   - A send needs a test of the exact content being sent. Edit anything
 *     after the test and the send button asks for another one.
 *   - Every address is written to newsletter_deliveries before anything is
 *     sent, and each is marked as it goes. A crash, a redeploy or a provider
 *     limit leaves a campaign that resumes where it stopped.
 */

const LIMITS = {
    subject: 150, preheader: 150, heading: 80, intro: 160, body: 5000,
    discountCode: 40, discountNote: 100, productsTitle: 40, ctaLabel: 30, ctaLink: 500, heroImage: 1000,
};
export const MAX_PRODUCTS = 6;
/** Text boxes besides the message. */
const MAX_TEXTS = 5;
const MAX_TEXT = 1500;
/** How far a background can be faded behind the text, in percent. */
const FADES = [40, 70];
const HEX = /^#[0-9a-f]{6}$/i;

const clean = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
const oneLine = (v, max) => clean(v, max).replace(/\s*\n\s*/g, ' ');

const PRODUCT_ID = /^gid:\/\/(shopify|morbei)\/Product\/\d+$/;

/** The editor's fields, trimmed and capped. Anything else is dropped. */
export function normalizeContent(raw = {}) {
    const c = {
        subject: oneLine(raw.subject, LIMITS.subject),
        preheader: oneLine(raw.preheader, LIMITS.preheader),
        heroImage: oneLine(raw.heroImage, LIMITS.heroImage),
        heading: oneLine(raw.heading, LIMITS.heading).toUpperCase(),
        intro: oneLine(raw.intro, LIMITS.intro).toUpperCase(),
        body: clean(raw.body, LIMITS.body),
        discountCode: oneLine(raw.discountCode, LIMITS.discountCode).toUpperCase(),
        discountNote: oneLine(raw.discountNote, LIMITS.discountNote),
        productsTitle: oneLine(raw.productsTitle, LIMITS.productsTitle).toUpperCase(),
        products: [...new Set((Array.isArray(raw.products) ? raw.products : [])
            .map(String)
            .filter((id) => PRODUCT_ID.test(id)))].slice(0, MAX_PRODUCTS),
        ctaLabel: oneLine(raw.ctaLabel, LIMITS.ctaLabel).toUpperCase(),
        ctaLink: oneLine(raw.ctaLink, LIMITS.ctaLink),
    };

    // Which photo has a see-through background. The address and not a yes, so
    // that putting another photo in its place ends it.
    if (c.heroImage && raw.clearImage === c.heroImage) c.clearImage = c.heroImage;

    // The same for chosen products: a cut-out photo to show instead of the shop's.
    const cut = c.products.filter((id) => isNewsletterPhoto(raw.cutouts?.[id]));
    if (cut.length) c.cutouts = Object.fromEntries(cut.map((id) => [id, raw.cutouts[id]]));

    // The product the header image is a photo of, which is where it leads.
    if (c.heroImage && PRODUCT_ID.test(raw.heroProduct)) c.heroProduct = raw.heroProduct;

    // The layout is kept only where it is not the usual one, so a newsletter
    // that never touched it still hashes as it did before there was one.
    const texts = new Map();
    for (const t of Array.isArray(raw.texts) ? raw.texts : []) {
        if (/^t\d{1,4}$/.test(t?.id) && texts.size < MAX_TEXTS) texts.set(t.id, { id: t.id, text: clean(t.text, MAX_TEXT) });
    }
    if (texts.size) c.texts = [...texts.values()];

    const known = [...NEWSLETTER_BOXES, ...texts.keys()];
    const order = [...new Set([...(Array.isArray(raw.order) ? raw.order : []).filter((b) => known.includes(b)), ...known])];
    if (order.join() !== NEWSLETTER_BOXES.join()) c.order = order;

    const aligned = known.filter((b) => !['image', 'products'].includes(b) && ['left', 'right'].includes(raw.align?.[b]));
    if (aligned.length) c.align = Object.fromEntries(aligned.map((b) => [b, raw.align[b]]));

    // How far a box may go sideways depends on the side it starts from. Keep
    // in step with SIDEWAYS in src/pages/AdminNewsletter.jsx.
    const within = (v, [min, max]) => Math.min(max, Math.max(min, Math.round(Number(v)) || 0));
    const shifted = known.flatMap((b) => {
        const side = ['image', 'products'].includes(b) ? [0, 0] : { left: [0, 60], right: [-60, 0] }[c.align?.[b]] || [-30, 30];
        const x = within(raw.shift?.[b]?.x, side);
        const y = within(raw.shift?.[b]?.y, [-70, 300]);
        return x || y ? [[b, { x, y }]] : [];
    });
    if (shifted.length) c.shift = Object.fromEntries(shifted);

    // In percent of the usual. Keep in step with SIZES in src/pages/AdminNewsletter.jsx.
    const sized = ['image', 'products']
        .map((b) => [b, within(raw.size?.[b] ?? 100, [50, 135])]).filter(([, size]) => size !== 100);
    if (sized.length) c.size = Object.fromEntries(sized);

    if (isNewsletterPhoto(raw.background)) {
        c.background = raw.background;
        c.ground = HEX.test(raw.ground) ? raw.ground.toLowerCase() : '#0a0a0a';
        c.ink = raw.ink === 'dark' ? 'dark' : 'light';
        if (FADES.includes(raw.fade)) c.fade = raw.fade;
        // Shown whole at one end of the email instead of filling it, with the
        // room its drawing needs there, in percent of the width: on a phone, and
        // everywhere else.
        if (['top', 'bottom'].includes(raw.fit)) {
            c.fit = raw.fit;
            c.rooms = [0, 1].map((i) => within(raw.rooms?.[i], [0, 150]));
        }
    }
    return c;
}

/** Contrast between two colours as WCAG counts it, from 1 to 21. */
function contrast(a, b) {
    const [hi, lo] = [a, b].map((hex) => [1, 3, 5]
        .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)).sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
}

/** Stable across key order, so the same content always hashes the same. */
export function contentHash(content) {
    const c = normalizeContent(content);
    const stable = JSON.stringify(Object.keys(c).sort().map((k) => [k, c[k]]));
    return crypto.createHash('sha256').update(stable).digest('hex').slice(0, 32);
}

const isHttps = (u) => /^https:\/\/[^\s"'<>]+$/i.test(u);

/**
 * Everything Shopify has to confirm, and everything wrong with the draft.
 * `errors` stop a test or a send; `warnings` are shown and allowed.
 */
export async function resolveContent(content) {
    const c = normalizeContent(content);
    const errors = [];
    const warnings = [];

    if (!c.subject) errors.push('Add a subject line.');
    if (!c.heading) errors.push('Add a heading.');
    const texts = (c.texts || []).map((t) => t.text).filter(Boolean);
    if (!c.body && !texts.length && c.products.length === 0 && !c.discountCode) {
        errors.push('Add a message, a product or a discount — the email has nothing in it yet.');
    }
    if (c.heroImage && !isHttps(c.heroImage)) errors.push('The image link must start with https://.');
    if (c.ctaLabel && c.ctaLink && !c.ctaLink.startsWith('/') && !isHttps(c.ctaLink)) {
        errors.push('The button link must be a page on the site (like /shop/all) or start with https://.');
    }
    if (c.discountNote && !c.discountCode) warnings.push('The discount note is not shown without a code.');
    if (c.background && contrast(newsletterGround(c), c.ink === 'dark' ? '#0a0a0a' : '#ffffff') < 4.5) {
        warnings.push('The text may be hard to read on this background. Fade it, or try the other text colour.');
    }
    if (!c.preheader) warnings.push('No preview text: inboxes will show the first words of the email instead.');

    // The wording makes the same promise as the code box, and outlives it:
    // clear the code and "use the code below at checkout" is still there.
    if (!c.discountCode
        && /\b(use|enter|apply|with)\b[^.!?\n]{0,40}\bcode\b/i.test([c.subject, c.preheader, c.heading, c.intro, c.body, ...texts].join('\n'))) {
        errors.push('The text tells people to use a code, but no discount code is added. Add one below, or change that line.');
    }

    let discount = null;
    if (c.discountCode) {
        try {
            const d = await describeDiscountCode(c.discountCode);
            if (d.error) errors.push(`Discount: ${d.error}.`);
            else {
                discount = d;
                if (d.endsAt && new Date(d.endsAt) < new Date(Date.now() + 24 * 3600 * 1000)) {
                    warnings.push(`${d.code} ends within a day.`);
                }
                if (d.oncePerCustomer) warnings.push(`${d.code} can be used once per customer.`);
            }
        } catch (err) {
            console.error('newsletter discount check failed:', err.message);
            errors.push('Could not check the discount code — try again in a moment.');
        }
    }

    let products = [];
    let heroProduct = null;
    if (c.products.length || c.heroProduct) {
        try {
            const found = await findProductsByIds([...new Set([...c.products, c.heroProduct].filter(Boolean))]);
            if (c.heroProduct) {
                const p = found.get(c.heroProduct);
                if (!p) errors.push('The product in the header image no longer exists. Choose another image.');
                else if (!p.active) errors.push(`The header image leads to ${p.title}, which is hidden from the shop. Choose another image, or show it in the shop first.`);
                else {
                    heroProduct = p;
                    if (!p.inStock && !c.products.includes(p.id)) warnings.push(`${p.title}, in the header image, is out of stock.`);
                }
            }
            for (const id of c.products) {
                const p = found.get(id);
                if (!p) errors.push('A chosen product no longer exists — remove it.');
                else if (!p.active) errors.push(`${p.title} is hidden from the shop — remove it, or show it in the shop first.`);
                else {
                    if (!p.image) warnings.push(`${p.title} has no photo.`);
                    if (!p.inStock) warnings.push(`${p.title} is out of stock.`);
                    products.push(c.cutouts?.[id] ? { ...p, cutout: c.cutouts[id] } : p);
                }
            }
        } catch (err) {
            console.error('newsletter product lookup failed:', err.message);
            errors.push('Could not read the products — try again in a moment.');
            products = [];
        }
    }

    return { content: c, products, heroProduct, discount, errors, warnings };
}

/* ─────────────── backgrounds ─────────────── */

export const listBackgrounds = () => all('SELECT id, url, ground FROM newsletter_backgrounds ORDER BY id DESC LIMIT 60');

export async function addBackground({ url, ground } = {}) {
    if (!isNewsletterPhoto(url) || !HEX.test(ground)) return { error: 'That picture could not be used.' };
    // Made now, so that the first subscriber is not the one who waits for it.
    const made = await fetch(newsletterBackground(url), { signal: AbortSignal.timeout(30000) })
        .then(async (res) => { await res.arrayBuffer(); return res.ok; })
        .catch(() => false);
    if (!made) return { error: 'The picture could not be prepared for email. Please try again, or try another one.' };
    const background = await get(
        `INSERT INTO newsletter_backgrounds (url, ground) VALUES ($1, $2)
         ON CONFLICT (url) DO UPDATE SET ground = EXCLUDED.ground RETURNING id, url, ground`,
        [url, ground.toLowerCase()]
    );
    return { background };
}

export const removeBackground = (id) => run('DELETE FROM newsletter_backgrounds WHERE id = $1', [id]);

const UNSUB_MARK = 'https://unsubscribe.invalid/__MORBEI_UNSUBSCRIBE__';

/** Render once; the unsubscribe link is filled in per recipient. */
function renderTemplate(resolved, mark = false) {
    return renderNewsletter({
        mark,
        content: resolved.content,
        products: resolved.products,
        heroProduct: resolved.heroProduct,
        discount: resolved.discount,
        order: resolved.content.order,
        unsubscribeUrl: UNSUB_MARK,
    });
}

export async function previewNewsletter(content) {
    const resolved = await resolveContent(content);
    const { html, tops } = renderTemplate(resolved, true);
    const bytes = Buffer.byteLength(html, 'utf8');
    // Gmail hides everything past 102KB behind "View entire message" — and
    // the unsubscribe link is at the very end.
    if (bytes > 95 * 1024) resolved.warnings.push(`The email is ${Math.round(bytes / 1024)}KB; Gmail cuts off messages past 102KB. Use fewer products or a shorter message.`);
    return {
        html: html.split(UNSUB_MARK).join('#'),
        tops,
        errors: resolved.errors,
        warnings: resolved.warnings,
        hash: contentHash(resolved.content),
        products: resolved.products,
        heroProduct: resolved.heroProduct,
        discount: resolved.discount,
    };
}

function messageFor(template, email, apiBase) {
    const page = unsubscribeUrl(email, siteLink('/').replace(/\/$/, '')) || '#';
    const oneClick = oneClickUrl(email, apiBase);
    return {
        ...NEWSLETTER_SENDER,
        to: email,
        subject: template.subject,
        html: template.html.split(UNSUB_MARK).join(page.replace(/&/g, '&amp;')),
        // The Unsubscribe button Gmail and Apple Mail show beside the sender.
        // One-click (RFC 8058) needs a POST endpoint, which is this server.
        headers: oneClick
            ? { 'List-Unsubscribe': `<${oneClick}>, <${page}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
            : { 'List-Unsubscribe': `<${page}>` },
    };
}

// What newsletter.source says when the yes did not come from a sign-up form.
const NOT_THE_FORM = ['account', 'shopify'];

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Who a newsletter goes to.
 *
 * While Shopify still has customers' accounts it is asked as well, and not
 * reaching it is an error rather than "use our table alone": the table would
 * include people who unsubscribed through Shopify. After that the table is
 * all there is, so what Shopify knew must have been copied into it.
 */
export async function resolveAudience() {
    const local = await all('SELECT email, source, unsubscribed_at FROM newsletter');
    if (shopifyHasAccounts()) return audienceFrom(local, await listMarketingConsent());
    if (!await get('SELECT 1 FROM customer_copies LIMIT 1')) {
        throw new Error('the customers were never copied from Shopify, so who unsubscribed there is not known');
    }
    return audienceFrom(local, []);
}

/**
 * The rule, given both lists.
 *
 * Two sources of consent: the footer form (our newsletter table) and the
 * marketing box at signup (Shopify, until it stops having accounts).
 * Shopify's answer wins where it has one, since our own unsubscribe link and
 * the footer form both write to it — except that a withdrawal recorded here
 * after Shopify's last change wins over Shopify, because the sync to Shopify
 * is best-effort and a "no" must never be lost to a failed API call.
 */
export function audienceFrom(local, shopify) {
    const byEmail = new Map();
    for (const r of local) {
        const email = String(r.email || '').trim().toLowerCase();
        if (email) byEmail.set(email, { local: r });
    }
    for (const s of shopify) {
        const entry = byEmail.get(s.email) || {};
        entry.shopify = s;
        byEmail.set(s.email, entry);
    }

    const emails = [];
    const counts = { footer: 0, account: 0, both: 0 };
    let unsubscribed = 0;
    for (const [email, { local: l, shopify: s }] of byEmail) {
        if (!EMAIL_RE.test(email)) continue;
        const localOptOut = l?.unsubscribed_at ? new Date(l.unsubscribed_at) : null;
        let ok;
        if (s && s.state !== 'NOT_SUBSCRIBED') {
            // SUBSCRIBED, PENDING (double opt-in not finished), UNSUBSCRIBED,
            // REDACTED, INVALID: only the first is a yes.
            ok = s.state === 'SUBSCRIBED'
                && !(localOptOut && (!s.updatedAt || localOptOut > new Date(s.updatedAt)));
        } else {
            // Shopify has no opinion: the footer form's record decides.
            ok = Boolean(l) && !localOptOut;
        }
        if (!ok) { if (l || s?.state === 'UNSUBSCRIBED') unsubscribed++; continue; }
        emails.push(email);
        const fromFooter = Boolean(l) && !localOptOut && !NOT_THE_FORM.includes(l.source);
        const fromAccount = s?.state === 'SUBSCRIBED' || !fromFooter;
        if (fromFooter && fromAccount) counts.both++;
        else if (fromFooter) counts.footer++;
        else counts.account++;
    }
    emails.sort();
    return { emails, total: emails.length, ...counts, unsubscribed };
}

/* ─────────────── campaigns ─────────────── */

export function publicCampaign(row, stats) {
    if (!row) return null;
    const c = normalizeContent(row.content);
    return {
        id: row.id,
        status: row.status,
        content: c,
        hash: contentHash(c),
        testedHash: row.tested_hash,
        testedAt: row.tested_at,
        testedTo: row.tested_to,
        lastError: row.last_error,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        stats: stats || null,
    };
}

export async function campaignStats(id) {
    const r = await get(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE status = 'sent')::int AS sent,
                count(*) FILTER (WHERE status = 'failed')::int AS failed,
                count(*) FILTER (WHERE status = 'skipped')::int AS skipped,
                count(*) FILTER (WHERE status = 'queued')::int AS queued
           FROM newsletter_deliveries WHERE campaign_id = $1`,
        [id]
    );
    return r;
}

/** A test: the real email, to addresses the owner chose, marked [TEST]. */
export async function sendTest(campaignId, recipients) {
    const row = await get('SELECT * FROM newsletter_campaigns WHERE id = $1', [campaignId]);
    if (!row) return { status: 404, error: 'No such newsletter' };
    const resolved = await resolveContent(row.content);
    if (resolved.errors.length) return { status: 400, error: resolved.errors[0], errors: resolved.errors };

    const template = renderTemplate(resolved);
    const failures = [];
    for (const email of recipients) {
        try {
            const m = messageFor(template, email, null);
            await deliver({ ...m, subject: `[TEST] ${m.subject}` });
        } catch (err) {
            console.error('newsletter test send failed:', err.message);
            failures.push(email);
        }
    }
    if (failures.length === recipients.length) {
        return { status: 502, error: 'The test could not be sent — the mail provider refused it.' };
    }
    const hash = contentHash(resolved.content);
    await run(
        `UPDATE newsletter_campaigns SET tested_hash = $2, tested_at = now(), tested_to = $3 WHERE id = $1`,
        [campaignId, hash, recipients.join(', ')]
    );
    return { status: 200, sentTo: recipients.filter((e) => !failures.includes(e)), failed: failures, hash };
}

/**
 * Start (or resume) sending to every subscriber.
 *
 * Claims the campaign atomically — draft or stopped to sending — so two
 * clicks, or two tabs, cannot start two senders. Queues the audience, then
 * returns; the sending happens in the background and the dashboard polls.
 */
export async function startSend(campaignId, { expectedCount, apiBase }) {
    const row = await get('SELECT * FROM newsletter_campaigns WHERE id = $1', [campaignId]);
    if (!row) return { status: 404, error: 'No such newsletter' };
    if (row.status === 'sending') return { status: 409, error: 'This newsletter is already sending.' };
    if (row.status === 'sent') return { status: 409, error: 'This newsletter has already been sent. Duplicate it to send again.' };

    const hash = contentHash(row.content);
    const resuming = row.status === 'stopped';
    // A resumed send carries on with what it started with; a fresh one needs
    // a test of exactly this content.
    if (resuming ? row.sent_hash !== hash : row.tested_hash !== hash) {
        return { status: 409, error: 'Send yourself a test of this version first — it has changed since the last test.' };
    }

    const resolved = await resolveContent(row.content);
    if (resolved.errors.length) return { status: 400, error: resolved.errors[0], errors: resolved.errors };

    let audience;
    try {
        audience = await resolveAudience();
    } catch (err) {
        console.error('newsletter audience failed:', err.message);
        return { status: 502, error: 'Could not read the subscriber list from Shopify — nothing was sent. Try again in a moment.' };
    }
    if (!resuming) {
        if (audience.total === 0) return { status: 400, error: 'There are no subscribers to send to.' };
        // The number on the button is the number the owner agreed to. If
        // it has moved since the page loaded, say so rather than surprise.
        if (Number(expectedCount) !== audience.total) {
            return { status: 409, error: `The subscriber count is now ${audience.total}, not ${expectedCount}. Check it and press send again.`, audience };
        }
    }

    const claimed = await run(
        `UPDATE newsletter_campaigns
            SET status = 'sending', sent_hash = $2, api_base = $3, last_error = NULL,
                started_at = COALESCE(started_at, now()), updated_at = now()
          WHERE id = $1 AND status IN ('draft', 'stopped')`,
        [campaignId, hash, apiBase || null]
    );
    if (claimed.rowCount === 0) return { status: 409, error: 'This newsletter is already sending.' };

    // Fresh sends queue the whole audience. A resumed one does not add
    // people who subscribed since: they were not in the count agreed to.
    if (!resuming) {
        for (let i = 0; i < audience.emails.length; i += 1000) {
            const chunk = audience.emails.slice(i, i + 1000);
            await run(
                `INSERT INTO newsletter_deliveries (campaign_id, email)
                 SELECT $1, unnest($2::text[]) ON CONFLICT (campaign_id, email) DO NOTHING`,
                [campaignId, chunk]
            );
        }
    }

    runCampaign(campaignId).catch((err) => console.error('newsletter worker crashed:', err));
    return { status: 202, queued: audience.total };
}

/** Pause a send. The batch in flight finishes; the rest wait for RESUME. */
export async function stopSend(campaignId) {
    const r = await run(
        `UPDATE newsletter_campaigns SET status = 'stopped', last_error = 'Stopped from the dashboard.', updated_at = now()
          WHERE id = $1 AND status = 'sending'`,
        [campaignId]
    );
    return r.rowCount > 0;
}

const running = new Set();
const PAUSE_MS = 600;

// A limit or a spent quota: stop, keep the queue, let the owner resume.
const isStopping = (err) => [0, 401, 403, 429].includes(err.status) || err.status >= 500;

async function runCampaign(campaignId) {
    if (running.has(campaignId)) return;
    running.add(campaignId);
    try {
        const row = await get('SELECT * FROM newsletter_campaigns WHERE id = $1', [campaignId]);
        if (!row || row.status !== 'sending') return;

        const resolved = await resolveContent(row.content);
        if (resolved.errors.length) {
            return halt(campaignId, `Stopped before sending: ${resolved.errors[0]}`);
        }
        const template = renderTemplate(resolved);

        for (;;) {
            const state = await get('SELECT status FROM newsletter_campaigns WHERE id = $1', [campaignId]);
            if (state?.status !== 'sending') return;

            const batch = await all(
                `SELECT id, email FROM newsletter_deliveries
                  WHERE campaign_id = $1 AND status = 'queued' ORDER BY id LIMIT $2`,
                [campaignId, BATCH_SIZE]
            );
            if (batch.length === 0) break;

            // Someone who unsubscribed while this was sending is not mailed.
            // Only since the send began: an older opt-out was already weighed
            // against Shopify when the list was drawn up, and someone who
            // opted out last year and back in through their account last
            // week is a subscriber.
            const optedOut = new Set((await all(
                `SELECT n.email FROM newsletter n, newsletter_campaigns c
                  WHERE c.id = $2 AND n.unsubscribed_at >= c.started_at AND n.email = ANY($1::text[])`,
                [batch.map((b) => b.email), campaignId]
            )).map((r) => r.email));
            const skip = batch.filter((b) => optedOut.has(b.email));
            if (skip.length) {
                await run(`UPDATE newsletter_deliveries SET status = 'skipped', error = 'unsubscribed during the send' WHERE id = ANY($1::int[])`,
                    [skip.map((b) => b.id)]);
            }
            const send = batch.filter((b) => !optedOut.has(b.email));
            if (send.length === 0) continue;

            // The same rows give the same key, so a batch retried after a
            // crash is recognised by Resend and not delivered twice.
            const key = `nl-${campaignId}-${crypto.createHash('sha256').update(send.map((b) => b.id).join(',')).digest('hex').slice(0, 40)}`;
            let results;
            try {
                results = await deliverBatch(send.map((b) => messageFor(template, b.email, row.api_base)), { idempotencyKey: key });
            } catch (err) {
                console.error('newsletter batch failed:', err.message);
                if (isStopping(err)) {
                    return halt(campaignId, err.status === 429
                        ? 'The mail provider\'s sending limit was reached. Wait, then press RESUME — nobody gets it twice.'
                        : `The mail provider refused the send (${err.message}). Press RESUME to carry on — nobody gets it twice.`);
                }
                // The batch itself was bad (one malformed address can fail
                // validation for all 100). Fall back to one at a time so the
                // bad one fails alone.
                results = [];
                for (const b of send) {
                    try {
                        const r = await deliverBatch([messageFor(template, b.email, row.api_base)], { idempotencyKey: `${key}-${b.id}` });
                        results.push(r[0]);
                    } catch (e) {
                        if (isStopping(e)) {
                            await recordResults(send.slice(0, results.length), results);
                            return halt(campaignId, `The mail provider refused the send (${e.message}). Press RESUME to carry on.`);
                        }
                        results.push({ error: e.message });
                    }
                    await new Promise((r) => setTimeout(r, PAUSE_MS));
                }
            }
            await recordResults(send, results);
            await new Promise((r) => setTimeout(r, PAUSE_MS));
        }

        const done = await run(
            `UPDATE newsletter_campaigns SET status = 'sent', finished_at = now(), updated_at = now()
              WHERE id = $1 AND status = 'sending'`,
            [campaignId]
        );
        if (done.rowCount) {
            const s = await campaignStats(campaignId);
            notifySlackNotice(`Newsletter sent: "${resolved.content.subject}" — ${s.sent} handed to the mail provider, `
                + `${s.failed} failed, ${s.skipped} skipped (unsubscribed during the send).`).catch(() => {});
        }
    } catch (err) {
        console.error('newsletter send crashed:', err);
        notifySlackError('Newsletter send stopped unexpectedly', err).catch(() => {});
        await halt(campaignId, 'The send stopped unexpectedly. Press RESUME to carry on — nobody gets it twice.').catch(() => {});
    } finally {
        running.delete(campaignId);
    }
}

async function recordResults(rows, results) {
    for (let i = 0; i < rows.length; i++) {
        const r = results[i] || { error: 'no result' };
        await run(
            r.id
                ? `UPDATE newsletter_deliveries SET status = 'sent', provider_id = $2, sent_at = now(), error = NULL WHERE id = $1`
                : `UPDATE newsletter_deliveries SET status = 'failed', error = $2 WHERE id = $1`,
            [rows[i].id, r.id || String(r.error).slice(0, 300)]
        );
    }
}

async function halt(campaignId, message) {
    await run(
        `UPDATE newsletter_campaigns SET status = 'stopped', last_error = $2, updated_at = now() WHERE id = $1 AND status = 'sending'`,
        [campaignId, message]
    );
    notifySlackError('Newsletter send paused', new Error(message)).catch(() => {});
}

/**
 * After a restart, carry on with any send the old process was in the middle
 * of. Every redeploy kills the process, and a newsletter half-sent until
 * somebody notices is the worst of both outcomes.
 */
export async function resumeInterruptedSends() {
    const rows = await all(`SELECT id FROM newsletter_campaigns WHERE status = 'sending'`);
    for (const r of rows) {
        console.log(`Resuming newsletter ${r.id} after a restart`);
        runCampaign(r.id).catch((err) => console.error('newsletter resume failed:', err));
    }
}
