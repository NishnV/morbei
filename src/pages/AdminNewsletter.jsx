import React, { useState, useEffect, useRef, useCallback } from 'react';
import { adminAPI } from '../lib/api';

/**
 * The newsletter composer.
 *
 * A fixed template rather than a free-form builder: header image, heading,
 * a line under it, the message, a discount code, up to six products and a
 * button — every part optional except the subject and heading. A fixed
 * shape is what keeps each issue looking like the shop's other emails, and
 * like the issue before it.
 *
 * The preview on the right is the server's render, the same HTML that is
 * sent. Products and prices are read from Shopify for it, and the discount from our own codes, so
 * what it shows is what a subscriber gets.
 *
 * Sending is two steps on purpose: a test to yourself of the exact version
 * on screen, then the send to everyone. Change anything after the test and
 * the send waits for another one.
 */

const api = adminAPI.newsletter;
const TEST_TO_KEY = 'morbei_newsletter_test_to';

const TEMPLATES = [
    {
        key: 'arrivals',
        label: 'NEW ARRIVALS',
        content: {
            subject: 'New in at MORBEI',
            preheader: 'The latest pieces have just landed.',
            heading: 'NEW ARRIVALS',
            intro: 'JUST LANDED',
            body: 'Our newest pieces are here — made for the way you actually dress, from the first coffee to the last plan of the night.\n\n**Take a look before they are gone.**',
            productsTitle: 'NEW IN',
            ctaLabel: 'SHOP NEW ARRIVALS',
            ctaLink: '/shop/all',
        },
    },
    {
        key: 'offer',
        label: 'OFFER',
        content: {
            subject: 'A little something for you',
            preheader: 'For a limited time, on us.',
            heading: 'A LITTLE SOMETHING FOR YOU',
            intro: 'FOR A LIMITED TIME',
            body: 'As one of the first to hear from us, here is a little something on your next piece.\n\n**Use the code below at checkout.**',
            discountNote: 'Applied at checkout',
            productsTitle: 'PICKED FOR YOU',
            ctaLabel: 'SHOP NOW',
            ctaLink: '/shop/all',
        },
    },
    {
        key: 'note',
        label: 'A NOTE',
        content: {
            subject: 'A note from MORBEI',
            preheader: 'What we have been working on.',
            heading: 'A NOTE FROM MORBEI',
            intro: 'FROM OUR STUDIO',
            body: 'Write your note here.\n\nA blank line starts a new paragraph.',
            ctaLabel: 'EXPLORE THE COLLECTION',
            ctaLink: '/shop/all',
        },
    },
    { key: 'blank', label: 'BLANK', content: {} },
];

const when = (iso) => (iso
    ? new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '—');
const rs = (n) => `RS. ${Math.round(Number(n || 0))}`;

const STATUS_LABEL = { draft: 'DRAFT', sending: 'SENDING', stopped: 'PAUSED', sent: 'SENT' };
const STATUS_TONE = { draft: 'requested', sending: 'refunded', stopped: 'rejected', sent: 'approved' };

/* ───────────── list ───────────── */

const CampaignList = ({ token, onOpen }) => {
    const [campaigns, setCampaigns] = useState(null);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        let alive = true;
        api.list(token)
            .then((r) => { if (alive) setCampaigns(r.campaigns); })
            .catch((err) => { if (alive) setError(err.message); });
        return () => { alive = false; };
    }, [token]);

    const create = async (body) => {
        setBusy(true);
        setError('');
        try {
            const r = await api.create(token, body);
            onOpen(r.campaign.id);
        } catch (err) {
            setError(err.message);
            setBusy(false);
        }
    };

    return (
        <>
            <h2 className="dash-subtitle">START A NEWSLETTER</h2>
            <div className="nl-templates">
                {TEMPLATES.map((t) => (
                    <button key={t.key} className="ret-btn ret-btn--ghost" disabled={busy}
                        onClick={() => create({ content: t.content })}>{t.label}</button>
                ))}
            </div>

            {error && <p className="dash-error">{error}</p>}

            <h2 className="dash-subtitle">NEWSLETTERS</h2>
            {campaigns && campaigns.length === 0 && <p className="dash-note">NONE YET.</p>}
            {campaigns?.map((c) => (
                <article key={c.id} className="ret-card nl-row">
                    <header className="ret-head">
                        <span className="ret-product">{c.content.subject || 'UNTITLED'}</span>
                        <span className={`ret-status ret-status--${STATUS_TONE[c.status]}`}>{STATUS_LABEL[c.status] || c.status}</span>
                    </header>
                    <dl className="ret-meta">
                        <div><dt>EDITED</dt><dd>{when(c.updatedAt)}</dd></div>
                        {c.stats?.total > 0 && <div><dt>SENT</dt><dd>{c.stats.sent} / {c.stats.total}{c.stats.failed ? ` · ${c.stats.failed} FAILED` : ''}</dd></div>}
                        {c.finishedAt && <div><dt>FINISHED</dt><dd>{when(c.finishedAt)}</dd></div>}
                    </dl>
                    <div className="ret-actions">
                        <button className="ret-btn" onClick={() => onOpen(c.id)}>{c.status === 'draft' ? 'EDIT' : 'OPEN'}</button>
                        <button className="ret-btn ret-btn--ghost" disabled={busy} onClick={() => create({ from: c.id })}>DUPLICATE</button>
                    </div>
                </article>
            ))}
        </>
    );
};

/* ───────────── editor ───────────── */

const Field = ({ label, hint, children }) => (
    <label className="nl-field">
        <span className="nl-label">{label}</span>
        {children}
        {hint && <span className="nl-hint">{hint}</span>}
    </label>
);

const Editor = ({ token, id, onClose }) => {
    const [campaign, setCampaign] = useState(null);
    const [content, setContent] = useState(null);
    const [preview, setPreview] = useState(null);
    const [saveState, setSaveState] = useState('saved');
    const [error, setError] = useState('');
    const [device, setDevice] = useState('desktop');
    const [frameHeight, setFrameHeight] = useState(900);

    const [query, setQuery] = useState('');
    const [results, setResults] = useState([]);
    const [searching, setSearching] = useState(false);
    const known = useRef(new Map());

    const [testTo, setTestTo] = useState(() => {
        try { return localStorage.getItem(TEST_TO_KEY) || ''; } catch { return ''; }
    });
    const [testing, setTesting] = useState(false);
    const [testNote, setTestNote] = useState('');

    const [audience, setAudience] = useState(null);
    const [audienceError, setAudienceError] = useState('');
    const [confirming, setConfirming] = useState(false);
    const [confirmText, setConfirmText] = useState('');
    const [sending, setSending] = useState(false);

    const savedJson = useRef('');
    const editable = campaign?.status === 'draft';

    // Load the campaign once.
    useEffect(() => {
        let alive = true;
        api.get(token, id)
            .then((r) => {
                if (!alive) return;
                setCampaign(r.campaign);
                setContent(r.campaign.content);
                savedJson.current = JSON.stringify(r.campaign.content);
            })
            .catch((err) => { if (alive) setError(err.message); });
        return () => { alive = false; };
    }, [token, id]);

    // The subscriber count shown on the send button. The server checks the
    // same number again when it is pressed.
    const loadAudience = useCallback(() => {
        api.audience(token)
            .then((a) => { setAudience(a); setAudienceError(''); })
            .catch((err) => setAudienceError(err.message));
    }, [token]);
    useEffect(() => { loadAudience(); }, [loadAudience]);

    // Save and re-render a moment after typing stops. One timer for both:
    // the preview is of what was typed, the save is so nothing is lost.
    useEffect(() => {
        if (!content) return undefined;
        let alive = true;
        const json = JSON.stringify(content);
        const t = setTimeout(async () => {
            try {
                const p = await api.preview(token, content);
                if (!alive) return;
                p.products?.forEach((prod) => known.current.set(prod.id, prod));
                setPreview(p);
            } catch (err) {
                if (alive) setError(err.message);
            }
            if (editable && json !== savedJson.current) {
                try {
                    setSaveState('saving');
                    await api.save(token, id, content);
                    savedJson.current = json;
                    if (alive) setSaveState('saved');
                } catch (err) {
                    if (alive) { setSaveState('error'); setError(err.message); }
                }
            }
        }, 700);
        return () => { alive = false; clearTimeout(t); };
    }, [content, token, id, editable]);

    // While it sends, follow the progress.
    useEffect(() => {
        if (campaign?.status !== 'sending') return undefined;
        const t = setInterval(() => {
            api.get(token, id).then((r) => setCampaign(r.campaign)).catch(() => {});
        }, 3000);
        return () => clearInterval(t);
    }, [campaign?.status, token, id]);

    // Product search, after typing pauses.
    useEffect(() => {
        if (!editable) return undefined;
        let alive = true;
        const t = setTimeout(async () => {
            setSearching(true);
            try {
                const r = await api.products(token, query);
                if (!alive) return;
                r.products.forEach((p) => known.current.set(p.id, p));
                setResults(r.products);
            } catch (err) {
                if (alive) setError(err.message);
            } finally {
                if (alive) setSearching(false);
            }
        }, 350);
        return () => { alive = false; clearTimeout(t); };
    }, [query, token, editable]);

    if (error && !campaign) return <p className="dash-error">{error}</p>;
    if (!campaign || !content) return <p className="dash-note">LOADING…</p>;

    const set = (key) => (e) => { setSaveState('unsaved'); setContent((c) => ({ ...c, [key]: e.target.value })); };
    const products = content.products || [];
    const setProducts = (next) => { setSaveState('unsaved'); setContent((c) => ({ ...c, products: next })); };
    const move = (i, d) => {
        const next = [...products];
        [next[i], next[i + d]] = [next[i + d], next[i]];
        setProducts(next);
    };

    const upToDate = preview && preview.hash && JSON.stringify(content) === savedJson.current;
    const tested = upToDate && campaign.testedHash === preview.hash;
    const errors = preview?.errors || [];
    const warnings = preview?.warnings || [];
    const stats = campaign.stats || {};

    const sendTest = async () => {
        setTesting(true);
        setTestNote('');
        setError('');
        try {
            try { localStorage.setItem(TEST_TO_KEY, testTo.trim()); } catch { /* private mode */ }
            // The test is of the saved draft, so save what is on screen first.
            if (editable && JSON.stringify(content) !== savedJson.current) {
                await api.save(token, id, content);
                savedJson.current = JSON.stringify(content);
                setSaveState('saved');
            }
            const r = await api.test(token, id, testTo);
            setCampaign((c) => ({ ...c, testedHash: r.hash, testedAt: new Date().toISOString(), testedTo: r.sentTo.join(', ') }));
            setTestNote(`TEST SENT TO ${r.sentTo.join(', ').toUpperCase()}${r.failed?.length ? ` — FAILED FOR ${r.failed.join(', ')}` : ''}. CHECK IT IN GMAIL AND ON YOUR PHONE, IN DARK MODE TOO.`);
        } catch (err) {
            setError(err.message);
        } finally {
            setTesting(false);
        }
    };

    const send = async () => {
        setSending(true);
        setError('');
        try {
            await api.send(token, id, campaign.status === 'stopped' ? undefined : audience?.total);
            const r = await api.get(token, id);
            setCampaign(r.campaign);
            setConfirming(false);
            setConfirmText('');
        } catch (err) {
            setError(err.message);
            loadAudience();
        } finally {
            setSending(false);
        }
    };

    const stop = async () => {
        try {
            await api.stop(token, id);
            const r = await api.get(token, id);
            setCampaign(r.campaign);
        } catch (err) {
            setError(err.message);
        }
    };

    const remove = async () => {
        if (!window.confirm('Delete this draft? It has not been sent to anyone.')) return;
        try {
            await api.remove(token, id);
            onClose();
        } catch (err) {
            setError(err.message);
        }
    };

    return (
        <>
            <div className="nl-bar">
                <button className="dash-range-btn" onClick={onClose}>← ALL NEWSLETTERS</button>
                <span className={`ret-status ret-status--${STATUS_TONE[campaign.status]}`}>{STATUS_LABEL[campaign.status]}</span>
                {editable && <span className="nl-hint">{{ saved: 'SAVED', saving: 'SAVING…', unsaved: 'EDITING…', error: 'NOT SAVED' }[saveState]}</span>}
            </div>

            {error && <p className="dash-error">{error}</p>}

            <div className="nl-grid">
                <div className="nl-form">
                    <fieldset disabled={!editable} className="nl-fieldset">
                        <h2 className="dash-subtitle">INBOX</h2>
                        <Field label="SUBJECT"><input className="ret-note" value={content.subject || ''} onChange={set('subject')} maxLength={150} /></Field>
                        <Field label="PREVIEW TEXT" hint="The grey line inboxes show after the subject.">
                            <input className="ret-note" value={content.preheader || ''} onChange={set('preheader')} maxLength={150} />
                        </Field>

                        <h2 className="dash-subtitle">HEADER</h2>
                        <Field label="IMAGE LINK" hint="Optional. An https:// link to a photo — or pick USE AS IMAGE on a product below.">
                            <input className="ret-note" value={content.heroImage || ''} onChange={set('heroImage')} placeholder="https://" />
                        </Field>
                        <Field label="HEADING"><input className="ret-note" value={content.heading || ''} onChange={set('heading')} maxLength={80} /></Field>
                        <Field label="LINE UNDER THE HEADING"><input className="ret-note" value={content.intro || ''} onChange={set('intro')} maxLength={160} /></Field>

                        <h2 className="dash-subtitle">MESSAGE</h2>
                        <Field label="TEXT" hint="A blank line starts a new paragraph. **Two asterisks** either side make words white.">
                            <textarea className="ret-note nl-textarea" value={content.body || ''} onChange={set('body')} rows={8} maxLength={5000} />
                        </Field>

                        <h2 className="dash-subtitle">DISCOUNT</h2>
                        <Field label="CODE" hint="Optional. Make the code in the DISCOUNTS tab first — it is checked again before anything is sent.">
                            <input className="ret-note" value={content.discountCode || ''} onChange={set('discountCode')} maxLength={40} />
                        </Field>
                        {content.discountCode && preview?.discount && (
                            <p className="nl-ok">✓ {preview.discount.code} IS ACTIVE: {preview.discount.label.toUpperCase()}
                                {preview.discount.endsAt ? `, UNTIL ${new Date(preview.discount.endsAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }).toUpperCase()}` : ', NO END DATE'}</p>
                        )}
                        <Field label="NOTE UNDER THE CODE"><input className="ret-note" value={content.discountNote || ''} onChange={set('discountNote')} maxLength={100} /></Field>

                        <h2 className="dash-subtitle">PRODUCTS ({products.length} / 6)</h2>
                        <Field label="TITLE ABOVE THEM"><input className="ret-note" value={content.productsTitle || ''} onChange={set('productsTitle')} maxLength={40} /></Field>
                        {products.length > 0 && (
                            <ul className="nl-chosen">
                                {products.map((pid, i) => {
                                    const p = known.current.get(pid);
                                    return (
                                        <li key={pid} className="nl-chosen-item">
                                            {p?.image ? <img src={`${p.image}${p.image.includes('?') ? '&' : '?'}width=120`} alt="" /> : <span className="nl-noimg" />}
                                            <span className="nl-chosen-title">{p?.title || '…'}</span>
                                            <span className="nl-chosen-actions">
                                                <button type="button" className="dash-range-btn" disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                                                <button type="button" className="dash-range-btn" disabled={i === products.length - 1} onClick={() => move(i, 1)}>↓</button>
                                                {p?.image && <button type="button" className="dash-range-btn" onClick={() => { setSaveState('unsaved'); setContent((c) => ({ ...c, heroImage: p.image })); }}>USE AS IMAGE</button>}
                                                <button type="button" className="dash-range-btn" onClick={() => setProducts(products.filter((x) => x !== pid))}>✕</button>
                                            </span>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                        {editable && products.length < 6 && (
                            <>
                                <input className="ret-note nl-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="SEARCH PRODUCTS" />
                                {searching && <p className="nl-hint">SEARCHING…</p>}
                                <div className="nl-results">
                                    {results.filter((p) => !products.includes(p.id)).map((p) => (
                                        <button type="button" key={p.id} className="nl-result" onClick={() => setProducts([...products, p.id])}>
                                            {p.image ? <img src={`${p.image}${p.image.includes('?') ? '&' : '?'}width=200`} alt="" /> : <span className="nl-noimg" />}
                                            <span className="nl-result-title">{p.title}</span>
                                            <span className="nl-result-price">
                                                {p.compareAt && <s>{rs(p.compareAt)}</s>} {rs(p.price)}{!p.inStock && ' · SOLD OUT'}
                                            </span>
                                        </button>
                                    ))}
                                </div>
                            </>
                        )}

                        <h2 className="dash-subtitle">BUTTON</h2>
                        <Field label="LABEL" hint="Leave empty for no button."><input className="ret-note" value={content.ctaLabel || ''} onChange={set('ctaLabel')} maxLength={30} /></Field>
                        <Field label="LINK" hint="A page on the site, like /shop/all, or a full https:// link.">
                            <input className="ret-note" value={content.ctaLink || ''} onChange={set('ctaLink')} placeholder="/shop/all" />
                        </Field>
                    </fieldset>

                    {(errors.length > 0 || warnings.length > 0) && (
                        <div className="nl-issues">
                            {errors.map((e) => <p key={e} className="dash-error">{e}</p>)}
                            {warnings.map((w) => <p key={w} className="dash-note">{w}</p>)}
                        </div>
                    )}

                    {/* ── Test ── */}
                    {editable && (
                        <section className="nl-step">
                            <h2 className="dash-subtitle">1. SEND A TEST</h2>
                            <Field label="TO" hint="Your own address — up to three, separated by commas. The subject starts with [TEST].">
                                <input className="ret-note" value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="you@example.com" />
                            </Field>
                            <button className="ret-btn" disabled={testing || !testTo.trim() || errors.length > 0 || !preview} onClick={sendTest}>
                                {testing ? 'SENDING…' : 'SEND TEST'}
                            </button>
                            {testNote && <p className="nl-ok">{testNote}</p>}
                            {!testNote && campaign.testedAt && (
                                <p className="nl-hint">
                                    {tested
                                        ? `THIS VERSION WAS TESTED ${when(campaign.testedAt)} → ${campaign.testedTo}`
                                        : 'CHANGED SINCE THE LAST TEST — SEND ANOTHER BEFORE SENDING TO EVERYONE.'}
                                </p>
                            )}
                        </section>
                    )}

                    {/* ── Send ── */}
                    <section className="nl-step">
                        <h2 className="dash-subtitle">{editable ? '2. SEND TO SUBSCRIBERS' : { sending: 'SENDING', stopped: 'PAUSED', sent: 'SENT' }[campaign.status]}</h2>
                        {editable && (
                            <>
                                {audienceError && <p className="dash-error">{audienceError}</p>}
                                {audience && (
                                    <p className="dash-note">
                                        {audience.total} SUBSCRIBER{audience.total === 1 ? '' : 'S'} — {audience.footer} FROM THE SIGN-UP FORM,{' '}
                                        {audience.account} FROM ACCOUNTS, {audience.both} BOTH. {audience.unsubscribed} UNSUBSCRIBED ARE LEFT OUT.
                                    </p>
                                )}
                                {!confirming && (
                                    <button className="ret-btn" disabled={!tested || errors.length > 0 || !audience?.total}
                                        onClick={() => setConfirming(true)}>
                                        SEND TO {audience?.total ?? '…'} SUBSCRIBERS
                                    </button>
                                )}
                                {!tested && <p className="nl-hint">SEND A TEST OF THIS VERSION FIRST.</p>}
                                {confirming && (
                                    <div className="nl-confirm">
                                        <p className="dash-note">
                                            THIS EMAILS {audience?.total} PEOPLE AND CANNOT BE UNDONE. TYPE SEND TO CONFIRM.
                                        </p>
                                        <input className="ret-note" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} autoFocus />
                                        <div className="ret-actions">
                                            <button className="ret-btn" disabled={confirmText.trim().toUpperCase() !== 'SEND' || sending} onClick={send}>
                                                {sending ? 'STARTING…' : 'CONFIRM SEND'}
                                            </button>
                                            <button className="ret-btn ret-btn--ghost" onClick={() => { setConfirming(false); setConfirmText(''); }}>CANCEL</button>
                                        </div>
                                    </div>
                                )}
                                <button className="dash-signout nl-delete" onClick={remove}>DELETE DRAFT</button>
                            </>
                        )}

                        {!editable && (
                            <>
                                <div className="nl-progress"><span style={{ width: `${stats.total ? ((stats.sent + stats.failed + stats.skipped) / stats.total) * 100 : 0}%` }} /></div>
                                <dl className="ret-meta">
                                    <div><dt>SENT</dt><dd>{stats.sent} / {stats.total}</dd></div>
                                    <div><dt>FAILED</dt><dd>{stats.failed}</dd></div>
                                    <div><dt>SKIPPED</dt><dd>{stats.skipped}</dd></div>
                                    <div><dt>STARTED</dt><dd>{when(campaign.startedAt)}</dd></div>
                                    {campaign.finishedAt && <div><dt>FINISHED</dt><dd>{when(campaign.finishedAt)}</dd></div>}
                                </dl>
                                {campaign.lastError && campaign.status === 'stopped' && <p className="dash-error">{campaign.lastError}</p>}
                                <div className="ret-actions">
                                    {campaign.status === 'sending' && <button className="ret-btn ret-btn--ghost" onClick={stop}>PAUSE</button>}
                                    {campaign.status === 'stopped' && <button className="ret-btn" disabled={sending} onClick={send}>{sending ? 'RESUMING…' : 'RESUME'}</button>}
                                </div>
                                {stats.skipped > 0 && <p className="nl-hint">SKIPPED: UNSUBSCRIBED WHILE IT WAS SENDING.</p>}
                            </>
                        )}
                    </section>
                </div>

                <div className="nl-preview">
                    <div className="dash-range">
                        {['desktop', 'phone'].map((d) => (
                            <button key={d} className={`dash-range-btn${device === d ? ' is-active' : ''}`} onClick={() => setDevice(d)}>{d.toUpperCase()}</button>
                        ))}
                    </div>
                    {preview ? (
                        <iframe
                            key={device}
                            title="Newsletter preview"
                            className={`nl-frame nl-frame--${device}`}
                            srcDoc={preview.html}
                            sandbox="allow-same-origin"
                            style={{ height: frameHeight }}
                            onLoad={(e) => {
                                const doc = e.currentTarget.contentDocument;
                                if (doc) setFrameHeight(Math.max(600, doc.documentElement.scrollHeight + 20));
                            }}
                        />
                    ) : <p className="dash-note">RENDERING…</p>}
                </div>
            </div>
        </>
    );
};

const AdminNewsletter = ({ token }) => {
    const [openId, setOpenId] = useState(null);
    return openId
        ? <Editor key={openId} token={token} id={openId} onClose={() => setOpenId(null)} />
        : <CampaignList token={token} onOpen={setOpenId} />;
};

export default AdminNewsletter;
