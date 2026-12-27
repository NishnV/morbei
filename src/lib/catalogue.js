/**
 * The shop's products and bag, from our own server instead of Shopify.
 *
 * `shopFetch` takes the same queries as `shopifyFetch` and gives answers of
 * the same shape, so no page or hook knows which of the two it is talking to.
 * The server sends the whole catalogue in one go and everything here (lists,
 * sorting, search, the bag) is worked out from that, with no further requests.
 *
 * SHIPPED DARK. The server refuses to send it until SERVER_CATALOGUE is on.
 * Then, and whenever it cannot be reached or its copy is out of date, every
 * query goes to Shopify exactly as before.
 *
 * Once Shopify is switched off there is nobody else to ask, so a slow or
 * failed answer is waited for and asked for again instead (see `insist`).
 */

import { shopifyFetch, shopifyOff, setShopifyOff } from './shopify';
import { API_BASE } from './api';
import { PRODUCTS_QUERY, PRODUCT_BY_HANDLE_QUERY, PRODUCT_RECOMMENDATIONS_QUERY } from '../graphql/products';
import { COLLECTION_PRODUCTS_QUERY } from '../graphql/collections';
import { SEARCH_PRODUCTS_QUERY, PREDICTIVE_SEARCH_QUERY } from '../graphql/search';
import {
    CART_CREATE_MUTATION, CART_LINES_ADD_MUTATION, CART_LINES_UPDATE_MUTATION,
    CART_LINES_REMOVE_MUTATION, CART_QUERY,
} from '../graphql/cart';

/* ── Keeping a copy ── */

/** Younger than this and it is used as it is. */
const FRESH_MS = 60 * 1000;
/** Up to here it is used at once, while a newer one is fetched behind it. */
const USABLE_MS = 5 * 60 * 1000;
/** After a refusal, how long before asking again. */
const ASK_AGAIN_MS = 5 * 60 * 1000;
/** A shopper waits this long for our server before Shopify is asked instead. */
const PATIENCE_MS = 2500;
/** Whether the last answer was a refusal, so that the next visit need not wait to hear it again. */
const REFUSED_KEY = 'morbei_catalogue_off';

let copy = null; // { at, products, collections, byId, byHandle, variants }
let refusedAt = 0;
let loading = null;
const listeners = new Set();

const remember = (off) => {
    try {
        if (off) localStorage.setItem(REFUSED_KEY, '1');
        else localStorage.removeItem(REFUSED_KEY);
    } catch { /* storage blocked: it only costs a short wait */ }
};
const refusedLastTime = () => {
    try { return localStorage.getItem(REFUSED_KEY) === '1'; } catch { return false; }
};

function load() {
    if (loading) return loading;
    loading = (async () => {
        try {
            const res = await fetch(`${API_BASE}/catalogue`, { signal: AbortSignal.timeout(shopifyOff() ? 15000 : 8000) });
            if (!res.ok && shopifyOff()) return null;
            if (!res.ok) {
                // An answer, and the answer is no: the switch is off, or the
                // server does not trust its own copy.
                copy = null;
                refusedAt = Date.now();
                remember(true);
                return null;
            }
            const { products, collections, shopifyOff: off } = await res.json();
            setShopifyOff(Boolean(off));
            copy = {
                at: Date.now(),
                products,
                collections,
                byId: new Map(products.map((p) => [p.id, p])),
                byHandle: new Map(products.map((p) => [p.handle, p])),
                variants: new Map(products.flatMap((p) => p.variants.map((v) => [v.id, { product: p, variant: v }]))),
            };
            refusedAt = 0;
            remember(false);
            listeners.forEach((fn) => fn());
            return copy;
        } catch {
            // No answer. What is already here is still good for a while.
            refusedAt = Date.now();
            return null;
        } finally {
            loading = null;
        }
    })();
    return loading;
}

const within = (promise, ms) => Promise.race([promise, new Promise((done) => { setTimeout(() => done(null), ms); })]);

/** With no Shopify to turn to: ask until there is an answer, or give up aloud. */
async function insist() {
    for (const wait of [0, 1000, 3000]) {
        if (wait) await new Promise((done) => { setTimeout(done, wait); });
        const got = await load();
        if (got) return got;
    }
    if (copy) return copy; // checkout has the last word on prices and stock
    throw new Error('The shop could not be reached. Please check your connection and try again.');
}

/** The catalogue, or null when Shopify should be asked. */
async function current() {
    const age = copy ? Date.now() - copy.at : Infinity;
    if (age < FRESH_MS) return copy;
    if (shopifyOff()) {
        if (age >= USABLE_MS) return insist();
        load();
        return copy;
    }
    if (Date.now() - refusedAt < ASK_AGAIN_MS) return age < USABLE_MS ? copy : null;
    const next = load();
    if (age < USABLE_MS) return copy;
    if (refusedLastTime()) return null;
    const got = await within(next, PATIENCE_MS);
    return got || !shopifyOff() ? got : insist(); // it may have just said so
}

/** Ask as early as possible, before the first page has even been drawn. */
export function warmCatalogue() {
    load();
}

/** Fetch the latest now, whatever the age of what is here. Nothing to do while Shopify is in use. */
export async function refreshCatalogue() {
    if (!copy) return null;
    if (loading) await loading;
    return load();
}

/** Told each time a newer catalogue arrives. Returns the way to stop. */
export function onCatalogue(fn) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
}

/* ── Products in Shopify's shape ── */

const money = (n) => ({ amount: Number.isInteger(n) ? `${n}.0` : String(n), currencyCode: 'INR' });
const edges = (nodes) => ({ edges: nodes.map((node) => ({ node })) });
const lowest = (p) => Math.min(...p.variants.map((v) => v.price));
const canBuy = (p) => p.variants.some((v) => v.available);

const optionsOf = (v) => {
    const options = [['Size', v.size], ['Color', v.color]].filter(([, value]) => value).map(([name, value]) => ({ name, value }));
    return options.length ? options : [{ name: 'Title', value: 'Default Title' }];
};
const titleOf = (v) => optionsOf(v).map((o) => o.value).join(' / ');
const photo = (i) => (i ? { url: i.url, altText: i.alt, width: i.width, height: i.height } : null);

function productNode(p) {
    const old = p.variants.map((v) => v.compareAt).filter((n) => n !== null);
    return {
        id: p.id,
        handle: p.handle,
        title: p.title,
        description: p.description,
        descriptionHtml: p.descriptionHtml,
        vendor: p.vendor,
        productType: p.productType,
        tags: p.tags,
        availableForSale: canBuy(p),
        seo: p.seo,
        priceRange: { minVariantPrice: money(lowest(p)) },
        compareAtPriceRange: { minVariantPrice: money(old.length ? Math.min(...old) : 0) },
        images: edges(p.images.map(photo)),
        variants: edges(p.variants.map((v) => ({
            id: v.id,
            title: titleOf(v),
            availableForSale: v.available,
            quantityAvailable: v.stock,
            price: money(v.price),
            compareAtPrice: v.compareAt === null ? null : money(v.compareAt),
            selectedOptions: optionsOf(v),
            image: photo(p.images[0]),
        }))),
        metafields: Object.entries(p.details).map(([key, value]) => ({ key, value })),
        colorPattern: {
            references: edges(p.colors.map((c) => ({
                handle: null,
                fields: [{ key: 'label', value: c.name }, { key: 'color', value: c.hex }],
            }))),
        },
    };
}

const SORTS = {
    PRICE: (a, b) => lowest(a) - lowest(b),
    TITLE: (a, b) => a.title.localeCompare(b.title),
    CREATED: (a, b) => new Date(a.createdAt) - new Date(b.createdAt),
    CREATED_AT: (a, b) => new Date(a.createdAt) - new Date(b.createdAt),
};

/** Sort, then cut one page out. Anything without a sort of its own keeps the order it came in. */
function page(products, { sortKey, reverse, first, after }) {
    const by = SORTS[sortKey];
    const sorted = by ? [...products].sort((a, b) => (reverse ? by(b, a) : by(a, b))) : products;
    const start = Number(after) || 0;
    const end = start + first;
    return {
        ...edges(sorted.slice(start, end).map(productNode)),
        pageInfo: { hasNextPage: end < sorted.length, endCursor: String(Math.min(end, sorted.length)) },
    };
}

/* ── Search ── */

const wordsOf = (text) => String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[a-z0-9]+/g) || [];
/** "dresses" and "dress" are the same thing to someone looking for one. */
const stem = (w) => (w.length > 3 ? w.replace(/(ss|x|ch|sh)es$/, '$1').replace(/([^s])s$/, '$1') : w);

/** Whether one slip (a letter missed, added, changed or swapped) turns one word into the other. */
function nearly(a, b) {
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i += 1;
    const [x, y] = [a.slice(i), b.slice(i)];
    return x.slice(1) === y.slice(1) || x.slice(1) === y || x === y.slice(1)
        || (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
}

const begins = (word, typed) => word.startsWith(typed);
/** The same, forgiving one slip in a word long enough for that to be safe. */
const nearlyBegins = (word, typed) => typed.length > 3
    && [-1, 0, 1].some((d) => nearly(word.slice(0, typed.length + d), typed));

/**
 * Every word typed has to begin a word somewhere on the product. The name
 * counts most, then its colour, type and collections, then the description.
 * If nothing at all is found, it is tried again allowing for spelling, but not
 * in descriptions, where "linen" would find everything that is "lined".
 */
function search(cat, query) {
    const exact = find(cat, query, begins);
    return exact.length ? exact : find(cat, query, nearlyBegins, 2);
}

function find(cat, query, matches, least = 1) {
    const typed = wordsOf(query).map(stem);
    if (!typed.length) return [];
    return cat.products
        .map((p) => {
            const places = [
                [8, p.title],
                [4, [p.productType, ...p.tags, ...p.colors.map((c) => c.name), ...p.variants.map((v) => v.color),
                    ...cat.collections.filter((c) => c.products.includes(p.id)).map((c) => c.title)].join(' ')],
                [1, p.description],
            ].map(([worth, text]) => [worth, wordsOf(text)]);
            let score = 0;
            for (const word of typed) {
                const best = places.find(([worth, words]) => worth >= least && words.some((w) => matches(w, word)));
                if (!best) return null;
                score += best[0];
            }
            return { p, score };
        })
        .filter(Boolean)
        .sort((a, b) => b.score - a.score || canBuy(b.p) - canBuy(a.p))
        .map((r) => r.p);
}

/* ── Queries ── */

const answers = new Map([
    [PRODUCTS_QUERY, (cat, v) => ({ products: page(cat.products, v) })],
    [PRODUCT_BY_HANDLE_QUERY, (cat, { handle }) => {
        const p = cat.byHandle.get(handle);
        return { productByHandle: p ? productNode(p) : null };
    }],
    [PRODUCT_RECOMMENDATIONS_QUERY, (cat, { productId }) => {
        // What shares a collection with it, the more the better, then the rest.
        const mine = cat.collections.filter((c) => c.products.includes(productId));
        const shared = (p) => mine.filter((c) => c.products.includes(p.id)).length;
        const others = cat.products.filter((p) => p.id !== productId);
        others.sort((a, b) => canBuy(b) - canBuy(a) || shared(b) - shared(a));
        return { productRecommendations: others.slice(0, 10).map(productNode) };
    }],
    [COLLECTION_PRODUCTS_QUERY, (cat, v) => {
        const c = cat.collections.find((x) => x.handle === v.handle);
        if (!c) return { collectionByHandle: null };
        const price = (v.filters || []).find((f) => f.price)?.price;
        // Size and colour are left to the page, which already does them.
        const members = c.products.map((id) => cat.byId.get(id))
            .filter((p) => p && (!price || p.variants.some((x) => x.price >= price.min && x.price <= price.max)));
        return {
            collectionByHandle: {
                id: c.id, handle: c.handle, title: c.title, description: c.description, descriptionHtml: c.descriptionHtml,
                products: { ...page(members, v), filters: [] },
            },
        };
    }],
    [SEARCH_PRODUCTS_QUERY, (cat, v) => {
        const found = search(cat, v.query);
        return { search: { ...page(found, v), totalCount: found.length } };
    }],
    [PREDICTIVE_SEARCH_QUERY, (cat, v) => ({
        predictiveSearch: { products: search(cat, v.query).slice(0, v.limit).map(productNode), collections: [], queries: [] },
    })],
]);

/* ── The bag ── */

/**
 * The bag is a list of sizes and quantities kept in this browser. Names,
 * photos and prices are looked up each time it is shown, so they are never
 * older than the catalogue, and checkout still checks all of it again.
 *
 * A bag moves between here and Shopify when the switch does, so nobody loses
 * one either way: `morbei_shopify_cart_id` holds the id of whichever is in use.
 */
const ID_KEY = 'morbei_shopify_cart_id'; // written by CartContext
const BAG_KEY = 'morbei_bag';
const BAG_PREFIX = 'morbei-bag:';
const LINE_PREFIX = 'line:';

const isOurs = (cartId) => String(cartId || '').startsWith(BAG_PREFIX);

function readBag(cartId) {
    try {
        const bag = JSON.parse(localStorage.getItem(BAG_KEY));
        return bag?.id === cartId && Array.isArray(bag.lines) ? bag : null;
    } catch {
        return null;
    }
}
const writeBag = (bag) => localStorage.setItem(BAG_KEY, JSON.stringify(bag));
export const forgetBag = () => localStorage.removeItem(BAG_KEY);

const newBag = (lines) => ({ id: `${BAG_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`, lines });

function showBag(cat, bag) {
    // A size taken off sale is not shown, but stays noted in case it returns.
    const lines = bag.lines.filter((l) => cat.variants.has(l.id)).map((l) => {
        const { product: p, variant: v } = cat.variants.get(l.id);
        return {
            id: LINE_PREFIX + v.id,
            quantity: l.quantity,
            merchandise: {
                id: v.id,
                title: titleOf(v),
                image: photo(p.images[0]),
                price: money(v.price),
                compareAtPrice: v.compareAt === null ? null : money(v.compareAt),
                selectedOptions: optionsOf(v),
                product: {
                    id: p.id, title: p.title, handle: p.handle, vendor: p.vendor, productType: p.productType,
                    images: edges(p.images.slice(0, 1).map(photo)),
                },
            },
            cost: { amountPerQuantity: money(v.price), totalAmount: money((Math.round(v.price * 100) * l.quantity) / 100) },
            discountAllocations: [],
        };
    });
    const total = money(lines.reduce((sum, l) => sum + Math.round(Number(l.cost.totalAmount.amount) * 100), 0) / 100);
    return {
        id: bag.id,
        checkoutUrl: null,
        totalQuantity: lines.reduce((n, l) => n + l.quantity, 0),
        note: '',
        discountCodes: [],
        discountAllocations: [],
        cost: { subtotalAmount: total, totalAmount: total, totalTaxAmount: money(0) },
        lines: edges(lines),
    };
}

/** Never more than there are, except that lowering a quantity always works. */
function allowed(cat, id, wanted, had) {
    const v = cat?.variants.get(id)?.variant;
    if (!v || v.oversell || wanted <= had) return wanted;
    return Math.min(wanted, Math.max(v.stock, had));
}

/** Add, change or remove, on the plain list. Returns what to tell the shopper if it cannot be done. */
const changes = new Map([
    [CART_LINES_ADD_MUTATION, ['cartLinesAdd', (cat, lines, v) => {
        for (const { merchandiseId: id, quantity } of v.lines) {
            if (cat && !cat.variants.get(id)?.variant.available) return 'This size is sold out';
            const line = lines.find((l) => l.id === id);
            if (line) line.quantity = allowed(cat, id, line.quantity + quantity, line.quantity);
            else lines.push({ id, quantity: allowed(cat, id, quantity, 0) });
        }
        return null;
    }]],
    [CART_LINES_UPDATE_MUTATION, ['cartLinesUpdate', (cat, lines, v) => {
        for (const { id, quantity } of v.lines) {
            const line = lines.find((l) => LINE_PREFIX + l.id === id);
            if (line) line.quantity = allowed(cat, line.id, quantity, line.quantity);
        }
        return null;
    }]],
    [CART_LINES_REMOVE_MUTATION, ['cartLinesRemove', (cat, lines, v) => {
        const kept = lines.filter((l) => !v.lineIds.includes(LINE_PREFIX + l.id));
        lines.splice(0, lines.length, ...kept);
        return null;
    }]],
]);

/** A bag of ours, given back to Shopify because our catalogue is not available. */
async function handBack(lines) {
    const { cartCreate } = await shopifyFetch({
        query: CART_CREATE_MUTATION,
        variables: { input: { lines: lines.map((l) => ({ merchandiseId: l.id, quantity: l.quantity })) } },
    });
    if (cartCreate.cart) forgetBag();
    return cartCreate;
}

/** A bag from Shopify, taken over, unless something in it is unknown here. */
function takeOver(cat, cart, askedFor) {
    // If the shopper has moved to another bag while this one was on its way,
    // writing it down would put the old one over the new.
    if (!cart || localStorage.getItem(ID_KEY) !== askedFor) return cart;
    const lines = cart.lines.edges.map(({ node }) => ({ id: node.merchandise.id, quantity: node.quantity }));
    if (!lines.every((l) => cat.variants.has(l.id))) return cart;
    const bag = newBag(lines);
    writeBag(bag);
    return showBag(cat, bag);
}

async function bagFetch(cat, { query, variables }) {
    if (query === CART_CREATE_MUTATION) {
        if (!cat) return shopifyFetch({ query, variables });
        const bag = newBag([]);
        const refused = changes.get(CART_LINES_ADD_MUTATION)[1](cat, bag.lines, { lines: variables.input.lines || [] });
        if (refused) return { cartCreate: { cart: null, userErrors: [{ field: ['lines'], message: refused }] } };
        writeBag(bag);
        return { cartCreate: { cart: showBag(cat, bag), userErrors: [] } };
    }

    const [name, change] = changes.get(query) || ['cart'];
    // A bag kept in Shopify, which is switched off, is as good as expired.
    if (!isOurs(variables.cartId) && !shopifyOff()) {
        const data = await shopifyFetch({ query, variables });
        if (!cat) return data;
        if (!change) return { cart: takeOver(cat, data.cart, variables.cartId) };
        return { [name]: { ...data[name], cart: takeOver(cat, data[name].cart, variables.cartId) } };
    }

    const bag = readBag(variables.cartId);
    if (!bag) {
        // The id without the list. The same answer Shopify gives for a bag that has expired.
        return change ? { [name]: { cart: null, userErrors: [{ field: ['cartId'], message: 'The bag no longer exists' }] } } : { cart: null };
    }
    const refused = change?.(cat, bag.lines, variables);
    if (refused) return { [name]: { cart: null, userErrors: [{ field: ['lines'], message: refused }] } };
    if (!cat) {
        const given = await handBack(bag.lines);
        if (change) return { [name]: given };
        // Not "no cart", which would be taken to mean the bag has expired.
        if (!given.cart) throw new Error('The bag could not be moved to Shopify');
        return { cart: given.cart };
    }
    if (change) writeBag(bag);
    const cart = showBag(cat, bag);
    return change ? { [name]: { cart, userErrors: [] } } : { cart };
}

const BAG_QUERIES = new Set([CART_CREATE_MUTATION, CART_QUERY, ...changes.keys()]);

/** `shopifyFetch`, answered by us when we can. */
export async function shopFetch({ query, variables = {} }) {
    const answer = answers.get(query);
    if (!answer && !BAG_QUERIES.has(query)) return shopifyFetch({ query, variables });
    const cat = await current();
    const reply = (from) => {
        if (!answer) return bagFetch(from, { query, variables });
        return from ? answer(from, variables) : shopifyFetch({ query, variables });
    };
    try {
        return await reply(cat);
    } catch (err) {
        // Shopify failed too. Ours may only have been slow, or may have said
        // meanwhile that Shopify is switched off. A change to a bag Shopify
        // still keeps is not sent twice: it may have arrived the first time.
        const late = cat ? null : await load();
        if (!late || !(answer || shopifyOff())) throw err;
        return reply(late);
    }
}
