import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { paymentAPI, hasRecoverableSession } from '../lib/api';
import { useCustomer } from '../hooks/useCustomer';
import { useGlobalLoading } from '../context/LoadingContext';
import { useDialogFocus } from '../hooks/useDialogFocus';
import { offerDiscountCode } from '../hooks/useDiscountCode';
import { useNewsletter } from '../hooks/useNewsletter';
import './SignUpPopup.css';

/**
 * The first-order offer, once, to a visitor who is not signed in. SIGN UP
 * puts the email on the newsletter list, as the small print says, and goes on
 * to the CREATE YOUR ACCOUNT page with it filled in.
 *
 * What it promises comes from the server: the first-order code that is on
 * and shown in the bag. With no such code there is no popup.
 */

const SEEN_KEY = 'morbei_signup_popup';
// While looking around the shop. Not over a bag, a payment, a return, or a
// page somebody opened from an email.
const PAGES = /^\/(?:$|shop(?:\/|$)|product\/|about\/?$)/;
// Long enough to see where they have arrived.
const WAIT_MS = 1200;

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

    // A guest who has checked out has a session too, and has had a first order.
    const wanted = !seen && !loading && !customer && PAGES.test(location.pathname) && !hasRecoverableSession();

    useEffect(() => {
        if (!wanted || offer || pageLoading) return undefined;
        let gone = false;
        const timer = setTimeout(() => {
            paymentAPI.firstOrderOffer().then((r) => { if (!gone) setOffer(r.offer); }, () => {});
        }, WAIT_MS);
        return () => { gone = true; clearTimeout(timer); };
    }, [wanted, offer, pageLoading]);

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
