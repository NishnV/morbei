import { captureMail, deliver } from './mailer.js';
import { SHIPPING_COST_RUPEES } from './order-money.js';
import { searchProducts } from './shopify-admin.js';
import {
    sendOrderConfirmation, sendShipmentNotice, sendDeliveryNotice, sendOrderCancellation,
    sendRefundFailureAlert, sendFulfillmentFailureAlert, sendContactNotification, sendRestockRequest,
    sendVerificationCode, sendAccountWelcome, sendNewsletterWelcome, sendPasswordReset, sendPasswordSetup,
    sendReturnUpdate,
} from './email.js';

/**
 * Every email the shop sends, filled with a made-up order, for the
 * dashboard's EMAILS tab.
 *
 * Each sample calls the real send function inside captureMail, which hands
 * back the finished message instead of sending it. So a test is the email a
 * customer gets, never a second copy of the template that can fall behind,
 * and nothing here can reach a customer, an order or a payment. Adding an
 * email to email.js means adding a line to SAMPLES.
 *
 * Links that need a secret carry a dead one: the password and unsubscribe
 * links open their page and say they are not valid, and order 0 does not
 * exist, so tapping a face in the delivery email records nothing.
 */

const SITE = 'https://www.morbei.com';
const CUSTOMER = { first_name: 'Ananya', last_name: 'Rao', email: 'ananya@example.com', phone: '+91 90000 00000' };
const ADDRESS = {
    firstName: 'Ananya', lastName: 'Rao', address: '12 Example Street', city: 'Chennai',
    state: 'Tamil Nadu', zip: '600001', country: 'India', phone: CUSTOMER.phone,
};
const ORDER_NO = '0000';
const PAYMENT_ID = 'pay_SAMPLE';

// Real pieces, so the photographs and long names are tested too. The samples
// still work without Shopify, only plainer.
const FALLBACK = [{ title: 'Sample Dress', price: 4500, image: null }, { title: 'Sample Top', price: 2500, image: null }];
const PRODUCTS_TTL_MS = 5 * 60 * 1000;
let products = { at: 0, list: null };

async function sampleProducts() {
    if (products.list && Date.now() - products.at < PRODUCTS_TTL_MS) return products.list;
    try {
        const found = (await searchProducts()).filter((p) => p.image && p.price > 0).slice(0, 2);
        if (found.length) products = { at: Date.now(), list: found };
        return found.length ? found : FALLBACK;
    } catch (err) {
        console.error('email samples: products unavailable:', err.message);
        return FALLBACK;
    }
}

const inSize = (p, size) => ({
    title: p.title, image: p.image, price: p.price, quantity: 1, selectedOptions: [{ name: 'Size', value: size }],
});

function orderOf(lines, { method = 'standard', discount = 0, ...rest } = {}) {
    const items = lines.reduce((sum, l) => sum + l.price * l.quantity, 0);
    const shipping = SHIPPING_COST_RUPEES[method];
    return {
        id: 0,
        shopify_order_number: ORDER_NO,
        created_at: new Date(),
        shipping_method: method,
        shipping_address: JSON.stringify(ADDRESS),
        items: JSON.stringify(lines),
        total_amount: Math.round((items - discount + shipping) * 100),
        discount_code: discount ? 'SAMPLE10' : null,
        discount_paise: discount * 100,
        shipping_paise: shipping * 100,
        ...rest,
    };
}

const TRACKING = { trackingCompany: 'Delhivery', trackingNumber: '0000000000', trackingUrl: `${SITE}/order-details` };

const confirmation = ({ lines }, options) => sendOrderConfirmation({
    order: orderOf(lines, options), user: CUSTOMER, cartLines: lines, shippingAddress: ADDRESS, shopifyOrderId: '0000000000',
});
const cancellation = ({ lines }, paid) => {
    const order = orderOf(lines);
    return sendOrderCancellation({
        order, user: CUSTOMER, refundAmountPaise: paid ? order.total_amount : 0, refundId: paid ? 'rfnd_SAMPLE' : null,
    });
};
// A replacement is stored at a price of zero, as admin.js records it.
const replacement = ({ lines }) => {
    const cartLines = [{ ...lines[0], price: 0, selectedOptions: [{ name: 'Size', value: 'L' }] }];
    return { order: orderOf(cartLines, { replacement_for_order_id: 1 }), user: CUSTOMER, cartLines };
};
const returned = (kind, extra) => ({ lines }) => sendReturnUpdate(kind, {
    to: CUSTOMER.email, name: 'Ananya Rao', orderNumber: ORDER_NO, product: lines[0].title, line: lines[0], ...extra,
});

/**
 * `store: true` marks what the store receives. `message` picks one of the
 * messages when a function sends two: the customer's first, then the store's.
 */
const SAMPLES = [
    { id: 'order-confirmed', group: 'Orders', name: 'Order confirmed', run: (s) => confirmation(s) },
    {
        id: 'order-confirmed-discount', group: 'Orders', name: 'Order confirmed, with a code and Priority',
        run: (s) => confirmation(s, { method: 'priority', discount: 500 }),
    },
    {
        id: 'order-shipped', group: 'Orders', name: 'Order shipped',
        run: ({ lines }) => sendShipmentNotice({ order: orderOf(lines), user: CUSTOMER, cartLines: lines, tracking: TRACKING }),
    },
    {
        id: 'order-delivered', group: 'Orders', name: 'Order delivered, asking for a rating',
        run: ({ lines }) => sendDeliveryNotice({ order: orderOf(lines), user: CUSTOMER, cartLines: lines }),
    },
    { id: 'order-cancelled', group: 'Orders', name: 'Order cancelled, refunded', run: (s) => cancellation(s, true) },
    { id: 'order-cancelled-unpaid', group: 'Orders', name: 'Order cancelled, nothing charged', run: (s) => cancellation(s, false) },

    { id: 'return-received', group: 'Returns', name: 'Return request received', run: returned('received') },
    { id: 'return-approved-pickup', group: 'Returns', name: 'Return approved, we collect', run: returned('approved', { selfShip: false }) },
    { id: 'return-approved-post', group: 'Returns', name: 'Return approved, they post it', run: returned('approved', { selfShip: true }) },
    {
        id: 'return-in-transit', group: 'Returns', name: 'Return on its way back',
        run: returned('in_transit', { returnCarrier: 'Delhivery', returnAwb: '0000000000' }),
    },
    { id: 'return-arrived', group: 'Returns', name: 'Return arrived', run: returned('arrived') },
    {
        id: 'return-refunded', group: 'Returns', name: 'Refund issued',
        run: (s) => returned('refunded', { amount: s.lines[0].price })(s),
    },
    { id: 'return-rejected', group: 'Returns', name: 'Return not approved', run: returned('rejected') },
    { id: 'return-inspection-failed', group: 'Returns', name: 'Return not accepted after checking', run: returned('inspection_failed') },

    {
        id: 'exchange-confirmed', group: 'Exchanges', name: 'Replacement confirmed',
        run: (s) => returned('exchanged', {
            orderedSize: 'M', size: 'L', replacementOrderNumber: ORDER_NO, replacementLine: inSize(s.lines[0], 'L'),
        })(s),
    },
    { id: 'exchange-shipped', group: 'Exchanges', name: 'Replacement shipped', run: (s) => sendShipmentNotice({ ...replacement(s), tracking: TRACKING }) },
    { id: 'exchange-delivered', group: 'Exchanges', name: 'Replacement delivered', run: (s) => sendDeliveryNotice(replacement(s)) },

    { id: 'verification-code', group: 'Accounts', name: 'Verification code', run: () => sendVerificationCode(CUSTOMER.email, '000000', 10) },
    { id: 'welcome-account', group: 'Accounts', name: 'Welcome, new account', run: () => sendAccountWelcome({ email: CUSTOMER.email, firstName: 'Ananya' }) },
    {
        id: 'welcome-newsletter', group: 'Accounts', name: 'Welcome, newsletter sign-up',
        run: () => sendNewsletterWelcome(CUSTOMER.email, `${SITE}/unsubscribe?email=${encodeURIComponent(CUSTOMER.email)}&token=sample`),
    },
    {
        id: 'password-reset', group: 'Accounts', name: 'Password reset',
        run: () => sendPasswordReset({ email: CUSTOMER.email, firstName: 'Ananya', token: 'sample', expiresInMinutes: 60 }),
    },
    {
        id: 'password-setup', group: 'Accounts', name: 'Set a password',
        run: () => sendPasswordSetup({ email: CUSTOMER.email, firstName: 'Ananya', token: 'sample', expiresInDays: 14 }),
    },

    { id: 'store-new-order', group: 'Sent to the store', name: 'New order', store: true, message: 1, run: (s) => confirmation(s) },
    { id: 'store-order-cancelled', group: 'Sent to the store', name: 'Order cancelled', store: true, message: 1, run: (s) => cancellation(s, true) },
    {
        id: 'store-contact', group: 'Sent to the store', name: 'Contact form message', store: true,
        run: () => sendContactNotification({
            name: 'Ananya Rao', email: CUSTOMER.email, phone: CUSTOMER.phone,
            subject: 'A question about sizing', message: 'Hello,\nThis is a sample message from the contact form.',
        }),
    },
    {
        id: 'store-restock', group: 'Sent to the store', name: 'Restock request', store: true,
        run: ({ lines }) => sendRestockRequest({ email: CUSTOMER.email, product: lines[0].title }),
    },
    {
        id: 'store-refund-failed', group: 'Sent to the store', name: 'Alert: refund failed', store: true,
        run: ({ lines }) => sendRefundFailureAlert({
            orderId: 0, orderNumber: ORDER_NO, paymentId: PAYMENT_ID, amountPaise: orderOf(lines).total_amount, errorMessage: 'Sample error',
        }),
    },
    {
        id: 'store-order-failed', group: 'Sent to the store', name: 'Alert: paid, but no Shopify order', store: true,
        run: ({ lines }) => sendFulfillmentFailureAlert({
            orderId: 0, razorpayPaymentId: PAYMENT_ID, userEmail: CUSTOMER.email, amountPaise: orderOf(lines).total_amount, errorMessage: 'Sample error',
        }),
    },
];

export const listSamples = () => SAMPLES.map(({ id, group, name, store }) => ({ id, group, name, store: Boolean(store) }));

/** The finished message for one type, unsent. Null for a type that does not exist. */
export async function renderSample(id) {
    const sample = SAMPLES.find((s) => s.id === id);
    if (!sample) return null;
    const [first, second = first] = await sampleProducts();
    const lines = [inSize(first, 'M'), inSize(second, 'S')];
    const sent = await captureMail(() => sample.run({ lines }));
    const message = sent[sample.message || 0];
    if (!message) throw new Error(`${id} produced no email`);
    return message;
}

/**
 * Send one type to one address. The body is untouched; the subject says it is
 * a test, so an "ACTION NEEDED" among these is not acted on. Headers are left
 * off because the only one is a one-click unsubscribe that would not work.
 */
export async function sendSample(id, to) {
    const message = await renderSample(id);
    if (!message) return null;
    const subject = `[TEST] ${message.subject}`;
    await deliver({ from: message.from, replyTo: message.replyTo, html: message.html, to, subject });
    return { to, subject };
}
