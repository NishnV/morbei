import React, { useCallback, useEffect, useState } from 'react';
import { adminAPI } from '../lib/api';
import { uploadSitePhoto, uploadSiteVideo, thumb } from '../lib/productPhotos';

const SOON = 'IT SHOWS IN THE SHOP WITHIN A MINUTE, OR WITHIN AN HOUR FOR SOMEONE WHO WAS JUST THERE.';
const PREPARING_MS = 6 * 60 * 1000;

const FileButton = ({ children, accept, label, disabled, onFile }) => (
    <label className={`ret-btn ret-btn--ghost site-photo-change${disabled ? ' is-busy' : ''}`}>
        {children}
        <input type="file" accept={accept} disabled={disabled} aria-label={label}
            onChange={(e) => { const [file] = e.target.files; e.target.value = ''; if (file) onFile(file); }} />
    </label>
);

/**
 * The homepage, About and sign-in photos. They stay in Shopify until the copy
 * button is pressed; the rules are in server/services/site-photos.js.
 *
 * A homepage place can hold a photo and a video, and shows one of them.
 */
const AdminPhotos = ({ token }) => {
    const [data, setData] = useState(null);
    const [error, setError] = useState('');
    const [note, setNote] = useState('');
    const [busy, setBusy] = useState(''); // the slot being changed, or 'copy'
    const [doing, setDoing] = useState('');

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
            setDoing('');
        }
    };

    const changePhoto = (place, file) => act(place.slot, async () => {
        setDoing('photo');
        const photo = await uploadSitePhoto(file, token);
        await adminAPI.sitePhotos.set(token, place.slot, photo);
    }, `CHANGED: ${place.name.toUpperCase()}. ${SOON}`);

    const changeVideo = (place, file) => act(place.slot, async () => {
        setDoing('video');
        const video = await uploadSiteVideo(file, token);
        setDoing('preparing');
        const until = Date.now() + PREPARING_MS;
        while ((await adminAPI.sitePhotos.setVideo(token, place.slot, video)).waiting) {
            if (Date.now() > until) throw new Error('The video is taking too long to prepare, so nothing was changed. Try a shorter or smaller one.');
            await new Promise((done) => { setTimeout(done, 4000); });
        }
    }, `CHANGED: ${place.name.toUpperCase()} IS NOW A VIDEO. ${SOON}`);

    const show = (place, video) => act(place.slot, () => adminAPI.sitePhotos.shows(token, place.slot, video),
        `${place.name.toUpperCase()} NOW SHOWS THE ${video ? 'VIDEO' : 'PHOTO'}. ${SOON}`);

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
                                {p.showsVideo
                                    ? <video src={p.video.small} poster={p.video.smallPoster} controls muted loop playsInline preload="none" aria-label={p.name} />
                                    : p.url ? <img src={thumb(p.url, 600)} alt={p.name} loading="lazy" /> : <span className="nl-noimg" />}
                                <figcaption>
                                    <span className="site-photo-name">{p.name}</span>
                                    <span className="nl-hint">{p.hint}{p.takesVideo && ' A video: up to 30 seconds and 100 MB, played without sound.'}</span>
                                </figcaption>
                                {p.video && (
                                    <div className="dash-range" role="group" aria-label={`${p.name} shows`}>
                                        {[false, true].map((video) => (
                                            <button type="button" key={String(video)} disabled={Boolean(busy)} aria-pressed={p.showsVideo === video}
                                                className={`dash-range-btn${p.showsVideo === video ? ' is-active' : ''}`}
                                                onClick={() => p.showsVideo !== video && show(p, video)}>{video ? 'VIDEO' : 'PHOTO'}</button>
                                        ))}
                                    </div>
                                )}
                                <div className="site-photo-buttons">
                                    {!p.showsVideo && (
                                        <FileButton accept="image/*" label={`New photo: ${p.name}`} disabled={Boolean(busy)} onFile={(f) => changePhoto(p, f)}>
                                            {busy === p.slot && doing === 'photo' ? 'UPLOADING…' : 'CHANGE PHOTO'}
                                        </FileButton>
                                    )}
                                    {p.takesVideo && (p.showsVideo || !p.video) && (
                                        <FileButton accept="video/mp4,video/quicktime,video/webm" label={`New video: ${p.name}`} disabled={Boolean(busy)} onFile={(f) => changeVideo(p, f)}>
                                            {busy === p.slot && doing === 'video' ? 'UPLOADING, KEEP THIS OPEN…'
                                                : busy === p.slot && doing === 'preparing' ? 'PREPARING, A MINUTE OR TWO…'
                                                    : p.video ? 'CHANGE VIDEO' : 'UPLOAD VIDEO'}
                                        </FileButton>
                                    )}
                                </div>
                            </figure>
                        ))}
                    </div>
                </section>
            ))}
        </>
    );
};

export default AdminPhotos;
