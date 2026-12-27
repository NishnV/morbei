import { get, all, run, withTransaction } from '../db/pg.js';
import { addressBookEnabled, shopifyHasAccounts } from './account-mode.js';

/**
 * Customers' saved addresses, in our own database.
 *
 * SHIPPED DARK. Off unless SERVER_ADDRESS_BOOK is "true", and while it is
 * off nothing here is read or written: Shopify keeps the address book as it
 * always has. Once on, each customer's book is copied from Shopify the first
 * time they come back, and from that moment ours is the one that counts.
 * The browser repeats every change to Shopify afterwards, so switching this
 * off again puts nobody back to an old address.
 *
 * A book is copied once and never again. A second copy would bring back an
 * address the customer has since deleted here. The exception is a spell of
 * being switched off, when Shopify's was the one in use: see forgetCopies.
 */
export { addressBookEnabled };

/** Shopify still has a book for this customer that we have not taken a copy of. */
const notCopied = (user) => !user.addresses_copied_at && shopifyHasAccounts();

/**
 * Run at boot. While this is off customers change their addresses in
 * Shopify, so any copy made before is out of date and must be taken again.
 * The old rows stay until that customer's new copy replaces them.
 */
export async function forgetCopies() {
    if (addressBookEnabled()) return;
    await run('UPDATE users SET addresses_copied_at = NULL WHERE addresses_copied_at IS NOT NULL');
}

const MAX_ADDRESSES = 50;
const FIELDS = ['firstName', 'lastName', 'address1', 'address2', 'city', 'province', 'zip', 'country', 'phone'];
const REQUIRED = {
    firstName: 'first name', address1: 'address', city: 'city', province: 'state', zip: 'PIN code', country: 'country',
};

const clean = (input) => Object.fromEntries(
    FIELDS.map((f) => [f, String(input?.[f] ?? '').trim().slice(0, 255)])
);

/**
 * What makes two entries the same address. City and phone are left out:
 * older entries carry the state in the city field, and phones come with and
 * without +91. Must match addressKey in src/lib/addressBook.js.
 */
const keyOf = (a) => ['firstName', 'lastName', 'address1', 'address2', 'zip', 'country']
    .map((f) => a[f].toLowerCase()).join('|');

const paramsOf = (a) => [...FIELDS.map((f) => a[f]), keyOf(a)];

/** The first thing missing from an address, worded for the customer, or null. */
export function addressProblem(input) {
    const a = clean(input);
    const missing = Object.keys(REQUIRED).find((f) => !a[f]);
    return missing ? `Please enter the ${REQUIRED[missing]}.` : null;
}

const profileOf = (user) => ({
    id: user.id, email: user.email, firstName: user.first_name, lastName: user.last_name, phone: user.phone || '',
});

/** Who the customer is, without the addresses. */
export async function readProfile(userId) {
    return profileOf(await get('SELECT id, email, first_name, last_name, phone FROM users WHERE id = $1', [userId]));
}

/** Profile and addresses, default first, or null when Shopify's have not been copied yet. */
export async function readAccount(userId) {
    const user = await get(
        'SELECT id, email, first_name, last_name, phone, addresses_copied_at FROM users WHERE id = $1', [userId]
    );
    if (!user || notCopied(user)) return null;
    const rows = await all(
        'SELECT * FROM customer_addresses WHERE user_id = $1 ORDER BY is_default DESC, id DESC', [userId]
    );
    return {
        ...profileOf(user),
        addresses: rows.map((r) => ({
            id: r.id, isDefault: r.is_default,
            firstName: r.first_name, lastName: r.last_name, address1: r.address1, address2: r.address2,
            city: r.city, province: r.province, zip: r.zip, country: r.country, phone: r.phone,
        })),
    };
}

/**
 * Change one customer's book. The lock on their row puts two tabs in line,
 * and afterwards a book with anything in it always has a default.
 */
const change = (userId, fn) => withTransaction(async (db) => {
    const { rows: [user] } = await db.query(
        'SELECT addresses_copied_at FROM users WHERE id = $1 FOR UPDATE', [userId]
    );
    const result = await fn(db, user);
    await db.query(
        `UPDATE customer_addresses SET is_default = true
          WHERE id = (SELECT max(id) FROM customer_addresses WHERE user_id = $1)
            AND NOT EXISTS (SELECT 1 FROM customer_addresses WHERE user_id = $1 AND is_default)`, [userId]
    );
    return result;
});

const INSERT = `INSERT INTO customer_addresses
    (user_id, first_name, last_name, address1, address2, city, province, zip, country, phone, match_key)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`;

/** Copy a customer's Shopify addresses, once. `defaultId` names the default among them. */
export const importAddresses = (userId, addresses, defaultId) => change(userId, async (db, user) => {
    if (user.addresses_copied_at) return;
    await db.query('DELETE FROM customer_addresses WHERE user_id = $1', [userId]);
    // Shopify lists a repeated address many times and one copy is kept. The
    // default goes last so that it is the copy kept, and has the highest id,
    // which is what makes it the default here.
    const ordered = [...addresses].sort((a, b) => (a.id === defaultId) - (b.id === defaultId)).map(clean);
    // Checkout once wrote the state in the city field. Where a copy of the
    // same address has the real city, that is the one to keep.
    const cityIsState = (a) => a.city.toLowerCase() === a.province.toLowerCase();
    for (const a of ordered) {
        if (!a.address1) continue;
        const better = cityIsState(a) && ordered.find((o) => keyOf(o) === keyOf(a) && o.city && !cityIsState(o));
        if (better) a.city = better.city;
        await db.query('DELETE FROM customer_addresses WHERE user_id = $1 AND match_key = $2', [userId, keyOf(a)]);
        await db.query(INSERT, [userId, ...paramsOf(a)]);
    }
    await db.query('UPDATE users SET addresses_copied_at = now() WHERE id = $1', [userId]);
});

/** False when the book is full. An address already in it is refreshed, not repeated. */
export const addAddress = (userId, input) => change(userId, async (db) => {
    const { rows: [{ n }] } = await db.query(
        'SELECT count(*)::int AS n FROM customer_addresses WHERE user_id = $1', [userId]
    );
    if (n >= MAX_ADDRESSES) return false;
    await db.query(
        `${INSERT} ON CONFLICT (user_id, match_key) DO UPDATE SET
            city = EXCLUDED.city, province = EXCLUDED.province, phone = EXCLUDED.phone`,
        [userId, ...paramsOf(clean(input))]
    );
    return true;
});

/** Each of these is false when the address is not this customer's. */
export const updateAddress = (userId, id, input) => change(userId, async (db) => {
    const a = clean(input);
    const { rowCount } = await db.query('SELECT 1 FROM customer_addresses WHERE id = $1 AND user_id = $2', [id, userId]);
    if (!rowCount) return false;
    // Edited into a copy of another entry: the two become one, and stay the
    // default if either was.
    const { rows: twins } = await db.query(
        'DELETE FROM customer_addresses WHERE user_id = $1 AND match_key = $2 AND id <> $3 RETURNING is_default',
        [userId, keyOf(a), id]
    );
    await db.query(
        `UPDATE customer_addresses SET first_name = $3, last_name = $4, address1 = $5, address2 = $6, city = $7,
                province = $8, zip = $9, country = $10, phone = $11, match_key = $12, is_default = is_default OR $13
          WHERE id = $1 AND user_id = $2`,
        [id, userId, ...paramsOf(a), twins.some((t) => t.is_default)]
    );
    return true;
});

export const deleteAddress = (userId, id) => change(userId, async (db) => (
    await db.query('DELETE FROM customer_addresses WHERE id = $1 AND user_id = $2', [id, userId])
).rowCount > 0);

export const setDefaultAddress = (userId, id) => change(userId, async (db) => {
    const { rowCount } = await db.query('SELECT 1 FROM customer_addresses WHERE id = $1 AND user_id = $2', [id, userId]);
    if (!rowCount) return false;
    await db.query('UPDATE customer_addresses SET is_default = false WHERE user_id = $1 AND is_default', [userId]);
    await db.query('UPDATE customer_addresses SET is_default = true WHERE id = $1', [id]);
    return true;
});

/**
 * Keep the address an order was sent to, as Shopify does by itself.
 *
 * Only for someone who was signed in. A guest types an email without
 * proving it is theirs each time, so a guest order must not write into the
 * account behind it. A book not copied yet is left alone: Shopify has this
 * address too, and it arrives with the copy.
 */
export async function rememberOrderAddress(order, user, shipping) {
    if (!addressBookEnabled() || order.guest_session_id || notCopied(user)) return;
    const address = {
        firstName: shipping.firstName || user.first_name, lastName: shipping.lastName || user.last_name,
        address1: shipping.address, city: shipping.city, province: shipping.state,
        zip: shipping.zip, country: shipping.country || 'India', phone: shipping.phone || user.phone,
    };
    if (addressProblem(address)) return;
    const a = clean(address);
    // What the customer saved by hand is not overwritten by an order, and
    // checkout has one line where a saved address has two.
    const known = await get(
        `SELECT 1 FROM customer_addresses
          WHERE user_id = $1 AND lower(zip) = lower($3)
            AND (match_key = $2 OR lower(concat_ws(', ', address1, NULLIF(address2, ''))) = lower($4))`,
        [user.id, keyOf(a), a.zip, a.address1]
    );
    if (!known) await addAddress(user.id, a);
}
