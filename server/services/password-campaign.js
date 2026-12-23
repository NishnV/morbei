import { get, all, run } from '../db/pg.js';
import { issueSetupToken, SETUP_TOKEN_TTL_DAYS } from './password-setup.js';
import { sendPasswordSetup } from './email.js';
import { notifySlackNotice } from './slack.js';

/**
 * Ask account holders to choose a password we can keep.
 *
 * Shopify will not export its password hashes, so everyone whose password we
 * have never seen is locked out the day identity leaves Shopify. This is the
 * one email that asks them. It was a script needing a shell on the server;
 * now it runs from the dashboard, where the person responsible can see who
 * it reaches and send themselves a copy first.
 *
 * Not everyone: guests never had a password, people who have signed in or
 * registered since our login shipped are already covered, and anybody
 * holding a link that still works is not asked twice. That last rule is also
 * what makes an interrupted run safe to start again.
 */

const GAP_MS = 1500;          // a burst of password mail looks like phishing
const GIVE_UP_AFTER = 3;      // failures in a row: it is the provider, not them

// A setup link lives for days and a reset link for an hour, which is the only
// mark that tells them apart in the table they share.
const SETUP_LINK = `t.expires_at - t.sent_at > interval '1 day'`;
const WAITING = `u.password <> '!guest' AND u.password_hash IS NULL`;
const ASKED = `EXISTS (SELECT 1 FROM password_setup_tokens t
    WHERE t.email = u.email AND t.expires_at > now() AND ${SETUP_LINK})`;

let running = null;           // { total, sent, failed, error }
let last = null;

export async function campaignStatus() {
    const counts = await get(
        `SELECT count(*) FILTER (WHERE u.password <> '!guest')::int AS accounts,
                count(*) FILTER (WHERE u.password <> '!guest' AND u.password_hash IS NOT NULL)::int AS done,
                count(*) FILTER (WHERE ${WAITING} AND ${ASKED})::int AS asked,
                count(*) FILTER (WHERE ${WAITING} AND NOT ${ASKED})::int AS to_ask
           FROM users u`
    );
    return { ...counts, toAsk: counts.to_ask, linkDays: SETUP_TOKEN_TTL_DAYS, running, last };
}

async function sendOne({ email, first_name: firstName }) {
    const token = await issueSetupToken(email);
    try {
        await sendPasswordSetup({ email, firstName, token, expiresInDays: SETUP_TOKEN_TTL_DAYS });
    } catch (err) {
        // Nobody has this link, so it must not count as having been asked.
        await run('DELETE FROM password_setup_tokens WHERE email = $1 AND used_at IS NULL', [email]).catch(() => {});
        throw err;
    }
}

/** The real email, with a working link, to one address. */
export async function sendCampaignTest(email) {
    const user = await get('SELECT email, first_name FROM users WHERE email = $1', [email]);
    await sendOne(user || { email });
}

/** Start the run. `expected` is the number the person was shown and agreed to. */
export async function startCampaign(expected) {
    if (running) return { error: 'It is already sending.' };
    // Claimed before the first await, so a double press cannot start two.
    running = { total: 0, sent: 0, failed: 0 };
    try {
        const people = await all(
            `SELECT u.email, u.first_name FROM users u WHERE ${WAITING} AND NOT ${ASKED} ORDER BY u.created_at`
        );
        if (people.length === 0) { running = null; return { error: 'There is nobody left to email.' }; }
        if (people.length !== expected) {
            running = null;
            return { error: `The list has changed: it is now ${people.length}. Check the number and send again.` };
        }
        running.total = people.length;
        send(people);
        return { started: people.length };
    } catch (err) {
        running = null;
        throw err;
    }
}

async function send(people) {
    const state = running;
    let inARow = 0;
    for (const person of people) {
        try {
            await sendOne(person);
            state.sent += 1;
            inARow = 0;
        } catch (err) {
            state.failed += 1;
            inARow += 1;
            state.error = err.message;
            console.error('password campaign: one email failed:', err.message);
            if (inARow >= GIVE_UP_AFTER) { state.stopped = true; break; }
        }
        await new Promise((r) => setTimeout(r, GAP_MS));
    }
    last = { ...state, at: new Date().toISOString() };
    running = null;
    notifySlackNotice(
        `Password emails ${state.stopped ? 'stopped early' : 'finished'}: ${state.sent} of ${state.total} sent`
        + (state.failed ? `, ${state.failed} failed (${state.error})` : '')
    ).catch(() => {});
}
