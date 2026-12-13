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

// A reset link is asked for by someone who is at the form now, so it does not
// need to outlive the session that requested it. An hour covers a slow inbox
// without leaving a key sitting in a mailbox for a fortnight.
const RESET_TTL_MINUTES = 60;
const RESET_WINDOW_MINUTES = 60;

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

/**
 * Mint a link token for a customer who asked to reset their password.
 *
 * Same table and same single-use rule as the setup link, because they are
 * the same act: prove you can read the inbox, then choose a password. What
 * differs is who started it. A setup link goes out unprompted, so it has to
 * survive a fortnight of being ignored; a reset was asked for seconds ago by
 * someone sitting in front of the form, and an hour is generous for that.
 * The shorter life matters because a reset link is the thing an attacker
 * with inbox access actually wants.
 *
 * Sharing one table means an address has at most one live password link at a
 * time: asking for a reset retires a pending setup link and the other way
 * round. That is the property worth having — two live links into one account
 * is one more than anybody needs.
 *
 * Earlier unused tokens are marked used rather than deleted, which both
 * invalidates them and keeps the send history that resetSendBudget reads.
 */
export async function issueResetToken(email) {
    const token = newToken();
    await run(
        'UPDATE password_setup_tokens SET used_at = now() WHERE email = $1 AND used_at IS NULL',
        [email]
    );
    await run(
        `INSERT INTO password_setup_tokens (token_hash, email, expires_at, sent_at)
         VALUES ($1, $2, now() + make_interval(mins => $3::int), now())`,
        [hash(token), email, RESET_TTL_MINUTES]
    );
    return token;
}

/**
 * How recently, and how often, we have mailed a reset link to this address.
 *
 * Per address and in Postgres, not per IP and in memory: the IP limit in
 * index.js bounds what one source can send in total, but the thing being
 * protected here is a particular customer's inbox, and anyone can change IP.
 * This survives a restart and cannot be dodged.
 *
 * Reads the send history this table keeps rather than a counter of its own,
 * which is why issueResetToken retires old rows instead of deleting them.
 *
 * @returns {Promise<{secondsSinceLast: number|null, sentInWindow: number}>}
 */
export async function resetSendBudget(email) {
    const row = await get(
        `SELECT count(*)::int AS sent_in_window,
                EXTRACT(EPOCH FROM (now() - max(sent_at)))::int AS seconds_since_last
           FROM password_setup_tokens
          WHERE email = $1
            AND sent_at > now() - make_interval(mins => $2::int)`,
        [email, RESET_WINDOW_MINUTES]
    );
    return {
        secondsSinceLast: row?.seconds_since_last ?? null,
        sentInWindow: row?.sent_in_window || 0,
    };
}

export const SETUP_TOKEN_TTL_DAYS = TTL_DAYS;
export const RESET_TOKEN_TTL_MINUTES = RESET_TTL_MINUTES;
export const RESET_RESEND_SECONDS = 60;
export const RESET_MAX_PER_WINDOW = 5;
