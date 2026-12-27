import crypto from 'node:crypto';
import { SHOPIFY_API_VERSION, warnOnVersionMismatch } from './shopify-version.js';
import { adminToken, forgetAdminToken, canMintTokens } from './shopify-token.js';
import { notifySlackError } from './slack.js';
import { refuseShopify } from './shopify-switch.js';

const SHOPIFY_DOMAIN = process.env.SHOPIFY_STORE_DOMAIN;

async function adminFetch(endpoint, options = {}, isRetry = false) {
    // Without the search part: it can hold a customer's address.
    refuseShopify(`${options.method || 'GET'} ${endpoint.split('?')[0].replace(/\d+/g, 'N')}`);
    const url = `https://${SHOPIFY_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/${endpoint}`;
    const res = await fetch(url, {
        ...options,
        headers: {
            'Content-Type': 'application/json',
            'X-Shopify-Access-Token': await adminToken(),
            ...options.headers,
        },
    });
    warnOnVersionMismatch(res, endpoint);

    // Shopify can reject a token before our own clock expects it to lapse —
    // a rotated secret, a reinstall, a changed install. One retry with a
    // freshly minted token turns what used to be a day-long outage into a
    // extra round trip nobody notices.
    if (res.status === 401 && !isRetry && canMintTokens) {
        console.warn(`Shopify rejected the Admin token on ${endpoint}; minting a new one and retrying.`);
        forgetAdminToken();
        return adminFetch(endpoint, options, true);
    }

    if (!res.ok) {
        const text = await res.text();
        // Carry the status on the error. Callers that need to tell "this is
        // gone" from "Shopify is broken" were reduced to matching on the
        // message text, which is how a deleted order became a 502 page.
        const err = new Error(`Shopify Admin API error ${res.status}: ${text}`);
        err.status = res.status;
        err.endpoint = endpoint;
        throw err;
    }
    return res.json();
}

/**
 * Build a draft order — deliberately without the customer's email address.
 *
 * Completing a draft order makes Shopify send its own order confirmation, and
 * there is no API flag and no admin setting that turns that off. A draft with
 * no email has nobody to notify, so the order is created in silence and the
 * address goes on afterwards with setOrderEmail. That leaves this store's own
 * confirmation as the only one the customer receives, which is the point: the
 * Shopify copy carried myshopify links and, sending as morbei.com against an
 * SPF record that does not authorise Shopify, was being rejected unread.
 *
 * Callers must follow this with setOrderEmail, or the order of record will
 * have no customer on it.
 */
export async function createDraftOrder({ lineItems, shippingAddress, note, shippingLine, appliedDiscount, tags }) {
    // lineItems: [{ variant_id (numeric), quantity }]
    // shippingLine: { title, price } in rupees — omitted for free shipping.
    // Without it the customer pays for priority delivery via Razorpay but the
    // Shopify order records ₹0 shipping, so the totals never reconcile.
    const body = {
        draft_order: {
            line_items: lineItems.map(li => ({
                variant_id: li.variant_id,
                quantity: li.quantity,
            })),
            shipping_address: shippingAddress,
            ...(shippingLine ? { shipping_line: shippingLine } : {}),
            // A replacement for an exchange is sent at no charge: the customer
            // already paid on the original order. A 100% discount rather than
            // zero-priced lines, so the order still records what the garment
            // is worth and stock and reporting stay honest.
            ...(appliedDiscount ? { applied_discount: appliedDiscount } : {}),
            note: note || 'Order via MORBEI website',
            ...(tags ? { tags } : {}),
        },
    };
    return adminFetch('draft_orders.json', { method: 'POST', body: JSON.stringify(body) });
}

/**
 * Mark an order shipped in Shopify, with tracking.
 *
 * Fulfilment used to mean leaving the dashboard, doing it in Shopify, and
 * waiting up to an hour for the sweep to notice and email the customer. This
 * does it from one screen, and the tracking number typed here is the one the
 * customer receives.
 *
 * notify_customer is false on purpose. The store sends its own shipping
 * notice; letting Shopify send one too is how #1018 ended up with two
 * confirmations.
 *
 * Fulfilment is created against fulfillment orders, not the order — the older
 * endpoint on /orders/{id}/fulfillments is long gone. Line items are left
 * blank, which Shopify reads as "everything in this fulfillment order",
 * because this store ships complete orders.
 */
export async function fulfillOrder(orderId, { carrier, trackingNumber, trackingUrl } = {}) {
    const { fulfillment_orders: fulfillmentOrders } =
        await adminFetch(`orders/${orderId}/fulfillment_orders.json`);

    // 'open' and 'in_progress' can still be fulfilled; 'closed' and
    // 'cancelled' cannot, and an order already shipped has none left.
    const open = (fulfillmentOrders || []).filter(
        (fo) => fo.status === 'open' || fo.status === 'in_progress'
    );
    if (open.length === 0) throw new Error('NOTHING_TO_FULFILL');

    const body = {
        fulfillment: {
            line_items_by_fulfillment_order: open.map((fo) => ({ fulfillment_order_id: fo.id })),
            notify_customer: false,
            ...(carrier || trackingNumber || trackingUrl
                ? {
                    tracking_info: {
                        ...(carrier ? { company: carrier } : {}),
                        ...(trackingNumber ? { number: trackingNumber } : {}),
                        ...(trackingUrl ? { url: trackingUrl } : {}),
                    },
                }
                : {}),
        },
    };

    const result = await adminFetch('fulfillments.json', {
        method: 'POST',
        body: JSON.stringify(body),
    });
    return result.fulfillment;
}

/**
 * Attach the customer's email to an order that was created without one.
 *
 * Run this immediately after completeDraftOrder. Updating an order's email
 * does not trigger a confirmation, so the order gains its customer without
 * Shopify mailing them. The address matters beyond the record: listOrders
 * searches on it, which is how the returns lookup finds an order.
 */
export async function setOrderEmail(orderId, email) {
    return adminFetch(`orders/${orderId}.json`, {
        method: 'PUT',
        body: JSON.stringify({ order: { id: Number(orderId), email } }),
    });
}

export async function completeDraftOrder(draftOrderId) {
    return adminFetch(`draft_orders/${draftOrderId}/complete.json`, { method: 'PUT' });
}

export async function getOrder(orderId) {
    return adminFetch(`orders/${orderId}.json`);
}

export async function cancelOrder(orderId, { restock = true, reason = 'customer' } = {}) {
    // restock returns the cancelled order's items to inventory (no-op for
    // products that don't have inventory tracking enabled). email:false —
    // we send our own cancellation email, so suppress Shopify's.
    return adminFetch(`orders/${orderId}/cancel.json`, {
        method: 'POST',
        body: JSON.stringify({ restock, reason, email: false }),
    });
}

/**
 * Record a return against the Shopify order and put the piece back on sale.
 *
 * Shopify is the order of record, but the money moved through Razorpay, so
 * without this an order stayed "fully paid" there forever and the returned
 * garment stayed sold: it sits on the shelf while the product page says sold
 * out, and the revenue reports permanently overstate takings.
 *
 * The refund is created with no `transactions`, which records the return and
 * the restock without Shopify trying to move money it never held. The line is
 * matched by variant, because that is what the return row stores.
 *
 * `restock: false` for a piece that came back damaged — recording the return
 * is still right, putting it back on sale is not.
 */
export async function refundOrderLine(orderId, variantId, { restock = true, note } = {}) {
    const data = await adminFetch(`orders/${orderId}.json?fields=id,line_items`);

    // Orders store the variant as a Storefront GID, because that is what the
    // cart deals in; REST line items carry a plain numeric id. Comparing the
    // two as strings never matched, which is why the first real refund
    // reported LINE_NOT_FOUND after the money had already gone back.
    // gidToNumeric is the same conversion fulfillment.js does when it builds
    // the draft order in the first place.
    const numeric = gidToNumeric(variantId) || Number(variantId);
    const line = (data.order?.line_items || []).find(
        (li) => Number(li.variant_id) === numeric || Number(li.id) === numeric
    );
    if (!line) throw new Error('LINE_NOT_FOUND');

    const body = {
        refund: {
            note: note || 'Returned via MORBEI returns',
            notify: false,
            refund_line_items: [{
                line_item_id: line.id,
                quantity: 1,
                // 'return' puts it back into sellable stock; 'no_restock'
                // records the return and leaves inventory alone.
                restock_type: restock ? 'return' : 'no_restock',
                ...(restock ? { location_id: null } : {}),
            }],
            // Deliberately empty: Razorpay moved the money. A transaction here
            // would ask Shopify to refund through a gateway it does not hold.
            transactions: [],
        },
    };
    return adminFetch(`orders/${orderId}/refunds.json`, {
        method: 'POST',
        body: JSON.stringify(body),
    });
}

export async function listOrders(email) {
    return adminFetch(`orders.json?email=${encodeURIComponent(email)}&status=any&limit=50`);
}

/**
 * Record marketing consent in Shopify.
 *
 * Shopify owns marketing state for the same reason it owns catalog and
 * identity here: it already has campaign tooling and, more importantly, a
 * compliant unsubscribe flow. Reimplementing that on top of a local email
 * column would mean owning legal correctness we get for free.
 *
 * The local `newsletter` table stays as the durable log of who signed up,
 * when, and from where.
 */
/**
 * Create a customer account from the server, without Shopify's welcome email.
 *
 * Signup used to run in the browser against the Storefront API's
 * customerCreate, which always triggers Shopify's own "customer account
 * welcome" — its default template, linking to the myshopify domain, as the
 * first thing a new customer ever received from the shop. There is no switch
 * for that notification on a non-Plus plan. Creating the customer from the
 * Admin API instead takes send_email_welcome, so ours is the only one sent.
 *
 * Doing it here also makes the email check real. While signup ran in the
 * browser, the verification step was advisory — anyone could call Shopify's
 * mutation from a console and skip it. Now the only route to an account runs
 * through our server, which refuses an unverified address.
 *
 * REST rather than GraphQL because password and send_email_welcome exist only
 * on the REST customer resource. REST is legacy as of October 2024 and has no
 * announced sunset; if it is withdrawn this is the call to revisit, and the
 * version pin in shopify-version.js will start warning before that happens.
 */
export async function createCustomer({ email, password, firstName, lastName, phone, acceptsMarketing }) {
    const body = (withPhone) => ({
        customer: {
            email,
            first_name: firstName || '',
            last_name: lastName || '',
            password,
            password_confirmation: password,
            // The whole point.
            send_email_welcome: false,
            // Without this the account is created but cannot be signed into,
            // which would be a worse failure than not creating it.
            verified_email: true,
            ...(withPhone && phone ? { phone } : {}),
            ...(acceptsMarketing
                ? { email_marketing_consent: { state: 'subscribed', opt_in_level: 'single_opt_in' } }
                : {}),
        },
    });

    try {
        const data = await adminFetch('customers.json', {
            method: 'POST',
            body: JSON.stringify(body(true)),
        });
        return data.customer;
    } catch (err) {
        // Shopify requires a phone number to be globally unique across the
        // shop's customers. A household sharing one, or someone re-using a
        // number from a deleted account, would otherwise be unable to
        // register at all — so drop it and keep the account, which is the
        // thing they actually asked for.
        if (/phone/i.test(err.message)) {
            console.warn(`Customer ${email} created without a phone number: ${err.message}`);
            const data = await adminFetch('customers.json', {
                method: 'POST',
                body: JSON.stringify(body(false)),
            });
            return data.customer;
        }
        throw err;
    }
}

/**
 * Give an existing Shopify customer a new password.
 *
 * Needed because identity is still Shopify's: a password a customer chooses
 * on our set-a-password page has to reach Shopify or their login does not
 * work, and we would have asked them to do something with no effect. The
 * same call stores our own hash alongside, so the credential is ours too —
 * that is the whole point of the exercise.
 *
 * Returns the customer id, or null when no such customer exists. Null rather
 * than a throw: an address in our users table with no Shopify customer behind
 * it is a data problem to report, not an exception for the caller to catch.
 */
/**
 * The Shopify customer with exactly this address, or null.
 *
 * search.json matches loosely — it will answer with near misses and with
 * matches on other fields — so the address is confirmed rather than assumed.
 * Acting on a near miss would mean operating on one customer's account in
 * response to another's request, which on the password path is account
 * takeover.
 */
export async function findCustomerByEmail(email) {
    const found = await adminFetch(
        `customers/search.json?query=${encodeURIComponent(`email:${email}`)}`
    );
    return (found.customers || []).find(
        (c) => String(c.email || '').toLowerCase() === String(email).toLowerCase()
    ) || null;
}

export async function setCustomerPassword(email, password) {
    const customer = await findCustomerByEmail(email);
    if (!customer) return null;

    await adminFetch(`customers/${customer.id}.json`, {
        method: 'PUT',
        body: JSON.stringify({
            customer: {
                id: customer.id,
                password,
                password_confirmation: password,
                // The account must be usable afterwards. A customer who has
                // only ever checked out as a guest has no enabled account,
                // and setting a password without this leaves them with a
                // password that signs into nothing.
                verified_email: true,
            },
        }),
    });
    return customer.id;
}

export async function subscribeToMarketing(email) {
    const existing = await adminFetch(`customers/search.json?query=${encodeURIComponent(`email:${email}`)}`);
    const found = existing.customers?.[0];

    const consent = {
        state: 'subscribed',
        opt_in_level: 'single_opt_in',
        consent_updated_at: new Date().toISOString(),
    };

    if (found) {
        return adminFetch(`customers/${found.id}.json`, {
            method: 'PUT',
            body: JSON.stringify({
                customer: { id: found.id, email_marketing_consent: consent },
            }),
        });
    }

    return adminFetch('customers.json', {
        method: 'POST',
        body: JSON.stringify({
            customer: { email, tags: 'newsletter,website', email_marketing_consent: consent },
        }),
    });
}

/**
 * Withdraw marketing consent in Shopify. Called when someone uses an
 * unsubscribe link — Shopify is what actually gates campaign sending, so the
 * local flag alone would not stop mail going out.
 * No-ops if the address was never synced to a Shopify customer.
 */
export async function setMarketingConsentRevoked(email) {
    const existing = await adminFetch(`customers/search.json?query=${encodeURIComponent(`email:${email}`)}`);
    const found = existing.customers?.[0];
    if (!found) return null;

    return adminFetch(`customers/${found.id}.json`, {
        method: 'PUT',
        body: JSON.stringify({
            customer: {
                id: found.id,
                email_marketing_consent: {
                    state: 'unsubscribed',
                    opt_in_level: 'single_opt_in',
                    consent_updated_at: new Date().toISOString(),
                },
            },
        }),
    });
}

/**
 * Short-lived cache of variant reads.
 *
 * getVariant has exactly one caller — the checkout's re-pricing/stock loop in
 * routes/payment.js — and it is the hottest path against Shopify's Admin API.
 * Shopify Basic allows ~2 REST requests/second (burst 40) per app, per store.
 * A drop is the worst case for that budget and the best case for a cache:
 * everyone buys the same handful of variants at the same moment, so 300
 * concurrent lookups collapse into one call per distinct variant per window.
 *
 * Caching the *price* is free — we set prices, they don't move mid-drop.
 * Caching the *stock* number looks riskier than it is: nothing reserves
 * inventory between create-order and payment, so that check is already a
 * snapshot that goes stale over the minutes a customer spends in the Razorpay
 * flow. A 20-second TTL makes an already-advisory check negligibly looser,
 * and the real oversell guard is Shopify's own inventory at draft completion.
 */
const VARIANT_TTL_MS = Number(process.env.VARIANT_CACHE_TTL_MS || 20 * 1000);
// How long a cached copy may still be served *after* it expires, when Shopify
// itself is failing. A one-minute-old price beats losing the sale to a 429.
const VARIANT_STALE_IF_ERROR_MS = 60 * 1000;
const VARIANT_CACHE_MAX = 300;

const variantCache = new Map();    // numeric variant id -> { at, variant }
const inFlightVariants = new Map(); // numeric variant id -> Promise

function cacheVariant(variantId, variant) {
    // Re-insert so Map iteration order is least-recently-written first.
    variantCache.delete(variantId);
    variantCache.set(variantId, { at: Date.now(), variant });

    if (variantCache.size > VARIANT_CACHE_MAX) {
        const excess = variantCache.size - VARIANT_CACHE_MAX;
        let dropped = 0;
        for (const key of variantCache.keys()) {
            variantCache.delete(key);
            if (++dropped >= excess) break;
        }
    }
}

// Fetch a variant's real price from Shopify — never trust client-sent prices
export async function getVariant(variantId) {
    const hit = variantCache.get(variantId);
    if (hit && Date.now() - hit.at < VARIANT_TTL_MS) {
        return hit.variant;
    }

    // A TTL alone doesn't help the case that matters most. When a drop opens,
    // every shopper checks out within the same few seconds — they all miss the
    // cache simultaneously, so a plain cache would still send one request per
    // shopper per variant. Sharing the in-flight promise collapses that
    // thundering herd into a single Admin API call.
    const pending = inFlightVariants.get(variantId);
    if (pending) return pending;

    const request = (async () => {
        try {
            const data = await adminFetch(`variants/${variantId}.json`);
            cacheVariant(variantId, data.variant);
            return data.variant; // { id, price: "1999.00", title, product_id, ... }
        } catch (err) {
            // Shopify is rate-limiting or down. Serving a slightly stale variant
            // is far better than failing a checkout — but say so loudly, because
            // it means we are over the API budget and the next customer may not
            // be so lucky.
            if (hit && Date.now() - hit.at < VARIANT_STALE_IF_ERROR_MS) {
                const ageMs = Date.now() - hit.at;
                console.warn(
                    `getVariant(${variantId}) failed (${err.message}) — serving cached copy ${ageMs}ms old`
                );
                notifySlackError(
                    'Shopify variant fetch failed — served stale price/stock from cache',
                    err
                ).catch(() => {});
                return hit.variant;
            }
            throw err;
        } finally {
            inFlightVariants.delete(variantId);
        }
    })();

    inFlightVariants.set(variantId, request);
    return request;
}

/** The most recent fulfillment that was not cancelled, or undefined. */
function latestFulfillment(order) {
    return [...(order.fulfillments || [])]
        .filter(f => f.status !== 'cancelled')
        .sort((a, b) => new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at))[0];
}

/**
 * Flatten a Shopify order into the shape every page uses to show progress.
 *
 * The answer is split across two fields and both are needed: fulfillment_status
 * says the parcel left, while delivery lives on fulfillments[].shipment_status.
 */
function trackingFromOrder(order) {
    const latest = latestFulfillment(order);
    return {
        // Null when the order was completed without one, which is how the
        // confirmation is suppressed — see fulfillment.js.
        email: order.email || null,
        fulfillmentStatus: order.fulfillment_status || null, // null | 'partial' | 'fulfilled'
        shipmentStatus: latest?.shipment_status || null,     // null | 'in_transit' | 'out_for_delivery' | 'delivered' | ...
        trackingNumber: latest?.tracking_number || latest?.tracking_numbers?.[0] || null,
        trackingCompany: latest?.tracking_company || null,
        trackingUrl: latest?.tracking_url || latest?.tracking_urls?.[0] || null,
        shippedAt: latest?.created_at || null,
    };
}

const TRACKING_FIELDS = 'id,order_number,email,fulfillment_status,cancelled_at,fulfillments';

/**
 * Fetch an order's fulfillment + shipment tracking from Shopify.
 * The store fulfils manually and sets tracking/courier + delivered status in
 * Shopify admin; this reads that back so the customer's order page reflects it.
 * Returns null on any failure so the caller can fall back to local status.
 */
export async function getOrderTracking(orderId) {
    try {
        const data = await adminFetch(`orders/${orderId}.json?fields=${TRACKING_FIELDS}`);
        return trackingFromOrder(data.order || {});
    } catch (err) {
        console.error(`getOrderTracking failed for order ${orderId}:`, err.message);
        return null;
    }
}

/**
 * The same tracking for the most recent orders in ONE request, keyed by
 * Shopify order id. The admin order list needs the state of every row at
 * once; asking per order would spend 25 calls against a bucket that refills
 * at two a second.
 */
export async function listOrdersTracking(limit = 50) {
    const data = await adminFetch(
        `orders.json?status=any&limit=${Math.min(limit, 250)}&fields=${TRACKING_FIELDS}`
    );
    return new Map((data.orders || []).map(o => [String(o.id), trackingFromOrder(o)]));
}

/**
 * Tell Shopify a parcel has been delivered.
 *
 * Shopify has no delivered status on an order. shipment_status is driven by
 * posted fulfillment events — carrier-integrated labels post them, manual
 * fulfillment posts none, and the admin screen has no button for it. This
 * store fulfils by hand, so without this call nothing would ever report a
 * delivery and the whole returns window would have no start date.
 *
 * Throws Error('NO_FULFILLMENT') when the order has not been fulfilled yet:
 * an event has to attach to a shipment that exists.
 */
export async function markFulfillmentDelivered(orderId) {
    let data;
    try {
        data = await adminFetch(`orders/${orderId}.json?fields=id,fulfillments`);
    } catch (err) {
        // An order deleted in Shopify leaves its row behind in our table, so
        // the dashboard still offers a button for it. That is a stale record,
        // not an outage, and it should read as one.
        if (err.status === 404) throw new Error('ORDER_GONE');
        throw err;
    }
    const latest = latestFulfillment(data.order || {});
    if (!latest) throw new Error('NO_FULFILLMENT');

    await adminFetch(`orders/${orderId}/fulfillments/${latest.id}/events.json`, {
        method: 'POST',
        body: JSON.stringify({ event: { status: 'delivered' } }),
    });
    return { fulfillmentId: latest.id };
}

// Convert Shopify GID to numeric ID: "gid://shopify/ProductVariant/12345" → 12345
export function gidToNumeric(gid) {
    if (!gid) return null;
    const parts = gid.split('/');
    return parseInt(parts[parts.length - 1], 10);
}

/**
 * A product with all of its variants, used to find the size a customer wants
 * in exchange for the one they are sending back.
 */
export async function getProduct(productId) {
    const data = await adminFetch(`products/${productId}.json`);
    return data.product;
}

/**
 * The same garment in a different size.
 *
 * Resolved from the variant that was bought rather than from a product handle,
 * because the order stores variant ids and nothing else. Returns null when the
 * size does not exist or is out of stock, which the caller reports instead of
 * creating an order that cannot be fulfilled.
 */
// Size runs change when a product is edited, which is rare, and this sits
// behind a public endpoint — so cache it rather than asking Shopify on every
// page load of the returns form.
const sizeRunCache = new Map();
const SIZE_RUN_TTL_MS = 10 * 60 * 1000;

/**
 * The sizes this exact garment is actually sold in, and whether each is in
 * stock.
 *
 * The returns form used to offer a hardcoded XXS–XL run, because an order
 * stores variant ids and no product handle, so the browser cannot look the
 * product up. The server can: a variant knows its product, and the product
 * knows its variants.
 *
 * Constrained to the original variant's other options, so a customer
 * exchanging a black dress is offered the sizes that dress comes in rather
 * than every size across every colour.
 *
 * Returns null when the answer is not knowable — no size option on the
 * product, or Shopify unreachable — and callers fall back to the plain list
 * rather than showing an empty dropdown.
 */
export async function sizeOptionsForVariant(variantId) {
    const key = String(variantId);
    const hit = sizeRunCache.get(key);
    if (hit && Date.now() - hit.at < SIZE_RUN_TTL_MS) return hit.sizes;

    const original = await getVariant(variantId);
    if (!original?.product_id) return null;
    const product = await getProduct(original.product_id);

    const options = product?.options || [];
    const sizeIndex = options.findIndex((o) => String(o?.name).trim().toLowerCase() === 'size');
    if (sizeIndex < 0) return null;

    const sizeKey = `option${sizeIndex + 1}`;
    const otherKeys = ['option1', 'option2', 'option3'].filter((k) => k !== sizeKey);

    const sizes = [];
    for (const v of product.variants || []) {
        // Same garment, different size: every other option must match.
        const sameGarment = otherKeys.every((k) => (original[k] ?? null) === (v[k] ?? null));
        if (!sameGarment) continue;
        const value = v[sizeKey];
        if (!value || sizes.some((x) => x.size === value)) continue;
        sizes.push({
            size: String(value),
            // Same rule findSiblingVariant applies when the replacement is
            // actually raised, so the form cannot offer what that would refuse.
            available: v.inventory_policy === 'continue' || Number(v.inventory_quantity) > 0,
        });
    }

    const result = sizes.length ? sizes : null;
    sizeRunCache.set(key, { sizes: result, at: Date.now() });
    return result;
}

/**
 * What a line item needs to look like a line item: a title, a picture, and
 * the options as the shop names them.
 *
 * A replacement order was written with the title, the size, and nothing else.
 * No image, so the admin card, the dispatch email and the customer's own
 * order history all drew an empty grey box for the one order most likely to
 * worry them; and only the size, so a black dress exchanged for a smaller
 * black dress came back reading "XS" where the original read "S / Black".
 *
 * Takes the variant and product if the caller already has them — the size
 * exchange path has just fetched both — and looks them up otherwise, which
 * is the admin-names-a-variant path.
 *
 * Best-effort throughout: returns null rather than throwing, because none of
 * this is worth failing an exchange the customer has already been promised.
 */
export async function lineDetailsForVariant(variantId, known = {}) {
    try {
        const variant = known.variant || await getVariant(variantId);
        if (!variant?.product_id) return null;
        const product = known.product || await getProduct(variant.product_id);
        if (!product) return null;

        // option1..3 are positional; the product names them. Zipped here so
        // the stored options read the way the storefront does.
        const selectedOptions = (product.options || [])
            .map((o, i) => ({ name: o?.name, value: variant[`option${i + 1}`] }))
            .filter((o) => o.name && o.value);

        // A variant may carry its own image — the black colourway's own shot.
        // Falling back to the product's primary image is better than none.
        const image = (product.images || []).find((img) => img.id === variant.image_id)?.src
            || product.image?.src
            || null;

        return { title: product.title, image, selectedOptions };
    } catch (err) {
        console.error(`Line details failed for variant ${variantId}:`, err.message);
        return null;
    }
}

export async function findSiblingVariant(originalVariantId, wantedSize) {
    const original = await getVariant(originalVariantId);
    if (!original?.product_id) return { error: 'Could not find the original product.' };

    const product = await getProduct(original.product_id);
    const variants = product?.variants || [];

    const wanted = String(wantedSize).trim().toUpperCase();
    const match = variants.find((v) =>
        [v.option1, v.option2, v.option3]
            .filter(Boolean)
            .some((o) => String(o).trim().toUpperCase() === wanted)
    );

    if (!match) return { error: `${product?.title || 'This product'} is not available in ${wantedSize}.` };
    if (!sellable(match)) return { error: `${product?.title || 'This product'} is out of stock in ${wantedSize}.` };

    return { variant: match, product };
}

// inventory_quantity can be negative when oversold, so compare rather than
// trusting truthiness, and respect "continue selling" the way the shop does.
function sellable(variant) {
    return variant?.inventory_policy === 'continue' || Number(variant?.inventory_quantity) > 0;
}

/**
 * Admin GraphQL, with the same token retry as adminFetch. GraphQL reports
 * most failures as 200 with an `errors` array, so those throw too.
 */
async function adminGraphql(query, variables = {}, isRetry = false) {
    refuseShopify(query.match(/\{\s*(\w+)/)?.[1] || 'a query');
    const url = `https://${SHOPIFY_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await adminToken() },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(20000),
    });
    warnOnVersionMismatch(res, 'graphql.json');
    if (res.status === 401 && !isRetry && canMintTokens) {
        forgetAdminToken();
        return adminGraphql(query, variables, true);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.errors) {
        const err = new Error(`Shopify Admin GraphQL error ${res.status}: ${JSON.stringify(body?.errors || body).slice(0, 300)}`);
        err.status = res.status;
        err.codes = [].concat(body?.errors || []).map((e) => e?.extensions?.code).filter(Boolean);
        throw err;
    }
    return body.data;
}

const PRODUCT_FIELDS = `
    id handle title status totalInventory
    featuredMedia { preview { image { url } } }
    priceRangeV2 { minVariantPrice { amount } }
    compareAtPriceRange { minVariantCompareAtPrice { amount } }
`;

/** The flat shape the newsletter composer and its email both use. */
function emailProduct(p) {
    if (!p?.id) return null;
    const price = Number(p.priceRangeV2?.minVariantPrice?.amount || 0);
    const compareAt = Number(p.compareAtPriceRange?.minVariantCompareAtPrice?.amount || 0);
    return {
        id: p.id,
        handle: p.handle,
        title: p.title,
        active: p.status === 'ACTIVE',
        inStock: p.totalInventory == null ? true : Number(p.totalInventory) > 0,
        image: p.featuredMedia?.preview?.image?.url || null,
        price,
        // Only a real reduction. Shopify returns 0 when no compare-at price
        // is set, and a compare-at below the price is a data-entry slip.
        compareAt: compareAt > price ? compareAt : null,
    };
}

/** Products for the composer's picker, newest-edited first. */
export async function searchProducts(text = '') {
    // Shopify's search syntax; quotes and wildcards in the input are
    // dropped so a stray character cannot turn into a query operator.
    const term = String(text).replace(/["*:()\\]/g, ' ').trim().slice(0, 60);
    const query = ['status:active', term && `title:*${term}*`].filter(Boolean).join(' ');
    const data = await adminGraphql(
        `query($q: String) { products(first: 24, query: $q, sortKey: UPDATED_AT, reverse: true) {
            nodes { ${PRODUCT_FIELDS} } } }`,
        { q: query }
    );
    return (data?.products?.nodes || []).map(emailProduct).filter(Boolean);
}

/**
 * The products an email names, read fresh. Prices and pictures come from
 * Shopify at send time, never from what the browser saved, so a price
 * changed after the draft was written goes out as it is now.
 */
export async function productsByIds(ids) {
    const gids = [...new Set((ids || []).map(String).filter((id) => /^gid:\/\/shopify\/Product\/\d+$/.test(id)))];
    if (gids.length === 0) return new Map();
    const data = await adminGraphql(
        `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { ${PRODUCT_FIELDS} } } }`,
        { ids: gids }
    );
    return new Map((data?.nodes || []).map(emailProduct).filter(Boolean).map((p) => [p.id, p]));
}

/**
 * Every customer's email address with its marketing consent.
 *
 * All customers rather than only the subscribed ones, because a "no" in
 * Shopify has to win over a "yes" in our own table: someone who signed up
 * in the footer and later unsubscribed through a Shopify email is still
 * marked subscribed here.
 */
export async function listMarketingConsent() {
    const out = [];
    let after = null;
    for (let page = 0; page < 200; page++) {
        const data = await adminGraphql(
            `query($after: String) { customers(first: 250, after: $after) {
                nodes { defaultEmailAddress { emailAddress marketingState marketingUpdatedAt } }
                pageInfo { hasNextPage endCursor } } }`,
            { after }
        );
        for (const c of data?.customers?.nodes || []) {
            const e = c.defaultEmailAddress;
            if (e?.emailAddress) {
                out.push({
                    email: e.emailAddress.trim().toLowerCase(),
                    state: e.marketingState || 'NOT_SUBSCRIBED',
                    updatedAt: e.marketingUpdatedAt || null,
                });
            }
        }
        const info = data?.customers?.pageInfo;
        if (!info?.hasNextPage) return out;
        after = info.endCursor;
    }
    throw new Error('Shopify customer list did not end after 200 pages');
}

/** Shopify allows so much reading a second. Told to slow down, wait and ask again. */
async function patiently(query, variables) {
    for (let tries = 0; ; tries++) {
        try {
            return await adminGraphql(query, variables);
        } catch (err) {
            if (!err.codes?.includes('THROTTLED') || tries === 9) throw err;
            await new Promise((done) => { setTimeout(done, 2000); });
        }
    }
}

/**
 * Every customer with their saved addresses and newsletter answer, for
 * copying into our own database (services/customer-copy.js).
 *
 * hasAccount is false for people who only ordered as a guest or joined the
 * newsletter: Shopify keeps a customer for them too, with nothing to sign
 * in to.
 */
export async function readCustomers() {
    const FIELDS = 'id firstName lastName address1 address2 city province zip country phone';
    // An address id ends in a token that is different every time it is
    // written; only the part before it can be compared.
    const bareId = (id) => String(id || '').split('?')[0];
    const out = [];
    let after = null;
    do {
        const { customers: page } = await patiently(
            `query($after: String) { customers(first: 20, after: $after) {
                pageInfo { hasNextPage endCursor }
                nodes {
                    id firstName lastName state createdAt
                    defaultPhoneNumber { phoneNumber }
                    defaultEmailAddress { emailAddress marketingState marketingUpdatedAt }
                    defaultAddress { id }
                    addressesV2(first: 20) { pageInfo { hasNextPage endCursor } nodes { ${FIELDS} } }
                }
            } }`, { after }
        );
        for (const c of page.nodes) {
            const addresses = [...c.addressesV2.nodes];
            let more = c.addressesV2.pageInfo;
            while (more.hasNextPage) {
                const { customer } = await patiently(
                    `query($id: ID!, $after: String) { customer(id: $id) {
                        addressesV2(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${FIELDS} } }
                    } }`, { id: c.id, after: more.endCursor }
                );
                addresses.push(...customer.addressesV2.nodes);
                more = customer.addressesV2.pageInfo;
            }
            const e = c.defaultEmailAddress;
            out.push({
                email: (e?.emailAddress || '').trim().toLowerCase(),
                firstName: c.firstName || '', lastName: c.lastName || '',
                phone: c.defaultPhoneNumber?.phoneNumber || '',
                createdAt: c.createdAt,
                hasAccount: c.state === 'ENABLED',
                addresses: addresses.map((a) => ({ ...a, id: bareId(a.id) })),
                defaultId: bareId(c.defaultAddress?.id) || null,
                consent: { state: e?.marketingState || 'NOT_SUBSCRIBED', updatedAt: e?.marketingUpdatedAt || null },
            });
        }
        after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
    return out;
}

/**
 * The whole catalogue, for copying into our own database.
 *
 * Every list inside a product is checked for a next page and refuses rather
 * than carrying on: a copy that quietly left out the last few sizes would
 * look finished.
 */
export async function readCatalogue() {
    const whole = (list, what) => {
        if (list.pageInfo.hasNextPage) throw new Error(`Shopify has more ${what} than one read returns`);
        return list.nodes;
    };

    const products = [];
    let after = null;
    do {
        const { products: page } = await adminGraphql(
            `query($after: String) { products(first: 3, after: $after, sortKey: CREATED_AT) {
                pageInfo { hasNextPage endCursor }
                nodes {
                    id handle title descriptionHtml vendor productType tags status createdAt
                    seo { title description }
                    metafields(first: 30, namespace: "custom") { pageInfo { hasNextPage } nodes { key value } }
                    variants(first: 60) { pageInfo { hasNextPage } nodes {
                        id sku price compareAtPrice inventoryQuantity inventoryPolicy
                        selectedOptions { name value }
                    } }
                    media(first: 40) { pageInfo { hasNextPage } nodes {
                        id alt ... on MediaImage { image { url width height } }
                    } }
                } } }`,
            { after }
        );
        for (const p of page.nodes) {
            products.push({
                ...p,
                metafields: whole(p.metafields, `details on ${p.title}`),
                variants: whole(p.variants, `sizes on ${p.title}`),
                media: whole(p.media, `photos on ${p.title}`),
            });
        }
        after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);

    // MANUAL is the order the shop has always asked for, and it is not the
    // same as a collection's own default, which may be by best selling.
    const data = await adminGraphql(`{ collections(first: 25) {
        pageInfo { hasNextPage }
        nodes { id handle title descriptionHtml products(first: 250, sortKey: MANUAL) { pageInfo { hasNextPage } nodes { id } } }
    } }`);
    const collections = whole(data.collections, 'collections').map((c) => ({
        ...c, productIds: whole(c.products, `products in ${c.title}`).map((p) => p.id),
    }));
    return { products, collections };
}

/* ── Keeping Shopify's stock and prices in step with ours; see services/stock-switch.js ── */

/** What this app may do in the store, as Shopify names it. */
export async function grantedScopes() {
    const data = await adminGraphql('{ currentAppInstallation { accessScopes { handle } } }');
    return data.currentAppInstallation.accessScopes.map((s) => s.handle);
}

/** The number on the newest order in Shopify, or 0. */
export async function latestOrderNumber() {
    const { orders } = await adminFetch('orders.json?status=any&limit=1&fields=order_number');
    return Number(orders?.[0]?.order_number) || 0;
}

/** Stock and price of every size, by Shopify's id. Straight from Shopify, never cached. */
export async function readStock() {
    const all = new Map();
    let after = null;
    do {
        const { productVariants: page } = await adminGraphql(
            `query($after: String) { productVariants(first: 50, after: $after) {
                pageInfo { hasNextPage endCursor }
                nodes { id price compareAtPrice inventoryQuantity inventoryPolicy product { id }
                    inventoryItem { id tracked inventoryLevels(first: 1) { nodes {
                        location { id } quantities(names: ["available"]) { quantity } } } } }
            } }`,
            { after }
        );
        for (const v of page.nodes) {
            const level = v.inventoryItem.inventoryLevels.nodes[0];
            all.set(v.id, {
                id: v.id,
                productId: v.product.id,
                price: v.price,
                compareAt: v.compareAtPrice,
                stock: Number(v.inventoryQuantity) || 0,
                oversell: v.inventoryPolicy === 'CONTINUE',
                tracked: v.inventoryItem.tracked,
                itemId: v.inventoryItem.id,
                locationId: level?.location.id || null,
                here: level?.quantities[0]?.quantity ?? 0,
            });
        }
        after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
    return all;
}

const refusals = (errors) => {
    if (errors?.length) throw new Error(`Shopify refused the change: ${errors.map((e) => e.message).join('; ')}`);
};

/**
 * Set stock numbers. `size` is an entry from readStock; Shopify refuses the
 * lot if any number has moved since it was read, so nothing is overwritten
 * unseen.
 *
 * @param {Array<{size: object, stock: number}>} changes
 */
export async function setStock(changes) {
    for (let i = 0; i < changes.length; i += 100) {
        const data = await adminGraphql(
            `mutation($input: InventorySetQuantitiesInput!, $key: String!) {
                inventorySetQuantities(input: $input) @idempotent(key: $key) { userErrors { message } } }`,
            {
                key: crypto.randomUUID(),
                input: {
                    name: 'available',
                    reason: 'correction',
                    quantities: changes.slice(i, i + 100).map(({ size, stock }) => ({
                        inventoryItemId: size.itemId,
                        locationId: size.locationId,
                        // The total is over every location; the change goes on the first.
                        quantity: size.here + (stock - size.stock),
                        changeFromQuantity: size.here,
                    })),
                },
            }
        );
        refusals(data.inventorySetQuantities.userErrors);
    }
}

/** Set prices, in rupees. @param {Array<{size: object, price: string, compareAt: string|null}>} changes */
export async function setPrices(changes) {
    for (const productId of new Set(changes.map((c) => c.size.productId))) {
        const data = await adminGraphql(
            `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
                productVariantsBulkUpdate(productId: $productId, variants: $variants) { userErrors { message } } }`,
            {
                productId,
                variants: changes.filter((c) => c.size.productId === productId)
                    .map(({ size, price, compareAt }) => ({ id: size.id, price, compareAtPrice: compareAt })),
            }
        );
        refusals(data.productVariantsBulkUpdate.userErrors);
    }
}
