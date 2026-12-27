import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { getCustomerAddresses } from '../services/shopify-storefront.js';
import { notifySlackError } from '../services/slack.js';
import {
    addressBookEnabled, addressProblem, readAccount, readProfile, importAddresses,
    addAddress, updateAddress, deleteAddress, setDefaultAddress,
} from '../services/address-book.js';
import { accountsHere } from '../services/account-mode.js';

/** The signed-in customer's details and saved addresses. See services/address-book.js. */
const router = Router();

// Before the session check, so that while this is off the answer costs a
// customer nothing. `disabled` is the browser's only signal to keep using
// Shopify; any other failure means "try again", never "write it elsewhere".
router.use((_req, res, next) => (addressBookEnabled() ? next() : res.status(503).json({ disabled: true })));
router.use(authenticate);
// A guest session is given out on an email address. It must not open the
// home addresses of the account that address belongs to.
router.use((req, res, next) => (req.user.gsid ? res.status(403).json({ error: 'Please sign in first.' }) : next()));

const NOT_COPIED = { error: 'addressesNotCopied' };

const handle = (what, fn) => async (req, res) => {
    try {
        await fn(req, res);
    } catch (err) {
        console.error(`account ${what} failed:`, err.message);
        notifySlackError(`Saved addresses: ${what} failed`, err).catch(() => {});
        res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
};

/**
 * Answer a change with the whole account, so the page never shows a guess.
 * `signIn: 'ours'` tells the browser that the session it asked with is all it
 * needs, and it lets go of a Shopify one. With 428 it is told who the
 * customer is all the same: a browser with only our session cannot ask Shopify.
 */
const answer = async (req, res, status = 200) => {
    const account = await readAccount(req.user.id);
    if (!account) return res.status(428).json({ ...NOT_COPIED, account: await readProfile(req.user.id) });
    return res.status(status).json({ ...account, ...(accountsHere() ? { signIn: 'ours' } : {}) });
};

const idOf = (req) => (/^\d{1,9}$/.test(req.params.id) ? Number(req.params.id) : null);

router.get('/', handle('read', (req, res) => answer(req, res)));

/**
 * Copy this customer's addresses from Shopify, with the customer's own
 * Shopify sign-in. The token has to belong to the account asking, or one
 * customer's addresses could be put into another's book.
 */
router.post('/import', handle('copy from Shopify', async (req, res) => {
    const token = String(req.body?.customerAccessToken || '');
    if (!token) return res.status(400).json({ error: 'customerAccessToken is required' });
    if (await readAccount(req.user.id)) return answer(req, res);

    const customer = await getCustomerAddresses(token);
    if (!customer) return res.status(401).json({ error: 'Invalid or expired Shopify session' });
    if (String(customer.email).toLowerCase() !== String(req.user.email).toLowerCase()) {
        return res.status(403).json({ error: 'That sign-in belongs to another account.' });
    }
    await importAddresses(req.user.id, customer.addresses, customer.defaultId);
    return answer(req, res);
}));

// A book has to have been copied before it can be changed.
const changeOne = (what, fn, { body = false } = {}) => handle(what, async (req, res) => {
    if (!(await readAccount(req.user.id))) return res.status(428).json(NOT_COPIED);
    const problem = body && addressProblem(req.body);
    if (problem) return res.status(400).json({ error: problem });
    const id = idOf(req);
    if (!id || !(await fn(req.user.id, id, req.body))) {
        return res.status(404).json({ error: 'That address is no longer saved.' });
    }
    return answer(req, res);
});

router.post('/addresses', handle('add', async (req, res) => {
    if (!(await readAccount(req.user.id))) return res.status(428).json(NOT_COPIED);
    const problem = addressProblem(req.body);
    if (problem) return res.status(400).json({ error: problem });
    if (!(await addAddress(req.user.id, req.body))) {
        return res.status(400).json({ error: 'You have saved as many addresses as we can keep. Please delete one first.' });
    }
    return answer(req, res, 201);
}));
router.put('/addresses/:id', changeOne('edit', updateAddress, { body: true }));
router.delete('/addresses/:id', changeOne('delete', deleteAddress));
router.post('/addresses/:id/default', changeOne('set default', setDefaultAddress));

export default router;
