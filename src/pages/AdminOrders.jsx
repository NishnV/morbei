import React, { useState, useEffect, useCallback } from 'react';
import { adminAPI } from '../lib/api';
import { getStatusLabel } from '../utils/orderStatus';
import { shopifyImage } from '../utils/shopifyImage';

/**
 * The order list: ship, mark delivered, cancel.
 *
 * Nothing reports a delivery by itself. This store ships by hand, so without
 * this screen the customer's tracker would stop at SHIPPED forever and the
 * seven-day returns window would have no date to count from.
 */

const rs = (paise) => (paise == null ? '—' : `RS. ${Math.round(paise / 100).toLocaleString('en-IN')}`);

const date = (iso) =>
    iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '—';

/** The day this many days from now, in India, as a date box wants it. */
const isoDay = (ahead) => new Date(Date.now() + ahead * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

/** Made, not shipped, and still there to ship. */
const canShip = (o) => o.made && !o.deliveredAt && !o.shopifyOrderMissing && o.fulfillmentStatus !== 'fulfilled';

// Test orders have a tab of their own, so that the rest is only ever customers.
const FILTERS = [
    ['ALL', () => true],
    ['TO SHIP', canShip],
    ['ON THE WAY', (o) => o.status !== 'cancelled' && !o.deliveredAt && o.fulfillmentStatus === 'fulfilled'],
    ['DELIVERED', (o) => o.status !== 'cancelled' && Boolean(o.deliveredAt)],
    ['CANCELLED', (o) => o.status === 'cancelled'],
];

const AdminOrders = ({ token }) => {
    const [filter, setFilter] = useState('ALL');
    const [orders, setOrders] = useState(null);
    const [error, setError] = useState('');
    const [busyId, setBusyId] = useState(null);
    // Carrier and tracking for fulfilling without leaving this screen.
    const [carriers, setCarriers] = useState({});
    const [awbs, setAwbs] = useState({});
    const [links, setLinks] = useState({});
    const [etas, setEtas] = useState({});
    const [note, setNote] = useState('');
    // The order whose email is being corrected, and the box's contents.
    const [editingEmail, setEditingEmail] = useState(null);
    const [emailDraft, setEmailDraft] = useState('');

    const load = useCallback(async () => {
        setError('');
        try {
            const data = await adminAPI.orders(token);
            setOrders(data.orders);
        } catch (err) {
            setError(err.message);
        }
    }, [token]);

    useEffect(() => { load(); }, [load]);

    /**
     * Both buttons below exist to tell a customer something. Pressing one for
     * an address with no mail server behind it does the opposite: the order
     * is recorded as notified, the notice goes nowhere, and nobody finds out
     * until the customer writes in. Correcting it first is almost always the
     * right move, so this interrupts rather than warns in passing.
     */
    const confirmDeliverable = (order, what) => {
        if (!order.email || order.emailDeliverable) return true;
        return window.confirm(
            `${order.email} has no mail server — nothing sent to it can arrive.\n\n`
            + `Use EDIT on this order to correct the address first.\n\n`
            + `Continue and ${what} anyway? The customer will not be told.`
        );
    };

    const markDelivered = async (order) => {
        // This starts the customer's seven-day return window and emails them
        // to say so, so it is a claim about the real world, not a stray click.
        const what = order.items.map((i) => `${i.title}${i.options ? ` (${i.options})` : ''} x${i.quantity}`).join('\n');
        if (!window.confirm(
            `Mark order #${order.orderNumber} as delivered?\n\n${what}\n\nTo: ${order.customer || '—'}\n${order.address || ''}\n\n`
            + 'This emails the customer and starts their 7-day return window.'
        )) return;
        if (!confirmDeliverable(order, 'mark it delivered')) return;
        setBusyId(order.id);
        setError('');
        try {
            await adminAPI.markDelivered(token, order.id);
            await load();
        } catch (err) {
            setError(err.message);
        } finally {
            setBusyId(null);
        }
    };

    const fulfil = async (order) => {
        const carrier = (carriers[order.id] || '').trim();
        const awb = (awbs[order.id] || '').trim();
        const link = (links[order.id] || '').trim();
        const eta = etas[order.id];
        if (!eta) {
            window.alert(`Choose the estimated delivery date for order #${order.orderNumber} first.\n\nIt goes in the email to the customer.`);
            return;
        }
        if (!window.confirm(
            `Fulfil order #${order.orderNumber}?\n\n`
            + `${carrier || '(no carrier)'} ${awb || '(no tracking number)'}\n`
            + `Estimated delivery: ${date(`${eta}T12:00:00+05:30`)}\n\n`
            + `This marks it shipped${order.inShopify ? ' in Shopify' : ''} and emails the customer the tracking and the delivery date.`
            + `${order.inShopify ? ' Shopify will not send its own notification.' : ' It cannot be cancelled after that.'}`
        )) return;
        if (!confirmDeliverable(order, 'fulfil it')) return;
        setBusyId(order.id);
        setError('');
        try {
            await adminAPI.fulfil(token, order.id, { carrier, trackingNumber: awb, trackingUrl: link, estimatedDelivery: eta });
            await load();
        } catch (err) {
            setError(err.message);
        } finally {
            setBusyId(null);
        }
    };

    const cancel = async (order) => {
        const what = order.items.map((i) => `${i.title}${i.options ? ` (${i.options})` : ''} x${i.quantity}`).join('\n');
        if (!window.confirm(
            `Cancel order #${order.orderNumber || order.id} and refund ${rs(order.totalPaise)}?\n\n${what}\n\n`
            + 'The money goes back to the customer, the pieces go back in stock and the customer is emailed. This cannot be undone.'
        )) return;
        setBusyId(order.id);
        setError('');
        setNote('');
        try {
            const r = await adminAPI.cancelOrder(token, order.id);
            setNote(`ORDER #${order.orderNumber || order.id} CANCELLED${r.refunded ? `, ${rs(r.refundAmount * 100)} REFUNDED` : ''}.`);
            await load();
        } catch (err) {
            setError(err.message);
        } finally {
            setBusyId(null);
        }
    };

    /**
     * Correct where this order's mail goes.
     *
     * A customer mistyped her address at checkout and every message for her
     * order went nowhere. The server checks the new domain can receive mail
     * before accepting it, writes it against the order rather than the
     * account — the account's address is her login — and tells Shopify.
     */
    const saveEmail = async (order) => {
        const next = emailDraft.trim().toLowerCase();
        if (!next || next === order.email) { setEditingEmail(null); return; }
        if (!window.confirm(
            `Send this order's mail to ${next} instead of ${order.email || '(none)'}?\n\n`
            + 'Only the address this order notifies changes. The customer account and '
            + 'every other order they have placed are left alone.'
        )) return;
        setBusyId(order.id);
        setError('');
        try {
            const r = await adminAPI.setOrderEmail(token, order.id, next);
            if (r.shopifyUpdated === false) {
                setError(`Saved, but Shopify would not take it — its own mail for #${order.orderNumber} still goes to the old address.`);
            }
            setEditingEmail(null);
            await load();
        } catch (err) {
            setError(err.message);
        } finally {
            setBusyId(null);
        }
    };

    const toggleTest = async (order) => {
        const next = !order.isTest;
        if (next && !window.confirm(
            `Mark order #${order.orderNumber || order.id} as a test?\n\n`
            + 'It will stop counting towards revenue and conversion. Reversible.'
        )) return;
        setBusyId(order.id);
        setError('');
        try {
            await adminAPI.markTest(token, order.id, next);
            await load();
        } catch (err) {
            setError(err.message);
        } finally {
            setBusyId(null);
        }
    };

    const real = (orders || []).filter((o) => !o.isTest);
    const tabs = [...FILTERS.map(([name, test]) => [name, real.filter(test)]), ['TESTS', (orders || []).filter((o) => o.isTest)]];
    const shown = tabs.find(([name]) => name === filter)[1];

    return (
        <>
            <div className="dash-range dash-range--tabs">
                {tabs.map(([name, list]) => (
                    <button key={name} className={`dash-range-btn${filter === name ? ' is-active' : ''}`} onClick={() => setFilter(name)}>
                        {name}{list.length ? ` ${list.length}` : ''}
                    </button>
                ))}
            </div>
            {error && <p className="dash-error">{error}</p>}
            {note && <p className="nl-ok" role="status">{note}</p>}
            {!orders && !error && <p className="dash-note">LOADING…</p>}
            {orders && shown.length === 0 && <p className="dash-note">{filter === 'ALL' ? 'NO ORDERS YET.' : 'NO ORDERS HERE.'}</p>}

            {shown.map((o) => (
                <article key={o.id} className="ret-card">
                    <header className="ret-head">
                        <span className="ret-order">
                            #{o.orderNumber || o.id}{o.isTest && ' · TEST'}{o.isReplacement && ' · FREE REPLACEMENT'}
                        </span>
                        <span className="ret-product">
                            {o.items.map((i) => i.title).filter(Boolean).join(', ') || '—'}
                        </span>
                        <span className="ret-status">{getStatusLabel(o)}</span>
                    </header>

                    {o.needsAttention && (
                        <p className="dash-error">PAID, BUT THE ORDER WAS NOT MADE. IT IS TRIED AGAIN EVERY HOUR FOR THREE DAYS.</p>
                    )}
                    {o.stockShort && (
                        <p className="dash-error">
                            PAID FOR AFTER IT SOLD OUT: {o.stockShort.toUpperCase()}. SEND IT IF YOU HAVE ONE, OR CANCEL AND REFUND.
                        </p>
                    )}

                    {/* The parcel, not a summary of it. Marking an order
                        delivered is a claim about specific garments reaching a
                        specific door, and it should be made while looking at
                        them. */}
                    <div className="ord-items">
                        {o.items.map((i, idx) => (
                            <div key={idx} className="ord-item">
                                {i.image
                                    ? <img className="ord-item-img" src={shopifyImage(i.image, 120)} alt="" loading="lazy" decoding="async"
                                        onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} />
                                    : <span className="ord-item-img ord-item-img--none" />}
                                <span className="ord-item-text">
                                    <strong>{i.title}</strong>
                                    {i.options && <em>{i.options}</em>}
                                    <em>QTY {i.quantity}</em>
                                </span>
                            </div>
                        ))}
                    </div>

                    <dl className="ret-meta">
                        <div><dt>TOTAL</dt><dd>{rs(o.totalPaise)}</dd></div>
                        <div><dt>CUSTOMER</dt><dd>{o.customer || '—'}</dd></div>
                        <div className="ord-email">
                            <dt>EMAIL</dt>
                            <dd>
                                {editingEmail === o.id ? (
                                    <span className="ord-email-edit">
                                        <input
                                            className="ret-note"
                                            type="email"
                                            value={emailDraft}
                                            autoFocus
                                            onChange={(e) => setEmailDraft(e.target.value)}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter') saveEmail(o);
                                                if (e.key === 'Escape') setEditingEmail(null);
                                            }}
                                        />
                                        <button className="ret-btn" disabled={busyId === o.id} onClick={() => saveEmail(o)}>SAVE</button>
                                        <button className="ret-btn ret-btn--ghost" onClick={() => setEditingEmail(null)}>CANCEL</button>
                                    </span>
                                ) : (
                                    <>
                                        {o.email || '—'}
                                        <button
                                            className="ord-email-btn"
                                            onClick={() => { setEditingEmail(o.id); setEmailDraft(o.email || ''); }}
                                            title="Correct the address this order notifies"
                                        >
                                            EDIT
                                        </button>
                                    </>
                                )}
                                {/* The domain publishes no MX record, so nothing
                                    sent here can ever arrive. Worth shouting
                                    about before anyone presses a button that
                                    sends. */}
                                {o.email && !o.emailDeliverable && (
                                    <em className="ord-email-bad">
                                        NO MAIL SERVER FOR THIS DOMAIN — NOTHING SENT HERE WILL ARRIVE
                                    </em>
                                )}
                                {o.emailCorrected && <em className="ord-email-note">CORRECTED</em>}
                                {o.addressEmail && (
                                    <em className="ord-email-note">TYPED AT CHECKOUT: {o.addressEmail}</em>
                                )}
                            </dd>
                        </div>
                        {o.discountCode && <div><dt>DISCOUNT</dt><dd>{o.discountCode} · RS. {(o.discountPaise / 100).toLocaleString('en-IN')} OFF</dd></div>}
                        {o.phone && <div><dt>PHONE</dt><dd>{o.phone}</dd></div>}
                        {o.address && <div><dt>SHIP TO</dt><dd>{o.address}</dd></div>}
                        <div><dt>PLACED</dt><dd>{date(o.createdAt)}</dd></div>
                        {o.inShopify && <div><dt>SHOPIFY</dt><dd>{o.shopifyOrderMissing ? 'DELETED THERE' : (o.fulfillmentStatus || 'unfulfilled')}</dd></div>}
                        {o.trackingCompany && <div><dt>CARRIER</dt><dd>{o.trackingCompany}</dd></div>}
                        {o.trackingNumber && <div><dt>TRACKING NUMBER</dt><dd>{o.trackingNumber}</dd></div>}
                        {o.trackingUrl && <div><dt>TRACKING LINK</dt><dd><a href={o.trackingUrl} target="_blank" rel="noreferrer">OPEN</a></dd></div>}
                        {o.estimatedDelivery && <div><dt>ESTIMATED DELIVERY</dt><dd>{date(`${o.estimatedDelivery}T12:00:00+05:30`)}</dd></div>}
                        {o.shippedEmailAt && <div><dt>SHIPPING EMAIL SENT</dt><dd>{date(o.shippedEmailAt)}</dd></div>}
                        {o.deliveredAt && <div><dt>DELIVERED</dt><dd>{date(o.deliveredAt)}</dd></div>}
                    </dl>

                    <div className="ret-actions">
                        {/* The number typed here is the one the customer gets. */}
                        {canShip(o) && (
                            <>
                                <input
                                    className="ret-note"
                                    placeholder="CARRIER"
                                    value={carriers[o.id] || ''}
                                    onChange={(e) => setCarriers((p) => ({ ...p, [o.id]: e.target.value }))}
                                />
                                <input
                                    className="ret-note"
                                    placeholder="TRACKING NUMBER"
                                    value={awbs[o.id] || ''}
                                    onChange={(e) => setAwbs((p) => ({ ...p, [o.id]: e.target.value }))}
                                />
                                <input
                                    className="ret-note"
                                    type="url"
                                    placeholder="TRACKING LINK (OPTIONAL)"
                                    value={links[o.id] || ''}
                                    onChange={(e) => setLinks((p) => ({ ...p, [o.id]: e.target.value }))}
                                />
                                <label className="ord-eta">
                                    DELIVERY DATE{!etas[o.id] && ' — NOT CHOSEN'}
                                    <input
                                        className="ret-note disc-select"
                                        type="date"
                                        min={isoDay(0)}
                                        max={isoDay(90)}
                                        value={etas[o.id] || ''}
                                        onChange={(e) => setEtas((p) => ({ ...p, [o.id]: e.target.value }))}
                                    />
                                </label>
                                <button className="ret-btn" disabled={busyId === o.id} onClick={() => fulfil(o)}>
                                    FULFIL &amp; NOTIFY
                                </button>
                            </>
                        )}
                        {o.status !== 'cancelled' && !o.deliveredAt && (
                            <button
                                className="ret-btn"
                                disabled={busyId === o.id || !o.made || o.shopifyOrderMissing || (!o.inShopify && o.fulfillmentStatus !== 'fulfilled')}
                                onClick={() => markDelivered(o)}
                                title={o.shopifyOrderMissing ? 'The Shopify order was deleted, so there is nothing to mark' : ''}
                            >
                                MARK DELIVERED
                            </button>
                        )}
                        {o.made && !o.isReplacement && !o.deliveredAt && o.fulfillmentStatus !== 'fulfilled' && (
                            <button className="ret-btn ret-btn--ghost" disabled={busyId === o.id} onClick={() => cancel(o)}>
                                CANCEL &amp; REFUND
                            </button>
                        )}
                        <button
                            className="ret-btn ret-btn--ghost"
                            disabled={busyId === o.id}
                            onClick={() => toggleTest(o)}
                            title="Excluded from revenue and conversion"
                        >
                            {o.isTest ? 'THIS IS A REAL ORDER' : 'MARK AS TEST'}
                        </button>
                        {o.shopifyOrderMissing && (
                            <span className="dash-note">SHOPIFY ORDER DELETED</span>
                        )}
                        {canShip(o) && <span className="dash-note">FULFIL BEFORE MARKING DELIVERED</span>}
                        {o.cancelling && <span className="dash-note">{o.refunded ? 'REFUNDED, BUT NOT FINISHED CANCELLING. PRESS CANCEL & REFUND AGAIN' : 'BEING CANCELLED'}</span>}
                    </div>
                </article>
            ))}
        </>
    );
};

export default AdminOrders;
