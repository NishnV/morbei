import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useCustomer } from '../hooks/useCustomer';
import { useProducts } from '../hooks/useProducts';
import { returnsAPI, ensureBackendSession } from '../lib/api';
import { uploadFile, MAX_FILES } from '../lib/cloudinary';
import Seo from '../components/Seo';
import './ReturnRequest.css';

/**
 * Return and exchange requests.
 *
 * Two ways in, because customers arrive both ways. Signed in, the shopper
 * picks from their own orders and never types an order number. Signed out —
 * which is every guest, since guest checkout never asks for a password — the
 * order number and the email that placed it stand in for a session.
 */

const REASONS = [
    ['size_fit', 'SIZE/FIT ISSUE'],
    ['damaged', 'RECEIVED A DAMAGED PRODUCT'],
    ['wrong_product', 'RECEIVED THE WRONG PRODUCT'],
    ['quality', 'PRODUCT QUALITY ISSUE'],
    ['not_as_expected', 'PRODUCT LOOKS DIFFERENT FROM EXPECTED'],
    ['other', 'OTHER'],
];

const RESOLUTIONS = [
    ['refund', 'REFUND'],
    ['exchange_size', 'EXCHANGE FOR ANOTHER SIZE'],
    ['exchange_product', 'EXCHANGE FOR ANOTHER PRODUCT'],
];

// The reasons a photograph can settle without the parcel coming back. Kept in
// step with the same list on the server, which is what actually enforces it.
const NEEDS_MEDIA = ['damaged', 'wrong_product', 'quality'];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Only a fallback now, for when Shopify cannot be reached. The real run
// comes from the product: the order stores a variant id, and the server
// resolves it to that garment's other sizes with stock on each. A fixed list
// was wrong in both directions — it offered sizes a piece was never cut in,
// and it hid any size outside the list, so a customer could not ask for one
// at all. Keeping it means a Shopify outage costs accuracy, not the exchange.
const FALLBACK_SIZES = ['XXS', 'XS', 'S', 'M', 'L', 'XL'];

const itemLabel = (item) => {
    const opts = (item.options || []).map((o) => o.value).filter(Boolean).join(' / ');
    return opts ? `${item.title} — ${opts}` : item.title;
};

const variantName = (v) => (v.title && v.title !== 'Default Title' ? v.title : 'ONE SIZE');

const ReturnRequest = () => {
    const { customer } = useCustomer();

    // Arriving from an order's RETURN / EXCHANGE button, which puts the order
    // number in the query string. Without it the customer landed on a list of
    // every order they have ever placed and had to find again the one they
    // had just been looking at — having already said which one they meant by
    // pressing the button next to it.
    const [searchParams] = useSearchParams();
    const preselectedOrder = searchParams.get('order');

    const [form, setForm] = useState({
        orderNumber: '', fullName: '', email: '', phone: '',
        variantId: '', details: '', comments: '',
    });
    const [reasons, setReasons] = useState([]);
    const [resolution, setResolution] = useState('');
    const [exchangeSize, setExchangeSize] = useState('');
    // The product and size wanted instead, chosen here rather than described
    // in the comments, so what is sent is exactly what was asked for.
    const [wantedProductId, setWantedProductId] = useState('');
    const [wantedVariantId, setWantedVariantId] = useState('');
    const {
        data: catalogue, loading: loadingCatalogue, error: catalogueError,
    } = useProducts(100, { skip: resolution !== 'exchange_product', sortBy: 'name-asc' });
    // variantId -> [{size, available}] | null, where null means "asked, and
    // Shopify could not say". Cached across selections so flipping between
    // two items does not spend the returns rate limit twice on the same
    // answer.
    const [sizeRuns, setSizeRuns] = useState({});
    const [declared, setDeclared] = useState(false);

    const [myOrders, setMyOrders] = useState(null);   // null until we know
    const [order, setOrder] = useState(null);         // the matched order
    const [lookupError, setLookupError] = useState('');
    const [lookingUp, setLookingUp] = useState(false);

    const [media, setMedia] = useState([]);
    const [uploading, setUploading] = useState(false);
    const [uploadError, setUploadError] = useState('');

    const [status, setStatus] = useState('idle');     // idle | sending | sent
    const [error, setError] = useState('');

    const set = (key) => (e) => setForm((p) => ({ ...p, [key]: e.target.value }));

    // --- Signed in: load their orders instead of asking for a number ---
    useEffect(() => {
        let alive = true;
        (async () => {
            if (!customer) { setMyOrders(null); return; }
            try {
                if (!(await ensureBackendSession())) return;
                const data = await returnsAPI.myOrders();
                if (!alive) return;
                setMyOrders(data.orders || []);
                setForm((p) => ({
                    ...p,
                    email: p.email || data.email || '',
                    fullName: p.fullName || [customer.firstName, customer.lastName].filter(Boolean).join(' '),
                    phone: p.phone || customer.phone || '',
                }));
            } catch {
                // Falls back to the order-number path, which always works.
                if (alive) setMyOrders(null);
            }
        })();
        return () => { alive = false; };
    }, [customer]);

    // --- Signed out: find the order once both fields look complete ---
    const lastLookup = useRef('');
    const lookup = useCallback(async (orderNumber, email) => {
        const key = `${orderNumber}|${email.toLowerCase()}`;
        if (lastLookup.current === key) return;
        lastLookup.current = key;
        setLookingUp(true);
        setLookupError('');
        try {
            const data = await returnsAPI.lookup({ orderNumber, email });
            setOrder(data);
        } catch (err) {
            setOrder(null);
            setLookupError(err.message || 'We could not find an order with those details.');
        } finally {
            setLookingUp(false);
        }
    }, []);

    // Read the two fields out of state rather than destructuring `form` inside
    // the effect: depending on the whole object would re-run this on every
    // keystroke in every other field.
    const { orderNumber: typedOrder, email: typedEmail } = form;
    useEffect(() => {
        if (myOrders) return;                      // signed-in path owns the order
        if (!typedOrder.trim() || !EMAIL_RE.test(typedEmail)) { setOrder(null); return; }
        // Debounced, and keyed, so typing an order number does not spend the
        // lookup budget a digit at a time.
        const t = setTimeout(() => lookup(typedOrder.trim(), typedEmail.trim()), 700);
        return () => clearTimeout(t);
    }, [typedOrder, typedEmail, myOrders, lookup]);

    // The size already on the customer's wrist is not an exchange option —
    // swapping S for S would raise a free replacement of the same garment.
    // Derived rather than held in state so changing the product cannot leave
    // a stale size selected behind it.
    const selectedItem = (order?.items || []).find((i) => i.variantId === form.variantId);
    const purchasedSize = (selectedItem?.options || [])
        .find((o) => String(o?.name).toLowerCase() === 'size')?.value;

    // The garment's own run once we have it, the plain list until then. Both
    // shapes become [{size, available}] so the dropdown has one thing to
    // render; the fallback claims nothing about stock, because it knows
    // nothing about stock.
    const run = sizeRuns[form.variantId];
    const sizeOptions = (run || FALLBACK_SIZES.map((size) => ({ size, available: true })))
        .filter((o) => !purchasedSize
            || o.size.toUpperCase() !== String(purchasedSize).trim().toUpperCase());

    // If the chosen size is no longer offered — because the product changed,
    // or because the real run turned out not to include it — fall back to
    // unselected rather than submitting something invisible. Out of stock
    // counts as not offered: it is selectable nowhere and the server refuses
    // it anyway.
    const effectiveExchangeSize = sizeOptions
        .some((o) => o.size === exchangeSize && o.available) ? exchangeSize : '';

    // Not the piece being returned: that is a size exchange. Derived, like
    // the size above, so changing the returned product cannot leave a choice
    // behind that is no longer offered.
    const wantedOptions = catalogue.filter((p) => !p.variants.some((v) => v.id === form.variantId));
    const wantedProduct = wantedOptions.find((p) => p.id === wantedProductId && p.availableForSale);
    const wantedVariant = wantedProduct?.variants.find((v) => v.id === wantedVariantId && v.available);

    // Asked lazily — only once this customer actually wants a size exchange,
    // and only for the one item they picked. Resolving every line of every
    // order at lookup time would be dozens of Admin API calls against a
    // two-per-second budget to answer a question almost nobody reaches.
    //
    // The order number comes off the matched order rather than the box, so
    // this works on both paths: signed in, the server checks the session owns
    // that order and ignores the email entirely.
    const sizeProof = order
        ? { orderNumber: String(order.orderNumber), email: typedEmail.trim() }
        : null;
    const needSizes = resolution === 'exchange_size' && form.variantId
        && !(form.variantId in sizeRuns);
    // Shown as a disabled, explicit wait rather than offering the fallback
    // list for the half-second before the real one lands. Otherwise a quick
    // customer picks a size that turns out not to exist, and watches their
    // choice silently clear itself.
    const loadingSizes = Boolean(needSizes && sizeProof);
    useEffect(() => {
        if (!needSizes || !sizeProof) return undefined;
        let alive = true;
        const variantId = form.variantId;
        (async () => {
            let sizes = null;
            try {
                ({ sizes } = await returnsAPI.sizesFor(
                    variantId, sizeProof.orderNumber, sizeProof.email
                ));
            } catch {
                // Deliberately silent: recording null below drops the form
                // back to the fallback list, which is the behaviour this
                // page had before. There is nothing the customer could do
                // about our outage and so nothing to tell them about it.
            }
            // Recorded either way, null included: that is what stops a failure
            // from re-asking on every render.
            if (alive) setSizeRuns((p) => ({ ...p, [variantId]: sizes }));
        })();
        return () => { alive = false; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [needSizes, form.variantId]);

    // Runs when myOrders arrives, not on mount: the list is fetched, so the
    // order to select does not exist yet at first render. Guarded on the form
    // still being empty so it cannot overwrite a different order the customer
    // has since picked by hand.
    const preselectApplied = useRef(false);
    useEffect(() => {
        if (preselectApplied.current || !preselectedOrder || !myOrders) return;
        const found = myOrders.find(
            (o) => String(o.orderNumber) === String(preselectedOrder)
        );
        if (!found) return;   // not theirs, or too old to be listed
        preselectApplied.current = true;
        setOrder(found);
        setForm((p) => (p.orderNumber ? p : { ...p, orderNumber: String(found.orderNumber) }));
    }, [preselectedOrder, myOrders]);

    const chooseOrder = (orderNumber) => {
        const found = (myOrders || []).find((o) => String(o.orderNumber) === String(orderNumber));
        setOrder(found || null);
        setForm((p) => ({ ...p, orderNumber, variantId: '' }));
    };

    const toggleReason = (key) => setReasons((p) => (p.includes(key) ? p.filter((r) => r !== key) : [...p, key]));

    const mediaRequired = reasons.some((r) => NEEDS_MEDIA.includes(r));

    const onFiles = async (e) => {
        const files = [...e.target.files].slice(0, MAX_FILES - media.length);
        e.target.value = '';
        if (!files.length) return;
        setUploading(true);
        setUploadError('');
        try {
            const urls = [];
            // The same pair the lookup used. The server re-checks it before
            // signing, so this is a claim rather than a credential.
            const proof = { orderNumber: typedOrder.trim(), email: typedEmail.trim() };
            for (const f of files) urls.push(await uploadFile(f, proof));
            setMedia((p) => [...p, ...urls]);
        } catch (err) {
            setUploadError(err.message || 'Upload failed.');
        } finally {
            setUploading(false);
        }
    };

    const items = order?.items || [];

    const handleSubmit = async (e) => {
        e.preventDefault();
        setError('');
        if (!order) return setError('Please find your order first.');
        if (!form.variantId) return setError('Please choose the product you are returning.');
        if (!reasons.length) return setError('Please choose a reason for the return.');
        if (!resolution) return setError('Please choose a refund or an exchange.');
        if (resolution === 'exchange_size' && !effectiveExchangeSize) {
            return setError('Please choose the size you would like instead.');
        }
        if (resolution === 'exchange_product' && !wantedVariant) {
            return setError('Please choose the product and size you would like instead.');
        }
        if (mediaRequired && media.length === 0) {
            return setError('Please upload a photo or video showing the issue.');
        }
        if (!declared) return setError('Please confirm the declaration.');

        setStatus('sending');
        try {
            await returnsAPI.submit({
                orderNumber: form.orderNumber,
                email: form.email,
                fullName: form.fullName,
                phone: form.phone,
                variantId: form.variantId,
                reasons,
                details: form.details,
                resolution,
                exchangeSize: effectiveExchangeSize,
                exchangeVariantId: resolution === 'exchange_product' ? wantedVariant.id : undefined,
                comments: form.comments,
                media,
                declaration: true,
            });
            setStatus('sent');
        } catch (err) {
            setStatus('idle');
            setError(err.message || 'Something went wrong. Please try again.');
        }
    };

    if (status === 'sent') {
        return (
            <div className="rr-page">
                <Seo title="RETURN REQUEST | MORBEI" description="Request a return or exchange." noindex />
                <div className="rr-head">
                    <h1 className="rr-title">RETURN REQUEST</h1>
                    <div className="rr-rule" />
                </div>
                <div className="rr-body">
                    <h2 className="rr-section-title">REQUEST RECEIVED</h2>
                    <p className="rr-intro">
                        Thank you. Our team will review your request and be in touch within 24 hours.
                    </p>
                    <Link className="rr-submit rr-submit--link" to="/shop/all">CONTINUE SHOPPING</Link>
                </div>
            </div>
        );
    }

    return (
        <div className="rr-page">
            <Seo title="RETURN REQUEST | MORBEI" description="Request a return or exchange." noindex />

            <div className="rr-head">
                <h1 className="rr-title">RETURN REQUEST</h1>
                <div className="rr-rule" />
            </div>

            <form className="rr-body" onSubmit={handleSubmit}>
                <h2 className="rr-section-title">START A RETURN</h2>
                <p className="rr-intro">
                    We're sorry your order didn't work out. Please fill in the details below and our
                    team will review and process your request within 24 hours.
                </p>

                <h3 className="rr-group">ORDER DETAILS</h3>

                {myOrders ? (
                    <label className="rr-field">
                        <span>ORDER*</span>
                        <select value={form.orderNumber} onChange={(e) => chooseOrder(e.target.value)} required>
                            <option value="">SELECT YOUR ORDER</option>
                            {myOrders.map((o) => (
                                <option key={o.orderNumber} value={o.orderNumber}>
                                    #{o.orderNumber} — {new Date(o.placedAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
                                </option>
                            ))}
                        </select>
                    </label>
                ) : (
                    <>
                        <label className="rr-field">
                            <span>ORDER NUMBER*</span>
                            <input value={form.orderNumber} onChange={set('orderNumber')} required />
                        </label>
                        <label className="rr-field">
                            <span>EMAIL*</span>
                            <input type="email" value={form.email} onChange={set('email')} required />
                        </label>
                        {lookingUp && <p className="rr-note">FINDING YOUR ORDER…</p>}
                        {lookupError && <p className="rr-error">{lookupError}</p>}
                        {order && <p className="rr-note rr-note--ok">ORDER #{order.orderNumber} FOUND</p>}
                    </>
                )}

                <label className="rr-field">
                    <span>FULL NAME*</span>
                    <input value={form.fullName} onChange={set('fullName')} required />
                </label>
                {myOrders && (
                    <label className="rr-field">
                        <span>EMAIL*</span>
                        <input type="email" value={form.email} onChange={set('email')} required />
                    </label>
                )}
                <label className="rr-field">
                    <span>PHONE NUMBER*</span>
                    <input value={form.phone} onChange={set('phone')} required />
                </label>

                <h3 className="rr-group">PRODUCT DETAILS</h3>

                <label className="rr-field">
                    <span>PRODUCT NAME*</span>
                    <select
                        value={form.variantId}
                        onChange={set('variantId')}
                        disabled={!items.length}
                        required
                    >
                        <option value="">{items.length ? 'SELECT THE PRODUCT' : 'FIND YOUR ORDER FIRST'}</option>
                        {items.map((i) => (
                            <option key={i.variantId} value={i.variantId} disabled={i.alreadyRequested}>
                                {itemLabel(i)}{i.alreadyRequested ? ' — ALREADY REQUESTED' : ''}
                            </option>
                        ))}
                    </select>
                </label>

                {order && !order.eligible && (
                    <p className="rr-note rr-note--warn">
                        This order was delivered {order.daysSinceDelivery} days ago, outside our 7-day
                        window. You can still submit — our team will review it.
                    </p>
                )}

                <fieldset className="rr-choices">
                    <legend>REASON FOR RETURN*</legend>
                    {REASONS.map(([key, label]) => (
                        <label key={key} className="rr-choice">
                            <input type="checkbox" checked={reasons.includes(key)} onChange={() => toggleReason(key)} />
                            <span>{label}</span>
                        </label>
                    ))}
                </fieldset>

                <label className="rr-field rr-field--area">
                    <span>TELL US MORE</span>
                    <textarea rows={4} value={form.details} onChange={set('details')} />
                </label>

                <div className="rr-field rr-field--area">
                    <span className="rr-label">UPLOAD PHOTOS / VIDEOS{mediaRequired ? '*' : ''}</span>
                    <p className="rr-help">
                        If your return is related to a damaged, defective, stained or incorrect
                        product, please upload clear photos or a short video showing the issue.
                    </p>
                    {order?.uploadsEnabled ? (
                        <>
                            <label className="rr-upload">
                                <input type="file" accept="image/*,video/*" multiple onChange={onFiles} disabled={uploading || media.length >= MAX_FILES} />
                                <span>{uploading ? 'UPLOADING…' : media.length ? 'ADD ANOTHER' : 'CHOOSE FILES'}</span>
                            </label>
                            {media.length > 0 && (
                                <ul className="rr-media">
                                    {media.map((url, i) => (
                                        <li key={url}>
                                            <span>FILE {i + 1}</span>
                                            <button type="button" onClick={() => setMedia((p) => p.filter((u) => u !== url))}>REMOVE</button>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </>
                    ) : order ? (
                        <p className="rr-note rr-note--warn">
                            Uploads are not configured yet. Submit the request and our team will ask
                            for photographs by email.
                        </p>
                    ) : (
                        // Whether uploads are available is the server's answer, and it
                        // arrives with the order lookup — so before one has been done
                        // there is nothing to report. This used to fall through to the
                        // warning above and tell every visitor that uploads were broken
                        // when they simply had not been asked about yet.
                        <p className="rr-help">
                            Find your order above to attach photos or a video.
                        </p>
                    )}
                    {uploadError && <p className="rr-error">{uploadError}</p>}
                </div>

                <fieldset className="rr-choices">
                    <legend>WHAT WOULD YOU LIKE?*</legend>
                    {RESOLUTIONS.map(([key, label]) => (
                        <label key={key} className="rr-choice">
                            <input type="radio" name="resolution" checked={resolution === key} onChange={() => setResolution(key)} />
                            <span>{label}</span>
                        </label>
                    ))}
                </fieldset>

                {resolution === 'exchange_size' && (
                    <label className="rr-field">
                        <span>WHICH SIZE WOULD YOU LIKE?*</span>
                        <select
                            value={effectiveExchangeSize}
                            onChange={(e) => setExchangeSize(e.target.value)}
                            disabled={loadingSizes}
                            required
                        >
                            <option value="">{loadingSizes ? 'CHECKING SIZES…' : 'SELECT A SIZE'}</option>
                            {!loadingSizes && sizeOptions.map((o) => (
                                <option key={o.size} value={o.size} disabled={!o.available}>
                                    {o.available ? o.size : `${o.size} — OUT OF STOCK`}
                                </option>
                            ))}
                        </select>
                        {purchasedSize && (
                            <span className="rr-help">You ordered size {purchasedSize}.</span>
                        )}
                    </label>
                )}

                {resolution === 'exchange_product' && (
                    <>
                        <label className="rr-field">
                            <span>WHICH PRODUCT WOULD YOU LIKE?*</span>
                            <select
                                value={wantedProduct?.id || ''}
                                onChange={(e) => { setWantedProductId(e.target.value); setWantedVariantId(''); }}
                                disabled={!wantedOptions.length}
                                required
                            >
                                <option value="">
                                    {loadingCatalogue && !wantedOptions.length ? 'LOADING PRODUCTS…' : 'SELECT A PRODUCT'}
                                </option>
                                {wantedOptions.map((p) => (
                                    <option key={p.id} value={p.id} disabled={!p.availableForSale}>
                                        {p.name}{p.availableForSale ? '' : ' — OUT OF STOCK'}
                                    </option>
                                ))}
                            </select>
                            {catalogueError && !wantedOptions.length && (
                                <span className="rr-help">
                                    We could not load our products. Please refresh the page and try again.
                                </span>
                            )}
                        </label>
                        <label className="rr-field">
                            <span>WHICH SIZE WOULD YOU LIKE?*</span>
                            <select
                                value={wantedVariant?.id || ''}
                                onChange={(e) => setWantedVariantId(e.target.value)}
                                disabled={!wantedProduct}
                                required
                            >
                                <option value="">{wantedProduct ? 'SELECT A SIZE' : 'CHOOSE A PRODUCT FIRST'}</option>
                                {(wantedProduct?.variants || []).map((v) => (
                                    <option key={v.id} value={v.id} disabled={!v.available}>
                                        {variantName(v)}{v.available ? '' : ' — OUT OF STOCK'}
                                    </option>
                                ))}
                            </select>
                        </label>
                    </>
                )}

                <label className="rr-field rr-field--area">
                    <span>ADDITIONAL COMMENTS</span>
                    <textarea rows={4} value={form.comments} onChange={set('comments')} />
                </label>

                <label className="rr-choice rr-declaration">
                    <input type="checkbox" checked={declared} onChange={(e) => setDeclared(e.target.checked)} />
                    <span>
                        I hereby declare that the product being returned is unused, unworn, and in its
                        original condition, with all original tags, labels, and packaging intact. I
                        confirm that the information provided is true and accurate.
                    </span>
                </label>

                {error && <p className="rr-error">{error}</p>}

                <button className="rr-submit" type="submit" disabled={status === 'sending' || uploading}>
                    {status === 'sending' ? 'SENDING…' : 'SUBMIT RETURN REQUEST'}
                </button>
            </form>
        </div>
    );
};

export default ReturnRequest;
