import { useEffect, useRef } from 'react';

/**
 * The keyboard's side of a popup: focus goes in when it opens, Tab stays in,
 * Escape closes it, and focus goes back to where it was.
 *
 * Put `ref` and `onKeyDown` on the popup's box, which needs tabIndex={-1}.
 */
export function useDialogFocus(onClose) {
    const ref = useRef(null);

    useEffect(() => {
        const before = document.activeElement;
        ref.current?.focus();
        return () => before?.focus?.();
    }, []);

    const onKeyDown = (e) => {
        if (e.key === 'Escape') { onClose(); return; }
        if (e.key !== 'Tab') return;
        const stops = [...ref.current.querySelectorAll('a[href], button:not(:disabled), input:not(:disabled)')];
        const [first, last] = [stops[0], stops[stops.length - 1]];
        if (e.shiftKey && [first, ref.current].includes(document.activeElement)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };

    return { ref, onKeyDown };
}
