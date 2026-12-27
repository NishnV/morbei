import React, { useCallback, useEffect, useState } from 'react';
import { adminAPI } from '../lib/api';

/**
 * How many customers have an account, and the copy of what only Shopify
 * still has about them. See server/services/customer-copy.js.
 */

const num = (n) => Number(n || 0).toLocaleString('en-IN');
const when = (iso) => new Date(iso).toLocaleString('en-IN', {
    day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata',
}).toUpperCase();

const AdminCustomers = ({ token }) => {
    const [data, setData] = useState(null);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);

    const load = useCallback(() => adminAPI.customers.status(token).then(setData), [token]);
    useEffect(() => { load().catch((err) => setError(err.message)); }, [load]);

    const copy = async () => {
        setBusy(true);
        setError('');
        try {
            await adminAPI.customers.copy(token);
        } catch (err) {
            setError(err.message);
        }
        // After a failure too: a copy that stopped part-way did some of it.
        await load().catch(() => {});
        setBusy(false);
    };

    const last = data?.last;
    return (
        <>
            {error && <p className="dash-error" role="alert">{error}</p>}
            {!data && !error && <p className="dash-note">LOADING…</p>}
            {data && (
                <dl className="dash-headline">
                    {[
                        ['ACCOUNTS', num(data.accounts), null],
                        ['WITH A PASSWORD HERE', num(data.accounts - data.withoutPassword), data.withoutPassword ? `${num(data.withoutPassword)} WITHOUT` : null],
                    ].map(([label, value, note]) => (
                        <div key={label} className="dash-stat">
                            <dt className="dash-stat-label">{label}</dt>
                            <dd className="dash-stat-value">{value}</dd>
                            {note && <dd className="dash-stat-note">{note}</dd>}
                        </div>
                    ))}
                </dl>
            )}
            {data && (data.canCopy || last) && (
                <>
                    <h2 className="dash-subtitle">COPY FROM SHOPIFY</h2>
                    {data.canCopy && (
                        <div className="nl-bar">
                            <button className="ret-btn" disabled={busy} onClick={copy}>
                                {busy ? 'COPYING, UP TO A FEW MINUTES…' : last ? 'COPY AGAIN' : 'COPY FROM SHOPIFY'}
                            </button>
                            <span className="nl-hint">Accounts, saved addresses and newsletter answers. Nobody is emailed.</span>
                        </div>
                    )}
                    {last && (
                        <>
                            <p className="nl-ok" role="status">LAST COPIED {when(last.at)}</p>
                            <table className="dash-table">
                                <tbody>
                                    {[
                                        ['Customers in Shopify', last.customers],
                                        ['Of those, with an account', last.accounts],
                                        ['Accounts that were not here yet', last.newAccounts],
                                        ['Address books copied', last.addressBooks],
                                        ['Newsletter subscribers', last.subscribed],
                                        ['Unsubscribed', last.unsubscribed],
                                    ].map(([label, n]) => (
                                        <tr key={label}><td className="dash-step">{label}</td><td className="dash-count">{num(n)}</td></tr>
                                    ))}
                                </tbody>
                            </table>
                        </>
                    )}
                </>
            )}
        </>
    );
};

export default AdminCustomers;
