import React, { useState } from 'react';
import { useCustomer } from '../hooks/useCustomer';
import { ordersAPI, authAPI, emailProofFor } from '../lib/api';
import { getStatusLabel } from '../utils/orderStatus';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import './Profile.css';
import '../styles/verify.css';
import SiteImage from '../components/SiteImage';
import PasswordField from '../components/PasswordField';
import GoogleButton from '../components/GoogleButton';
import { isGoogleReturn, takeGoogleReturn } from '../lib/googleSignIn';

/** The six digits from the email, at sign-up and at sign-in. */
const EmailCode = ({ title, note, code, setCode, busy, onSubmit, onAgain, onChangeEmail }) => (
    <div className="co-verify">
        <p className="co-verify-title">{title}</p>
        {note && <p className="co-verify-note">{note}</p>}
        <div className="co-verify-row">
            <label className="visually-hidden" htmlFor="pr-code">Six-digit code</label>
            <input
                id="pr-code"
                className="profile-auth-input co-verify-input"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
                onKeyDown={(e) => { if (e.key === 'Enter') onSubmit(); }}
                placeholder="6-DIGIT CODE"
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
            />
            <button type="button" className="co-verify-btn" disabled={busy} onClick={onSubmit}>
                {busy ? 'CHECKING…' : 'CONFIRM'}
            </button>
        </div>
        <div className="co-verify-row">
            <button type="button" className="co-verify-link" disabled={busy} onClick={onAgain}>SEND IT AGAIN</button>
            <button type="button" className="co-verify-link" onClick={onChangeEmail}>CHANGE EMAIL</button>
        </div>
    </div>
);

const Profile = () => {
    const {
        customer, loading,
        login, loginWithGoogle, signUp, logout, recoverPassword,
        addAddress, updateAddress, deleteAddress, setDefaultAddress
    } = useCustomer();
    const navigate = useNavigate();
    const location = useLocation();

    // Set when we redirected someone here mid-task (checkout needs a session).
    // Send them back the moment they're signed in rather than stranding them
    // on the account page to find their own way.
    const returnTo = location.state?.from || null;
    const returnToRef = React.useRef(returnTo);
    React.useEffect(() => {
        if (customer && returnToRef.current) {
            const dest = returnToRef.current;
            returnToRef.current = null;
            navigate(dest, { replace: true });
        }
    }, [customer, navigate]);

    // Orders come from our own backend rather than customer.orders. The Shopify
    // customer record carries fulfillmentStatus only, which cannot tell a
    // shipped order from a delivered one — it reported FULFILLED forever.
    const [orders, setOrders] = useState([]);
    React.useEffect(() => {
        if (!customer) return;
        ordersAPI.list().then(setOrders).catch(() => setOrders([]));
    }, [customer]);

    // From the sign-up popup: the email typed there. It is on the newsletter
    // list already, so that address is not asked about it again.
    const popupEmail = location.state?.signUpEmail || '';
    const [view, setView] = useState(() => (location.state?.from && !popupEmail ? 'login' : 'signup')); // login | signup | recover
    const [form, setForm] = useState({ name: '', email: popupEmail, password: '', phone: '', notify: false });
    const onList = Boolean(popupEmail) && form.email.trim().toLowerCase() === popupEmail.toLowerCase();
    const [message, setMessage] = useState('');
    const [addrForm, setAddrForm] = useState({ firstName: '', lastName: '', address1: '', address2: '', city: '', province: '', zip: '', country: 'India', phone: '' });
    const [addrMessage, setAddrMessage] = useState('');
    const [editingAddr, setEditingAddr] = useState(null); // null = hidden, 'new' = add, id = edit
    const [addrLoading, setAddrLoading] = useState(false);

    const handleChange = (e) => {
        const { name, value, type, checked } = e.target;
        setForm(prev => ({ ...prev, [name]: type === 'checkbox' ? checked : value }));
    };

    const handleLogin = async (e) => {
        e.preventDefault();
        setMessage('');
        try {
            await login(form.email, form.password);
        } catch (err) {
            // An account whose password we never had: the server has just
            // mailed a code, which leads to choosing one.
            if (err.data?.codeNeeded) {
                setVerifyCode('');
                setNewPassword('');
                setFirstTime({ email: form.email.trim(), step: 'code', google: Boolean(err.data.google) });
                return;
            }
            setMessage(err.message || 'Login failed');
        }
    };

    /**
     * Confirming the address before an account is made of it.
     *
     * An account whose email is a typo is worse than no account: the welcome
     * never arrives, password recovery is impossible, and every order placed
     * from it notifies nobody — which is how one customer's order went
     * entirely unacknowledged. Shopify will happily create the account
     * either way, so the check has to happen before it is asked to.
     *
     * The address is remembered once proved, so this is a one-time step and
     * checkout will not ask for it again.
     */
    const [verifyFor, setVerifyFor] = useState(null);
    const [verifyCode, setVerifyCode] = useState('');
    const [verifyBusy, setVerifyBusy] = useState(false);
    const [suggestion, setSuggestion] = useState(null);
    // Held so the code step can finish the job the form started.
    const pendingSignUp = React.useRef(null);

    const startVerification = async (email) => {
        setVerifyBusy(true);
        setSuggestion(null);
        try {
            // This browser already entered a code for this address — at
            // checkout a moment ago, say. Nothing more to ask.
            if (emailProofFor(email)) return true;
            // 'signup' always sends one. An address that verified once is
            // not proof that the person here now is its owner.
            const r = await authAPI.sendCode(email, 'signup');
            if (r.verified) return true;      // an older server; nothing sent
            setVerifyFor(email);
            setMessage(`We sent a six-digit code to ${email}.`);
            return false;
        } catch (err) {
            if (err.data?.suggestion) setSuggestion(err.data.suggestion);
            setMessage(err.message || 'Could not send the code.');
            return false;
        } finally {
            setVerifyBusy(false);
        }
    };

    const submitCode = async () => {
        const code = verifyCode.trim();
        if (!/^[0-9]{6}$/.test(code)) { setMessage('Enter the six digits from the email.'); return; }
        setVerifyBusy(true);
        try {
            await authAPI.verifyEmail(verifyFor, code, 'signup');
            setVerifyFor(null);
            setVerifyCode('');
            setMessage('');
            // Finish what they asked for rather than making them fill the
            // form in again.
            if (pendingSignUp.current) await signUp(pendingSignUp.current);
        } catch (err) {
            setMessage(err?.status ? signUpMessage(err) : (err?.message || 'That code is not right.'));
        } finally {
            setVerifyBusy(false);
        }
    };

    // Signing in to an account that has no password with us: { email, step },
    // where step is 'code' and then 'password'. Null the rest of the time.
    const [firstTime, setFirstTime] = useState(null);
    const [newPassword, setNewPassword] = useState('');

    const sendFirstCode = async (email) => {
        setVerifyBusy(true);
        setMessage('');
        try {
            await authAPI.sendCode(email, 'signin');
            setMessage('We sent you a new code.');
        } catch (err) {
            setMessage(err.message || 'Could not send the code.');
        } finally {
            setVerifyBusy(false);
        }
    };

    const submitFirstCode = async () => {
        const code = verifyCode.trim();
        if (!/^[0-9]{6}$/.test(code)) { setMessage('Enter the six digits from the email.'); return; }
        setVerifyBusy(true);
        try {
            await authAPI.verifyEmail(firstTime.email, code, 'signin');
            setMessage('');
            setFirstTime({ ...firstTime, step: 'password' });
        } catch (err) {
            setMessage(err.message || 'That code is not right.');
        } finally {
            setVerifyCode('');
            setVerifyBusy(false);
        }
    };

    const submitFirstPassword = async (e) => {
        e.preventDefault();
        if (newPassword.length < 8) {
            setMessage('Please choose a password of at least 8 characters.');
            return;
        }
        setVerifyBusy(true);
        setMessage('');
        const { email } = firstTime;
        try {
            await authAPI.firstPassword(email, newPassword);
        } catch (err) {
            setVerifyBusy(false);
            // Too long since the code was entered: that step again.
            if (err.status === 428) {
                setFirstTime({ email, step: 'code' });
                sendFirstCode(email);
            } else if (err.message === 'noAccount') {
                setMessage('We could not find that account. Please contact us and we will sort it out.');
            } else {
                if (err.status === 409) setFirstTime(null); // it has one by now
                setMessage(err.message);
            }
            return;
        }
        try {
            await login(email, newPassword);
        } catch {
            setForm((p) => ({ ...p, password: '' }));
            setMessage('Your password is saved. Please log in with it.');
        }
        setFirstTime(null);
        setNewPassword('');
        setVerifyBusy(false);
    };

    // Back from Google. While its answer is being checked there is nothing to
    // fill in, and `googleCode` is the code step for an address that Google
    // does not run the mailbox of: { email, pending, acceptsMarketing }.
    const [googleBusy, setGoogleBusy] = useState(isGoogleReturn);
    const [googleCode, setGoogleCode] = useState(null);
    React.useEffect(() => {
        const back = takeGoogleReturn();
        if (!back) return;
        navigate('/profile', { replace: true }); // the code out of the address bar
        const { trip, code, error } = back;
        returnToRef.current = trip.from || null;
        if (trip.view) setView(trip.view);
        if (!code) {
            setMessage(error);
            setGoogleBusy(false);
            return;
        }
        const { acceptsMarketing } = trip;
        loginWithGoogle({ code, verifier: trip.verifier, acceptsMarketing })
            .catch((err) => {
                if (err.status === 428) setGoogleCode({ email: err.data.email, pending: err.data.pending, acceptsMarketing });
                else setMessage(err.message);
            })
            .finally(() => setGoogleBusy(false));
        // Once, when the page opens.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const submitGoogleCode = async () => {
        const code = verifyCode.trim();
        if (!/^[0-9]{6}$/.test(code)) { setMessage('Enter the six digits from the email.'); return; }
        setVerifyBusy(true);
        setMessage('');
        try {
            await authAPI.verifyEmail(googleCode.email, code, 'signup');
            await loginWithGoogle(googleCode);
            setGoogleCode(null);
        } catch (err) {
            setMessage(err.message);
        } finally {
            setVerifyCode('');
            setVerifyBusy(false);
        }
    };

    const resendGoogleCode = async () => {
        setVerifyBusy(true);
        try {
            await authAPI.sendCode(googleCode.email, 'signup');
            setMessage('We sent you a new code.');
        } catch (err) {
            setMessage(err.message);
        } finally {
            setVerifyBusy(false);
        }
    };

    const googleTrip = { from: returnToRef.current, view, acceptsMarketing: view === 'signup' && form.notify };

    const useSuggestion = async () => {
        const fixed = suggestion;
        setForm((p) => ({ ...p, email: fixed }));
        if (pendingSignUp.current) pendingSignUp.current.email = fixed;
        setSuggestion(null);
        setMessage('');
        await startVerification(fixed);
    };

    /**
     * What a failed signup should say.
     *
     * The server enforces the email check now, so 428 can reach here even
     * though the form asked for a code first — an expired verification, or a
     * tab left open. It is not an error to report; it is the code box again.
     */
    const signUpMessage = (err) => {
        if (err?.status === 428) {
            // Send the code as well as asking for it. This used to put the
            // code box on screen without one having gone out.
            startVerification(pendingSignUp.current?.email || form.email);
            return 'Please confirm your email to finish creating your account.';
        }
        if (err?.status === 409 || err?.message === 'accountExists') {
            return 'An account already exists with this email. Please sign in instead.';
        }
        if (err?.data?.suggestion) setSuggestion(err.data.suggestion);
        return err?.message || 'Sign up failed';
    };

    const handleSignUp = async (e) => {
        e.preventDefault();
        setMessage('');
        const nameParts = form.name.trim().split(/\s+/);
        const firstName = nameParts[0] || '';
        const lastName = nameParts.slice(1).join(' ') || '';
        if (!firstName || !lastName) {
            setMessage('Please enter your full name (first and last).');
            return;
        }
        // The server's rule. Checked here, before a code is sent: the field
        // used to allow five, so a six-character password went through the
        // whole email step and was only then turned down.
        if (form.password.length < 8) {
            setMessage('Please choose a password of at least 8 characters.');
            return;
        }
        // Before Shopify is asked to make anything. An account created
        // against an unreachable address cannot be undone by the customer.
        pendingSignUp.current = {
            email: form.email,
            password: form.password,
            firstName,
            lastName,
            phone: form.phone ? `+91${form.phone}` : undefined,
            acceptsMarketing: form.notify || onList,
        };
        if (!(await startVerification(form.email))) return;
        try {
            await signUp({
                email: form.email,
                password: form.password,
                firstName,
                lastName,
                phone: form.phone ? `+91${form.phone}` : undefined,
                acceptsMarketing: form.notify || onList
            });
        } catch (err) {
            setMessage(signUpMessage(err));
        }
    };

    const handleRecover = async (e) => {
        e.preventDefault();
        setMessage('');
        // Same reply whether or not the address has an account. Shopify's
        // customerRecover answers UNIDENTIFIED_CUSTOMER for an unknown email,
        // and echoing that here would let anyone test addresses against the
        // customer list one at a time.
        try {
            await recoverPassword(form.email);
        } catch {
            // swallowed on purpose — see above
        }
        setMessage('If that email has an account, a reset link is on its way.');
    };

    const handleLogout = async () => {
        await logout();
        setView('signup');
        setForm({ name: '', email: '', password: '', phone: '', notify: false });
    };

    const openAddAddr = () => {
        setAddrForm({ firstName: '', lastName: '', address1: '', address2: '', city: '', province: '', zip: '', country: 'India', phone: '' });
        setAddrMessage('');
        setEditingAddr('new');
    };

    const openEditAddr = (addr) => {
        setAddrForm({
            firstName: addr.firstName || '',
            lastName: addr.lastName || '',
            address1: addr.address1 || '',
            address2: addr.address2 || '',
            city: addr.city || '',
            province: addr.province || '',
            zip: addr.zip || '',
            country: addr.country || 'India',
            phone: addr.phone || '',
        });
        setAddrMessage('');
        setEditingAddr(addr.id);
    };

    const handleAddrSubmit = async (e) => {
        e.preventDefault();
        setAddrLoading(true);
        setAddrMessage('');
        try {
            if (editingAddr === 'new') {
                await addAddress(addrForm);
            } else {
                await updateAddress(editingAddr, addrForm);
            }
            setEditingAddr(null);
        } catch (err) {
            setAddrMessage(err.message || 'Failed to save address.');
        } finally {
            setAddrLoading(false);
        }
    };

    // Set default and delete, which have no form to show a failure in.
    const changeSaved = async (action, id) => {
        setAddrLoading(true);
        setAddrMessage('');
        try {
            await action(id);
        } catch (err) {
            setAddrMessage(err.message || 'Failed to change address.');
        } finally {
            setAddrLoading(false);
        }
    };

    // If customer is logged in, show profile
    if (customer) {
        const addresses = customer.addresses || [];

        return (
            <div className="profile-account-page">
                <div className="profile-account-container">
                    <div className="profile-account-header">
                        <h1 className="profile-account-title">MY ACCOUNT</h1>
                        <button onClick={handleLogout} className="profile-account-logout">LOGOUT</button>
                    </div>

                    <div className="profile-account-grid">
                        {/* Left column — personal info + orders */}
                        <div className="profile-account-main">
                            <section className="profile-account-section">
                                <div className="profile-section-head">
                                    <h2 className="profile-account-section-title">PERSONAL INFORMATION</h2>
                                </div>
                                <dl className="profile-info-list">
                                    <div className="profile-info-row">
                                        <dt>NAME</dt>
                                        <dd>{customer.firstName} {customer.lastName}</dd>
                                    </div>
                                    <div className="profile-info-row">
                                        <dt>EMAIL</dt>
                                        <dd className="profile-info-lower">{customer.email}</dd>
                                    </div>
                                    {customer.phone && (
                                        <div className="profile-info-row">
                                            <dt>PHONE</dt>
                                            <dd>{customer.phone}</dd>
                                        </div>
                                    )}
                                </dl>
                            </section>

                            <section className="profile-account-section">
                                <div className="profile-section-head">
                                    <h2 className="profile-account-section-title">ORDERS</h2>
                                    {orders.length > 0 && (
                                        <Link to="/order-details" className="profile-section-link">VIEW ALL</Link>
                                    )}
                                </div>

                                {orders.length > 0 ? (
                                    <div className="profile-orders">
                                        {orders.slice(0, 3).map(order => (
                                            <Link key={order.id} to="/order-details" className="profile-order-row">
                                                <div className="profile-order-row-top">
                                                    <span className="profile-order-num">ORDER #{order.orderNumber || order.id}</span>
                                                    <span className="profile-order-total">RS. {Math.round(order.totalAmount).toLocaleString('en-IN')}</span>
                                                </div>
                                                <div className="profile-order-row-bottom">
                                                    <span>{new Date(order.createdAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).toUpperCase()}</span>
                                                    <span className="profile-order-status">{getStatusLabel(order)}</span>
                                                </div>
                                            </Link>
                                        ))}
                                        <Link to="/order-details" className="profile-track-btn">TRACK YOUR ORDERS</Link>
                                    </div>
                                ) : (
                                    <div className="profile-empty">
                                        <p className="profile-empty-text">YOU HAVEN'T PLACED ANY ORDERS YET</p>
                                        <Link to="/shop/all" className="profile-section-link">START SHOPPING</Link>
                                    </div>
                                )}
                            </section>
                        </div>

                        {/* Right column — addresses */}
                        <div className="profile-account-side">
                            <section className="profile-account-section">
                                <div className="profile-section-head">
                                    <h2 className="profile-account-section-title">ADDRESSES</h2>
                                    {editingAddr === null && (
                                        <button onClick={openAddAddr} className="profile-section-link">+ ADD</button>
                                    )}
                                </div>

                                {/* Add / Edit form */}
                                {editingAddr !== null && (
                                    <form onSubmit={handleAddrSubmit} className="profile-addr-form">
                                        {[
                                            { name: 'firstName', placeholder: 'FIRST NAME' },
                                            { name: 'lastName', placeholder: 'LAST NAME' },
                                            { name: 'address1', placeholder: 'ADDRESS LINE 1', full: true },
                                            { name: 'address2', placeholder: 'ADDRESS LINE 2 (OPTIONAL)', full: true },
                                            { name: 'city', placeholder: 'CITY' },
                                            { name: 'province', placeholder: 'STATE / PROVINCE' },
                                            { name: 'zip', placeholder: 'PIN / ZIP CODE' },
                                            { name: 'country', placeholder: 'COUNTRY' },
                                            { name: 'phone', placeholder: 'PHONE', full: true },
                                        ].map(field => (
                                            <input
                                                key={field.name}
                                                name={field.name}
                                                placeholder={field.placeholder}
                                                value={addrForm[field.name]}
                                                onChange={e => setAddrForm(p => ({ ...p, [field.name]: e.target.value }))}
                                                className={`profile-addr-input${field.full ? ' profile-addr-input--full' : ''}`}
                                            />
                                        ))}
                                        {addrMessage && <p className="profile-addr-error">{addrMessage}</p>}
                                        <div className="profile-addr-form-actions">
                                            <button type="submit" disabled={addrLoading} className="profile-addr-save">
                                                {addrLoading ? 'SAVING...' : 'SAVE ADDRESS'}
                                            </button>
                                            <button type="button" onClick={() => setEditingAddr(null)} className="profile-section-link">
                                                CANCEL
                                            </button>
                                        </div>
                                    </form>
                                )}

                                {editingAddr === null && addrMessage && <p className="profile-addr-error" role="alert">{addrMessage}</p>}

                                {addresses.map(addr => (
                                    <div key={addr.id} className="profile-address-card">
                                        {addr.id === customer.defaultAddress?.id && (
                                            <span className="profile-address-default">DEFAULT</span>
                                        )}
                                        <p className="profile-address-name">{addr.firstName} {addr.lastName}</p>
                                        <p className="profile-account-text">{addr.address1}{addr.address2 ? `, ${addr.address2}` : ''}</p>
                                        <p className="profile-account-text">{addr.city}, {addr.province} {addr.zip}</p>
                                        <p className="profile-account-text">{addr.country}</p>
                                        {addr.phone && <p className="profile-account-text">{addr.phone}</p>}
                                        <div className="profile-address-actions">
                                            {addr.id !== customer.defaultAddress?.id && (
                                                <button disabled={addrLoading} onClick={() => changeSaved(setDefaultAddress, addr.id)} className="profile-section-link">SET DEFAULT</button>
                                            )}
                                            <button onClick={() => openEditAddr(addr)} className="profile-section-link">EDIT</button>
                                            <button disabled={addrLoading} onClick={() => changeSaved(deleteAddress, addr.id)} className="profile-section-link">DELETE</button>
                                        </div>
                                    </div>
                                ))}

                                {addresses.length === 0 && editingAddr === null && (
                                    <p className="profile-empty-text">NO ADDRESSES SAVED YET</p>
                                )}
                            </section>
                        </div>
                    </div>
                </div>
            </div>
        );
    }

    // NOT LOGGED IN — auth pages
    return (
        <div className="profile-auth-page">
            {/* Left image panel */}
            <div className="profile-auth-image">
                <SiteImage slot="account-side" fallback="/login-side.webp" alt="MORBEI Fashion" width={1000} widths={[600, 800, 1000, 1200, 1600]} sizes="(max-width: 900px) 100vw, (orientation: portrait) and (max-width: 1200px) 100vw, 50vw" />
            </div>

            {/* Right form panel */}
            <div className="profile-auth-form-panel">
                {googleBusy && (
                    <div className="profile-auth-form-container" role="status">
                        <h1 className="profile-auth-title">SIGNING YOU IN…</h1>
                    </div>
                )}

                {googleCode && (
                    <div className="profile-auth-form-container">
                        <h1 className="profile-auth-title">ONE LAST STEP</h1>
                        {message && <p className="profile-auth-error">{message}</p>}
                        <EmailCode
                            title="CONFIRM YOUR EMAIL"
                            note={<>Enter the code we sent to {googleCode.email}. We only ask this once.</>}
                            code={verifyCode}
                            setCode={setVerifyCode}
                            busy={verifyBusy}
                            onSubmit={submitGoogleCode}
                            onAgain={resendGoogleCode}
                            onChangeEmail={() => { setGoogleCode(null); setVerifyCode(''); setMessage(''); }}
                        />
                    </div>
                )}

                {!googleBusy && !googleCode && view === 'signup' && (
                    <div className="profile-auth-form-container">
                        <h1 className="profile-auth-title">CREATE YOUR ACCOUNT</h1>
                        {message && <p className="profile-auth-error">{message}</p>}
                        {/* The address looks like a near-miss of a common one.
                            Offered, not enforced — somebody really does own
                            the odd-looking domain. */}
                        {suggestion && (
                            <div className="co-verify-row">
                                <button type="button" className="co-verify-btn" disabled={verifyBusy} onClick={useSuggestion}>
                                    USE {suggestion.toUpperCase()}
                                </button>
                                <button type="button" className="co-verify-link" onClick={() => { setSuggestion(null); setMessage(''); }}>
                                    KEEP WHAT I TYPED
                                </button>
                            </div>
                        )}
                        {/* The form is replaced, not supplemented: the account
                            is not created until the code comes back. */}
                        {verifyFor ? (
                            <EmailCode
                                title="CONFIRM YOUR EMAIL"
                                code={verifyCode}
                                setCode={setVerifyCode}
                                busy={verifyBusy}
                                onSubmit={submitCode}
                                onAgain={() => startVerification(verifyFor)}
                                onChangeEmail={() => { setVerifyFor(null); setMessage(''); }}
                            />
                        ) : (
                        <form onSubmit={handleSignUp} className="profile-auth-form">
                            <div className="profile-auth-input-group">
                                <input
                                    name="name"
                                    type="text"
                                    placeholder="YOUR NAME"
                                    value={form.name}
                                    onChange={handleChange}
                                    className="profile-auth-input"
                                    required
                                />
                            </div>
                            <div className="profile-auth-input-group">
                                <input
                                    name="email"
                                    type="email"
                                    placeholder="EMAIL"
                                    value={form.email}
                                    onChange={handleChange}
                                    className="profile-auth-input"
                                    required
                                />
                            </div>
                            <PasswordField
                                value={form.password}
                                onChange={handleChange}
                                autoComplete="new-password"
                                minLength={8}
                            />
                            <div className="profile-auth-phone-row">
                                <span className="profile-auth-country-code">
                                    +91
                                    <svg viewBox="0 0 10 6" fill="none" xmlns="http://www.w3.org/2000/svg">
                                        <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.2"/>
                                    </svg>
                                </span>
                                <input
                                    name="phone"
                                    type="tel"
                                    placeholder="MOBILE"
                                    value={form.phone}
                                    onChange={handleChange}
                                    className="profile-auth-phone-input"
                                />
                            </div>

                            {!onList && <label className="profile-auth-checkbox-row">
                                <input
                                    type="checkbox"
                                    name="notify"
                                    checked={form.notify}
                                    onChange={handleChange}
                                    className="profile-auth-checkbox"
                                />
                                <span className="profile-auth-checkbox-label">
                                    I would like to be notified on new releases
                                </span>
                            </label>}

                            <button type="submit" disabled={loading} className="profile-auth-submit-btn">
                                {loading ? 'CREATING ACCOUNT...' : 'CREATE ACCOUNT'}
                            </button>
                        </form>
                        )}
                        {!verifyFor && <GoogleButton trip={googleTrip} onError={setMessage} />}

                        <div className="profile-auth-switch">
                            <span className="profile-auth-switch-text">Already have an account? </span>
                            <button
                                onClick={() => { setView('login'); setMessage(''); }}
                                className="profile-auth-switch-link"
                            >
                                Login
                            </button>
                        </div>
                    </div>
                )}

                {!googleBusy && !googleCode && view === 'login' && (
                    <div className="profile-auth-form-container">
                        <h1 className="profile-auth-title">LOGIN</h1>
                        {message && <p className="profile-auth-error">{message}</p>}
                        {firstTime?.step === 'code' && (
                            <EmailCode
                                title={firstTime.google ? 'YOU SIGN IN WITH GOOGLE' : 'WE HAVE UPDATED OUR SIGN-IN'}
                                note={firstTime.google
                                    ? <>Press Continue with Google below. To use a password as well, enter the code we sent to {firstTime.email}, then choose one.</>
                                    : <>Enter the code we sent to {firstTime.email}, then choose a password. Your orders and details are all still here.</>}
                                code={verifyCode}
                                setCode={setVerifyCode}
                                busy={verifyBusy}
                                onSubmit={submitFirstCode}
                                onAgain={() => sendFirstCode(firstTime.email)}
                                onChangeEmail={() => { setFirstTime(null); setMessage(''); }}
                            />
                        )}
                        {firstTime?.step === 'password' && (
                            <form onSubmit={submitFirstPassword} className="profile-auth-form">
                                {/* For the password manager, which saves the pair. */}
                                <input type="email" name="username" autoComplete="username" value={firstTime.email} readOnly className="visually-hidden" tabIndex={-1} aria-hidden="true" />
                                <p className="co-verify-note">Choose a password for {firstTime.email}, at least 8 characters.</p>
                                <PasswordField
                                    name="newPassword"
                                    placeholder="NEW PASSWORD"
                                    value={newPassword}
                                    onChange={(e) => setNewPassword(e.target.value)}
                                    autoComplete="new-password"
                                    minLength={8}
                                />
                                <button type="submit" disabled={verifyBusy} className="profile-auth-submit-btn" style={{ marginTop: '16px' }}>
                                    {verifyBusy ? 'SAVING...' : 'SAVE AND LOG IN'}
                                </button>
                            </form>
                        )}
                        {!firstTime && (
                        <form onSubmit={handleLogin} className="profile-auth-form">
                            <div className="profile-auth-input-group">
                                <input
                                    name="email"
                                    type="email"
                                    placeholder="EMAIL"
                                    value={form.email}
                                    onChange={handleChange}
                                    className="profile-auth-input"
                                    required
                                />
                            </div>
                            <PasswordField
                                value={form.password}
                                onChange={handleChange}
                                autoComplete="current-password"
                            />

                            <button
                                type="button"
                                onClick={() => { setView('recover'); setMessage(''); }}
                                className="profile-auth-forgot"
                            >
                                Forgot password?
                            </button>

                            <button type="submit" disabled={loading} className="profile-auth-submit-btn" style={{ marginTop: '16px' }}>
                                {loading ? 'LOGGING IN...' : 'LOGIN'}
                            </button>
                        </form>
                        )}
                        {(!firstTime || (firstTime.google && firstTime.step === 'code')) && <GoogleButton trip={googleTrip} onError={setMessage} />}

                        <div className="profile-auth-switch">
                            <span className="profile-auth-switch-text">Don't have an account? </span>
                            <button
                                onClick={() => { setView('signup'); setFirstTime(null); setMessage(''); }}
                                className="profile-auth-switch-link"
                            >
                                Create one
                            </button>
                        </div>
                    </div>
                )}

                {view === 'recover' && (
                    <div className="profile-auth-form-container">
                        <h1 className="profile-auth-title">RECOVER PASSWORD</h1>
                        {message && <p className="profile-auth-message">{message}</p>}
                        <form onSubmit={handleRecover} className="profile-auth-form">
                            <div className="profile-auth-input-group">
                                <input
                                    name="email"
                                    type="email"
                                    placeholder="EMAIL"
                                    value={form.email}
                                    onChange={handleChange}
                                    className="profile-auth-input"
                                    required
                                />
                            </div>

                            <button type="submit" disabled={loading} className="profile-auth-submit-btn" style={{ marginTop: '24px' }}>
                                {loading ? 'SENDING...' : 'SEND RECOVERY EMAIL'}
                            </button>
                        </form>

                        <div className="profile-auth-switch">
                            <button
                                onClick={() => { setView('login'); setMessage(''); }}
                                className="profile-auth-switch-link"
                            >
                                Back to login
                            </button>
                        </div>
                    </div>
                )}

                {/* Legal footer */}
                <div className="profile-auth-legal">
                    <p className="profile-auth-legal-text">
                        By signing in or creating an account, you agree to our{' '}
                        <Link to="/privacy" className="profile-auth-legal-link">Privacy Policy</Link>
                        {' '}and{' '}
                        <Link to="/terms" className="profile-auth-legal-link">Terms & Conditions</Link>.
                    </p>
                </div>
            </div>
        </div>
    );
};

export default Profile;
