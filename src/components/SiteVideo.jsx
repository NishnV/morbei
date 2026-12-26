import { useEffect, useRef, useSyncExternalStore } from 'react';
import { preload } from 'react-dom';
import { MOBILE_QUERY } from '../lib/viewport';

const onTurn = (changed) => {
    const query = window.matchMedia(MOBILE_QUERY);
    query.addEventListener('change', changed);
    return () => query.removeEventListener('change', changed);
};
const isUpright = () => window.matchMedia(MOBILE_QUERY).matches;

/** Someone saving data, or who has asked for less movement, gets the first frame. */
const wantsStill = () => Boolean(navigator.connection?.saveData)
    || window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * A homepage video: silent, looping and without buttons, which is also what
 * lets a browser start it by itself. Its first frame shows until it does.
 *
 * Nothing is downloaded until it is on the screen and `active`. The page
 * stacks its sections, so one that is covered still counts as on the screen,
 * and the second editorial picture is hidden on phones.
 *
 * Both versions are made by the server; see videoAddresses in
 * server/services/cloudinary.js.
 */
export default function SiteVideo({ video, alt, className, small, priority, active, onFail }) {
    const ref = useRef(null);
    const upright = useSyncExternalStore(onTurn, isUpright);
    const [src, poster] = small || upright ? [video.small, video.smallPoster] : [video.large, video.largePoster];
    if (priority) preload(poster, { as: 'image', fetchPriority: 'high' });

    useEffect(() => {
        const el = ref.current;
        if (!active || wantsStill()) return undefined;
        const seen = new IntersectionObserver(([entry]) => {
            // Refused on low power, or in a tab at the back. The first frame stays.
            if (entry.isIntersecting) el.play().catch(() => {});
            else el.pause();
        });
        seen.observe(el);
        return () => { seen.disconnect(); el.pause(); };
    }, [active, src]);

    return (
        <video ref={ref} src={src} poster={poster} className={className} aria-label={alt}
            muted loop playsInline disablePictureInPicture disableRemotePlayback
            preload="none" onError={onFail} />
    );
}
