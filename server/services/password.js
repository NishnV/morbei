import crypto from 'crypto';

/**
 * Password hashing, so that leaving Shopify does not lock every customer out.
 *
 * Today Shopify is the only thing that knows any customer's password. Ours
 * is a store with no password hashes at all: users.password has only ever
 * held the sentinels '!guest' and '!shopify', and login happens in the
 * browser against Shopify's Storefront API, so the password never reaches
 * this server at all.
 *
 * That is fine until the day the shop stops using Shopify for identity, at
 * which point every existing customer is locked out and has to be emailed a
 * reset — a mass mail that looks exactly like a phishing campaign and that
 * strands anyone whose address was mistyped. The way out is to start keeping
 * our own hashes now, so that by the time it matters most customers have one
 * already and never notice the change.
 *
 * Signup is the one place the plaintext legitimately passes through this
 * server: /signup takes it and relays it to Shopify. Hashing it on the way
 * past costs one call and nothing else.
 *
 * WHAT IS STORED IS A HASH, NEVER THE PASSWORD. There is no way back from it
 * to the password — that is the whole point, and it is why a copy of this
 * table is not a copy of everyone's credentials. Nothing in here logs, prints
 * or returns the plaintext.
 *
 * scrypt from node:crypto rather than bcrypt or argon2, because it is in the
 * standard library: no native module to compile on Railway, nothing to go
 * stale, and it is memory-hard, which is what makes a stolen table expensive
 * to attack. OWASP lists it as an acceptable choice.
 */

// Cost parameters. OWASP's floor for scrypt is N = 2^17, which costs about
// 134 MB per hash — enough that a handful of concurrent signups could exhaust
// a small Railway container. 2^16 is half that and still far beyond what a
// GPU attacker gets through cheaply.
//
// They are written into every hash, and verification reads them back out of
// the stored string rather than from these constants. Raising the cost later
// therefore does not invalidate a single existing hash: old ones keep
// verifying at their own cost, new ones are written at the new one.
const N = Number(process.env.SCRYPT_COST) || 65536;   // 2^16
const BLOCK_SIZE = 8;
const PARALLELISM = 1;
const KEY_LENGTH = 32;
const SALT_BYTES = 16;

// Node's default ceiling is 32 MB, which N = 2^16 exceeds, so the call would
// fail with ERR_CRYPTO_INVALID_SCRYPT_PARAMS without this.
const maxmemFor = (n) => 256 * n * BLOCK_SIZE;

const scrypt = (password, salt, n) => new Promise((resolve, reject) => {
    crypto.scrypt(
        password, salt, KEY_LENGTH,
        { N: n, r: BLOCK_SIZE, p: PARALLELISM, maxmem: maxmemFor(n) },
        (err, key) => (err ? reject(err) : resolve(key))
    );
});

/**
 * @param {string} plain
 * @returns {Promise<string>} `scrypt$N$r$p$salt$hash`, safe to store.
 */
export async function hashPassword(plain) {
    if (typeof plain !== 'string' || plain.length === 0) {
        throw new Error('hashPassword needs a non-empty password');
    }
    const salt = crypto.randomBytes(SALT_BYTES);
    const key = await scrypt(plain, salt, N);
    return [
        'scrypt', N, BLOCK_SIZE, PARALLELISM,
        salt.toString('base64'), key.toString('base64'),
    ].join('$');
}

/**
 * Check a password against a stored hash.
 *
 * Returns false rather than throwing for anything malformed — a row holding
 * one of the old sentinels, a null, a truncated string — because every caller
 * wants the same answer in those cases, and a throw on the login path turns a
 * bad row into a 500 instead of a refusal.
 *
 * @returns {Promise<boolean>}
 */
export async function verifyPassword(plain, stored) {
    if (typeof plain !== 'string' || typeof stored !== 'string') return false;

    const parts = stored.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

    const [, n, r, p, saltB64, keyB64] = parts;
    const cost = Number(n);
    // The parameters come out of the stored string, so a hash written under
    // different settings still verifies. Guarded anyway: these end up in an
    // allocation, and a corrupted row should not be able to ask for 16 GB.
    if (!Number.isInteger(cost) || cost < 1024 || cost > 1048576) return false;
    if (Number(r) !== BLOCK_SIZE || Number(p) !== PARALLELISM) return false;

    let expected;
    let actual;
    try {
        expected = Buffer.from(keyB64, 'base64');
        if (expected.length !== KEY_LENGTH) return false;
        actual = await scrypt(plain, Buffer.from(saltB64, 'base64'), cost);
    } catch {
        return false;
    }
    return crypto.timingSafeEqual(expected, actual);
}

/** Is this column value a real hash, or one of the legacy sentinels? */
export function isHashed(stored) {
    return typeof stored === 'string' && stored.startsWith('scrypt$');
}

/**
 * Whether a stored hash was written at a weaker cost than we now use, and so
 * should be rewritten the next time the plaintext passes through. Nothing
 * calls this yet; it exists so that raising SCRYPT_COST has an obvious
 * follow-up rather than leaving old hashes weak forever.
 */
export function needsRehash(stored) {
    if (!isHashed(stored)) return true;
    const cost = Number(stored.split('$')[1]);
    return !Number.isInteger(cost) || cost < N;
}
