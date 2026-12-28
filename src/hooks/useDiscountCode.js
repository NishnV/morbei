import { useCallback, useEffect, useRef, useState } from 'react';
import { paymentAPI } from '../lib/api';

/**
 * The discount code on this bag, the same in the bag and at checkout.
 *
 * Only the code is kept, for this visit. What it takes off is the server's
 * answer for one bag, so it is asked again when the bag changes, and once more
 * when the order is placed.
 */

const KEY = 'morbei_discount_code';

const read = () => {
    try { return sessionStorage.getItem(KEY) || ''; } catch { return ''; }
};
const keep = (code) => {
    try {
        if (code) sessionStorage.setItem(KEY, code);
        else sessionStorage.removeItem(KEY);
    } catch { /* storage blocked: it lasts as long as the page */ }
};
export const forgetDiscountCode = () => keep('');
/** Put a code on the bag for later, unless the customer has chosen one. */
export const offerDiscountCode = (code) => { if (!read()) keep(code); };

export const linesForServer = (lines) => lines.map((l) => ({ variantId: l.merchandise?.id, quantity: l.quantity }));

export function useDiscountCode(lines) {
    const bag = JSON.stringify(linesForServer(lines));
    const [code, setCode] = useState(read);
    const [answer, setAnswer] = useState(null); // { code, label, discountRupees, bag }
    const [problem, setProblem] = useState(null); // { text, bag }
    const [applying, setApplying] = useState(false);
    const [tries, setTries] = useState(0);
    const asked = useRef(0);

    const applied = code && answer?.code === code && answer.bag === bag ? answer : null;
    const error = problem?.bag === bag ? problem.text : '';

    const settle = useCallback((next, found = null) => {
        keep(next);
        setCode(next);
        setAnswer(found);
    }, []);

    // The code from earlier, on a bag it has not been asked about.
    const known = Boolean(applied);
    useEffect(() => {
        if (!code || known || bag === '[]') return;
        const turn = ++asked.current;
        paymentAPI.checkDiscount(code, JSON.parse(bag)).then(
            (found) => { if (turn === asked.current) settle(found.code, { ...found, bag }); },
            (err) => {
                if (turn !== asked.current) return;
                // Refused, as opposed to not answered.
                const refused = err.status === 400;
                if (refused) settle('');
                setProblem({ bag, text: refused ? `${code} has been removed. ${err.message}` : err.message });
            }
        );
    }, [bag, code, known, tries, settle]);

    /** True once it is on the bag. A code that is refused leaves the one before it in place. */
    const apply = useCallback(async (raw) => {
        const wanted = String(raw || '').trim();
        if (!wanted) return false;
        const turn = ++asked.current;
        setApplying(true);
        setProblem(null);
        try {
            const found = await paymentAPI.checkDiscount(wanted, JSON.parse(bag));
            if (turn !== asked.current) return false;
            settle(found.code, { ...found, bag });
            return true;
        } catch (err) {
            if (turn === asked.current) setProblem({ bag, text: err.message || 'We could not check that code. Please try again.' });
            return false;
        } finally {
            setApplying(false);
        }
    }, [bag, settle]);

    /** Take it off, with something to say about it when that was not the customer's doing. */
    const remove = useCallback((text = '') => {
        asked.current += 1;
        settle('');
        setProblem(text ? { bag, text } : null);
    }, [bag, settle]);

    /** Also asks again about a code nobody answered for. */
    const clearError = useCallback(() => { setProblem(null); setTries((n) => n + 1); }, []);

    return {
        applied,
        error,
        // The total is not known until the server has answered for this bag.
        busy: applying || Boolean(code && !applied && !error && bag !== '[]'),
        apply,
        remove,
        clearError,
    };
}
