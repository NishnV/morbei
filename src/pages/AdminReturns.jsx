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
    ['received', 'ON THE SHELF'],
    ['refunded', 'REFUNDED'],
    ['exchanged', 'EXCHANGED'],
    ['rejected', 'REJECTED'],
    ['inspection_failed', 'NOT ACCEPTED'],
    ['', 'ALL'],
];

const rs = (paise) => (paise == null ? '—' : `RS. ${Math.round(paise / 100).toLocaleString('en-IN')}`);

// Shopify's CDN resizes on request; a thumbnail does not need the original.
const thumb = (url, width = 240) => (url ? `${url}${url.includes('?') ? '&' : '?'}width=${width}` : null);

/**
 * What the replacement costs against what they paid for the piece coming
 * back. The replacement goes out at 100% off, so anything above is given
 * away — said in figures before the button, not after.
 */
function priceGap(paidPaise, pricePaise) {
    if (paidPaise == null || pricePaise == null) return { kind: 'unknown' };
    if (pricePaise > paidPaise) return { kind: 'more', diff: pricePaise - paidPaise };
    if (pricePaise < paidPaise) return { kind: 'less', diff: paidPaise - pricePaise };
    return { kind: 'same' };
}

/**
 * What goes out on an "exchange for another product" return.
 *
 * The customer has already said, so it is shown rather than asked: their
 * choice from the form, or on older requests the product their comment
 * names. Searching by hand is only for when neither gives an answer, the
 * piece has sold out, or a comment was read wrongly.
 *
 * `pick` is undefined until looked up, and null when there is nothing to show.
 */
const Replacement = ({ token, returnId, paidPaise, pick, onPick }) => {
    const [q, setQ] = useState('');
    const [results, setResults] = useState(null);
    const [error, setError] = useState('');
    const [loadingProduct, setLoadingProduct] = useState(false);

    const lookingUp = pick === undefined;
    useEffect(() => {
        if (!lookingUp) return undefined;
        let live = true;
        adminAPI.replacement(token, returnId)
            .then(({ replacement }) => { if (live) onPick(replacement || null); })
            .catch((err) => { if (live) { setError(err.message); onPick(null); } });
        return () => { live = false; };
        // onPick is a new function every render; the lookup runs once.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [lookingUp, token, returnId]);

    useEffect(() => {
        if (pick !== null) return undefined;
        let live = true;
        const t = setTimeout(async () => {
            try {
                const data = await adminAPI.exchangeProducts(token, q);
                if (live) { setResults(data.products); setError(''); }
            } catch (err) {
                if (live) setError(err.message);
            }
        }, q ? 350 : 0);
        return () => { live = false; clearTimeout(t); };
    }, [token, q, pick]);

    const choose = async (p) => {
        setLoadingProduct(true);
        setError('');
        try {
            const { product } = await adminAPI.exchangeVariants(token, p.id);
            const inStock = product.variants.filter((v) => v.available);
            // One option in stock is the answer; more is a question.
            onPick({ product, variant: inStock.length === 1 && product.variants.length === 1 ? inStock[0] : null });
        } catch (err) {
            setError(err.message);
        } finally {
            setLoadingProduct(false);
        }
    };

    if (lookingUp) {
        return <div className="ret-pick"><p className="dash-note">FINDING WHAT THEY ASKED FOR…</p></div>;
    }

    if (pick) {
        const { product, variant, source } = pick;
        // Settled: one named item, in stock. Nothing left to choose.
        const settled = Boolean(source && variant?.available);
        const asksFor = source && variant && !variant.available;
        const gap = variant?.available ? priceGap(paidPaise, variant.pricePaise) : null;
        const image = thumb(variant?.image || product.image, 200);
        return (
            <div className="ret-pick">
                <span className="ret-pick-label">
                    {source === 'customer' && 'THE CUSTOMER CHOSE'}
                    {source === 'comments' && 'THE CUSTOMER ASKED FOR — READ FROM THEIR COMMENT'}
                    {!source && 'SEND INSTEAD'}
                </span>
                <div className="ret-pick-chosen">
                    {image ? <img src={image} alt="" /> : <span className="ret-pick-noimg" />}
                    <div className="ret-pick-body">
                        <span className="ret-pick-title">
                            {product.title}{settled ? ` — ${variant.label}` : ''}
                        </span>
                        {asksFor && (
                            <p className="ret-pick-warn">
                                {variant.label} IS OUT OF STOCK. REFUND THEM, OR AGREE ANOTHER SIZE OR
                                PRODUCT WITH THEM AND CHOOSE IT HERE.
                            </p>
                        )}
                        {!settled && <select
                            className="ret-note ret-pick-select"
                            value={variant?.available ? variant.id : ''}
                            onChange={(e) => onPick({
                                product,
                                variant: product.variants.find((v) => v.id === e.target.value) || null,
                            })}
                        >
                            <option value="">CHOOSE SIZE / COLOUR</option>
                            {product.variants.map((v) => (
                                <option key={v.id} value={v.id} disabled={!v.available}>
                                    {v.label} — {rs(v.pricePaise)}{v.available ? '' : ' — OUT OF STOCK'}
                                </option>
                            ))}
                        </select>}
                        {variant?.available && (
                            <span className="ret-pick-price">
                                THEY PAID {rs(paidPaise)} · THIS IS {rs(variant.pricePaise)}
                            </span>
                        )}
                        {gap?.kind === 'more' && (
                            <p className="ret-pick-warn">
                                {rs(gap.diff)} MORE THAN THEY PAID. THE REPLACEMENT GOES OUT FREE, SO THE
                                DIFFERENCE IS GIVEN AWAY. COLLECT IT FROM THEM FIRST IF YOU NEED TO.
                            </p>
                        )}
                        {gap?.kind === 'less' && (
                            <p className="ret-pick-note">
                                {rs(gap.diff)} LESS THAN THEY PAID. NOTHING IS REFUNDED FOR THE DIFFERENCE.
                            </p>
                        )}
                        {gap?.kind === 'unknown' && (
                            <p className="ret-pick-warn">
                                COULD NOT READ WHAT THEY PAID. CHECK THE ORIGINAL ORDER BEFORE SENDING.
                            </p>
                        )}
                    </div>
                    {/* The customer's own choice needs no second opinion. */}
                    {!(settled && source === 'customer') && (
                        <button type="button" className="ret-btn ret-btn--ghost" onClick={() => onPick(null)}>
                            CHANGE
                        </button>
                    )}
                </div>
            </div>
        );
    }

    return (
        <div className="ret-pick">
            <span className="ret-pick-label">CHOOSE WHAT TO SEND</span>
            <input
                className="ret-note ret-pick-search"
                placeholder="SEARCH PRODUCTS BY NAME"
                value={q}
                onChange={(e) => setQ(e.target.value)}
            />
            {error && <p className="dash-error">{error}</p>}
            {loadingProduct && <p className="dash-note">LOADING…</p>}
            {results && results.length === 0 && <p className="dash-note">NO PRODUCTS MATCH.</p>}
            {results && results.length > 0 && (
                <div className="nl-results ret-pick-results">
                    {results.map((p) => (
                        <button
                            key={p.id}
                            type="button"
                            className="nl-result"
                            disabled={loadingProduct}
                            onClick={() => choose(p)}
                        >
                            {p.image ? <img src={thumb(p.image)} alt="" /> : <span className="nl-noimg" />}
                            <span className="nl-result-title">{p.title}</span>
                            <span className="nl-result-price">
                                {rs(Math.round(p.price * 100))}{p.inStock ? '' : ' · OUT OF STOCK'}
                            </span>
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
};

const AdminReturns = ({ token }) => {
    const [status, setStatus] = useState('requested');
    const [data, setData] = useState(null);
    const [error, setError] = useState('');
    const [busyId, setBusyId] = useState(null);
    const [notes, setNotes] = useState({});
    // What will be sent, per return, on an exchange for another product:
    // { product, variant, source }. See Replacement.
    const [picks, setPicks] = useState({});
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
            // Shopify is told about the return either way. Whether the piece
            // goes back on sale is a judgement about its condition, and a
            // damaged return must not silently reappear in stock.
            extras.restockOnRefund = window.confirm(
                'Put this piece back on sale in Shopify?\n\nOK = restock.  Cancel = record the return but leave it out of stock.'
            );
        }
        setBusyId(id);
        setError('');
        const variantId = action === 'exchange' ? picks[id]?.variant?.id : undefined;
        try {
            try {
                await adminAPI.act(token, id, action, notes[id] || '', variantId, extras);
            } catch (err) {
                // The server's own price check. It catches what the card
                // cannot: a size priced above the one bought, or a price that
                // changed while this page was open.
                if (!err.data?.priceDifference || extras.acceptPriceDifference) throw err;
                if (!window.confirm(`${err.message}\n\nSend it anyway?`)) return;
                await adminAPI.act(token, id, action, notes[id] || '', variantId,
                    { ...extras, acceptPriceDifference: true });
            }
            setPicks((p) => { const next = { ...p }; delete next[id]; return next; });
            await load();
        } catch (err) {
            setError(err.message);
        } finally {
            setBusyId(null);
        }
    };

    const sendReplacement = (r) => {
        const pick = picks[r.id];
        if (r.resolution === 'exchange_product' && !pick?.variant?.available) return;
        const what = pick?.variant
            ? `${pick.product.title} — ${pick.variant.label}`
            : `${r.product} in size ${r.exchangeSize}`;
        let message = `Raise a free replacement order in Shopify now?\n\n${what}`;
        const gap = pick?.variant ? priceGap(r.paidUnitPaise, pick.variant.pricePaise) : null;
        if (gap?.kind === 'more') {
            message += `\n\nThis costs ${rs(gap.diff)} more than the ${rs(r.paidUnitPaise)} they paid. `
                + 'It goes out free, so the difference is given away.';
        } else if (gap?.kind === 'unknown') {
            message += '\n\nWhat they paid could not be read. Check the original order first.';
        }
        if (!window.confirm(message)) return;
        // Agreed to here with the figure in front of them, so the server's
        // check is not asked again — unless the price has moved since.
        act(r.id, 'exchange', gap?.kind === 'more' ? { acceptPriceDifference: true } : {});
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
            {data && data.returns.length === 0 && <p className="dash-note">NOTHING HERE.</p>}

            {data?.returns.map((r) => (
                <article key={r.id} className="ret-card">
                    <header className="ret-head">
                        <span className="ret-order">#{r.orderNumber}</span>
                        <span className="ret-product">{r.product}</span>
                        <span className={`ret-status ret-status--${r.status}`}>{r.status.toUpperCase()}</span>
                    </header>

                    <dl className="ret-meta">
                        <div><dt>WANTS</dt><dd>{RESOLUTION_LABELS[r.resolution] || r.resolution}</dd></div>
                        {r.exchangeLabel && <div><dt>WANTS INSTEAD</dt><dd>{r.exchangeLabel}</dd></div>}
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
                        {r.resolution === 'refund' && (
                            <div>
                                <dt>REFUNDABLE</dt>
                                <dd>
                                    {rs(r.refundablePaise)}
                                    {/* A test order's line is worth its real price while only
                                        ₹1 was captured, so say that the figure is a cap rather
                                        than leaving it looking like a miscalculation. */}
                                    {r.lineValuePaise && r.refundablePaise
                                        && r.lineValuePaise !== r.refundablePaise
                                        && ` (capped — line is ${rs(r.lineValuePaise)})`}
                                </dd>
                            </div>
                        )}
                        <div><dt>FROM</dt><dd>{r.fullName} · {r.email} · {r.phone}</dd></div>
                        <div><dt>RAISED</dt><dd>{new Date(r.createdAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}</dd></div>
                        {(r.returnCarrier || r.returnAwb) && (
                            <div><dt>COMING BACK</dt><dd>{[r.returnCarrier, r.returnAwb].filter(Boolean).join(' · ')}</dd></div>
                        )}
                        {r.refundedPaise && (
                            <div><dt>REFUNDED</dt><dd>{rs(r.refundedPaise)}{r.refundId ? ` · ${r.refundId}` : ''}</dd></div>
                        )}
                        {r.status === 'refunded' && (
                            <div><dt>IN SHOPIFY</dt><dd>{r.restockedAt ? 'RECORDED' : 'NOT RECORDED'}</dd></div>
                        )}
                        {r.receivedAt && (
                            <div><dt>RECEIVED</dt><dd>{new Date(r.receivedAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}</dd></div>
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

                    {r.status === 'received' && r.resolution === 'exchange_product' && (
                        <Replacement
                            token={token}
                            returnId={r.id}
                            paidPaise={r.paidUnitPaise}
                            pick={picks[r.id]}
                            onPick={(pick) => setPicks((p) => ({ ...p, [r.id]: pick }))}
                        />
                    )}

                    {['requested', 'approved', 'in_transit', 'received', 'refunded'].includes(r.status) && (
                        <div className="ret-actions">
                            <input
                                className="ret-note"
                                placeholder="NOTE (OPTIONAL)"
                                value={notes[r.id] || ''}
                                onChange={(e) => setNotes((p) => ({ ...p, [r.id]: e.target.value }))}
                            />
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
                                        act(r.id, 'inspection_failed', { awb: awbs[r.id] || '' });
                                    }}
                                >
                                    FAILED INSPECTION
                                </button>
                            )}
                            {/* The Shopify half of a refund can fail on its own —
                                it is a separate call, kept non-fatal so the money
                                still goes back. Offer the retry rather than leaving
                                it as hand-work in two systems. */}
                            {r.status === 'refunded' && !r.restockedAt && (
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

                            {r.status === 'received' && r.resolution?.startsWith('exchange') && (
                                <button
                                    className="ret-btn"
                                    disabled={busyId === r.id
                                        || (r.resolution === 'exchange_product' && !picks[r.id]?.variant?.available)}
                                    onClick={() => sendReplacement(r)}
                                >
                                    SEND {r.exchangeSize ? `SIZE ${r.exchangeSize}` : 'REPLACEMENT'}
                                </button>
                            )}
                            {r.status === 'received' && (
                                <button
                                    className={`ret-btn${r.resolution?.startsWith('exchange') ? ' ret-btn--ghost' : ''}`}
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
