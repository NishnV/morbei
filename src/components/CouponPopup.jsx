import React, { useEffect, useRef, useState } from 'react';
import { paymentAPI } from '../lib/api';
import { linesForServer } from '../hooks/useDiscountCode';
import './ui/Modal.css';
import './CouponPopup.css';

/**
 * The codes on offer for this bag, and a box for one that is not listed.
 * One the bag cannot use yet is greyed out and says what it needs.
 *
 * `coupon` is what useDiscountCode returned to the page. Mounted only while open.
 */

const day = (iso) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' });

const CouponPopup = ({ lines, coupon, onClose }) => {
    const { applied, error, busy, apply, remove } = coupon;
    const [codes, setCodes] = useState(null);
    const [failed, setFailed] = useState('');
    const [typed, setTyped] = useState('');
    const boxRef = useRef(null);

    const bag = JSON.stringify(linesForServer(lines));
    useEffect(() => {
        let gone = false;
        paymentAPI.coupons(JSON.parse(bag)).then(
            (r) => { if (!gone) setCodes(r.codes); },
            (err) => { if (!gone) setFailed(err.message); }
        );
        return () => { gone = true; };
    }, [bag]);

    // The keyboard goes into the popup, and back to the button afterwards.
    useEffect(() => {
        const before = document.activeElement;
        boxRef.current?.focus();
        return () => before?.focus?.();
    }, []);

    const onKeyDown = (e) => {
        if (e.key === 'Escape') { onClose(); return; }
        if (e.key !== 'Tab') return;
        const stops = [...boxRef.current.querySelectorAll('button:not(:disabled), input:not(:disabled)')];
        const [first, last] = [stops[0], stops[stops.length - 1]];
        if (e.shiftKey && [first, boxRef.current].includes(document.activeElement)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };

    const use = async (code) => { if (await apply(code)) onClose(); };

    return (
        <div className="morbei-modal-backdrop" onClick={onClose}>
            <div className="morbei-modal coupon-popup" role="dialog" aria-modal="true" aria-labelledby="coupon-title"
                tabIndex={-1} ref={boxRef} onKeyDown={onKeyDown} onClick={(e) => e.stopPropagation()}>
                <button type="button" className="coupon-close" onClick={onClose} aria-label="Close">
                    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round">
                        <line x1="2" y1="2" x2="18" y2="18" />
                        <line x1="18" y1="2" x2="2" y2="18" />
                    </svg>
                </button>
                <h3 className="morbei-modal-title" id="coupon-title">COUPONS</h3>

                <form className="coupon-form" onSubmit={(e) => { e.preventDefault(); use(typed); }}>
                    <label className="visually-hidden" htmlFor="coupon-code">Coupon code</label>
                    <input id="coupon-code" value={typed} placeholder="COUPON CODE" maxLength={24}
                        autoComplete="off" autoCapitalize="characters" spellCheck={false}
                        onChange={(e) => setTyped(e.target.value.toUpperCase())} />
                    <button type="submit" disabled={busy || !typed.trim()}>APPLY</button>
                </form>
                {error && <p className="coupon-error" role="alert">{error}</p>}

                {failed && <p className="coupon-note">{failed}</p>}
                {!failed && !codes && <p className="coupon-note">LOADING…</p>}
                {codes?.length === 0 && <p className="coupon-note">NO COUPONS RIGHT NOW. IF YOU HAVE A CODE, TYPE IT ABOVE.</p>}
                {codes?.length > 0 && (
                    <ul className="coupon-list">
                        {codes.map((c) => {
                            const on = applied?.code === c.code;
                            const terms = [c.terms, c.endsAt && `until ${day(c.endsAt)}`].filter(Boolean).join(' · ');
                            return (
                                <li key={c.code} className={`coupon${c.eligible ? '' : ' coupon--off'}`}>
                                    <div className="coupon-text">
                                        <strong>{c.code}</strong>
                                        <span>{c.label}</span>
                                        {terms && <span className="coupon-terms">{terms}</span>}
                                        {c.eligible
                                            ? <span className="coupon-saves">You save Rs. {c.discountRupees.toLocaleString('en-IN')}</span>
                                            : <span className="coupon-reason">{c.reason}</span>}
                                    </div>
                                    <button type="button" className="coupon-use" disabled={busy || !c.eligible}
                                        aria-label={`${on ? 'Remove' : 'Apply'} ${c.code}`}
                                        onClick={() => (on ? remove() : use(c.code))}>
                                        {on ? 'REMOVE' : 'APPLY'}
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </div>
        </div>
    );
};

export default CouponPopup;
