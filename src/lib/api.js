export const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000/api';

const BACKEND_TOKEN_KEY = 'morbei_token';
const SHOPIFY_TOKEN_KEY = 'morbei_customer_token';

function getToken() {
    return localStorage.getItem(BACKEND_TOKEN_KEY);
}

export function setToken(token) {
    localStorage.setItem(BACKEND_TOKEN_KEY, token);
}

export function clearToken() {
    localStorage.removeItem(BACKEND_TOKEN_KEY);
}

/** Whether a Shopify customer session is stored — i.e. this is an account, not a guest. */
export function hasShopifySession() {
    return Boolean(localStorage.getItem(SHOPIFY_TOKEN_KEY));
}

/**
 * What the stored backend token says about itself: whose it is, whether it is
 * a guest session, whether it has lapsed.
 *
 * Read without verifying, which is fine for what it is used for — deciding
 * whether to ask the server for a different session. The server verifies
 * every token on every request; nothing here grants anything.
 */
export function backendSession() {
    const token = getToken();
    if (!token) return null;
    try {
        const b64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(atob(b64));
        return {
            email: String(payload.email || '').trim().toLowerCase(),
            guest: Boolean(payload.gsid),
            expired: typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now(),
            issuedAt: (payload.iat || 0) * 1000,
        };
    } catch {
        return null; // not a token we understand — the server will say so
    }
}

/** Whether our own session is a signed-in customer's, and still good. */
export function hasOwnSession() {
    const session = backendSession();
    return Boolean(session && !session.guest && !session.expired);
}

/**
 * Sent when the server says that a customer's session is over: ended on
 * another device, or by a new password. AuthContext signs the page out, so
 * that nobody fills in a checkout as a customer the server no longer knows.
 */
export const SIGNED_OUT_EVENT = 'morbei:signed-out';
const announceSignedOut = () => window.dispatchEvent(new Event(SIGNED_OUT_EVENT));

/**
 * Proof that this browser confirmed an email by code, handed back by the
 * server when a code is accepted and required by it to create an account.
 *
 * Kept per tab and never in localStorage: it is short-lived by design, and
 * it is what stands between knowing someone's address and registering it.
 */
const EMAIL_PROOF_KEY = 'morbei_email_proof';

function rememberEmailProof(email, proof) {
    try {
        sessionStorage.setItem(
            EMAIL_PROOF_KEY,
            JSON.stringify({ email: String(email).trim().toLowerCase(), proof })
        );
    } catch { /* blocked storage — signup will simply ask for a code */ }
}

export function emailProofFor(email) {
    try {
        const saved = JSON.parse(sessionStorage.getItem(EMAIL_PROOF_KEY) || 'null');
        if (saved?.proof && saved.email === String(email || '').trim().toLowerCase()) return saved.proof;
    } catch { /* treat as absent */ }
    return null;
}

/**
 * Trade the Shopify customer session for a fresh backend JWT.
 *
 * The backend token lives 7 days; the Shopify session outlives it and renews
 * itself. Nothing reconciled the two: an expired-but-present backend token was
 * never replaced, because every re-exchange was guarded on the token being
 * *absent*. A customer returning on day 8 was still signed in as far as the UI
 * knew, filled in the whole checkout, pressed Pay, and got "Invalid or expired
 * token" with no way out short of clearing site data.
 *
 * De-duplicated: several requests failing at once must not fire several
 * exchanges. Returns the new token, or null if there is no Shopify session to
 * exchange (genuinely signed out).
 */
let refreshInFlight = null;

function refreshBackendSession() {
    if (refreshInFlight) return refreshInFlight;

    const shopifyToken = localStorage.getItem(SHOPIFY_TOKEN_KEY);
    if (!shopifyToken) return Promise.resolve(null);

    const run = async () => {
        try {
            const res = await fetch(`${API_BASE}/auth/shopify-login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ customerAccessToken: shopifyToken }),
            });
            // Refused, as opposed to unreachable: that Shopify session is over.
            if (res.status === 401 && localStorage.getItem(SHOPIFY_TOKEN_KEY) === shopifyToken) announceSignedOut();
            if (!res.ok) return null;
            const data = await res.json().catch(() => null);
            if (!data?.token) return null;
            setToken(data.token);
            return data.token;
        } catch {
            return null; // offline, or the backend is down — caller reports the original failure
        }
    };

    refreshInFlight = run().finally(() => { refreshInFlight = null; });
    return refreshInFlight;
}

/**
 * Read a response body without assuming it is JSON.
 *
 * Railway's edge answers with an HTML error page when the service is
 * restarting, cold-starting or out of memory — which happens on every deploy.
 * Parsing that unconditionally threw `Unexpected token '<'`, and that string is
 * what the checkout showed the customer.
 */
async function parseBody(res) {
    const text = await res.text();
    if (!text) return {};
    try {
        return JSON.parse(text);
    } catch {
        return { nonJson: true };
    }
}

function genericMessage(status) {
    if (status === 502 || status === 503 || status === 504) {
        return "We're having trouble reaching our servers. Please try again in a moment.";
    }
    if (status === 429) return 'Too many requests, please try again shortly';
    return 'Something went wrong. Please try again.';
}

async function request(endpoint, options, isRetry) {
    const token = getToken();
    const headers = { 'Content-Type': 'application/json', ...options.headers };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    let res;
    try {
        res = await fetch(`${API_BASE}${endpoint}`, { ...options, headers });
    } catch {
        // fetch only rejects on a transport failure — no response ever arrived.
        const err = new Error('Could not reach the server. Check your connection and try again.');
        err.status = 0;
        err.offline = true;
        throw err;
    }

    // An expired backend token is recoverable as long as there is a Shopify
    // session that is still good. Retry once, transparently. Auth endpoints are
    // excluded so a genuinely rejected exchange can't recurse.
    if (res.status === 401 && !isRetry && !endpoint.startsWith('/auth/')) {
        const wasOurs = Boolean(token) && !backendSession()?.guest && !hasShopifySession();
        // Unless somebody has signed in again since this was asked.
        if (getToken() === token) {
            clearToken();
            if (wasOurs) announceSignedOut();
        }
        const refreshed = await refreshBackendSession();
        if (refreshed) return request(endpoint, options, true);
    }

    const data = await parseBody(res);
    if (!res.ok) {
        const err = new Error(data.error || genericMessage(res.status));
        err.status = res.status;
        // Keep the full body on the error — some responses carry structured
        // detail (e.g. which cart lines went out of stock) that the message
        // string alone can't express.
        err.data = data;
        throw err;
    }
    return data;
}

export async function apiFetch(endpoint, options = {}) {
    return request(endpoint, options, false);
}

/** Whether a backend session can be obtained without the customer signing in again. */
export function hasRecoverableSession() {
    return Boolean(getToken() || localStorage.getItem(SHOPIFY_TOKEN_KEY));
}

/** Ensure a usable backend JWT exists, exchanging the Shopify session if needed. */
export async function ensureBackendSession() {
    if (getToken()) return true;
    return Boolean(await refreshBackendSession());
}

// Auth — exchanges the Shopify customer token for a backend JWT
// Feedback — the five faces in the delivery email. Callable signed out:
// the token in the link is what stands in for a session.
export const feedbackAPI = {
    check: (token) => apiFetch('/feedback/check', { method: 'POST', body: JSON.stringify({ token }) }),
    submit: (token, rating, comment) =>
        apiFetch('/feedback', { method: 'POST', body: JSON.stringify({ token, rating, comment }) }),
    // The face tapped in the email, saved as the page opens. Never replaces
    // an answer the customer submitted, and never posts to Slack.
    tap: (token, rating) =>
        apiFetch('/feedback', { method: 'POST', body: JSON.stringify({ token, rating, source: 'tap' }) }),
};

export const authAPI = {
    // Sign in through our server. Answers with `token` and `account`, our own
    // session, or with `accessToken`, a Shopify one, while Shopify keeps the
    // accounts (server/services/account-mode.js). Throws with status 503 when the server has it switched off or
    // cannot reach Shopify, which is the caller's signal to fall back, and
    // with 428 and `codeNeeded` when the account has no password with us: a
    // code is in their inbox, and firstPassword below comes after it.
    login: (email, password) =>
        apiFetch('/auth/login', { method: 'POST', body: JSON.stringify({ email, password, ownSession: true }) }),
    // Sign in, or up, with what Google sent the browser back with: { code,
    // verifier }. Answers like login. Throws 428 with `pending` and `email`
    // when a code has gone to that address first; once it is entered, the same
    // call with { pending } finishes it.
    google: ({ email, ...body }) =>
        apiFetch('/auth/google', {
            method: 'POST',
            body: JSON.stringify({ ...body, ...(email ? { emailProof: emailProofFor(email) } : {}) }),
        }),
    // A fresh session in exchange for our own one, while that is still good.
    renew: () => apiFetch('/auth/renew', { method: 'POST' }),
    // Ask for a reset link. Like login, a 503 means the server has this
    // switched off or cannot reach Shopify, and the caller falls back to
    // Shopify's own recovery. Answers the same way whether or not the
    // address has an account, so there is nothing here to read off.
    passwordResetRequest: (email) =>
        apiFetch('/auth/password-reset/request', { method: 'POST', body: JSON.stringify({ email }) }),
    // The first password of an account that has none with us, once a code
    // sent with purpose 'signin' has been entered. Does not sign anyone in.
    firstPassword: (email, password) =>
        apiFetch('/auth/login/password', {
            method: 'POST',
            body: JSON.stringify({ email, password, emailProof: emailProofFor(email) }),
        }),
    // Setting a password from the reset email's link. Callable signed out,
    // which is the point: the customer cannot sign in yet, and the
    // unguessable token in the link is what stands in for a session.
    passwordSetupCheck: (token) =>
        apiFetch('/auth/password-setup/check', { method: 'POST', body: JSON.stringify({ token }) }),
    passwordSetupComplete: (token, password) =>
        apiFetch('/auth/password-setup/complete', { method: 'POST', body: JSON.stringify({ token, password }) }),
    shopifyLogin: (customerAccessToken) =>
        apiFetch('/auth/shopify-login', { method: 'POST', body: JSON.stringify({ customerAccessToken }) }),
    // Bumps the user's token_version server-side, invalidating every JWT
    // already issued to them — not just the copy in this browser.
    logout: () => apiFetch('/auth/logout', { method: 'POST' }),
    // Checkout without an account. Throws with status 409 when the address
    // already belongs to someone, which the caller turns into a prompt to
    // sign in rather than an error.
    guest: (body) => apiFetch('/auth/guest', { method: 'POST', body: JSON.stringify(body) }),
    // Email verification. A code is sent only to an address that has not
    // already proved itself, so a returning customer never sees this.
    // Throws with status 400 and a `suggestion` when the domain looks like a
    // typo of a common one, and 429 when a code was asked for too recently.
    //
    // `purpose` 'signup' or 'signin' always sends a code, even to an address
    // that has proved itself before. Creating an account, or choosing its
    // password, needs proof from whoever is asking now, not from whoever
    // verified the address once.
    sendCode: (email, purpose) =>
        apiFetch('/auth/email/code', { method: 'POST', body: JSON.stringify({ email, purpose }) }),
    // An accepted code comes back with a short-lived proof, kept for signup.
    verifyEmail: async (email, code, purpose) => {
        const result = await apiFetch('/auth/email/verify', {
            method: 'POST',
            body: JSON.stringify({ email, code, purpose }),
        });
        if (result?.proof) rememberEmailProof(email, result.proof);
        return result;
    },
    // Create the customer account. Server-side so Shopify's own
    // welcome email can be suppressed and the verification above actually
    // enforced. Throws 428 when this browser holds no proof for the address
    // (the caller then asks for a code with purpose 'signup'), 409 when an
    // account already exists. Does NOT sign anyone in — the caller logs in
    // afterwards.
    signup: async (body) => {
        try {
            return await apiFetch('/auth/signup', {
                method: 'POST',
                body: JSON.stringify({ ...body, emailProof: emailProofFor(body?.email) }),
            });
        } catch (err) {
            // The proof we hold was refused — expired, most likely. Drop it,
            // so the caller's next step is a fresh code and not the same
            // refusal again.
            if (err.status === 428) {
                try { sessionStorage.removeItem(EMAIL_PROOF_KEY); } catch { /* nothing to drop */ }
            }
            throw err;
        }
    },
};

// The signed-in customer's details and saved addresses. Every call answers
// with the whole account. 503 with `disabled` means Shopify's address book is
// still the one in use; 428 means it has not been copied over yet, and says who
// the customer is all the same. `signIn: 'ours'` in an answer means that our
// session is all this browser needs.
export const accountAPI = {
    get: () => apiFetch('/account'),
    importAddresses: (customerAccessToken) =>
        apiFetch('/account/import', { method: 'POST', body: JSON.stringify({ customerAccessToken }) }),
    addAddress: (address) => apiFetch('/account/addresses', { method: 'POST', body: JSON.stringify(address) }),
    updateAddress: (id, address) =>
        apiFetch(`/account/addresses/${id}`, { method: 'PUT', body: JSON.stringify(address) }),
    deleteAddress: (id) => apiFetch(`/account/addresses/${id}`, { method: 'DELETE' }),
    setDefaultAddress: (id) => apiFetch(`/account/addresses/${id}/default`, { method: 'POST' }),
};

// Payment
export const paymentAPI = {
    createOrder: (body) => apiFetch('/payment/create-order', { method: 'POST', body: JSON.stringify(body) }),
    // { code, label, discountRupees }, or a 400 saying why not.
    checkDiscount: (code, cartLines) =>
        apiFetch('/payment/discount', { method: 'POST', body: JSON.stringify({ code, cartLines }) }),
    // What the sign-up popup promises: { offer: { code, amount, terms } or null }.
    firstOrderOffer: () => apiFetch('/payment/first-order-offer'),
    // The codes on offer, each with whether this bag can use it: { codes }.
    coupons: (cartLines) => apiFetch('/payment/coupons', { method: 'POST', body: JSON.stringify({ cartLines }) }),
    verify: (body) => apiFetch('/payment/verify', { method: 'POST', body: JSON.stringify(body) }),
};

/**
 * Admin. Authenticated by the dashboard token rather than a customer session,
 * so these bypass apiFetch, which attaches the customer's bearer token.
 */
const ADMIN_BASE = import.meta.env.VITE_API_URL || '';

async function adminFetch(path, token, options = {}) {
    const res = await fetch(`${ADMIN_BASE}/dashboard${path}`, {
        ...options,
        headers: { 'Content-Type': 'application/json', 'x-dashboard-token': token },
    });
    if (res.status === 401) throw Object.assign(new Error('That password was not accepted.'), { status: 401 });
    if (res.status === 503) throw new Error('ADMIN_DASHBOARD_TOKEN is not set on the server.');
    const data = await res.json().catch(() => null);
    if (!res.ok) {
        // The body rides along: some refusals carry what the person needs
        // to decide whether to go ahead anyway (an exchange's price gap).
        const err = new Error(data?.error || 'Request failed');
        err.status = res.status;
        err.data = data;
        throw err;
    }
    return data;
}

export const adminAPI = {
    funnel: (token, days) => adminFetch(`/funnel?days=${days}`, token),
    returns: (token, status) => adminFetch(`/returns${status ? `?status=${status}` : ''}`, token),
    // extras carries whatever the action needs, like restockOnRefund.
    act: (token, id, action, note, variantId, extras = {}) =>
        adminFetch(`/returns/${id}`, token, {
            method: 'POST',
            body: JSON.stringify({ action, note, variantId, ...extras }),
        }),
    orders: (token) => adminFetch('/orders', token),
    // filter: 'all' | 'low' (3 and under) | 'comments'
    feedback: (token, filter) => adminFetch(`/feedback?filter=${encodeURIComponent(filter || 'all')}`, token),
    markDelivered: (token, id) => adminFetch(`/orders/${id}/delivered`, token, { method: 'POST' }),
    fulfil: (token, id, parcel) => adminFetch(`/orders/${id}/fulfil`, token, { method: 'POST', body: JSON.stringify(parcel) }),
    cancelOrder: (token, id) => adminFetch(`/orders/${id}/cancel`, token, { method: 'POST' }),
    markTest: (token, id, isTest) =>
        adminFetch(`/orders/${id}/test`, token, { method: 'POST', body: JSON.stringify({ isTest }) }),
    // Correct where one order's mail goes, without touching the account it
    // was placed under. The server refuses a domain that cannot receive mail.
    setOrderEmail: (token, id, email) =>
        adminFetch(`/orders/${id}/email`, token, { method: 'POST', body: JSON.stringify({ email }) }),
    products: {
        list: (token) => adminFetch('/products', token),
        copy: (token) => adminFetch('/products/copy', token, { method: 'POST' }),
        reset: (token, id) => adminFetch(`/products/${id}/reset`, token, { method: 'POST' }),
        create: (token, title) => adminFetch('/products', token, { method: 'POST', body: JSON.stringify({ title }) }),
        update: (token, id, body) => adminFetch(`/products/${id}`, token, { method: 'PUT', body: JSON.stringify(body) }),
        remove: (token, id) => adminFetch(`/products/${id}`, token, { method: 'DELETE' }),
        history: (token, id) => adminFetch(`/products/${id}/stock-history`, token),
        // own: true to keep stock and orders here, false to go back to Shopify.
        switchStock: (token, own) => adminFetch('/products/stock-switch', token, { method: 'POST', body: JSON.stringify({ own }) }),
        signPhoto: (token) => adminFetch('/products/photo-signature', token, { method: 'POST' }),
    },
    // The homepage and About photos.
    customers: {
        status: (token) => adminFetch('/customers', token),
        copy: (token) => adminFetch('/customers/copy', token, { method: 'POST' }),
    },
    sitePhotos: {
        list: (token) => adminFetch('/site-photos', token),
        copy: (token) => adminFetch('/site-photos/copy', token, { method: 'POST' }),
        sign: (token) => adminFetch('/site-photos/signature', token, { method: 'POST' }),
        signVideo: (token) => adminFetch('/site-photos/signature?kind=video', token, { method: 'POST' }),
        setVideo: (token, slot, video) => adminFetch(`/site-photos/${slot}/video`, token, { method: 'PUT', body: JSON.stringify(video) }),
        shows: (token, slot, video) => adminFetch(`/site-photos/${slot}/shows`, token, { method: 'PUT', body: JSON.stringify({ video }) }),
        set: (token, slot, photo) => adminFetch(`/site-photos/${slot}`, token, { method: 'PUT', body: JSON.stringify(photo) }),
    },
    discounts: {
        list: (token) => adminFetch('/discounts', token),
        create: (token, body) => adminFetch('/discounts', token, { method: 'POST', body: JSON.stringify(body) }),
        update: (token, id, body) => adminFetch(`/discounts/${id}`, token, { method: 'PATCH', body: JSON.stringify(body) }),
        remove: (token, id) => adminFetch(`/discounts/${id}`, token, { method: 'DELETE' }),
    },
    emails: {
        list: (token) => adminFetch('/emails', token),
        preview: (token, id) => adminFetch(`/emails/${id}`, token),
        test: (token, id, to) => adminFetch(`/emails/${id}/test`, token, { method: 'POST', body: JSON.stringify({ to }) }),
    },
    // The newsletter composer. Drafts save as they are typed; a send needs
    // a test of the exact content first, and the subscriber count it was
    // shown, which the server re-checks.
    newsletter: {
        list: (token) => adminFetch('/newsletter/campaigns', token),
        get: (token, id) => adminFetch(`/newsletter/campaigns/${id}`, token),
        create: (token, { content, from } = {}) =>
            adminFetch('/newsletter/campaigns', token, { method: 'POST', body: JSON.stringify({ content, from }) }),
        save: (token, id, content) =>
            adminFetch(`/newsletter/campaigns/${id}`, token, { method: 'PUT', body: JSON.stringify({ content }) }),
        remove: (token, id) => adminFetch(`/newsletter/campaigns/${id}`, token, { method: 'DELETE' }),
        preview: (token, content) =>
            adminFetch('/newsletter/preview', token, { method: 'POST', body: JSON.stringify({ content }) }),
        test: (token, id, to) =>
            adminFetch(`/newsletter/campaigns/${id}/test`, token, { method: 'POST', body: JSON.stringify({ to }) }),
        send: (token, id, expectedCount) =>
            adminFetch(`/newsletter/campaigns/${id}/send`, token, { method: 'POST', body: JSON.stringify({ expectedCount }) }),
        stop: (token, id) => adminFetch(`/newsletter/campaigns/${id}/stop`, token, { method: 'POST' }),
        audience: (token) => adminFetch('/newsletter/audience', token),
        signPhoto: (token) => adminFetch('/newsletter/photo-signature', token, { method: 'POST' }),
        backgrounds: (token) => adminFetch('/newsletter/backgrounds', token),
        addBackground: (token, background) =>
            adminFetch('/newsletter/backgrounds', token, { method: 'POST', body: JSON.stringify(background) }),
        removeBackground: (token, id) => adminFetch(`/newsletter/backgrounds/${id}`, token, { method: 'DELETE' }),
        products: (token, q) => adminFetch(`/newsletter/products?q=${encodeURIComponent(q || '')}`, token),
    },
};

// Returns — the lookup and submit are callable signed out; myOrders is not.
export const returnsAPI = {
    myOrders: () => apiFetch('/returns/orders'),
    lookup: (body) => apiFetch('/returns/lookup', { method: 'POST', body: JSON.stringify(body) }),
    submit: (body) => apiFetch('/returns', { method: 'POST', body: JSON.stringify(body) }),
    // Permission to upload one file. The server signs only for a caller who
    // can already name a real order and the address on it.
    uploadSignature: (orderNumber, email) =>
        apiFetch('/returns/upload-signature', { method: 'POST', body: JSON.stringify({ orderNumber, email }) }),
    // The sizes this particular garment is cut in, from Shopify, with stock.
    // POST for the same reason as the lookup: the proof is an order number
    // and an email. Answers { sizes: null } when Shopify cannot say, which
    // the form reads as "use the plain list".
    sizesFor: (variantId, orderNumber, email) =>
        apiFetch('/returns/sizes', { method: 'POST', body: JSON.stringify({ variantId, orderNumber, email }) }),
};

// Orders
export const ordersAPI = {
    list: () => apiFetch('/orders'),
    get: (id) => apiFetch(`/orders/${id}`),
    // For a guest, or anyone whose session is on another device. POST, not a
    // query string: an order number and an email do not belong in browser
    // history or a referrer header.
    lookup: (orderNumber, email) =>
        apiFetch('/orders/lookup', { method: 'POST', body: JSON.stringify({ orderNumber, email }) }),
};

// Shipping
export const shippingAPI = {
    trackOrder: (orderId) => apiFetch(`/shipping/track-order/${orderId}`),
    cancel: (orderId) => apiFetch(`/shipping/cancel/${orderId}`, { method: 'POST' }),
};

// Contact & Newsletter
export const contactAPI = {
    submit: (body) => apiFetch('/contact', { method: 'POST', body: JSON.stringify(body) }),
    newsletter: (email, source = 'footer') =>
        apiFetch('/contact/newsletter', { method: 'POST', body: JSON.stringify({ email, source }) }),
    unsubscribe: (email, token) =>
        apiFetch(`/contact/unsubscribe?email=${encodeURIComponent(email)}&token=${encodeURIComponent(token)}`),
    notifyStock: (email, product) => apiFetch('/contact/notify-stock', { method: 'POST', body: JSON.stringify({ email, product }) }),
};

// Wishlist
export const wishlistAPI = {
    get: () => apiFetch('/wishlist'),
    add: (body) => apiFetch('/wishlist', { method: 'POST', body: JSON.stringify(body) }),
    remove: (productId) => apiFetch(`/wishlist/${productId}`, { method: 'DELETE' }),
    sync: (items) => apiFetch('/wishlist/sync', { method: 'POST', body: JSON.stringify({ items }) }),
};
