import React, { useState, useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { authAPI } from '../lib/api';
import Seo from '../components/Seo';
import './SetPassword.css';

/**
 * Set a password from the link in the migration email.
 *
 * Reached only from that email, by customers who already have an account.
 * Shopify will not export its password hashes, so these are exactly the
 * people whose credential we can never capture by hashing at signup — they
 * have to choose one once, deliberately, and this is where.
 *
 * The token in the URL stands in for a session: the customer cannot sign in
 * yet, which is the whole problem being solved. It is checked before the
 * form is shown, so nobody types a password into a page that was going to
 * reject it, and the address it belongs to is displayed so that a link
 * forwarded to the wrong person is obvious to that person.
 *
 * Also the landing page for our own password-reset email, mounted at
 * /account/new-password with `reset`. The act is identical — prove you can
 * read the inbox, then choose a password — and one tested page is worth more
 * than two that drift. The only thing that differs is what to do about an
 * expired link: a customer who asked for a reset can simply ask again, while
 * one who was sent a migration link has nothing to ask from.
 *
 * @param {{reset?: boolean}} props
 */
const SetPassword = ({ reset = false }) => {
    const [searchParams] = useSearchParams();
    const token = searchParams.get('t') || '';

    const [state, setState] = useState('checking');   // checking | ready | expired | done
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [confirm, setConfirm] = useState('');
    const [error, setError] = useState('');
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        let alive = true;
        (async () => {
            if (!token) { setState('expired'); return; }
            try {
                const data = await authAPI.passwordSetupCheck(token);
                if (!alive) return;
                setEmail(data.email || '');
                setState('ready');
            } catch {
                // Every failure looks the same here on purpose — unknown,
                // expired and already-used are one message, because the
                // customer does the same thing in all three cases.
                if (alive) setState('expired');
            }
        })();
        return () => { alive = false; };
    }, [token]);

    const submit = async (e) => {
        e.preventDefault();
        setError('');
        if (password.length < 8) {
            setError('Please choose a password of at least 8 characters.');
            return;
        }
        if (password !== confirm) {
            setError('Those two passwords do not match.');
            return;
        }
        setSaving(true);
        try {
            await authAPI.passwordSetupComplete(token, password);
            setState('done');
        } catch (err) {
            if (err.status === 410) {
                setState('expired');
            } else {
                setError(err.message || 'We could not save that password. Please try again.');
            }
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="sp-page">
            <Seo title={reset ? 'RESET PASSWORD | MORBEI' : 'SET YOUR PASSWORD | MORBEI'} noindex />
            <div className="sp-box">
                <h1 className="sp-title">{reset ? 'CHOOSE A NEW PASSWORD' : 'SET YOUR PASSWORD'}</h1>
                <div className="sp-rule" />

                {state === 'checking' && <p className="sp-body">CHECKING YOUR LINK…</p>}

                {state === 'expired' && (
                    <>
                        <p className="sp-body">
                            This link has expired or has already been used. Links are good for a
                            single use, which is what stops an old email in an inbox from
                            remaining a way into your account.
                        </p>
                        {reset ? (
                            <>
                                <p className="sp-body">
                                    Ask for another from the sign-in page and we will send a fresh one.
                                </p>
                                <Link className="sp-link" to="/profile">BACK TO SIGN IN</Link>
                            </>
                        ) : (
                            <>
                                <p className="sp-body">
                                    Write to us and we will send a fresh one.
                                </p>
                                <Link className="sp-link" to="/contact">CONTACT US</Link>
                            </>
                        )}
                    </>
                )}

                {state === 'done' && (
                    <>
                        <p className="sp-body">
                            Your password is set. You can sign in with it now.
                        </p>
                        <Link className="sp-link" to="/profile">SIGN IN</Link>
                    </>
                )}

                {state === 'ready' && (
                    <form onSubmit={submit} className="sp-form">
                        {/* Shown so that someone who was forwarded this link can
                            see it is not their account before setting anything. */}
                        <p className="sp-body">
                            Choose a password for <span className="sp-email">{email}</span>
                        </p>

                        {/* autoComplete tells a password manager this is a new
                            credential to offer to generate and save, rather than
                            one to fill from what it already has. */}
                        <input
                            className="sp-input"
                            type="password"
                            placeholder="NEW PASSWORD"
                            autoComplete="new-password"
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            minLength={8}
                            required
                        />
                        <input
                            className="sp-input"
                            type="password"
                            placeholder="CONFIRM PASSWORD"
                            autoComplete="new-password"
                            value={confirm}
                            onChange={(e) => setConfirm(e.target.value)}
                            minLength={8}
                            required
                        />

                        {error && <p className="sp-error">{error}</p>}

                        <button className="sp-btn" type="submit" disabled={saving}>
                            {saving ? 'SAVING…' : 'SAVE PASSWORD'}
                        </button>
                    </form>
                )}
            </div>
        </div>
    );
};

export default SetPassword;
