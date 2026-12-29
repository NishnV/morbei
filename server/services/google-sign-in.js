import jwt from 'jsonwebtoken';
import { shopifyHasAccounts } from './account-mode.js';
import { notifySlackError } from './slack.js';

/**
 * Sign in with Google.
 *
 * The browser is sent to Google and comes back to /profile with a one-time
 * code (src/lib/googleSignIn.js), which is exchanged here for who they are.
 * A whole-page trip rather than Google's own pop-up button: that one does not
 * work in Safari on iPhones without a page of ours that takes a POST.
 *
 * On when GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are both set, and only
 * once customers' accounts are kept here alone (account-mode.js): Shopify has
 * no way of knowing somebody who came in through Google. Unsetting them takes
 * the button away; the accounts stay, and get a password by emailed code.
 */
const CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const CLIENT_SECRET = (process.env.GOOGLE_CLIENT_SECRET || '').trim();

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

const configured = () => Boolean(CLIENT_ID && CLIENT_SECRET) && !shopifyHasAccounts();

/** The page Google sends people back to. Listed, to the letter, in Google's console. */
const returnPage = (origin) => `${origin}/profile`;

async function askGoogle({ code, verifier, origin }) {
    const res = await fetch(TOKEN_URL, {
        method: 'POST',
        body: new URLSearchParams({
            code, code_verifier: verifier, redirect_uri: returnPage(origin),
            client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'authorization_code',
        }),
        signal: AbortSignal.timeout(10000),
    });
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
}

/**
 * Who a one-time code belongs to, or null when it is no good: used already,
 * too old, or not from the browser that asked for it. Throws when Google
 * cannot be asked, or does not accept our keys.
 */
export async function googleProfile({ code, verifier, origin }) {
    const { ok, status, body } = await askGoogle({ code, verifier, origin });
    if (!ok) {
        if (body.error === 'invalid_grant') return null;
        // Google's names for what is wrong. Never anything about the customer.
        throw new Error(`Google answered ${status} ${body.error || ''}`.trim());
    }

    // Read without checking the signature: it came straight from Google over
    // TLS, in answer to our own request, which is what a signature would show.
    const who = jwt.decode(body.id_token || '');
    if (!who?.sub || !ISSUERS.includes(who.iss) || who.aud !== CLIENT_ID || !(who.exp * 1000 > Date.now())) {
        throw new Error('Google gave an identity that is not for this site');
    }
    const email = String(who.email || '').trim().toLowerCase();
    const verified = who.email_verified === true || who.email_verified === 'true';
    return {
        id: String(who.sub),
        email: verified ? email : '',
        firstName: String(who.given_name || '').trim().slice(0, 80),
        lastName: String(who.family_name || '').trim().slice(0, 80),
        // Whether Google runs that mailbox, so its word is proof enough that
        // it is theirs today. For any other address Google only knows that it
        // was theirs on the day they opened the Google account.
        runsMailbox: verified && (email.endsWith('@gmail.com') || Boolean(who.hd)),
    };
}

/**
 * 'on', 'off', or what is wrong. Google is asked about a code that cannot
 * exist: it checks our keys first, so the answer tells whether they are good.
 */
let checked = { at: 0, answer: null };
export async function googleStatus() {
    if (!CLIENT_ID && !CLIENT_SECRET) return 'off';
    if (!CLIENT_SECRET) return 'GOOGLE_CLIENT_SECRET is missing';
    if (!CLIENT_ID) return 'GOOGLE_CLIENT_ID is missing';
    if (shopifyHasAccounts()) return 'waiting: Shopify still has the accounts';
    const goodFor = checked.answer === 'on' ? 60 * 60 * 1000 : 60 * 1000;
    if (Date.now() - checked.at < goodFor) return checked.answer;
    let answer;
    try {
        const { body } = await askGoogle({ code: 'none', verifier: 'x'.repeat(43), origin: 'https://www.morbei.com' });
        if (body.error === 'invalid_grant') answer = 'on';
        else if (body.error === 'redirect_uri_mismatch') answer = 'the return address is not listed at Google';
        else if (['invalid_client', 'unauthorized_client', 'deleted_client', 'disabled_client'].includes(body.error)) {
            answer = 'Google refuses the keys';
        } else answer = `unclear: ${body.error || 'no answer'}`;
    } catch {
        answer = 'Google unreachable';
    }
    checked = { at: Date.now(), answer };
    return answer;
}

/** For the sign-in page: the client ID, which is public, or null for no button. */
export const googleClientId = () => (configured() && checked.answer !== 'Google refuses the keys' ? CLIENT_ID : null);

/** Run at boot, so that a wrong key is known before a customer meets it. */
export async function checkGoogle() {
    const answer = await googleStatus();
    if (answer === 'off') return;
    console.log(`Sign in with Google: ${answer}`);
    if (answer === 'Google refuses the keys') {
        notifySlackError('Sign in with Google is switched off: Google refuses our keys', new Error(answer)).catch(() => {});
    }
}
