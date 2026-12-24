import React, { useState, useEffect } from 'react';
import { adminAPI } from '../lib/api';

/**
 * Feedback from the delivery email's five faces.
 *
 * Before this the only place a rating went was Slack, and only when it was
 * low or came with a comment — so the fours and fives, most of what a shop
 * hears, were stored and never seen. This lists every answer, newest first,
 * with the order and the customer behind it.
 *
 * TAPPED means the customer tapped a face in the email and the page saved
 * it on opening; SUBMITTED means they pressed SUBMIT on the page, usually
 * with a comment. Mail scanners that open every link to vet a message are
 * recognised by opening different faces within seconds, and left out; the
 * count of those is shown so nothing disappears silently.
 */

const FILTERS = [
    ['all', 'ALL'],
    ['low', '3 AND UNDER'],
    ['comments', 'WITH A COMMENT'],
];

// Read by scanning, like the returns queue: the rating carries a colour.
const tone = (rating) => (rating <= 2 ? 'rejected' : rating === 3 ? 'requested' : 'approved');

const when = (iso) => (iso
    ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    : '—');

const AdminFeedback = ({ token }) => {
    const [filter, setFilter] = useState('all');
    const [data, setData] = useState(null);
    const [error, setError] = useState('');

    // Fetched in the effect, and a reply that lands after the filter has
    // changed is dropped, so a slow ALL cannot overwrite a quick LOW.
    useEffect(() => {
        let alive = true;
        (async () => {
            try {
                const next = await adminAPI.feedback(token, filter);
                if (!alive) return;
                setData(next);
                setError('');
            } catch (err) {
                if (alive) setError(err.message);
            }
        })();
        return () => { alive = false; };
    }, [token, filter]);

    const s = data?.summary;
    const counts = { all: s?.total, low: s?.low, comments: s?.comments };

    return (
        <>
            <div className="dash-range dash-range--tabs">
                {FILTERS.map(([key, label]) => (
                    <button
                        key={key}
                        className={`dash-range-btn${filter === key ? ' is-active' : ''}`}
                        onClick={() => setFilter(key)}
                    >
                        {label}{counts[key] ? ` ${counts[key]}` : ''}
                    </button>
                ))}
            </div>

            {s && s.total > 0 && (
                <dl className="ret-meta">
                    <div><dt>RATINGS</dt><dd>{s.total}</dd></div>
                    <div><dt>AVERAGE</dt><dd>{Number(s.average).toFixed(1)} / 5</dd></div>
                    <div>
                        <dt>BY RATING</dt>
                        <dd>{[5, 4, 3, 2, 1].map((n) => `${n}: ${s[`r${n}`]}`).join('  ·  ')}</dd>
                    </div>
                </dl>
            )}

            {s?.scans > 0 && (
                <p className="dash-note">
                    {s.scans} ANSWER{s.scans === 1 ? '' : 'S'} LEFT OUT: DIFFERENT FACES OPENED WITHIN SECONDS,
                    WHICH IS A MAIL SCANNER CHECKING THE LINKS RATHER THAN A CUSTOMER.
                </p>
            )}

            {error && <p className="dash-error">{error}</p>}
            {data && data.feedback.length === 0 && <p className="dash-note">{filter === 'all' ? 'NO RATINGS YET. CUSTOMERS ARE ASKED FOR ONE IN THE DELIVERY EMAIL.' : 'NOTHING HERE.'}</p>}

            {data?.feedback.map((f) => (
                <article key={f.orderId} className="ret-card">
                    <header className="ret-head">
                        <span className="ret-order">#{f.orderNumber}</span>
                        <img src={`/email-face-${f.rating}.png`} alt="" width="22" height="22" />
                        <span className="ret-product">{f.rating} / 5</span>
                        <span className={`ret-status ret-status--${tone(f.rating)}`}>
                            {f.source === 'tap' ? 'TAPPED IN EMAIL' : 'SUBMITTED'}
                        </span>
                    </header>

                    {f.comment && <p className="ret-text">“{f.comment}”</p>}

                    <dl className="ret-meta">
                        <div><dt>CUSTOMER</dt><dd>{[f.name, f.email].filter(Boolean).join(' · ') || '—'}</dd></div>
                        <div><dt>DELIVERED</dt><dd>{when(f.deliveredAt)}</dd></div>
                        <div><dt>ANSWERED</dt><dd>{when(f.updatedAt)}</dd></div>
                    </dl>
                </article>
            ))}
        </>
    );
};

export default AdminFeedback;
