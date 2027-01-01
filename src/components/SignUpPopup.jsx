import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { paymentAPI, hasRecoverableSession } from '../lib/api';
import { useCustomer } from '../hooks/useCustomer';
import { useGlobalLoading } from '../context/LoadingContext';
import { useDialogFocus } from '../hooks/useDialogFocus';
import { offerDiscountCode } from '../hooks/useDiscountCode';
import { useNewsletter } from '../hooks/useNewsletter';
import { getConsent, onConsentChange } from '../lib/consent';
import './SignUpPopup.css';

/**
 * The first-order offer, once, to a visitor who is not signed in. SIGN UP
 * puts the email on the newsletter list, as the small print says, and goes on
 * to the CREATE YOUR ACCOUNT page with it filled in.
 *
 * What it promises comes from the server: the first-order code that is on
 * and shown in the bag. With no such code there is no popup.
 *
 * It waits its turn: first the cookie question, which on a phone covers what
 * the popup leaves free, then some time to look at what they came for, and
 * never over something they have opened or are typing in.
 */

const SEEN_KEY = 'morbei_signup_popup';
// While looking around the shop. Not over a bag, a payment, a return, or a
// page somebody opened from an email.
const PAGES = /^\/(?:$|shop(?:\/|$)|product\/|about\/?$)/;
// From answering the cookie question, or from arriving if that was done before.
const LOOK_AROUND_MS = 15000;
// On every page, long enough to see where they have arrived.
const WAIT_MS = 1200;

// The menu, search, the bag, filters, the sizes on a phone, a photo, a dialog.
const OPEN = [
    '.menu-overlay.open', '.nav-search-container.active', '.cart-panel.open', '.side-panel.open',
    '.pd-mobile-product-sizes.visible', '.pd-lightbox-overlay', '[aria-modal="true"]',
].join();
const inTheMiddleOfSomething = () => Boolean(
    document.querySelector(OPEN) || document.activeElement?.matches('input, textarea, select')
);

const wasSeen = () => {
    try { return Boolean(localStorage.getItem(SEEN_KEY)); } catch { return false; }
};

const Popup = ({ offer, onClose, onSignUp }) => {
    const [email, setEmail] = useState('');
    const dialog = useDialogFocus(onClose);

    return (
        <div className="signup-popup-backdrop" onClick={onClose}>
            <div className="signup-popup" role="dialog" aria-modal="true" aria-labelledby="signup-popup-title"
                tabIndex={-1} {...dialog} onClick={(e) => e.stopPropagation()}>
                <button type="button" className="signup-popup-close" onClick={onClose} aria-label="Close">
                    <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round">
                        <line x1="1" y1="1" x2="19" y2="19" />
                        <line x1="19" y1="1" x2="1" y2="19" />
                    </svg>
                </button>
                <div className="signup-popup-main">
                    <h2 id="signup-popup-title">ENJOY {offer.amount} ON YOUR FIRST ORDER</h2>
                    <p>+FREE SHIPPING &amp; RETURNS</p>
                    {offer.terms && <p className="signup-popup-terms">{offer.terms}</p>}
                    <form onSubmit={(e) => { e.preventDefault(); onSignUp(email.trim()); }}>
                        <label className="visually-hidden" htmlFor="signup-popup-email">Email</label>
                        <input id="signup-popup-email" type="email" placeholder="EMAIL" autoComplete="email" required
                            value={email} onChange={(e) => setEmail(e.target.value)} />
                        <button type="submit">SIGN UP</button>
                    </form>
                </div>
                <p className="signup-popup-legal">
                    By entering your email, you agree to our{' '}
                    <Link to="/terms" target="_blank">Terms and Conditions</Link> &amp;{' '}
                    <Link to="/privacy" target="_blank">Privacy Policy</Link> including receipt of emails and
                    promotions. You can unsubscribe at any time.
                </p>
            </div>
        </div>
    );
};

const SignUpPopup = () => {
    const { customer, loading } = useCustomer();
    const { loading: pageLoading } = useGlobalLoading();
    const location = useLocation();
    const navigate = useNavigate();
    const { subscribe } = useNewsletter('popup');
    const [seen, setSeen] = useState(wasSeen);
    const [offer, setOffer] = useState(null);
    // When they were free to look around. Null until the cookie question is answered.
    const [since, setSince] = useState(() => (getConsent() === null ? null : Date.now()));
    useEffect(() => onConsentChange(() => setSince((at) => at ?? Date.now())), []);

    // A guest who has checked out has a session too, and has had a first order.
    const wanted = !seen && !loading && !customer && PAGES.test(location.pathname) && !hasRecoverableSession();

    useEffect(() => {
        if (!wanted || since === null || offer || pageLoading) return undefined;
        let gone = false;
        let timer;
        let found;
        const look = async () => {
            if (Date.now() - since >= LOOK_AROUND_MS && !inTheMiddleOfSomething()) {
                found ??= await paymentAPI.firstOrderOffer().then((r) => r.offer, () => null);
                if (gone || !found) return;
                // They may have opened something while the server was asked.
                if (!inTheMiddleOfSomething()) { setOffer(found); return; }
            }
            timer = setTimeout(look, 1000);
        };
        timer = setTimeout(look, WAIT_MS);
        return () => { gone = true; clearTimeout(timer); };
    }, [wanted, since, offer, pageLoading]);

    // Once open it stays, whatever loads underneath: an email may be half typed.
    if (!wanted || !offer) return null;

    const done = () => {
        try { localStorage.setItem(SEEN_KEY, new Date().toISOString()); } catch { /* blocked: asked again next time */ }
        setSeen(true);
    };

    const signUp = (email) => {
        done();
        offerDiscountCode(offer.code);
        subscribe(email); // not waited for; making the account tries again
        // Back to what they were looking at once the account is made.
        navigate('/profile', { state: { signUpEmail: email, from: location.pathname + location.search } });
    };

    return <Popup offer={offer} onClose={done} onSignUp={signUp} />;
};

export default SignUpPopup;
