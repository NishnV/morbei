import { accountAPI, clearToken } from './api';

/**
 * Who the customer is, which address book is in use, and what is in it.
 *
 * Saved addresses are moving from Shopify to our server, which says whether
 * it has taken over. Four answers:
 *   ours  the server's book, which is the one that counts
 *   off   the server has this switched off; Shopify's book is in use
 *   down  no usable answer. Shopify's copy is good enough to show, but a
 *         change must not be made there: it would be lost, unseen, the
 *         moment the server is back
 *   notCopied  only without a Shopify session: signed in, but the addresses
 *         could not be copied from Shopify. The next sign-in tries again
 */

/** Must match keyOf in server/services/address-book.js. */
export const addressKey = (addr) =>
    ['firstName', 'lastName', 'address1', 'address2', 'zip', 'country']
        .map((f) => (addr?.[f] || '').trim().toLowerCase())
        .join('|');

const DOWN = { state: 'down' };
// Signing in never waited on our server before. It waits this long at most.
const READ_TIMEOUT_MS = 4000;

async function read(shopifyToken, isRetry = false) {
    try {
        const account = await accountAPI.get().catch((err) => {
            // First visit since the move: hand over the Shopify addresses.
            if (err.status === 428 && shopifyToken) return accountAPI.importAddresses(shopifyToken);
            throw err;
        });
        return { state: 'ours', ...account };
    } catch (err) {
        if (err.status === 428 && !shopifyToken) return { state: 'notCopied', ...err.data.account, addresses: [] };
        if (err.status === 503 && err.data?.disabled) return { state: 'off' };
        // Our session is a guest's, or another account's. Without it the next
        // request exchanges the Shopify one for the right session.
        if (err.status === 403 && !isRetry) {
            clearToken();
            return read(shopifyToken, true);
        }
        return DOWN;
    }
}

/** `shopifyToken` is null for a customer whose session is ours. */
export function readAddressBook(shopifyToken) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(DOWN), READ_TIMEOUT_MS); });
    return Promise.race([read(shopifyToken), late]).finally(() => clearTimeout(timer));
}

/**
 * The book again, if the one in hand is somebody else's.
 *
 * Shopify and our server each hold a session, and on a shared browser they
 * can briefly name different people. Dropping ours makes the next request
 * exchange the Shopify one for it.
 */
export async function bookBelongingTo(email, book, shopifyToken) {
    const mine = (b) => b.state !== 'ours' || String(b.email).toLowerCase() === String(email).toLowerCase();
    if (mine(book)) return book;
    // Without a Shopify session ours is right, and it is this page that is
    // behind: somebody else has signed in from another tab.
    if (!shopifyToken) return DOWN;
    clearToken();
    const again = await readAddressBook(shopifyToken);
    return mine(again) ? again : DOWN;
}

/** The customer with our details and addresses in place of Shopify's. */
export function withBook(customer, book) {
    if (!customer || book.state !== 'ours') return customer;
    return {
        ...customer,
        firstName: book.firstName || customer.firstName,
        lastName: book.lastName || customer.lastName,
        phone: book.phone || customer.phone,
        addresses: book.addresses,
        defaultAddress: book.addresses.find((a) => a.isDefault) || null,
    };
}

/** The customer as our server has them, with nothing asked of Shopify. */
export function customerFrom(account) {
    const addresses = account.addresses || [];
    return {
        // Told apart from Shopify's ids, which the same browser has used to
        // mark whose bag and wishlist it is holding.
        id: `account-${account.id}`,
        email: account.email,
        firstName: account.firstName,
        lastName: account.lastName,
        phone: account.phone,
        addresses,
        defaultAddress: addresses.find((a) => a.isDefault) || null,
    };
}
