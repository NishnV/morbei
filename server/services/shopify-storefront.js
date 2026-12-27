import { SHOPIFY_API_VERSION } from './shopify-version.js';
import { refuseShopify } from './shopify-switch.js';

const SHOPIFY_DOMAIN = process.env.SHOPIFY_STORE_DOMAIN;
const STOREFRONT_TOKEN = process.env.SHOPIFY_STOREFRONT_TOKEN;

const CUSTOMER_QUERY = `
    query getCustomer($customerAccessToken: String!) {
        customer(customerAccessToken: $customerAccessToken) {
            id
            email
            firstName
            lastName
            phone
        }
    }
`;

/**
 * Exchange an email and password for a Shopify customer access token.
 *
 * The same mutation the browser has always called, moved behind our own
 * server so the credential passes through once — which is what makes it
 * possible to keep our own hash of it later, and so stop depending on
 * Shopify for identity at all.
 *
 * Shopify's own wording is returned untouched. A customer who mistypes a
 * password should read exactly what they read before this moved; inventing
 * our own phrasing here would be a visible change to a flow that is
 * supposed to be invisible.
 *
 * @returns {Promise<{token: {accessToken, expiresAt}|null, errors: Array}>}
 */
export async function createCustomerAccessToken(email, password) {
    refuseShopify('createCustomerAccessToken');
    const url = `https://${SHOPIFY_DOMAIN}/api/${SHOPIFY_API_VERSION}/graphql.json`;
    const res = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Shopify-Storefront-Access-Token': STOREFRONT_TOKEN,
        },
        body: JSON.stringify({
            query: `mutation($input: CustomerAccessTokenCreateInput!) {
                customerAccessTokenCreate(input: $input) {
                    customerAccessToken { accessToken expiresAt }
                    customerUserErrors { code field message }
                }
            }`,
            variables: { input: { email, password } },
        }),
        signal: AbortSignal.timeout(15000),
    });

    const body = await res.json().catch(() => ({}));
    // A transport or schema failure is not a wrong password, and must not be
    // reported as one: the caller falls back to the browser path on a throw,
    // and would strand the customer if we turned this into "login failed".
    if (!res.ok || body.errors) {
        throw new Error(
            `Storefront login call failed: ${res.status} ${JSON.stringify(body.errors || '').slice(0, 200)}`
        );
    }

    const out = body?.data?.customerAccessTokenCreate;
    return {
        token: out?.customerAccessToken || null,
        errors: out?.customerUserErrors || [],
    };
}

/**
 * Validate a Shopify customer access token by looking the customer up.
 * Returns the customer object, or null if the token is invalid/expired.
 */
export async function getCustomerByToken(customerAccessToken) {
    refuseShopify('getCustomerByToken');
    const url = `https://${SHOPIFY_DOMAIN}/api/${SHOPIFY_API_VERSION}/graphql.json`;
    const res = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Shopify-Storefront-Access-Token': STOREFRONT_TOKEN,
        },
        body: JSON.stringify({
            query: CUSTOMER_QUERY,
            variables: { customerAccessToken },
        }),
        signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
        const text = await res.text();
        throw new Error(`Shopify Storefront API error ${res.status}: ${text}`);
    }
    const json = await res.json();
    if (json.errors?.length) {
        throw new Error(`Shopify Storefront GraphQL error: ${json.errors.map(e => e.message).join('; ')}`);
    }
    return json.data?.customer || null;
}

/**
 * A customer's saved addresses, read with their own access token. Null when
 * the token is no longer good.
 */
export async function getCustomerAddresses(customerAccessToken) {
    refuseShopify('getCustomerAddresses');
    const res = await fetch(`https://${SHOPIFY_DOMAIN}/api/${SHOPIFY_API_VERSION}/graphql.json`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Shopify-Storefront-Access-Token': STOREFRONT_TOKEN,
        },
        body: JSON.stringify({
            query: `query($token: String!) { customer(customerAccessToken: $token) {
                email
                defaultAddress { id }
                addresses(first: 100) { nodes {
                    id firstName lastName address1 address2 city province zip country phone
                } }
            } }`,
            variables: { token: customerAccessToken },
        }),
        signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.errors?.length) {
        throw new Error(`Storefront address read failed: ${res.status} ${JSON.stringify(body.errors || '').slice(0, 200)}`);
    }
    const customer = body.data?.customer;
    // An address id ends in a token that is different every time Shopify
    // writes it, even twice in one answer. Only the part before it can be
    // compared.
    const bareId = (id) => String(id || '').split('?')[0];
    return customer && {
        email: customer.email,
        addresses: customer.addresses.nodes.map((a) => ({ ...a, id: bareId(a.id) })),
        defaultId: bareId(customer.defaultAddress?.id) || null,
    };
}

/**
 * Create a customer the old way, as a fallback only.
 *
 * Accounts are made through the Admin API so Shopify's own welcome email can
 * be suppressed — see createCustomer in shopify-admin.js. That needs the
 * write_customers scope, which an app reinstall can silently drop; it has
 * happened on this store once already.
 *
 * Without a fallback, losing the scope would mean nobody can register at all.
 * With it, signup keeps working and the only thing lost is the suppression:
 * the customer gets Shopify's welcome as well as ours until the scope is
 * restored, and Slack says so.
 *
 * This is the same mutation the browser used to call, moved behind the
 * server. That difference is the point — the email verification in front of
 * it is now something a caller cannot step around.
 */
export async function createCustomerViaStorefront({ email, password, firstName, lastName, phone, acceptsMarketing }) {
    refuseShopify('createCustomerViaStorefront');
    const res = await fetch(`https://${SHOPIFY_DOMAIN}/api/${SHOPIFY_API_VERSION}/graphql.json`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Shopify-Storefront-Access-Token': STOREFRONT_TOKEN,
        },
        body: JSON.stringify({
            query: `mutation CustomerCreate($input: CustomerCreateInput!) {
                customerCreate(input: $input) {
                    customer { id email }
                    customerUserErrors { field message code }
                } }`,
            variables: {
                input: {
                    email,
                    password,
                    firstName: firstName || '',
                    lastName: lastName || '',
                    acceptsMarketing: Boolean(acceptsMarketing),
                    ...(phone ? { phone } : {}),
                },
            },
        }),
    });
    const body = await res.json();
    const errors = body?.data?.customerCreate?.customerUserErrors || [];
    if (errors.length) {
        const err = new Error(errors.map((e) => e.message).join('; '));
        err.shopifyCodes = errors.map((e) => e.code);
        throw err;
    }
    if (!body?.data?.customerCreate?.customer) {
        throw new Error('Shopify did not create the account.');
    }
    return body.data.customerCreate.customer;
}

/**
 * Each product's colours as { label, hex }, by product id. Read here rather
 * than from the Admin API because the shop itself already reads them this
 * way, so the access is known to be there.
 */
export async function productColours() {
    refuseShopify('productColours');
    const res = await fetch(`https://${SHOPIFY_DOMAIN}/api/${SHOPIFY_API_VERSION}/graphql.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Storefront-Access-Token': STOREFRONT_TOKEN },
        body: JSON.stringify({ query: `{ products(first: 250) { nodes { id
            metafield(namespace: "shopify", key: "color-pattern") {
                references(first: 10) { nodes { ... on Metaobject { fields { key value } } } } } } } }` }),
        signal: AbortSignal.timeout(20000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.errors) {
        throw new Error(`Storefront colours failed: ${res.status} ${JSON.stringify(body.errors || '').slice(0, 200)}`);
    }
    return new Map(body.data.products.nodes.map((p) => [p.id, (p.metafield?.references?.nodes || []).map((m) => {
        const field = (key) => (m.fields || []).find((f) => f.key === key)?.value || '';
        return { label: field('label'), hex: field('color') };
    })]));
}

/** The photos in Shopify's `site_image` entries. One with no photo attached is a half-finished entry. */
export async function listSiteImages() {
    refuseShopify('listSiteImages');
    const res = await fetch(`https://${SHOPIFY_DOMAIN}/api/${SHOPIFY_API_VERSION}/graphql.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Storefront-Access-Token': STOREFRONT_TOKEN },
        body: JSON.stringify({
            query: `{
                metaobjects(type: "site_image", first: 100) {
                    nodes {
                        slot: field(key: "slot") { value }
                        alt: field(key: "alt") { value }
                        image: field(key: "image") { reference { ... on MediaImage { image { url altText width height } } } }
                    }
                }
            }`,
        }),
        signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.data || body.errors) throw new Error(`Storefront photos ${res.status}: ${JSON.stringify(body?.errors || '').slice(0, 200)}`);
    return body.data.metaobjects.nodes
        .map((n) => ({ slot: n.slot?.value?.trim(), ...n.image?.reference?.image, alt: n.alt?.value || n.image?.reference?.image?.altText || '' }))
        .filter((i) => i.slot && i.url);
}
