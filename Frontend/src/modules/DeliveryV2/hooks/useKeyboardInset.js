import { useEffect, useState } from 'react';

const MIN_KEYBOARD_HEIGHT = 150;
const CLOSED = { isKeyboardOpen: false, keyboardInset: 0 };

const isEditing = () => {
  const element = document.activeElement;
  return Boolean(element?.matches?.('input, textarea, [contenteditable="true"]'));
};

/**
 * Tracks the on-screen keyboard. Some WebViews shrink the page when it opens and others draw it
 * over the page; `keyboardInset` is the part of the page still covered (0 when the page shrinks).
 */
export default function useKeyboardInset() {
  const [state, setState] = useState(CLOSED);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return undefined;

    let width = window.innerWidth;
    let fullHeight = Math.max(window.innerHeight, viewport.height);

    const update = () => {
      if (window.innerWidth !== width) {
        width = window.innerWidth;
        fullHeight = 0; // rotated: measure again
      }
      fullHeight = Math.max(fullHeight, window.innerHeight, viewport.height);

      const isKeyboardOpen = isEditing() && fullHeight - viewport.height > MIN_KEYBOARD_HEIGHT;
      const keyboardInset = isKeyboardOpen
        ? Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop))
        : 0;
      setState((prev) =>
        prev.isKeyboardOpen === isKeyboardOpen && prev.keyboardInset === keyboardInset
          ? prev
          : { isKeyboardOpen, keyboardInset },
      );
    };

    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  return state;
}
