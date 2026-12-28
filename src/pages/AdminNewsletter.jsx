import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { adminAPI } from '../lib/api';
import { clearNewsletterPhoto, clearProductPhoto, groundOf, thumb, uploadNewsletterPhoto } from '../lib/productPhotos';

/**
 * The newsletter composer.
 *
 * A stack of boxes: header image, heading, a line under it, the message, a
 * discount code, up to six products, a button and extra text boxes. Each can
 * be dragged up or down, and the texts set left, centre or right. A stack
 * rather than free placement, because email apps cannot place things freely.
 * The background is the shop's black or a picture of the owner's own.
 *
 * The preview on the right is the server's render, the same HTML that is
 * sent, with the products, prices and discount as they are now, so what it
 * shows is what a subscriber gets.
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

/** Keep in step with NEWSLETTER_BOXES in server/services/email.js. */
const BOXES = {
    image: 'HEADER IMAGE',
    heading: 'HEADING',
    intro: 'LINE UNDER THE HEADING',
    body: 'MESSAGE',
    discount: 'DISCOUNT',
    products: 'PRODUCTS',
    button: 'BUTTON',
};
const MAX_TEXTS = 5;

/** How far each may go sideways, in percent of the width, as the server allows. */
const SIDEWAYS = { left: [0, 60], center: [-30, 30], right: [-60, 0] };
const canAlign = (box) => !['image', 'products'].includes(box);
/** Boxes with pictures in them, which can be made larger or smaller, in percent of the usual. */
const SIZES = [50, 135];
const PICTURES = { image: '.m-hero', products: '.m-np-img' };
const orderOf = (c) => c.order || [...Object.keys(BOXES), ...(c.texts || []).map((t) => t.id)];
const clamp = (v, [min, max]) => Math.min(max, Math.max(min, Math.round(v)));

/**
 * Undo and redo. A step is taken once nothing has changed for a moment, so a
 * word typed, or a box dragged, is one step and not one for every letter.
 */
const STEP_MS = 500;
const MAX_STEPS = 100;
const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
const settled = (h, content) => (same(h.now, content) ? h
    : { past: [...h.past, h.now].slice(-MAX_STEPS), now: content, future: [] });
const isUndoKey = (e) => (e.metaKey || e.ctrlKey) && !e.altKey && ['z', 'y'].includes(e.key.toLowerCase());

/**
 * The content with one box moved a little. The box below gives up or takes the
 * same space, so everything else stays where it is until there is none left.
 */
const shifted = (c, box, dx, dy, tops) => {
    if (tops[box] == null) return c;
    const at = (b) => c.shift?.[b] || { x: 0, y: 0 };
    const down = (b, by) => clamp(at(b).y + by, [-Math.min(70, tops[b]), 300]);
    const y = down(box, dy);
    const x = canAlign(box) ? clamp(at(box).x + dx, SIDEWAYS[c.align?.[box] || 'center']) : 0;
    const shift = { ...c.shift, [box]: { x, y } };
    const order = orderOf(c);
    const below = order.slice(order.indexOf(box) + 1).find((b) => tops[b] != null);
    if (below) shift[below] = { ...at(below), y: down(below, at(box).y - y) };
    return { ...c, shift };
};

/** The content with the pictures in one box at another size. */
const resized = (c, box, percent) => {
    const { [box]: _, ...others } = c.size || {};
    const to = clamp(percent, SIZES);
    return { ...c, size: to === 100 ? others : { ...others, [box]: to } };
};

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

    const remove = async (c) => {
        if (!window.confirm(`Delete the draft "${c.content.subject || 'UNTITLED'}"? It has not been sent to anyone. This cannot be undone.`)) return;
        setBusy(true);
        setError('');
        try {
            await api.remove(token, c.id);
            setCampaigns((list) => list.filter((x) => x.id !== c.id));
        } catch (err) {
            setError(err.message);
        } finally {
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
                        {c.status === 'draft' && <button className="ret-btn ret-btn--ghost" disabled={busy} onClick={() => remove(c)}>DELETE</button>}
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

/** One movable part of the email: a row to drag, opened to edit. */
const Box = ({ id, name, summary, open, editable, align, onToggle, onAlign, onMove, onNudge, onReset, size, onSize, first, last, onRemove, dragging, onGrab, children }) => (
    <div className={`nl-box${dragging ? ' is-dragging' : ''}`} data-box={id}>
        <div className="nl-box-head">
            {editable && (
                <span className="nl-box-grip" title="Drag to move" aria-hidden="true"
                    onPointerDown={(e) => { if (e.button === 0) { e.preventDefault(); onGrab(); } }}>⠿</span>
            )}
            <button type="button" className="nl-box-name" onClick={onToggle} aria-expanded={open}>
                <span>{name}</span>
                {!open && <span className="nl-hint">{summary || 'EMPTY, NOT SHOWN'}</span>}
            </button>
            {editable && (
                <span className="nl-chosen-actions">
                    <button type="button" className="dash-range-btn" disabled={first} onClick={() => onMove(-1)} aria-label={`Move ${name} up`}>↑</button>
                    <button type="button" className="dash-range-btn" disabled={last} onClick={() => onMove(1)} aria-label={`Move ${name} down`}>↓</button>
                    {onRemove && <button type="button" className="dash-range-btn" onClick={onRemove} aria-label={`Remove ${name}`}>✕</button>}
                </span>
            )}
        </div>
        {open && (
            <div className="nl-box-body">
                {children}
                {onAlign && (
                    <div className="nl-field">
                        <span className="nl-label">ALIGN</span>
                        <div className="dash-range">
                            {['left', 'center', 'right'].map((a) => (
                                <button type="button" key={a} className={`dash-range-btn${align === a ? ' is-active' : ''}`}
                                    aria-pressed={align === a} onClick={() => onAlign(a)}>{a === 'center' ? 'CENTRE' : a.toUpperCase()}</button>
                            ))}
                        </div>
                    </div>
                )}
                {onSize && (
                    <div className="nl-field">
                        <span className="nl-label">SIZE</span>
                        <div className="dash-range">
                            <button type="button" className="dash-range-btn" disabled={size <= SIZES[0]} onClick={() => onSize(size - 5)} aria-label={`Make ${name} smaller`}>−</button>
                            <button type="button" className="dash-range-btn" disabled={size >= SIZES[1]} onClick={() => onSize(size + 5)} aria-label={`Make ${name} larger`}>+</button>
                            <span className="nl-size">{size}%</span>
                            {size !== 100 && <button type="button" className="dash-range-btn" onClick={() => onSize(100)}>USUAL SIZE</button>}
                        </div>
                        {id === 'products' && <span className="nl-hint">Over 100% they go one under another, as two no longer fit side by side. A phone has room for about 110%.</span>}
                    </div>
                )}
                {onNudge && (
                    <div className="nl-field">
                        <span className="nl-label">MOVE A LITTLE</span>
                        <div className="dash-range">
                            <button type="button" className="dash-range-btn" onClick={() => onNudge(0, -4)} aria-label={`Move ${name} up a little`}>▲</button>
                            <button type="button" className="dash-range-btn" onClick={() => onNudge(0, 4)} aria-label={`Move ${name} down a little`}>▼</button>
                            {onAlign && <button type="button" className="dash-range-btn" onClick={() => onNudge(-1, 0)} aria-label={`Move ${name} left a little`}>◀</button>}
                            {onAlign && <button type="button" className="dash-range-btn" onClick={() => onNudge(1, 0)} aria-label={`Move ${name} right a little`}>▶</button>}
                            {onReset && <button type="button" className="dash-range-btn" onClick={onReset}>RESET</button>}
                        </div>
                    </div>
                )}
            </div>
        )}
    </div>
);

const UploadButton = ({ label, busy, onFile, className = 'ret-btn ret-btn--ghost' }) => (
    <label className={`${className} nl-upload${busy ? ' is-busy' : ''}`}>
        {busy ? 'UPLOADING…' : label}
        <input type="file" accept="image/*" disabled={busy} aria-label={label}
            onChange={(e) => { const [file] = e.target.files; e.target.value = ''; if (file) onFile(file); }} />
    </label>
);

/** The flat photos, with nobody in them, are kept last on every product, so those two come first here. */
const flatFirst = (p) => {
    const photos = p.images || [p.image].filter(Boolean);
    return [...photos.slice(-2), ...photos.slice(0, -2)];
};

const Editor = ({ token, id, onClose }) => {
    const [campaign, setCampaign] = useState(null);
    const [content, setContent] = useState(null);
    const [history, setHistory] = useState({ past: [], now: null, future: [] });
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

    const [openBox, setOpenBox] = useState('heading');
    const [dragging, setDragging] = useState('');
    const [uploading, setUploading] = useState('');
    const [choosing, setChoosing] = useState(false); // the header image, from the products' photos
    const [uncut, setUncut] = useState({}); // the photo that could not be cut out, and why
    const [backgrounds, setBackgrounds] = useState([]);
    const [looks, setLooks] = useState({}); // see groundOf

    const drawn = useRef(null);
    const picked = useRef('');
    const held = useRef(false);
    const resizedAt = useRef(null);
    // Keeps the page still while a finger moves a box. React's own touch handlers cannot.
    const holdPage = useCallback((stage) => {
        const hold = (e) => { if (held.current) e.preventDefault(); };
        stage.addEventListener('touchstart', hold, { passive: false });
        return () => stage.removeEventListener('touchstart', hold);
    }, []);

    const savedJson = useRef('');
    const editable = campaign?.status === 'draft';

    // The preview sticks while the page scrolls, so when a resize makes the email
    // longer or shorter it slides. Scroll it back to where the photo was let go.
    useLayoutEffect(() => {
        const { box, top, time } = resizedAt.current || {};
        const el = drawn.current?.doc.querySelector(`[data-box="${box}"]`);
        if (!el || Date.now() - time > 5000) return;
        resizedAt.current = null;
        const now = el.getBoundingClientRect().top + document.querySelector('.nl-frame').getBoundingClientRect().top;
        window.scrollBy({ top: now - top, behavior: 'instant' });
    }, [frameHeight]);

    // Load the campaign once.
    useEffect(() => {
        let alive = true;
        api.get(token, id)
            .then((r) => {
                if (!alive) return;
                setCampaign(r.campaign);
                setContent(r.campaign.content);
                setHistory({ past: [], now: r.campaign.content, future: [] });
                savedJson.current = JSON.stringify(r.campaign.content);
            })
            .catch((err) => { if (alive) setError(err.message); });
        return () => { alive = false; };
    }, [token, id]);

    // Whether the background can be shown whole.
    const background = content?.background;
    useEffect(() => {
        if (!background) return undefined;
        let alive = true;
        groundOf(background).then((look) => { if (alive) setLooks({ url: background, ...look }); }).catch(() => {});
        return () => { alive = false; };
    }, [background]);

    // The subscriber count shown on the send button. The server checks the
    // same number again when it is pressed.
    const loadAudience = useCallback(() => {
        api.audience(token)
            .then((a) => { setAudience(a); setAudienceError(''); })
            .catch((err) => setAudienceError(err.message));
    }, [token]);
    useEffect(() => { loadAudience(); }, [loadAudience]);
    useEffect(() => {
        api.backgrounds(token).then((r) => setBackgrounds(r.backgrounds)).catch((err) => setError(err.message));
    }, [token]);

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
            } else if (editable) setSaveState('saved'); // changed and changed back
        }, 700);
        return () => { alive = false; clearTimeout(t); };
    }, [content, token, id, editable]);

    // Every change, wherever it came from, becomes a step here.
    useEffect(() => {
        if (!content || dragging) return undefined;
        const t = setTimeout(() => setHistory((h) => settled(h, content)), STEP_MS);
        return () => clearTimeout(t);
    }, [content, dragging]);

    const canUndo = history.past.length > 0 || !same(history.now, content);
    const canRedo = history.future.length > 0 && same(history.now, content);
    const step = (back) => {
        if (!editable || dragging || !(back ? canUndo : canRedo)) return;
        const { past, now, future } = settled(history, content);
        const next = back
            ? { past: past.slice(0, -1), now: past[past.length - 1], future: [now, ...future] }
            : { past: [...past, now], now: future[0], future: future.slice(1) };
        setHistory(next);
        setContent(next.now);
        setSaveState('unsaved');
    };
    useEffect(() => {
        const onKey = (e) => {
            // The product search and the test address are not part of the newsletter.
            if (!isUndoKey(e) || e.target.closest?.('input, textarea')?.matches('.nl-search, :not(.nl-fieldset *)')) return;
            e.preventDefault();
            step(e.key.toLowerCase() === 'z' && !e.shiftKey);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    });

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

    const patch = (fields) => { setSaveState('unsaved'); setContent((c) => ({ ...c, ...fields })); };
    const set = (key) => (e) => patch({ [key]: e.target.value });
    const products = content.products || [];
    const setProducts = (next) => patch({ products: next });
    const move = (i, d) => {
        const next = [...products];
        [next[i], next[i + d]] = [next[i + d], next[i]];
        setProducts(next);
    };

    const texts = content.texts || [];
    const order = orderOf(content);
    const place = (box, to) => {
        const next = order.filter((b) => b !== box);
        next.splice(to, 0, box);
        patch({ order: next });
    };
    // Pointer events rather than the browser's own drag and drop, which does
    // nothing on a phone or an iPad.
    const grab = (box) => {
        const move = (e) => {
            const others = [...document.querySelectorAll('.nl-box')].filter((el) => el.dataset.box !== box);
            const to = others.filter((el) => {
                const { top, height } = el.getBoundingClientRect();
                return e.clientY > top + height / 2;
            }).length;
            const next = others.map((el) => el.dataset.box);
            next.splice(to, 0, box);
            setContent((c) => (next.join() === (c.order || Object.keys(BOXES)).join() ? c : { ...c, order: next }));
        };
        const drop = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', drop);
            window.removeEventListener('pointercancel', drop);
            setDragging('');
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', drop);
        window.addEventListener('pointercancel', drop);
        setDragging(box);
    };
    const addText = () => {
        const box = `t${Math.max(0, ...texts.map((t) => Number(t.id.slice(1)))) + 1}`;
        const at = order.includes(openBox) ? order.indexOf(openBox) + 1 : order.length;
        patch({ texts: [...texts, { id: box, text: '' }], order: [...order.slice(0, at), box, ...order.slice(at)] });
        setOpenBox(box);
    };
    const removeText = (box) => patch({ texts: texts.filter((t) => t.id !== box), order: order.filter((b) => b !== box) });

    /*
     * Moving a box in the preview. The frame takes no clicks of its own
     * (.nl-frame): Safari runs no handlers inside a sandboxed one, and there a
     * click on a photo used to follow its link and leave the frame black. So
     * the frame is only looked at, and the pointer is followed from outside.
     *
     * With a finger, a tap picks a box and the next drag moves it. Anywhere
     * else, dragging scrolls the page as usual.
     *
     * A picture in the box has a handle in its corner, which makes it larger or
     * smaller. The handles are drawn in the frame but, like the rest, only
     * looked at there.
     */
    const showPreview = (doc) => {
        // `now` is ahead of `was`, what is drawn, when a second drag comes before it is redrawn.
        drawn.current = { doc, was: content, now: content, tops: preview.tops };
        const style = doc.createElement('style');
        style.textContent = 'html { overflow: hidden; } .over, .picked { outline: 1px dashed #8a8a8a; outline-offset: -1px; }'
            + '.grip { position: absolute; z-index: 9; box-sizing: border-box; width: 18px; height: 18px; margin: -20px 0 0 -20px; background: #fff; border: 1px solid #0a0a0a; border-radius: 50%; }'
            + '.grip b { position: absolute; right: 22px; bottom: 0; padding: 2px 6px; background: #0a0a0a; color: #fff; font: 11px/14px sans-serif; }';
        doc.head.append(style);
        mark('picked', picked.current);
    };
    const mark = (name, box) => {
        const doc = drawn.current?.doc;
        if (!doc?.body) return;
        doc.querySelectorAll('[data-box]').forEach((el) => el.classList.toggle(name, el.dataset.box === box));
        doc.querySelectorAll('.grip').forEach((el) => el.remove());
        doc.querySelectorAll('.over, .picked').forEach((el) => {
            const pictures = PICTURES[el.dataset.box];
            if (!editable || !pictures) return;
            el.querySelectorAll(pictures).forEach((picture) => {
                const r = picture.getBoundingClientRect();
                const grip = doc.createElement('div');
                grip.className = 'grip';
                grip.style.left = `${r.right}px`;
                grip.style.top = `${r.bottom}px`;
                grip.picture = picture;
                doc.body.append(grip);
            });
        });
    };
    /** The handle under the pointer; a finger does not have to be exact. */
    const gripAt = (e) => {
        const { left, top } = e.currentTarget.querySelector('iframe').getBoundingClientRect();
        const near = e.pointerType === 'touch' ? 26 : 13;
        return [...(drawn.current?.doc.querySelectorAll('.grip') || [])].find((grip) => {
            const r = grip.getBoundingClientRect();
            return Math.abs(e.clientX - left - r.left - r.width / 2) <= near && Math.abs(e.clientY - top - r.top - r.height / 2) <= near;
        });
    };
    const boxAt = (e) => {
        const frame = e.currentTarget.querySelector('iframe');
        const { left, top } = frame.getBoundingClientRect();
        const x = e.clientX - left - frame.clientLeft;
        const y = e.clientY - top - frame.clientTop;
        return [...(drawn.current?.doc.querySelectorAll('[data-box]') || [])].find((el) => {
            const r = el.getBoundingClientRect();
            return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
        });
    };
    const pick = (box) => { picked.current = box; mark('picked', box); };
    const follow = (stage, onMove, onEnd) => {
        const end = (e) => {
            stage.removeEventListener('pointermove', onMove);
            stage.removeEventListener('pointerup', end);
            stage.removeEventListener('pointercancel', end);
            onEnd(e.type === 'pointercancel');
        };
        stage.addEventListener('pointermove', onMove);
        stage.addEventListener('pointerup', end);
        stage.addEventListener('pointercancel', end);
    };
    const grabInPreview = (down) => {
        if (!editable || down.button !== 0 || !down.isPrimary) return;
        const stage = down.currentTarget;
        const el = boxAt(down);
        const box = el?.dataset.box || '';
        const finger = down.pointerType === 'touch';
        if (finger && (!box || picked.current !== box)) {
            follow(stage, () => {}, (scrolled) => { if (!scrolled) pick(box); });
            return;
        }
        if (!box) return;
        if (!finger) mark('over', box);

        held.current = true;
        stage.setPointerCapture(down.pointerId);
        const { doc, was, now: before, tops } = drawn.current;
        const grip = gripAt(down);
        if (grip) {
            const { width, height } = grip.picture.getBoundingClientRect();
            const label = doc.createElement('b');
            grip.append(label);
            // Products are never wider than the screen, so on a phone they can be smaller than asked for.
            const usual = box !== 'products' ? 0 : doc.documentElement.clientWidth <= 480 ? 232 : 360;
            const shown = (c, wide) => Math.min(c.size?.[box] || 100, usual ? Math.round((wide / usual) * 100) : Infinity);
            const start = shown(before, width);
            const drawnAt = shown(was, grip.picture.offsetWidth);
            let to = start;
            follow(stage, (e) => {
                // Pictures grow from the middle of their top edge, so the corner
                // moves by half the width. How far along that line it is now:
                const along = ((e.clientX - down.clientX) * (width / 2) + (e.clientY - down.clientY) * height) / ((width / 2) ** 2 + height ** 2);
                to = clamp(start * (1 + along), SIZES);
                if (Math.abs(to - 100) <= 2) to = 100;
                el.querySelectorAll(PICTURES[box]).forEach((picture) => {
                    picture.style.transformOrigin = 'top center';
                    picture.style.transform = `scale(${to / drawnAt})`;
                });
                const r = grip.picture.getBoundingClientRect();
                grip.style.left = `${r.right}px`;
                grip.style.top = `${r.bottom}px`;
                label.textContent = `${to}%`;
                if (drawn.current.doc === doc) drawn.current.now = resized(before, box, to);
            }, () => {
                held.current = false;
                label.remove();
                if (to === start) return;
                const top = el.getBoundingClientRect().top + stage.querySelector('iframe').getBoundingClientRect().top;
                resizedAt.current = { box, top, time: Date.now() };
                setSaveState('unsaved');
                setContent((c) => resized(c, box, to));
            });
            return;
        }
        // A phone shows half the sideways distance.
        const percent = (100 / el.parentElement.offsetWidth) * (doc.documentElement.clientWidth <= 480 ? 2 : 1);
        const from = was.shift?.[box] || { x: 0, y: 0 };
        let by = null;
        follow(stage, (e) => {
            const dx = e.clientX - down.clientX;
            const dy = e.clientY - down.clientY;
            if (!by && Math.hypot(dx, dy) < 4) return;
            by = [dx * percent, dy];
            const now = shifted(before, box, ...by, tops);
            const to = now.shift?.[box] || from;
            el.style.transform = `translate(${(to.x - from.x) / percent}px, ${to.y - from.y}px)`;
            if (drawn.current.doc === doc) drawn.current.now = now;
        }, () => {
            held.current = false;
            // On a phone the boxes are above the preview, so opening one would push it away.
            if (!finger) setOpenBox(box);
            else if (!by) pick('');
            if (!by) return;
            setSaveState('unsaved');
            setContent((c) => shifted(c, box, ...by, tops));
        });
    };
    const hoverPreview = (e) => {
        if (!editable || held.current || e.pointerType === 'touch') return;
        const box = boxAt(e)?.dataset.box || '';
        if (drawn.current?.over !== box) {
            if (drawn.current) drawn.current.over = box;
            mark('over', box);
        }
        e.currentTarget.style.cursor = gripAt(e) ? 'nwse-resize' : box ? 'grab' : '';
    };

    const upload = async (what, file, then) => {
        setUploading(what);
        setError('');
        try {
            const { url, clear } = await uploadNewsletterPhoto(file, token);
            await then(url, clear);
        } catch (err) {
            setError(err.message || 'That picture could not be used.');
        } finally {
            setUploading('');
        }
    };
    const clearImage = async () => {
        const from = content.heroImage;
        setUploading('clear');
        setUncut({});
        try {
            const url = await clearNewsletterPhoto(from, token);
            setSaveState('unsaved');
            // Another photo may have been put in while this one was being cut.
            setContent((c) => (c.heroImage === from ? { ...c, heroImage: url, clearImage: url } : c));
        } catch (err) {
            setUncut({ url: from, why: err.message || 'That picture could not be used.' });
        } finally {
            setUploading('');
        }
    };
    // Whole when it is a small drawing on a plain ground; a full picture fills.
    const usual = ({ fill, whole }) => (whole?.rooms[0] <= 60 ? whole : fill);
    /** One after another, and each shown as soon as it is done. */
    const clearProducts = async (ids) => {
        setUploading('products');
        setUncut({});
        const why = [];
        for (const pid of ids) {
            const p = known.current.get(pid);
            try {
                const url = await clearProductPhoto(p.images || [p.image], token);
                setSaveState('unsaved');
                setContent((c) => (c.products.includes(pid) ? { ...c, cutouts: { ...c.cutouts, [pid]: url } } : c));
            } catch (err) {
                why.push(`${p.title}: ${err.message || 'its photo could not be used'}.`);
            }
        }
        setUncut({ products: why });
        setUploading('');
    };
    const shopPhoto = (pid) => setContent((c) => {
        const { [pid]: _, ...cutouts } = c.cutouts || {};
        return { ...c, cutouts };
    });
    const pickBackground = async (url) => patch({ background: url, ...usual(await groundOf(url)) });
    const addBackground = async (url) => {
        const look = await groundOf(url);
        const { background } = await api.addBackground(token, { url, ground: look.fill.ground });
        setBackgrounds((list) => [background, ...list]);
        patch({ background: url, ...usual(look) });
    };
    const chosen = backgrounds.find((b) => b.url === content.background);
    const removeBackground = async ({ id: background, url }) => {
        const used = content.background === url;
        if (!window.confirm(`Delete this background?${used ? ' This newsletter goes back to black.' : ''} Other newsletters that already use it keep it.`)) return;
        try {
            if (background !== 'own') await api.removeBackground(token, background);
            setBackgrounds((list) => list.filter((b) => b.id !== background));
            if (used) patch({ background: '' });
        } catch (err) {
            setError(err.message);
        }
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

    const heroProduct = content.heroProduct && (known.current.get(content.heroProduct) || preview?.heroProduct);
    const search = (
        <>
            <input className="ret-note nl-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="SEARCH PRODUCTS" />
            {searching && <p className="nl-hint">SEARCHING…</p>}
        </>
    );
    const uncutIds = products.filter((pid) => known.current.get(pid)?.image && !content.cutouts?.[pid]);
    const fields = {
        image: (
            <>
                <Field label="IMAGE LINK" hint="Choose one of a product's photos, upload one, or paste an https:// link.">
                    <input className="ret-note" value={content.heroImage || ''} onChange={(e) => patch({ heroImage: e.target.value, heroProduct: '' })} placeholder="https://" />
                </Field>
                {editable && (
                    <div className="nl-photo-actions">
                        <button type="button" className="ret-btn ret-btn--ghost" aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>
                            {choosing ? 'CLOSE PRODUCT PHOTOS' : 'CHOOSE PRODUCT PHOTO'}
                        </button>
                        <UploadButton label="UPLOAD PHOTO" busy={uploading === 'image'}
                            onFile={(f) => upload('image', f, (url, clear) => patch({ heroImage: url, clearImage: clear ? url : '', heroProduct: '' }))} />
                        {content.heroImage && content.clearImage !== content.heroImage && (
                            <button type="button" className="ret-btn ret-btn--ghost" disabled={Boolean(uploading)} onClick={clearImage}>
                                {uploading === 'clear' ? 'REMOVING…' : 'REMOVE BACKGROUND'}
                            </button>
                        )}
                    </div>
                )}
                {editable && content.heroImage && (uncut.url === content.heroImage ? <p className="dash-error">{uncut.why}</p> : (
                    <span className="nl-hint nl-photo-hint">
                        {content.clearImage === content.heroImage
                            ? 'The background is see-through.'
                            : 'Remove background is for one item against a single flat colour.'}
                    </span>
                ))}
                {content.heroImage && (
                    <span className="nl-hint nl-photo-hint">
                        {heroProduct ? `Clicking it opens ${heroProduct.title}.` : 'Clicking it opens the same page as the button.'}
                    </span>
                )}
                {editable && choosing && (
                    <>
                        {search}
                        <div className="nl-photos">
                            {results.map((p) => (
                                <div key={p.id} role="group" aria-label={p.title}>
                                    <span className="nl-result-title">{p.title}</span>
                                    <div className="nl-photo-row">
                                        {flatFirst(p).map((url, i) => (
                                            <button type="button" key={url} className="nl-photo" aria-label={`Photo ${i + 1} of ${p.title}`}
                                                aria-pressed={content.heroImage === url}
                                                onClick={() => { patch({ heroImage: url, clearImage: '', heroProduct: p.id }); setUncut({}); setChoosing(false); }}>
                                                <img src={thumb(url, 200)} alt="" loading="lazy" />
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            ))}
                            {!searching && results.length === 0 && <p className="nl-hint">NO PRODUCT BY THAT NAME.</p>}
                        </div>
                    </>
                )}
            </>
        ),
        heading: (
            <>
                <Field label="HEADING"><input className="ret-note" value={content.heading || ''} onChange={set('heading')} maxLength={80} /></Field>
            </>
        ),
        intro: (
            <>
                <Field label="LINE UNDER THE HEADING"><input className="ret-note" value={content.intro || ''} onChange={set('intro')} maxLength={160} /></Field>
            </>
        ),
        body: (
            <>
                <Field label="TEXT" hint="A blank line starts a new paragraph. **Two asterisks** either side make words bold.">
                    <textarea className="ret-note nl-textarea" value={content.body || ''} onChange={set('body')} rows={8} maxLength={5000} />
                </Field>
            </>
        ),
        discount: (
            <>
                <Field label="CODE" hint="Optional. Make the code in the DISCOUNTS tab first — it is checked again before anything is sent.">
                    <input className="ret-note" value={content.discountCode || ''} onChange={set('discountCode')} maxLength={40} />
                </Field>
                {content.discountCode && preview?.discount && (
                    <p className="nl-ok">✓ {preview.discount.code} IS ACTIVE: {preview.discount.label.toUpperCase()}
                        {preview.discount.endsAt ? `, UNTIL ${new Date(preview.discount.endsAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }).toUpperCase()}` : ', NO END DATE'}</p>
                )}
                <Field label="NOTE UNDER THE CODE"><input className="ret-note" value={content.discountNote || ''} onChange={set('discountNote')} maxLength={100} /></Field>
            </>
        ),
        products: (
            <>
                <Field label="TITLE ABOVE THEM"><input className="ret-note" value={content.productsTitle || ''} onChange={set('productsTitle')} maxLength={40} /></Field>
                {products.length > 0 && (
                    <ul className="nl-chosen">
                        {products.map((pid, i) => {
                            const p = known.current.get(pid);
                            const cut = content.cutouts?.[pid];
                            return (
                                <li key={pid} className="nl-chosen-item">
                                    {p?.image ? <img src={thumb(cut || p.image, 200)} className={cut ? 'is-cut' : ''} alt="" /> : <span className="nl-noimg" />}
                                    <span className="nl-chosen-title">{p?.title || '…'}</span>
                                    <span className="nl-chosen-actions">
                                        <button type="button" className="dash-range-btn" disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                                        <button type="button" className="dash-range-btn" disabled={i === products.length - 1} onClick={() => move(i, 1)}>↓</button>
                                        {p?.image && <button type="button" className="dash-range-btn" onClick={() => patch({ heroImage: cut || p.image, clearImage: cut || '', heroProduct: pid })}>USE AS IMAGE</button>}
                                        {cut && <button type="button" className="dash-range-btn" onClick={() => { setSaveState('unsaved'); shopPhoto(pid); }}>SHOP PHOTO</button>}
                                        <button type="button" className="dash-range-btn" onClick={() => setProducts(products.filter((x) => x !== pid))}>✕</button>
                                    </span>
                                </li>
                            );
                        })}
                    </ul>
                )}
                {editable && uncutIds.length > 0 && (
                    <div className="nl-photo-actions">
                        <button type="button" className="ret-btn ret-btn--ghost" disabled={Boolean(uploading)} onClick={() => clearProducts(uncutIds)}>
                            {uploading === 'products' ? 'REMOVING…' : `REMOVE BACKGROUND${uncutIds.length > 1 ? 'S' : ''}`}
                        </button>
                    </div>
                )}
                {uncut.products?.map((why) => <p key={why} className="dash-error">{why}</p>)}
                {editable && uncutIds.length > 0 && <span className="nl-hint nl-photo-hint">Uses each product&apos;s flat photo, not the one on a model.</span>}
                {editable && products.length < 6 && (
                    <>
                        {search}
                        <div className="nl-results">
                            {results.filter((p) => !products.includes(p.id)).map((p) => (
                                <button type="button" key={p.id} className="nl-result" onClick={() => setProducts([...products, p.id])}>
                                    {p.image ? <img src={thumb(p.image, 400)} alt="" /> : <span className="nl-noimg" />}
                                    <span className="nl-result-title">{p.title}</span>
                                    <span className="nl-result-price">
                                        {p.compareAt && <s>{rs(p.compareAt)}</s>} {rs(p.price)}{!p.inStock && ' · SOLD OUT'}
                                    </span>
                                </button>
                            ))}
                        </div>
                    </>
                )}
            </>
        ),
        button: (
            <>
                <Field label="LABEL" hint="Leave empty for no button."><input className="ret-note" value={content.ctaLabel || ''} onChange={set('ctaLabel')} maxLength={30} /></Field>
                <Field label="LINK" hint="A page on the site, like /shop/all, or a full https:// link.">
                    <input className="ret-note" value={content.ctaLink || ''} onChange={set('ctaLink')} placeholder="/shop/all" />
                </Field>
            </>
        ),
    };
    const summaries = {
        image: content.heroImage && 'PHOTO',
        heading: content.heading,
        intro: content.intro,
        body: content.body,
        discount: content.discountCode,
        products: products.length > 0 && `${products.length} OF 6`,
        button: content.ctaLabel,
    };

    return (
        <>
            <div className="nl-bar nl-bar--editor">
                <button className="dash-range-btn" onClick={onClose}>← ALL NEWSLETTERS</button>
                {editable && (
                    <div className="dash-range">
                        <button type="button" className="dash-range-btn" disabled={!canUndo} onClick={() => step(true)} title="Undo (Ctrl or ⌘ + Z)">UNDO</button>
                        <button type="button" className="dash-range-btn" disabled={!canRedo} onClick={() => step(false)} title="Redo (Ctrl or ⌘ + Shift + Z)">REDO</button>
                    </div>
                )}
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

                        <h2 className="dash-subtitle">BACKGROUND</h2>
                        <div className="nl-grounds">
                            <button type="button" className={`nl-ground${content.background ? '' : ' is-active'}`} aria-pressed={!content.background}
                                onClick={() => patch({ background: '' })}>BLACK</button>
                            {/* One that was taken off the list still belongs to this newsletter. */}
                            {[...(content.background && !chosen ? [{ id: 'own', url: content.background }] : []), ...backgrounds].map((b) => (
                                <span key={b.id} className="nl-ground-item">
                                    <button type="button" className={`nl-ground${content.background === b.url ? ' is-active' : ''}`}
                                        aria-pressed={content.background === b.url} aria-label="Use this background"
                                        style={{ backgroundImage: `url('${thumb(b.url, 200)}')` }}
                                        onClick={() => pickBackground(b.url).catch(() => setError('That background could not be opened. Please try again.'))} />
                                    {editable && <button type="button" className="nl-ground-delete" aria-label="Delete this background" title="Delete" onClick={() => removeBackground(b)}>✕</button>}
                                </span>
                            ))}
                            {editable && <UploadButton label="+ UPLOAD" className="nl-ground" busy={uploading === 'background'} onFile={(f) => upload('background', f, addBackground)} />}
                        </div>
                        {content.background ? (
                            <div className="nl-field">
                                {looks.url === background && looks.whole && (
                                    <>
                                        <span className="nl-label">PLACE THE PICTURE</span>
                                        <div className="dash-range">
                                            {[['FILL THE EMAIL', looks.fill], [`WHOLE, AT THE ${looks.whole.fit.toUpperCase()}`, looks.whole]].map(([label, look]) => (
                                                <button type="button" key={label} className={`dash-range-btn${content.fit === look.fit ? ' is-active' : ''}`}
                                                    aria-pressed={content.fit === look.fit}
                                                    onClick={() => patch({ ground: look.ground, fit: look.fit, rooms: look.rooms })}>{label}</button>
                                            ))}
                                        </div>
                                        <span className="nl-hint">Filling cuts the sides off on a phone. Whole shows all of it everywhere, and its plain colour carries on for the rest.</span>
                                    </>
                                )}
                                <span className="nl-label">FADE THE PICTURE</span>
                                <div className="dash-range">
                                    {[[0, 'NONE'], [40, 'SOME'], [70, 'A LOT']].map(([fade, label]) => (
                                        <button type="button" key={fade} className={`dash-range-btn${(content.fade || 0) === fade ? ' is-active' : ''}`}
                                            aria-pressed={(content.fade || 0) === fade} onClick={() => patch({ fade })}>{label}</button>
                                    ))}
                                </div>
                                <span className="nl-hint">Keeps the text readable on a busy photo.</span>
                                <span className="nl-label">TEXT COLOUR</span>
                                <div className="dash-range">
                                    {[['light', 'WHITE'], ['dark', 'BLACK']].map(([ink, label]) => (
                                        <button type="button" key={ink} className={`dash-range-btn${content.ink === ink ? ' is-active' : ''}`}
                                            aria-pressed={content.ink === ink} onClick={() => patch({ ink })}>{label}</button>
                                    ))}
                                </div>
                                <span className="nl-hint">Outlook on Windows shows one plain colour instead of the picture.</span>
                            </div>
                        ) : <p className="nl-hint">Upload an upright picture. Plain, soft ones keep the text easy to read.</p>}

                        <h2 className="dash-subtitle">BOXES</h2>
                        {editable && <p className="nl-hint nl-boxes-hint">Drag a box by its dots, or use the arrows. Click its name to edit it. To move one a little, drag it in the preview (with a finger, tap it first). Drag the round handle in a photo&apos;s corner to resize it.</p>}
                        {order.map((box, i) => {
                            const text = texts.find((t) => t.id === box);
                            return (
                                <Box key={box} id={box} name={BOXES[box] || 'TEXT'} summary={text ? text.text : summaries[box]}
                                    editable={editable} open={!editable || openBox === box}
                                    onToggle={() => setOpenBox(openBox === box ? '' : box)}
                                    align={content.align?.[box] || 'center'}
                                    size={content.size?.[box] || 100}
                                    onSize={PICTURES[box] ? (to) => { setSaveState('unsaved'); setContent((c) => resized(c, box, to)); } : null}
                                    onAlign={canAlign(box) ? (a) => patch({
                                        align: { ...content.align, [box]: a },
                                        shift: { ...content.shift, [box]: { x: 0, y: content.shift?.[box]?.y || 0 } },
                                    }) : null}
                                    onNudge={editable && preview?.tops?.[box] != null
                                        ? (dx, dy) => { setSaveState('unsaved'); setContent((c) => shifted(c, box, dx, dy, preview.tops)); } : null}
                                    onReset={(content.shift?.[box]?.x || content.shift?.[box]?.y)
                                        ? () => patch({ shift: { ...content.shift, [box]: { x: 0, y: 0 } } }) : null}
                                    first={i === 0} last={i === order.length - 1} onMove={(d) => place(box, i + d)}
                                    onRemove={text && (() => removeText(box))}
                                    dragging={dragging === box} onGrab={() => grab(box)}>
                                    {text ? (
                                        <Field label="TEXT" hint="A blank line starts a new paragraph. **Two asterisks** either side make words bold.">
                                            <textarea className="ret-note nl-textarea" value={text.text} rows={4} maxLength={1500}
                                                onChange={(e) => patch({ texts: texts.map((t) => (t.id === box ? { ...t, text: e.target.value } : t)) })} />
                                        </Field>
                                    ) : fields[box]}
                                </Box>
                            );
                        })}
                        {editable && texts.length < MAX_TEXTS && (
                            <button type="button" className="ret-btn ret-btn--ghost" onClick={addText}>+ TEXT BOX</button>
                        )}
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
                        <div className="nl-stage" ref={holdPage} onPointerDown={grabInPreview} onPointerMove={hoverPreview} onPointerLeave={() => { if (drawn.current) drawn.current.over = ''; if (!held.current) mark('over', ''); }}>
                            <iframe
                                key={device}
                                title="Newsletter preview"
                                className={`nl-frame nl-frame--${device}`}
                                srcDoc={preview.html}
                                sandbox="allow-same-origin"
                                tabIndex={-1}
                                style={{ height: frameHeight + 1 /* its border */ }}
                                onLoad={(e) => {
                                    const doc = e.currentTarget.contentDocument;
                                    if (!doc) return;
                                    // Exactly as tall as the email, and again when its fonts or pictures arrive.
                                    // The document itself is never shorter than the frame, so it cannot say.
                                    new ResizeObserver(() => {
                                        const height = Math.floor(doc.body?.getBoundingClientRect().height || 0);
                                        if (height && doc.defaultView) setFrameHeight(height);
                                    }).observe(doc.body);
                                    showPreview(doc);
                                }}
                            />
                        </div>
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
