/**
 * One definition of how far an order has got, shared by every page that
 * shows it.
 *
 * Three pages used to each decide for themselves, and they disagreed: the
 * order tracker read the shipment status, the profile printed Shopify's raw
 * `UNFULFILLED` at the customer, and the track-order page announced a merely
 * fulfilled order as DELIVERED.
 *
 * Shopify splits the answer across two fields and both are needed:
 * `fulfillmentStatus` says the parcel left (null | 'partial' | 'fulfilled'),
 * while delivery lives on `shipmentStatus`, which exists only once a
 * fulfillment event has been posted for it.
 */

export const FULFILLMENT_STEPS = ['ORDER PLACED', 'PACKED', 'SHIPPED', 'OUT FOR DELIVERY', 'DELIVERED'];

// What to call the order when it is sitting at each of those steps. "ORDER
// PLACED" is a milestone; "PROCESSING" is the state of being at it.
const STATUS_LABELS = ['PROCESSING', 'PACKED', 'SHIPPED', 'OUT FOR DELIVERY', 'DELIVERED'];

/** How many of FULFILLMENT_STEPS are complete, 0–4. */
export function getStatusIndex(order) {
    if (!order) return 0;

    // Our own record of the delivery outranks Shopify's: it is what the
    // returns window is measured from, and it survives a tracking outage.
    if (order.deliveredAt) return 4;

    const shipment = (order.shipmentStatus || '').toLowerCase();
    if (shipment === 'delivered') return 4;
    if (shipment === 'out_for_delivery' || shipment === 'attempted_delivery') return 3;
    if (shipment === 'in_transit' || shipment === 'confirmed' || shipment === 'picked_up') return 2;

    // Fulfilled in Shopify but no shipment event yet. The parcel has left,
    // which is SHIPPED and no further — Shopify has no delivered status of
    // its own, so going beyond this would be guessing on the customer's behalf.
    if (order.fulfillmentStatus === 'fulfilled') return 2;
    if (order.fulfillmentStatus === 'partial') return 1;
    return 0;
}

/** A word for the customer. Never Shopify's vocabulary. */
export function getStatusLabel(order) {
    if (order?.status === 'cancelled') return 'CANCELLED';
    return STATUS_LABELS[getStatusIndex(order)];
}

/**
 * Whether a return or exchange can be started from this order.
 *
 * Gated on delivery, because the seven-day window is counted from delivery
 * and a parcel still in transit is not something anyone can send back. This
 * once allowed it from SHIPPED, on the grounds that a hand-fulfilled order
 * might never be marked delivered and the customer would be stranded — but
 * the admin dashboard now has a MARK DELIVERED action, so that is an
 * operational step rather than a gap in what the system can know.
 *
 * The consequence is worth stating plainly: an order that is never marked
 * delivered can never be returned from the site.
 */
export function canReturn(order) {
    return order?.status !== 'cancelled' && getStatusIndex(order) === 4;
}

/**
 * How long is left to start a return, counted the way the server counts it.
 *
 * Must stay equal to RETURN_WINDOW_DAYS in server/routes/returns.js, which is
 * the only one that decides anything: this governs what the button looks
 * like, that governs whether the request is accepted. If the two drift, a
 * customer is offered a return the server then refuses — which is how this
 * read before the window was shown at all.
 */
export const RETURN_WINDOW_DAYS = 7;

/**
 * @returns {{delivered: boolean, open: boolean, daysLeft: number|null,
 *            closesOn: Date|null}}
 *
 * `open` is false for an order that was never marked delivered, because the
 * clock has not started — not because it has run out. The two look the same
 * from a boolean and read very differently to a customer, so the caller is
 * given `delivered` to tell them apart.
 */
export function returnWindow(order) {
    const stamp = order?.deliveredAt;
    if (!stamp) return { delivered: false, open: false, daysLeft: null, closesOn: null };

    const deliveredAt = new Date(stamp);
    if (Number.isNaN(deliveredAt.getTime())) {
        return { delivered: false, open: false, daysLeft: null, closesOn: null };
    }

    // floor, matching the server, so a return started 7.9 days after delivery
    // is "7 days" to both of us rather than 7 here and 8 there.
    const elapsed = Math.floor((Date.now() - deliveredAt.getTime()) / 86400000);
    const closesOn = new Date(deliveredAt.getTime() + RETURN_WINDOW_DAYS * 86400000);

    return {
        delivered: true,
        open: elapsed <= RETURN_WINDOW_DAYS,
        daysLeft: Math.max(0, RETURN_WINDOW_DAYS - elapsed),
        closesOn,
    };
}
