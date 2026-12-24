import React, { useCallback, useEffect, useState } from 'react';
import { adminAPI } from '../lib/api';
import { uploadSitePhoto, thumb } from '../lib/productPhotos';

/**
 * The homepage, About and sign-in photos. They stay in Shopify until the copy
 * button is pressed; the rules are in server/services/site-photos.js.
 */
const AdminPhotos = ({ token }) => {
    const [data, setData] = useState(null);
    const [error, setError] = useState('');
    const [note, setNote] = useState('');
    const [busy, setBusy] = useState(''); // the slot being changed, or 'copy'

    const load = useCallback(() => adminAPI.sitePhotos.list(token).then(setData), [token]);
    useEffect(() => { load().catch((err) => setError(err.message)); }, [load]);

    const act = async (what, fn, done) => {
        setBusy(what);
        setError('');
        setNote('');
        try {
            await fn();
            await load();
            setNote(done);
        } catch (err) {
            setError(err.message);
        } finally {
            setBusy('');
        }
    };

    const change = (place, file) => file && act(place.slot, async () => {
        const photo = await uploadSitePhoto(file, token);
        await adminAPI.sitePhotos.set(token, place.slot, photo);
    }, `CHANGED: ${place.name.toUpperCase()}. IT SHOWS IN THE SHOP WITHIN A MINUTE, OR WITHIN AN HOUR FOR SOMEONE WHO WAS JUST THERE.`);

    return (
        <>
            {error && <p className="dash-error" role="alert">{error}</p>}
            {note && <p className="nl-ok" role="status">{note}</p>}
            {!data && !error && <p className="dash-note">LOADING…</p>}

            {data && !data.copied && (
                <>
                    <p className="dash-note prod-warning">These photos are still in Shopify. Copy them here to change them on this page.</p>
                    <div className="nl-bar">
                        <button className="ret-btn" disabled={Boolean(busy) || !data.configured}
                            onClick={() => act('copy', () => adminAPI.sitePhotos.copy(token), 'COPIED. THE SHOP NOW USES THE PHOTOS ON THIS PAGE.')}>
                            {busy ? 'COPYING, ABOUT A MINUTE…' : 'COPY FROM SHOPIFY'}
                        </button>
                        {!data.configured && <span className="nl-hint">PHOTO STORAGE IS NOT SET UP ON THE SERVER.</span>}
                    </div>
                </>
            )}

            {data?.copied && [...new Set(data.photos.map((p) => p.page))].map((page) => (
                <section key={page}>
                    <h2 className="dash-subtitle">{page}</h2>
                    <div className="site-photos">
                        {data.photos.filter((p) => p.page === page).map((p) => (
                            <figure key={p.slot} className="site-photo">
                                {p.url ? <img src={thumb(p.url, 600)} alt={p.name} loading="lazy" /> : <span className="nl-noimg" />}
                                <figcaption>
                                    <span className="site-photo-name">{p.name}</span>
                                    <span className="nl-hint">{p.hint}</span>
                                </figcaption>
                                <label className={`ret-btn ret-btn--ghost site-photo-change${busy ? ' is-busy' : ''}`}>
                                    {busy === p.slot ? 'UPLOADING…' : 'CHANGE PHOTO'}
                                    <input type="file" accept="image/*" disabled={Boolean(busy)} aria-label={`New photo: ${p.name}`}
                                        onChange={(e) => { const [file] = e.target.files; e.target.value = ''; change(p, file); }} />
                                </label>
                            </figure>
                        ))}
                    </div>
                </section>
            ))}
        </>
    );
};

export default AdminPhotos;
