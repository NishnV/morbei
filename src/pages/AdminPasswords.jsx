import React, { useCallback, useEffect, useState } from 'react';
import { adminAPI } from '../lib/api';

/**
 * The set-a-password emails: who still needs one, a copy to yourself, and
 * the send. Rules and reasons are in server/services/password-campaign.js.
 */
const AdminPasswords = ({ token }) => {
    const [data, setData] = useState(null);
    const [error, setError] = useState('');
    const [note, setNote] = useState('');
    const [to, setTo] = useState('');
    const [typed, setTyped] = useState('');
    const [busy, setBusy] = useState(false);

    const load = useCallback(async () => {
        try {
            setData(await adminAPI.passwords.status(token));
        } catch (err) {
            setError(err.message);
        }
    }, [token]);
    useEffect(() => { load(); }, [load]);

    const sending = Boolean(data?.running);
    useEffect(() => {
        if (!sending) return undefined;
        const t = setInterval(load, 2000);
        return () => clearInterval(t);
    }, [sending, load]);

    const act = async (fn, done) => {
        setBusy(true);
        setError('');
        setNote('');
        try {
            await fn();
            setNote(done);
        } catch (err) {
            setError(err.message);
        } finally {
            setBusy(false);
            load();
        }
    };

    return (
        <>
            {error && <p className="dash-error">{error}</p>}
            <p className="dash-note">
                Customers whose password we have never seen would be locked out the day accounts move off
                Shopify. This emails each of them a private link to choose one. Anyone who signs in or
                registers on the site is covered without it.
            </p>
            {data && (
                <dl className="ret-meta">
                    <div><dt>ACCOUNTS</dt><dd>{data.accounts}</dd></div>
                    <div><dt>COVERED</dt><dd>{data.done}</dd></div>
                    <div><dt>EMAILED, NOT DONE YET</dt><dd>{data.asked}</dd></div>
                    <div><dt>STILL TO EMAIL</dt><dd>{data.toAsk}</dd></div>
                </dl>
            )}

            <div className="nl-step">
                <h2 className="dash-subtitle">1. SEND YOURSELF A COPY</h2>
                <label className="nl-field">
                    <span className="nl-label">YOUR EMAIL</span>
                    <input className="ret-note" type="email" value={to} onChange={(e) => setTo(e.target.value)} />
                    <span className="nl-hint">The real email. If this address has an account, its link really sets the password.</span>
                </label>
                <button className="ret-btn ret-btn--ghost" disabled={busy || !to.trim()}
                    onClick={() => act(() => adminAPI.passwords.test(token, to.trim()), `SENT TO ${to.trim()}`)}>
                    SEND A COPY
                </button>
                {note && <p className="nl-ok">{note}</p>}
            </div>

            <div className="nl-step">
                <h2 className="dash-subtitle">2. SEND TO CUSTOMERS</h2>
                {sending ? (
                    <p className="nl-ok">SENDING: {data.running.sent} OF {data.running.total}{data.running.failed ? `, ${data.running.failed} FAILED` : ''}</p>
                ) : data?.toAsk > 0 ? (
                    <>
                        <p className="dash-note">
                            {data.toAsk} {data.toAsk === 1 ? 'customer gets' : 'customers get'} one email each. This
                            cannot be undone. Type SEND to confirm.
                        </p>
                        <div className="ret-actions">
                            <input className="ret-note" aria-label="Type SEND to confirm" placeholder="TYPE SEND" value={typed} onChange={(e) => setTyped(e.target.value)} />
                            <button className="ret-btn" disabled={busy || typed.trim().toUpperCase() !== 'SEND'}
                                onClick={() => { setTyped(''); act(() => adminAPI.passwords.send(token, data.toAsk), 'STARTED'); }}>
                                EMAIL {data.toAsk} {data.toAsk === 1 ? 'CUSTOMER' : 'CUSTOMERS'}
                            </button>
                        </div>
                    </>
                ) : data && <p className="dash-note">NOBODY LEFT TO EMAIL. A link lasts {data.linkDays} days; anyone who has not used theirs by then shows up here again.</p>}
                {data?.last && !sending && (
                    <p className={data.last.stopped ? 'dash-error' : 'nl-ok'}>
                        LAST RUN: {data.last.sent} OF {data.last.total} SENT
                        {data.last.failed ? `, ${data.last.failed} FAILED (${data.last.error})` : ''}
                        {data.last.stopped ? '. STOPPED EARLY: SEND AGAIN LATER TO CARRY ON.' : ''}
                    </p>
                )}
            </div>
        </>
    );
};

export default AdminPasswords;
