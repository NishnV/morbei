import React, { useState, useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { feedbackAPI } from '../lib/api';
import Seo from '../components/Seo';
import './Feedback.css';

/**
 * Where the five faces in the delivery email land.
 *
 * The email cannot collect anything — no mail client will run a script or
 * post a form — so each face there is a link carrying its rating, and this
 * page receives it. Arriving with ?r=4 means the customer has already
 * answered, so the rating is saved straight away and pre-selected, and all
 * that is left is the optional comment. Before, nothing was saved until
 * SUBMIT, and someone who tapped a face and closed the page — the most
 * common answer there is — was lost. Arriving without one (they pressed
 * SUBMIT or "tell us why") means they still have to choose.
 *
 * The saved tap never replaces an answer the customer submitted earlier;
 * the server enforces that, and says which rating stands.
 *
 * The same PNGs the email uses, so the faces a customer taps and the faces
 * they then see are the same drawing.
 */
const RATINGS = [5, 4, 3, 2, 1];

const Feedback = () => {
    const [searchParams] = useSearchParams();
    const token = searchParams.get('t') || '';
    const fromEmail = Number(searchParams.get('r'));
    // After the form in the email: saved, or 'test' for the email tester's.
    const sent = searchParams.get('sent');
    // Sent here to choose a face. What they typed comes with them, after the #.
    const unfinished = searchParams.get('from') === 'email';
    const [typed] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('c') || '');

    const [state, setState] = useState(sent ? 'done' : 'checking');   // checking | ready | expired | done
    const [orderNumber, setOrderNumber] = useState(null);
    const [rating, setRating] = useState(
        Number.isInteger(fromEmail) && fromEmail >= 1 && fromEmail <= 5 ? fromEmail : null
    );
    const [comment, setComment] = useState(typed);
    const [error, setError] = useState(unfinished && !fromEmail ? 'Please choose a face, then press submit.' : '');
    const [saving, setSaving] = useState(false);
    // The tapped face was saved on arrival.
    const [tapSaved, setTapSaved] = useState(false);
    const [isTest, setIsTest] = useState(false);

    // Their words need not stay in the address bar.
    useEffect(() => {
        if (window.location.hash) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    }, []);

    useEffect(() => {
        if (sent) return undefined;
        let alive = true;
        (async () => {
            if (!token) { setState('expired'); return; }
            try {
                const data = await feedbackAPI.check(token);
                if (!alive) return;
                setOrderNumber(data.orderNumber);
                setIsTest(Boolean(data.test));
                const tapped = Number.isInteger(fromEmail) && fromEmail >= 1 && fromEmail <= 5;
                if (tapped && data.source !== 'page') {
                    // Save the face they tapped now. If saving fails the page
                    // still works: they can press SUBMIT as before.
                    try {
                        const out = await feedbackAPI.tap(token, fromEmail);
                        if (!alive) return;
                        if (out.rating) setRating(out.rating);
                        setTapSaved(Boolean(out.saved));
                    } catch { /* SUBMIT still saves it */ }
                } else if (data.rating) {
                    // A submitted answer is on record; show what they said.
                    setRating(data.rating);
                }
                if (data.comment && !typed) setComment(data.comment);
                setState('ready');
            } catch {
                if (alive) setState('expired');
            }
        })();
        return () => { alive = false; };
    }, [token, fromEmail, sent, typed]);

    const submit = async (e) => {
        e.preventDefault();
        setError('');
        if (!rating) { setError('Please choose a face first.'); return; }
        setSaving(true);
        try {
            await feedbackAPI.submit(token, rating, comment);
            setState('done');
        } catch (err) {
            if (err.status === 410) setState('expired');
            else setError(err.message || 'We could not save that. Please try again.');
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="fb-page">
            <Seo title="TELL US HOW WE DID | MORBEI" noindex />
            <div className="fb-box">
                <h1 className="fb-title">TELL US HOW WE DID</h1>
                <div className="fb-rule" />

                {state === 'checking' && <p className="fb-body">ONE MOMENT…</p>}

                {state === 'expired' && (
                    <>
                        <p className="fb-body">
                            This feedback link is no longer valid. If there is something you
                            would like us to know, please write to us — we read everything.
                        </p>
                        <Link className="fb-link" to="/contact">CONTACT US</Link>
                    </>
                )}

                {state === 'done' && (
                    <>
                        {/* Not every mail app marks the chosen face clearly. */}
                        {sent && rating && (
                            <img className="fb-sent" src={`/email-face-${rating}.png`} alt={`You chose ${rating} out of 5`} width="58" height="58" />
                        )}
                        <p className="fb-body">
                            Thank you — that is genuinely useful to us.
                        </p>
                        {sent === 'test' && (
                            <p className="fb-body">
                                This was a test email, so nothing was saved. We received: {rating} out of 5
                                {typed ? `, “${typed}”` : ', no comment'}.
                            </p>
                        )}
                        <Link className="fb-link" to="/shop/all">CONTINUE SHOPPING</Link>
                    </>
                )}

                {state === 'ready' && (
                    <form onSubmit={submit}>
                        {orderNumber && (
                            <p className="fb-body">ORDER NO. {orderNumber}</p>
                        )}
                        {isTest && <p className="fb-body">TEST EMAIL — NOTHING WILL BE SAVED.</p>}
                        {tapSaved && (
                            <p className="fb-body">
                                THANK YOU — YOUR RATING IS SAVED.
                            </p>
                        )}

                        <div className="fb-faces">
                            {RATINGS.map((n) => (
                                <button
                                    key={n}
                                    type="button"
                                    className={`fb-face${rating === n ? ' is-chosen' : ''}`}
                                    onClick={() => { setRating(n); setError(''); }}
                                    aria-pressed={rating === n}
                                    aria-label={`${n} out of 5`}
                                >
                                    <img src={`/email-face-${n}.png`} alt="" width="58" height="58" />
                                </button>
                            ))}
                        </div>

                        <label className="fb-label" htmlFor="fb-comment">
                            TELL US MORE
                        </label>
                        <textarea
                            id="fb-comment"
                            className="fb-textarea"
                            rows={5}
                            maxLength={2000}
                            value={comment}
                            onChange={(e) => setComment(e.target.value)}
                        />

                        {error && <p className="fb-error">{error}</p>}

                        <button className="fb-btn" type="submit" disabled={saving}>
                            {saving ? 'SENDING…' : 'SUBMIT'}
                        </button>
                    </form>
                )}
            </div>
        </div>
    );
};

export default Feedback;
