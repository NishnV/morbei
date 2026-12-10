import crypto from 'crypto';
import { get, run } from '../db/pg.js';

/**
 * One-time links for the "set a password" email.
 *
 * Why a link and not the six-digit code used everywhere else: the code is
 * for someone who is already on the site and asked for something. This
 * starts from an email we sent unprompted, and making the customer fetch a
 * link and then fetch a second mail for a code is two round trips through an
 * inbox for one action. A link they click once is the honest shape of it.
 *
 * The token is random, long, and stored only as a SHA-256 of itself. A
 * database copy is therefore not a set of working links into customer
 * accounts, which is the same reason the password beside it is hashed.
 * SHA-256 rather than scrypt here because the secret is 256 bits of our own
 * randomness, not something a person chose — there is no dictionary to run
 * against it, so the slow hash would buy nothing and cost a page load.
 *
 * Single use and time limited. A link that still works after the password is
 * set is a standing key sitting in an inbox, and inboxes get forwarded,
 * shared and breached.
 */

const TTL_DAYS = 14;

/** Long enough that guessing is not a strategy; URL-safe. */
function newToken() {
    return crypto.randomBytes(32).toString('base64url');
}

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

/**
 * Mint a link token for an address.
 *
 * Any unused token for that address is dropped first, so re-sending the
 * email invalidates the previous link rather than leaving several live at
 * once — if a customer asks for it twice, only the newest should work.
 *
 * @returns {Promise<string>} the raw token. It is never stored, so this is
 *          the only moment it exists; put it in the link and forget it.
 */
export async function issueSetupToken(email) {
    const token = newToken();
    await run('DELETE FROM password_setup_tokens WHERE email = $1 AND used_at IS NULL', [email]);
    await run(
        `INSERT INTO password_setup_tokens (token_hash, email, expires_at, sent_at)
         VALUES ($1, $2, now() + make_interval(days => $3::int), now())`,
        [hash(token), email, TTL_DAYS]
    );
    return token;
}

/**
 * The address a token is good for, or null.
 *
 * Null covers every failure the same way — unknown, expired, already used —
 * because telling them apart tells a stranger holding a stale link which
 * kind of stale it is, and the customer does the same thing in all three
 * cases: ask for another email.
 */
export async function emailForToken(token) {
    if (typeof token !== 'string' || token.length < 32) return null;
    const row = await get(
        `SELECT email FROM password_setup_tokens
          WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()`,
        [hash(token)]
    );
    return row?.email || null;
}

/**
 * Spend the token, atomically.
 *
 * The UPDATE is the claim, in the same shape as every other send-once and
 * do-once in this codebase: two tabs submitting the same form race here, and
 * only the one that flips used_at proceeds. Without it, a double submit sets
 * the password twice — harmless today, but the caller also writes to Shopify,
 * and two concurrent writes there are not something to rely on.
 *
 * @returns {Promise<boolean>} true if this caller won the claim.
 */
export async function consumeSetupToken(token) {
    const claimed = await run(
        `UPDATE password_setup_tokens SET used_at = now()
          WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()`,
        [hash(token)]
    );
    return claimed.rowCount > 0;
}

/**
 * Give a claimed token back.
 *
 * Called when the work the claim protected did not happen — Shopify refused
 * the password change, say. Without this a transient failure at someone
 * else's end permanently burns a customer's only link and sends them to
 * support for a new one, which is a bad trade for protection against a
 * double submit that lasted milliseconds.
 *
 * Only releases a token that is still within its lifetime, so this cannot
 * resurrect an expired one.
 */
export async function releaseSetupToken(token) {
    if (typeof token !== 'string') return;
    await run(
        `UPDATE password_setup_tokens SET used_at = NULL
          WHERE token_hash = $1 AND expires_at > now()`,
        [hash(token)]
    );
}

export const SETUP_TOKEN_TTL_DAYS = TTL_DAYS;
