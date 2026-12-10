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
 * answered; the rating is pre-selected and all that is left is the optional
 * comment. Arriving without one (they pressed SUBMIT or "tell us why")
 * means they still have to choose.
 *
 * The same PNGs the email uses, so the faces a customer taps and the faces
 * they then see are the same drawing.
 */
const RATINGS = [5, 4, 3, 2, 1];

const Feedback = () => {
    const [searchParams] = useSearchParams();
    const token = searchParams.get('t') || '';
    const fromEmail = Number(searchParams.get('r'));

    const [state, setState] = useState('checking');   // checking | ready | expired | done
    const [orderNumber, setOrderNumber] = useState(null);
    const [rating, setRating] = useState(
        Number.isInteger(fromEmail) && fromEmail >= 1 && fromEmail <= 5 ? fromEmail : null
    );
    const [comment, setComment] = useState('');
    const [error, setError] = useState('');
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        let alive = true;
        (async () => {
            if (!token) { setState('expired'); return; }
            try {
                const data = await feedbackAPI.check(token);
                if (!alive) return;
                setOrderNumber(data.orderNumber);
                // An answer already on record wins over the link, so someone
                // returning to the page sees what they actually said rather
                // than whatever face they first tapped.
                if (data.rating) setRating(data.rating);
                if (data.comment) setComment(data.comment);
                setState('ready');
            } catch {
                if (alive) setState('expired');
            }
        })();
        return () => { alive = false; };
    }, [token]);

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
                        <p className="fb-body">
                            Thank you — that is genuinely useful to us.
                        </p>
                        <Link className="fb-link" to="/shop/all">CONTINUE SHOPPING</Link>
                    </>
                )}

                {state === 'ready' && (
                    <form onSubmit={submit}>
                        {orderNumber && (
                            <p className="fb-body">ORDER NO. {orderNumber}</p>
                        )}

                        <div className="fb-faces">
                            {RATINGS.map((n) => (
                                <button
                                    key={n}
                                    type="button"
                                    className={`fb-face${rating === n ? ' is-chosen' : ''}`}
                                    onClick={() => setRating(n)}
                                    aria-pressed={rating === n}
                                    aria-label={`${n} out of 5`}
                                >
                                    <img src={`/email-face-${n}.png`} alt="" width="58" height="58" />
                                </button>
                            ))}
                        </div>

                        <label className="fb-label" htmlFor="fb-comment">
                            NOT SATISFIED? TELL US WHY.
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
