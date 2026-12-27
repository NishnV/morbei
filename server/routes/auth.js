import { Router } from 'express';
import { get, run } from '../db/pg.js';
import { signToken, authenticate } from '../middleware/auth.js';
import { getCustomerByToken, createCustomerViaStorefront, createCustomerAccessToken } from '../services/shopify-storefront.js';
import { createCustomer } from '../services/shopify-admin.js';
import { notifySlackError } from '../services/slack.js';
import { domainAcceptsMail, suggestDomain } from '../services/email-domain.js';
import { hashPassword } from '../services/password.js';
import {
    emailForToken, consumeSetupToken, releaseSetupToken,
    issueResetToken, resetSendBudget,
    RESET_TOKEN_TTL_MINUTES, RESET_RESEND_SECONDS, RESET_MAX_PER_WINDOW,
} from '../services/password-setup.js';
import { setCustomerPassword, findCustomerByEmail } from '../services/shopify-admin.js';
import { sendVerificationCode, sendAccountWelcome, sendPasswordReset } from '../services/email.js';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

const router = Router();

// Exchange a Shopify customer access token for a backend JWT.
// The frontend authenticates with Shopify (login/signup/password reset all live
// there); this bridge gives it access to our own APIs (payment, orders, wishlist).
/**
 * A checkout session for someone who has not signed in.
 *
 * Paying needs a backend JWT, and until now the only way to get one was to
 * exchange a Shopify customer token — so checkout redirected anyone without
 * an account to the login page, which is where the funnel was losing people.
 *
 * The risk this has to avoid is obvious: an endpoint that mints a session for
 * any address typed into a form is an account-takeover vector. Two things
 * stop that here.
 *
 * First, an address that already belongs to a real account is refused. The
 * caller is told to sign in instead, so a guest session can never be issued
 * for someone else's existing account.
 *
 * Second, when a guest address is later claimed by a real Shopify login, that
 * login bumps token_version (see shopify-login below), which invalidates every
 * guest token ever issued for it. So the worst case — someone types a
 * stranger's unregistered address — ends the moment the real owner signs in,
 * and until then the session can only see orders that session itself placed.
 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const GUEST_PASSWORD = '!guest';

/**
 * Email verification by code.
 *
 * A customer mistyped her address at checkout. The order was paid, every
 * message about it went nowhere, and nobody knew until she wrote in on
 * Instagram. The MX check catches a domain that cannot receive mail; the
 * typo check catches a near-miss of a common one. Neither catches a valid
 * address belonging to somebody else, and only a code sent to the address
 * and typed back can.
 *
 * Verified addresses are remembered, so a returning customer does this once
 * and never again. That is what makes it bearable in front of a payment.
 *
 * The obvious danger of an unauthenticated "send mail to this address"
 * endpoint is that it is a free way to post mail to strangers, and a free
 * way to burn our sending quota. Hence the limits below, which live in
 * Postgres rather than in memory — a limit that forgets itself on every
 * deploy is not a limit — on top of the per-IP limiter in index.js.
 */
const CODE_TTL_MINUTES = 10;
const CODE_MAX_ATTEMPTS = 5;      // per code, then it is destroyed
const CODE_RESEND_SECONDS = 60;   // between sends to one address
const CODE_MAX_PER_WINDOW = 5;    // sends to one address per hour
const CODE_WINDOW_MINUTES = 60;

/**
 * Hashed, not stored plainly, and keyed to the server secret so a leaked
 * table alone is not a book of working codes.
 */
function hashCode(email, code) {
    return crypto.createHmac('sha256', process.env.JWT_SECRET)
        .update(`${email}:${code}`)
        .digest('hex');
}

/** Has this address already proved it can receive mail? */
async function isVerified(email) {
    return Boolean(await get('SELECT 1 FROM verified_emails WHERE email = $1', [email]));
}

/**
 * Proof that whoever is asking typed back a code sent to this address.
 *
 * verified_emails cannot be that proof. It is a deliverability record — it
 * says mail sent here arrives — and it is permanent and shared: once the
 * owner of an address has verified it at checkout, every later caller is
 * "verified" too. /signup used to accept it, which meant anyone who knew a
 * guest customer's email could register that address with a password of
 * their own choosing, sign in, and be handed the guest's orders, address and
 * phone number, with the ability to cancel what had not shipped.
 *
 * So an accepted code now comes back with a short-lived signed token naming
 * the address, and creating an account requires it. It is held by the
 * browser that entered the code and by nobody else.
 *
 * Signed with a key derived from JWT_SECRET rather than JWT_SECRET itself,
 * so a proof can never be presented as a session token or the reverse.
 */
const EMAIL_PROOF_TTL = '2h';
const emailProofSecret = () => `${process.env.JWT_SECRET}:email-proof`;

function signEmailProof(email) {
    return jwt.sign({ email, typ: 'email-proof' }, emailProofSecret(), { expiresIn: EMAIL_PROOF_TTL });
}

function emailProofValid(proof, email) {
    if (typeof proof !== 'string' || !proof) return false;
    try {
        const payload = jwt.verify(proof, emailProofSecret());
        return payload.typ === 'email-proof' && payload.email === email;
    } catch {
        return false; // expired, tampered with, or not a proof at all
    }
}

/**
 * Mail a fresh code to an address, within its limits.
 *
 * @returns {Promise<{status: number, body: object}>} what to answer whoever asked
 */
async function mailCode(email, { signIn = false } = {}) {
    const existing = await get('SELECT * FROM email_codes WHERE email = $1', [email]);
    if (existing) {
        const sinceSent = (Date.now() - new Date(existing.last_sent_at)) / 1000;
        if (sinceSent < CODE_RESEND_SECONDS) {
            return { status: 429, body: {
                error: `Please wait ${Math.ceil(CODE_RESEND_SECONDS - sinceSent)} seconds before asking for another code.`,
                retryAfter: Math.ceil(CODE_RESEND_SECONDS - sinceSent),
            } };
        }
        const windowAge = (Date.now() - new Date(existing.window_started_at)) / 60000;
        if (windowAge < CODE_WINDOW_MINUTES && existing.sent_count >= CODE_MAX_PER_WINDOW) {
            return { status: 429, body: {
                error: 'Too many codes requested for this address. Please try again later.',
            } };
        }
    }

    // randomInt, not Math.random: this is a credential, however short.
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const windowExpired = !existing
        || (Date.now() - new Date(existing.window_started_at)) / 60000 >= CODE_WINDOW_MINUTES;

    await run(
        `INSERT INTO email_codes (email, code_hash, expires_at)
         VALUES ($1, $2, now() + make_interval(mins => $3::int))
         ON CONFLICT (email) DO UPDATE SET
            code_hash = EXCLUDED.code_hash,
            expires_at = EXCLUDED.expires_at,
            -- A new code starts its own attempt budget; the send budget
            -- carries on, or restarts if the hour has rolled over.
            attempts = 0,
            sent_count = CASE WHEN $4 THEN 1 ELSE email_codes.sent_count + 1 END,
            window_started_at = CASE WHEN $4 THEN now() ELSE email_codes.window_started_at END,
            last_sent_at = now()`,
        [email, hashCode(email, code), CODE_TTL_MINUTES, windowExpired]
    );

    try {
        await sendVerificationCode(email, code, CODE_TTL_MINUTES, { signIn });
    } catch (err) {
        // The row is left in place: it records the attempt against the
        // limits, and the customer can ask again in a minute. Telling
        // them it worked when it did not would leave them staring at an
        // empty inbox.
        console.error(`Verification code to ${email} failed:`, err.message);
        return { status: 502, body: { error: 'We could not send the code. Please try again in a moment.' } };
    }

    return { status: 200, body: { sent: true, expiresInMinutes: CODE_TTL_MINUTES } };
}

/**
 * POST /api/auth/email/code — send a code, or explain why not.
 *
 * Answers identically whether or not the address is already known to us. It
 * would otherwise be a way to ask "does this person shop here", which is not
 * a question a stranger gets to ask about a customer.
 */
router.post('/email/code', async (req, res) => {
    try {
        const email = String(req.body?.email || '').trim().toLowerCase();
        if (!EMAIL_RE.test(email) || email.length > 254) {
            return res.status(400).json({ error: 'Please enter a valid email address.' });
        }

        // Already proved — the caller can go straight on. No mail is sent,
        // which is both the point of remembering and one fewer thing to abuse.
        //
        // Not for signup. Remembering is fine for a guest checkout, whose
        // session can only reach what it buys; an account is the whole
        // address, so it needs a code from whoever is asking now. The same
        // goes for choosing a first password at sign-in. The per-address
        // limits apply to these sends like any other.
        const forSignup = ['signup', 'signin'].includes(req.body?.purpose);
        if (!forSignup && (await isVerified(email))) return res.json({ verified: true });

        if (!(await domainAcceptsMail(email))) {
            return res.status(400).json({
                error: 'We could not find a mail server for that address — please check the spelling.',
            });
        }
        // Only after the MX check: a domain that cannot receive mail is
        // already definitively wrong, and guessing at it invents an intent
        // nobody expressed.
        const suggestion = suggestDomain(email);
        if (suggestion) {
            const local = email.slice(0, email.lastIndexOf('@'));
            return res.status(400).json({
                error: `Did you mean ${local}@${suggestion}?`,
                suggestion: `${local}@${suggestion}`,
            });
        }

        // "You just tried to sign in" goes only to accounts that are at that
        // step. Anyone can call this with any address, and to somebody who
        // did not try it would read as a scam.
        const signIn = req.body?.purpose === 'signin' && LOGIN_CODE_ENABLED && await hasNoPassword(email);
        const sent = await mailCode(email, { signIn });
        return res.status(sent.status).json(sent.body);
    } catch (err) {
        console.error('verification code error:', err);
        notifySlackError('sending a verification code failed', err).catch(() => {});
        return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
});

/** POST /api/auth/email/verify — hand the code back. */
router.post('/email/verify', async (req, res) => {
    try {
        const email = String(req.body?.email || '').trim().toLowerCase();
        const code = String(req.body?.code || '').trim();
        if (!EMAIL_RE.test(email) || !/^[0-9]{6}$/.test(code)) {
            return res.status(400).json({ error: 'Enter the six-digit code from your email.' });
        }

        // For signup the code is always checked, even for an address already
        // on record: the answer wanted is "did this caller receive the code",
        // not "has anyone ever". No proof is issued on this shortcut.
        const forSignup = ['signup', 'signin'].includes(req.body?.purpose);
        if (!forSignup && (await isVerified(email))) return res.json({ verified: true });

        const row = await get('SELECT * FROM email_codes WHERE email = $1', [email]);
        if (!row || new Date(row.expires_at) < new Date()) {
            return res.status(400).json({ error: 'That code has expired. Ask for a new one.' });
        }

        // Counted before it is checked. Counting afterwards, or only on
        // failure, lets a client that hangs up mid-request guess for free.
        const used = await get(
            `UPDATE email_codes SET attempts = attempts + 1
              WHERE email = $1 RETURNING attempts`,
            [email]
        );
        if (used.attempts > CODE_MAX_ATTEMPTS) {
            await run('DELETE FROM email_codes WHERE email = $1', [email]);
            return res.status(429).json({ error: 'Too many wrong codes. Ask for a new one.' });
        }

        const expected = Buffer.from(row.code_hash, 'hex');
        const given = Buffer.from(hashCode(email, code), 'hex');
        // Length is fixed by the hash, so the compare cannot throw; it is
        // timing-safe because a six-digit space is small enough that leaking
        // the position of the first wrong digit would genuinely matter.
        if (!crypto.timingSafeEqual(expected, given)) {
            return res.status(400).json({
                error: 'That code is not right.',
                attemptsLeft: Math.max(0, CODE_MAX_ATTEMPTS - used.attempts),
            });
        }

        await run(
            `INSERT INTO verified_emails (email) VALUES ($1)
             ON CONFLICT (email) DO NOTHING`,
            [email]
        );
        await run('DELETE FROM email_codes WHERE email = $1', [email]);
        // The proof is issued here and only here — on a code that was
        // actually checked and matched.
        return res.json({ verified: true, proof: signEmailProof(email) });
    } catch (err) {
        console.error('verification error:', err);
        return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
});

/**
 * POST /api/auth/signup — create the customer account.
 *
 * Moved off the browser, where it called Shopify's Storefront customerCreate
 * directly, for two reasons.
 *
 * Shopify sends its own "customer account welcome" on every storefront
 * account creation and there is no switch for it on a non-Plus plan, so a new
 * customer's first email from the shop was Shopify's default template
 * pointing at the myshopify domain. The Admin API takes send_email_welcome,
 * so creating the account here means ours is the only welcome sent — it goes
 * out from /shopify-login the moment the new account signs in.
 *
 * And the email check was not a check. While the mutation ran in the browser,
 * the verification step in front of it was decoration: anyone could call
 * Shopify from a console and register an address they had never proved. The
 * only route to an account now runs through here, and here it is refused.
 *
 * The password is relayed to Shopify and never stored by us. Our users table
 * holds '!shopify' in that column precisely so there is nothing to leak.
 */
router.post('/signup', async (req, res) => {
    try {
        const email = String(req.body?.email || '').trim().toLowerCase();
        const password = String(req.body?.password || '');
        const firstName = String(req.body?.firstName || '').trim().slice(0, 80);
        const lastName = String(req.body?.lastName || '').trim().slice(0, 80);
        const phone = String(req.body?.phone || '').trim().slice(0, 40);

        if (!EMAIL_RE.test(email) || email.length > 254) {
            return res.status(400).json({ error: 'Please enter a valid email address.' });
        }
        if (password.length < 8) {
            return res.status(400).json({ error: 'Please choose a password of at least 8 characters.' });
        }
        if (!firstName || !lastName) {
            return res.status(400).json({ error: 'Please enter your full name (first and last).' });
        }
        if (!(await domainAcceptsMail(email))) {
            return res.status(400).json({
                error: 'We could not find a mail server for that address — please check the spelling.',
            });
        }
        const suggestion = suggestDomain(email);
        if (suggestion) {
            const local = email.slice(0, email.lastIndexOf('@'));
            return res.status(400).json({
                error: `Did you mean ${local}@${suggestion}?`,
                suggestion: `${local}@${suggestion}`,
            });
        }
        // The enforcement, not a hint. 428 so the client shows the code box
        // rather than an error, the same answer /guest gives.
        //
        // A proof from this caller, not the shared verified_emails record —
        // see signEmailProof for why that record was never enough here.
        if (!emailProofValid(req.body?.emailProof, email)) {
            return res.status(428).json({ error: 'emailNotVerified' });
        }

        const details = {
            email, password, firstName, lastName,
            phone: phone || null,
            acceptsMarketing: req.body?.acceptsMarketing === true,
        };

        try {
            try {
                await createCustomer(details);
            } catch (err) {
                // 403 means the write_customers scope is not granted — never
                // added, or dropped by a reinstall, which has happened on this
                // store before. Falling back keeps people able to register;
                // the only thing lost is the suppression, so they get
                // Shopify's welcome as well as ours until it is restored.
                //
                // Refusing instead would turn a missing scope into "nobody can
                // open an account", which is a far worse outcome than a
                // duplicate email.
                if (err.status !== 403) throw err;
                console.error('write_customers missing — falling back to the Storefront API:', err.message);
                notifySlackError(
                    'Signups are falling back to the Storefront API: the Shopify app is missing '
                    + 'write_customers, so new customers are getting Shopify\'s welcome email too',
                    err
                ).catch(() => {});
                await createCustomerViaStorefront(details);
            }
        } catch (err) {
            // Shopify's own wording is not written for customers, so the case
            // worth distinguishing is mapped and the rest stay generic.
            if (/has already been taken|already exists|TAKEN/i.test(err.message)
                || err.shopifyCodes?.includes('TAKEN')) {
                return res.status(409).json({ error: 'accountExists' });
            }
            throw err;
        }

        // Keep our own hash of the password, for the day Shopify stops being
        // the thing that knows it.
        //
        // This is the only point in the system where a customer's password
        // passes through our server, so it is the only chance to record one
        // without asking them for it again. Nothing verifies against it yet;
        // login still goes to Shopify. It accumulates so that when identity
        // moves here, most customers already have a working password and
        // never see a reset email.
        //
        // The row may not exist: signup creates the Shopify customer, and
        // /shopify-login is what normally upserts locally. Insert it here so
        // the hash has somewhere to live, touching only the name fields and
        // the hash — the password sentinel and token_version belong to
        // /shopify-login's guest-claim logic and are left to it.
        //
        // Deliberately after Shopify succeeded and before the response, but
        // never fatal: a customer whose account exists must not be told
        // signup failed because we could not write a hash they do not yet
        // know they need.
        try {
            const hash = await hashPassword(password);
            await run(
                `INSERT INTO users (email, password, first_name, last_name, phone,
                                    password_hash, password_hash_set_at)
                 VALUES ($1, '!shopify', $2, $3, $4, $5, now())
                 ON CONFLICT (email) DO UPDATE SET
                    first_name = COALESCE(NULLIF(EXCLUDED.first_name, ''), users.first_name),
                    last_name = COALESCE(NULLIF(EXCLUDED.last_name, ''), users.last_name),
                    phone = COALESCE(NULLIF(EXCLUDED.phone, ''), users.phone),
                    password_hash = EXCLUDED.password_hash,
                    password_hash_set_at = now()`,
                [email, firstName, lastName, phone || '', hash]
            );
        } catch (hashErr) {
            // Not notifySlackError with the error object: it is constructed
            // from a password operation, and nothing from that path should be
            // able to carry a fragment of one into a chat message.
            console.error(`Could not store a password hash for a new account: ${hashErr.message}`);
        }

        // No session is issued here. The browser signs in through Shopify
        // exactly as it always has, which keeps one path to a customer token
        // instead of two, and that sign-in is what sends our welcome.
        return res.status(201).json({ created: true });
    } catch (err) {
        console.error('signup error:', err);
        notifySlackError('customer signup failed', err).catch(() => {});
        return res.status(500).json({ error: 'Could not create your account. Please try again.' });
    }
});

/**
 * "I forgot my password" — handled here instead of by Shopify.
 *
 * The flow it replaces barely worked. Shopify's customerRecover mails a link
 * into the Online Store, which this headless build does not serve, so a
 * customer only ever landed anywhere because somebody hand-edited a
 * notification template in the Shopify admin to point at /account/reset.
 * That template is an undocumented dependency, invisible in this repository,
 * and it goes away with Shopify.
 *
 * It also matters for the migration. While a reset happens at Shopify, a
 * customer can change their password somewhere we never see, which is why
 * the login path rehashes on every sign-in instead of once. Once a reset
 * comes through here, a password change is ours too, and our hash can be
 * trusted rather than merely refreshed.
 *
 * SHIPPED DARK, on its own flag rather than SERVER_LOGIN's, so this can be
 * proved and rolled back without touching sign-in. Off, it answers 503 and
 * the client falls back to Shopify's recovery exactly as before.
 *
 * ENUMERATION. The reply is identical whether or not the address has an
 * account, and identical whether or not a send was throttled — a 429 that
 * only ever follows a real account is itself the answer. The one case that
 * does answer differently is our own mail failing, which is discussed below.
 */
const SERVER_PASSWORD_RESET_ENABLED = process.env.SERVER_PASSWORD_RESET === 'true';

router.post('/password-reset/request', async (req, res) => {
    if (!SERVER_PASSWORD_RESET_ENABLED) {
        return res.status(503).json({ disabled: true });
    }

    const email = String(req.body?.email || '').trim().toLowerCase();
    // A malformed address says nothing about who has an account, so this one
    // is safe to answer honestly.
    if (!EMAIL_RE.test(email) || email.length > 254) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    try {
        // Per address, before anything expensive. Silently, because the
        // customer's first link is already valid and on its way, and because
        // a visible refusal would mark the address as one that has an
        // account. Logged so a real complaint is still diagnosable.
        const { secondsSinceLast, sentInWindow } = await resetSendBudget(email);
        const tooSoon = secondsSinceLast !== null && secondsSinceLast < RESET_RESEND_SECONDS;
        if (tooSoon || sentInWindow >= RESET_MAX_PER_WINDOW) {
            console.warn(
                `Reset link not sent — ${tooSoon ? 'asked again too soon' : 'hourly limit reached'} `
                + `for one address (${sentInWindow} in the window)`
            );
            return res.json({ sent: true });
        }

        // Shopify is still the account system, so it decides who has one.
        // An address with no customer gets no mail and the same reply: this
        // endpoint must not become a way to post mail to strangers, which is
        // what sending to anything typed into the form would make it.
        const customer = await findCustomerByEmail(email);
        if (!customer) return res.json({ sent: true });

        const token = await issueResetToken(email);
        try {
            await sendPasswordReset({
                email,
                firstName: customer.first_name || '',
                token,
                expiresInMinutes: RESET_TOKEN_TTL_MINUTES,
            });
        } catch (mailErr) {
            // Answering 502 here does reveal that the address has an account,
            // because an address without one never reaches this line. That
            // oracle only exists while our own mail is broken, it is not
            // something an attacker can bring about, and the alternative is
            // telling a customer their link is coming when it is not and
            // leaving them watching an empty inbox. Reported loudly so the
            // window is short.
            console.error(`Password reset email failed for one customer: ${mailErr.message}`);
            notifySlackError(
                'A password reset email could not be sent',
                new Error(`sendPasswordReset failed for one customer: ${mailErr.message}`)
            ).catch(() => {});
            return res.status(502).json({ error: 'We could not send that email. Please try again shortly.' });
        }

        // Bare, exactly like the throttled and no-such-customer replies
        // above. An extra field on the success case would have undone the
        // whole point of answering identically: anyone could then have
        // tested addresses against the customer list by watching for it.
        // The lifetime the customer needs to know is in the email itself.
        return res.json({ sent: true });
    } catch (err) {
        // Shopify unreachable, or the database is. 503 rather than 500 so the
        // client falls back to Shopify's own recovery instead of telling a
        // customer who has forgotten their password that they are stuck.
        console.error('server-side password reset failed, client will fall back:', err.message);
        notifySlackError('Server-side password reset failed; clients are falling back to Shopify', err)
            .catch(() => {});
        return res.status(503).json({ disabled: false, unavailable: true });
    }
});

/**
 * Write a password the customer has just chosen, once they have proved the
 * inbox is theirs. The emailed link and the sign-in code both end here.
 *
 * @returns {Promise<{status: number, body: object}>} what to answer
 */
async function savePassword(email, password) {
    // Shopify first. If it fails the customer still cannot log in, so
    // there is nothing to be gained by storing our hash and reporting
    // success — that would leave them believing a password works when it
    // does not.
    let customerId;
    try {
        customerId = await setCustomerPassword(email, password);
    } catch (err) {
        console.error(`Shopify refused a password change for a customer: ${err.message}`);
        notifySlackError(
            'A customer could not set their password — Shopify refused the change',
            new Error(`setCustomerPassword failed for one customer: ${err.message}`)
        ).catch(() => {});
        return { status: 502, body: { error: 'We could not save that password. Please try again shortly.' } };
    }
    if (!customerId) {
        console.error('password setup: no Shopify customer exists for an address in our users table');
        return { status: 409, body: { error: 'noAccount' } };
    }

    // Ours, alongside. Not fatal if it fails: the customer's password now
    // works, which is what they came to do, and a missing hash only means
    // that they are asked for a code once more after Shopify is gone.
    try {
        const hash = await hashPassword(password);
        // Upsert, not an UPDATE. A customer created in the Shopify admin
        // who has never signed in has no row here, and an UPDATE would
        // match nothing and silently drop the hash for exactly the people
        // this is for.
        await run(
            `INSERT INTO users (email, password, password_hash, password_hash_set_at)
             VALUES ($1, '!shopify', $2, now())
             ON CONFLICT (email) DO UPDATE SET
                password_hash = EXCLUDED.password_hash,
                password_hash_set_at = now(),
                password = CASE WHEN users.password = '!guest' THEN '!shopify'
                                ELSE users.password END`,
            [email, hash]
        );
    } catch (hashErr) {
        console.error(`Could not store a password hash after setup: ${hashErr.message}`);
    }
    return { status: 200, body: { ok: true } };
}

/** The page behind the reset email's link: is the link good, and the new password. */
router.post('/password-setup/check', async (req, res) => {
    try {
        const email = await emailForToken(req.body?.token);
        // The address is returned so the page can show whose account is being
        // set, which is what stops someone acting on a link forwarded to them
        // by mistake. Nothing else about the customer is exposed.
        if (!email) return res.status(410).json({ valid: false });
        return res.json({ valid: true, email });
    } catch (err) {
        console.error('password setup check failed:', err.message);
        return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
});

router.post('/password-setup/complete', async (req, res) => {
    try {
        const token = req.body?.token;
        const password = String(req.body?.password || '');
        if (password.length < 8) {
            return res.status(400).json({ error: 'Please choose a password of at least 8 characters.' });
        }

        const email = await emailForToken(token);
        if (!email) return res.status(410).json({ error: 'linkExpired' });

        // Claimed before either write, so a double submit cannot set the
        // password twice and race two Shopify writes against each other.
        if (!(await consumeSetupToken(token))) {
            return res.status(410).json({ error: 'linkExpired' });
        }

        const saved = await savePassword(email, password);
        // Hand the link back: the password was not changed, so burning their
        // one link over someone else's outage would send a customer to
        // support for no reason.
        if (saved.status !== 200) await releaseSetupToken(token).catch(() => {});
        return res.status(saved.status).json(saved.body);
    } catch (err) {
        console.error('password setup failed:', err);
        notifySlackError('password setup failed', err).catch(() => {});
        return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
});

/**
 * Keep our own hash of a password Shopify has just confirmed.
 *
 * This is the whole point of moving login here. For an existing customer
 * the sign-in form is the only moment their password is ever in our hands,
 * and Shopify answering with a token is proof it is the right one. Taking a
 * hash here fills the table as people come back on their own schedule,
 * which is the alternative to mailing every customer a reset link on
 * migration day — a mass mail indistinguishable from a phishing campaign,
 * that strands anyone whose address was mistyped.
 *
 * WHAT IS STORED IS A HASH. The plaintext is not written, logged or passed
 * anywhere else, and the catch below deliberately prints only err.message
 * rather than the error object, which was constructed from a password
 * operation.
 *
 * Rehashed on every sign-in rather than written once, because a customer who
 * resets their password through Shopify changes it somewhere we never see.
 * A hash kept from an earlier password would verify the wrong one on the day
 * this table becomes the authority, which is the one failure this whole
 * exercise exists to prevent. Verifying the stored hash first would cost the
 * same scrypt work as replacing it, so there is nothing to save.
 *
 * Bounded, because each scrypt call holds ~64 MB (see SCRYPT_COST) and a
 * burst of sign-ins could otherwise exhaust a small Railway container.
 * Over the limit the capture is simply skipped: it is opportunistic, and the
 * customer's next sign-in picks it up.
 */
const HASH_CAPTURE_LIMIT = Number(process.env.HASH_CAPTURE_LIMIT) || 2;
let hashCapturesInFlight = 0;

async function captureLoginPassword(email, password) {
    if (hashCapturesInFlight >= HASH_CAPTURE_LIMIT) return;
    hashCapturesInFlight += 1;
    try {
        const hash = await hashPassword(password);
        // The row usually exists — /shopify-login upserts it — but not for a
        // customer created in the Shopify admin who has never signed in, so
        // insert it here if needed.
        //
        // password and token_version are deliberately untouched on conflict.
        // They belong to /shopify-login's guest-claim logic: a row still
        // marked '!guest' has to stay that way until the exchange that
        // follows this login sees it and invalidates the guest tokens.
        await run(
            `INSERT INTO users (email, password, password_hash, password_hash_set_at)
             VALUES ($1, '!shopify', $2, now())
             ON CONFLICT (email) DO UPDATE SET
                password_hash = EXCLUDED.password_hash,
                password_hash_set_at = now()`,
            [email, hash]
        );
    } catch (err) {
        console.error(`Could not store a password hash after login: ${err.message}`);
    } finally {
        hashCapturesInFlight -= 1;
    }
}

/**
 * Sign in, through our server instead of the browser.
 *
 * Login has always gone straight from the browser to Shopify's Storefront
 * API, which means the password never reaches us — and that is the single
 * reason this store has no password hashes of its own and would lock every
 * customer out the day it stops using Shopify for identity. Routing it
 * through here is what fixes that: every successful sign-in now leaves a
 * hash behind (see captureLoginPassword), so the table fills itself as
 * customers come back, with no reset mail to anyone.
 *
 * SHIPPED DARK. Off unless SERVER_LOGIN is "true", so deploying this
 * changes nothing until someone decides otherwise, and turning it off again
 * is one Railway variable rather than a frontend deploy.
 *
 * The client falls back to calling Shopify directly whenever this endpoint
 * says it is disabled or cannot be reached. That is deliberate: it keeps
 * login working if this server is down, which is the one thing moving the
 * path would otherwise have made worse. 503 is the signal to fall back;
 * 401 is a real answer about a real password and must not be retried, or a
 * customer who mistyped would have it checked twice and read Shopify's
 * error either way.
 */
const SERVER_LOGIN_ENABLED = process.env.SERVER_LOGIN === 'true';

/**
 * Signing in to an account whose password we have never seen.
 *
 * Shopify will not hand over its passwords. While it checks them that costs
 * nothing: whoever signs in is remembered here (captureLoginPassword) and
 * notices nothing. Whoever has not come back by the day Shopify is left has
 * an account that no password opens. Rather than writing to them out of the
 * blue, which reads as a scam, we wait until they try: the refused sign-in
 * sends a code to their inbox, and the code lets them choose a password.
 *
 * What they typed is never accepted for having been typed. There is nothing
 * to check it against, so only the code says whose account this is.
 *
 * An address we do not know gets the same refusal as a wrong password. Only
 * the few accounts still without a password answer differently, and they
 * have to, or the customer would not know to look for the code.
 *
 * SHIPPED DARK: SERVER_LOGIN_CODE=true on Railway turns it on, together with
 * leaving Shopify and not before. Until then a refusal from Shopify is
 * a wrong password and should say so.
 */
const LOGIN_CODE_ENABLED = process.env.SERVER_LOGIN_CODE === 'true';

/** An account, not a guest's address, with no password kept here. */
const hasNoPassword = async (email) => Boolean(await get(
    'SELECT 1 FROM users WHERE email = $1 AND password <> $2 AND password_hash IS NULL', [email, GUEST_PASSWORD]
));

router.post('/login', async (req, res) => {
    if (!SERVER_LOGIN_ENABLED) {
        return res.status(503).json({ disabled: true });
    }
    try {
        const email = String(req.body?.email || '').trim().toLowerCase();
        const password = String(req.body?.password || '');
        if (!email || !password) {
            return res.status(400).json({ error: 'Enter your email and password.' });
        }

        const { token, errors } = await createCustomerAccessToken(email, password);

        if (!token && LOGIN_CODE_ENABLED && await hasNoPassword(email)) {
            const sent = await mailCode(email, { signIn: true });
            if (sent.status === 502) return res.status(502).json(sent.body);
            // 428, as /signup and /guest answer: a step is missing. Over the
            // limits it is the same step, because a code sent a moment ago
            // still works.
            return res.status(428).json({
                error: 'We have updated our sign-in. Please enter the code we emailed you, then choose a password.',
                codeNeeded: true,
                ...(sent.status === 200 ? {} : { notSent: sent.body.error }),
            });
        }

        // Shopify's own wording, passed through. The customer should read
        // exactly what they read before this moved.
        if (!token) {
            return res.status(401).json({
                error: errors.map((e) => e.message).join('; ') || 'Incorrect email or password.',
                codes: errors.map((e) => e.code).filter(Boolean),
            });
        }

        res.json({ accessToken: token.accessToken, expiresAt: token.expiresAt });

        // After the response on purpose: hashing takes ~100 ms, and the
        // customer should not wait for a write that is for our benefit, not
        // theirs. Not awaited, and it swallows its own errors, so nothing
        // here can turn a good sign-in into a failed one.
        captureLoginPassword(email, password).catch((hashErr) => {
            console.error(`Password hash capture rejected unexpectedly: ${hashErr.message}`);
        });
        return;
    } catch (err) {
        // Shopify unreachable, or answering in a shape we do not understand.
        // 503 rather than 500 so the client falls back and signs the customer
        // in the old way instead of showing them a failure we caused.
        console.error('server-side login failed, client will fall back:', err.message);
        notifySlackError('Server-side login failed; clients are falling back to Shopify', err)
            .catch(() => {});
        return res.status(503).json({ disabled: false, unavailable: true });
    }
});

/**
 * POST /api/auth/login/password — the first password of an account that has
 * none here, from whoever has just entered the code (see /email/verify).
 *
 * Once it is set the account is no longer without one, so the same proof
 * cannot be used to change it: that is what a reset link is for.
 */
router.post('/login/password', async (req, res) => {
    if (!LOGIN_CODE_ENABLED) return res.status(503).json({ disabled: true });
    try {
        const email = String(req.body?.email || '').trim().toLowerCase();
        const password = String(req.body?.password || '');
        if (password.length < 8) {
            return res.status(400).json({ error: 'Please choose a password of at least 8 characters.' });
        }
        // First, so that nothing about an address is said to anyone who has
        // not proved it is theirs.
        if (!emailProofValid(req.body?.emailProof, email)) {
            return res.status(428).json({ error: 'emailNotVerified' });
        }
        if (!(await hasNoPassword(email))) {
            return res.status(409).json({ error: 'This account already has a password. Please sign in with it.' });
        }
        const saved = await savePassword(email, password);
        return res.status(saved.status).json(saved.body);
    } catch (err) {
        console.error('first password failed:', err.message);
        notifySlackError('Choosing a password at sign-in failed', err).catch(() => {});
        return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
});

router.post('/guest', async (req, res) => {
    try {
        const email = String(req.body?.email || '').trim().toLowerCase();
        if (!EMAIL_RE.test(email) || email.length > 254) {
            return res.status(400).json({ error: 'A valid email is required' });
        }
        // Shape is not deliverability. An order once arrived addressed to a
        // mistyped "@ail.com", which publishes no MX record, so every message
        // for it — confirmation, shipping, tracking — went nowhere and nobody
        // knew until the customer wrote in on Instagram. A guest has no other
        // way to hear from us, so this is the last chance to catch it.
        if (!(await domainAcceptsMail(email))) {
            return res.status(400).json({
                error: 'We could not find a mail server for that address — please check the spelling.',
            });
        }
        // And the address has to have proved itself. A domain that can
        // receive mail says nothing about whether this particular mailbox
        // exists or belongs to the person typing it, which is how an order
        // was once paid for and then addressed into the void. 428, not 400:
        // nothing is wrong with the request, a step is simply missing, and
        // the client uses that to put the code box on screen rather than
        // showing an error.
        if (!(await isVerified(email))) {
            return res.status(428).json({ error: 'emailNotVerified' });
        }
        const firstName = String(req.body?.firstName || '').trim().slice(0, 80);
        const lastName = String(req.body?.lastName || '').trim().slice(0, 80);
        const phone = String(req.body?.phone || '').trim().slice(0, 40);

        const existing = await get('SELECT password FROM users WHERE email = $1', [email]);
        if (existing && existing.password !== GUEST_PASSWORD) {
            // 409, not 401: nothing is wrong with the request, the address just
            // belongs to someone. The client turns this into "you have an
            // account — sign in" rather than an error.
            return res.status(409).json({ error: 'accountExists' });
        }

        // Same upsert shape as shopify-login, for the same reason: two tabs
        // finishing checkout at once must not race on the email unique index.
        const user = await get(
            `INSERT INTO users (email, password, first_name, last_name, phone)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (email) DO UPDATE SET
                first_name = COALESCE(NULLIF(EXCLUDED.first_name, ''), users.first_name),
                last_name = COALESCE(NULLIF(EXCLUDED.last_name, ''), users.last_name),
                phone = COALESCE(NULLIF(EXCLUDED.phone, ''), users.phone)
             RETURNING *`,
            [email, GUEST_PASSWORD, firstName, lastName, phone]
        );

        // Scoped to this session, not to the address. Nobody proved they own
        // the email, so the token must only reach orders placed while holding
        // it — see signToken and the order routes. Previously this returned a
        // full session for whatever row the email resolved to, which handed
        // anyone who knew a past guest customer's address their order history,
        // their shipping details, and the ability to cancel and refund.
        const guestSessionId = crypto.randomUUID();
        const token = signToken(user.id, user.email, user.token_version, guestSessionId);
        res.json({ token, user: { id: user.id, email: user.email, firstName, lastName, guest: true } });
    } catch (err) {
        console.error('guest session error:', err);
        notifySlackError('guest checkout session failed', err).catch(() => {});
        res.status(500).json({ error: 'Could not start checkout. Please try again.' });
    }
});

router.post('/shopify-login', async (req, res) => {
    try {
        const { customerAccessToken } = req.body;
        if (!customerAccessToken) {
            return res.status(400).json({ error: 'customerAccessToken is required' });
        }

        const customer = await getCustomerByToken(customerAccessToken);
        if (!customer?.email) {
            return res.status(401).json({ error: 'Invalid or expired Shopify session' });
        }

        // Upsert keyed by email — atomic, so two concurrent exchanges for the
        // same brand-new account (e.g. signup + an immediate checkout retry)
        // can't race a select-then-insert and collide on the email unique constraint.
        const user = await get(
            `INSERT INTO users (email, password, first_name, last_name, phone)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (email) DO UPDATE SET
                first_name = COALESCE(NULLIF(EXCLUDED.first_name, ''), users.first_name),
                last_name = COALESCE(NULLIF(EXCLUDED.last_name, ''), users.last_name),
                phone = COALESCE(NULLIF(EXCLUDED.phone, ''), users.phone),
                -- Claiming a row that was only ever a guest: take ownership of
                -- it and invalidate every guest token issued against it. The
                -- token signed below carries the bumped version, so this
                -- session stays valid and only the older ones die.
                password = CASE WHEN users.password = '!guest' THEN '!shopify' ELSE users.password END,
                token_version = CASE WHEN users.password = '!guest'
                                     THEN users.token_version + 1
                                     ELSE users.token_version END
             RETURNING *`,
            [customer.email, '!shopify', customer.firstName || '', customer.lastName || '', customer.phone || '']
        );

        // Our own welcome, for an account we have not welcomed before.
        //
        // Here rather than on the client because this endpoint has already
        // validated a real Shopify customer token: the browser cannot ask for
        // a welcome email to an address it does not own, which an endpoint
        // the client called directly would allow.
        //
        // The UPDATE is the claim. Two tabs finishing signup together both
        // reach this line, and only the one that flips the column sends —
        // the same shape as every other send-once in this codebase.
        const claimed = await run(
            `UPDATE users SET welcomed_at = now() WHERE id = $1 AND welcomed_at IS NULL`,
            [user.id]
        );
        if (claimed.rowCount > 0) {
            // Not awaited: a mail failure must not turn a successful login
            // into an error. The column stays set either way — a welcome is
            // not worth retrying into a possible duplicate.
            sendAccountWelcome({ email: user.email, firstName: customer.firstName })
                .catch((err) => console.error(`Welcome email to ${user.email} failed:`, err.message));
        }

        const token = signToken(user.id, user.email, user.token_version);
        res.json({
            token,
            user: { id: user.id, email: user.email, firstName: customer.firstName, lastName: customer.lastName },
        });
    } catch (err) {
        console.error('shopify-login error:', err);
        notifySlackError('shopify-login failed', err).catch(() => {});
        res.status(500).json({ error: 'Login failed. Please try again.' });
    }
});

// Revoke every backend token issued to the caller.
// Clearing localStorage on the client does nothing to a bearer token that was
// already copied elsewhere — bumping token_version is what actually ends the
// session. Idempotent and safe to call with an already-expired token.
router.post('/logout', authenticate, async (req, res) => {
    try {
        await run('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [req.user.id]);
        res.json({ success: true });
    } catch (err) {
        console.error('logout error:', err);
        notifySlackError('logout failed', err).catch(() => {});
        res.status(500).json({ error: 'Could not sign out. Please try again.' });
    }
});

export default router;
