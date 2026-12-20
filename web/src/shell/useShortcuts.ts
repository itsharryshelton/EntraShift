/**
 * Global keyboard shortcuts (S9):
 *
 *   ?        open the shortcuts dialog
 *   /        focus the page's search field, if the page has one
 *   g <key>  go to a page (keys from NAV_ITEMS: d t u m o r a s)
 *
 * Shortcuts never fire while the user types in a field, with Ctrl/Cmd/Alt held,
 * during IME composition, or while a modal (dialog or open drawer) is up.
 *
 * Page search contract: `/` focuses the first enabled field inside #main that
 * is marked `data-page-search`, else the first `input[type="search"]`, else the
 * first input inside a `<search>` / `role="search"` landmark.
 */
import { useEffect, useRef } from 'react';
import { NAV_ITEMS } from './nav';

/** How long `g` waits for its second key. */
export const SEQUENCE_TIMEOUT_MS = 1500;

const NON_TEXT_INPUTS = new Set([
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'range',
  'color',
  'file',
  'image',
]);

/** True when a keypress on this element is text entry, not a command. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.closest('[contenteditable=""], [contenteditable="true"]')) {
    return true;
  }
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(target.type);
  return false;
}

/** The current page's search field, per the contract above. */
export function findPageSearch(root: ParentNode | null = document.getElementById('main')): HTMLInputElement | null {
  if (!root) return null;
  const enabled = ':not([disabled])';
  return (
    root.querySelector<HTMLInputElement>(`[data-page-search]${enabled}`) ??
    root.querySelector<HTMLInputElement>(`input[type="search"]${enabled}`) ??
    root.querySelector<HTMLInputElement>(
      `search input${enabled}, [role="search"] input${enabled}`,
    )
  );
}

function modalOpen(): boolean {
  return document.querySelector('dialog[open], [aria-modal="true"]') !== null;
}

export interface ShortcutHandlers {
  onHelp: () => void;
  navigate: (to: string) => void;
}

export function useShortcuts(handlers: ShortcutHandlers): void {
  const ref = useRef(handlers);
  ref.current = handlers;

  useEffect(() => {
    let pendingG = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearPending = () => {
      pendingG = false;
      if (timer) clearTimeout(timer);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      if (isTypingTarget(e.target) || modalOpen()) {
        clearPending();
        return;
      }

      if (pendingG) {
        clearPending();
        const item = e.shiftKey ? undefined : NAV_ITEMS.find((i) => i.key === e.key);
        if (item) {
          e.preventDefault();
          ref.current.navigate(item.to);
        }
        return;
      }

      // `?` is Shift+/ on most layouts, so check it before the Shift guard.
      if (e.key === '?') {
        e.preventDefault();
        ref.current.onHelp();
        return;
      }
      if (e.shiftKey) return;

      if (e.key === '/') {
        const field = findPageSearch();
        if (field) {
          e.preventDefault();
          field.focus();
          field.select();
        }
        return;
      }
      if (e.key === 'g') {
        pendingG = true;
        timer = setTimeout(clearPending, SEQUENCE_TIMEOUT_MS);
      }
    };

    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      clearPending();
    };
  }, []);
}
