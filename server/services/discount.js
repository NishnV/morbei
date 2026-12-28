import { get, all, run } from '../db/pg.js';

/**
 * Discount codes — ours, not Shopify's.
 *
 * Checkout prices the bag itself, so a code made in Shopify never did
 * anything here. These live in discount_codes, are made on the dashboard,
 * and are applied by routes/payment.js. Shopify hears only the outcome: the
 * order it records carries the same reduction, so its total matches what
 * was captured.
 *
 * A discount comes off the items, never the delivery charge, and is a whole
 * number of rupees, because checkout shows and compares whole rupees.
 */

const CODE_RE = /^[A-Z0-9_-]{3,24}$/;
export const normalizeCode = (raw) => String(raw || '').trim().toUpperCase();

const rupees = (paise) => `Rs. ${Math.round(Number(paise) / 100).toLocaleString('en-IN')}`;

const amountText = (row) => (row.kind === 'percent' ? `${row.value}% off` : `${rupees(row.value)} off`);

/** "10% off", "Rs. 500 off". What the code does, in the words an email uses. */
export function labelOf(row) {
    return row.first_order_only ? `${amountText(row)} your first order` : amountText(row);
}

/** The small print, or ''. Said wherever the code is offered. */
export function termsOf(row) {
    return [
        Number(row.min_order_paise) > 0 && `on orders of ${rupees(row.min_order_paise)} or more`,
        row.kind === 'percent' && row.max_discount_paise && `up to ${rupees(row.max_discount_paise)}`,
    ].filter(Boolean).join(', ');
}

/** What a code takes off this many paise of items. */
export function amountOff(row, itemsPaise) {
    let off = row.kind === 'percent' ? (itemsPaise * Number(row.value)) / 100 : Number(row.value);
    if (row.kind === 'percent' && row.max_discount_paise) off = Math.min(off, Number(row.max_discount_paise));
    // Down to the rupee, and never the whole bag: Razorpay cannot take a
    // payment of nothing.
    return Math.max(0, Math.min(Math.floor(off / 100) * 100, itemsPaise - 100));
}

// An order that counts as a use: paid, or on its way there. A cancelled one
// gives its use back; test orders and free replacements never took one.
const USED = `status <> 'cancelled' AND NOT is_test AND replacement_for_order_id IS NULL
    AND (status IN ('paid', 'processing') OR razorpay_payment_id IS NOT NULL)`;

/**
 * Whether this code can be used, by this customer, on this bag.
 *
 * `query` is a client inside a transaction when an order is being placed,
 * where the row is locked so the last use of a limited code cannot be sold
 * twice. `userId` is null for a guest who has not given an address yet; the
 * per-customer rules are then left to the order, which asks again.
 *
 * @returns {{row, discountPaise}|{error, why}} error is written for the customer.
 */
export async function checkCode({ code, itemsPaise, userId = null, query = run, lock = false }) {
    const wanted = normalizeCode(code);
    const unknown = { error: 'That code is not valid.', why: 'unknown' };
    if (!CODE_RE.test(wanted)) return unknown;

    const row = (await query(
        `SELECT * FROM discount_codes WHERE code = $1${lock ? ' FOR UPDATE' : ''}`, [wanted]
    )).rows[0];
    // One answer for "no such code" and "switched off": a stranger trying
    // words has nothing to learn from the difference.
    if (!row || !row.active) return unknown;
    if (row.ends_at && new Date(row.ends_at) < new Date()) return { error: 'That code has expired.', why: 'expired' };

    if (itemsPaise < Number(row.min_order_paise)) {
        return { error: `That code is for orders of ${rupees(row.min_order_paise)} or more.`, why: 'minimum' };
    }

    if (row.max_uses) {
        // Someone at the payment window holds a use for half an hour, or two
        // people paying at once would both get the last one. Not the same
        // customer trying again: their own abandoned attempt is not a rival.
        // Each press of PAY makes an order, so only a person's latest counts,
        // or one shopper hesitating would use up a code by themselves.
        const { n } = (await query(
            `SELECT count(*)::int AS n FROM orders
              WHERE discount_code = $1 AND ((${USED})
                 OR (status = 'pending' AND NOT is_test AND created_at > now() - interval '30 minutes'
                     AND user_id IS DISTINCT FROM $2::int
                     AND NOT EXISTS (SELECT 1 FROM orders later WHERE later.user_id = orders.user_id
                                        AND later.discount_code = orders.discount_code AND later.id > orders.id)))`,
            [wanted, userId]
        )).rows[0];
        if (n >= row.max_uses) return { error: 'That code has been fully used.', why: 'gone' };
    }

    if (userId && row.once_per_customer) {
        const used = (await query(
            `SELECT 1 FROM orders WHERE discount_code = $1 AND user_id = $2 AND ${USED} LIMIT 1`, [wanted, userId]
        )).rows[0];
        if (used) return { error: 'You have already used that code.', why: 'used' };
    }
    if (userId && row.first_order_only) {
        const before = (await query(
            `SELECT 1 FROM orders WHERE user_id = $1 AND ${USED} LIMIT 1`, [userId]
        )).rows[0];
        if (before) return { error: 'That code is for a first order only.', why: 'first' };
    }

    const discountPaise = amountOff(row, itemsPaise);
    if (discountPaise <= 0) return { error: 'That code does not take anything off this order.', why: 'nothing' };
    return { row, discountPaise };
}

/**
 * The codes the shopping bag lists, the ones this customer can use on this
 * bag first. The others come with the reason. A code that has run out for
 * everybody is not an offer, so it is left out.
 */
export async function codesForBag({ itemsPaise, userId = null }) {
    const rows = await all(
        `SELECT * FROM discount_codes WHERE active AND show_in_bag AND (ends_at IS NULL OR ends_at > now())
          ORDER BY created_at DESC LIMIT 20`
    );
    const codes = [];
    for (const row of rows) {
        const found = await checkCode({ code: row.code, itemsPaise, userId });
        if (['unknown', 'expired', 'gone'].includes(found.why)) continue;
        codes.push({
            code: row.code,
            label: labelOf(row),
            terms: termsOf(row),
            endsAt: row.ends_at,
            eligible: !found.error,
            reason: found.why === 'minimum' ? `Add ${rupees(Number(row.min_order_paise) - itemsPaise)} more to use this code.` : found.error || '',
            discountRupees: (found.discountPaise || 0) / 100,
        });
    }
    return codes.sort((a, b) => b.eligible - a.eligible || b.discountRupees - a.discountRupees);
}

/* ─────────── Offers made in emails ─────────── */

const isLive = (row) => row.active && !(row.ends_at && new Date(row.ends_at) < new Date());

/** Uses left, or null when there is no limit. */
async function usesLeft(row) {
    if (!row.max_uses) return null;
    const { n } = await get(`SELECT count(*)::int AS n FROM orders WHERE discount_code = $1 AND ${USED}`, [row.code]);
    return Math.max(0, row.max_uses - n);
}

/**
 * The code the welcome email offers, or null, which is always safe.
 *
 * Asked at send time. The first draft of that email promised a code that did
 * not exist; a code in an email is a promise the checkout has to keep.
 */
export async function welcomeOffer() {
    try {
        const row = await get('SELECT * FROM discount_codes WHERE in_welcome_email AND active');
        if (!row || !isLive(row) || (await usesLeft(row)) === 0) return null;
        const terms = [termsOf(row), row.ends_at && `until ${new Date(row.ends_at).toLocaleDateString('en-IN',
            { day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' })}`].filter(Boolean).join(', ');
        return { code: row.code, label: labelOf(row) + (terms ? `, ${terms}` : '') };
    } catch (err) {
        console.error('welcome offer lookup failed:', err.message);
        return null;
    }
}

/**
 * What the sign-up popup may promise a new visitor: { code, amount, terms },
 * or null. A first-order code that is on and that the bag lists, since this
 * tells everybody about it.
 */
export async function firstOrderOffer() {
    const rows = await all(
        `SELECT * FROM discount_codes WHERE active AND show_in_bag AND first_order_only
            AND (ends_at IS NULL OR ends_at > now()) ORDER BY created_at DESC LIMIT 5`
    );
    for (const row of rows) {
        if ((await usesLeft(row)) === 0) continue;
        return { code: row.code, amount: amountText(row), terms: termsOf(row) };
    }
    return null;
}

/** A code described for a newsletter, or why it cannot be sent. */
export async function describeDiscountCode(rawCode) {
    const code = normalizeCode(rawCode);
    const row = CODE_RE.test(code) ? await get('SELECT * FROM discount_codes WHERE code = $1', [code]) : null;
    if (!row) return { error: `there is no code ${code} — create it in the DISCOUNTS tab first` };
    if (!row.active) return { error: `${code} is switched off in the DISCOUNTS tab` };
    if (!isLive(row)) return { error: `${code} has expired` };
    if ((await usesLeft(row)) === 0) return { error: `${code} has been fully used` };
    const terms = termsOf(row);
    return {
        code,
        label: labelOf(row) + (terms ? `, ${terms}` : ''),
        endsAt: row.ends_at,
        oncePerCustomer: row.once_per_customer,
    };
}

/* ─────────── Dashboard ─────────── */

const publicCode = (r) => ({
    id: r.id,
    code: r.code,
    label: labelOf(r),
    terms: termsOf(r),
    active: r.active,
    expired: Boolean(r.ends_at && new Date(r.ends_at) < new Date()),
    endsAt: r.ends_at,
    maxUses: r.max_uses,
    oncePerCustomer: r.once_per_customer,
    firstOrderOnly: r.first_order_only,
    inWelcomeEmail: r.in_welcome_email,
    showInBag: r.show_in_bag,
    createdAt: r.created_at,
    uses: r.uses,
    givenPaise: Number(r.given_paise || 0),
    salesPaise: Number(r.sales_paise || 0),
});

export async function listCodes() {
    const rows = await all(
        `SELECT d.*, count(o.id)::int AS uses, sum(o.discount_paise) AS given_paise, sum(o.total_amount) AS sales_paise
           FROM discount_codes d
           LEFT JOIN (SELECT * FROM orders WHERE ${USED}) o ON o.discount_code = d.code
          GROUP BY d.id ORDER BY d.active DESC, d.created_at DESC`
    );
    return rows.map(publicCode);
}

const whole = (v) => (v === '' || v == null ? null : Number(v));

/** Make a code. Returns { id } or { error } written for the person at the dashboard. */
export async function createCode(b = {}) {
    const code = normalizeCode(b.code);
    if (!CODE_RE.test(code)) return { error: 'A code is 3 to 24 letters, numbers, - or _.' };
    const kind = b.kind === 'amount' ? 'amount' : 'percent';
    const value = whole(b.value);
    const min = whole(b.minOrder) || 0;
    const cap = kind === 'percent' ? whole(b.maxDiscount) : null;
    const maxUses = whole(b.maxUses);
    if (!Number.isInteger(value) || value < 1) return { error: 'Say how much the code takes off, as a whole number.' };
    if (kind === 'percent' && value > 90) return { error: 'A percentage can be at most 90.' };
    if (!Number.isInteger(min) || min < 0) return { error: 'The minimum order is a whole number of rupees.' };
    if (cap !== null && (!Number.isInteger(cap) || cap < 1)) return { error: 'The most it can take off is a whole number of rupees.' };
    if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) return { error: 'The number of uses is a whole number.' };
    // Otherwise Rs. 500 off a Rs. 400 order is a one-rupee sale.
    if (kind === 'amount' && min <= value) {
        return { error: `Set a minimum order above Rs. ${value}, or a small order would come out free.` };
    }
    let endsAt = null;
    if (b.endsOn) {
        // To the end of that day in India, which is what a date on a poster means.
        endsAt = /^\d{4}-\d{2}-\d{2}$/.test(b.endsOn) ? new Date(`${b.endsOn}T23:59:59+05:30`) : null;
        if (!endsAt || Number.isNaN(endsAt.getTime())) return { error: 'That end date is not a date.' };
        if (endsAt < new Date()) return { error: 'That end date has already passed.' };
    }
    try {
        const row = (await run(
            `INSERT INTO discount_codes (code, kind, value, min_order_paise, max_discount_paise, ends_at,
                                         max_uses, once_per_customer, first_order_only, show_in_bag)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
            [code, kind, kind === 'amount' ? value * 100 : value, min * 100, cap === null ? null : cap * 100, endsAt,
                maxUses, b.oncePerCustomer !== false, b.firstOrderOnly === true, b.showInBag !== false]
        )).rows[0];
        return { id: row.id };
    } catch (err) {
        if (err.code === '23505') return { error: `${code} already exists.` };
        throw err;
    }
}

/** On or off, and whether the welcome email and the bag offer it. What it is worth never changes. */
export async function updateCode(id, { active, inWelcomeEmail, showInBag }) {
    if (inWelcomeEmail === true) {
        await run(`UPDATE discount_codes SET in_welcome_email = (id = $1)`, [id]);
    } else if (inWelcomeEmail === false) {
        await run('UPDATE discount_codes SET in_welcome_email = false WHERE id = $1', [id]);
    }
    if (typeof showInBag === 'boolean') await run('UPDATE discount_codes SET show_in_bag = $2 WHERE id = $1', [id, showInBag]);
    if (typeof active === 'boolean') await run('UPDATE discount_codes SET active = $2 WHERE id = $1', [id, active]);
}

/** Only one nobody has ordered with: the orders name it. */
export async function deleteCode(id) {
    const gone = await run(
        `DELETE FROM discount_codes d WHERE id = $1
            AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.discount_code = d.code)`, [id]
    );
    return gone.rowCount > 0;
}
