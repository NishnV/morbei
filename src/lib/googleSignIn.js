/**
 * Sign in with Google: the trip there and back.
 *
 * The whole page goes to Google and comes back to /profile with a one-time
 * code, which our server exchanges for who they are
 * (server/services/google-sign-in.js). What the page must remember meanwhile
 * waits in sessionStorage, along with two secrets: `state`, so that only a
 * trip begun in this tab is accepted, and `verifier`, without which the code
 * is of no use to anybody who sees it.
 */
import { API_BASE } from './api';

const TRIP_KEY = 'morbei_google_trip';
const CLIENT_KEY = 'morbei_google_client';

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

/**
 * Pages opened inside Instagram, Facebook and other apps. Google refuses to
 * sign anybody in there, so they are not offered it.
 */
const insideAnApp = () => {
    const ua = navigator.userAgent;
    return /Instagram|FBAN|FBAV|FB_IAB|Snapchat|Pinterest\/|LinkedInApp|MicroMessenger|\bLine\/|; wv\)/i.test(ua)
        || (/iPhone|iPad|iPod/.test(ua) && !/Safari\//.test(ua));
};

/** The client ID from last time, so that the button does not pop in late. */
export function rememberedClientId() {
    if (insideAnApp()) return null;
    try { return localStorage.getItem(CLIENT_KEY); } catch { return null; }
}

/** The client ID, or null when there is to be no button. */
export async function fetchClientId() {
    if (insideAnApp()) return null;
    const res = await fetch(`${API_BASE}/auth/google`);
    if (!res.ok) return null;
    const { clientId } = await res.json();
    try {
        if (clientId) localStorage.setItem(CLIENT_KEY, clientId);
        else localStorage.removeItem(CLIENT_KEY);
    } catch { /* storage blocked: asked again next time */ }
    return clientId || null;
}

/**
 * Leave for Google.
 *
 * @param {string} clientId
 * @param {{from?: string, view: string, acceptsMarketing: boolean}} trip what to know again on return
 */
export async function goToGoogle(clientId, trip) {
    const state = random();
    const verifier = random();
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    sessionStorage.setItem(TRIP_KEY, JSON.stringify({ ...trip, state, verifier }));
    window.location.assign(`https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: `${window.location.origin}/profile`,
        response_type: 'code',
        scope: 'openid email profile',
        state,
        code_challenge: base64url(new Uint8Array(hash)),
        code_challenge_method: 'S256',
        // Always ask which account, also on a shared phone.
        prompt: 'select_account',
    })}`);
}

// Read from the address bar itself, so that once it is cleaned nobody came back.
const answer = () => {
    const params = new URLSearchParams(window.location.search);
    return params.has('state') && (params.has('code') || params.has('error')) ? params : null;
};

/** Whether this page was opened by Google sending somebody back. */
export const isGoogleReturn = () => Boolean(answer());

/**
 * What came back, once: { trip, code } to exchange, or { trip, error } to
 * show. Null when nobody came back.
 */
export function takeGoogleReturn() {
    const params = answer();
    if (!params) return null;
    let trip = null;
    try {
        trip = JSON.parse(sessionStorage.getItem(TRIP_KEY) || 'null');
        sessionStorage.removeItem(TRIP_KEY);
    } catch { /* treated as absent */ }
    if (!trip || trip.state !== params.get('state')) {
        return { trip: {}, error: 'Please press Continue with Google again.' };
    }
    // They pressed Cancel at Google. They know: nothing to tell them.
    if (params.has('error')) return { trip, error: params.get('error') === 'access_denied' ? '' : 'Google could not sign you in. Please try again.' };
    return { trip, code: params.get('code') };
}
