import Razorpay from 'razorpay';
import crypto from 'crypto';

/**
 * The accounts money may be in.
 *
 * New payments are always taken by the first. The second is the account the
 * shop used before it, set as RAZORPAY_OLD_*: a payment can only be looked up
 * and refunded by the account that took it, so that one has to stay reachable
 * for as long as anything sold through it may still be sent back. Which of
 * the two has a payment is asked of Razorpay and not written on the order,
 * so new keys for the same account change nothing.
 */
const account = (name, prefix) => {
    const keyId = process.env[`${prefix}KEY_ID`];
    const secret = process.env[`${prefix}KEY_SECRET`];
    if (!keyId || !secret) {
        if (keyId || secret) console.warn(`${prefix}KEY_ID and ${prefix}KEY_SECRET must both be set — that Razorpay account is ignored`);
        return null;
    }
    return {
        name, keyId, secret,
        webhookSecret: process.env[`${prefix}WEBHOOK_SECRET`],
        api: new Razorpay({ key_id: keyId, key_secret: secret }),
    };
};
const current = account('current', 'RAZORPAY_');
const earlier = account('earlier', 'RAZORPAY_OLD_');
// The same keys in both places is how it looks just before the change.
const sameAccount = Boolean(earlier && earlier.keyId === current?.keyId);
const accounts = [current, sameAccount ? null : earlier].filter(Boolean);

/**
 * Turn a Razorpay SDK rejection into a real Error.
 *
 * The SDK does not reject with an Error. It throws a bare object shaped
 * `{ statusCode, error: { code, description, reason, step, field } }`, which
 * breaks two assumptions this codebase makes everywhere:
 *
 *  1. `err.message` is `undefined`, so every `console.error(..., err.message)`
 *     on the money path logged the word "undefined", and notifySlackError's
 *     `String(err)` fallback produced "[object Object]". A failed refund or a
 *     failed order creation told you it happened and nothing about why.
 *
 *  2. `statusCode` collides with this app's own convention. Routes attach
 *     `statusCode` to errors they raise deliberately, meaning "safe to show the
 *     customer" — see create-order, which uses it to choose the HTTP status AND
 *     to decide whether to alert. Razorpay's HTTP status masqueraded as that
 *     marker, so a Razorpay outage during checkout returned 400 with an empty
 *     error body and, worse, skipped the Slack alert entirely — at exactly the
 *     moment you most need to know.
 *
 * The HTTP status is preserved as `httpStatus`, and the machine-readable parts
 * as `code` / `reason`, so callers can branch on them ('insufficient balance'
 * and 'payment not found' need very different responses) without either
 * problem returning.
 */
function toError(err, action) {
    if (err instanceof Error) return err;

    const detail = err?.error;
    if (detail) {
        const message = [
            detail.description,
            detail.reason && detail.reason !== 'NA' ? `reason: ${detail.reason}` : null,
            detail.code ? `code: ${detail.code}` : null,
        ].filter(Boolean).join(' — ');

        const wrapped = new Error(`Razorpay ${action} failed: ${message || 'no description given'}`);
        wrapped.code = detail.code;
        wrapped.reason = detail.reason;
        wrapped.step = detail.step;
        wrapped.field = detail.field;
        // NOT `statusCode` — see above.
        wrapped.httpStatus = err.statusCode;
        return wrapped;
    }

    return new Error(`Razorpay ${action} failed: ${typeof err === 'string' ? err : JSON.stringify(err)}`);
}

async function call(action, fn) {
    try {
        return await fn();
    } catch (err) {
        throw toError(err, action);
    }
}

// What Razorpay says about something that is in another account.
const notHere = (err) => /does not exist|older than 180 days/i.test(err?.message || '');

/**
 * Ask each account in turn; the first one that can answer does.
 *
 * Going on to the next after any refusal is safe for a refund too: an id
 * belongs to one account, so no other can act on it. When none can, every
 * reason is passed on except "not in this account": there is no telling from
 * here which of the two should have had it.
 */
async function whoeverHasIt(action, fn) {
    const errors = [];
    for (const a of accounts) {
        try {
            return await call(a === current ? action : `${action} on the earlier account`, () => fn(a.api));
        } catch (err) {
            errors.push(err);
        }
    }
    const reasons = errors.filter((err) => !notHere(err));
    if (reasons.length > 1) reasons[0].message = reasons.map((err) => err.message).join(' | ');
    throw reasons[0] || errors[0];
}

const sameText = (a, b) => {
    const [x, y] = [Buffer.from(String(a)), Buffer.from(String(b))];
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const signedWith = (secret, body, signature) => Boolean(secret && signature)
    && sameText(crypto.createHmac('sha256', secret).update(body).digest('hex'), signature);

/** The public half of the key, for the payment window. */
export const checkoutKeyId = () => current.keyId;

export async function createRazorpayOrder(amountInPaise, currency = 'INR', receipt) {
    return call('order creation', () => current.api.orders.create({
        amount: amountInPaise,
        currency,
        receipt,
        // Said here so that it does not depend on a setting in whichever
        // account this is: a payment that is only authorised is not an order.
        // The time is Razorpay's own longest, in minutes.
        payment: {
            capture: 'automatic',
            capture_options: { automatic_expiry_period: 3 * 24 * 60, refund_speed: 'normal' },
        },
    }));
}

// Either account's: someone may be paying while the accounts are changed over.
export function verifyPaymentSignature({ orderId, paymentId, signature }) {
    return accounts.some((a) => signedWith(a.secret, `${orderId}|${paymentId}`, signature));
}

export const webhookReady = () => accounts.some((a) => a.webhookSecret);

/** The name of the account a webhook came from, or null when it is not genuine. */
export function webhookFrom(rawBody, signature) {
    return accounts.find((a) => signedWith(a.webhookSecret, rawBody, signature))?.name || null;
}

export async function fetchPayment(paymentId) {
    return whoeverHasIt('payment fetch', (api) => api.payments.fetch(paymentId));
}

// Refund a captured payment. amountInPaise omitted = full refund.
//
// The money comes out of the balance of the account that took the payment.
// "invalid request sent" is all Razorpay says when that is too low, so the
// alert has to say the rest: the account the shop has left takes no new
// money, and this is what its refunds will run into.
export async function refundPayment(paymentId, amountInPaise) {
    const options = { speed: 'normal' };
    if (amountInPaise != null) options.amount = amountInPaise;
    try {
        return await whoeverHasIt('refund', (api) => api.payments.refund(paymentId, { ...options }));
    } catch (err) {
        if (/invalid request sent/i.test(err.message)) {
            err.message += ' (usually the balance in that Razorpay account is lower than the refund: add funds there and try again)';
        }
        throw err;
    }
}

// All payments made against a Razorpay order — used to find a captured
// payment when the local order never recorded a payment id (e.g. it was
// still 'pending' because the verify call never completed).
//
// The order is fetched first because asking an account for the payments of
// an order it does not have is answered with an empty list, not an error.
// Believing that would cancel an order, keep the money and tell the customer
// that nothing was charged.
export async function fetchOrderPayments(razorpayOrderId) {
    return whoeverHasIt('order payments fetch', async (api) => {
        await api.orders.fetch(razorpayOrderId);
        const res = await api.orders.fetchPayments(razorpayOrderId);
        return res.items || [];
    });
}

const ANSWER_WITHIN_MS = 5000;

/** Whether one account answers to its keys: live | test | refused | unreachable. */
async function answers(a) {
    try {
        await Promise.race([
            a.api.orders.all({ count: 1 }),
            new Promise((_, no) => { setTimeout(() => no(new Error('too slow')), ANSWER_WITHIN_MS).unref(); }),
        ]);
        return a.keyId.startsWith('rzp_live_') ? 'live' : 'test';
    } catch (err) {
        return err?.statusCode === 401 ? 'refused' : 'unreachable';
    }
}

const STATUS_FOR_MS = 60 * 1000;
let status = null;

/**
 * For the health check, which anyone may open, so it says nothing about whose
 * account it is and asks Razorpay at most once a minute.
 */
export function paymentStatus() {
    if (!status || Date.now() - status.at > STATUS_FOR_MS) {
        status = {
            at: Date.now(),
            answer: Promise.all([
                answers(current),
                !earlier ? 'off' : sameAccount ? 'same as current' : answers(earlier),
            ]).then(([payments, earlierPayments]) => ({ payments, earlierPayments })),
        };
    }
    return status.answer;
}
