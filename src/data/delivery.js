// Delivery options — the single source of truth for what the storefront tells
// customers about shipping speed and cost.
//
// Six places used to state this independently (checkout options, the checkout
// footnote, the checkout header's date estimate, the product page accordion,
// the shipping policy page, and the meta description) and no two agreed: three
// different free-shipping thresholds that no code implemented, and a hardcoded
// 7-14 day estimate shown even when the customer paid for 3-5 day priority.
//
// Anything customer-facing about delivery reads from here.
// `priceRupees` must match SHIPPING_COST_RUPEES in server/services/order-money.js —
// that constant is what the customer is actually charged.

export const DELIVERY_OPTIONS = {
    standard: {
        key: 'standard',
        label: 'STANDARD',
        minDays: 7,
        maxDays: 14,
        priceRupees: 0,
        priceLabel: 'FREE',
    },
    priority: {
        key: 'priority',
        label: 'PRIORITY',
        minDays: 3,
        maxDays: 5,
        priceRupees: 350,
        priceLabel: 'RS. 350',
    },
};

/** Ordered for display: cheapest/slowest first. */
export const DELIVERY_LIST = [DELIVERY_OPTIONS.standard, DELIVERY_OPTIONS.priority];

/** Resolve a method key to its option, falling back to standard. */
export function getDeliveryOption(method) {
    return DELIVERY_OPTIONS[method] || DELIVERY_OPTIONS.standard;
}

/** Monday to Friday, matching deliveryByDate in server/services/email.js. */
function addBusinessDays(from, days) {
    const d = new Date(from);
    for (let left = days; left > 0;) {
        d.setDate(d.getDate() + 1);
        if (d.getDay() !== 0 && d.getDay() !== 6) left -= 1;
    }
    return d;
}

const fmt = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }).toUpperCase();

/** "JAN 5", for the date chosen when the order was sent, kept as "2027-01-05". */
export const deliveryDay = (day) => fmt(new Date(`${day}T12:00:00`));

/** "JAN 1 - JAN 12", the window counted from `from` in the business days it is sold in. */
export function deliveryDates(option, from = new Date()) {
    return `${fmt(addBusinessDays(from, option.minDays))} - ${fmt(addBusinessDays(from, option.maxDays))}`;
}

/** Human-readable window, e.g. "7-14 business days". */
export function deliveryWindow(option) {
    return `${option.minDays}-${option.maxDays} business days`;
}
