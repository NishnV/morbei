import { Router } from 'express';
import { get, all, run, withTransaction } from '../db/pg.js';
import { requireDashboardToken } from '../middleware/adminToken.js';
import { refundPayment } from '../services/razorpay.js';
import { createDraftOrder, completeDraftOrder, getOrder, gidToNumeric, findSiblingVariant, fulfillOrder,
    refundOrderLine,
    listOrdersTracking, markFulfillmentDelivered, lineDetailsForVariant,
    setOrderEmail } from '../services/shopify-admin.js';
import { primeTracking, invalidateTracking } from '../services/order-tracking.js';
import { recipientFor } from '../services/recipient.js';
import { domainAcceptsMail } from '../services/email-domain.js';
import { notifySlackError, notifySlackNotice } from '../services/slack.js';
import { sendReturnUpdate, sendDeliveryNotice, sendShipmentNotice } from '../services/email.js';
import { funnelSummary } from './events.js';
import { paidForLine } from '../services/order-money.js';
import { cancelAndRefund } from '../services/cancel.js';
import { forgetServed, syncSoon } from '../services/catalogue.js';
import { tellShopify } from '../services/shopify-mirror.js';
import { changeStock, isShopifyKey, lockMode, nextOrderNumber, optionsOf, ownStock, parcelOf, putBackReturn,
    sizeToSend, variantKey } from '../services/stock.js';

// Shape only. domainAcceptsMail does the part that matters.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const router = Router();
router.use(requireDashboardToken);

// GET /api/dashboard/funnel
router.get('/funnel', async (req, res) => {
    try {
        const days = Math.min(Math.max(parseInt(req.query.days || '7', 10) || 7, 1), 90);
        res.json(await funnelSummary(days));
    } catch (err) {
        console.error('Funnel summary failed:', err.message);
        res.status(500).json({ error: 'Could not build the funnel' });
    }
});

/**
 * GET /api/dashboard/orders — recent orders with their live fulfillment state.
 *
 * One Shopify call covers every row: the state of all of them is wanted at
 * once, and asking per order would spend 25 requests against a bucket that
 * refills at two a second.
 */
router.get('/orders', async (req, res) => {
    try {
        const rows = await all(
            // The recipient is COALESCE'd and joined rather than read off the
            // shipping address, which is what this list used to show. Those
            // are two different fields: mail goes to the account (or to the
            // order's own corrected address), while the card was displaying
            // whatever was typed into the address form. Showing one and
            // sending to the other is how an operator confirms an address
            // that was never going to receive anything.
            `SELECT o.id, o.shopify_order_id, o.shopify_order_number, o.status, o.total_amount,
                    o.items, o.shipping_address, o.shipping_method, o.delivered_at, o.created_at,
                    o.is_test, o.shipped_email_at, o.shopify_order_missing_at,
                    o.razorpay_payment_id, o.replacement_for_order_id,
                    o.discount_code, o.discount_paise, o.stock_short, o.cancel_claimed_at, o.refund_id,
                    o.shipped_at, o.tracking_company, o.tracking_number, o.tracking_url,
                    COALESCE(o.email, u.email) AS recipient,
                    (o.email IS NOT NULL) AS email_corrected
               FROM orders o
               LEFT JOIN users u ON u.id = o.user_id
              -- 'pending' normally means an abandoned checkout, which is noise.
              -- But a pending order WITH a captured payment is the worst state
              -- in the system: the customer paid, fulfilment failed, and it was
              -- hidden from their order history and from this screen alike
              -- while the reconciler retried for three days and then gave up in
              -- silence. Those belong at the top of this list, not nowhere.
              WHERE o.status <> 'pending' OR o.razorpay_payment_id IS NOT NULL
              ORDER BY (o.status = 'pending' AND o.razorpay_payment_id IS NOT NULL) DESC,
                       o.created_at DESC
              LIMIT 25`
        );

        // A Shopify outage should leave the list usable with local state only,
        // not blank the page the operator works from.
        let tracking = new Map();
        const ours = await ownStock();
        try {
            if (!ours) {
                tracking = await listOrdersTracking(50);
                primeTracking(tracking);
            }
        } catch (err) {
            console.error('admin orders tracking failed:', err.message);
        }

        // One lookup per distinct domain, and the helper caches by domain for
        // an hour on top of that, so a page of orders from gmail.com costs a
        // single DNS query. An inconclusive answer counts as deliverable:
        // this is a warning on a card, and crying wolf over a resolver blip
        // would train the operator to ignore it.
        const deliverable = new Map();
        await Promise.all(
            [...new Set(rows.map((o) => o.recipient).filter(Boolean))]
                .map(async (addr) => deliverable.set(addr, await domainAcceptsMail(addr)))
        );

        res.json({
            ownStock: ours,
            orders: rows.map((o) => {
                let addr = {};
                try { addr = JSON.parse(o.shipping_address || '{}'); } catch { /* best effort */ }
                let items = [];
                try { items = JSON.parse(o.items || '[]'); } catch { /* best effort */ }
                const t = parcelOf(o, o.shopify_order_id && tracking.get(String(o.shopify_order_id)));
                // Kept in Shopify: shipping and delivery are recorded there too.
                const inShopify = !ours && Boolean(o.shopify_order_id);

                return {
                    id: o.id,
                    // Postgres hands back BIGINT as a string; the customer
                    // routes already number it, so match them.
                    orderNumber: o.shopify_order_number ? Number(o.shopify_order_number) : null,
                    status: o.status,
                    totalPaise: Number(o.total_amount),
                    discountCode: o.discount_code,
                    discountPaise: Number(o.discount_paise || 0),
                    customer: [addr.firstName, addr.lastName].filter(Boolean).join(' ') || null,
                    // Where mail for this order actually goes.
                    email: o.recipient || null,
                    emailCorrected: Boolean(o.email_corrected),
                    // False only when the domain definitively cannot receive
                    // mail. It says nothing about the mailbox.
                    emailDeliverable: o.recipient ? deliverable.get(o.recipient) !== false : false,
                    // What was typed into the address form, shown only when it
                    // disagrees — a second address worth noticing.
                    addressEmail: addr.email && addr.email !== o.recipient ? addr.email : null,
                    phone: addr.phone || null,
                    // The whole line, not just a title. Marking an order
                    // delivered is a claim about a specific parcel, and the
                    // person making it should be looking at what was in it.
                    items: items.map((i) => ({
                        title: i.title,
                        quantity: i.quantity,
                        image: i.image || null,
                        options: (i.selectedOptions || [])
                            .map((o2) => o2.value)
                            .filter((v) => v && v.toLowerCase() !== 'default title')
                            .join(' / '),
                    })),
                    address: [addr.address, addr.city, addr.state, addr.zip, addr.country]
                        .filter(Boolean).join(', ') || null,
                    shippingMethod: o.shipping_method || null,
                    isTest: Boolean(o.is_test),
                    // Paid, but no Shopify order was ever created for it.
                    needsAttention: o.status === 'pending' && Boolean(o.razorpay_payment_id),
                    isReplacement: Boolean(o.replacement_for_order_id),
                    shippedEmailAt: o.shipped_email_at,
                    shopifyOrderMissing: inShopify && Boolean(o.shopify_order_missing_at),
                    deliveredAt: o.delivered_at,
                    createdAt: o.created_at,
                    inShopify,
                    // Paid for and made, so there is something to pack.
                    made: o.status === 'paid',
                    fulfillmentStatus: t.fulfillmentStatus,
                    trackingCompany: t.trackingCompany,
                    trackingNumber: t.trackingNumber,
                    trackingUrl: t.trackingUrl,
                    // Paid for after it had sold out: what there was none of.
                    stockShort: o.status === 'paid' && !o.shipped_at ? o.stock_short : null,
                    cancelling: Boolean(o.cancel_claimed_at) && o.status !== 'cancelled',
                    refunded: Boolean(o.refund_id),
                };
            }),
        });
    } catch (err) {
        console.error('admin orders list failed:', err.message);
        res.status(500).json({ error: 'Could not load orders' });
    }
});

/**
 * POST /api/dashboard/orders/:id/test — exclude an order from the figures.
 *
 * Deliberately a separate judgement from shopify_order_missing_at, which the
 * system discovers for itself. An order deleted in Shopify is not necessarily
 * a test — someone can delete a real one by accident — and quietly dropping
 * real money out of the books would be worse than leaving a stale row in
 * them. So the fact is recorded automatically and the verdict is pressed by
 * hand, here.
 *
 * Reversible on purpose: marking the wrong order should cost one more click,
 * not a database session.
 */
/**
 * POST /api/dashboard/orders/:id/email — correct where this order's mail goes.
 *
 * A customer mistyped her address at checkout. The order was paid, every
 * message for it went nowhere, and nobody found out until she wrote in on
 * Instagram. The domain check added since would have caught that one, but it
 * only catches a domain that cannot receive mail at all — a valid domain with
 * a wrong mailbox, which is the commoner mistake, still sails through. So
 * there has to be a way to fix an address after the fact.
 *
 * It writes the order's own address rather than the account's. The account's
 * address is her login identity: changing it could collide with a real
 * account holding the correct address, would rewrite every other order she
 * has placed, and would be undone the next time she signed in through
 * Shopify, which upserts by email.
 *
 * Shopify is told too, in the same breath, so its own mail and the invoice
 * follow. That call is allowed to fail without failing the correction: our
 * notices are the ones that matter and a stored address can be retried,
 * whereas refusing the whole edit would leave the operator with no way
 * forward at all.
 */
router.post('/orders/:id/email', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad request' });

        const email = String(req.body?.email || '').trim().toLowerCase();
        if (!EMAIL_RE.test(email) || email.length > 254) {
            return res.status(400).json({ error: 'That does not look like an email address.' });
        }
        // The check that would have caught the original typo. Deliberately
        // blocking here rather than warning: an operator typing a corrected
        // address has the customer in front of them and can ask again, which
        // is the one moment this is cheap to get right.
        if (!(await domainAcceptsMail(email))) {
            return res.status(400).json({
                error: `No mail server exists for ${email.split('@')[1]} — check the spelling with the customer.`,
            });
        }

        const order = await get('SELECT * FROM orders WHERE id = $1', [id]);
        if (!order) return res.status(404).json({ error: 'Order not found' });

        const previous = order.email
            || (await get('SELECT email FROM users WHERE id = $1', [order.user_id]))?.email
            || null;
        if (previous === email) {
            return res.json({ id, email, changed: false, shopifyUpdated: null });
        }

        await run('UPDATE orders SET email = $1 WHERE id = $2', [email, id]);

        let shopifyUpdated = null;
        if (order.shopify_order_id && !await ownStock()) {
            try {
                await setOrderEmail(order.shopify_order_id, email);
                shopifyUpdated = true;
            } catch (err) {
                shopifyUpdated = false;
                console.error(`Could not set Shopify email for order ${id}:`, err.message);
            }
        }

        // Changing where a customer's mail goes is worth a trail. If it was
        // ever done wrongly, or maliciously, this is the only record of it.
        notifySlackNotice(
            `Order #${order.shopify_order_number || id}: notification email changed from `
            + `${previous || '(none)'} to ${email}`
            + (shopifyUpdated === false
                ? ' — :warning: Shopify was NOT updated, its own mail still goes to the old address'
                : '')
        ).catch(() => {});

        return res.json({ id, email, previous, changed: true, shopifyUpdated });
    } catch (err) {
        console.error('order email update failed:', err.message);
        return res.status(500).json({ error: 'Could not update the email' });
    }
});

router.post('/orders/:id/test', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad id' });
    const isTest = req.body?.isTest !== false;

    try {
        const updated = await run('UPDATE orders SET is_test = $1 WHERE id = $2', [isTest, id]);
        if (!updated.rowCount) return res.status(404).json({ error: 'Not found' });
        res.json({ id, isTest });
    } catch (err) {
        console.error('mark test failed:', err.message);
        res.status(500).json({ error: 'Something went wrong' });
    }
});

/**
 * POST /api/dashboard/orders/:id/fulfil — ship it, from here.
 *
 * Fulfilling meant leaving this screen for Shopify and then waiting up to an
 * hour for the sweep to notice and tell the customer. This does both in one
 * action, and the tracking number typed here is the one that reaches them.
 *
 * With orders kept here it is only written down. An order kept in Shopify is
 * fulfilled there, and Shopify's own notification is suppressed; the shipping notice below is the
 * only one the customer gets. shipped_email_at is stamped either way so the
 * hourly sweep does not send a second.
 */
router.post('/orders/:id/fulfil', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad id' });

    const carrier = typeof req.body?.carrier === 'string' ? req.body.carrier.trim().slice(0, 80) : '';
    const trackingNumber = typeof req.body?.trackingNumber === 'string'
        ? req.body.trackingNumber.trim().slice(0, 80) : '';
    const trackingUrl = typeof req.body?.trackingUrl === 'string' ? req.body.trackingUrl.trim().slice(0, 500) : '';
    if (trackingUrl && !/^https:\/\/[^\s"'<>]+$/i.test(trackingUrl)) {
        return res.status(400).json({ error: 'The tracking link must be a full web address starting with https://' });
    }

    try {
        const order = await get('SELECT * FROM orders WHERE id = $1', [id]);
        if (!order) return res.status(404).json({ error: 'Not found' });
        if (order.status === 'cancelled') return res.status(409).json({ error: 'This order was cancelled.' });
        if (order.status !== 'paid') return res.status(409).json({ error: 'This order has not been made yet, so there is nothing to ship.' });

        let fulfillment;
        const ours = !order.shopify_order_id || await ownStock();
        if (!ours) {
            try {
                fulfillment = await fulfillOrder(order.shopify_order_id, { carrier, trackingNumber });
            } catch (err) {
                if (err.message === 'NOTHING_TO_FULFILL') {
                    return res.status(409).json({ error: 'Nothing left to fulfil — it may already be shipped.' });
                }
                if (err.status === 404) {
                    await run(`UPDATE orders SET shopify_order_missing_at = now()
                                WHERE id = $1 AND shopify_order_missing_at IS NULL`, [id]).catch(() => {});
                    return res.status(409).json({ error: 'This order no longer exists in Shopify.' });
                }
                console.error(`Fulfil failed for order ${id}:`, err.message);
                notifySlackError(`fulfil failed (order #${order.shopify_order_number || id})`, err).catch(() => {});
                return res.status(502).json({ error: 'Shopify refused the fulfilment. Nothing was changed.' });
            }
            invalidateTracking(order.shopify_order_id);
        }

        // The same row a cancellation claims, so a parcel cannot leave while
        // its money is on the way back.
        const shipped = await run(
            `UPDATE orders SET shipped_at = now(), tracking_company = $2, tracking_number = $3, tracking_url = $4
              WHERE id = $1 AND shipped_at IS NULL
                ${ours ? "AND status = 'paid' AND cancel_claimed_at IS NULL AND refund_id IS NULL" : ''}`,
            [id, carrier || fulfillment?.tracking_company || null, trackingNumber || fulfillment?.tracking_number || null,
                trackingUrl || fulfillment?.tracking_url || null]
        );
        if (ours && !shipped.rowCount) {
            return res.status(409).json({ error: 'This order has already been shipped, or is being cancelled. Reload the page to see.' });
        }

        // Claim the email before sending, exactly as the sweep does, so a
        // failure here cannot result in the customer being told twice.
        const claimed = await run(
            `UPDATE orders SET shipped_email_at = now() WHERE id = $1 AND shipped_email_at IS NULL`,
            [id]
        );
        if (claimed.rowCount > 0) {
            get('SELECT * FROM users WHERE id = $1', [order.user_id])
                .then((account) => {
                    // The order's own address if it has one — a mistyped
                    // address corrected here must not be undone by the send.
                    const user = recipientFor(account, order);
                    let cartLines = [];
                    try { cartLines = JSON.parse(order.items); } catch { /* the notice stands without a list */ }
                    return sendShipmentNotice({
                        order,
                        user,
                        cartLines,
                        tracking: {
                            trackingCompany: carrier || fulfillment?.tracking_company || null,
                            trackingNumber: trackingNumber || fulfillment?.tracking_number || null,
                            trackingUrl: trackingUrl || fulfillment?.tracking_url || null,
                        },
                    });
                })
                .catch((err) => {
                    console.error(`Shipping email failed for order ${id}:`, err.message);
                    notifySlackError(
                        `Shipping email failed for order #${order.shopify_order_number || id} — tell them by hand`,
                        err
                    ).catch(() => {});
                });
        }

        res.json({
            id,
            fulfilled: true,
            trackingNumber: trackingNumber || fulfillment?.tracking_number || null,
            emailSent: claimed.rowCount > 0,
        });
    } catch (err) {
        console.error('fulfil failed:', err.message);
        res.status(500).json({ error: 'Something went wrong' });
    }
});

/**
 * POST /api/dashboard/orders/:id/delivered — record that a parcel landed.
 *
 * Shopify has no delivered status of its own and no button for one: delivery
 * comes from posted fulfillment events, which only carrier-integrated labels
 * create. This store fulfils by hand, so this is the only thing that will
 * ever start a returns window.
 */
router.post('/orders/:id/delivered', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad id' });

    try {
        // SELECT *, like every sibling handler. The narrow column list this
        // replaces cost two separate production bugs, both silent: it left
        // out `email`, so order #1016's delivery notice went to the typo it
        // had been corrected away from and bounced; then it left out
        // `total_amount`, `shipping_method` and `shipping_address`, so order
        // #1022's customer was told his delivered dress had cost RS. 0 and
        // shipped to an address with no street or pincode.
        //
        // The list was never a performance choice — the row is fetched by
        // primary key either way. It was an attempt to be explicit about a
        // dependency that lives in a template two modules away, and it
        // failed at that twice, because nothing connects the two: an omitted
        // column reads as undefined, which is indistinguishable from a
        // column that is genuinely empty.
        const order = await get('SELECT * FROM orders WHERE id = $1', [id]);
        if (!order) return res.status(404).json({ error: 'Not found' });
        if (order.status === 'cancelled') return res.status(409).json({ error: 'This order was cancelled.' });
        if (order.delivered_at) return res.status(409).json({ error: 'Already marked delivered.' });
        const ours = !order.shopify_order_id || await ownStock();
        if (ours && !order.shipped_at) {
            return res.status(409).json({ error: 'Ship this order first: press FULFIL & NOTIFY.' });
        }

        // Shopify first, local column second. If the event is refused the
        // column stays null, so the two can never disagree about whether the
        // parcel landed — and the returns window is measured from the column.
        try {
            if (!ours) await markFulfillmentDelivered(order.shopify_order_id);
        } catch (err) {
            if (err.message === 'NO_FULFILLMENT') {
                return res.status(409).json({
                    error: 'Fulfil this order in Shopify first — there is no shipment to mark delivered.',
                });
            }
            // Deliberately no Slack alert: a row pointing at an order that was
            // deleted in Shopify is stale data, and paging someone about it
            // every time the button is pressed teaches them to ignore alerts.
            if (err.message === 'ORDER_GONE') {
                // Shopify answered 404 for an id we hold: definitive, and it
                // will not change. Write it down so the dashboard stops
                // offering a button that can never work, instead of making
                // someone rediscover it on every click.
                await run(
                    `UPDATE orders SET shopify_order_missing_at = now()
                      WHERE id = $1 AND shopify_order_missing_at IS NULL`,
                    [id]
                ).catch((e) => console.error(`Could not flag order ${id} as missing:`, e.message));
                return res.status(409).json({
                    error: 'This order no longer exists in Shopify — it was deleted there. Nothing to mark.',
                });
            }
            console.error(`mark delivered failed for order ${id}:`, err.message);
            notifySlackError(`mark delivered failed (order #${order.shopify_order_number})`, err).catch(() => {});
            return res.status(502).json({ error: 'Shopify refused the delivery event. Nothing was changed.' });
        }

        const marked = await run(
            'UPDATE orders SET delivered_at = now() WHERE id = $1 AND delivered_at IS NULL',
            [id]
        );
        if (!ours) invalidateTracking(order.shopify_order_id);

        // After the column, not before: the email tells the customer their
        // return window has opened, and the window is counted from that
        // column. Only on the update that actually set it, so pressing the
        // button twice cannot send it twice. Not awaited — a mail failure
        // must not make a recorded delivery look like it failed.
        if (marked.rowCount > 0) {
            get('SELECT * FROM users WHERE id = $1', [order.user_id])
                .then((account) => {
                    // The order's own address if it has one — a mistyped
                    // address corrected here must not be undone by the send.
                    const user = recipientFor(account, order);
                    let cartLines = [];
                    try { cartLines = JSON.parse(order.items); } catch { /* the notice stands without a list */ }
                    return sendDeliveryNotice({ order, user, cartLines });
                })
                .catch((err) => {
                    console.error(`Delivery notice failed for order ${id}:`, err.message);
                    notifySlackError(
                        `Delivery email failed for order #${order.shopify_order_number || id}`,
                        err
                    ).catch(() => {});
                });
        }

        res.json({ id, deliveredAt: new Date().toISOString() });
    } catch (err) {
        console.error('mark delivered failed:', err.message);
        res.status(500).json({ error: 'Something went wrong' });
    }
});

/**
 * POST /api/dashboard/orders/:id/cancel — cancel, refund and put back in stock.
 *
 * The same thing the customer's own CANCEL does, for when they write in
 * instead, or when a piece was paid for after it had sold out.
 */
router.post('/orders/:id/cancel', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad id' });
    try {
        const order = await get('SELECT * FROM orders WHERE id = $1', [id]);
        if (!order) return res.status(404).json({ error: 'Not found' });
        const { status, body } = await cancelAndRefund(order);
        return res.status(status).json(body);
    } catch (err) {
        console.error('dashboard cancel failed:', err.message);
        notifySlackError(`cancelling an order from the dashboard failed (our record ${id})`, err).catch(() => {});
        return res.status(500).json({ error: 'Something went wrong' });
    }
});

// How long a refund or exchange claim may sit before another attempt may take
// it. Long enough that a slow Razorpay or Shopify call is never cut off,
// short enough that a crash does not block the return for a working day.
const STALE_CLAIM_MINUTES = 10;

const STATUSES = ['requested', 'approved', 'in_transit', 'received', 'rejected', 'inspection_failed',
    'refunded', 'exchanged'];

/** What this one item is worth, in paise, from the order's stored lines. */
/** The line's face value, uncapped — shown beside the refundable amount. */
function lineValuePaise(itemsJson, variantId) {
    try {
        const line = JSON.parse(itemsJson || '[]').find((i) => i.variantId === variantId);
        if (!line || !Number.isFinite(Number(line.price))) return null;
        return Math.round(Number(line.price) * (line.quantity || 1) * 100);
    } catch { return null; }
}

/** One unit of the returned line, in paise: what the customer paid for it. */
function unitPricePaise(itemsJson, variantId) {
    try {
        const line = JSON.parse(itemsJson || '[]').find((i) => i.variantId === variantId);
        if (!line || !Number.isFinite(Number(line.price))) return null;
        return Math.round(Number(line.price) * 100);
    } catch { return null; }
}

const rupees = (paise) => `RS. ${Math.round(paise / 100).toLocaleString('en-IN')}`;

/**
 * What the customer actually bought, from the order's stored lines.
 *
 * An exchange row only records the size the customer is asking for. Without
 * the one they already have, "WANTS SIZE L" on the dashboard says nothing
 * about whether that is a size up, a size down, or the same size in a
 * different colour — and the person packing it has to open the original
 * order to find out.
 *
 * Read off the line matching the returned variant, so it is the size on that
 * specific item rather than the first one in the order.
 */
function orderedOptionsFor(itemsJson, variantId) {
    try {
        const line = JSON.parse(itemsJson || '[]').find((i) => i.variantId === variantId);
        if (!line) return null;
        const opts = (line.selectedOptions || [])
            .map((o) => o.value)
            .filter((v) => v && String(v).toLowerCase() !== 'default title');
        return opts.length ? opts.join(' / ') : null;
    } catch { return null; }
}

/**
 * Email the customer about a return, carrying the order's own line for it.
 *
 * The return emails follow the shipped design, which leads with the
 * garment's row — photo, title, options, quantity — and the order already
 * holds exactly that, so it is read from there rather than refetched from
 * Shopify. SELECT *, not the items column alone: a narrow select is how an
 * order email once told a customer her dress cost RS. 0.
 *
 * Fire-and-forget, like every call site it replaces. A lookup that fails
 * falls back to the title on the return row; a send that fails is logged.
 * Neither can undo the status change the caller has already committed.
 */
function notifyReturn(kind, row, extra = {}) {
    (async () => {
        let line = null;
        let order = null;
        try {
            order = row.order_id
                ? await get('SELECT * FROM orders WHERE id = $1', [row.order_id])
                : null;
            line = JSON.parse(order?.items || '[]').find((i) => i.variantId === row.variant_id) || null;
        } catch (err) {
            console.error(`return ${kind} email: could not read the order line:`, err.message);
        }
        await sendReturnUpdate(kind, {
            // An address corrected on the order since the request was made
            // wins over the one written down then.
            to: order?.email || row.email,
            name: row.full_name,
            orderNumber: row.shopify_order_number,
            product: row.product_title,
            line,
            ...extra,
        });
    })().catch((err) => console.error(`return ${kind} email failed:`, err.message));
}

/** Just the size, when the line records one — for "M to L" in a sentence. */
function orderedSizeFor(itemsJson, variantId) {
    try {
        const line = JSON.parse(itemsJson || '[]').find((i) => i.variantId === variantId);
        const size = (line?.selectedOptions || []).find(
            (o) => String(o.name || '').toLowerCase() === 'size'
        );
        return size?.value || null;
    } catch { return null; }
}

/**
 * What this line is worth, bounded by what is actually left on the payment.
 *
 * This used to return null whenever the line was worth more than the whole
 * capture, which reads as "no refund possible" and disabled the button with
 * no explanation. On a one-rupee test order that is every line — the stored
 * price is the real one, the capture is ₹1 — so a test order could be taken
 * all the way to the shelf and then never refunded.
 *
 * Refusing was the wrong shape for the rule. The rule is never to send back
 * more than came in, which is a cap, not a veto.
 *
 * Less its share of a discount code, so what goes back is what was paid.
 */
function itemAmountPaise(order, variantId, alreadyRefundedPaise = 0) {
    let items = [];
    try { items = JSON.parse(order.items || '[]'); } catch { return null; }
    const line = items.find((i) => i.variantId === variantId);
    if (!line || !Number.isFinite(Number(line.price))) return null;

    const lineValue = paidForLine(order, line);
    if (!lineValue) return null;

    const remaining = Number(order.total_amount) - Number(alreadyRefundedPaise || 0);
    if (remaining <= 0) return null;

    return Math.min(lineValue, remaining);
}

/** Put a returned piece back on sale here. Never undoes the refund or exchange it follows. */
async function restockHere(row, quantity) {
    try {
        const back = await withTransaction((db) => putBackReturn(db, row, quantity));
        if (!back) throw new Error('that size is no longer in the products');
        forgetServed();
        syncSoon();
        tellShopify(back);
        return true;
    } catch (err) {
        console.error(`Restock failed for return ${row.id}:`, err.message);
        notifySlackError(`The returned piece on order #${row.shopify_order_number} was not put back in stock. Press PUT BACK IN STOCK on the return`, err).catch(() => {});
        return false;
    }
}

const lineOf = (order, variantId) => {
    try { return JSON.parse(order.items || '[]').find((i) => i.variantId === variantId); } catch { return null; }
};

/** Refused with something for the person to read or decide. */
class Declined extends Error {
    constructor(message, extra = {}) { super(message); this.extra = extra; }
}

/** The figures to show before giving away a dearer size, or null. */
function dearer(order, row, replacementPaise, label) {
    const paidPaise = unitPricePaise(order.items, row.variant_id);
    if (paidPaise == null || !Number.isFinite(replacementPaise) || replacementPaise <= paidPaise) return null;
    return {
        error: `${label} costs ${rupees(replacementPaise)} — ${rupees(replacementPaise - paidPaise)} `
            + `more than the ${rupees(paidPaise)} they paid. The replacement goes out free, `
            + 'so the difference is given away.',
        priceDifference: { paidPaise, replacementPaise },
    };
}

/**
 * Send another size from our own stock: the piece, the free order for it and
 * the end of the return are one transaction.
 */
const exchangeHere = (row, order, { restock, acceptPriceDifference, note }) => withTransaction(async (db) => {
    await lockMode(db);
    const claimed = await db.query(
        `UPDATE returns SET status = 'exchanged', exchange_claimed_at = now(), updated_at = now()
          WHERE id = $1 AND status = 'received'
            AND (refund_claimed_at IS NULL OR refund_claimed_at < now() - make_interval(mins => $2::int))`,
        [row.id, STALE_CLAIM_MINUTES]
    );
    if (!claimed.rowCount) throw new Declined('Already in progress');

    const { error, variant: v } = await sizeToSend(db, row.variant_id, row.exchange_size);
    if (error) throw new Declined(error);
    const label = `${v.title} — ${row.exchange_size}`;
    const gap = dearer(order, row, Number(v.price_paise), label);
    if (gap && !acceptPriceDifference) throw new Declined(gap.error, { priceDifference: gap.priceDifference });

    const line = { title: v.title, quantity: 1, price: 0, variantId: variantKey(v), image: v.image, selectedOptions: optionsOf(v) };
    const number = await nextOrderNumber(db);
    // The parent's payment, corrected email and guest session come along, for
    // the reasons given where Shopify's replacement is written down below.
    const made = (await db.query(
        `INSERT INTO orders (user_id, total_amount, status, shipping_method, shipping_address, items, shopify_order_number,
                             razorpay_payment_id, replacement_for_order_id, is_test, email, guest_session_id)
         SELECT user_id, 0, 'paid', shipping_method, shipping_address, $1, $2, razorpay_payment_id, id, is_test, email, guest_session_id
           FROM orders WHERE id = $3 RETURNING id`,
        [JSON.stringify([line]), number, order.id]
    )).rows[0];
    await changeStock(db, v.id, -1, 'exchange', { orderId: made.id });
    const changes = [{ shopifyId: v.shopify_id, change: -1 }, ...(restock ? await putBackReturn(db, row, 1) || [] : [])];
    await db.query(
        'UPDATE returns SET replacement_order_number = $1, admin_note = COALESCE($2, admin_note), exchange_sent = $3 WHERE id = $4',
        [number, note, label, row.id]
    );
    return { number, line, label, changes };
});

// GET /api/dashboard/returns?status=requested
/**
 * Customer feedback from the delivery email.
 *
 * Every answer, newest first — including the fours and fives with no
 * comment, which never reach Slack and had nowhere else to be seen.
 * `filter` narrows to low ratings (3 and under) or to those with a
 * comment. The summary covers everything, whatever the filter.
 *
 * SELECT f.* and the order's columns under their own names, not a hand
 * list of fields: a narrow select is how an order email once showed RS. 0.
 */
router.get('/feedback', async (req, res) => {
    try {
        const filter = ['low', 'comments'].includes(req.query.filter) ? req.query.filter : 'all';
        // 'scan' rows are a mail scanner opening every face, not a customer.
        const where = `WHERE f.source <> 'scan'${filter === 'low' ? ' AND f.rating <= 3'
            : filter === 'comments' ? " AND f.comment IS NOT NULL AND f.comment <> ''" : ''}`;
        const rows = await all(
            `SELECT f.*, o.shopify_order_number, o.shipping_address, o.email AS order_email,
                    o.delivered_at, u.email AS user_email, u.first_name, u.last_name
               FROM order_feedback f
               JOIN orders o ON o.id = f.order_id
               LEFT JOIN users u ON u.id = o.user_id
              ${where}
              ORDER BY f.updated_at DESC
              LIMIT 200`
        );
        const summary = await get(
            `SELECT count(*)::int AS total,
                    round(avg(rating)::numeric, 1)::float AS average,
                    count(*) FILTER (WHERE rating <= 3)::int AS low,
                    count(*) FILTER (WHERE comment IS NOT NULL AND comment <> '')::int AS comments,
                    count(*) FILTER (WHERE rating = 5)::int AS r5,
                    count(*) FILTER (WHERE rating = 4)::int AS r4,
                    count(*) FILTER (WHERE rating = 3)::int AS r3,
                    count(*) FILTER (WHERE rating = 2)::int AS r2,
                    count(*) FILTER (WHERE rating = 1)::int AS r1
               FROM order_feedback
              WHERE source <> 'scan'`
        );
        const scans = await get(`SELECT count(*)::int AS n FROM order_feedback WHERE source = 'scan'`);
        res.json({
            summary: { ...summary, scans: scans?.n || 0 },
            feedback: rows.map((r) => {
                let addr = {};
                try { addr = JSON.parse(r.shipping_address || '{}'); } catch { /* name falls back */ }
                const name = [addr.firstName || r.first_name, addr.lastName || r.last_name].filter(Boolean).join(' ');
                return {
                    orderId: r.order_id,
                    orderNumber: r.shopify_order_number,
                    rating: r.rating,
                    comment: r.comment,
                    source: r.source,
                    name: name || null,
                    email: r.order_email || r.user_email || null,
                    deliveredAt: r.delivered_at,
                    createdAt: r.created_at,
                    updatedAt: r.updated_at,
                };
            }),
        });
    } catch (err) {
        console.error('dashboard feedback failed:', err);
        res.status(500).json({ error: 'Could not load feedback.' });
    }
});

router.get('/returns', async (req, res) => {
    try {
        const status = STATUSES.includes(req.query.status) ? req.query.status : null;
        const rows = await all(
            `SELECT r.*, o.total_amount, o.items AS order_items, o.razorpay_payment_id, o.delivered_at,
                    o.discount_code, o.discount_paise, o.shopify_order_id, o.is_test,
                    COALESCE((SELECT SUM(r2.refund_amount_paise) FROM returns r2
                               WHERE r2.order_id = r.order_id AND r2.status = 'refunded'), 0)
                      AS order_refunded_paise
               FROM returns r
               LEFT JOIN orders o ON o.id = r.order_id
              ${status ? 'WHERE r.status = $1' : ''}
              ORDER BY r.created_at DESC
              LIMIT 100`,
            status ? [status] : []
        );
        const ours = await ownStock();
        res.json({
            ownStock: ours,
            returns: rows.map((r) => ({
                id: r.id,
                isTest: Boolean(r.is_test),
                orderNumber: r.shopify_order_number,
                email: r.email,
                fullName: r.full_name,
                phone: r.phone,
                product: r.product_title,
                reasons: JSON.parse(r.reasons || '[]'),
                details: r.details,
                resolution: r.resolution,
                exchangeSize: r.exchange_size,
                // What they already have, so the dashboard can show the swap
                // as a pair rather than half of one.
                orderedOptions: r.order_id ? orderedOptionsFor(r.order_items, r.variant_id) : null,
                orderedSize: r.order_id ? orderedSizeFor(r.order_items, r.variant_id) : null,
                replacementOrderNumber: r.replacement_order_number,
                comments: r.comments,
                media: JSON.parse(r.media || '[]'),
                status: r.status,
                adminNote: r.admin_note,
                createdAt: r.created_at,
                deliveredAt: r.delivered_at,
                // The journey back, so the queue shows what is being waited on
                // rather than a row that looks the same from approval to refund.
                returnCarrier: r.return_carrier,
                returnAwb: r.return_awb,
                receivedAt: r.received_at,
                // Shown next to the button, so the amount is known before the
                // refund is pressed rather than discovered afterwards.
                refundablePaise: r.order_id ? itemAmountPaise(
                    { items: r.order_items, total_amount: r.total_amount, discount_paise: r.discount_paise },
                    r.variant_id,
                    Number(r.order_refunded_paise || 0)
                ) : null,
                // So a ₹1 refund against a ₹2,550 line reads as a cap rather
                // than a mistake.
                lineValuePaise: r.order_id ? lineValuePaise(r.order_items, r.variant_id) : null,
                exchangeSent: r.exchange_sent,
                // Why a refund is less than the line's price.
                discountCode: r.discount_code,
                refundedPaise: r.refund_amount_paise ? Number(r.refund_amount_paise) : null,
                refundId: r.refund_id,
                // Null means Shopify was never told — the refund and the
                // Shopify record are separate calls and the second can fail
                // alone, so the retry button keys off this.
                restockedAt: r.restocked_at,
                inShopify: !ours && Boolean(r.shopify_order_id),
                refundable: Boolean(r.razorpay_payment_id),
            })),
            counts: Object.fromEntries(
                (await all(`SELECT status, COUNT(*)::int AS n FROM returns GROUP BY status`))
                    .map((c) => [c.status, c.n])
            ),
        });
    } catch (err) {
        console.error('admin returns list failed:', err.message);
        res.status(500).json({ error: 'Could not load returns' });
    }
});

/**
 * POST /api/dashboard/returns/:id — approve, reject, or refund.
 *
 * Refund is deliberately a separate step from approve rather than a
 * consequence of it. Approving tells the customer to send the item back;
 * money should move once it has arrived, which is also what the policy
 * promises. Folding the two together would make a single click both a
 * decision and a payment.
 */
router.post('/returns/:id', async (req, res) => {
    const { action, note, selfShip, carrier, awb, restockOnRefund } = req.body || {};
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad id' });

    try {
        const row = await get('SELECT * FROM returns WHERE id = $1', [id]);
        if (!row) return res.status(404).json({ error: 'Not found' });

        if (action === 'approve' || action === 'reject') {
            const next = action === 'approve' ? 'approved' : 'rejected';
            const claimed = await run(
                `UPDATE returns SET status = $1, admin_note = $2, updated_at = now()
                  WHERE id = $3 AND status = 'requested'`,
                [next, typeof note === 'string' ? note.slice(0, 1000) : null, id]
            );
            if (!claimed.rowCount) {
                return res.status(409).json({ error: `Already ${row.status}` });
            }
            notifyReturn(action === 'approve' ? 'approved' : 'rejected', row, {
                note: typeof note === 'string' ? note : '',
                // Decides which approval the customer reads: post it to us, or
                // wait for the pickup we are booking.
                selfShip: Boolean(selfShip),
            });
            return res.json({ id, status: next });
        }

        // Record the journey back. Either we booked a pickup or the customer
        // posted it and sent the tracking; from here the return is visibly in
        // transit rather than sitting indistinguishable from every other
        // approved row.
        if (action === 'in_transit') {
            if (row.status !== 'approved') {
                return res.status(409).json({ error: 'Approve the return first.' });
            }
            const c = typeof carrier === 'string' ? carrier.trim().slice(0, 80) : '';
            const a = typeof awb === 'string' ? awb.trim().slice(0, 80) : '';
            if (!c && !a) {
                return res.status(400).json({ error: 'Give a carrier or a tracking number.' });
            }
            const claimed = await run(
                `UPDATE returns SET status = 'in_transit', return_carrier = $1, return_awb = $2, updated_at = now()
                  WHERE id = $3 AND status = 'approved'`,
                [c || null, a || null, id]
            );
            if (!claimed.rowCount) return res.status(409).json({ error: `Already ${row.status}` });

            notifyReturn('in_transit', row, { returnCarrier: c, returnAwb: a });
            return res.json({ id, status: 'in_transit', returnCarrier: c, returnAwb: a });
        }

        // The parcel is on the shelf. This is the gate the refund and exchange
        // actions below check, so money cannot go back before the piece does.
        if (action === 'received') {
            if (row.status !== 'approved' && row.status !== 'in_transit') {
                return res.status(409).json({ error: 'Approve the return first.' });
            }
            const claimed = await run(
                `UPDATE returns SET status = 'received', received_at = now(), updated_at = now()
                  WHERE id = $1 AND status IN ('approved', 'in_transit')`,
                [id]
            );
            if (!claimed.rowCount) return res.status(409).json({ error: `Already ${row.status}` });

            notifyReturn('arrived', row);
            return res.json({ id, status: 'received' });
        }

        // The piece came back and failed inspection — worn, no tags, or not
        // what was claimed. Previously this had nowhere to go: reject was
        // reachable only from 'requested', so the most likely real outcome of
        // a declaration-based policy left the return sitting at 'received'
        // forever with live refund and exchange buttons on it.
        if (action === 'inspection_failed') {
            if (row.status !== 'received') {
                return res.status(409).json({ error: 'Mark the item received first.' });
            }
            const inspectionNote = typeof note === 'string' ? note.trim().slice(0, 1000) : '';
            const claimed = await run(
                `UPDATE returns SET status = 'inspection_failed', inspection_note = $1,
                        return_awb = COALESCE($2, return_awb), updated_at = now()
                  WHERE id = $3 AND status = 'received'`,
                [inspectionNote || null, typeof awb === 'string' && awb.trim() ? awb.trim().slice(0, 80) : null, id]
            );
            if (!claimed.rowCount) return res.status(409).json({ error: `Already ${row.status}` });

            notifyReturn('inspection_failed', row, {
                note: inspectionNote,
                returnAwb: typeof awb === 'string' ? awb.trim() : '',
            });
            return res.json({ id, status: 'inspection_failed' });
        }

        // Tell Shopify about a refund that already happened.
        //
        // The Razorpay refund and the Shopify record are two calls, and the
        // second is deliberately non-fatal: the customer's money must go back
        // even if Shopify is unreachable. That left the only recovery as
        // "do it by hand", which is how the first real refund ended up
        // half-recorded when the variant lookup failed. This retries it.
        if (action === 'sync_shopify') {
            if (row.status !== 'refunded') {
                return res.status(409).json({ error: 'Only a refunded return needs recording in Shopify.' });
            }
            const order = await get('SELECT * FROM orders WHERE id = $1', [row.order_id]);
            if (!order?.shopify_order_id) {
                return res.status(400).json({ error: 'No Shopify order on this one.' });
            }
            const restock = restockOnRefund !== false;
            try {
                await refundOrderLine(order.shopify_order_id, row.variant_id, {
                    restock,
                    note: `Return ${row.id} — refunded via Razorpay`,
                });
                if (restock) {
                    await run('UPDATE returns SET restocked_at = now() WHERE id = $1', [id]);
                }
                return res.json({ id, syncedToShopify: true, restocked: restock });
            } catch (err) {
                console.error(`Shopify sync retry failed for return ${id}:`, err.message);
                return res.status(502).json({
                    error: err.message === 'LINE_NOT_FOUND'
                        ? 'Could not find that item on the Shopify order. Record it there by hand.'
                        : 'Shopify refused it. Nothing was changed there.',
                });
            }
        }

        // The piece turned out to be fit to sell after all, or putting it back
        // failed at the time.
        if (action === 'restock') {
            if (!['refunded', 'exchanged'].includes(row.status)) return res.status(409).json({ error: 'Refund or exchange it first.' });
            const order = await get('SELECT * FROM orders WHERE id = $1', [row.order_id]);
            if (order?.shopify_order_id && !await ownStock()) return res.status(409).json({ error: 'Stock is kept in Shopify, so change it there.' });
            if (row.restocked_at) return res.status(409).json({ error: 'This piece is already back in stock.' });
            const quantity = row.status === 'refunded' ? Number(lineOf(order || {}, row.variant_id)?.quantity) || 1 : 1;
            if (!await restockHere(row, quantity)) return res.status(500).json({ error: 'It could not be put back. Change the stock in the PRODUCTS tab instead.' });
            return res.json({ id, restocked: true });
        }

        if (action === 'refund') {
            if (row.status !== 'received') {
                return res.status(409).json({ error: 'Mark the item received before refunding.' });
            }
            const order = await get('SELECT * FROM orders WHERE id = $1', [row.order_id]);
            if (!order?.razorpay_payment_id) {
                return res.status(400).json({ error: 'No captured payment found for this order.' });
            }
            const prior = await get(
                `SELECT COALESCE(SUM(refund_amount_paise), 0)::bigint AS paid
                   FROM returns WHERE order_id = $1 AND status = 'refunded'`,
                [row.order_id]
            );
            const amount = itemAmountPaise(order, row.variant_id, Number(prior?.paid || 0));
            if (!amount) {
                return res.status(400).json({
                    error: Number(prior?.paid || 0) >= Number(order.total_amount)
                        ? 'This order has already been refunded in full.'
                        : 'Could not work out the amount — refund this one in Razorpay.',
                });
            }

            // Claim before calling Razorpay, so a double click cannot refund
            // twice — but in a column of its own rather than by moving the
            // status to 'refunding'. That value was accepted by no transition
            // and swept by nothing, so a deploy or a timeout between here and
            // the update below stranded the return permanently. A stale claim
            // can now be released by age; the status stays honest throughout.
            //
            // Under the shop-mode lock, so stock cannot move between Shopify
            // and here before this one has been settled.
            const { claimed, ours } = await withTransaction(async (db) => ({
                ours: await lockMode(db),
                claimed: await db.query(
                    `UPDATE returns SET refund_claimed_at = now(), updated_at = now()
                      WHERE id = $1 AND status = 'received'
                        AND (refund_claimed_at IS NULL
                             OR refund_claimed_at < now() - make_interval(mins => $2::int))`,
                    [id, STALE_CLAIM_MINUTES]
                ),
            }));
            if (!claimed.rowCount) return res.status(409).json({ error: 'Already being refunded' });

            try {
                const refund = await refundPayment(order.razorpay_payment_id, amount);
                // Razorpay's id is written in the same statement that records
                // the refund. It used to be returned to the browser and
                // dropped, leaving nothing to reconcile a dispute against.
                await run(
                    `UPDATE returns SET status = 'refunded', refund_id = $3, refund_amount_paise = $4,
                            admin_note = COALESCE($1, admin_note),
                            updated_at = now() WHERE id = $2`,
                    [typeof note === 'string' ? note.slice(0, 1000) : null, id, refund.id || null, amount]
                );
                // Shopify is the order of record and the inventory of record,
                // and until now neither heard about a return: the order stayed
                // fully paid there and the garment stayed sold, so a piece back
                // on the shelf still read out of stock on the storefront.
                // Non-fatal — the customer's money has already gone back, and
                // an inventory correction must never undo that.
                const restock = restockOnRefund !== false;
                if (ours || !order.shopify_order_id) {
                    // The refund was for every piece on the line, so they all came back.
                    if (restock) await restockHere(row, Number(lineOf(order, row.variant_id)?.quantity) || 1);
                } else {
                    refundOrderLine(order.shopify_order_id, row.variant_id, {
                        restock,
                        note: `Return ${row.id} — refunded ₹${(amount / 100).toFixed(2)} via Razorpay`,
                    }).then(() => (
                        restock
                            ? run('UPDATE returns SET restocked_at = now() WHERE id = $1', [id])
                            : null
                    )).catch((err) => {
                        console.error(`Shopify refund/restock failed for return ${id}:`, err.message);
                        notifySlackError(
                            `Shopify was not told about return ${row.id} (order #${row.shopify_order_number}) — `
                            + 'record the refund and restock there by hand',
                            err
                        ).catch(() => {});
                    });
                }

                notifyReturn('refunded', row, { amount: (amount / 100).toFixed(2) });
                return res.json({ id, status: 'refunded', refundId: refund.id, amountPaise: amount });
            } catch (err) {
                // Release the claim; the status never moved, so there is
                // nothing to restore.
                await run(`UPDATE returns SET refund_claimed_at = NULL, updated_at = now() WHERE id = $1`, [id]);
                console.error(`Return refund failed for ${id}:`, err.message);
                notifySlackError(`return refund failed (return ${id}, order #${row.shopify_order_number})`, err).catch(() => {});
                return res.status(502).json({ error: 'Razorpay refused the refund. Nothing has been charged back.' });
            }
        }

        if (action === 'exchange') {
            if (row.status !== 'received') {
                return res.status(409).json({ error: 'Mark the item received before sending a replacement.' });
            }
            if (!row.resolution?.startsWith('exchange')) {
                return res.status(400).json({ error: 'This request asked for a refund, not an exchange.' });
            }

            const order = await get('SELECT * FROM orders WHERE id = $1', [row.order_id]);
            if (!order) return res.status(400).json({ error: 'Original order not found.' });

            // An exchange is the same piece in another size. Requests for
            // another product, from before that option was withdrawn, are
            // refunded or sorted out with the customer by hand.
            if (row.resolution !== 'exchange_size' || !row.exchange_size) {
                return res.status(400).json({
                    error: 'This return did not ask for a size, so there is nothing to send. Refund it, or ask the customer which size they want.',
                });
            }
            if (!isShopifyKey(row.variant_id) || !order.shopify_order_id || await ownStock()) {
                let sent;
                try {
                    sent = await exchangeHere(row, order, {
                        restock: restockOnRefund === true,
                        acceptPriceDifference: req.body?.acceptPriceDifference === true,
                        note: typeof note === 'string' ? note.slice(0, 1000) : null,
                    });
                } catch (err) {
                    if (err instanceof Declined) return res.status(409).json({ error: err.message, ...err.extra });
                    throw err;
                }
                forgetServed();
                syncSoon();
                tellShopify(sent.changes);
                notifyReturn('exchanged', row, {
                    size: row.exchange_size,
                    orderedSize: orderedSizeFor(order.items, row.variant_id),
                    replacementOrderNumber: sent.number,
                    replacementLine: sent.line,
                });
                return res.json({ id, status: 'exchanged', replacementOrderNumber: sent.number, sent: sent.label });
            }

            // Resolving the size talks to Shopify, so it can fail for
            // reasons that have nothing to do with the request. Caught
            // here rather than left to the generic handler, which would
            // report "something went wrong" and leave the operator
            // guessing whether the size was wrong or Shopify was down.
            let found;
            try {
                found = await findSiblingVariant(gidToNumeric(row.variant_id), row.exchange_size);
            } catch (err) {
                console.error(`Variant lookup failed for return ${id}:`, err.message);
                return res.status(502).json({ error: 'Could not reach Shopify to find that size. Nothing was sent.' });
            }
            if (found.error) return res.status(409).json({ error: found.error });
            const variantId = found.variant.id;
            const label = `${found.product.title} — ${row.exchange_size}`;
            // Already fetched; handed on so building the line item below
            // costs no further Shopify calls.
            const resolved = { variant: found.variant, product: found.product };

            // The replacement goes out at 100% off, so anything it costs above
            // what the customer paid is given away. A size can be priced
            // differently from the one bought, and a price can change after
            // the order. The person can still go ahead — sometimes that is
            // the right call — but only having been told the figure.
            const gap = dearer(order, row, Math.round(Number(resolved.variant?.price) * 100), label);
            if (gap && req.body?.acceptPriceDifference !== true) return res.status(409).json(gap);

            // Claim first: raising two replacement orders is as bad as
            // refunding twice, and a slow Shopify call invites a second click.
            const { claimed, moved } = await withTransaction(async (db) => {
                if (await lockMode(db)) return { moved: true };
                // Same reasoning as the refund claim above: a column, not a
                // status value nothing accepts.
                return {
                    claimed: await db.query(
                        `UPDATE returns SET exchange_claimed_at = now(), updated_at = now()
                          WHERE id = $1 AND status = 'received'
                            AND (exchange_claimed_at IS NULL
                                 OR exchange_claimed_at < now() - make_interval(mins => $2::int))`,
                        [id, STALE_CLAIM_MINUTES]
                    ),
                };
            });
            if (moved) return res.status(409).json({ error: 'Stock has just moved to this dashboard. Press the button again.' });
            if (!claimed.rowCount) return res.status(409).json({ error: 'Already in progress' });

            try {
                let shippingAddress = {};
                try { shippingAddress = JSON.parse(order.shipping_address || '{}'); } catch { /* best effort */ }

                const draft = await createDraftOrder({
                    lineItems: [{ variant_id: Number(variantId), quantity: 1 }],
                    shippingAddress,
                    note: `Exchange for order #${row.shopify_order_number} — return ${row.id}`,
                    // Already paid for on the original order.
                    appliedDiscount: {
                        description: `Exchange for #${row.shopify_order_number}`,
                        value_type: 'percentage',
                        value: '100.0',
                        title: 'Exchange',
                    },
                });
                const completed = await completeDraftOrder(draft.draft_order.id);
                const newOrderId = completed.draft_order.order_id;

                // Same reason as a normal order, and the same correction: the
                // draft is completed without an email so Shopify has nobody to
                // notify, and the customer is attached by the hourly sweep
                // rather than here. Doing it immediately raced Shopify's own
                // decision to send, and sometimes lost.

                let newNumber = null;
                try {
                    const fresh = await getOrder(newOrderId);
                    newNumber = fresh?.order?.order_number ?? null;
                } catch { /* the order exists either way */ }
                newNumber = await nextOrderNumber().catch(() => null) ?? newNumber;

                // Give the replacement a local row. Without one it existed
                // only in Shopify, so it could never be marked delivered (the
                // dashboard reads this table), never started a returns window,
                // could not be tracked by the customer, and could not itself
                // be returned if it arrived damaged.
                //
                // It carries the parent's payment id so the returns and lookup
                // queries, which require one, can find it — economically it is
                // the same payment — and total_amount 0 because nothing more
                // was charged. replacement_for_order_id keeps it out of being
                // mistaken for a second sale.

                // The picture and the full option set, from the variant that
                // is actually being sent. Without them the replacement row
                // drew an empty box wherever an order is shown and listed
                // only its size, which read as a different, lesser thing than
                // the order it replaces. Best-effort: null here just means
                // the line falls back to what it said before.
                const details = await lineDetailsForVariant(variantId, resolved);

                try {
                    await run(
                        // email and guest_session_id are copied along with the
                        // rest, and are easy to leave out because nothing
                        // about a replacement obviously depends on them.
                        //
                        // email is the parent's corrected address. Without it
                        // the replacement falls back to the account address —
                        // which, for the one customer this has happened to, is
                        // the typo the correction exists to route around. The
                        // exchange would have been announced into the void
                        // that the original order was rescued from.
                        //
                        // guest_session_id is how a guest's order list is
                        // scoped: those queries filter on it, and NULL matches
                        // nothing. A guest who exchanged an item would never
                        // have seen the replacement in their orders, could not
                        // have tracked it, and could not have returned it if it
                        // arrived damaged.
                        `INSERT INTO orders (user_id, total_amount, status, shipping_method, shipping_address,
                                             items, shopify_order_id, shopify_order_number,
                                             razorpay_payment_id, replacement_for_order_id, is_test,
                                             email, guest_session_id)
                         SELECT user_id, 0, 'paid', shipping_method, shipping_address,
                                $1, $2, $3, razorpay_payment_id, id, is_test,
                                email, guest_session_id
                           FROM orders WHERE id = $4`,
                        [
                            JSON.stringify([{
                                title: details?.title || row.product_title,
                                quantity: 1,
                                price: 0,
                                variantId: String(variantId),
                                image: details?.image || null,
                                selectedOptions: details?.selectedOptions?.length
                                    ? details.selectedOptions
                                    : (row.exchange_size ? [{ name: 'Size', value: row.exchange_size }] : []),
                            }]),
                            String(newOrderId),
                            newNumber,
                            row.order_id,
                        ]
                    );
                } catch (rowErr) {
                    console.error(`Could not record replacement order for return ${id}:`, rowErr.message);
                    notifySlackError(
                        `Replacement #${newNumber || newOrderId} has no local order row — it cannot be `
                        + 'marked delivered or tracked until one is added',
                        rowErr
                    ).catch(() => {});
                }

                await run(
                    `UPDATE returns SET status = 'exchanged', replacement_order_number = $1,
                            admin_note = COALESCE($2, admin_note), exchange_sent = $4, updated_at = now()
                      WHERE id = $3`,
                    [newNumber, typeof note === 'string' ? note.slice(0, 1000) : null, id, label]
                );
                notifyReturn('exchanged', row, {
                    size: row.exchange_size,
                    // The size they already have, read off the returned line,
                    // so the email can state the swap rather than half of it.
                    orderedSize: orderedSizeFor(order?.items, row.variant_id),
                    replacementOrderNumber: newNumber,
                    // What is being sent, for the row the email leads with.
                    replacementLine: details,
                });
                return res.json({ id, status: 'exchanged', replacementOrderNumber: newNumber, sent: label });
            } catch (err) {
                await run(`UPDATE returns SET exchange_claimed_at = NULL, updated_at = now() WHERE id = $1`, [id]);
                console.error(`Exchange order failed for return ${id}:`, err.message);
                notifySlackError(`exchange replacement failed (return ${id}, order #${row.shopify_order_number})`, err).catch(() => {});
                return res.status(502).json({ error: 'Shopify refused the replacement order. Nothing was sent.' });
            }
        }

        res.status(400).json({ error: 'Unknown action' });
    } catch (err) {
        console.error('admin return action failed:', err.message);
        res.status(500).json({ error: 'Something went wrong' });
    }
});

export default router;
