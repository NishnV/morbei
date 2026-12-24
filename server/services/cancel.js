import { cancelOrder, getOrderTracking } from './shopify-admin.js';
import { refundPayment, fetchOrderPayments } from './razorpay.js';
import { sendOrderCancellation, sendRefundFailureAlert } from './email.js';
import { notifySlackError } from './slack.js';
import { recipientFor } from './recipient.js';
import { syncSoon, forgetServed } from './catalogue.js';
import { lockMode, ownStock, putBackOrder } from './stock.js';
import { tellShopify } from './shopify-mirror.js';
import { get, run, withTransaction } from '../db/pg.js';

/**
 * Cancelling an order before it ships: the money goes back, the pieces go
 * back on sale and the customer is told. Used by the customer's own CANCEL
 * and by the dashboard's.
 */

// How long a cancellation claim may sit before another attempt may take it.
// Covers a slow Razorpay call without blocking the customer for long if the
// process died holding it.
const CANCEL_CLAIM_STALE_MINUTES = 10;

// Find the captured payment for an order. Paid orders record the id directly;
// orders still 'pending' (verify never completed) may still have a captured
// payment on the Razorpay order — look it up so money is never left behind.
//
// Throws when Razorpay cannot be asked. That used to be reported as "no
// payment", so an outage cancelled the order, kept the money, and emailed
// the customer that nothing had been charged.
async function findCapturedPayment(order) {
    if (order.razorpay_payment_id) {
        return { id: order.razorpay_payment_id };
    }
    if (!order.razorpay_order_id) return null;
    try {
        const payments = await fetchOrderPayments(order.razorpay_order_id);
        return payments.find(p => p.status === 'captured' || p.status === 'refunded') || null;
    } catch (err) {
        console.error('findCapturedPayment failed:', err.message);
        notifySlackError('findCapturedPayment failed', err).catch(() => {});
        throw Object.assign(new Error('PAYMENT_LOOKUP_FAILED'), { cause: err });
    }
}

const answer = (status, body) => ({ status, body });

/**
 * @param {object} order a full row (SELECT *)
 * @returns {Promise<{status: number, body: object}>} what to answer whoever asked
 */
export async function cancelAndRefund(order) {
    if (order.status === 'cancelled') return answer(400, { error: 'Order already cancelled' });
    // A replacement costs nothing, and carries the payment of the order it
    // replaces. Cancelling one asked Razorpay to refund zero against that
    // payment, and would have told a customer who had paid, and sent the
    // piece back, that nothing was charged. What they want instead is a
    // refund on the return, which is a person's decision.
    if (order.replacement_for_order_id) {
        return answer(409, {
            error: 'This is a free replacement, so it cannot be cancelled here. Please contact us and we will sort it out.',
        });
    }
    if (order.status === 'processing') {
        return answer(409, { error: 'Order is being processed, please try again shortly' });
    }

    // Once shipped it can't be cancelled — the customer must request a
    // return instead.
    let shipped = Boolean(order.shipped_at || order.delivered_at);
    if (!shipped && order.shopify_order_id && !(await ownStock())) {
        const tracking = await getOrderTracking(order.shopify_order_id);
        shipped = ['fulfilled', 'partial'].includes(tracking?.fulfillmentStatus);
    }
    if (shipped) return answer(409, { error: 'Order has already shipped. Please request a return instead.' });

    // Atomically claim the cancellation so a double-click or a concurrent
    // call can't refund twice — in a column of its own, not by moving the
    // status to 'cancelling'. That value was accepted by no transition and
    // swept by nothing, so a deploy or a crash anywhere between here and
    // the final update stranded the order permanently: the reconciler only
    // looks at 'pending' and 'processing', the webhook only at 'pending',
    // and the customer's retry met a 409 forever. Worse, if the Razorpay
    // refund had already succeeded there was no local record of it. A
    // stale claim is now released by age.
    //
    // Taken under the shop-mode lock: stock cannot move between Shopify and
    // here while a cancellation is under way, so whoever had the piece at
    // this moment is who gets it back.
    const { claim, inCharge } = await withTransaction(async (db) => ({
        inCharge: await lockMode(db),
        claim: await db.query(
            `UPDATE orders SET cancel_claimed_at = now()
              WHERE id = $1 AND status IN ('pending', 'paid') AND shipped_at IS NULL
                AND (cancel_claimed_at IS NULL
                     OR cancel_claimed_at < now() - make_interval(mins => $2::int))
              RETURNING *`,
            [order.id, CANCEL_CLAIM_STALE_MINUTES]
        ),
    }));
    if (claim.rowCount === 0) {
        return answer(409, { error: 'Order cannot be cancelled in its current state' });
    }
    // As it is now: it may have been paid for since the caller read it.
    order = claim.rows[0];

    // Refund whatever was actually captured (paid orders, or pending orders
    // whose payment went through but never got verified).
    let payment;
    try {
        payment = await findCapturedPayment(order);
    } catch {
        await run('UPDATE orders SET cancel_claimed_at = NULL WHERE id = $1', [order.id]);
        return answer(503, {
            error: 'We could not check your payment just now, so nothing was cancelled. Please try again in a few minutes.',
        });
    }
    // Already set when an earlier attempt sent the money back and then died.
    let refundId = order.refund_id;
    let refundedPaise = refundId ? Number(order.total_amount) : 0;

    if (payment && !refundId) {
        try {
            const refund = await refundPayment(payment.id, Number(order.total_amount));
            refundId = refund.id;
            refundedPaise = Number(order.total_amount);
            // Write it down before doing anything else. What follows
            // below, a crash, or a deploy must never be able to lose the
            // only record that this customer's money went back.
            await run('UPDATE orders SET refund_id = $1 WHERE id = $2', [refundId, order.id])
                .catch((e) => console.error(`Could not persist refund id for order ${order.id}:`, e.message));
        } catch (err) {
            // Money is still with us — revert the claim so it can be retried,
            // and alert the owner to refund manually.
            console.error(`Refund failed for order ${order.id}:`, err.message);
            await run(`UPDATE orders SET cancel_claimed_at = NULL WHERE id = $1`, [order.id]);
            // Alert on BOTH channels. This is the one failure where the
            // customer has been told "our team has been notified" — if the
            // only notification is an email and SMTP is having a bad day,
            // that sentence is a lie and someone is owed money nobody knows
            // about. Slack carries the Razorpay code so the cause is visible
            // without opening the dashboard: an unfunded account and a
            // payment that doesn't exist need completely different fixes.
            notifySlackError(
                `REFUND FAILED for order ${order.id} — ₹${Number(order.total_amount) / 100} is still owed to the customer`
                + (err.code ? ` [${err.code}${err.reason && err.reason !== 'NA' ? `/${err.reason}` : ''}]` : ''),
                err
            ).catch(() => {});
            sendRefundFailureAlert({
                orderId: order.id,
                orderNumber: order.shopify_order_number,
                paymentId: payment.id,
                amountPaise: Number(order.total_amount),
                errorMessage: err.message,
            }).catch(() => { });
            return answer(502, { error: 'Could not process refund. Our team has been notified — please contact support.' });
        }
    }

    // Cancel the Shopify order so it never gets packed/shipped, and its
    // pieces go back on sale. Best-effort: the money (the critical part) is
    // already refunded above.
    const ours = inCharge || !order.shopify_order_id;
    if (!ours) {
        try { await cancelOrder(order.shopify_order_id); }
        catch (err) {
            console.error(`Shopify cancel failed for order ${order.id}:`, err.message);
            notifySlackError(`Shopify cancel failed for order ${order.id}`, err).catch(() => {});
        }
    }

    // COALESCE so a refund id already persisted above survives, and the
    // claim is released in the same statement that settles the status. Our
    // own pieces go back in the same transaction, so they cannot go back twice.
    const back = await withTransaction(async (db) => {
        const settled = await db.query(
            `UPDATE orders SET status = 'cancelled', refund_id = COALESCE($1, refund_id),
                    cancel_claimed_at = NULL
              WHERE id = $2 AND status <> 'cancelled'`,
            [refundId, order.id]
        );
        return ours && settled.rowCount ? putBackOrder(db, order) : [];
    });
    forgetServed();
    syncSoon();
    tellShopify(back);

    // The order's own address when it has been corrected, like every
    // other notice about it.
    const user = recipientFor(
        await get('SELECT * FROM users WHERE id = $1', [order.user_id]).catch(() => null),
        order
    );
    if (user) {
        sendOrderCancellation({ order, user, refundAmountPaise: refundedPaise, refundId })
            .catch(err => {
                console.error('Cancellation email failed:', err.message);
                notifySlackError('cancellation email failed', err).catch(() => {});
            });
    }

    return answer(200, {
        success: true,
        message: refundedPaise > 0 ? 'Order cancelled and refund initiated' : 'Order cancelled',
        refunded: refundedPaise > 0,
        refundAmount: refundedPaise / 100,
    });
}
