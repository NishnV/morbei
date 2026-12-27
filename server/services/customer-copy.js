import { get, all, run, withTransaction } from '../db/pg.js';
import { readCustomers } from './shopify-admin.js';
import { importAddresses } from './address-book.js';
import { accountsHere, shopifyHasAccounts } from './account-mode.js';
import { audienceFrom, EMAIL_RE } from './newsletter.js';

/**
 * COPY FROM SHOPIFY in the dashboard's CUSTOMERS tab: what only Shopify has
 * about customers, brought here so that it can be left behind.
 *
 *   accounts     people who have not signed in since we began keeping
 *                accounts. Their passwords cannot be copied; Shopify gives
 *                them to nobody.
 *   addresses    of every account whose book we have not taken yet.
 *   newsletter   who said yes and who said no.
 *
 * It only reads from Shopify and emails nobody. Safe to press again: what is
 * here already is left as it is, since ours is the one customers change.
 */

/** Something the person pressing the button can act on. */
class Refused extends Error {}

/**
 * An account for somebody Shopify has one for. A guest here with the same
 * address becomes it, as when they sign in, which ends their guest sessions.
 * welcomed_at is set because they were welcomed when they joined.
 *
 * @returns {Promise<{id: number, isNew: boolean, booked: boolean}>}
 */
async function keepAccount(c) {
    const isNew = await get(
        `INSERT INTO users (email, password, first_name, last_name, phone, created_at, welcomed_at)
         VALUES ($1, '!shopify', $2, $3, $4, COALESCE($5::timestamptz, now()), now())
         ON CONFLICT (email) DO UPDATE SET
            password = '!shopify', token_version = users.token_version + 1,
            welcomed_at = COALESCE(users.welcomed_at, now())
          WHERE users.password = '!guest' AND users.password_hash IS NULL
         RETURNING id`,
        [c.email, c.firstName, c.lastName, c.phone, c.createdAt]
    );
    const user = await get(
        `UPDATE users SET first_name = COALESCE(NULLIF(first_name, ''), $2),
                last_name = COALESCE(NULLIF(last_name, ''), $3),
                phone = COALESCE(NULLIF(phone, ''), $4)
          WHERE email = $1 RETURNING id, addresses_copied_at`,
        [c.email, c.firstName, c.lastName, c.phone]
    );
    return { id: user.id, isNew: Boolean(isNew), booked: Boolean(user.addresses_copied_at) };
}

/**
 * Write Shopify's yes and no into our own newsletter table, by the rule
 * newsletters already follow (audienceFrom). The list must come out the same
 * from our table alone as it does with Shopify's help, or nothing is kept.
 */
const keepConsent = (consent) => withTransaction(async (db) => {
    for (const { email, state, updatedAt } of consent) {
        if (!EMAIL_RE.test(email)) continue;
        if (state === 'SUBSCRIBED') {
            await db.query(
                `INSERT INTO newsletter (email, source, created_at) VALUES ($1, 'shopify', COALESCE($2::timestamptz, now()))
                 ON CONFLICT (email) DO UPDATE SET unsubscribed_at = NULL
                 WHERE newsletter.unsubscribed_at <= $2::timestamptz`,
                [email, updatedAt]
            );
        } else if (state !== 'NOT_SUBSCRIBED') {
            await db.query(
                'UPDATE newsletter SET unsubscribed_at = COALESCE($2::timestamptz, now()) WHERE lower(email) = $1 AND unsubscribed_at IS NULL',
                [email, updatedAt]
            );
            if (state === 'UNSUBSCRIBED') {
                await db.query(
                    `INSERT INTO newsletter (email, source, unsubscribed_at) VALUES ($1, 'shopify', COALESCE($2::timestamptz, now()))
                     ON CONFLICT (email) DO NOTHING`, [email, updatedAt]
                );
            }
        }
    }
    const { rows } = await db.query('SELECT email, source, unsubscribed_at FROM newsletter');
    const ours = audienceFrom(rows, []);
    const withShopify = audienceFrom(rows, consent);
    if (ours.emails.join() !== withShopify.emails.join()) {
        throw new Error(`newsletter list differs: ${ours.total} here, ${withShopify.total} with Shopify`);
    }
    return { subscribed: ours.total, unsubscribed: ours.unsubscribed };
});

async function copyAll() {
    if (!shopifyHasAccounts()) throw new Refused('Shopify is no longer used for customers, so what it has is out of date.');
    if (!accountsHere()) throw new Refused('Accounts are still kept by Shopify. Set SERVER_ACCOUNTS in Railway first.');

    // Everything is read before anything is written.
    const customers = await readCustomers();
    if (!customers.length) throw new Refused('Shopify gave no customers, so nothing was changed.');

    const result = { customers: customers.length, accounts: 0, newAccounts: 0, addressBooks: 0, noAccount: 0 };
    const here = new Set((await all("SELECT email FROM users WHERE password <> '!guest' OR password_hash IS NOT NULL")).map((u) => u.email));
    for (const c of customers) {
        // The others only ever ordered as a guest or joined the newsletter.
        if (!EMAIL_RE.test(c.email) || !(c.hasAccount || here.has(c.email))) { result.noAccount++; continue; }
        const account = await keepAccount(c);
        result.accounts++;
        if (account.isNew) result.newAccounts++;
        if (!account.booked) {
            await importAddresses(account.id, c.addresses, c.defaultId);
            if (c.addresses.length) result.addressBooks++;
        }
    }
    Object.assign(result, await keepConsent(customers.filter((c) => c.email).map((c) => ({ email: c.email, ...c.consent }))));
    await run('INSERT INTO customer_copies (result) VALUES ($1::jsonb)', [JSON.stringify(result)]);
    return { copied: true };
}

let copying = null;

/** @returns {Promise<{copied: true}|{error: string}>} Pressing it twice waits for the same copy. */
export function copyCustomers() {
    copying ||= copyAll()
        .catch((err) => {
            if (err instanceof Refused) return { error: err.message };
            if (err.codes?.includes('ACCESS_DENIED')) {
                console.error('customer copy refused by Shopify:', err.message);
                return { error: 'Shopify does not allow this app to read customers’ names and addresses, so nothing was changed.' };
            }
            throw err;
        })
        .finally(() => { copying = null; });
    return copying;
}

/** What the tab shows. */
export async function customerStatus() {
    const counts = await get(
        `SELECT count(*)::int AS accounts, count(*) FILTER (WHERE password_hash IS NULL)::int AS "withoutPassword"
           FROM users WHERE password <> '!guest' OR password_hash IS NOT NULL`
    );
    const last = await get('SELECT finished_at, result FROM customer_copies ORDER BY id DESC LIMIT 1');
    return {
        ...counts,
        canCopy: accountsHere() && shopifyHasAccounts(),
        last: last ? { at: last.finished_at, ...last.result } : null,
    };
}
