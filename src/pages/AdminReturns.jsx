import React, { useState, useEffect, useCallback } from 'react';
import { adminAPI } from '../lib/api';

/**
 * The returns queue.
 *
 * Refund is a separate press from approve, and only becomes available once a
 * return is approved. Approving tells the customer to send the item back;
 * the money should move when it arrives, which is what the policy promises.
 * One button doing both would make a single click a decision and a payment.
 */

const REASON_LABELS = {
    size_fit: 'Size / fit',
    damaged: 'Damaged',
    wrong_product: 'Wrong product',
    quality: 'Quality',
    not_as_expected: 'Not as expected',
    other: 'Other',
};

const RESOLUTION_LABELS = {
    refund: 'Refund',
    exchange_size: 'Exchange — size',
    exchange_product: 'Exchange — product',
};

// in_transit and received were added without tabs, so the two states that
// exist to show what you are waiting on were the only two with no queue — a
// return marked "coming back" vanished from NEW and APPROVED into ALL.
const TABS = [
    ['requested', 'NEW'],
    ['approved', 'APPROVED'],
    ['in_transit', 'COMING BACK'],
    ['received', 'RECEIVED'],
    ['refunded', 'REFUNDED'],
    ['exchanged', 'EXCHANGED'],
    ['rejected', 'REJECTED'],
    ['inspection_failed', 'NOT ACCEPTED'],
    ['', 'ALL'],
];

const date = (iso) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
const rs = (paise) => (paise == null ? '—' : `RS. ${Math.round(paise / 100).toLocaleString('en-IN')}`);

const AdminReturns = ({ token }) => {
    const [status, setStatus] = useState('requested');
    const [data, setData] = useState(null);
    const [error, setError] = useState('');
    const [busyId, setBusyId] = useState(null);
    const [notes, setNotes] = useState({});
    // Carrier and tracking for the journey back, whether we booked the pickup
    // or the customer posted it and told us the number.
    const [carriers, setCarriers] = useState({});
    const [awbs, setAwbs] = useState({});

    const load = useCallback(async () => {
        setError('');
        try {
            setData(await adminAPI.returns(token, status));
        } catch (err) {
            setError(err.message);
        }
    }, [token, status]);

    useEffect(() => { load(); }, [load]);

    const act = async (id, action, extras = {}) => {
        // Money leaving the account should not be one unguarded click.
        if (action === 'refund') {
            if (!window.confirm('Issue this refund to the customer now?')) return;
        }
        // Whether the piece goes back on sale is a judgement about its
        // condition: a damaged return must not silently reappear in stock.
        // An exchange kept in Shopify never puts it back, so it does not ask.
        if (action === 'refund' || (action === 'exchange' && extras.askRestock)) {
            extras.restockOnRefund = window.confirm(
                'Put the piece that came back on sale again?\n\nOK = back in stock.  Cancel = leave it out of stock.'
            );
        }
        delete extras.askRestock;
        setBusyId(id);
        setError('');
        try {
            try {
                await adminAPI.act(token, id, action, notes[id] || '', undefined, extras);
            } catch (err) {
                // The server's price check: a replacement goes out at 100%
                // off, so a size priced above the one bought gives the gap
                // away. Said in figures, and the person decides.
                if (!err.data?.priceDifference || extras.acceptPriceDifference) throw err;
                if (!window.confirm(`${err.message}\n\nSend it anyway?`)) return;
                await adminAPI.act(token, id, action, notes[id] || '', undefined,
                    { ...extras, acceptPriceDifference: true });
            }
            // Sent. Left in place, a message to approve with would still be
            // in the box, and go out again, when the parcel is inspected.
            setNotes((p) => ({ ...p, [id]: '' }));
            await load();
        } catch (err) {
            setError(err.message);
        } finally {
            setBusyId(null);
        }
    };

    const counts = data?.counts || {};

    return (
        <>
            <div className="dash-range dash-range--tabs">
                {TABS.map(([key, label]) => (
                    <button
                        key={label}
                        className={`dash-range-btn${status === key ? ' is-active' : ''}`}
                        onClick={() => setStatus(key)}
                    >
                        {label}{counts[key] ? ` ${counts[key]}` : ''}
                    </button>
                ))}
            </div>

            {error && <p className="dash-error">{error}</p>}
            {!data && !error && <p className="dash-note">LOADING…</p>}
            {data && data.returns.length === 0 && <p className="dash-note">{status === 'requested' ? 'NO NEW REQUESTS.' : 'NOTHING HERE.'}</p>}

            {data?.returns.map((r) => (
                <article key={r.id} className="ret-card">
                    <header className="ret-head">
                        <span className="ret-order">#{r.orderNumber}{r.isTest && ' · TEST'}</span>
                        <span className="ret-product">{r.product}</span>
                        <span className={`ret-status ret-status--${r.status}`}>{(TABS.find(([key]) => key === r.status)?.[1] || r.status).toUpperCase()}</span>
                    </header>

                    <dl className="ret-meta">
                        <div><dt>WANTS</dt><dd>{RESOLUTION_LABELS[r.resolution] || r.resolution}</dd></div>
                        <div><dt>REASON</dt><dd>{r.reasons.map((x) => REASON_LABELS[x] || x).join(', ')}</dd></div>
                        {/* Both halves of the swap, side by side. "WANTS SIZE L"
                            on its own says nothing about whether that is a size
                            up, a size down, or the same size in another colour,
                            and whoever packs it had to open the original order
                            to find out. */}
                        {r.orderedOptions && <div><dt>ORDERED</dt><dd>{r.orderedOptions}</dd></div>}
                        {r.exchangeSize && (
                            <div>
                                <dt>WANTS SIZE</dt>
                                <dd>
                                    {r.orderedSize && r.orderedSize !== r.exchangeSize
                                        ? `${r.orderedSize} → ${r.exchangeSize}`
                                        : r.exchangeSize}
                                </dd>
                            </div>
                        )}
                        {r.replacementOrderNumber && (
                            <div>
                                <dt>REPLACEMENT</dt>
                                <dd>#{r.replacementOrderNumber}{r.exchangeSent ? ` · ${r.exchangeSent}` : ''}</dd>
                            </div>
                        )}
                        {/* Refund requests only. On an exchange card the figure
                            read as money owed — "REFUNDABLE ₹2,499" beside "WANTS
                            SIZE M → L". Refunding an exchange is still possible,
                            as the fallback when the wanted size has sold out, and
                            the secondary REFUND button carries the amount at the
                            one moment that option is real: the parcel is back. */}
                        {r.resolution === 'refund' && r.status !== 'refunded' && (
                            <div>
                                <dt>REFUNDABLE</dt>
                                <dd>
                                    {rs(r.refundablePaise)}
                                    {/* A test order's line is worth its real price while only
                                        ₹1 was captured, so say that the figure is a cap rather
                                        than leaving it looking like a miscalculation. */}
                                    {r.lineValuePaise && r.refundablePaise
                                        && r.lineValuePaise !== r.refundablePaise
                                        && (r.discountCode
                                            ? ` (after code ${r.discountCode} — listed at ${rs(r.lineValuePaise)})`
                                            : ` (capped — line is ${rs(r.lineValuePaise)})`)}
                                </dd>
                            </div>
                        )}
                        <div><dt>FROM</dt><dd>{r.fullName} · {r.email} · {r.phone}</dd></div>
                        <div><dt>RAISED</dt><dd>{date(r.createdAt)}</dd></div>
                        {(r.returnCarrier || r.returnAwb) && (
                            <div><dt>COMING BACK</dt><dd>{[r.returnCarrier, r.returnAwb].filter(Boolean).join(' · ')}</dd></div>
                        )}
                        {r.refundedPaise && (
                            <div><dt>REFUNDED</dt><dd>{rs(r.refundedPaise)}{r.refundId ? ` · ${r.refundId}` : ''}</dd></div>
                        )}
                        {r.status === 'refunded' && r.inShopify && (
                            <div><dt>IN SHOPIFY</dt><dd>{r.restockedAt ? 'RECORDED' : 'NOT RECORDED'}</dd></div>
                        )}
                        {['refunded', 'exchanged'].includes(r.status) && !r.inShopify && (
                            <div><dt>BACK IN STOCK</dt><dd>{r.restockedAt ? 'YES' : 'NO'}</dd></div>
                        )}
                        {r.receivedAt && (
                            <div><dt>RECEIVED</dt><dd>{date(r.receivedAt)}</dd></div>
                        )}
                    </dl>

                    {r.details && <p className="ret-text">“{r.details}”</p>}
                    {r.comments && <p className="ret-text ret-text--dim">{r.comments}</p>}

                    {r.media.length > 0 && (
                        <div className="ret-media">
                            {r.media.map((url, i) => (
                                <a key={url} href={url} target="_blank" rel="noreferrer">FILE {i + 1}</a>
                            ))}
                        </div>
                    )}

                    {r.adminNote && <p className="ret-text ret-text--dim">NOTE: {r.adminNote}</p>}

                    {(['requested', 'approved', 'in_transit', 'received', 'refunded'].includes(r.status) || (r.status === 'exchanged' && !r.inShopify)) && (
                        <div className="ret-actions">
                            {/* Only where it goes somewhere, and labelled with
                                where. It was offered at every step, and a pickup
                                window typed here for a customer was stored and
                                never sent. */}
                            {(r.status === 'requested' || r.status === 'received') && (
                                <input
                                    className="ret-note"
                                    placeholder={r.status === 'requested'
                                        ? 'MESSAGE TO THE CUSTOMER — SENT IN THE EMAIL (OPTIONAL)'
                                        : 'NOTE — EMAILED TO THE CUSTOMER ONLY IF INSPECTION FAILED'}
                                    value={notes[r.id] || ''}
                                    onChange={(e) => setNotes((p) => ({ ...p, [r.id]: e.target.value }))}
                                />
                            )}
                            {r.status === 'requested' && (
                                <>
                                    {/* Two approvals, because the customer is told two
                                        different things: wait for a pickup, or post it to
                                        the Chennai address. Promising a pickup we are not
                                        booking is how this went wrong before. */}
                                    <button className="ret-btn" disabled={busyId === r.id} onClick={() => act(r.id, 'approve', { selfShip: false })}>APPROVE — WE COLLECT</button>
                                    <button className="ret-btn ret-btn--ghost" disabled={busyId === r.id} onClick={() => act(r.id, 'approve', { selfShip: true })}>APPROVE — THEY POST</button>
                                    <button className="ret-btn ret-btn--ghost" disabled={busyId === r.id} onClick={() => act(r.id, 'reject')}>REJECT</button>
                                </>
                            )}

                            {r.status === 'approved' && (
                                <>
                                    <input
                                        className="ret-note"
                                        placeholder="CARRIER"
                                        value={carriers[r.id] || ''}
                                        onChange={(e) => setCarriers((p) => ({ ...p, [r.id]: e.target.value }))}
                                    />
                                    <input
                                        className="ret-note"
                                        placeholder="TRACKING NUMBER"
                                        value={awbs[r.id] || ''}
                                        onChange={(e) => setAwbs((p) => ({ ...p, [r.id]: e.target.value }))}
                                    />
                                    <button
                                        className="ret-btn ret-btn--ghost"
                                        disabled={busyId === r.id || (!carriers[r.id] && !awbs[r.id])}
                                        onClick={() => act(r.id, 'in_transit', { carrier: carriers[r.id] || '', awb: awbs[r.id] || '' })}
                                    >
                                        ON ITS WAY BACK
                                    </button>
                                </>
                            )}

                            {(r.status === 'approved' || r.status === 'in_transit') && (
                                <button className="ret-btn" disabled={busyId === r.id} onClick={() => act(r.id, 'received')}>
                                    MARK RECEIVED
                                </button>
                            )}

                            {/* The piece came back but failed inspection. Without
                                this the return sat at 'received' forever with live
                                refund and exchange buttons on it. */}
                            {r.status === 'received' && (
                                <button
                                    className="ret-btn ret-btn--ghost"
                                    disabled={busyId === r.id}
                                    onClick={() => {
                                        if (!window.confirm(
                                            'Reject this return after inspection?\n\n'
                                            + 'The customer is emailed that it was not accepted and is being sent back. '
                                            + 'No refund is issued. Put the reason in the note first.'
                                        )) return;
                                        // No tracking number: the one held here is for the
                                        // parcel's journey to us, and the email gave it
                                        // to the customer as the way back to them.
                                        act(r.id, 'inspection_failed');
                                    }}
                                >
                                    FAILED INSPECTION
                                </button>
                            )}
                            {/* The Shopify half of a refund can fail on its own —
                                it is a separate call, kept non-fatal so the money
                                still goes back. Offer the retry rather than leaving
                                it as hand-work in two systems. */}
                            {r.status === 'refunded' && !r.restockedAt && r.inShopify && (
                                <button
                                    className="ret-btn ret-btn--ghost"
                                    disabled={busyId === r.id}
                                    onClick={() => act(r.id, 'sync_shopify', {
                                        restockOnRefund: window.confirm(
                                            'Put this piece back on sale in Shopify?\n\nOK = restock.  Cancel = record the return only.'
                                        ),
                                    })}
                                >
                                    RECORD IN SHOPIFY
                                </button>
                            )}

                            {['refunded', 'exchanged'].includes(r.status) && !r.restockedAt && !r.inShopify && (
                                <button
                                    className="ret-btn ret-btn--ghost"
                                    disabled={busyId === r.id}
                                    onClick={() => window.confirm(`Put the returned ${r.product}${r.orderedSize ? `, size ${r.orderedSize},` : ''} back in stock?`)
                                        && act(r.id, 'restock')}
                                >
                                    PUT BACK IN STOCK
                                </button>
                            )}

                            {/* Size exchanges only. A request for another product,
                                from before that option was withdrawn, has nothing
                                to send automatically: refund it, or ask the
                                customer for a size. */}
                            {r.status === 'received' && r.resolution === 'exchange_size' && r.exchangeSize && (
                                <button
                                    className="ret-btn"
                                    disabled={busyId === r.id}
                                    onClick={() => {
                                        if (!window.confirm(`Raise a free replacement order now?\n\n${r.product} in size ${r.exchangeSize}`)) return;
                                        act(r.id, 'exchange', { askRestock: !r.inShopify });
                                    }}
                                >
                                    SEND SIZE {r.exchangeSize}
                                </button>
                            )}
                            {r.status === 'received' && (
                                <button
                                    className={`ret-btn${r.resolution === 'exchange_size' ? ' ret-btn--ghost' : ''}`}
                                    disabled={busyId === r.id || !r.refundable || !r.refundablePaise}
                                    onClick={() => act(r.id, 'refund')}
                                    title={!r.refundable ? 'No captured payment on this order' : ''}
                                >
                                    REFUND {rs(r.refundablePaise)}
                                </button>
                            )}
                        </div>
                    )}
                </article>
            ))}
        </>
    );
};

export default AdminReturns;
