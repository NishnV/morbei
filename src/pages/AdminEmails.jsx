import React, { useEffect, useState } from 'react';
import { adminAPI } from '../lib/api';

/**
 * The email tester: pick any email the shop sends, see it, and send a copy
 * to one address. The made-up order inside is in server/services/email-samples.js.
 */
const AdminEmails = ({ token }) => {
    const [emails, setEmails] = useState([]);
    const [id, setId] = useState('');
    const [preview, setPreview] = useState(null);
    const [device, setDevice] = useState('desktop');
    const [frameHeight, setFrameHeight] = useState(700);
    const [to, setTo] = useState('');
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState('');
    const [error, setError] = useState('');

    useEffect(() => {
        adminAPI.emails.list(token)
            .then(({ emails: list }) => { setEmails(list); setId(list[0]?.id || ''); })
            .catch((err) => setError(err.message));
    }, [token]);

    useEffect(() => {
        if (!id) return undefined;
        let current = true;
        adminAPI.emails.preview(token, id)
            .then((p) => { if (current) setPreview({ id, ...p }); })
            .catch((err) => { if (current) setError(err.message); });
        return () => { current = false; };
    }, [token, id]);

    const choose = (next) => { setId(next); setNote(''); setError(''); };

    const send = async (e) => {
        e.preventDefault();
        setBusy(true);
        setNote('');
        setError('');
        try {
            const sent = await adminAPI.emails.test(token, id, to.trim());
            setNote(`SENT TO ${sent.to}. THE SUBJECT STARTS WITH [TEST].`);
        } catch (err) {
            setError(err.message);
        } finally {
            setBusy(false);
        }
    };

    const groups = [...new Set(emails.map((e) => e.group))];
    const chosen = emails.find((e) => e.id === id);
    const shown = preview?.id === id ? preview : null;

    return (
        <>
            <p className="dash-note">
                Every email the shop sends, filled with a made-up customer and order. Only the address you
                type gets the test. No order, customer or payment is touched.
            </p>
            <div className="nl-grid">
                <form onSubmit={send}>
                    <label className="nl-field">
                        <span className="nl-label">TYPE OF EMAIL</span>
                        <select className="ret-note disc-select" value={id} onChange={(e) => choose(e.target.value)}>
                            {groups.map((g) => (
                                <optgroup key={g} label={g}>
                                    {emails.filter((e) => e.group === g).map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                                </optgroup>
                            ))}
                        </select>
                        {chosen?.store && <span className="nl-hint">This one goes to the store, not to customers.</span>}
                    </label>
                    <div className="nl-field">
                        <span className="nl-label">SUBJECT</span>
                        <span className="em-subject">{shown?.subject || '…'}</span>
                    </div>
                    <label className="nl-field">
                        <span className="nl-label">SEND THE TEST TO</span>
                        <input className="ret-note" type="email" required value={to} onChange={(e) => setTo(e.target.value)} />
                        <span className="nl-hint">Password and unsubscribe links in a test do not work, on purpose. Ratings can be tried and are not saved.</span>
                    </label>
                    <button className="ret-btn" type="submit" disabled={busy || !id || !to.trim()}>{busy ? 'SENDING…' : 'SEND TEST'}</button>
                    {note && <p className="nl-ok em-result" role="status">{note}</p>}
                    {error && <p className="dash-error em-result" role="alert">{error}</p>}
                </form>

                <div className="nl-preview">
                    <div className="dash-range">
                        {['desktop', 'phone'].map((d) => (
                            <button key={d} type="button" className={`dash-range-btn${device === d ? ' is-active' : ''}`} onClick={() => setDevice(d)}>{d.toUpperCase()}</button>
                        ))}
                    </div>
                    {shown ? (
                        <iframe
                            key={`${id}-${device}`}
                            title={`Preview: ${chosen?.name}`}
                            className={`nl-frame nl-frame--${device}`}
                            srcDoc={shown.html}
                            sandbox="allow-same-origin"
                            tabIndex={-1}
                            style={{ height: frameHeight, ...(chosen?.store ? { background: '#fff' } : {}) }}
                            onLoad={(e) => {
                                const body = e.currentTarget.contentDocument?.body;
                                if (body) setFrameHeight(Math.max(300, body.scrollHeight + 40));
                            }}
                        />
                    ) : !error && <p className="dash-note">LOADING…</p>}
                </div>
            </div>
        </>
    );
};

export default AdminEmails;
