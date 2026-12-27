/**
 * Who keeps customers' accounts: Shopify, or this server.
 *
 *   nothing set              Shopify. It checks passwords and gives sessions;
 *                            we keep a hash of each password as it passes.
 *   SERVER_ACCOUNTS=true     We do. Shopify is asked only about a password we
 *                            do not have or do not recognise, and is told of
 *                            every new account and password, so that unsetting
 *                            this puts everything back.
 *   + SERVER_LOGIN_CODE=true Shopify is not asked or told anything about
 *                            customers. Accounts whose password we never had
 *                            get an emailed code. There is no way back from
 *                            this: Shopify misses what happens afterwards. So
 *                            first copy what only it has: COPY FROM SHOPIFY in
 *                            the dashboard's CUSTOMERS tab (customer-copy.js).
 *
 * Sessions we gave out keep working whichever of these is set.
 */
export const addressBookEnabled = () => process.env.SERVER_ADDRESS_BOOK === 'true';

// Our sessions read the customer from our address book, so not without it.
export const accountsHere = () => process.env.SERVER_ACCOUNTS === 'true' && addressBookEnabled();

export const shopifyHasAccounts = () => !(accountsHere() && process.env.SERVER_LOGIN_CODE === 'true');

/** For /api/health/ready. */
export const signInStatus = () => {
    if (!accountsHere()) return 'shopify';
    return shopifyHasAccounts() ? 'ours, shopify kept in step' : 'ours';
};
