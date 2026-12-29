import { get, run } from '../db/pg.js';
import { hashPassword, verifyPassword, needsRehash } from './password.js';
import { createCustomerAccessToken, getCustomerByToken, getCustomerAddresses } from './shopify-storefront.js';
import { importAddresses } from './address-book.js';
import { shopifyHasAccounts } from './account-mode.js';
import { sendAccountWelcome } from './email.js';

/**
 * Customers' accounts, in our own users table. See account-mode.js for when
 * this is the authority and when Shopify is.
 *
 * users.password never holds a password, only what kind of row it is:
 * '!guest' for an address somebody checked out with, '!shopify' for an
 * account (whoever keeps it; the name is from when only Shopify did).
 * The password's hash is in password_hash.
 */
export const GUEST_PASSWORD = '!guest';

/** The account with this address, or null. A guest's address is not one until they sign up. */
export const findAccount = (email) => get(
    'SELECT * FROM users WHERE email = $1 AND (password <> $2 OR password_hash IS NOT NULL)', [email, GUEST_PASSWORD]
);

/** An account without a password: one we never had, or one that Google opens. */
export const hasNoPassword = async (email) => {
    const account = await findAccount(email);
    return Boolean(account && !account.password_hash);
};

/**
 * The row for somebody who has just proved who they are, made or updated.
 *
 * Upsert keyed by email, so two sign-ins at once cannot race on the unique
 * address. Claiming a row that was only ever a guest invalidates every guest
 * token issued against it.
 */
export async function openAccount({ email, firstName, lastName, phone }) {
    const user = await get(
        `INSERT INTO users (email, password, first_name, last_name, phone)
         VALUES ($1, '!shopify', $2, $3, $4)
         ON CONFLICT (email) DO UPDATE SET
            first_name = COALESCE(NULLIF(EXCLUDED.first_name, ''), users.first_name),
            last_name = COALESCE(NULLIF(EXCLUDED.last_name, ''), users.last_name),
            phone = COALESCE(NULLIF(EXCLUDED.phone, ''), users.phone),
            password = CASE WHEN users.password = '!guest' THEN '!shopify' ELSE users.password END,
            token_version = CASE WHEN users.password = '!guest'
                                 THEN users.token_version + 1
                                 ELSE users.token_version END
         RETURNING *`,
        [email, firstName || '', lastName || '', phone || '']
    );

    // Our own welcome, for an account we have not welcomed before. The UPDATE
    // is the claim: of two tabs finishing signup together, only the one that
    // flips the column sends. Not awaited, because a mail failure must not
    // turn a good sign-in into an error, and not retried, because a welcome
    // is not worth a possible duplicate.
    const claimed = await run('UPDATE users SET welcomed_at = now() WHERE id = $1 AND welcomed_at IS NULL', [user.id]);
    if (claimed.rowCount > 0) {
        sendAccountWelcome({ email: user.email, firstName: user.first_name })
            .catch((err) => console.error(`Welcome email to ${user.email} failed:`, err.message));
    }
    return user;
}

/** Whether this Google account has opened an account here before. */
export const googleIsKnown = async (googleId) => Boolean(await get('SELECT 1 FROM users WHERE google_id = $1', [googleId]));

/**
 * The account of somebody who came in through Google, made if there is none.
 *
 * Found by Google's number for them, and the first time by their address. The
 * caller has made sure that the address is theirs (googleProfile), because
 * this opens whatever account already has it, orders and all.
 */
export async function openWithGoogle({ id, email, firstName, lastName }) {
    const known = await get('SELECT email FROM users WHERE google_id = $1', [id]);
    if (known) return openAccount({ email: known.email });

    // Google's name for them only where we have none: ours is on their orders.
    const row = await get('SELECT first_name, last_name FROM users WHERE email = $1', [email]);
    const named = Boolean(row?.first_name || row?.last_name);
    const user = await openAccount({ email, ...(named ? {} : { firstName, lastName }) });
    // Another Google account was tied to this address: the mailbox has changed
    // hands, or been remade. Whoever was signed in through that one is out.
    return get(
        `UPDATE users SET google_id = $2,
                token_version = token_version + CASE WHEN google_id IS NULL THEN 0 ELSE 1 END
          WHERE id = $1 RETURNING *`,
        [user.id, id]
    );
}

// Something to compare against for an address with no account, so that the
// answer takes as long as it does for one that has.
let decoy;
const decoyHash = () => (decoy ??= hashPassword('no account has this password'));

/**
 * Check an email and password, and open the account if they are right.
 *
 * Ours first. Shopify is a second opinion, for as long as it is asked at
 * all: it knows the passwords of people who have not been back, and a
 * password changed through one of its own emails is known only there. What it
 * accepts is hashed and kept, so each customer needs it once at most.
 *
 * Throws only when there is no answer: Shopify unreachable, about a password
 * only it knows.
 *
 * @returns {Promise<{user: object}|{user: null, noPassword?: boolean, google?: boolean}>}
 */
export async function signIn(email, password) {
    const account = await findAccount(email);
    const right = await verifyPassword(password, account?.password_hash || await decoyHash());

    if (right && account?.password_hash) {
        if (needsRehash(account.password_hash)) await keepPassword(email, password);
        const user = await openAccount({ email });
        await copyAddresses(user, () => createCustomerAccessToken(email, password).then((r) => r.token?.accessToken));
        return { user };
    }
    if (!shopifyHasAccounts()) {
        return { user: null, noPassword: Boolean(account && !account.password_hash), google: Boolean(account?.google_id) };
    }

    let token;
    let customer;
    try {
        ({ token } = await createCustomerAccessToken(email, password));
        if (!token) return { user: null };
        customer = await getCustomerByToken(token.accessToken);
    } catch (err) {
        if (!account?.password_hash) throw err;
        console.error('Shopify could not be asked about a password that is not the one we have:', err.message);
        return { user: null };
    }
    const user = await openAccount({ ...customer, email });
    await keepPassword(email, password);
    await copyAddresses(user, () => token.accessToken);
    return { user };
}

const keepPassword = async (email, password) => run(
    'UPDATE users SET password_hash = $2, password_hash_set_at = now() WHERE email = $1',
    [email, await hashPassword(password)]
);

/**
 * Copy the saved addresses, if that has not been done. Once somebody's
 * session is ours the browser has no Shopify sign-in left to do it with, so
 * this is the moment. A failure does not stop them: it is tried again at
 * their next sign-in, and until then their book says it is not loaded.
 */
async function copyAddresses(user, shopifyToken) {
    if (user.addresses_copied_at || !shopifyHasAccounts()) return;
    try {
        const token = await shopifyToken();
        const customer = token && await getCustomerAddresses(token);
        if (!customer || customer.email.toLowerCase() !== user.email.toLowerCase()) {
            throw new Error('Shopify gave no address book for this sign-in');
        }
        await importAddresses(user.id, customer.addresses, customer.defaultId);
    } catch (err) {
        console.error('Saved addresses not copied at sign-in:', err.message);
    }
}
