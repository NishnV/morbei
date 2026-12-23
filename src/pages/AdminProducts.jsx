import React, { useCallback, useEffect, useState } from 'react';
import { adminAPI } from '../lib/api';
import { uploadProductPhoto, thumb } from '../lib/productPhotos';

/**
 * Our own copy of the products, on its way to replacing Shopify's.
 *
 * Customers still see Shopify's until the shop is switched over, and this
 * screen says so. The rules are in server/services/catalogue.js.
 */

const rs = (n) => `RS. ${Number(n).toLocaleString('en-IN')}`;
const many = (n, one, more = `${one}S`) => `${n} ${n === 1 ? one : more}`;
const when = (iso) => new Date(iso).toLocaleString('en-IN', {
    day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata',
});
const prices = (variants) => {
    const all = variants.map((v) => v.price);
    if (!all.length) return 'NO PRICE';
    const [low, high] = [Math.min(...all), Math.max(...all)];
    return low === high ? rs(low) : `${rs(low)} – ${rs(high)}`;
};

const Field = ({ label, hint, children }) => (
    <label className="nl-field">
        <span className="nl-label">{label}</span>
        {children}
        {hint && <span className="nl-hint">{hint}</span>}
    </label>
);

const DETAILS = [
    ['product_measurement', 'SIZE CHART', 'One size per line, with | between the columns.', 8],
    ['composition_and_care', 'COMPOSITION AND CARE', null, 4],
    ['shipping', 'SHIPPING', null, 4],
];

/* ── One product ── */

const Editor = ({ token, product, collections, onDone, onCancel }) => {
    const [form, setForm] = useState(product);
    const [busy, setBusy] = useState('');
    const [error, setError] = useState('');
    const changed = form !== product;

    // The dashboard is one page, so leaving it is the only thing the
    // browser can warn about; CANCEL asks for itself.
    useEffect(() => {
        if (!changed) return undefined;
        const warn = (e) => e.preventDefault();
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, [changed]);

    const patch = (next) => setForm((f) => ({ ...f, ...(typeof next === 'function' ? next(f) : next) }));
    const set = (key) => (e) => patch({ [key]: e.target.value });
    const setVariant = (i, next) => patch((f) => ({ variants: f.variants.map((v, n) => (n === i ? { ...v, ...next } : v)) }));
    const drop = (key, i) => patch((f) => ({ [key]: f[key].filter((_, n) => n !== i) }));
    const move = (i, by) => patch((f) => {
        const images = [...f.images];
        [images[i], images[i + by]] = [images[i + by], images[i]];
        return { images };
    });

    const setColor = (i, next) => patch((f) => {
        const old = f.colors[i].name;
        return {
            colors: f.colors.map((c, n) => (n === i ? { ...c, ...next } : c)),
            variants: 'name' in next ? f.variants.map((v) => (v.color === old ? { ...v, color: next.name } : v)) : f.variants,
        };
    });
    const addColor = () => patch((f) => {
        let n = f.colors.length + 1;
        while (f.colors.some((c) => c.name === `Colour ${n}`)) n += 1;
        const name = `Colour ${n}`;
        const first = f.colors[0]?.name;
        // The first colour takes the sizes already there; each one after it
        // starts with the same sizes and prices, and no stock.
        return {
            colors: [...f.colors, { name, hex: '' }],
            variants: first === undefined
                ? f.variants.map((v) => ({ ...v, color: name }))
                : [...f.variants, ...f.variants.filter((v) => v.color === first)
                    .map((v) => ({ size: v.size, color: name, price: v.price, compareAt: v.compareAt, stock: 0 }))],
        };
    });
    const addSize = () => patch((f) => {
        const last = f.variants.at(-1);
        return { variants: [...f.variants, { size: '', color: last?.color ?? f.colors[0]?.name ?? '', price: last?.price ?? '', compareAt: last?.compareAt ?? null, stock: 0 }] };
    });

    const upload = async (e) => {
        const files = [...e.target.files];
        e.target.value = '';
        setError('');
        try {
            for (const [i, file] of files.entries()) {
                setBusy(`UPLOADING ${i + 1} OF ${files.length}…`);
                const photo = await uploadProductPhoto(file, token);
                patch((f) => ({ images: [...f.images, { ...photo, alt: '', stored: true }] }));
            }
        } catch (err) {
            setError(err.message);
        } finally {
            setBusy('');
        }
    };

    const act = async (label, fn, done) => {
        setBusy(label);
        setError('');
        try {
            const result = await fn();
            await onDone(done, result);
        } catch (err) {
            setError(err.message);
            setBusy('');
        }
    };

    const save = (e) => {
        e.preventDefault();
        act('SAVING…', () => adminAPI.products.update(token, product.id, form), `${form.title.toUpperCase()} SAVED.`);
    };

    return (
        <form onSubmit={save}>
            <div className="nl-bar">
                <button type="button" className="dash-range-btn" disabled={Boolean(busy)}
                    onClick={() => (!changed || window.confirm('Leave without saving your changes?')) && onCancel()}>
                    ← ALL PRODUCTS
                </button>
                <span className="ret-product">{product.title}</span>
            </div>

            <fieldset className="nl-fieldset" disabled={Boolean(busy)}>
                <h2 className="dash-subtitle">PHOTOS</h2>
                <div className="prod-photos">
                    {form.images.map((img, i) => (
                        <div key={img.id ?? img.url} className="prod-photo">
                            <img src={thumb(img.url, 400)} alt={img.alt || `${form.title}, photo ${i + 1}`} loading="lazy" />
                            <div className="nl-chosen-actions">
                                <button type="button" className="dash-range-btn" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move photo ${i + 1} earlier`}>←</button>
                                <button type="button" className="dash-range-btn" disabled={i === form.images.length - 1} onClick={() => move(i, 1)} aria-label={`Move photo ${i + 1} later`}>→</button>
                                <button type="button" className="dash-range-btn" onClick={() => drop('images', i)} aria-label={`Remove photo ${i + 1}`}>REMOVE</button>
                            </div>
                        </div>
                    ))}
                </div>
                <label className="ret-btn ret-btn--ghost prod-upload">
                    ADD PHOTOS
                    <input type="file" accept="image/*" multiple onChange={upload} />
                </label>
                <p className="nl-hint">The first photo is the one shown in the shop grid, bag and emails.</p>

                <div className="prod-columns">
                    <div>
                        <h2 className="dash-subtitle">PRODUCT</h2>
                        <Field label="NAME"><input className="ret-note" value={form.title} maxLength={120} required onChange={set('title')} /></Field>
                        <Field label="SHOWN IN THE SHOP">
                            <select className="ret-note disc-select" value={form.status} onChange={set('status')}>
                                <option value="active">YES</option>
                                <option value="hidden">NO, HIDDEN</option>
                            </select>
                        </Field>
                        <Field label="DESCRIPTION" hint="Leave an empty line between paragraphs.">
                            <textarea className="ret-note nl-textarea" rows={6} value={form.description} onChange={set('description')} />
                        </Field>
                        <div className="nl-field">
                            <span className="nl-label">COLLECTIONS</span>
                            <div className="disc-checks">
                                {collections.map((c) => (
                                    <label key={c.id}>
                                        <input type="checkbox" checked={form.collectionIds.includes(c.id)}
                                            onChange={(e) => patch((f) => ({
                                                collectionIds: e.target.checked ? [...f.collectionIds, c.id] : f.collectionIds.filter((x) => x !== c.id),
                                            }))} /> {c.title.toUpperCase()}
                                    </label>
                                ))}
                            </div>
                        </div>
                    </div>
                    <div>
                        <h2 className="dash-subtitle">DETAILS</h2>
                        {DETAILS.map(([key, label, hint, rows]) => (
                            <Field key={key} label={label} hint={hint}>
                                <textarea className={`ret-note nl-textarea${key === 'product_measurement' ? ' prod-chart' : ''}`} rows={rows} value={form.details[key] || ''}
                                    onChange={(e) => patch((f) => ({ details: { ...f.details, [key]: e.target.value } }))} />
                            </Field>
                        ))}
                    </div>
                </div>

                <h2 className="dash-subtitle">COLOURS</h2>
                {form.colors.map((c, i) => (
                    <div key={i} className="prod-color">
                        <input type="color" value={c.hex || '#000000'} aria-label={`Shade of ${c.name}`} onChange={(e) => setColor(i, { hex: e.target.value })} />
                        <input className="ret-note" value={c.name} aria-label="Colour name" maxLength={40} onChange={(e) => setColor(i, { name: e.target.value })} />
                        {!c.hex && <span className="nl-hint">NO SHADE CHOSEN</span>}
                        {!form.variants.some((v) => v.color === c.name && v.fromShopify) && (
                            <button type="button" className="dash-range-btn"
                                onClick={() => patch((f) => ({
                                    colors: f.colors.filter((_, n) => n !== i),
                                    // Its sizes go with it, unless it was the only
                                    // colour, when they are simply colourless again.
                                    variants: f.colors.length === 1 ? f.variants.map((v) => ({ ...v, color: '' })) : f.variants.filter((v) => v.color !== c.name),
                                }))}>REMOVE</button>
                        )}
                    </div>
                ))}
                <button type="button" className="ret-btn ret-btn--ghost" onClick={addColor}>ADD COLOUR</button>

                <h2 className="dash-subtitle">SIZES, PRICES AND STOCK</h2>
                <div className="prod-scroll">
                    <table className="dash-table prod-sizes">
                        <thead><tr><th>SIZE</th>{form.colors.length > 1 && <th>COLOUR</th>}<th>PRICE (RS.)</th><th>OLD PRICE (RS.)</th><th>STOCK</th><th /></tr></thead>
                        <tbody>
                            {form.variants.map((v, i) => (
                                <tr key={v.id ?? `new-${i}`}>
                                    <td>{v.fromShopify ? v.size : (
                                        <input className="ret-note" value={v.size} maxLength={20} required aria-label="Size" onChange={(e) => setVariant(i, { size: e.target.value.toUpperCase() })} />
                                    )}</td>
                                    {form.colors.length > 1 && (
                                        <td>{v.fromShopify ? v.color : (
                                            <select className="ret-note disc-select" value={v.color} aria-label="Colour" onChange={(e) => setVariant(i, { color: e.target.value })}>
                                                {form.colors.map((c, n) => <option key={n} value={c.name}>{c.name}</option>)}
                                            </select>
                                        )}</td>
                                    )}
                                    <td>{v.fromShopify ? v.price : (
                                        <input className="ret-note" type="number" min="1" step="0.01" required value={v.price} aria-label={`Price of ${v.size}`} onChange={(e) => setVariant(i, { price: e.target.value })} />
                                    )}</td>
                                    <td>{v.fromShopify ? (v.compareAt ?? '—') : (
                                        <input className="ret-note" type="number" min="1" step="0.01" value={v.compareAt ?? ''} aria-label={`Old price of ${v.size}`} onChange={(e) => setVariant(i, { compareAt: e.target.value })} />
                                    )}</td>
                                    <td>{v.fromShopify ? v.stock : (
                                        <input className="ret-note" type="number" min="0" step="1" value={v.stock} aria-label={`Stock of ${v.size}`} onChange={(e) => setVariant(i, { stock: e.target.value })} />
                                    )}</td>
                                    <td>{!v.fromShopify && <button type="button" className="dash-range-btn" onClick={() => drop('variants', i)}>REMOVE</button>}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
                <div className="nl-chosen-actions prod-size-actions">
                    <button type="button" className="ret-btn ret-btn--ghost" onClick={addSize}>ADD SIZE</button>
                    {form.variants.filter((v) => !v.fromShopify).length > 1 && (
                        <button type="button" className="ret-btn ret-btn--ghost" onClick={() => patch((f) => ({
                            variants: f.variants.map((v) => (v.fromShopify ? v : { ...v, price: f.variants[0].price, compareAt: f.variants[0].compareAt })),
                        }))}>USE THE FIRST PRICE FOR ALL</button>
                    )}
                </div>
                <p className="nl-hint">
                    An old price shows crossed out next to the price.
                    {form.variants.some((v) => v.fromShopify) && ' Change prices and stock in Shopify for now: that is what checkout charges and counts. They are copied from there.'}
                </p>

                <h2 className="dash-subtitle">GOOGLE</h2>
                <Field label="TITLE" hint="Optional. The product name is used when empty."><input className="ret-note" value={form.seoTitle} maxLength={200} onChange={set('seoTitle')} /></Field>
                <Field label="DESCRIPTION" hint="Optional. The product description is used when empty."><textarea className="ret-note nl-textarea" rows={2} maxLength={500} value={form.seoDescription} onChange={set('seoDescription')} /></Field>
                <p className="nl-hint">Web address: /product/{product.handle}</p>
            </fieldset>

            {error && <p className="dash-error" role="alert">{error}</p>}
            <div className="ret-actions prod-save">
                <button className="ret-btn" type="submit" disabled={Boolean(busy) || !changed}>{busy || 'SAVE'}</button>
                {product.fromShopify && product.edited && (
                    <button type="button" className="ret-btn ret-btn--ghost" disabled={Boolean(busy)}
                        onClick={() => window.confirm(`Drop every change made here to ${product.title} and use Shopify's version?`)
                            && act('COPYING…', () => adminAPI.products.reset(token, product.id), `${product.title.toUpperCase()} MATCHES SHOPIFY AGAIN.`)}>
                        GO BACK TO SHOPIFY&apos;S VERSION
                    </button>
                )}
                {!product.fromShopify && (
                    <button type="button" className="ret-btn ret-btn--ghost" disabled={Boolean(busy)}
                        onClick={() => window.confirm(`Delete ${product.title}? This cannot be undone.`)
                            && act('DELETING…', () => adminAPI.products.remove(token, product.id), `${product.title.toUpperCase()} DELETED.`)}>
                        DELETE
                    </button>
                )}
            </div>
        </form>
    );
};

/* ── All products ── */

const AdminProducts = ({ token }) => {
    const [data, setData] = useState(null);
    const [openId, setOpenId] = useState(null);
    const [name, setName] = useState('');
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState('');
    const [problems, setProblems] = useState([]);
    const [error, setError] = useState('');

    const load = useCallback(async () => {
        try {
            setData(await adminAPI.products.list(token));
        } catch (err) {
            setError(err.message);
        }
    }, [token]);
    useEffect(() => { load(); }, [load]);

    // The photos follow a copy in the background. Not while a product is
    // open: a fresh list would be fine, but there is nothing to show it on.
    const copying = Boolean(data?.photos.running || data?.photos.making) && !openId;
    useEffect(() => {
        if (!copying) return undefined;
        const timer = setInterval(load, 3000);
        return () => clearInterval(timer);
    }, [copying, load]);

    const act = async (fn) => {
        setBusy(true);
        setNote('');
        setProblems([]);
        setError('');
        try {
            await fn();
        } catch (err) {
            setError(err.message);
        } finally {
            setBusy(false);
        }
    };

    const copy = () => act(async () => {
        const r = await adminAPI.products.copy(token);
        await load();
        setNote(`COPIED ${many(r.products, 'PRODUCT')} AND ${many(r.sizes, 'SIZE')}.${r.kept.length ? ` KEPT YOUR CHANGES TO ${r.kept.join(', ').toUpperCase()}.` : ''}`);
        setProblems(r.problems);
    });

    const create = (e) => {
        e.preventDefault();
        act(async () => {
            const { id } = await adminAPI.products.create(token, name);
            await load();
            setName('');
            setOpenId(id);
        });
    };

    const open = data?.products.find((p) => p.id === openId);
    if (open) {
        return (
            <Editor key={`${open.id}-${open.version}`} token={token} product={open} collections={data.collections}
                onCancel={() => { setOpenId(null); load(); }}
                onDone={async (done, result) => {
                    await load();
                    setOpenId(null);
                    setError('');
                    setNote(done);
                    setProblems(result?.problems || []);
                    window.scrollTo(0, 0);
                }} />
        );
    }

    const { photos } = data || {};
    return (
        <>
            <p className="dash-note prod-warning">
                {data?.serving
                    ? 'LIVE. Customers see the products on this page. Change names, photos and text here. Change prices and stock in Shopify: they are copied here every few minutes. New products and new sizes still have to be added in Shopify: checkout cannot sell them otherwise yet.'
                    : 'NOT LIVE YET. Customers still see the products in Shopify, so keep changing prices, stock and photos there. Changes made here are saved, but nobody sees them until the shop is switched over.'}
            </p>
            {error && <p className="dash-error" role="alert">{error}</p>}
            {note && <p className="nl-ok" role="status">{note}</p>}
            {problems.map((p) => <p key={p} className="dash-error">{p}</p>)}
            {!data && !error && <p className="dash-note">LOADING…</p>}

            {data && (
                <>
                    <div className="nl-bar">
                        <button className="ret-btn" disabled={busy} onClick={copy}>
                            {busy ? 'WORKING…' : data.products.length ? 'COPY AGAIN FROM SHOPIFY' : 'COPY FROM SHOPIFY'}
                        </button>
                        {data.copiedAt && <span className="nl-hint">LAST COPIED {when(data.copiedAt).toUpperCase()}</span>}
                    </div>
                    {photos.running && <p className="nl-ok" role="status">COPYING PHOTOS: {photos.left} LEFT.</p>}
                    {!photos.running && photos.left > 0 && (
                        <p className="dash-error">
                            {many(photos.left, 'PHOTO')} NOT COPIED YET.{' '}
                            {photos.configured ? `Press the copy button to try again.${photos.failed.length ? ` Affected: ${photos.failed.join(', ')}.` : ''}`
                                : 'Photo storage (Cloudinary) is not set up on the server.'}
                        </p>
                    )}
                    {!photos.running && photos.left === 0 && data.products.length > 0 && (photos.sizing > 0 ? (
                        <p className="nl-ok" role="status">
                            {photos.making ? 'PREPARING' : 'NOT READY YET:'} THE SIZES OF {many(photos.sizing, 'PHOTO')}. Customers get Shopify&apos;s copy of a photo until ours is ready.
                        </p>
                    ) : <p className="nl-ok">EVERY PHOTO IS IN OUR OWN STORAGE, READY IN EVERY SIZE.</p>)}

                    <h2 className="dash-subtitle">{many(data.products.length, 'PRODUCT')}</h2>
                    {data.products.map((p) => {
                        const out = p.variants.filter((v) => v.stock <= 0).map((v) => (p.colors.length > 1 ? `${v.size} ${v.color.toUpperCase()}` : v.size));
                        return (
                            <article key={p.id} className="ret-card prod-row">
                                {p.images[0] ? <img src={thumb(p.images[0].url)} alt="" loading="lazy" /> : <span className="nl-noimg" />}
                                <div className="prod-row-text">
                                    <header className="ret-head">
                                        <span className="ret-product">{p.title}</span>
                                        {p.edited && p.fromShopify && <span className="ret-status ret-status--requested">CHANGED HERE</span>}
                                        {!p.fromShopify && <span className="ret-status ret-status--requested">ONLY HERE</span>}
                                        <span className={`ret-status ret-status--${p.status === 'active' ? 'approved' : 'rejected'}`}>{p.status === 'active' ? 'IN SHOP' : 'HIDDEN'}</span>
                                    </header>
                                    <dl className="ret-meta">
                                        <div><dt>PRICE</dt><dd>{prices(p.variants)}</dd></div>
                                        <div><dt>STOCK</dt><dd>{p.variants.reduce((n, v) => n + v.stock, 0)}{out.length ? ` · SOLD OUT: ${out.join(', ')}` : ''}</dd></div>
                                        <div><dt>PHOTOS</dt><dd>{p.images.length}</dd></div>
                                        <div><dt>COLLECTIONS</dt><dd>{data.collections.filter((c) => p.collectionIds.includes(c.id)).map((c) => c.title.toUpperCase()).join(', ') || 'NONE'}</dd></div>
                                    </dl>
                                    <button className="ret-btn ret-btn--ghost" disabled={busy} onClick={() => { setNote(''); setProblems([]); setOpenId(p.id); }}>EDIT</button>
                                </div>
                            </article>
                        );
                    })}

                    <h2 className="dash-subtitle">NEW PRODUCT</h2>
                    <form className="nl-bar" onSubmit={create}>
                        <input className="ret-note" value={name} maxLength={120} required placeholder="NAME" aria-label="Name of the new product" onChange={(e) => setName(e.target.value)} />
                        <button className="ret-btn" type="submit" disabled={busy}>CREATE</button>
                    </form>
                    <p className="nl-hint">It starts hidden. Add photos, sizes and a price next.</p>
                </>
            )}
        </>
    );
};

export default AdminProducts;
