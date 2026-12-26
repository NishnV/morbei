# Changing the photos that are not product photos

The homepage, About and sign-in photos are changed in our dashboard: **PHOTOS**
tab, **CHANGE PHOTO** under the one to replace. No code change, no deploy. Each
has a note saying what shape it needs.

A new photo is in the shop within a minute. Someone who was just there may see
the old one for up to an hour, because their browser keeps the list that long.

## Videos on the homepage

Each homepage place can show a video instead: **UPLOAD VIDEO**, up to 30 seconds
and 100 MB (MP4, MOV or WebM). It plays by itself, silently, over and over. The
photo is kept, and **PHOTO / VIDEO** switches between them at any time.

- A phone gets an upright strip out of the middle, so keep the subject there.
- The first frame shows while it loads, so it should not be black.
- Someone saving data, or who has asked their device for less movement, sees
  only the first frame.
- Every play counts towards the monthly allowance at Cloudinary (1 GB is one of
  the free plan's 25 credits). Shorter clips cost less. Watch it on their site.
- Deploy the site once after a change, or a first visit begins with the photo
  for a moment.

Product photos are on the product, in the **PRODUCTS** tab.

## Moving them out of Shopify

Until **COPY FROM SHOPIFY** in the PHOTOS tab is pressed, the photos are still
Shopify's (Content → Metaobjects → Site Image). The copy brings all of them or
none, and from then on Shopify's are ignored. After pressing it, deploy the
site once: the list is also baked in at build time, so that a first visit does
not begin with the old addresses.

## Not changed there

| Image | Where |
|---|---|
| Welcome email photo | `public/email-welcome.jpg`, about 1120px wide. A plain file on purpose: a picture from any other domain counts against the email as spam |
| `og-image.jpg`, favicon, apple-touch-icon | Files in `public/` |

## How it works

| File | Role |
|---|---|
| [server/services/site-photos.js](server/services/site-photos.js) | The list of places, the copy, and changing one |
| [src/hooks/useSiteImages.js](src/hooks/useSiteImages.js) | Fetches the list: ours, or Shopify's until the copy |
| [src/components/SiteImage.jsx](src/components/SiteImage.jsx) | Shows one, and falls back to a file in `public/` |
| [src/components/SiteVideo.jsx](src/components/SiteVideo.jsx) | Plays a homepage video, only while it is on the screen |
| [scripts/generate-site-images.mjs](scripts/generate-site-images.mjs) | Bakes the list in at build time |

To add a place: put a `<SiteImage slot="…">` on the page and the same name in
`PLACES` in `site-photos.js`. Photos are made in fixed sizes ahead of time;
those are in `server/services/cloudinary.js` and `src/utils/shopifyImage.js`,
which must agree.
