import { createDraftOrder, completeDraftOrder, getOrder, gidToNumeric } from './shopify-admin.js';
import { sendOrderConfirmation, sendFulfillmentFailureAlert } from './email.js';
import { notifySlackError, notifySlackOrder } from './slack.js';
import { get, run } from '../db/pg.js';
import { orderMoney, SHIPPING_COST_RUPEES } from './order-money.js';
import { rememberOrderAddress } from './address-book.js';
import { syncSoon } from './catalogue.js';

/**
 * The new order, asked for up to three times. Its number is on every email
 * and page from here on and nothing fills it in later, so one dropped
 * request should not cost the customer their order number for good.
 */
async function readNewOrder(shopifyOrderId) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await getOrder(shopifyOrderId);
        } catch (err) {
            if (attempt === 3) throw err;
            await new Promise((r) => setTimeout(r, attempt * 700));
        }
    }
}


/**
 * Fulfill a paid order: create + complete the Shopify order, mark paid, email.
 * Idempotent — claims the order atomically so /verify and the webhook can
 * both call this without creating duplicate Shopify orders.
 */
export async function fulfillPaidOrder(order, razorpayPaymentId) {
    const claimed = await run(
        `UPDATE orders SET status = 'processing', razorpay_payment_id = $1, claimed_at = now()
         WHERE id = $2 AND status = 'pending'`,
        [razorpayPaymentId, order.id]
    );
    if (claimed.rowCount === 0) {
        // The other caller may have finished after our stale read — refetch
        const fresh = await get('SELECT shopify_order_id, shopify_order_number FROM orders WHERE id = $1', [order.id]);
        return {
            alreadyProcessed: true,
            shopifyOrderId: fresh?.shopify_order_id || order.shopify_order_id,
            orderNumber: fresh?.shopify_order_number || null,
        };
    }

    try {
        const cartLines = JSON.parse(order.items);
        const shippingAddress = JSON.parse(order.shipping_address);
        const user = await get('SELECT * FROM users WHERE id = $1', [order.user_id]);

        const shopifyLineItems = cartLines.map(l => ({
            variant_id: gidToNumeric(l.variantId),
            quantity: l.quantity,
        }));

        // city is now collected and validated at checkout — it must never fall
        // back to the state again, which put the state name on every label.
        const shopifyAddr = {
            first_name: shippingAddress.firstName || user.first_name,
            last_name: shippingAddress.lastName || user.last_name,
            address1: shippingAddress.address,
            city: shippingAddress.city,
            province: shippingAddress.state,
            zip: shippingAddress.zip,
            country: shippingAddress.country || 'India',
            phone: shippingAddress.phone || user.phone,
        };

        // Record what the customer actually paid for delivery on the Shopify
        // order, so its total matches the Razorpay capture. Free standard
        // shipping still sends a ₹0 line — an explicit "Standard, free" reads
        // better on the order than no shipping line at all.
        const shippingMethodKey = order.shipping_method === 'priority' ? 'priority' : 'standard';
        const { shippingPaise, discountPaise } = orderMoney(order);
        // What this order was charged, not today's price: one paid for
        // before a price change is still fulfilled after it. A test order
        // from before shipping_paise paid a rupee, which says nothing.
        const shippingRupees = order.is_test && order.shipping_paise == null
            ? SHIPPING_COST_RUPEES[shippingMethodKey] : shippingPaise / 100;

        const draft = await createDraftOrder({
            lineItems: shopifyLineItems,
            shippingAddress: shopifyAddr,
            note: order.is_test
                ? `TEST ORDER — charged ₹1. Razorpay Payment: ${razorpayPaymentId}`
                : `Razorpay Payment: ${razorpayPaymentId}`,
            ...(order.is_test ? { tags: 'test-order' } : {}),
            shippingLine: {
                title: shippingMethodKey === 'priority' ? 'Priority' : 'Standard',
                price: shippingRupees.toFixed(2),
            },
            // The code is ours and Shopify knows nothing of it. The order it
            // records has to total what was captured all the same.
            ...(discountPaise > 0 ? {
                appliedDiscount: {
                    title: order.discount_code,
                    description: `Discount code ${order.discount_code}`,
                    value_type: 'fixed_amount',
                    value: (discountPaise / 100).toFixed(2),
                    amount: (discountPaise / 100).toFixed(2),
                },
            } : {}),
        });
        const completed = await completeDraftOrder(draft.draft_order.id);
        const shopifyOrderId = completed.draft_order.order_id;

        // The draft carries no email so that completing it gives Shopify
        // nobody to send its own confirmation to. The customer is attached
        // later, by the hourly sweep, and deliberately NOT here.
        //
        // Setting it here was a race, not a suppression. Shopify decides
        // whether to send shortly after the order is created, and the event
        // timelines show both outcomes: on #1017 the update landed a second
        // late and no mail went out, on #1018 it landed in the same second and
        // Shopify sent a duplicate confirmation. Nothing in our code reads the
        // email off the Shopify order — every lookup joins our own users table
        // — so there is no reason to be quick about it.

        // Shopify's sequential order number is the customer-facing one; if the
        // lookup fails, the emails leave the number out rather than block
        let shopifyOrderNumber = null;
        try {
            const orderData = await readNewOrder(shopifyOrderId);
            shopifyOrderNumber = orderData?.order?.order_number ?? null;

            // The Shopify order is marked fully paid regardless of its total, so
            // any divergence from what Razorpay actually captured is invisible
            // until the books are reconciled by hand. The usual cause is tax
            // configured on the store being added on top of our MRP-inclusive
            // prices. Alert rather than fail — the customer has already paid.
            const shopifyTotalPaise = Math.round(parseFloat(orderData?.order?.total_price || '0') * 100);
            const capturedPaise = Number(order.total_amount);
            // A test order is a deliberate mismatch — it carries the real
            // Shopify total and a ₹1 capture — so comparing them would page
            // someone every single time one is placed.
            if (!order.is_test && shopifyTotalPaise && shopifyTotalPaise !== capturedPaise) {
                const msg = `Order ${order.id} (Shopify #${shopifyOrderNumber}): captured ₹${capturedPaise / 100} `
                    + `but Shopify order total is ₹${shopifyTotalPaise / 100}. Check tax settings and shipping lines.`;
                console.error(msg);
                notifySlackError('Order total mismatch', new Error(msg)).catch(() => {});
            }
        } catch (numErr) {
            console.error('Could not fetch Shopify order number:', numErr.message);
        }

        await run(`UPDATE orders SET shopify_order_id = $1, shopify_order_number = $2, status = 'paid' WHERE id = $3`,
            [String(shopifyOrderId), shopifyOrderNumber, order.id]);

        const updatedOrder = await get('SELECT * FROM orders WHERE id = $1', [order.id]);

        // Independent of the emails below, and first: this is the message that
        // has to arrive. An order the store never hears about cannot be packed,
        // and email has already failed that job once.
        notifySlackOrder({
            isTest: order.is_test,
            orderNumber: shopifyOrderNumber || order.id,
            totalPaise: order.total_amount,
            discount: discountPaise > 0 ? `${order.discount_code}, ₹${discountPaise / 100} off` : null,
            customerName: `${shippingAddress.firstName || user.first_name} ${shippingAddress.lastName || user.last_name}`,
            email: user.email,
            phone: shippingAddress.phone || user.phone,
            items: cartLines.map((l) => {
                const options = (l.selectedOptions || [])
                    .map((o) => o.value)
                    .filter((v) => v && v.toLowerCase() !== 'default title')
                    .join(' / ');
                return `${l.title}${options ? ` (${options})` : ''} \u00d7 ${l.quantity}`;
            }),
            address: [shippingAddress.address, shippingAddress.city, shippingAddress.state, shippingAddress.zip]
                .filter(Boolean).join(', '),
        }).catch((err) => console.error('Slack order notification failed:', err.message));
        syncSoon(); // the shop shows our copy of the stock, which just went down
        // A convenience for next time, so it can never hold up this order.
        rememberOrderAddress(order, user, shippingAddress)
            .catch((err) => console.error('Could not save the order address:', err.message));
        sendOrderConfirmation({
            order: updatedOrder,
            user,
            cartLines,
            shippingAddress,
            shopifyOrderId,
        }).catch(emailErr => {
            // Alert, don't just log. This is the one email a paying customer
            // expects, and losing it silently looks identical to a working
            // store right up until someone asks where their confirmation is.
            console.error('Order email error (non-blocking):', emailErr.message);
            notifySlackError(`order confirmation email failed (order ${order.id})`, emailErr).catch(() => {});
        });

        return { alreadyProcessed: false, shopifyOrderId, orderNumber: shopifyOrderNumber };
    } catch (err) {
        // Payment is captured but Shopify order creation failed — flag for manual follow-up,
        // and let the webhook retry by not leaving it stuck in 'processing'.
        await run(`UPDATE orders SET status = 'pending' WHERE id = $1 AND status = 'processing'`, [order.id]);
        const owner = await get('SELECT email FROM users WHERE id = $1', [order.user_id]).catch(() => null);
        sendFulfillmentFailureAlert({
            orderId: order.id,
            razorpayPaymentId,
            userEmail: owner?.email || 'unknown',
            amountPaise: order.total_amount,
            errorMessage: err.message,
        }).catch(alertErr => console.error('Fulfillment alert email failed:', alertErr.message));

        // Unconditionally, not only when the email fails: this is money taken
        // for an order that does not exist in Shopify, and it must not be
        // reportable solely through the channel most likely to be broken.
        notifySlackError(
            `FULFILMENT FAILED after payment \u2014 order ${order.id}, Razorpay ${razorpayPaymentId}, `
            + `\u20b9${Number(order.total_amount) / 100}. Shopify order was NOT created.`,
            err
        ).catch(() => {});
        throw err;
    }
}
