/**
 * Email every account holder a link to set a password.
 *
 * Why this exists: Shopify will not export its password hashes, so when
 * identity moves off Shopify every existing customer is locked out. New
 * signups are covered — /signup hashes the password on its way past — but
 * the people who already have accounts can only be covered by asking them
 * once, deliberately. This is that ask.
 *
 * DRY RUN BY DEFAULT. Nothing is sent, no token is minted, and the script
 * prints exactly who would be written to and how many. Sending requires
 * --send, typed on purpose:
 *
 *   railway run node server/scripts/send-password-setup.mjs            # dry run
 *   railway run node server/scripts/send-password-setup.mjs --send
 *   railway run node server/scripts/send-password-setup.mjs --send --only you@example.com
 *
 * --only sends to one address and is the right way to see the real email in
 * a real inbox before anyone else gets it. Do that first.
 *
 * Safe to re-run. Anyone who already has a hash is skipped, so a second pass
 * reaches only the people who have not acted yet. Re-sending to someone who
 * has an unused link invalidates the old one rather than leaving two live.
 */
import { all, get } from '../db/pg.js';
import { issueSetupToken, SETUP_TOKEN_TTL_DAYS } from '../services/password-setup.js';
import { sendPasswordSetup } from '../services/email.js';

const args = process.argv.slice(2);
const SEND = args.includes('--send');
const only = (() => {
    const i = args.indexOf('--only');
    return i === -1 ? null : String(args[i + 1] || '').trim().toLowerCase();
})();

// Pace: one every 1.5s. Resend's limit is far higher, but a burst of
// identical password mails from a domain that has never sent one is exactly
// the shape spam filters act on, and the reputation this would cost is not
// worth the eleven minutes it saves.
const GAP_MS = 1500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SITE_URL = (process.env.SITE_URL || process.env.CLIENT_URL || '').replace(/\/$/, '');
if (!SITE_URL) {
    console.error('SITE_URL (or CLIENT_URL) must be set — the link in the email is built from it.');
    process.exit(1);
}

// Account holders who do not already have one of our hashes.
//
// password <> '!guest' is what distinguishes an account from a guest row:
// a guest never chose a password and has nothing to migrate. password_hash
// IS NULL skips anyone already covered, which is what makes this re-runnable.
const recipients = await all(
    `SELECT email, first_name, password, password_hash IS NOT NULL AS has_hash
       FROM users
      WHERE password <> '!guest'
        AND password_hash IS NULL
        AND email IS NOT NULL
      ORDER BY created_at`
);

const targets = only ? recipients.filter((r) => r.email.toLowerCase() === only) : recipients;

const totals = await get(
    `SELECT count(*)::int AS users,
            count(*) FILTER (WHERE password <> '!guest')::int AS accounts,
            count(*) FILTER (WHERE password = '!guest')::int AS guests,
            count(password_hash)::int AS already_hashed
       FROM users`
);

console.log('MORBEI — set-a-password campaign');
console.log('─'.repeat(60));
console.log(`  users in the table      : ${totals.users}`);
console.log(`  of which account holders: ${totals.accounts}`);
console.log(`  of which guests         : ${totals.guests}   (not contacted — never had a password)`);
console.log(`  already have our hash   : ${totals.already_hashed}   (skipped)`);
console.log(`  would be emailed now    : ${targets.length}`);
console.log(`  link valid for          : ${SETUP_TOKEN_TTL_DAYS} days`);
console.log(`  site                    : ${SITE_URL}`);
if (only) console.log(`  --only                  : ${only}`);
console.log('─'.repeat(60));

if (targets.length === 0) {
    console.log('Nobody to email. Done.');
    process.exit(0);
}

if (!SEND) {
    console.log('\nDRY RUN — nothing sent, no tokens minted. Recipients:\n');
    targets.forEach((r, i) => console.log(`  ${String(i + 1).padStart(3)}. ${r.email}`));
    console.log('\nRe-run with --send to actually email them.');
    console.log('Send to yourself first:  --send --only <your address>');
    process.exit(0);
}

console.log(`\nSENDING to ${targets.length} ${targets.length === 1 ? 'person' : 'people'}…\n`);

let sent = 0;
const failed = [];
for (const r of targets) {
    try {
        const token = await issueSetupToken(r.email);
        await sendPasswordSetup({
            email: r.email,
            firstName: r.first_name,
            link: `${SITE_URL}/set-password?t=${token}`,
            expiresInDays: SETUP_TOKEN_TTL_DAYS,
        });
        sent += 1;
        console.log(`  sent    ${r.email}`);
    } catch (err) {
        // Keep going. One bad address must not strand everyone after it in
        // the list, and the failures are printed together at the end so they
        // can be dealt with as a group.
        failed.push({ email: r.email, reason: err.message });
        console.error(`  FAILED  ${r.email} — ${err.message}`);
    }
    await sleep(GAP_MS);
}

console.log('─'.repeat(60));
console.log(`sent: ${sent}   failed: ${failed.length}`);
if (failed.length) {
    console.log('\nFailures, to chase by hand:');
    failed.forEach((f) => console.log(`  ${f.email} — ${f.reason}`));
}
console.log('\nWatch Resend for bounces: an address that bounces here is one that');
console.log('will also miss order and delivery mail, and is worth correcting now.');
process.exit(failed.length ? 1 : 0);
