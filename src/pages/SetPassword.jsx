import React, { useState, useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { authAPI } from '../lib/api';
import Seo from '../components/Seo';
import './SetPassword.css';

/**
 * Choose a new password from the link in our own reset email.
 *
 * The token in the URL stands in for a session: the customer cannot sign in
 * yet, which is the whole problem being solved. It is checked before the
 * form is shown, so nobody types a password into a page that was going to
 * reject it, and the address it belongs to is displayed so that a link
 * forwarded to the wrong person is obvious to that person.
 */
const SetPassword = () => {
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
            <Seo title="RESET PASSWORD | MORBEI" noindex />
            <div className="sp-box">
                <h1 className="sp-title">CHOOSE A NEW PASSWORD</h1>
                <div className="sp-rule" />

                {state === 'checking' && <p className="sp-body">CHECKING YOUR LINK…</p>}

                {state === 'expired' && (
                    <>
                        <p className="sp-body">
                            This link has expired or has already been used. Links are good for a
                            single use, which is what stops an old email in an inbox from
                            remaining a way into your account.
                        </p>
                        <p className="sp-body">
                            Ask for another from the sign-in page and we will send a fresh one.
                        </p>
                        <Link className="sp-link" to="/profile">BACK TO SIGN IN</Link>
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
