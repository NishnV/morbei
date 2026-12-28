import { deliver } from './mailer.js';
import { welcomeOffer } from './discount.js';
import { notifySlackError } from './slack.js';
import { orderMoney } from './order-money.js';
import { signFeedbackToken } from '../routes/feedback.js';

// Which transport carries these, and why it is an HTTPS API rather than
// SMTP, is explained in mailer.js. Templates below never need to know.

// SMTP_USER is kept as a fallback so the switch to Resend needs no env
// rename, but MAIL_FROM is the honest name for it now.
const FROM_ADDRESS = process.env.MAIL_FROM || process.env.SMTP_USER;
const STORE_EMAIL = process.env.STORE_NOTIFICATION_EMAIL || FROM_ADDRESS;
// Shown in every email's footer, as the designs specify. Kept beside
// STORE_EMAIL rather than imported from src/data/business.js, which the
// backend cannot reach — the two are called out in each other's comments.
const STORE_PHONE = process.env.STORE_PHONE || '+91 9952228533';

/**
 * The brand's two faces, as stacks an email client can actually resolve.
 *
 * The designs set Castoro Titling for headings and Avenir for everything
 * else, which is what src/index.css uses on the site. Neither can be relied
 * on in mail: Gmail strips @font-face outright, so a webfont reaches Apple
 * Mail and nothing else.
 *
 * So each stack names the real face first and degrades on its own terms.
 * Avenir ships with macOS and iOS, so Apple readers — most of this
 * audience — get the real thing with no download at all; everyone else
 * lands on Helvetica, which is what Avenir was drawn against. Castoro
 * Titling is served from our domain for the clients that will take it, with
 * Georgia behind it: also a high-contrast serif, and present everywhere.
 */
const FONT_SERIF = "'Castoro Titling',Georgia,'Times New Roman',serif";
const FONT_SANS = "Avenir,'Avenir Next',Helvetica,Arial,sans-serif";
const STORE_FROM = `"MORBEI" <${FROM_ADDRESS}>`;

// User-supplied strings go into HTML emails — escape them so a crafted
// product title or contact message can't inject markup.
function esc(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * Send order confirmation to customer + notification to store.
 */
/**
 * Send a batch and report whether any of it failed.
 *
 * allSettled rather than all, deliberately: a customer confirmation must still
 * be attempted when the store copy fails, and the other way round. But the
 * result of allSettled is a resolved promise either way, so this used to
 * return success while every message in it had been refused — which is how a
 * dead mail provider produced an order nobody was told about. Try everything,
 * then raise what broke.
 */
async function deliverAll(promises, label) {
    const results = await Promise.allSettled(promises);
    const failures = results.filter((r) => r.status === 'rejected');
    if (failures.length === 0) return;
    throw new Error(
        `${failures.length} of ${results.length} ${label} message(s) failed: `
        + failures.map((f) => f.reason?.message || String(f.reason)).join('; ')
    );
}

// The storefront, for links out of an email. CLIENT_URL may hold several
// origins (CORS takes a list); the first is the canonical one.
const PRODUCTION_SITE = 'https://www.morbei.com';

// Where a link or an image in an email points. CLIENT_URL exists for CORS and
// holds whatever origins the browser may call from — in development that is
// http://localhost:5173, which would put an unreachable logo and dead links
// into a real email. Take the first https origin, so a local run still writes
// production URLs, and let PUBLIC_SITE_URL override the lot.
const SITE_URL = process.env.PUBLIC_SITE_URL?.trim().replace(/\/$/, '')
    || (process.env.CLIENT_URL || '')
        .split(',')
        .map((u) => u.trim().replace(/\/$/, ''))
        .find((u) => u.startsWith('https://'))
    || PRODUCTION_SITE;

// Photos are at Shopify or, for products served from our own catalogue, at
// Cloudinary. Both resize on request, each in its own way. JPEG for our own,
// because Outlook shows nothing newer.
const OWN_PHOTO = /^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/(?=v\d+\/)/;

// Asking for double the display width keeps
// the thumbnail sharp on the phone screens most of these are opened on.
function thumb(url, width = 160, kind = 'jpg') {
    if (!url) return '';
    if (OWN_PHOTO.test(url)) return url.replace(OWN_PHOTO, `$&c_limit,w_${width},f_${kind},q_auto/`);
    return `${url}${url.includes('?') ? '&' : '?'}width=${width}`;
}

// As the designs print it — "RS. 7650", no thousands separator.
const rupees = (n) => `RS. ${Number(n || 0).toLocaleString('en-IN', { useGrouping: false, maximumFractionDigits: 2 })}`;

// BUSINESS days to the far end of each shipping method's window, which is
// what checkout sells: "7-14 business days", "3-5 business days". Counted as
// calendar days here, the email promised a parcel most of a week sooner than
// the page the customer had just paid on. Must match maxDays in
// src/data/delivery.js.
const DELIVERY_DAYS = { standard: 14, priority: 5 };
const IST_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * "27TH SEPTEMBER" — the date the designs put under the heading.
 *
 * Worded "BY" rather than the design's "IS ON". This shop fulfils by hand
 * and the estimate is a 7-14 day range; naming one day as the day it will
 * arrive is a promise nothing here can keep, and the customer who reads it
 * as a commitment writes in on the 28th.
 *
 * The date chosen when the parcel was sent, if there is one. Otherwise worked
 * out from the day of the order, and null once that is no longer ahead: a
 * parcel that left late was announced with an estimate that had gone by.
 *
 * Worked in Indian time by shifting the clock and reading it as UTC: the
 * server runs in UTC, where an order placed before 5.30am is still yesterday.
 */
function deliveryByDate(order) {
    const chosen = order.estimated_delivery;
    const d = chosen
        ? new Date(`${chosen}T00:00:00Z`)
        : new Date(new Date(order.created_at || Date.now()).getTime() + IST_MS);
    if (!chosen) {
        const method = (order.shipping_method || 'standard').toLowerCase();
        let left = DELIVERY_DAYS[method] || DELIVERY_DAYS.standard;
        while (left > 0) {
            d.setUTCDate(d.getUTCDate() + 1);
            if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) left -= 1;
        }
        const today = Math.floor((Date.now() + IST_MS) / DAY_MS);
        if (Math.floor(d.getTime() / DAY_MS) <= today) return null;
    }
    const n = d.getUTCDate();
    const suffix = n % 10 === 1 && n !== 11 ? 'ST' : n % 10 === 2 && n !== 12 ? 'ND'
        : n % 10 === 3 && n !== 13 ? 'RD' : 'TH';
    return `${n}${suffix} ${d.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' }).toUpperCase()}`;
}

/** The dated line, at the size the designs give it. Nothing, when there is no date to give. */
const deliveryRow = (order, top = 24) => {
    const by = deliveryByDate(order);
    return by ? `
      <tr><td align="center" bgcolor="#0a0a0a" class="bg-d c-w m-dl" style="background-color:#0a0a0a;padding:${top}px 24px 0 24px;font-family:${FONT_SANS};font-weight:300;font-size:15px;line-height:21px;letter-spacing:1.5px;color:#ffffff;">
        ESTIMATED DELIVERY BY ${by}
      </td></tr>` : '';
};

/**
 * The order's number, or null when Shopify never told us one.
 *
 * These emails used to fall back to our own database id. It looks exactly
 * like an order number and is a different one: a customer quoting it on the
 * returns form would be told no such order exists, or name someone else's.
 */
const numberOf = (order) => order.shopify_order_number || null;
const forSubject = (order) => (numberOf(order) ? ` #${numberOf(order)}` : '');
const numberLine = (order) => (numberOf(order)
    ? `<span class="c-w" style="color:#ffffff;letter-spacing:0.22em;">ORDER NO. ${esc(String(numberOf(order)))}</span>` : '');

/** A free replacement for a returned piece, not something that was bought. */
const isReplacement = (order) => Boolean(order.replacement_for_order_id);

/** The underlined link the order designs use in place of a filled button. */
const statusLinkRow = (top = 13) => `
      <tr><td align="center" bgcolor="#0a0a0a" class="bg-d m-link" style="background-color:#0a0a0a;padding:${top}px 24px 0 24px;font-size:10px;line-height:18px;">
        <a href="${SITE_URL}/order-details" class="c-w m-link-a" style="font-family:${FONT_SANS};font-weight:300;font-size:10px;letter-spacing:1px;color:#ffffff;text-decoration:underline;">CHECK ORDER STATUS</a>
      </td></tr>`;

/** Variant options as one line: "IVORY / M". */
function lineOptions(l) {
    return (l.selectedOptions || [])
        .map((o) => o.value)
        .filter((v) => v && v.toLowerCase() !== 'default title')
        .join(' / ');
}

/**
 * Product rows with a thumbnail, as the confirmation page shows them.
 *
 * Shared by the confirmation and the shipping notice so a customer sees the
 * same garment twice rather than a picture once and a line of text later.
 * `price` is optional: a shipping notice says what is in the parcel, not what
 * it cost. A line with no image keeps its cell, so the text stays aligned.
 */
function itemRowsHtml(cartLines, { showPrice = false } = {}) {
    const lines = cartLines || [];
    return lines.map((l, i) => {
        // 135 between rows and 34 from the last to the hairline under it, as
        // the designs space them.
        const last = i === lines.length - 1;
        const below = last ? 33 : 37;
        const row = last ? 'm-rl' : 'm-r';
        const options = lineOptions(l);
        const img = thumb(l.image);
        // The text starts 17 below the photo's top in every design, desktop
        // and phone; it used to start level with it.
        //
        // Sizes, weights and colours are the design's, not approximations
        // of it: the thumbnail is 78 wide, the title is Avenir Heavy 10/20
        // at 1.2px, the option and quantity lines are Avenir Light at the
        // same size, and the price is Heavy 8 at 0.96px. All of it white —
        // the greys on the meta lines were ours, and they made the rows read
        // two shades flatter than the Figma. The weight carries the
        // difference instead, which is how the design draws it.
        return `<tr>
            <td width="78" valign="top" class="${row}" style="padding:0 16px ${below}px 0;">
                ${img ? `<img src="${esc(img)}" width="78" height="98" alt="" style="display:block;width:78px;height:98px;border:0;">` : ''}
            </td>
            <td valign="top" class="${row}" style="padding:17px 0 ${below}px 0;font-family:${FONT_SANS};">
                <div class="c-w m-it" style="font-weight:800;font-size:10px;line-height:20px;letter-spacing:1.2px;color:#ffffff;text-transform:uppercase;">${esc(l.title)}</div>
                ${options ? `<div class="c-w m-it" style="font-weight:300;font-size:10px;line-height:20px;letter-spacing:1.2px;color:#ffffff;text-transform:uppercase;">${esc(options)}</div>` : ''}
                ${Number(l.quantity) > 0 ? `<div class="c-w m-it" style="font-weight:300;font-size:10px;line-height:20px;letter-spacing:1.2px;color:#ffffff;">QTY ${Number(l.quantity)}</div>` : ''}
            </td>
            ${showPrice ? `<td width="80" valign="top" align="right" class="c-w m-pt ${row}" style="padding:20px 0 ${below}px 0;font-family:${FONT_SANS};font-weight:800;font-size:8px;letter-spacing:0.96px;color:#ffffff;white-space:nowrap;">
                ${rupees(l.price * l.quantity)}
            </td>` : ''}
        </tr>`;
    }).join('');
}

/**
 * The phone designs (402 wide), as a media query. They are their own layout,
 * not the desktop one narrowed: 60px side margins, every size stepped down
 * (heading 14 on 24, the dated line 10, labels and product lines 8, the
 * address 7), and their own spacing. Each block carries a role class and
 * these rules restyle it; the per-email header spacing comes from shell's
 * `phone` option, because the three phone frames set it differently.
 *
 * In a <style> block of its own. A client that rejects one block outright
 * then keeps the other, and the dark-mode rules above matter more than
 * this. A client that ignores media queries simply shows the desktop
 * layout, which fits a phone already.
 */
const PHONE_CSS = `
  .m-col { padding-left:36px !important; padding-right:36px !important; }
  .m-logo { padding-top:16px !important; padding-bottom:16px !important; }
  .m-logo-img { width:109px !important; height:31px !important; }
  .m-h { font-size:14px !important; line-height:24px !important; letter-spacing:1.4px !important; padding-left:34px !important; padding-right:34px !important; }
  .m-intro { font-size:8px !important; line-height:15px !important; letter-spacing:0.8px !important; }
  .m-dl { font-size:10px !important; line-height:15px !important; letter-spacing:1px !important; }
  .m-link { padding-top:3px !important; line-height:15px !important; font-size:6px !important; }
  .m-link-a { font-size:6px !important; letter-spacing:0.6px !important; }
  .m-label { font-size:8px !important; line-height:15px !important; letter-spacing:0.96px !important; }
  .m-hl-label { padding-top:12px !important; }
  .m-it { font-size:8px !important; line-height:15px !important; letter-spacing:0.96px !important; }
  .m-pt { padding-top:17px !important; }
  .m-r { padding-bottom:25px !important; }
  .m-rl { padding-bottom:26px !important; }
  .m-totals { padding-top:12px !important; }
  .m-sub { font-size:8px !important; line-height:15px !important; letter-spacing:0.96px !important; padding-bottom:2px !important; }
  .m-ship { font-size:8px !important; line-height:15px !important; letter-spacing:0.96px !important; padding-bottom:27px !important; }
  .m-total { font-size:10px !important; line-height:15px !important; letter-spacing:1.2px !important; }
  .m-hl-total { padding-top:19px !important; }
  .m-blk { padding-top:26px !important; font-size:10px !important; line-height:15px !important; }
  .m-blk-t { padding-top:15px !important; font-size:7px !important; line-height:15px !important; }
  .m-hl-close { padding-top:104px !important; }
  .m-hl-close-t { padding-top:61px !important; }
  .m-hide { display:none !important; }
  .m-copy { font-size:7px !important; letter-spacing:0.7px !important; padding-top:33px !important; }
  .m-fb-label { padding-top:27px !important; font-size:7px !important; line-height:15px !important; }
  .m-fb-box { padding-top:1px !important; }
  .m-fb-faces { padding:16px 4px 11px 4px !important; }
  .m-face { width:39px !important; height:39px !important; }
  .m-face-td { padding-left:2px !important; padding-right:2px !important; }
  .m-fb-note { padding-top:7px !important; height:59px !important; font-size:7px !important; line-height:15px !important; }
  .m-fb-submit { padding-top:6px !important; line-height:15px !important; font-size:6px !important; }
  .m-fb-submit-a { font-size:6px !important; }
  .m-fb-win { padding-top:23px !important; font-size:6px !important; line-height:15px !important; letter-spacing:0.1px !important; padding-left:18px !important; padding-right:18px !important; }
  .m-fb-view { line-height:15px !important; font-size:6px !important; }
  .m-fb-view-a { font-size:6px !important; }
  .m-code { padding-left:20px !important; padding-right:20px !important; }
  .m-disc { padding-left:16px !important; padding-right:16px !important; }
  .m-disc-code { font-size:16px !important; letter-spacing:2px !important; }
`;

/** One email's own phone header spacing, from its phone frame. */
function phoneHeaderCss({ logoGap = 25, introTop, deliveryTop, labelTop } = {}) {
    return [
        `.m-gap { padding-top:${Math.max(0, Number(logoGap) - 16)}px !important; }`,
        introTop != null ? `.m-intro { padding-top:${Number(introTop)}px !important; }` : '',
        deliveryTop != null ? `.m-dl { padding-top:${Number(deliveryTop)}px !important; }` : '',
        labelTop != null ? `.m-label { padding-top:${Number(labelTop)}px !important; }` : '',
    ].filter(Boolean).join('\n  ');
}

/** The shipped phone frame's header, which the return emails follow too. */
const PHONE_SHIPPED = { logoGap: 21, introTop: 6, deliveryTop: 9, labelTop: 47 };

/**
 * Gmail on iPhone, in dark mode, inverts every colour in an email: these
 * dark emails come out light grey with black text, and the white wordmark,
 * an image it does not invert, all but disappears. Two things undo it.
 *
 * Backgrounds: Gmail leaves background images alone, and a one-colour
 * gradient is an image. Every dark ground carries its colour as a gradient
 * too, so it stays dark.
 *
 * Text: inverted text on a ground that stayed dark would be black on black,
 * so text is wrapped in two layers that undo the inversion. Both have a
 * black background, one blends with `difference` and the other with
 * `screen`; with black, both blends change nothing. When Gmail inverts,
 * their black becomes white, difference with white inverts everything
 * inside back to its own colours, and screen lays that result on the dark
 * ground without the white. The rules only match inside Gmail (`u + .body`
 * is how Gmail wraps a message), so no other client sees them at all.
 *
 * Images are never wrapped: Gmail does not invert them, so wrapping one
 * would turn it into a negative. A cell whose look depends on its own
 * border or fill — an outlined button, the verification code's white box —
 * is wrapped from outside with gmailKeep() and marked gm-skip, so its
 * border or fill is restored along with its text.
 *
 * Everything above a wrapped block must be a whole number of pixels tall.
 * The two layers share their bounds exactly, but at a fractional position
 * each is anti-aliased on its own, and the white the inverted layer leaves
 * shows through as a hairline box round the text. That is why the logo,
 * the product photos and the outlined buttons have fixed heights.
 */
const GMAIL_CSS = `
  u + .body .gm-s { background:#000; mix-blend-mode:screen; }
  u + .body .gm-d { background:#000; mix-blend-mode:difference; }
`;

/** Wrap markup in the two layers that undo Gmail's inversion. */
const gmailKeep = (html) => `<div class="gm-s"><div class="gm-d">${html}</div></div>`;

/**
 * Applied to every finished email. Dark grounds get their gradient, and
 * every innermost cell holding text is wrapped. Cells with an image, cells
 * that are only spacing, and cells marked gm-skip or bg-w are left as they
 * are.
 */
function protectFromGmailInversion(html) {
    const grounded = html.replace(/style="([^"]*)"/g, (m, css) => (
        /background-color:#0a0a0a/i.test(css) && !/background-image/i.test(css)
            ? `style="${css.replace(/;?\s*$/, '')};background-image:linear-gradient(#0a0a0a,#0a0a0a);"`
            : m
    ));
    return grounded.replace(/<td\b([^>]*)>((?:(?!<\/?td\b)[\s\S])*?)<\/td>/g, (m, attrs, inner) => {
        if (/<img\b/i.test(inner)) return m;
        if (/\b(gm-skip|bg-w)\b/.test(attrs)) return m;
        if (!inner.replace(/&nbsp;|\s|<!--[\s\S]*?-->/g, '')) return m;
        return `<td${attrs}>${gmailKeep(inner)}</td>`;
    });
}

// The rows shell() places itself, and the newsletter places wherever its
// order says.

// Fixed at the design's 16px / 1.92px rather than sized by string
// length. The old rule gave "THANK YOU" 34px — more than twice the
// design — and a longer heading 24px, so no two emails agreed.
const headingRow = (heading, align = 'center', top = 14) => `
      <tr><td align="${align}" class="c-w m-h" style="padding:${top}px 24px 0 24px;font-family:${FONT_SERIF};font-size:16px;line-height:22px;letter-spacing:1.92px;color:#ffffff;">
        ${esc(heading)}
      </td></tr>`;

const introRow = (intro, align = 'center', top = 20, font = `font-family:${FONT_SANS};font-weight:300;`) => `
      <tr><td align="${align}" class="c-w m-intro" style="padding:${top}px 24px 0 24px;${font}font-size:10px;line-height:15px;letter-spacing:1px;color:#ffffff;">
        ${intro}
      </td></tr>`;

// align="left" on a table makes it float, so only the centred one uses it.
const boxAlign = (align) => ({ left: 'style="margin:0 auto 0 0;"', right: 'style="margin:0 0 0 auto;"' }[align] || 'align="center"');

const buttonRow = (cta, align = 'center', top = 44) => `
      <tr><td align="${align}" bgcolor="#0a0a0a" class="bg-d" style="background-color:#0a0a0a;padding:${top}px 24px 0 24px;">
        <!-- Outlined, as the welcome design draws SHOP NOW, rather than the
             filled white button this was: one button style across every
             email, and a white fill is the thing Gmail's dark mode handles
             worst. Wrapped from outside so the outline survives it too. -->
        ${gmailKeep(`<table role="presentation" ${boxAlign(align)} cellpadding="0" cellspacing="0" border="0">
          <tr><td align="center" class="br gm-skip" style="border:1px solid #ffffff;padding:13px 38px;line-height:18px;">
            <a href="${esc(cta.href)}" class="c-w" style="font-family:${FONT_SANS};font-size:10px;line-height:18px;letter-spacing:0.22em;color:#ffffff;text-decoration:none;">${esc(cta.label)}</a>
          </td></tr>
        </table>`)}
      </td></tr>`;

/**
 * The wrapper every customer-facing message shares.
 *
 * One place for the black ground, the wordmark, the typographic rhythm and
 * the footer, so a confirmation, a cancellation and a return update read as
 * the same brand rather than three different senders. Store and ops alerts
 * deliberately do not use it — those are worksheets, and dressing them up
 * only makes the useful line harder to find.
 *
 * Tables and inline styles throughout: Outlook renders with Word's engine
 * and understands little else. The logo is a PNG because every mail client
 * strips inline SVG, and it carries styled alt text so a blocked image still
 * reads as MORBEI rather than a broken-image icon.
 */
function shell({ title, eyebrow, heading, intro = '', body = '', cta, media = '',
    footerNote = '', isTest = false, footerTop = 44, logoGap = 40, phone = {}, hero = '', preheader = '',
    extraCss = '' }) {
    return protectFromGmailInversion(`<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="supported-color-schemes" content="dark">
<title>${esc(String(title || heading))}</title>
<style>
  /* Apple Mail and a few others will fetch this; Gmail strips @font-face
     and falls through the stack to Georgia. Served from our own domain,
     like the logo and the welcome photograph. */
  @font-face {
    font-family: 'Castoro Titling';
    font-style: normal;
    font-weight: 400;
    src: url('${SITE_URL}/fonts/CastoroTitling-Regular.ttf') format('truetype');
  }
  :root { color-scheme: dark; supported-color-schemes: dark; }
  /* Gmail's dark-mode pass rewrites colours and stamps data-ogsc (text) or
     data-ogsb (background) on whatever it changed, holding the original.
     Without this it flips a dark email to light — and because it never
     inverts images, the white logo then disappears against a light ground.
     Putting the palette back here keeps the design intact; the tiled
     background image below holds the ground, since background images are the
     one thing the pass leaves alone. */
  [data-ogsc].c-w, [data-ogsb].c-w, [data-ogsc] .c-w, [data-ogsb] .c-w { color: #ffffff !important; }
  [data-ogsc].c-m, [data-ogsb].c-m, [data-ogsc] .c-m, [data-ogsb] .c-m { color: #8a8a8a !important; }
  [data-ogsc].c-f, [data-ogsb].c-f, [data-ogsc] .c-f, [data-ogsb] .c-f { color: #6a6a6a !important; }
  [data-ogsc].c-c, [data-ogsb].c-c, [data-ogsc] .c-c, [data-ogsb] .c-c { color: #4a4a4a !important; }
  [data-ogsc].c-a, [data-ogsb].c-a, [data-ogsc] .c-a, [data-ogsb] .c-a { color: #d08a28 !important; }
  [data-ogsc].c-k, [data-ogsb].c-k, [data-ogsc] .c-k, [data-ogsb] .c-k { color: #0a0a0a !important; }
  [data-ogsc].bg-d, [data-ogsb].bg-d, [data-ogsc] .bg-d, [data-ogsb] .bg-d { background-color: #0a0a0a !important; }
  [data-ogsc].bg-w, [data-ogsb].bg-w, [data-ogsc] .bg-w, [data-ogsb] .bg-w { background-color: #ffffff !important; }
  [data-ogsc].br, [data-ogsb].br, [data-ogsc] .br, [data-ogsb] .br { border-color: #6c6c6c !important; }
</style>
<style>
${GMAIL_CSS}
</style>
<style>
@media only screen and (max-width: 480px) {
${PHONE_CSS}
  ${phoneHeaderCss(phone)}
}
/* The design's 60px margins leave 200px of content on a 320px screen,
   which the code box and the five faces do not fit. Narrower margins
   there, rather than an email that scrolls sideways. */
@media only screen and (max-width: 359px) {
  .m-col { padding-left:12px !important; padding-right:12px !important; }
}
</style>${extraCss ? `
<style>
${extraCss}
</style>` : ''}
</head>
<body class="body bg-d" style="margin:0;padding:0;background:#0a0a0a;background-color:#0a0a0a;">
${preheader ? `<div style="display:none;max-height:0;max-width:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:#0a0a0a;opacity:0;">${esc(preheader)}${'&nbsp;&zwnj;'.repeat(60)}</div>
` : ''}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#0a0a0a" class="bg-d"
       background="${SITE_URL}/email-bg.png"
       style="background-color:#0a0a0a;background-image:url('${SITE_URL}/email-bg.png');background-repeat:repeat;margin:0;padding:0;">
  <tr><td align="center" bgcolor="#0a0a0a" class="bg-d m-col" style="padding:0;background-color:#0a0a0a;">
    <!--[if mso]><table role="presentation" width="803" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
    <!-- Fluid, capped at 803: the Figma's 755 content column plus the 24px
         gutter each side, so on a wide screen the content and its hairlines
         are exactly 755 across, as the designs draw them. Capping the column
         itself at 755 made the content 707, because the gutters came out of
         it. The gutters stay, for phones, where text must not touch the edge.

         The width of the Figma's content column matters so
         the designs can be held against a render at the same measure and
         the lines wrap where they wrap in the file. 600 is the old safe
         default and is what this was; it is narrower than every current
         client's reading pane, and at 755 the type set here (10px meta,
         8px prices) stops looking oversized next to the design.
    
         Still fluid, never fixed: a fixed width runs off the side of a
         phone and takes the price column with it, and these are read on
         phones. Outlook ignores max-width, hence the conditional table
         above, which is why that one carries the number too.
    
         It carries the dark ground itself rather than letting the outer
         table show through. Transparent, it was readable only for as long
         as something behind it stayed dark — and in Gmail's Android dark
         mode nothing did: the pass painted this column light, the rules
         above dutifully forced .c-w back to white, and white text landed on
         a white card. Greys survived, so the mail looked merely faded while
         every white element vanished. A verification code is a .c-w
         heading, which made it invisible; it was still legible only because
         it is also in the subject line. -->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
           bgcolor="#0a0a0a" class="bg-d" style="width:100%;max-width:803px;background-color:#0a0a0a;">

      <!-- The wordmark is 134 wide and 21 from the top in every design. It
           fills 748 of the PNG's 800 width and starts 45 of 230 down, so the
           image is 143 wide and sits 13 from the top. logoGap is the space
           down to the heading, which the designs set differently: welcome
           and confirmed sit higher than shipped and delivered. -->
      <!-- Gmail on iPhone, in dark mode, inverts every colour in an email,
           so this dark ground comes out near-white and the text near-black.
           It never inverts images, so the white wordmark stayed white and
           all but vanished. It also leaves background images alone, and a
           one-colour gradient is an image: this row keeps its dark ground
           there, and the wordmark on it. Everywhere else the gradient is the
           same #0a0a0a as the colour under it, so nothing changes. -->
      <tr><td align="center" bgcolor="#0a0a0a" class="bg-d m-logo" style="padding:13px 24px 13px 24px;background-color:#0a0a0a;background-image:linear-gradient(#0a0a0a,#0a0a0a);">
        <img src="${SITE_URL}/email-logo.png" width="143" height="41" alt="MORBEI" class="c-w m-logo-img"
             style="display:block;width:143px;max-width:60%;height:41px;border:0;margin:0 auto;color:#ffffff;font-family:${FONT_SANS};font-size:18px;letter-spacing:0.42em;">
      </td></tr>
      <!-- The rest of the gap to the heading, outside the logo's band, so
           where that band shows it sits evenly round the wordmark. -->
      <tr><td class="m-gap" style="padding:${Math.max(0, Number(logoGap) - 13)}px 0 0 0;font-size:0;line-height:0;">&nbsp;</td></tr>
${hero ? `${hero}
      <tr><td style="padding:40px 0 0 0;font-size:0;line-height:0;">&nbsp;</td></tr>` : ''}
${isTest ? `
      <tr><td align="center" style="padding:0 24px 24px 24px;">
        <div class="c-a br" style="border:1px solid #d08a28;color:#d08a28;font-family:${FONT_SANS};font-size:11px;letter-spacing:0.2em;padding:8px 0;">TEST ORDER — CHARGED RS. 1</div>
      </td></tr>` : ''}
${eyebrow ? `
      <tr><td align="center" class="c-m" style="padding:0 24px;font-family:${FONT_SANS};font-size:10px;letter-spacing:0.3em;color:#8a8a8a;">
        ${esc(eyebrow)}
      </td></tr>` : ''}
${heading ? headingRow(heading) : ''}
${intro ? introRow(intro) : ''}

${/* The body goes between this table's rows, so it must itself be rows. A
     bare <table> here is not allowed inside a table: the browser closes
     this column where it starts, and the footer then renders outside it,
     full width. Four emails did exactly that until they were wrapped. */ ''}${body}

${cta ? (cta.style === 'link' ? `
      <tr><td align="center" bgcolor="#0a0a0a" class="bg-d" style="background-color:#0a0a0a;padding:22px 24px 0 24px;">
        <a href="${esc(cta.href)}" class="c-w" style="font-family:${FONT_SANS};font-size:10px;letter-spacing:0.18em;color:#ffffff;text-decoration:underline;">${esc(cta.label)}</a>
      </td></tr>` : buttonRow(cta)) : ''}

${media ? `
      <tr><td align="center" style="padding:44px 0 0 0;">
        ${media}
      </td></tr>` : ''}

      <tr><td align="center" bgcolor="#0a0a0a" class="bg-d c-w" style="background-color:#0a0a0a;padding:${Number(footerTop)}px 24px 10px 24px;font-family:${FONT_SANS};font-weight:300;font-style:italic;font-size:7px;line-height:15px;letter-spacing:0.7px;color:#ffffff;">
        FOR QUERIES OR CUSTOMER SUPPORT CONTACT:<br>
        <a href="mailto:${esc(STORE_EMAIL)}" class="c-w" style="color:#ffffff;text-decoration:none;">${esc(STORE_EMAIL.toUpperCase())}</a><br>
        ${esc(STORE_PHONE)}
      </td></tr>
      <!-- The design sets this at white, half opacity. Opacity is not
           reliable across mail clients, so it is the colour that 50% white
           resolves to on this ground, and c-m restores it in Gmail's dark
           pass. -->
      <tr><td align="center" bgcolor="#0a0a0a" class="bg-d c-m m-copy" style="background-color:#0a0a0a;padding:29px 24px 44px 24px;font-family:${FONT_SANS};font-weight:400;font-size:10px;line-height:26px;letter-spacing:1px;color:#8a8a8a;">
        © ${new Date().getFullYear()} MORBEI. ALL RIGHTS RESERVED.${footerNote ? `<br><br>${footerNote}` : ''}
      </td></tr>

    </table>
    <!--[if mso]></td></tr></table><![endif]-->
  </td></tr>
</table>
</body></html>`);
}

/**
 * The design's hairline, with the gap above it the caller needs. #6c6c6c is
 * the colour sampled off the Figma frames; #2a2a2a, which this was, drew
 * every rule in these emails at about a third of the design's strength.
 *
 * A filled 1px cell rather than a border, and filled twice — bgcolor for
 * Outlook, a one-colour gradient for everyone else — because Gmail on
 * iPhone inverts border and background colours in dark mode but leaves
 * background images alone, so this is the form of a line that keeps its
 * grey there.
 */
const hairline = (top, phone = '') => `      <tr><td${phone ? ` class="${phone}"` : ''} style="padding:${top}px 24px 0 24px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr><td height="1" bgcolor="#6c6c6c" style="height:1px;font-size:1px;line-height:1px;background-color:#6c6c6c;background-image:linear-gradient(#6c6c6c,#6c6c6c);">&nbsp;</td></tr>
        </table>
      </td></tr>`;

/**
 * The order summary the designs repeat in all three order emails: the lines
 * with their prices, the totals, and where it is going.
 *
 * One function because the designs are identical across confirmed, shipped
 * and delivered — the only thing that changes above it is the heading. Three
 * copies of this markup would drift, and the one that drifted would be the
 * one nobody re-read.
 */
function orderSummaryBlock({ cartLines, order, addr = {}, user = {}, shippingTo = true, labelTop = 59 }) {
    const itemsTotal = (cartLines || []).reduce((sum, l) => sum + l.price * l.quantity, 0);

    // A total that is not a number must never reach rupees(), because
    // rupees() renders it as "RS. 0" — Number(NaN || 0) is 0, NaN being
    // falsy. That is the worst possible failure here: not a visible error a
    // customer would query, but a plausible receipt telling someone the
    // dress they paid 5,770 for was free. It shipped exactly once, on order
    // #1022, and nothing caught it because every layer did something
    // reasonable with the value it was handed.
    //
    // So the arithmetic is checked rather than trusted. The fallback is the
    // sum of the lines actually printed above, which is right whenever
    // shipping was free — the usual case — and is in any event the number
    // this email already shows as SUBTOTAL, so the two cannot contradict
    // each other in front of a customer.
    const rawPaid = Number(order.total_amount) / 100;
    const paid = Number.isFinite(rawPaid) ? rawPaid : itemsTotal;
    if (!Number.isFinite(rawPaid)) {
        const message = `Order ${order.id ?? '?'} reached an email template without a usable `
            + `total_amount (got ${JSON.stringify(order.total_amount)}). The summary fell back `
            + 'to the sum of its lines. Whatever loaded this row is not selecting the column.';
        console.error(message);
        notifySlackError('Order email built without a total', new Error(message)).catch(() => {});
    }

    const { discountPaise, shippingPaise } = orderMoney(order);
    const discount = discountPaise / 100;
    const shippingPaid = shippingPaise / 100;
    const method = (order.shipping_method || 'standard').toLowerCase();
    const methodLabel = method === 'priority' ? 'PRIORITY' : 'STANDARD';

    const street = String(addr.address || addr.address1 || '').trim();
    const cityLine = [addr.city, [addr.state || addr.province, addr.zip].filter(Boolean).join(' ')]
        .filter(Boolean).join(', ');
    const addressHtml = [
        esc([addr.firstName || user.first_name, addr.lastName || user.last_name].filter(Boolean).join(' ')),
        street && cityLine
            ? `${esc(street)}, <br class="m-hide">${esc(cityLine)}`
            : esc(street || cityLine),
        esc(addr.country || 'India'),
        esc(addr.phone || user.phone || ''),
    ].filter((l) => l && String(l).trim());

    // The design's order, measured off the Figma frames: the label sits
    // ABOVE its hairline, the totals have no rule between SHIPPING and
    // TOTAL, and the block closes on a hairline the footer sits under. The
    // delivered design drops SHIPPING TO — the parcel is already there.
    const totalsRow = (label, value, { size = 10, spacing = 1.2, bottom = 0, phone = '' } = {}) => `
          <tr>
            <td class="c-w ${phone}" style="font-weight:800;font-size:${size}px;line-height:${size + 4}px;letter-spacing:${spacing}px;color:#ffffff;padding-bottom:${bottom}px;">${label}</td>
            <td width="120" align="right" class="c-w ${phone}" style="font-weight:800;font-size:${size}px;line-height:${size + 4}px;letter-spacing:${spacing}px;color:#ffffff;padding-bottom:${bottom}px;">${value}</td>
          </tr>`;

    // A replacement is stored at a price of zero, and printed as one it read
    // as a receipt for a dress that cost RS. 0. It is not a purchase, so it
    // says what is true: there is nothing to pay.
    const free = isReplacement(order);

    return `
      <tr><td bgcolor="#0a0a0a" class="bg-d c-w m-label" style="background-color:#0a0a0a;padding:${Number(labelTop)}px 24px 0 24px;font-family:${FONT_SERIF};font-size:12px;letter-spacing:1.44px;color:#ffffff;">
        ${free ? 'YOUR REPLACEMENT' : 'ORDER SUMMARY'}
      </td></tr>
${hairline(18, 'm-hl-label')}
      <tr><td bgcolor="#0a0a0a" class="bg-d" style="background-color:#0a0a0a;padding:22px 24px 0 24px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          ${itemRowsHtml(cartLines, { showPrice: !free })}
        </table>
      </td></tr>
${hairline(0)}
      <tr><td bgcolor="#0a0a0a" class="bg-d m-totals" style="background-color:#0a0a0a;padding:29px 24px 0 24px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="font-family:${FONT_SANS};">
          ${free ? totalsRow('TOTAL', 'NO CHARGE', { size: 12, spacing: 1.44, phone: 'm-total' })
        : `${totalsRow('SUBTOTAL', rupees(itemsTotal), { bottom: 14, phone: 'm-sub' })}
          ${discount > 0 ? totalsRow(`DISCOUNT (${esc(order.discount_code)})`, `- ${rupees(discount)}`, { bottom: 14, phone: 'm-sub' }) : ''}
          ${totalsRow(`SHIPPING (${methodLabel})`, shippingPaid > 0 ? rupees(shippingPaid) : 'FREE', { bottom: 32, phone: 'm-ship' })}
          ${totalsRow('TOTAL', rupees(paid), { size: 12, spacing: 1.44, phone: 'm-total' })}`}
        </table>
      </td></tr>
${shippingTo ? `${hairline(33, 'm-hl-total')}
      <tr><td bgcolor="#0a0a0a" class="bg-d c-w m-blk" style="background-color:#0a0a0a;padding:36px 24px 0 24px;font-family:${FONT_SANS};font-weight:800;font-size:12px;line-height:16px;letter-spacing:0.7px;color:#ffffff;">
        SHIPPING TO
      </td></tr>
      <tr><td bgcolor="#0a0a0a" class="bg-d c-w m-blk-t" style="background-color:#0a0a0a;padding:18px 24px 0 24px;font-family:${FONT_SANS};font-weight:400;font-size:10px;line-height:20px;letter-spacing:0.7px;color:#ffffff;text-transform:uppercase;">
        ${addressHtml.join('<br>')}
        ${user.email ? `<br>${esc(user.email)}` : ''}
      </td></tr>
${hairline(58, 'm-hl-close')}` : hairline(85, 'm-hl-close-t')}`;
}

/** A labelled block inside the shell's body — "ORDER SUMMARY", "DELIVERY". */
function section(label, html, topPadding = 40) {
    return `      <tr><td class="c-w" style="padding:${topPadding}px 24px 0 24px;font-family:${FONT_SANS};font-size:11px;letter-spacing:0.26em;color:#ffffff;">
        ${esc(label)}
      </td></tr>
      <tr><td class="c-m" style="padding:18px 24px 0 24px;font-family:${FONT_SANS};font-size:12px;line-height:22px;letter-spacing:0.1em;color:#8a8a8a;">
        ${html}
      </td></tr>`;
}

export async function sendOrderConfirmation({ order, user, cartLines, shippingAddress, shopifyOrderId }) {
    // Plain rows for the store's copy, which is a worksheet, not a showpiece.
    const itemsHtml = cartLines.map(l => {
        const options = lineOptions(l);
        return `<tr>
            <td style="padding:6px 0;font-size:13px;">${esc(l.title)}${options ? `<br><span style="color:#888;font-size:12px;">${esc(options)}</span>` : ''}</td>
            <td style="padding:6px 0;font-size:13px;text-align:center;">${l.quantity}</td>
            <td style="padding:6px 0;font-size:13px;text-align:right;">₹${(l.price * l.quantity).toFixed(2)}</td>
        </tr>`;
    }).join('');

    const totalAmount = (Number(order.total_amount) / 100).toFixed(2);
    const orderNo = order.shopify_order_number || order.id;
    const addr = shippingAddress;
    // The checkout form has no city field — build the line from whatever
    // parts exist so a missing field never prints "undefined"
    const addressParts = [
        addr.address || addr.address1,
        addr.city,
        [addr.state || addr.province, addr.zip].filter(Boolean).join(' '),
        addr.country || 'India',
    ].filter(part => part && String(part).trim());
    const addressLine = esc(addressParts.join(', '));


    const customerHtml = shell({
        title: numberOf(order) ? `Order ${orderNo}` : 'Your order',
        // No eyebrow: the design leads on the serif heading, with the status
        // as a quiet line beneath it.
        heading: 'THANK YOU',
        intro: `YOUR ORDER HAS BEEN CONFIRMED${numberOf(order) ? `<br>
                ${numberLine(order)}` : ''}`,
        isTest: Boolean(order.is_test),
        // Everything sits in the body because the design puts the link
        // between the dated line and the summary, where the shell's own cta
        // slot (which renders after the body) cannot reach.
        body: `${deliveryRow(order, 31)}${statusLinkRow(18)}${orderSummaryBlock({ cartLines, order, addr, user, labelTop: 54 })}`,
        footerTop: 18,
        phone: { logoGap: 25, introTop: 2, deliveryTop: 13, labelTop: 52 },
    });

    const storeHtml = `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#1a1a1a;">
        <h2 style="font-size:16px;letter-spacing:0.2em;">NEW ORDER #${orderNo}</h2>
        <p><strong>Customer:</strong> ${esc(user.first_name)} ${esc(user.last_name)} (${esc(user.email)})</p>
        <p><strong>Phone:</strong> ${esc(addr.phone || user.phone || 'not provided')}</p>
        <p><strong>Amount:</strong> ₹${totalAmount} &nbsp;|&nbsp; <strong>Shipping:</strong> ${esc(order.shipping_method || 'standard')}</p>
        <p><strong>Shipping to:</strong> ${esc(addr.firstName || user.first_name)} ${esc(addr.lastName || user.last_name)}, ${addressLine}</p>
        <table style="width:100%;border-collapse:collapse;margin-top:16px;">
            <thead><tr><th style="text-align:left;">Item</th><th>Qty</th><th style="text-align:right;">Price</th></tr></thead>
            <tbody>${itemsHtml}</tbody>
        </table>
        ${Number(order.discount_paise) > 0 ? `<p><strong>Discount:</strong> ${esc(order.discount_code)}, ₹${(Number(order.discount_paise) / 100).toFixed(2)} off (already taken off the amount above)</p>` : ''}
        ${shopifyOrderId ? `<p><strong>Shopify Order ID:</strong> ${shopifyOrderId}</p>` : ''}
    </div>`;

    const mailPromises = [];

    // Customer confirmation
    if (user.email) {
        mailPromises.push(
            deliver({
                from: STORE_FROM,
                to: user.email,
                subject: `Your MORBEI order${forSubject(order)} is confirmed`,
                html: customerHtml,
            })
        );
    }

    // Store notification
    if (STORE_EMAIL) {
        mailPromises.push(
            deliver({
                from: STORE_FROM,
                to: STORE_EMAIL,
                subject: `New Order #${orderNo} — ₹${totalAmount} — ${user.first_name} ${user.last_name}`,
                html: storeHtml,
            })
        );
    }

    await deliverAll(mailPromises, 'order confirmation');
}

/**
 * Tell the customer their parcel is on its way.
 *
 * Nothing in Shopify triggers this: fulfilling by hand sends only Shopify's
 * own notice, which goes out as morbei.com against an SPF record that does
 * not authorise Shopify and is refused at the far end. The sweep in
 * reconcile.js decides when to call this; all it does is write the message.
 */
export async function sendShipmentNotice({ order, user, cartLines, tracking }) {
    if (!user?.email) return;

    const orderNo = order.shopify_order_number || order.id;
    const carrier = tracking?.trackingCompany;
    const number = tracking?.trackingNumber;
    const url = tracking?.trackingUrl;

    let addr = {};
    try { addr = JSON.parse(order.shipping_address || '{}'); } catch { /* best effort */ }

    // Only claim a carrier or a number when there is one. A shipping notice
    // with "undefined" where the tracking should be reads worse than one that
    // simply says the parcel has left.
    const trackingRows = [
        carrier ? `<span class="c-w" style="color:#ffffff;">${esc(carrier)}</span>` : null,
        number ? `${esc(String(number))}` : null,
    ].filter(Boolean).join('<br>');

    await deliver({
        from: STORE_FROM,
        to: user.email,
        replyTo: STORE_EMAIL || undefined,
        subject: `Your MORBEI ${isReplacement(order) ? 'replacement' : 'order'}${forSubject(order)} is on its way`,
        html: shell({
            title: `Order ${orderNo} shipped`,
            heading: isReplacement(order) ? 'YOUR REPLACEMENT HAS BEEN SHIPPED' : 'YOUR ORDER HAS BEEN SHIPPED',
            logoGap: 62,
            footerTop: 18,
            phone: PHONE_SHIPPED,
            intro: numberLine(order),
            isTest: Boolean(order.is_test),
            // Tracking first, because on a shipping notice it is the thing
            // being waited for; then the same summary the other two carry.
            body: `${deliveryRow(order)}
${url ? `
      <tr><td align="center" bgcolor="#0a0a0a" class="bg-d" style="background-color:#0a0a0a;padding:20px 24px 0 24px;">
        <a href="${esc(url)}" class="c-w" style="font-family:${FONT_SANS};font-size:10px;letter-spacing:0.18em;color:#ffffff;text-decoration:underline;">TRACK PARCEL</a>
      </td></tr>` : statusLinkRow()}
${trackingRows ? section('TRACKING', trackingRows, 34) : ''}
${orderSummaryBlock({ cartLines, order, addr, user })}`,
        }),
    });
}

/**
 * Tell the customer the parcel has arrived, and that the clock has started.
 *
 * Sent when the order is marked delivered from the dashboard, which is also
 * the moment delivered_at is written — and delivered_at is what the seven-day
 * return window is counted from. Saying so here is the only notice a customer
 * gets that the window is open, and when it closes.
 */
/** Where this server answers from outside, for a form inside an email. */
const API_URL = (process.env.PUBLIC_API_URL?.trim()
    || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : 'https://morbei-production.up.railway.app')).replace(/\/$/, '');

/**
 * The approved feedback box as a form, answered inside the email.
 *
 * Gmail and Apple Mail submit it, and open the page it answers with. Outlook
 * and Yahoo on iPhone do not, so a link to the feedback page shows wherever
 * the form is not known to work. For now only the email tester sends it.
 *
 * The faces are backgrounds, not <img>: a phone may open a picture that is
 * tapped. The design shows no round buttons, so FEEDBACK_FORM_CSS turns each
 * one into its face filled white when chosen, which is what the layers round
 * it are for. An app that ignores those styles shows the button underneath.
 */
function feedbackForm(order) {
    const token = signFeedbackToken(order.id);
    const face = (n) => `<td align="center" class="gm-skip m-face-td" style="padding:0 6px;">
                <label class="m-ff" style="display:block;width:58px;height:88px;margin:0 auto;font-size:0;line-height:0;text-align:center;background-image:url('${SITE_URL}/email-face-${n}.png');background-size:58px 58px;background-position:center top;background-repeat:no-repeat;cursor:pointer;">
                  <span class="m-ff-l m-ff-1"><span class="m-ff-l m-ff-2"><span class="m-ff-l m-ff-2"><span class="m-ff-l m-ff-3"><span class="m-ff-l m-ff-4"><span class="m-ff-l m-ff-5"><input type="radio" name="rating" value="${n}" aria-label="${n} out of 5" class="m-ff-i" style="width:16px;height:16px;margin:66px 0 0 0;padding:0;cursor:pointer;"></span></span></span></span></span></span>
                </label>
              </td>`;
    return `
      <tr><td bgcolor="#0a0a0a" class="bg-d c-w m-fb-label" style="background-color:#0a0a0a;padding:23px 24px 0 24px;font-family:${FONT_SANS};font-size:10px;line-height:14px;letter-spacing:0.1em;color:#ffffff;font-style:italic;text-transform:uppercase;">
        TELL US HOW WE DID
      </td></tr>
      <tr><td bgcolor="#0a0a0a" class="bg-d m-fb-box" style="background-color:#0a0a0a;padding:27px 24px 0 24px;">
        <form action="${esc(API_URL)}/api/feedback/email" method="post" target="_blank" style="margin:0;padding:0;">
        <input type="hidden" name="t" value="${esc(token)}">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="br" style="border:1px solid #6c6c6c;">
          <tr><td class="m-ff-row" style="padding:16px 10px 5px 10px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>${[5, 4, 3, 2, 1].map(face).join('')}</tr>
            </table>
          </td></tr>
          <tr><td height="1" bgcolor="#6c6c6c" style="height:1px;font-size:1px;line-height:1px;background-color:#6c6c6c;background-image:linear-gradient(#6c6c6c,#6c6c6c);">&nbsp;</td></tr>
          <tr><td align="center" class="gm-skip" style="padding:0;"><label class="c-w m-ff-more" style="display:block;padding:15px 16px 0 16px;font-family:${FONT_SANS};font-size:10px;line-height:14px;letter-spacing:0.1em;color:#ffffff;text-align:center;text-transform:uppercase;">${gmailKeep('TELL US MORE')}
            <textarea name="comment" rows="3" maxlength="2000" aria-label="Tell us more" class="c-w m-ff-c" style="display:block;box-sizing:border-box;width:100%;height:81px;margin:0;padding:5px 0 0 0;border:0;border-radius:0;outline:0;resize:none;-webkit-appearance:none;appearance:none;background-color:#0a0a0a;color:#ffffff;-webkit-text-fill-color:#ffffff;font-family:${FONT_SANS};font-size:14px;line-height:20px;letter-spacing:0;text-align:center;text-transform:none;"></textarea>
          </label></td></tr>
        </table>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr><td align="center" class="gm-skip m-ff-end" style="padding:6px 0 0 0;"><input type="submit" value="SUBMIT" class="c-w m-ff-s" style="display:block;margin:0 auto;height:38px;-webkit-appearance:none;appearance:none;border:0;border-radius:0;background-color:#0a0a0a;color:#ffffff;-webkit-text-fill-color:#ffffff;padding:0 30px;font-family:${FONT_SANS};font-size:10px;line-height:18px;letter-spacing:0.1em;text-decoration:underline;cursor:pointer;"></td></tr>
        </table>
        </form>
      </td></tr>
      <tr class="m-ff-help"><td align="center" bgcolor="#0a0a0a" class="bg-d" style="background-color:#0a0a0a;padding:4px 24px 0 24px;font-size:9px;line-height:16px;">
        <a href="${SITE_URL}/feedback?t=${encodeURIComponent(token)}" class="c-m" style="font-family:${FONT_SANS};font-size:9px;letter-spacing:0.1em;color:#8a8a8a;text-decoration:underline;text-transform:uppercase;">CAN&#39;T SUBMIT? ANSWER HERE</a>
      </td></tr>`;
}

/**
 * How the form comes to look like the design. Separate blocks, because a mail
 * app may throw away a whole block over one selector it does not know.
 *
 * Every app: the phone design's measurements.
 *
 * Gmail (`u + .body`, see GMAIL_CSS) has no :checked, so only the browser's
 * own button can show which face was chosen: it is the one thing that turns
 * blue. It lies over the face, and the layers round it make white of its
 * blue and nothing of anything else:
 *   5  white, so that what the button does not cover counts as not chosen
 *   4  keeps a green only where the button has colour, grey where it has not
 *   3  takes that grey away, leaving black
 *      and 2 makes a grey of what is left
 *   2  used twice: doubles that grey to white, and black stays black
 *   1  turns the face under the white round: a white disc, the face in black
 * Layer 4 is green only inside the circle of the face, which cuts the shape;
 * the face's own line is left as the smooth edge.
 * The colours are gradients because Gmail's dark mode leaves those alone.
 * Only layer 1 has the size that shows. The others reach past it, or their
 * edges, which fall between pixels, would show as a faint line.
 *
 * A chosen button is not blue all over. Chrome's has a blue dot, 0.6 of its
 * width, in a white gap; it is sized so the dot fills the face. An iPhone's
 * is blue with a white dot; it is far larger than the face, which lies on the
 * blue near its top. Gmail on Android follows a media query on orientation
 * and Gmail on iPhone does not, which tells the two apart.
 *
 * Apple Mail knows :checked, and Gmail and Outlook drop those rules.
 *
 * Gmail does not turn the colours of form fields round in dark mode, so the
 * comment and SUBMIT are not wrapped in gmailKeep(), which would.
 */
const chosenFace = (at, { width, height, top, size, radius }) => `
  ${at}.m-ff { width:${width}px !important; background-position:center ${top}px !important; }
  ${at}.m-ff-1 { width:${width}px !important; height:${height}px !important; }
  ${at}.m-ff-4 { background-image:radial-gradient(circle at ${width / 2}px ${top + radius}px, #00ff00 ${radius - 1}px, #969696 ${radius}px) !important; }
  ${at}.m-ff-5 { text-indent:-${(size - width) / 2}px !important; }
  ${at}.m-ff-i { width:${size}px !important; height:${size}px !important; }`;
const FEEDBACK_FORM_CSS = `
@media only screen and (max-width: 480px) {
  .m-ff-row { padding:16px 4px 0 4px !important; }
  .m-ff { width:39px !important; height:62px !important; background-size:39px 39px !important; }
  .m-ff-i { margin-top:43px !important; width:14px !important; height:14px !important; }
  .m-ff-more { padding-top:7px !important; font-size:7px !important; line-height:15px !important; }
  .m-ff-c { height:44px !important; padding-top:2px !important; font-size:16px !important; }
  .m-ff-end { padding-top:0 !important; }
  .m-ff-s { height:28px !important; font-size:6px !important; line-height:15px !important; }
}
</style>
<style>
  u + .body .m-ff-help { display:none !important; }
  u + .body .m-ff-l { display:block; width:75px; height:100px; overflow:hidden; text-align:left; }
  u + .body .m-ff-i { margin:0 !important; }
  u + .body .m-ff-1 { mix-blend-mode:difference; background-image:linear-gradient(#ffffff,#ffffff); }
  u + .body .m-ff-2 { mix-blend-mode:hard-light; background-image:linear-gradient(#ffffff,#ffffff); }
  u + .body .m-ff-3 { mix-blend-mode:luminosity; background-image:linear-gradient(#969696,#969696); }
  u + .body .m-ff-4 { mix-blend-mode:difference; }
  u + .body .m-ff-5 { mix-blend-mode:saturation; background-image:linear-gradient(#ffffff,#ffffff); }
  u + .body .m-ff-row { padding-top:0 !important; }
  u + .body .m-ff { height:104px !important; }
  u + .body .m-face-td { padding-left:1px !important; padding-right:1px !important; }${chosenFace('u + .body ', { width: 68, height: 90, top: 16, size: 90, radius: 29 })}
@media only screen and (max-width: 480px) {
  u + .body .m-ff-row { padding-top:13px !important; }
  u + .body .m-face-td { padding-left:0 !important; padding-right:0 !important; }
  u + .body .m-ff { height:57px !important; }${chosenFace('u + .body ', { width: 45, height: 45, top: 3, size: 159, radius: 19.5 })}
}
</style>
<style>
@media only screen and (max-width: 480px) and (orientation: portrait) {
  u + .body .m-ff-row { padding-top:3px !important; }
  u + .body .m-ff { height:67px !important; }${chosenFace('u + .body ', { width: 45, height: 65, top: 13, size: 65, radius: 19.5 })}
}
</style>
<style>
  .m-ff-i:not(:checked) { opacity:0 !important; width:58px !important; height:58px !important; margin:0 !important; }
  .m-ff-i:checked { -webkit-appearance:none !important; appearance:none !important; width:58px !important; height:58px !important; margin:0 !important; border:0 !important; border-radius:50% !important; background:#ffffff !important; mix-blend-mode:difference; }
  .m-ff-help:not(:checked) { display:none !important; }
@media only screen and (max-width: 480px) {
  .m-ff:not(:checked) { height:54px !important; }
  .m-ff-i:not(:checked), .m-ff-i:checked { width:39px !important; height:39px !important; }
}`;

/**
 * The five faces from the design, as a row of links.
 *
 * Each face is a link carrying its own
 * rating, and the click lands on /feedback, which records it and offers the
 * comment box the design shows inside the box here.
 *
 * The faces are PNGs served from our own domain, like the logo, because no
 * mail client renders SVG. They are 116px for a 58px slot, so they stay
 * sharp on a retina screen.
 *
 * Nothing is pre-selected. The Figma shows the middle face filled, which is
 * the selected state being demonstrated; an email that arrives with a
 * rating already chosen is asking a leading question.
 */
function feedbackBlock(order) {
    const token = signFeedbackToken(order.id);
    const face = (n) => {
        const href = `${SITE_URL}/feedback?t=${encodeURIComponent(token)}&r=${n}`;
        return `<td align="center" class="m-face-td" style="padding:0 6px;">
            <a href="${href}" style="text-decoration:none;display:inline-block;">
              <img src="${SITE_URL}/email-face-${n}.png" width="58" height="58" alt="${n} out of 5" class="m-face"
                   style="display:block;width:58px;height:58px;border:0;">
            </a>
          </td>`;
    };

    return `
      <tr><td bgcolor="#0a0a0a" class="bg-d c-w m-fb-label" style="background-color:#0a0a0a;padding:23px 24px 0 24px;font-family:${FONT_SANS};font-size:10px;line-height:14px;letter-spacing:0.1em;color:#ffffff;font-style:italic;text-transform:uppercase;">
        TELL US HOW WE DID
      </td></tr>
      <tr><td bgcolor="#0a0a0a" class="bg-d m-fb-box" style="background-color:#0a0a0a;padding:27px 24px 0 24px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
               class="br" style="border:1px solid #6c6c6c;">
          <tr><td class="m-fb-faces" style="padding:16px 10px 31px 10px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>${[5, 4, 3, 2, 1].map(face).join('')}</tr>
            </table>
          </td></tr>
          <tr><td height="1" bgcolor="#6c6c6c" style="height:1px;font-size:1px;line-height:1px;background-color:#6c6c6c;background-image:linear-gradient(#6c6c6c,#6c6c6c);">&nbsp;</td></tr>
          <!-- The design gives the comment area the same height as the row
               of faces, two equal halves of the box. An email cannot hold a
               working textarea, so the space is kept and the prompt links
               out to the page that can. -->
          <tr><td align="center" valign="top" height="95" class="c-w m-fb-note" style="height:95px;padding:15px 16px 0;font-family:${FONT_SANS};font-size:10px;line-height:14px;letter-spacing:0.1em;color:#ffffff;text-transform:uppercase;">
            <a href="${SITE_URL}/feedback?t=${encodeURIComponent(token)}" class="c-w"
               style="color:#ffffff;text-decoration:none;">TELL US MORE</a>
          </td></tr>
        </table>
      </td></tr>
      <tr><td align="center" bgcolor="#0a0a0a" class="bg-d m-fb-submit" style="background-color:#0a0a0a;padding:16px 24px 0 24px;font-size:10px;line-height:18px;">
        <a href="${SITE_URL}/feedback?t=${encodeURIComponent(token)}" class="c-w m-fb-submit-a"
           style="font-family:${FONT_SANS};font-size:10px;letter-spacing:0.1em;color:#ffffff;text-decoration:underline;text-transform:uppercase;">SUBMIT</a>
      </td></tr>`;
}

export async function sendDeliveryNotice({ order, user, cartLines, returnWindowDays = 7, form = false }) {
    if (!user?.email) return;

    const orderNo = order.shopify_order_number || order.id;
    let addr = {};
    try { addr = JSON.parse(order.shipping_address || '{}'); } catch { /* best effort */ }

    await deliver({
        from: STORE_FROM,
        to: user.email,
        replyTo: STORE_EMAIL || undefined,
        subject: `Your MORBEI ${isReplacement(order) ? 'replacement' : 'order'}${forSubject(order)} has been delivered`,
        html: shell({
            title: `Order ${orderNo} delivered`,
            heading: isReplacement(order) ? 'YOUR REPLACEMENT HAS BEEN DELIVERED!' : 'YOUR ORDER HAS BEEN DELIVERED!',
            logoGap: 64,
            footerTop: 18,
            phone: { logoGap: 24, introTop: 6, labelTop: 39 },
            intro: numberLine(order),
            extraCss: form ? FEEDBACK_FORM_CSS : '',
            isTest: Boolean(order.is_test),
            // Order of the design: ask how it went first, while the parcel
            // is still in their hands, then the returns window, then the
            // summary. The rating is the one thing here with a short shelf
            // life, so it goes above the fold.
            body: `${form ? feedbackForm(order) : feedbackBlock(order)}
      <tr><td align="center" bgcolor="#0a0a0a" class="bg-d m-fb-win" style="background-color:#0a0a0a;padding:66px 24px 0 24px;font-family:${FONT_SANS};font-size:9px;line-height:16px;letter-spacing:0.1em;color:#b3b3b3;font-style:italic;text-transform:uppercase;">
        The return request window for this order is valid for ${Number(returnWindowDays)} days from delivery.
      </td></tr>
      <tr><td align="center" bgcolor="#0a0a0a" class="bg-d m-fb-view" style="background-color:#0a0a0a;padding:0 24px 0 24px;font-family:${FONT_SANS};font-size:9px;line-height:11px;">
        <a href="${SITE_URL}/order-details" class="m-fb-view-a" style="font-family:${FONT_SANS};font-size:9px;line-height:11px;letter-spacing:0.1em;color:#b3b3b3;text-decoration:underline;text-transform:uppercase;">VIEW ORDER</a>
      </td></tr>
${orderSummaryBlock({ cartLines, order, addr, user, shippingTo: false, labelTop: 64 })}`,
        }),
    });
}

/**
 * Notify customer + store that an order was cancelled and a refund issued.
 * refundAmountPaise = amount actually refunded (0 if nothing was captured).
 */
export async function sendOrderCancellation({ order, user, refundAmountPaise, refundId }) {
    const refunded = Number(refundAmountPaise) > 0;
    const refundAmount = (Number(refundAmountPaise || 0) / 100).toFixed(2);
    const orderNo = order.shopify_order_number || order.id;

    // Laid out as the return emails are, which follow the shipped design:
    // heading, the one fact being waited for, the status link, what was
    // cancelled, then what happens next. It used to be the older eyebrow
    // and grey-paragraph layout no design has.
    let lines = [];
    try { lines = JSON.parse(order.items || '[]'); } catch { /* summary is optional */ }
    const refundText = refunded ? rupees(Number(refundAmountPaise) / 100) : null;
    const customerHtml = shell({
        title: `Order ${orderNo} cancelled`,
        heading: 'YOUR ORDER HAS BEEN CANCELLED',
        intro: numberLine(order),
        body: `${statusRow(refunded ? `REFUND OF ${refundText}` : 'NOTHING WAS CHARGED')}
${returnStatusLink()}
${lines.length ? `
      <tr><td bgcolor="#0a0a0a" class="bg-d c-w m-label" style="background-color:#0a0a0a;padding:57px 24px 0 24px;font-family:${FONT_SERIF};font-size:12px;letter-spacing:1.44px;color:#ffffff;">
        ORDER SUMMARY
      </td></tr>
${hairline(18, 'm-hl-label')}
      <tr><td bgcolor="#0a0a0a" class="bg-d" style="background-color:#0a0a0a;padding:22px 24px 0 24px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          ${itemRowsHtml(lines)}
        </table>
      </td></tr>
${hairline(0)}` : hairline(40, 'm-hl-total')}
${labelledBlock('WHAT HAPPENS NEXT', refunded
        ? `A refund of ${refundText} has gone back to your original payment method. It typically appears within 5–7 business days, depending on your bank.`
        : 'No payment had been captured for this order, so there is nothing to refund.')}
${hairline(58, 'm-hl-close')}`,
        logoGap: 62,
        footerTop: 18,
        phone: PHONE_SHIPPED,
    });

    const storeHtml = `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#1a1a1a;">
        <h2 style="font-size:16px;letter-spacing:0.2em;">ORDER CANCELLED #${orderNo}</h2>
        <p><strong>Customer:</strong> ${esc(user.first_name)} ${esc(user.last_name)} (${esc(user.email)})</p>
        <p><strong>Refund:</strong> ${refunded ? `₹${refundAmount} (Razorpay refund ${esc(refundId || '')})` : 'none (no payment captured)'}</p>
        ${order.shopify_order_id ? `<p><strong>Shopify Order ID:</strong> ${esc(order.shopify_order_id)}</p>` : ''}
    </div>`;

    const mailPromises = [];
    if (user.email) {
        mailPromises.push(deliver({
            from: STORE_FROM,
            to: user.email,
            subject: `Your MORBEI order${forSubject(order)} has been cancelled`,
            html: customerHtml,
        }));
    }
    if (STORE_EMAIL) {
        mailPromises.push(deliver({
            from: STORE_FROM,
            to: STORE_EMAIL,
            subject: `Order #${orderNo} cancelled${refunded ? ` — ₹${refundAmount} refunded` : ''}`,
            html: storeHtml,
        }));
    }
    await deliverAll(mailPromises, 'order cancellation');
}

/**
 * Alert the store when a refund could not be issued during cancellation —
 * the customer expects their money back, so this needs manual follow-up.
 */
export async function sendRefundFailureAlert({ orderId, orderNumber, paymentId, amountPaise, errorMessage }) {
    if (!STORE_EMAIL) return;
    const amount = (Number(amountPaise || 0) / 100).toFixed(2);
    // The number the team knows the order by. Our own row id was printed here
    // as "order #57", and somebody was asked to refund it by hand.
    const which = orderNumber ? `order #${orderNumber}` : `an order with no number (our record ${orderId})`;
    await deliver({
        from: STORE_FROM,
        to: STORE_EMAIL,
        subject: `⚠️ ACTION NEEDED: refund failed for ${which}`,
        html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;">
            <h2 style="font-size:16px;letter-spacing:0.15em;color:#b00;">REFUND FAILED</h2>
            <p>A customer tried to cancel ${esc(which)}, but the automatic refund did not go through, so the order has NOT been cancelled. Check it in the Razorpay dashboard. The customer can try again; if you refund by hand, cancel the order in Shopify too.</p>
            <p><strong>Payment ID:</strong> ${esc(paymentId || 'unknown')}</p>
            <p><strong>Amount to refund:</strong> ₹${amount}</p>
            <p><strong>Error:</strong> ${esc(errorMessage || '')}</p>
        </div>`,
    });
}

/**
 * Send contact form submission notification to store.
 */
export async function sendContactNotification({ name, email, subject, message, phone }) {
    if (!STORE_EMAIL) return;
    await deliver({
        from: STORE_FROM,
        to: STORE_EMAIL,
        replyTo: email,
        subject: `[MORBEI Contact] ${subject || `Message from ${name}`}`,
        html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;">
            <h2 style="font-size:16px;letter-spacing:0.15em;">NEW CONTACT MESSAGE</h2>
            <p><strong>Name:</strong> ${esc(name)}</p>
            <p><strong>Email:</strong> <a href="mailto:${esc(email)}">${esc(email)}</a></p>
            ${phone ? `<p><strong>Phone:</strong> ${esc(phone)}</p>` : ''}
            ${subject ? `<p><strong>Subject:</strong> ${esc(subject)}</p>` : ''}
            <p><strong>Message:</strong></p>
            <p style="background:#f9f9f9;padding:16px;border-radius:4px;white-space:pre-line;">${esc(message)}</p>
        </div>`,
    });
}

/**
 * Restock request — a customer asked to be notified when an out-of-stock
 * product comes back. The store follows up manually.
 */
export async function sendRestockRequest({ email, product }) {
    if (!STORE_EMAIL) return;
    await deliver({
        from: STORE_FROM,
        to: STORE_EMAIL,
        replyTo: email,
        subject: `[MORBEI] Restock request: ${product}`,
        html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;">
            <h2 style="font-size:16px;letter-spacing:0.15em;">RESTOCK REQUEST</h2>
            <p><strong>Product:</strong> ${esc(product)}</p>
            <p><strong>Customer:</strong> <a href="mailto:${esc(email)}">${esc(email)}</a></p>
            <p>Notify them when this product is back in stock.</p>
        </div>`,
    });
}

/**
 * Welcome a new newsletter subscriber.
 *
 * The footer promises "PRE LAUNCH ACCESS" and until now delivered silence —
 * a subscriber who hears nothing assumes the form was broken. Carries an
 * unsubscribe link because consent has to be withdrawable to be valid.
 */
/**
 * The six digits that prove an address can actually be read.
 *
 * This is the one email whose arrival is the whole point, so it carries no
 * links, no images beyond the shell's own, and nothing that needs loading —
 * a code that renders as a blocked image is a code nobody can type.
 *
 * It deliberately names what is being authorised. An unexpected code with no
 * context is how people get talked into reading one out to a stranger on the
 * phone, and the last line is there to be quoted back at them.
 */
export async function sendVerificationCode(email, code, minutes, { signIn = false } = {}) {
    await deliver({
        from: STORE_FROM,
        to: email,
        subject: `${code} is your MORBEI ${signIn ? 'sign-in' : 'verification'} code`,
        html: shell({
            title: signIn ? 'Your sign-in code' : 'Your verification code',
            heading: signIn ? 'SIGN IN TO MORBEI' : 'VERIFY YOUR EMAIL',
            // Deliberately not the heading. A heading is white text on the
            // shell's dark ground, and in Gmail's Android dark mode that
            // ground came out white while the restore rules held the text
            // at white — so the code rendered invisible and the only reason
            // anyone could still sign up was that it is in the subject line.
            //
            // A white box with near-black text survives either rendering:
            // left alone it is dark-on-light, and inverted it becomes
            // light-on-dark. Both are legible. What cannot survive is a
            // colour that depends on something else staying the colour it
            // was declared.
            body: `<tr><td style="padding:0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr><td align="center" style="padding:30px 24px 0 24px;">
      ${gmailKeep(`<table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0">
        <tr><td bgcolor="#ffffff" class="bg-w m-code" align="center"
                style="background-color:#ffffff;padding:18px 36px;">
          <span class="c-k" style="color:#0a0a0a;font-family:'Courier New',Courier,monospace;
                       font-size:32px;font-weight:bold;letter-spacing:0.28em;">${esc(code)}</span>
        </td></tr>
      </table>`)}
    </td></tr>
  </table></td></tr>
${messageBody([
    signIn && 'You just tried to sign in. We have updated our website, so your account needs a new password. Enter this code on the sign-in page, then choose one.',
    `It expires in ${Number(minutes)} minutes.`,
    'If you did not ask for this, ignore it. Nobody from MORBEI will ever ask you for this code.',
])}`,
            intro: signIn ? 'ENTER THIS CODE TO SIGN IN' : 'ENTER THIS CODE TO CONFIRM YOUR EMAIL ADDRESS',
        }),
    });
}

/**
 * Welcome to a new account — ours, not Shopify's.
 *
 * Shopify sends its own "customer account welcome" the moment an account is
 * created, in its default template, linking to the myshopify domain. That is
 * the first email a new customer ever gets from this shop, and it did not
 * look like the shop.
 *
 * The discount line appears only when a live code is marked for this email in
 * the DISCOUNTS tab — see welcomeOffer. The first
 * draft of this email promised "WELCOMEMB10 for 10% off" and that code did
 * not exist; the shop had no discount codes at all. A promise in an email is
 * a promise the shop has to keep at the till, so it is checked rather than
 * typed.
 */
/**
 * Ask an existing customer to set a password.
 *
 * This is the most phishing-shaped message the shop will ever send: it
 * arrives unprompted, it is about their password, and it contains a link.
 * Everything here is arranged around being believable to someone who is
 * right to be suspicious.
 *
 *   - It says why, in the first line, before it asks for anything.
 *   - It names nothing it cannot back up, promises no reward, and sets no
 *     deadline. Urgency is the oldest tell in a phishing mail.
 *   - It never asks for the old password, a card, or any detail back.
 *   - It says plainly that an unexpected message can be ignored, which a
 *     real sender can afford to say and an attacker cannot.
 *   - It gives the support address so a doubtful customer has somewhere to
 *     check that is not the link.
 */
/**
 * Paragraphs as the welcome design sets them: centred, 10px uppercase
 * oblique on a 20px line with 1px tracking, in the design's grey, 28px
 * apart, with a 34px gap above the first. Every message-style email uses
 * this — welcome, password reset, the verification code, the
 * newsletter — so they read as one family rather than five.
 *
 * The gap above is a spacer row as well as a margin: Outlook's Word engine
 * ignores margins on a table. Falsy entries are dropped, so a conditional
 * paragraph can be passed as `cond && text`.
 *
 * `width` keeps the text to the same edges as a picture that wide below it.
 */
function messageBody(paras, align = 'center', top = 68, width = 0) {
    const para = (text) => `<tr><td style="padding:0 ${width ? 0 : align === 'center' ? 8 : 24}px 28px;">
        <p class="c-m" style="margin:0;color:#8a8a8a;font-family:${FONT_SANS};
                  font-size:10px;line-height:20px;letter-spacing:1px;text-align:${align};
                  font-style:italic;text-transform:uppercase;">${text}</p></td></tr>`;
    return `<tr><td${width ? ' align="center"' : ''} style="padding:0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
                  style="${width ? `width:100%;max-width:${width}px;margin:${Math.min(34, top)}px auto 0;` : `margin-top:${Math.min(34, top)}px;`}">
    ${top > 34 ? `<tr><td style="height:${top - 34}px;line-height:${top - 34}px;font-size:0;">&nbsp;</td></tr>` : ''}
    ${paras.filter(Boolean).map(para).join('\n    ')}
</table></td></tr>`;
}

/**
 * "You asked to reset your password" — our own, not Shopify's.
 *
 * Shopify's recovery mail generates a link into the Online Store, which this
 * headless build does not serve, so it only ever worked because somebody
 * hand-edited a notification template in the Shopify admin to point here.
 * That template is an undocumented dependency nobody would think to check,
 * and it disappears the day the shop leaves Shopify. This replaces it.
 *
 * The link is built here rather than by the caller because SITE_URL already
 * lives in this file, and a reset link written against a development origin
 * would be a dead link in a real customer's inbox.
 */
export async function sendPasswordReset({ email, firstName, token, expiresInMinutes }) {
    const name = String(firstName || '').trim();
    const minutes = Number(expiresInMinutes) || 60;
    const link = `${SITE_URL}/account/new-password?t=${encodeURIComponent(token)}`;

    await deliver({
        from: STORE_FROM,
        to: email,
        replyTo: STORE_EMAIL || undefined,
        subject: 'Reset your MORBEI password',
        html: shell({
            title: 'Reset your MORBEI password',
            heading: name ? `HELLO ${esc(name.toUpperCase())}` : 'RESET YOUR PASSWORD',
            intro: 'A PASSWORD RESET WAS REQUESTED FOR YOUR ACCOUNT',
            body: messageBody([
                'Use the link below to choose a new password. Your current password keeps '
        + 'working until you do.',
                `The link works once and stops working after ${minutes} minutes, so that an old `
        + `email left in an inbox does not remain a way into your account.`,
                '<strong class="c-w" style="color:#ffffff;">We will never ask you for your '
        + 'existing password, a payment detail, or any personal information by email.</strong> '
        + 'This message only ever asks you to choose a new password on our own site.',
                `If you did not ask for this, you can ignore it — nothing changes unless the link `
        + `is used. Any doubt at all, write to us at ${esc(STORE_EMAIL || '')} instead of clicking.`,
            ]),
            cta: { label: 'CHOOSE A NEW PASSWORD', href: link },
            footerNote: 'You are receiving this because a password reset was requested for your MORBEI account.',
        }),
    });
}

/**
 * The designed welcome, for both ways of joining.
 *
 * The footer says BE A MEMBER and SIGN UP, and used to answer with a bare
 * "you're on the list" under this email's own subject line. Nearly everyone
 * joins that way, so nearly nobody saw the welcome that was designed. Only
 * the third paragraph differs: a subscriber has no wishlist or orders to be
 * told about, and an account holder has not asked for news.
 */
async function sendWelcome({ email, firstName, subscriber = false, unsubscribeUrl }) {
    // Null unless a live code of ours is marked for this email, and the
    // wording comes from the code itself — one worth 5% and an email
    // claiming 10% is the same broken promise as a code that does not exist.
    const offer = await welcomeOffer();
    const name = String(firstName || '').trim();

    await deliver({
        from: STORE_FROM,
        to: email,
        subject: 'Welcome to MORBEI',
        ...(unsubscribeUrl ? { headers: { 'List-Unsubscribe': `<${unsubscribeUrl}>` } } : {}),
        html: shell({
            footerNote: unsubscribeUrl
                ? `<a href="${esc(unsubscribeUrl)}" class="c-m" style="color:#8a8a8a;text-decoration:underline;">UNSUBSCRIBE</a>`
                : '',
            title: 'Welcome to MORBEI',
            // The design puts the name in the heading and drops the eyebrow.
            heading: name ? `WELCOME ${esc(name.toUpperCase())}` : 'WELCOME TO MORBEI',
            intro: "WE'RE GLAD YOU'VE FOUND YOUR WAY TO MORBEI!",
            body: `${messageBody([
                'Some clothes simply complete an outfit. Others change the way you carry '
        + 'yourself. <strong class="c-w" style="color:#ffffff;">We believe in the latter.</strong>',
                "There's something about a great outfit that changes everything. The way you "
        + 'walk into a room, the way you feel in your own skin, the way you see yourself. '
        + 'At MORBEI, we bring that feeling into everyday dressing with pieces that strike '
        + 'the perfect balance between statement and simplicity, making it easy to look put '
        + 'together and feel like yourself.',
                subscriber
                    ? "Now that you're on the list, you'll be the first to hear about new arrivals, "
        + 'editorials and pre-launch access.'
                    : "Now that you've joined us, you're all set to explore our collections, discover "
        + 'new arrivals, save your favourite pieces to your wishlist and keep track of your orders.',
            ], 'center', 68, 559)}${discountBox(offer, '', 'center', 16)}`,
            // No separate button: the design's SHOP NOW is on the photograph below.
            // Below the button on purpose. Gmail clips a long message and
            // hides the rest behind "View entire message", and a photograph
            // this size is what pushes it over — so the words and the link
            // come first and the picture is what gets cut, not the offer.
            // Served from our own domain, like the logo and the background.
            // It used to come from cdn.shopify.com, read live from the
            // account-side image slot so the picture could be changed in the
            // Shopify admin without a deploy. That convenience cost
            // deliverability: an image hosted somewhere other than the
            // sending domain is a spam signal, and Resend flags it. The
            // picture is now a file in public/, so changing it is a commit
            // rather than an admin edit — the trade that was chosen.
            // The designs centre an outlined SHOP NOW on the photograph, so
            // the picture is a cell background rather than an <img>. That
            // choice is what makes it safe: when the image is blocked — which
            // is Gmail's default for a sender it does not know — the bgcolor
            // shows through and a white-outlined button on near-black is
            // still perfectly legible. The same button laid over an <img>
            // would have nothing behind it.
            //
            // No VML fallback: Outlook's Word engine tiles the background
            // attribute instead of covering with it, which is a worse crop
            // rather than a broken layout, and almost nobody here reads on
            // Outlook desktop.
            media: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
                  style="width:100%;max-width:559px;margin:0 auto;">
      <!-- 560x700 is the photograph's own 4:5, so cover crops nothing and
           the whole figure stands as the design intends. The desktop mock
           uses a landscape crop of the same shoot that is not in the file;
           cropping this portrait to that ratio took her head off. -->
      <tr><td align="center" height="700" bgcolor="#0a0a0a" class="bg-d"
              background="${SITE_URL}/email-welcome.jpg"
              style="height:700px;background-color:#0a0a0a;background-image:url('${SITE_URL}/email-welcome.jpg');
                     background-size:cover;background-position:center;background-repeat:no-repeat;">
        ${gmailKeep(`<table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0">
          <tr><td align="center" class="br gm-skip" style="border:1px solid #ffffff;padding:13px 38px;line-height:18px;">
            <a href="${SITE_URL}/shop/all" class="c-w" style="font-family:${FONT_SANS};
               font-size:10px;line-height:18px;letter-spacing:0.22em;color:#ffffff;text-decoration:none;">SHOP NOW</a>
          </td></tr>
        </table>`)}
      </td></tr>
    </table>`,
        }),
    });
}

export const sendAccountWelcome = ({ email, firstName }) => sendWelcome({ email, firstName });

export const sendNewsletterWelcome = (email, unsubscribeUrl) => sendWelcome({
    email, unsubscribeUrl, subscriber: true,
});

/**
 * Alert the store when a payment was captured but Shopify order creation
 * failed — money is in hand with no order behind it, act immediately.
 */
export async function sendFulfillmentFailureAlert({ orderId, razorpayPaymentId, userEmail, amountPaise, errorMessage }) {
    if (!STORE_EMAIL) return;
    await deliver({
        from: STORE_FROM,
        to: STORE_EMAIL,
        subject: `⚠️ ACTION NEEDED: payment captured, no order made (our record ${orderId})`,
        html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;">
            <h2 style="color:#b00020;">Payment captured but the order was NOT made</h2>
            <p>The customer has been charged, but we could not confirm an order for it. The system tries again every hour for three days. Look for the order in the dashboard, and in Shopify if orders are still kept there, before doing anything by hand: making or refunding it while the retries are running can ship or refund it twice.</p>
            <p><strong>Our record (not an order number):</strong> ${orderId}</p>
            <p><strong>Razorpay payment:</strong> ${esc(razorpayPaymentId)}</p>
            <p><strong>Customer:</strong> ${esc(userEmail)}</p>
            <p><strong>Amount:</strong> ₹${(Number(amountPaise) / 100).toFixed(2)}</p>
            <p><strong>Error:</strong> ${esc(errorMessage)}</p>
        </div>`,
    });
}

/**
 * Return and exchange updates, laid out on the shipped email's design.
 *
 * There is no Figma for these; the client asked for them to follow the
 * shipped email, so they take its structure block for block. Heading. One
 * line under it with the fact the customer is waiting for, where the shipped
 * design puts the delivery date. The status link. A summary with the
 * garment's row, labelled above its hairline as the design draws ORDER
 * SUMMARY. Then a bold-labelled block in the SHIPPING TO position carrying
 * what happens next, and the hairline the design closes on above the footer.
 *
 * What they do not carry, deliberately: prices and totals. A return is not a
 * receipt, and the line's price is not always what comes back — a refund is
 * capped at what is left on the payment — so printing it invites the
 * question "why did I get less?". The refund email shows the one figure that
 * matters, in the design's TOTAL style.
 *
 * Fire-and-forget at every call site, like the rest of this file. An email
 * that fails must never roll back a refund that succeeded.
 */

/** The line under the heading: the shipped design's delivery-date slot. */
const statusRow = (text) => `
      <tr><td align="center" bgcolor="#0a0a0a" class="bg-d c-w m-dl" style="background-color:#0a0a0a;padding:24px 24px 0 24px;font-family:${FONT_SANS};font-weight:300;font-size:15px;line-height:21px;letter-spacing:1.5px;color:#ffffff;">
        ${text}
      </td></tr>`;

/** CHECK ORDER STATUS, 34px under the status line as the design sets it. */
const returnStatusLink = () => `
      <tr><td align="center" bgcolor="#0a0a0a" class="bg-d m-link" style="background-color:#0a0a0a;padding:12px 24px 0 24px;font-size:10px;line-height:18px;">
        <a href="${SITE_URL}/order-details" class="c-w m-link-a" style="font-family:${FONT_SANS};font-weight:300;font-size:10px;letter-spacing:1px;color:#ffffff;text-decoration:underline;">CHECK ORDER STATUS</a>
      </td></tr>`;

/** A bold-labelled block in the position and type of the design's SHIPPING TO. */
const labelledBlock = (label, html) => `
      <tr><td bgcolor="#0a0a0a" class="bg-d c-w m-blk" style="background-color:#0a0a0a;padding:32px 24px 0 24px;font-family:${FONT_SANS};font-weight:800;font-size:12px;line-height:16px;letter-spacing:0.7px;color:#ffffff;">
        ${esc(label)}
      </td></tr>
      <tr><td bgcolor="#0a0a0a" class="bg-d c-w m-blk-t" style="background-color:#0a0a0a;padding:18px 24px 0 24px;font-family:${FONT_SANS};font-weight:400;font-size:10px;line-height:20px;letter-spacing:0.7px;color:#ffffff;text-transform:uppercase;">
        ${html}
      </td></tr>`;

/** A refund amount, or null — never a plausible-looking RS. 0. */
function refundRupees(d) {
    const n = Number(d.amount);
    if (Number.isFinite(n) && n > 0) return rupees(n);
    const message = `A refund email for order ${d.orderNumber ?? '?'} was built without a usable `
        + `amount (got ${JSON.stringify(d.amount)}); the figure was left out rather than shown as RS. 0.`;
    console.error(message);
    notifySlackError('Refund email built without an amount', new Error(message)).catch(() => {});
    return null;
}

const RETURN_COPY = {
    received: {
        subject: (n) => `We have your return request — order #${n}`,
        heading: 'WE HAVE YOUR RETURN REQUEST',
        status: () => 'WE WILL REPLY WITHIN 24 HOURS',
        next: () => 'Our team will review it and be in touch. There is nothing for you to do until then — please hold on to the item and its packaging.',
    },
    approved: {
        subject: (n) => `Your return has been approved — order #${n}`,
        heading: 'YOUR RETURN HAS BEEN APPROVED',
        // Pickups are booked by hand, so this is a promise someone has to keep.
        status: () => 'WE ARE BOOKING A PICKUP',
        next: (d) => 'We are arranging for a courier to collect it from you. Please keep the item unused and unworn, with its tags and original packaging intact, and ready to hand over.'
            // Typed on the dashboard for the customer — "pickup within 2-5
            // days" — and until now stored there and never sent.
            + (d.note ? `<br><br>${esc(d.note)}` : ''),
    },
    arrived: {
        subject: (n) => `We have your return — order #${n}`,
        heading: 'WE HAVE RECEIVED YOUR RETURN',
        status: () => 'WE WILL REPLY WITHIN TWO WORKING DAYS',
        next: () => 'It has arrived and we are checking it over. You will hear from us with your refund or replacement.',
    },
    inspection_failed: {
        subject: (n) => `About the item you returned — order #${n}`,
        heading: 'YOUR RETURN WAS NOT ACCEPTED',
        status: () => 'WE ARE SENDING IT BACK TO YOU',
        next: (d) => `${d.note ? `${esc(d.note)} ` : 'The piece did not meet our returns condition when we checked it over. '}`
            + `We are sending it back to you at no charge${d.returnAwb ? ` — tracking ${esc(d.returnAwb)}` : ''}. `
            + 'Reply to this email if you would like to talk it through.',
    },
    rejected: {
        subject: (n) => `About your return request — order #${n}`,
        heading: 'YOUR RETURN WAS NOT APPROVED',
        status: () => 'WE ARE NOT ABLE TO APPROVE THIS ONE',
        next: (d) => (d.note
            ? esc(d.note)
            : 'Reply to this email and we will explain, or look at anything you would like us to reconsider.'),
    },
    refunded: {
        subject: (n) => `Your refund is on its way — order #${n}`,
        heading: 'YOUR REFUND HAS BEEN ISSUED',
        status: (d) => (d.refundText ? `REFUND OF ${d.refundText}` : 'TO YOUR ORIGINAL PAYMENT METHOD'),
        next: () => 'It has gone back to your original payment method and typically appears within 5–7 business days, depending on your bank.',
        // The design's TOTAL row, under the garment, holding the one figure a
        // refund email exists to give.
        summaryTail: (d) => {
            const amount = d.refundText;
            if (!amount) return '';
            return `${hairline(0)}
      <tr><td bgcolor="#0a0a0a" class="bg-d m-totals" style="background-color:#0a0a0a;padding:28px 24px 0 24px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="font-family:${FONT_SANS};">
          <tr>
            <td class="c-w m-total" style="font-weight:800;font-size:12px;line-height:16px;letter-spacing:1.44px;color:#ffffff;">REFUNDED</td>
            <td width="120" align="right" class="c-w m-total" style="font-weight:800;font-size:12px;line-height:16px;letter-spacing:1.44px;color:#ffffff;">${amount}</td>
          </tr>
        </table>
      </td></tr>`;
        },
    },
    // Sent when the replacement is ordered, which is days before it leaves.
    // It used to say "on its way", then promise tracking "as soon as it
    // ships" two lines down. The shipping notice says it when it is true.
    exchanged: {
        subject: (n) => `Your replacement is confirmed — order #${n}`,
        heading: 'YOUR REPLACEMENT IS CONFIRMED',
        status: (d) => (d.replacementOrderNumber
            ? `REPLACEMENT ORDER NO. ${esc(String(d.replacementOrderNumber))}`
            : 'THERE IS NOTHING MORE TO PAY'),
        // Both sizes when we know both, so the customer can check we
        // understood the swap before the parcel arrives. "in size L" alone
        // reads the same whether they asked to go up, down, or nowhere.
        next: (d) => {
            const swap = d.orderedSize && d.size && d.orderedSize !== d.size
                ? ` in size <strong>${esc(d.size)}</strong> to replace the <strong>${esc(d.orderedSize)}</strong> you ordered`
                : d.size ? ` in size <strong>${esc(d.size)}</strong>` : '';
            return `We have raised a replacement${swap}. There is nothing more to pay, and we will send tracking as soon as it ships.`;
        },
        // The row under this heading is what is coming, not what came back.
        // It used to be the returned piece, so a customer waiting for an M
        // opened "your replacement is on its way" and saw an S.
        summaryTitle: 'YOUR REPLACEMENT',
        summaryLine: (d, returned) => replacementLine(d, returned),
        extra: (d, returned) => {
            const was = [returned.title, lineOptions(returned)].filter(Boolean).map((v) => esc(v)).join(' — ');
            return hairline(40, 'm-hl-total') + labelledBlock('THIS REPLACES', `${was}, which you returned.`);
        },
    },
};

/**
 * The replacement's own row. `d.replacementLine` is the variant being sent;
 * if Shopify could not describe it, the returned piece in the new size says
 * the same thing, since an exchange only ever changes the size.
 */
function replacementLine(d, returned) {
    if (d.replacementLine?.title) return { ...d.replacementLine, quantity: 1 };
    const others = (returned.selectedOptions || [])
        .map((o) => (d.size && String(o?.name).toLowerCase() === 'size' ? { ...o, value: d.size } : o));
    return {
        ...returned,
        quantity: 1,
        selectedOptions: others.length || !d.size ? others : [{ name: 'Size', value: d.size }],
    };
}

/**
 * @param {string} kind  one of RETURN_COPY's keys
 * @param {object} data  to, orderNumber, product, and `line` — the order's own
 *        line for the returned item ({title, image, selectedOptions,
 *        quantity}). Without a line the row falls back to the product title.
 */
export async function sendReturnUpdate(kind, data) {
    const copy = RETURN_COPY[kind];
    if (!copy || !data?.to) return;

    const orderNo = data.orderNumber;
    const line = data.line?.title ? data.line : { title: data.product || 'YOUR ITEM' };

    // Worked out once: the status line and the TOTAL-style row both show the
    // refund, and checking it twice raised the missing-amount alert twice.
    const d = kind === 'refunded' ? { ...data, refundText: refundRupees(data) } : data;

    const body = `${statusRow(copy.status(d))}
${returnStatusLink()}
      <tr><td bgcolor="#0a0a0a" class="bg-d c-w m-label" style="background-color:#0a0a0a;padding:57px 24px 0 24px;font-family:${FONT_SERIF};font-size:12px;letter-spacing:1.44px;color:#ffffff;">
        ${copy.summaryTitle || 'RETURN SUMMARY'}
      </td></tr>
${hairline(18, 'm-hl-label')}
      <tr><td bgcolor="#0a0a0a" class="bg-d" style="background-color:#0a0a0a;padding:22px 24px 0 24px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          ${itemRowsHtml([copy.summaryLine ? copy.summaryLine(d, line) : line])}
        </table>
      </td></tr>
${copy.summaryTail ? copy.summaryTail(d) : ''}
${copy.summaryTail ? hairline(40, 'm-hl-total') : hairline(0)}
${labelledBlock('WHAT HAPPENS NEXT', copy.next(d))}
${copy.extra ? copy.extra(d, line) : ''}
${hairline(58, 'm-hl-close')}`;

    const html = shell({
        title: copy.heading,
        heading: copy.heading,
        intro: `<span class="c-w" style="color:#ffffff;letter-spacing:0.22em;">ORDER NO. ${esc(String(orderNo))}</span>`,
        body,
        // The shipped design's header height, and its contact block close
        // under the closing hairline.
        logoGap: 62,
        footerTop: 18,
        phone: PHONE_SHIPPED,
    });

    await deliver({
        from: STORE_FROM,
        to: data.to,
        replyTo: STORE_EMAIL || undefined,
        subject: copy.subject(orderNo),
        html,
    });
}

/* ───────────────────────── Newsletter ───────────────────────── */

/** What a newsletter is made of, in the order it starts with. */
export const NEWSLETTER_BOXES = ['image', 'heading', 'intro', 'body', 'discount', 'products', 'button'];

/** Who a newsletter is from and where replies go — the store, as for every email. */
export const NEWSLETTER_SENDER = { from: STORE_FROM, replyTo: STORE_EMAIL || undefined };

/** A link the owner typed: a path on the site, or a full https address. */
export function siteLink(href) {
    const v = String(href || '').trim();
    if (!v) return `${SITE_URL}/shop/all`;
    if (v.startsWith('/')) return `${SITE_URL}${v}`;
    return v;
}

// Both photo stores crop on request, so every product photo is exactly 4:5 and
// exactly the size the cell asks for. A photo that came out a fraction of a
// pixel tall would put a seam round the text under it in Gmail's dark mode
// (see GMAIL_CSS), and mixed shapes would make the grid uneven anyway.
function cropped(url, w, h, clear = false) {
    if (!url) return '';
    if (clear) return url.replace(OWN_PHOTO, `$&b_transparent,c_pad,w_${w},h_${h}/f_png,q_auto/`);
    if (OWN_PHOTO.test(url)) return url.replace(OWN_PHOTO, `$&c_fill,w_${w},h_${h},f_jpg,q_auto/`);
    if (!/^https:\/\/cdn\.shopify\.com\//.test(url)) return url;
    return `${url}${url.includes('?') ? '&' : '?'}width=${w}&height=${h}&crop=center`;
}

/**
 * The owner's message: paragraphs split on blank lines, single line breaks
 * kept, and **double asterisks** for the white emphasis the welcome email
 * uses. Escaped first, so nothing typed can become markup.
 */
function newsletterParagraphs(text) {
    return String(text || '')
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => esc(p)
            .replace(/\*\*(.+?)\*\*/g, '<strong class="c-w" style="color:#ffffff;">$1</strong>')
            .replace(/\n/g, '<br>'));
}

// Two photos side by side need the full 755 column, so anything narrower
// stacks them — at 360 each they do not fit beside each other below about
// 800 wide. Phones then step the photo down to 232 by 290, which still fits
// a 360-wide screen inside the phone design's margins.
const NEWSLETTER_CSS = `
@media only screen and (max-width: 800px) {
  .m-np-cell { display:block !important; width:100% !important; padding:0 0 34px 0 !important; }
}
@media only screen and (max-width: 480px) {
  .m-hero { height:370px !important; }
  .m-np-img { width:232px !important; height:290px !important; }
  .m-np-t { font-size:8px !important; line-height:15px !important; letter-spacing:0.96px !important; }
  .m-np-title { padding-top:12px !important; }
  .m-np-h { font-size:8px !important; line-height:15px !important; letter-spacing:0.96px !important; padding-top:40px !important; }
  .m-disc-code { font-size:14px !important; line-height:24px !important; }
  .m-disc-t { font-size:7px !important; line-height:15px !important; }
}
`;

const NEWSLETTER_PHOTO = [360, 232]; // wide, and on a phone; all are 4:5

const productLink = (p) => `${SITE_URL}/product/${encodeURIComponent(p.handle)}`;

function productCard(p, size) {
    const w = Math.round((NEWSLETTER_PHOTO[0] * size) / 100);
    const h = Math.round(w * 1.25);
    const href = productLink(p);
    const price = p.compareAt
        ? `<span class="c-m" style="color:#8a8a8a;text-decoration:line-through;font-weight:300;">${rupees(p.compareAt)}</span>&nbsp;&nbsp;${rupees(p.price)}`
        : rupees(p.price);
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr><td align="center" style="padding:0;">
            <a href="${esc(href)}" style="text-decoration:none;"><img src="${esc(cropped(p.cutout || p.image, w * 2, h * 2, Boolean(p.cutout)))}" width="${w}" height="${h}" alt="${esc(p.title)}" class="m-np-img"
                 style="display:block;width:${w}px;height:${h}px;border:0;margin:0 auto;object-fit:${p.cutout ? 'contain;' : 'cover;background-color:#1a1a1a;'}color:#8a8a8a;font-family:${FONT_SANS};font-size:10px;"></a>
          </td></tr>
          <tr><td align="center" class="c-w m-np-t m-np-title" style="padding:17px 0 0 0;font-family:${FONT_SANS};font-weight:800;font-size:10px;line-height:20px;letter-spacing:1.2px;color:#ffffff;text-transform:uppercase;">
            ${esc(p.title)}
          </td></tr>
          <tr><td align="center" class="c-w m-np-t" style="padding:0;font-family:${FONT_SANS};font-weight:800;font-size:8px;line-height:20px;letter-spacing:0.96px;color:#ffffff;white-space:nowrap;">
            ${price}
          </td></tr>
          <tr><td align="center" class="m-np-t" style="padding:4px 0 0 0;font-family:${FONT_SANS};font-size:8px;line-height:20px;letter-spacing:0.96px;">
            <a href="${esc(href)}" class="c-w" style="color:#ffffff;text-decoration:underline;font-size:8px;">SHOP NOW</a>
          </td></tr>
        </table>`;
}

function productGrid(products, title, top, size) {
    if (!products.length) return '';
    const rows = [];
    // Two of the usual size are as wide as the column, so larger ones go one under another.
    const across = size > 100 ? 1 : 2;
    for (let i = 0; i < products.length; i += across) rows.push(products.slice(i, i + across));
    const heading = title ? `
      <tr><td align="center" class="c-w m-np-h" style="padding:${top}px 24px 0 24px;font-family:${FONT_SANS};font-weight:800;font-size:10px;line-height:20px;letter-spacing:1.2px;color:#ffffff;text-transform:uppercase;">
        ${esc(title)}
      </td></tr>` : '';
    return `${heading}
      <tr><td style="padding:${title ? 24 : top}px 24px 0 24px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          ${rows.map((pair, r) => `<tr>
            ${pair.length === 1
        ? `<td align="center" valign="top" colspan="2" class="m-np-cell" style="padding:0 0 ${r === rows.length - 1 ? 0 : 40}px 0;">${productCard(pair[0], size)}</td>`
        : pair.map((p, c) => `<td width="50%" valign="top" class="m-np-cell" style="width:50%;padding:0 ${c === 0 ? 17 : 0}px ${r === rows.length - 1 ? 0 : 40}px ${c === 1 ? 17 : 0}px;">${productCard(p, size)}</td>`).join('')}
          </tr>`).join('')}
        </table>
      </td></tr>`;
}

function discountBox(discount, note, align, top) {
    if (!discount) return '';
    const ends = discount.endsAt
        ? ` · UNTIL ${new Date(discount.endsAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }).toUpperCase()}`
        : '';
    return `
      <tr><td align="${align}" bgcolor="#0a0a0a" class="bg-d" style="background-color:#0a0a0a;padding:${top}px 24px 0 24px;">
        ${gmailKeep(`<table role="presentation" ${boxAlign(align)} cellpadding="0" cellspacing="0" border="0">
          <tr><td align="center" class="br gm-skip m-disc" style="border:1px solid #ffffff;padding:20px 40px;">
            <div class="c-w m-disc-t" style="font-family:${FONT_SANS};font-weight:300;font-size:8px;line-height:15px;letter-spacing:1.6px;color:#ffffff;">USE CODE</div>
            <div class="c-w m-disc-code" style="padding-top:4px;font-family:${FONT_SERIF};font-size:18px;line-height:28px;letter-spacing:3px;color:#ffffff;">${esc(discount.code)}</div>
            <div class="c-w m-disc-t" style="padding-top:4px;font-family:${FONT_SANS};font-weight:800;font-size:8px;line-height:15px;letter-spacing:1.2px;color:#ffffff;text-transform:uppercase;">${esc(discount.label)}${esc(ends)}</div>
            ${note ? `<div class="c-m m-disc-t" style="padding-top:2px;font-family:${FONT_SANS};font-weight:300;font-size:8px;line-height:15px;letter-spacing:1px;color:#8a8a8a;text-transform:uppercase;">${esc(note)}</div>` : ''}
          </td></tr>
        </table>`)}
      </td></tr>`;
}

/**
 * A chosen background at the size an email needs, mixed `fade` percent of the
 * way to black, or to white under black text, so that text stays readable on
 * a busy picture. JPEG, because not every mail client shows newer kinds.
 */
export const newsletterBackground = (url, fade = 0, ink = 'light') => url.replace(OWN_PHOTO,
    `$&c_limit,w_1600/${fade ? `co_rgb:${ink === 'dark' ? 'ffffff' : '000000'},e_colorize:${fade}/` : ''}f_jpg,q_auto/`);

/** The plain colour that goes with it. */
export function newsletterGround({ ground, fade = 0, ink }) {
    const to = ink === 'dark' ? 255 : 0;
    return `#${[1, 3, 5].map((i) => {
        const v = parseInt(ground.slice(i, i + 2), 16);
        return Math.round(v + (to - v) * (fade / 100)).toString(16).padStart(2, '0');
    }).join('')}`;
}

/**
 * The finished newsletter on the owner's own background.
 *
 * The dark ground is painted on many cells, so that no mail client can show
 * through it; here every one of them is cleared and the picture goes on the
 * outermost table. `ground` is the picture's average colour, which is what
 * shows in Outlook on Windows and wherever pictures are blocked.
 *
 * Filling a phone's tall, narrow email cuts most of a picture off. One with a
 * plain edge can be shown whole instead (`fit`), at the top or the bottom:
 * `ground` is then the colour of that edge and carries on for the rest, as a
 * gradient so that Gmail's dark mode leaves it alone, and `rooms` keeps the text
 * off what is drawn. Only the
 * markup's own attributes are touched: what the owner typed is escaped, so it
 * can never look like one.
 */
function onBackground(html, { background, ground: average, ink, fade, fit, rooms }) {
    const ground = newsletterGround({ ground: average, fade, ink });
    const dark = ink === 'dark';
    const text = dark ? '#0a0a0a' : '#ffffff';
    const picture = `background-image:url('${esc(newsletterBackground(background, fade, ink))}');`;
    let out = html
        .replace(/ bgcolor="#0a0a0a"/g, '')
        .replace(/ class="([^"]*)"/g, (m, names) => ` class="${names.split(' ').filter((n) => n !== 'bg-d').join(' ')}"`)
        .replace(/ style="([^"]*)"/g, (m, css) => ` style="${css
            .replace(/background(-color)?:#(0a0a0a|1a1a1a);/g, '')
            .replace(/background-image:linear-gradient\(#0a0a0a,#0a0a0a\);/g, '')
            .replace(/#ffffff|#8a8a8a/g, text)}"`)
        // Gmail's dark mode: the rules that put the colours back.
        .replace(/(\.c-[wm] \{ color: )#\w{6}/g, `$1${text}`)
        .replace('<body class="body" style="', `<body class="body" style="background-color:${ground};`)
        .replace(/ background="[^"]*\/email-bg\.png"\s+style="background-image:url\('[^']*'\);background-repeat:repeat;/,
            ` bgcolor="${ground}" style="background-color:${ground};${fit
                ? `background-image:linear-gradient(${ground},${ground});`
                : `${picture}background-size:cover;background-position:center top;background-repeat:no-repeat;`}`);
    if (fit) {
        const [phone, wide] = rooms;
        const room = phone || wide
            ? `<div class="m-room" style="padding-top:${wide}%;font-size:0;line-height:0;"></div>` : '';
        out = out
            .replace('class="m-col" style="', `class="m-col" style="${picture}background-size:100% auto;background-position:center ${fit};background-repeat:no-repeat;`)
            .replace(fit === 'top' ? '<!--[if mso]><table role="presentation" width="803"' : /\n {2}<\/td><\/tr>\n<\/table>\n<\/body>/, `${room}$&`)
            .replace('</head>', `<style>
@media only screen and (max-width: 480px) { .m-room { padding-top:${phone}% !important; } }
</style>
</head>`);
    }
    if (!dark) return out;
    // Dark text needs other layers (see GMAIL_CSS): white where there is no
    // text, laid on with `multiply`, which leaves white out. Gmail makes white a
    // very dark grey, not black, so no colour can be relied on to come back as
    // white. Two layers of the same colour differ by nothing whatever Gmail makes
    // of it, and a white it leaves alone, a gradient, turns that to white. Only on
    // the sizes Gmail's app has, because in a browser zoomed to an uneven size
    // these layers would show as thin lines round the text.
    return out
        .replace('/email-logo.png', '/email-logo-dark.png')
        .replace(/<div class="gm-s"><div class="gm-d">([\s\S]*?)<\/div><\/div>/g,
            '<div class="gm-s"><div class="gm-d"><div class="gm-e">$1</div></div></div>')
        .replace(GMAIL_CSS, `
@media only screen and (max-width: 820px) {
  u + .body .gm-s { background-color:#fff; background-image:linear-gradient(#fff,#fff); mix-blend-mode:multiply; }
  u + .body .gm-d, u + .body .gm-e { background:#fff; mix-blend-mode:difference; }
}
`);
}

/**
 * A newsletter, as the composer previews it and as every subscriber gets it.
 *
 * `products` and `discount` are what the shop said at render time, never what
 * the browser saved. The unsubscribe link is a placeholder in the preview and
 * per recipient in a real send.
 *
 * `heroProduct` is the product the header image shows, whose page it leads to;
 * without one it leads where the button does.
 *
 * `order` is the boxes from top to bottom. The wordmark above them and the
 * contact and unsubscribe lines below stay where they are.
 *
 * `shift` moves one box a little: `y` pixels down, taken from or added to the
 * space above it, and `x` percent of the width to the right. Email has no free
 * positions, so sideways is an empty cell beside the box. `tops` in the answer
 * is the space above each box, which is as far up as it can go. `mark` names
 * the boxes in the markup, for dragging them in the preview.
 */
export function renderNewsletter({ content, products = [], heroProduct = null, discount = null, unsubscribeUrl = '#', order = NEWSLETTER_BOXES, mark = false }) {
    const c = content || {};
    const css = [];
    const alignOf = (box) => c.align?.[box] || 'center';
    const sizeOf = (box) => c.size?.[box] || 100;
    const scaled = (px, box) => Math.round((px * sizeOf(box)) / 100);
    if (sizeOf('image') !== 100) {
        // Already as wide as a phone, so there it only gets taller.
        css.push(`.m-hero { height:${scaled(370, 'image')}px !important; } .m-hero-w { width:${Math.min(100, sizeOf('image'))}% !important; }`);
    }
    if (sizeOf('products') !== 100) {
        // A phone has room for little more than the usual.
        const w = Math.min(252, scaled(NEWSLETTER_PHOTO[1], 'products'));
        css.push(`.m-np-img { width:${w}px !important; height:${Math.round(w * 1.25)}px !important; }`);
    }
    // An original can be several megabytes; ask for twice the column instead.
    // One with its background cut away has to stay a PNG, and is shown whole.
    const clear = Boolean(c.heroImage) && c.clearImage === c.heroImage;
    const heroSrc = OWN_PHOTO.test(c.heroImage || '')
        ? thumb(c.heroImage, scaled(1118, 'image'), clear ? 'png' : 'jpg')
        : c.heroImage && /^https:\/\/cdn\.shopify\.com\//.test(c.heroImage) && !/[?&]width=/.test(c.heroImage)
            ? `${c.heroImage}${c.heroImage.includes('?') ? '&' : '?'}width=1118`
            : c.heroImage;
    const space = (px) => `
      <tr><td style="padding:${px}px 0 0 0;font-size:0;line-height:0;">&nbsp;</td></tr>`;
    const message = (box, text) => (top) => {
        const paras = newsletterParagraphs(text);
        return paras.length ? messageBody(paras, alignOf(box), top) : '';
    };
    const sideways = (box, rows) => {
        const x = c.shift?.[box]?.x || 0;
        if (!x) return rows;
        // A centred box moves by half of what is taken from its side.
        const width = Math.abs(x) * (alignOf(box) === 'center' ? 2 : 1);
        // Half as far on a phone, where the text would be left too narrow.
        css.push(`.m-s-${box} { width:${width / 2}% !important; } .m-c-${box} { width:${100 - width / 2}% !important; }`);
        const gap = `<td width="${width}%" class="m-s-${box}" style="width:${width}%;padding:0;font-size:0;line-height:0;">&nbsp;</td>`;
        return `
      <tr><td style="padding:0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
        ${x > 0 ? gap : ''}<td width="${100 - width}%" class="m-c-${box}" valign="top" style="width:${100 - width}%;padding:0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table></td>${x < 0 ? gap : ''}
      </tr></table></td></tr>`;
    };

    // The usual space above each, given the box above it, null at the top.
    const topOf = (box, above) => ({
        image: above ? 48 : 0,
        heading: !above || above === 'image' ? 14 : 48,
        intro: { heading: 20, image: 14 }[above] || (above ? 48 : 14),
        discount: 44,
        products: 57,
        button: 44,
    }[box] ?? 68);

    const boxes = {
        image: (top) => (c.heroImage ? `${top ? space(top) : ''}
      <tr><td align="center" style="padding:0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="m-hero-w" style="width:100%;max-width:${scaled(559, 'image')}px;margin:0 auto;">
          <tr><td align="center" height="${scaled(700, 'image')}" bgcolor="#0a0a0a" class="bg-d m-hero gm-skip"
                  background="${esc(heroSrc)}"
                  style="height:${scaled(700, 'image')}px;background-color:#0a0a0a;background-image:url('${esc(heroSrc)}');background-size:${clear ? 'contain' : 'cover'};background-position:center;background-repeat:no-repeat;">
            <a href="${esc(heroProduct ? productLink(heroProduct) : siteLink(c.ctaLink))}"${heroProduct ? ` aria-label="${esc(heroProduct.title)}"` : ''} style="display:block;height:100%;text-decoration:none;">&nbsp;</a>
          </td></tr>
        </table>
      </td></tr>${space(40)}` : ''),
        heading: (top) => (c.heading ? headingRow(c.heading, alignOf('heading'), top) : ''),
        intro: (top) => (c.intro ? introRow(esc(c.intro), alignOf('intro'), top, `font-family:${FONT_SERIF};font-weight:400;`) : ''),
        body: message('body', c.body),
        discount: (top) => discountBox(discount, c.discountNote, alignOf('discount'), top),
        products: (top) => productGrid(products, c.productsTitle, top, sizeOf('products')),
        button: (top) => (c.ctaLabel ? buttonRow({ label: c.ctaLabel, href: siteLink(c.ctaLink) }, alignOf('button'), top) : ''),
    };
    for (const t of c.texts || []) boxes[t.id] = message(t.id, t.text);

    const tops = {};
    let above = null;
    const body = order.map((box) => {
        const usual = topOf(box, above);
        const y = c.shift?.[box]?.y || 0;
        const rows = boxes[box]?.(Math.max(0, usual + y));
        if (!rows) return '';
        above = box;
        tops[box] = usual;
        // The phone design has its own, smaller space above the products.
        if (box === 'products' && y) css.push(`.m-np-h { padding-top:${Math.max(0, 40 + y)}px !important; }`);
        const placed = sideways(box, rows);
        return mark ? `<tbody data-box="${box}">${placed}</tbody>` : placed;
    }).join('');

    const html = shell({
        title: c.subject || c.heading,
        preheader: c.preheader,
        body,
        extraCss: css.length ? `${NEWSLETTER_CSS}${sizeOf('products') > 100 ? '@media only screen and (max-width: 800px) { .m-np-img { max-width:100% !important; } }\n' : ''}@media only screen and (max-width: 480px) {\n  ${css.join('\n  ')}\n}\n` : NEWSLETTER_CSS,
        footerNote: `<span class="c-m" style="color:#8a8a8a;font-size:8px;line-height:15px;">YOU SIGNED UP FOR NEWS FROM MORBEI.</span><br>`
            + `<a href="${esc(unsubscribeUrl)}" class="c-m" style="color:#8a8a8a;font-size:8px;text-decoration:underline;">UNSUBSCRIBE</a>`,
    });
    return {
        subject: c.subject,
        tops,
        html: c.background ? onBackground(html, c) : html,
    };
}
