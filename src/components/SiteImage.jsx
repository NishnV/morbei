import { useState } from 'react';
import { useSiteImages } from '../hooks/useSiteImages';
import { shopifyImage, shopifySrcSet } from '../utils/shopifyImage';
import SiteVideo from './SiteVideo';

/**
 * An image slot the store owner can change from the dashboard's PHOTOS tab.
 * On the homepage it can be a video instead.
 *
 * Replaces a hardcoded `<img src="/campaign-1.webp">` with a named slot. If the
 * slot has an image assigned it wins; otherwise the file in public/ shows.
 * That fallback is the whole safety story — an unfilled slot or an outage
 * degrades to exactly what the site looked like
 * before, rather than to a broken image.
 *
 * Slots are documented in SITE_IMAGES.md. Note the same file can back two
 * different slots (campaign-1.webp does today), which is why slots are named
 * after the position on the page, not after the file.
 *
 * @param {string}  slot      Slot key, e.g. "home-hero". Must match PLACES on the server.
 * @param {string}  fallback  Path under public/ used when the slot is unset.
 * @param {string}  alt       Fallback alt text; the slot's own wins when present.
 * @param {number}  width     Render width hint, drives the CDN transform.
 * @param {number[]} widths   srcset widths. Omit for a single-size image.
 * @param {boolean} priority  Set on the LCP image — eager + high fetchPriority.
 * @param {boolean} active    False while something covers it. Only a video minds.
 */
export default function SiteImage({
    slot,
    fallback,
    alt = '',
    width = 1600,
    widths,
    sizes,
    priority = false,
    active = true,
    className,
    ...rest
}) {
    const images = useSiteImages();
    const managed = images[slot];
    // A snapshot URL points at whatever was in the slot when the build ran.
    // If that file has since been deleted the request 404s, and
    // a broken image is worse than the stale-but-present local copy.
    const [managedFailed, setManagedFailed] = useState(false);
    const [videoFailed, setVideoFailed] = useState(false);

    if (managed?.video && !videoFailed) {
        return (
            <SiteVideo video={managed.video} alt={managed.alt || alt} className={className}
                small={width <= 800} priority={priority} active={active} onFail={() => setVideoFailed(true)} />
        );
    }

    const useManaged = managed && !managedFailed;
    const src = useManaged ? shopifyImage(managed.url, width) : fallback;
    // shopifySrcSet returns undefined for a file in public/, so the local
    // fallback simply renders without a srcset.
    const srcSet = useManaged && widths ? shopifySrcSet(managed.url, widths) : undefined;

    return (
        <img
            src={src}
            srcSet={srcSet}
            sizes={srcSet ? sizes : undefined}
            alt={(useManaged && managed.alt) || alt}
            onError={useManaged ? () => setManagedFailed(true) : undefined}
            className={className}
            loading={priority ? 'eager' : 'lazy'}
            fetchPriority={priority ? 'high' : undefined}
            decoding="async"
            {...rest}
        />
    );
}
