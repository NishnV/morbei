/**
 * AuthContext — who is signed in, and what they can do about it.
 *
 * A customer has one of two sessions, and the server decides which one a
 * sign-in gives (server/services/account-mode.js):
 *
 *   ours      our own token alone (lib/api.js). Everything about the customer
 *             comes from our server.
 *   Shopify's a Shopify token, exchanged for one of ours as well. The customer
 *             is read from Shopify, and the addresses from our server.
 *
 * A browser holding a Shopify session changes to ours by itself, on the first
 * visit after the server takes over. So "ours" is simply: our token belongs to
 * an account, and there is no Shopify token.
 */

import React, { createContext, useState, useEffect, useCallback, useRef } from 'react';
import { shopifyFetch, shopifyOff } from '../lib/shopify';
import {
  authAPI, accountAPI, setToken as setBackendToken, clearToken as clearBackendToken,
  backendSession, hasOwnSession, SIGNED_OUT_EVENT,
} from '../lib/api';
import {
  CUSTOMER_ACCESS_TOKEN_CREATE_MUTATION,
  CUSTOMER_ACCESS_TOKEN_DELETE_MUTATION,
  CUSTOMER_ACCESS_TOKEN_RENEW_MUTATION,
  CUSTOMER_RECOVER_MUTATION,
  CUSTOMER_RESET_BY_URL_MUTATION,
  CUSTOMER_QUERY,
  CUSTOMER_ADDRESS_CREATE_MUTATION,
  CUSTOMER_ADDRESS_UPDATE_MUTATION,
  CUSTOMER_ADDRESS_DELETE_MUTATION,
  CUSTOMER_DEFAULT_ADDRESS_UPDATE_MUTATION,
} from '../graphql/customer';
import { flattenEdges } from '../utils/normalizeProduct';
import { addressKey, readAddressBook, bookBelongingTo, withBook, customerFrom } from '../lib/addressBook';

export const AuthContext = createContext(null);

const TOKEN_KEY = 'morbei_customer_token';
const TOKEN_EXPIRY_KEY = 'morbei_customer_token_expiry';

// Checkout state to drop on sign-out. Includes the key an older build used, so
// a blob written before the ownership fix cannot outlive this deploy.
// The email proof (see lib/api.js) goes with it: it belongs to whoever was
// using this tab, and that person has just left.
const CHECKOUT_SESSION_KEYS = ['morbei_checkout_form', 'morbei_checkout_delivery', 'morbei_email_proof'];

/**
 * Whether the stored backend token needs replacing by an account session.
 *
 * Absent, obviously. But also when it is a guest token: a guest who then
 * signed in kept their guest session, because every exchange was guarded on
 * the token being absent — so their order history showed only what that one
 * guest checkout had placed, not the account's.
 */
function needsAccountSession() {
  const current = backendSession();
  return !current || current.guest || current.expired;
}

// Renew a Shopify customer session only inside this window before it lapses.
const RENEW_BEFORE_EXPIRY_MS = 3 * 24 * 60 * 60 * 1000; // 3 days

// Our own session is renewed at most once a day, on a visit.
const RENEW_OWN_AFTER_MS = 24 * 60 * 60 * 1000;

function renewOwnSession() {
  const session = backendSession();
  if (!session || Date.now() - session.issuedAt < RENEW_OWN_AFTER_MS) return;
  authAPI.renew()
    // Not if they have signed out, or in as somebody else, in the meantime.
    .then(({ token }) => { if (backendSession()?.issuedAt === session.issuedAt) setBackendToken(token); })
    .catch(() => {}); // the present one is still good; the next visit asks again
}

// How long to wait between tries at reading a customer whose session is good
// but whose server is not answering. They are not signed out for that.
const READ_AGAIN_MS = [1500, 4000, 10000, 30000];

/**
 * Shopify saves every order's shipping address into the customer's address
 * book, so repeat orders to a saved address accumulate duplicate entries.
 * The match key is only name + street + zip + country — enough that truly
 * different addresses still show separately. The default address's entry is
 * preferred so the DEFAULT badge and set-default actions keep working.
 *
 * city is deliberately excluded from the key: checkout now collects it
 * properly, but addresses created before that fix carry the state name in the
 * city field, and phone formatting still varies (+91 prefix or not), so
 * including either would stop old and new copies of the same address matching.
 */
function dedupeAddresses(addresses, defaultAddress) {
  const seen = new Map();
  for (const addr of addresses) {
    const key = addressKey(addr);
    if (!seen.has(key) || addr.id === defaultAddress?.id) seen.set(key, addr);
  }
  return [...seen.values()];
}

/**
 * Normalize a raw Shopify customer into a clean shape.
 */
function normalizeCustomer(customer) {
  if (!customer) return null;

  // An address id ends in a token that is different every time Shopify writes
  // it, so the default is found by the part before it. It is then the list's
  // own entry, and the page can compare the two by id.
  const bareId = (addr) => String(addr?.id || '').split('?')[0];
  const listed = flattenEdges(customer.addresses);
  const defaultAddress = customer.defaultAddress
    && (listed.find((a) => bareId(a) === bareId(customer.defaultAddress)) || customer.defaultAddress);
  const addresses = dedupeAddresses(listed, defaultAddress);
  const orders = flattenEdges(customer.orders).map((order) => ({
    ...order,
    lineItems: flattenEdges(order.lineItems),
    successfulFulfillments: order.successfulFulfillments || [],
  }));

  return {
    id: customer.id,
    firstName: customer.firstName || '',
    lastName: customer.lastName || '',
    email: customer.email || '',
    phone: customer.phone || '',
    acceptsMarketing: customer.acceptsMarketing || false,
    createdAt: customer.createdAt,
    defaultAddress: defaultAddress || null,
    addresses,
    orders,
  };
}

/**
 * One change to Shopify's address book. `change` is add, update, remove or
 * makeDefault; `id` is Shopify's own.
 */
const SHOPIFY_CHANGES = {
  add: [CUSTOMER_ADDRESS_CREATE_MUTATION, 'customerAddressCreate'],
  update: [CUSTOMER_ADDRESS_UPDATE_MUTATION, 'customerAddressUpdate'],
  remove: [CUSTOMER_ADDRESS_DELETE_MUTATION, 'customerAddressDelete'],
  makeDefault: [CUSTOMER_DEFAULT_ADDRESS_UPDATE_MUTATION, 'customerDefaultAddressUpdate'],
};

async function changeInShopify(change, customerAccessToken, { id, address }) {
  const [query, field] = SHOPIFY_CHANGES[change];
  const data = await shopifyFetch({
    query,
    variables: {
      customerAccessToken,
      ...(id ? { [change === 'makeDefault' ? 'addressId' : 'id']: id } : {}),
      ...(address ? { address } : {}),
    },
  });
  const errors = data[field].customerUserErrors;
  if (errors && errors.length > 0) throw new Error(errors.map((e) => e.message).join('; '));
}

/**
 * Repeat in Shopify a change already saved on our server, so its copy stays
 * good enough to go back to. Entries are found by what they say, because the
 * two books number them differently, and Shopify keeps one address many times.
 */
async function repeatInShopify(change, customerAccessToken, { before, address }) {
  const data = await shopifyFetch({ query: CUSTOMER_QUERY, variables: { customerAccessToken } });
  const same = (addr) => flattenEdges(data.customer?.addresses).filter((a) => addressKey(a) === addressKey(addr));
  const [first, ...copies] = same(before || address);
  const send = (what, args) => changeInShopify(what, customerAccessToken, args);

  if (change === 'makeDefault') {
    if (first) await send('makeDefault', { id: first.id });
    return;
  }
  if (change !== 'remove') await send(first ? 'update' : 'add', { id: first?.id, address });
  else if (first) await send('remove', { id: first.id });
  if (change !== 'add') for (const copy of copies) await send('remove', { id: copy.id });
}

export function AuthProvider({ children }) {
  const [customer, setCustomer] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const tokenRef = useRef(localStorage.getItem(TOKEN_KEY));
  const hasCustomer = useRef(false);
  useEffect(() => { hasCustomer.current = Boolean(customer); }, [customer]);

  /**
   * Store access token and expiry in localStorage.
   */
  const saveToken = useCallback((accessToken, expiresAt) => {
    localStorage.setItem(TOKEN_KEY, accessToken);
    localStorage.setItem(TOKEN_EXPIRY_KEY, expiresAt);
    tokenRef.current = accessToken;

    // Exchange the Shopify token for a backend JWT (needed for checkout,
    // orders and wishlist APIs). Non-blocking — Shopify auth is the source of truth.
    // Skip when one already exists: logout clears it, so a fresh login always
    // re-exchanges, but routine token renewals on page load don't spam the API.
    if (needsAccountSession()) {
      // Drop a guest token now rather than when the exchange lands, so no
      // request in between is answered with the guest's narrower view.
      clearBackendToken();
      authAPI
        .shopifyLogin(accessToken)
        .then((data) => setBackendToken(data.token))
        .catch((err) => console.error('Backend session exchange failed:', err.message));
    }
  }, []);

  /** Let go of the Shopify session: ours is enough from here on. */
  const dropShopifySession = useCallback(() => {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(TOKEN_EXPIRY_KEY);
    tokenRef.current = null;
  }, []);

  /**
   * Drop the Shopify session, and by default the backend one with it.
   *
   * `keepBackend` exists for one case: a visitor with no Shopify token at all.
   * That is what a guest looks like, and a guest's backend token is their only
   * session — wiping it on every mount meant their just-placed order vanished
   * from /order-details on a reload, and they lost the ability to cancel it,
   * while the server-side copy stayed valid for a week regardless.
   */
  const clearAuth = useCallback(({ keepBackend = false, keepCheckout = false } = {}) => {
    dropShopifySession();
    if (!keepBackend) clearBackendToken();
    // Signing out must take the in-progress checkout with it. It holds the
    // customer's name, phone number and home address, and sessionStorage
    // outlives a sign-out — so on a shared device the next person to sign in
    // was shown the previous one's details. Checkout also scopes the saved
    // form to its owner, but the data should not linger here at all.
    //
    // `keepCheckout` is for the one caller that is not a sign-out: a page
    // load by someone who was never signed in. Clearing there wiped a guest's
    // typed address on every refresh.
    if (!keepCheckout) {
      CHECKOUT_SESSION_KEYS.forEach((key) => {
        try { sessionStorage.removeItem(key); } catch { /* blocked — non-critical */ }
      });
    }
    setCustomer(null);
  }, [dropShopifySession]);

  // The server has ended the session. What they were typing at checkout is
  // kept: they are the same person, and are about to sign in again.
  useEffect(() => {
    const onSignedOut = () => clearAuth({ keepCheckout: true });
    window.addEventListener(SIGNED_OUT_EVENT, onSignedOut);
    return () => window.removeEventListener(SIGNED_OUT_EVENT, onSignedOut);
  }, [clearAuth]);

  /**
   * Check if the stored token is expired.
   */
  const isTokenExpired = useCallback(() => {
    const expiry = localStorage.getItem(TOKEN_EXPIRY_KEY);
    if (!expiry) return true;
    return new Date(expiry) <= new Date();
  }, []);

  /**
   * Whether the session is close enough to expiry to be worth renewing.
   * Shopify issues customer tokens with a long life, so renewing on every page
   * load bought nothing and cost a blocking round-trip each time.
   */
  const needsRenewal = useCallback(() => {
    const expiry = localStorage.getItem(TOKEN_EXPIRY_KEY);
    if (!expiry) return true;
    return new Date(expiry).getTime() - Date.now() < RENEW_BEFORE_EXPIRY_MS;
  }, []);

  /**
   * Read the customer again, with whichever session there is. Null when
   * there is none, and throws when there is no answer.
   */
  const fetchCustomer = useCallback(async function read() {
    const token = tokenRef.current;
    if (!token) {
      if (!hasOwnSession()) return null;
      const book = await readAddressBook(null);
      if (book.state === 'ours' || book.state === 'notCopied') return customerFrom(book);
      if (!hasOwnSession()) return null; // the server has just ended it
      throw new Error('We could not reach your account just now.');
    }

    const [shopify, book] = await Promise.all([
      shopifyFetch({ query: CUSTOMER_QUERY, variables: { customerAccessToken: token } })
        .then((data) => ({ customer: normalizeCustomer(data.customer) }), (error) => ({ error })),
      readAddressBook(token),
    ]);
    // Signed out, in as somebody else, or changed over to our session by
    // another read, while this was being asked.
    if (tokenRef.current !== token) return read();

    if (shopify.error) {
      // No matter, once our server is the one that knows.
      if (book.signIn !== 'ours') throw shopify.error;
      dropShopifySession();
      return customerFrom(book);
    }
    const cust = shopify.customer;
    if (!cust) return null;
    const mine = await bookBelongingTo(cust.email, book, token);
    if (mine.signIn !== 'ours') return withBook(cust, mine);
    dropShopifySession();
    return customerFrom(mine);
  }, [dropShopifySession]);

  /**
   * Bootstrap: load customer on mount if token exists and is valid.
   */
  useEffect(() => {
    let gone = false;

    async function readOwnCustomer() {
      renewOwnSession();
      for (const wait of [...READ_AGAIN_MS, null]) {
        try {
          const cust = await fetchCustomer();
          if (!gone && cust) setCustomer(cust);
          return;
        } catch {
          if (!gone) setLoading(false); // the shop need not wait for it
        }
        if (wait === null) return;
        await new Promise((resolve) => { setTimeout(resolve, wait); });
        // Signed out, or in, meanwhile: whoever did that has set the customer.
        if (gone || !hasOwnSession() || tokenRef.current || hasCustomer.current) return;
      }
    }

    async function initAuth() {
      // Nobody is left to answer for a Shopify session. Our own, if there is
      // one beside it, is enough; if not, they sign in again.
      if (shopifyOff()) dropShopifySession();
      const token = localStorage.getItem(TOKEN_KEY);
      if (!token && hasOwnSession()) {
        await readOwnCustomer();
        if (!gone) setLoading(false);
        return;
      }
      if (!token) {
        // A guest's session is issued separately, at checkout, and is all a
        // guest has. An account's that has lapsed is of no use to anyone.
        clearAuth({ keepBackend: Boolean(backendSession()?.guest), keepCheckout: true });
        setLoading(false);
        return;
      }
      if (isTokenExpired()) {
        // A lapsed Shopify session does take its backend token with it: that
        // one is bound to the account, not to a guest checkout.
        clearAuth();
        setLoading(false);
        return;
      }

      try {
        // Renew only when the session is actually close to expiring. This ran
        // on every single page load, spending a Storefront round-trip before
        // the customer query could even start — for a token with three weeks
        // of life left.
        let renewed = null;
        if (needsRenewal()) {
          const renewData = await shopifyFetch({
            query: CUSTOMER_ACCESS_TOKEN_RENEW_MUTATION,
            variables: { customerAccessToken: token },
          }).catch(() => null); // what they have still works, and may be about to change to ours
          renewed = renewData?.customerAccessTokenRenew?.customerAccessToken;
        }

        if (renewed) {
          saveToken(renewed.accessToken, renewed.expiresAt);
        } else if (needsAccountSession()) {
          // Session still valid but not renewed — make sure the backend JWT
          // exists, and that it is the account's rather than a guest's.
          clearBackendToken();
          authAPI
            .shopifyLogin(token)
            .then((data) => setBackendToken(data.token))
            .catch(() => {});
        }

        const cust = await fetchCustomer();
        setCustomer(cust);
      } catch {
        clearAuth();
      } finally {
        setLoading(false);
      }
    }

    initAuth();
    return () => { gone = true; };
  }, [clearAuth, dropShopifySession, fetchCustomer, isTokenExpired, needsRenewal, saveToken]);

  /**
   * Create a new customer account.
   *
   * Goes through our own server rather than Shopify's customerCreate, which
   * it used to call directly. Two reasons, both documented at the endpoint:
   * Shopify sends its own welcome email on every storefront account creation
   * and there is no way to turn that off on this plan, and a mutation the
   * browser can call is a mutation that can be called without verifying the
   * email first.
   *
   * The sign-in that follows is what triggers our welcome.
   *
   * @param {Object} input - { firstName, lastName, email, password }
   */
  const signUp = useCallback(
    async ({ firstName, lastName, email, password, phone, acceptsMarketing }) => {
      try {
        setError(null);

        await authAPI.signup({
          firstName, lastName, email, password,
          phone: phone || undefined,
          acceptsMarketing: acceptsMarketing || false,
        });

        // Auto-login after successful sign up
        await login(email, password);
      } catch (err) {
        setError(err);
        throw err;
      }
    },
    []
  );

  /**
   * Log in with email and password.
   *
   * @param {string} email
   * @param {string} password
   */
  const login = useCallback(
    async (email, password) => {
      try {
        setError(null);

        // Our server first, Shopify directly as the fallback, so that an
        // outage of ours does not mean that nobody can sign in. Somebody who
        // gets a Shopify session that way changes to ours on a later visit.
        //
        // Only 503 and a dead connection fall back. A 401 is a real answer
        // about a real password — retrying it against Shopify would check
        // the same wrong password twice and tell the customer nothing new.
        let accessToken;
        let expiresAt;
        let viaServer = false;
        try {
          const out = await authAPI.login(email, password);
          if (out.token) {
            dropShopifySession();
            setBackendToken(out.token);
            setCustomer(customerFrom(out.account));
            return;
          }
          accessToken = out.accessToken;
          expiresAt = out.expiresAt;
          viaServer = true;
        } catch (serverErr) {
          const fallback = serverErr.status === 503 || serverErr.status === 0 || serverErr.offline;
          if (!fallback) throw serverErr;
        }

        if (!viaServer) {
          const data = await shopifyFetch({
            query: CUSTOMER_ACCESS_TOKEN_CREATE_MUTATION,
            variables: { input: { email, password } },
          });

          const errors = data.customerAccessTokenCreate.customerUserErrors;
          if (errors && errors.length > 0) {
            const msg = errors.map((e) => e.message).join('; ');
            throw new Error(msg);
          }

          ({ accessToken, expiresAt } = data.customerAccessTokenCreate.customerAccessToken);
        }

        saveToken(accessToken, expiresAt);

        const cust = await fetchCustomer();
        setCustomer(cust);
      } catch (err) {
        setError(err);
        throw err;
      }
    },
    [dropShopifySession, fetchCustomer, saveToken]
  );

  /** Sign in, or up, with Google: see authAPI.google. */
  const loginWithGoogle = useCallback(async (body) => {
    const out = await authAPI.google(body);
    dropShopifySession();
    setBackendToken(out.token);
    setCustomer(customerFrom(out.account));
  }, [dropShopifySession]);

  /**
   * Log out the current customer.
   */
  const logout = useCallback(async () => {
    try {
      setError(null);
      const token = tokenRef.current;

      // Revoke both sessions. The backend JWT is the one that authorises
      // payments and refunds — dropping it from localStorage alone leaves it
      // valid server-side for its full lifetime, so tell the server too.
      await Promise.allSettled([
        token
          ? shopifyFetch({
              query: CUSTOMER_ACCESS_TOKEN_DELETE_MUTATION,
              variables: { customerAccessToken: token },
            })
          : Promise.resolve(),
        localStorage.getItem('morbei_token') ? authAPI.logout() : Promise.resolve(),
      ]);
    } catch {
      // Proceed with local logout even if either call fails
    } finally {
      clearAuth();
    }
  }, [clearAuth]);

  /**
   * Send a password recovery email.
   *
   * Our server first, Shopify's customerRecover as the fallback — the same
   * shape as login, and for the same reason. The server path mails a link to
   * a page this site actually serves; Shopify's mails a link into the Online
   * Store, which this headless build does not, and only lands anywhere
   * because of a hand-edited notification template in the Shopify admin.
   *
   * Off unless SERVER_PASSWORD_RESET is set, and answers 503 when it is off
   * or cannot reach Shopify. Only 503 and a dead connection fall back; a 400
   * is a real answer about a malformed address, and a 502 means our mail
   * failed, which Shopify's recovery would not fix.
   *
   * @param {string} email
   */
  const recoverPassword = useCallback(async (email) => {
    try {
      setError(null);

      try {
        await authAPI.passwordResetRequest(email);
        return;
      } catch (serverErr) {
        const fallback = serverErr.status === 503 || serverErr.status === 0 || serverErr.offline;
        if (!fallback) throw serverErr;
      }

      const data = await shopifyFetch({
        query: CUSTOMER_RECOVER_MUTATION,
        variables: { email },
      });

      const errors = data.customerRecover.customerUserErrors;
      if (errors && errors.length > 0) {
        const msg = errors.map((e) => e.message).join('; ');
        throw new Error(msg);
      }
    } catch (err) {
      setError(err);
      throw err;
    }
  }, []);

  /**
   * Reset password using the reset URL from the recovery email.
   *
   * @param {string} resetUrl - Shopify reset URL
   * @param {string} password - New password
   */
  const resetPassword = useCallback(
    async (resetUrl, password) => {
      try {
        setError(null);

        const data = await shopifyFetch({
          query: CUSTOMER_RESET_BY_URL_MUTATION,
          variables: { resetUrl, password },
        });

        const errors = data.customerResetByUrl.customerUserErrors;
        if (errors && errors.length > 0) {
          const msg = errors.map((e) => e.message).join('; ');
          throw new Error(msg);
        }

        const token = data.customerResetByUrl.customerAccessToken;
        if (token) {
          saveToken(token.accessToken, token.expiresAt);
          const cust = await fetchCustomer();
          setCustomer(cust);
          // Our server has not seen this password, and still has the old one.
          // Signing in with it is what puts that right.
          if (cust) await login(cust.email, password).catch(() => {});
        }
      } catch (err) {
        setError(err);
        throw err;
      }
    },
    [fetchCustomer, login, saveToken]
  );

  /**
   * Make one change to the saved addresses, in whichever book is in use.
   *
   * Asks our server first, every time, rather than trusting what the page
   * loaded with: a tab can stay open across the day the books change over,
   * and a change written to the wrong one would disappear without a word.
   *
   * @param {string} change - add, update, remove or makeDefault
   * @param {Object} target - { id, address }
   */
  const changeAddress = useCallback(
    async (change, { id, address }) => {
      try {
        setError(null);
        const token = tokenRef.current;
        if (!customer || !(token || hasOwnSession())) throw new Error('Please sign in again.');

        const book = await bookBelongingTo(customer.email, await readAddressBook(token), token);
        if (book.state === 'notCopied') {
          throw new Error('Your saved addresses could not be loaded. Please log out, log in again and retry.');
        }
        if (book.state === 'down' || (!token && book.state !== 'ours')) {
          throw new Error('We could not save that just now. Please try again in a moment.');
        }

        const before = id ? customer.addresses.find((a) => a.id === id) : null;
        // The entry being changed, as the book in use numbers it.
        const list = book.state === 'ours' ? book.addresses : null;
        const entry = !id ? null : list
          ? list.find((a) => a.id === id) || list.find((a) => addressKey(a) === addressKey(before))
          : String(id).startsWith('gid://') && { id };
        if (id && !entry) {
          setCustomer(await fetchCustomer());
          throw new Error('Your addresses have been refreshed. Please try that again.');
        }

        if (!list) {
          await changeInShopify(change, token, { id: entry?.id, address });
          setCustomer(await fetchCustomer());
          return;
        }

        const account = await {
          add: () => accountAPI.addAddress(address),
          update: () => accountAPI.updateAddress(entry.id, address),
          remove: () => accountAPI.deleteAddress(entry.id),
          makeDefault: () => accountAPI.setDefaultAddress(entry.id),
        }[change]();
        setCustomer((c) => withBook(c, { state: 'ours', ...account }));
        if (token) repeatInShopify(change, token, { before: entry, address })
          .catch((err) => console.warn('Shopify copy of the address not updated:', err.message));
      } catch (err) {
        setError(err);
        throw err;
      }
    },
    [customer, fetchCustomer]
  );

  const addAddress = useCallback((address) => changeAddress('add', { address }), [changeAddress]);
  const updateAddress = useCallback((id, address) => changeAddress('update', { id, address }), [changeAddress]);
  const deleteAddress = useCallback((id) => changeAddress('remove', { id }), [changeAddress]);
  const setDefaultAddress = useCallback((id) => changeAddress('makeDefault', { id }), [changeAddress]);

  /**
   * Manually refresh the customer data.
   */
  const refreshCustomer = useCallback(async () => {
    try {
      setError(null);
      const cust = await fetchCustomer();
      setCustomer(cust);
    } catch (err) {
      setError(err);
    }
  }, [fetchCustomer]);

  const value = {
    customer,
    isAuthenticated: !!customer,
    loading,
    error,
    signUp,
    login,
    loginWithGoogle,
    logout,
    recoverPassword,
    resetPassword,
    addAddress,
    updateAddress,
    deleteAddress,
    setDefaultAddress,
    refreshCustomer,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
