/**
 * What an order's figures are made of, in one place.
 *
 * SHIPPING_COST_RUPEES is what a customer is charged for delivery. The
 * storefront's copy is src/data/delivery.js and must agree: checkout refuses
 * to open the payment window when the two totals differ.
 *
 * It is the price today, not the price an order paid. Each order records its
 * own shipping_paise, because a parcel sent at 200 must not read 350 in the
 * emails that follow a price change.
 */
export const SHIPPING_COST_RUPEES = { standard: 0, priority: 350 };

const parse = (json) => { try { return JSON.parse(json || '[]'); } catch { return []; } };

export const itemsPaiseOf = (lines) => (lines || []).reduce(
    (sum, l) => sum + Math.round(Number(l.price) * 100) * (l.quantity || 1), 0
);

/** Items, discount and shipping, in paise. Needs a full order row (SELECT *). */
export function orderMoney(order) {
    const itemsPaise = itemsPaiseOf(parse(order.items));
    const discountPaise = Number(order.discount_paise || 0);
    // Orders from before shipping_paise was kept: whatever the total holds
    // beyond the items.
    const shippingPaise = order.shipping_paise != null
        ? Number(order.shipping_paise)
        : Math.max(0, (Number(order.total_amount) || 0) - itemsPaise + discountPaise);
    return { itemsPaise, discountPaise, shippingPaise };
}

/**
 * What the customer paid for one line, after its share of the discount.
 *
 * A return refunds this. Refunding the shelf price would hand back more than
 * the piece cost them, and on an order of two would turn a code into cash.
 * The share is rounded up, so the parts can never add up to more than the
 * whole.
 */
export function paidForLine(order, line) {
    const value = Math.round(Number(line?.price) * (line?.quantity || 1) * 100);
    if (!Number.isFinite(value) || value <= 0) return null;
    const { itemsPaise, discountPaise } = orderMoney(order);
    if (!discountPaise || !itemsPaise) return value;
    return Math.max(0, value - Math.ceil((discountPaise * value) / itemsPaise));
}
