import React, { useCallback, useEffect, useState } from 'react';
import { adminAPI } from '../lib/api';

/**
 * Discount codes: make one, see what it has done, switch it off.
 *
 * What a code is worth cannot be edited. Customers may already be holding
 * it, so a different offer is a different code. One that an order has used
 * can be switched off but not deleted.
 */

const EMPTY = {
    code: '', kind: 'percent', value: '', minOrder: '', maxDiscount: '', endsOn: '', maxUses: '',
    oncePerCustomer: true, firstOrderOnly: false, showInBag: true,
};

const rs = (paise) => `RS. ${Math.round(paise / 100).toLocaleString('en-IN')}`;
const day = (iso) => new Date(iso).toLocaleDateString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata',
});

const Field = ({ label, hint, children }) => (
    <label className="nl-field">
        <span className="nl-label">{label}</span>
        {children}
        {hint && <span className="nl-hint">{hint}</span>}
    </label>
);

const AdminDiscounts = ({ token }) => {
    const [codes, setCodes] = useState(null);
    const [form, setForm] = useState(EMPTY);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);

    const load = useCallback(async () => {
        try {
            setCodes((await adminAPI.discounts.list(token)).codes);
        } catch (err) {
            setError(err.message);
        }
    }, [token]);
    useEffect(() => { load(); }, [load]);

    const set = (key) => (e) => setForm((f) => ({
        ...f, [key]: e.target.type === 'checkbox' ? e.target.checked : e.target.value,
    }));

    const act = async (fn) => {
        setBusy(true);
        setError('');
        try {
            await fn();
            await load();
            return true;
        } catch (err) {
            setError(err.message);
            return false;
        } finally {
            setBusy(false);
        }
    };

    const create = async (e) => {
        e.preventDefault();
        if (await act(() => adminAPI.discounts.create(token, form))) setForm(EMPTY);
    };

    const number = (key, extra = {}) => (
        <input className="ret-note" type="number" inputMode="numeric" min="1" step="1" value={form[key]} onChange={set(key)} {...extra} />
    );

    return (
        <>
            {error && <p className="dash-error">{error}</p>}

            <h2 className="dash-subtitle">NEW CODE</h2>
            <form className="disc-form" onSubmit={create}>
                <Field label="CODE" hint="3 to 24 letters or numbers, like FESTIVE10.">
                    <input className="ret-note" value={form.code} required maxLength={24}
                        onChange={(e) => setForm((f) => ({ ...f, code: e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '') }))} />
                </Field>
                <Field label="TAKES OFF">
                    <select className="ret-note disc-select" value={form.kind} onChange={set('kind')}>
                        <option value="percent">A PERCENTAGE</option>
                        <option value="amount">A FIXED AMOUNT (RS.)</option>
                    </select>
                </Field>
                <Field label={form.kind === 'percent' ? 'PERCENT OFF' : 'RUPEES OFF'}>
                    {number('value', { required: true, max: form.kind === 'percent' ? 90 : undefined })}
                </Field>
                <Field label="MINIMUM ORDER (RS.)" hint={form.kind === 'amount' ? 'Needed: must be more than the amount off.' : 'Optional.'}>
                    {number('minOrder', { required: form.kind === 'amount' })}
                </Field>
                {form.kind === 'percent' && (
                    <Field label="MOST IT CAN TAKE OFF (RS.)" hint="Optional.">{number('maxDiscount')}</Field>
                )}
                <Field label="LAST DAY" hint="Optional. Works until the end of that day.">
                    <input className="ret-note disc-select" type="date" value={form.endsOn} onChange={set('endsOn')} />
                </Field>
                <Field label="TOTAL USES" hint="Optional. Across all customers.">{number('maxUses')}</Field>
                <div className="disc-checks">
                    <label><input type="checkbox" checked={form.oncePerCustomer} onChange={set('oncePerCustomer')} /> ONCE PER CUSTOMER</label>
                    <label><input type="checkbox" checked={form.firstOrderOnly} onChange={set('firstOrderOnly')} /> FIRST ORDER ONLY</label>
                    <label><input type="checkbox" checked={form.showInBag} onChange={set('showInBag')} /> SHOW IN THE SHOPPING BAG</label>
                </div>
                <button className="ret-btn" type="submit" disabled={busy}>CREATE CODE</button>
            </form>
            <p className="dash-note">
                Comes off the items, not the delivery charge. One code per order. Everyone can see a code shown in the
                shopping bag, so hide one that is only for some people. It still works when typed.
            </p>

            <h2 className="dash-subtitle">CODES</h2>
            {codes?.length === 0 && <p className="dash-note">NONE YET.</p>}
            {codes?.map((c) => {
                const state = !c.active ? ['OFF', 'rejected'] : c.expired ? ['EXPIRED', 'rejected']
                    : c.maxUses && c.uses >= c.maxUses ? ['ALL USED', 'rejected'] : ['ON', 'approved'];
                return (
                    <article key={c.id} className="ret-card">
                        <header className="ret-head">
                            <span className="ret-order">{c.code}</span>
                            <span className="ret-product">{c.label.toUpperCase()}</span>
                            <span className={`ret-status ret-status--${state[1]}`}>{state[0]}</span>
                        </header>
                        <dl className="ret-meta">
                            <div><dt>USED</dt><dd>{c.uses}{c.maxUses ? ` OF ${c.maxUses}` : ''}</dd></div>
                            <div><dt>GIVEN AWAY</dt><dd>{rs(c.givenPaise)}</dd></div>
                            <div><dt>SALES WITH IT</dt><dd>{rs(c.salesPaise)}</dd></div>
                            <div><dt>LAST DAY</dt><dd>{c.endsAt ? day(c.endsAt) : 'NO END DATE'}</dd></div>
                            <div><dt>RULES</dt><dd>{[
                                c.terms, c.oncePerCustomer && 'once per customer', c.firstOrderOnly && 'first order only',
                            ].filter(Boolean).join(' · ').toUpperCase() || 'NONE'}</dd></div>
                            <div><dt>SHOPPING BAG</dt><dd>{!c.showInBag ? 'HIDDEN' : state[0] === 'ON' ? 'SHOWN THERE' : 'NOT WHILE ' + state[0]}</dd></div>
                            <div><dt>WELCOME EMAIL</dt><dd>{c.inWelcomeEmail ? 'OFFERED THERE' : 'NO'}</dd></div>
                        </dl>
                        <div className="ret-actions">
                            <button className="ret-btn ret-btn--ghost" disabled={busy}
                                onClick={() => act(() => adminAPI.discounts.update(token, c.id, { active: !c.active }))}>
                                {c.active ? 'SWITCH OFF' : 'SWITCH ON'}
                            </button>
                            <button className="ret-btn ret-btn--ghost" disabled={busy}
                                onClick={() => act(() => adminAPI.discounts.update(token, c.id, { showInBag: !c.showInBag }))}>
                                {c.showInBag ? 'HIDE FROM BAG' : 'SHOW IN BAG'}
                            </button>
                            <button className="ret-btn ret-btn--ghost" disabled={busy}
                                onClick={() => {
                                    if (!c.inWelcomeEmail && !window.confirm(
                                        `Offer ${c.code} (${c.label}) in the welcome email?\n\nEveryone who signs up from now on will be sent it. It replaces any other code offered there.`
                                    )) return;
                                    act(() => adminAPI.discounts.update(token, c.id, { inWelcomeEmail: !c.inWelcomeEmail }));
                                }}>
                                {c.inWelcomeEmail ? 'TAKE OUT OF WELCOME EMAIL' : 'OFFER IN WELCOME EMAIL'}
                            </button>
                            {c.uses === 0 && (
                                <button className="ret-btn ret-btn--ghost" disabled={busy}
                                    onClick={() => window.confirm(`Delete ${c.code}?`) && act(() => adminAPI.discounts.remove(token, c.id))}>
                                    DELETE
                                </button>
                            )}
                        </div>
                    </article>
                );
            })}
        </>
    );
};

export default AdminDiscounts;
