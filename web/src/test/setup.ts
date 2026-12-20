/**
 * Test setup: jest-dom matchers, RTL cleanup, and the browser APIs jsdom lacks
 * (object URLs, matchMedia, <dialog> showModal/close).
 */
import '@testing-library/jest-dom/vitest';
import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  document.body.innerHTML = '';
});

if (!('createObjectURL' in URL)) {
  Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(() => 'blob:mock'), writable: true });
}
if (!('revokeObjectURL' in URL)) {
  Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), writable: true });
}

/*
 * <dialog> shim. jsdom has HTMLDialogElement but no showModal()/show()/close(),
 * no `cancel` on Esc and no focus return. This models the parts the Modal
 * component relies on:
 *  - showModal() sets [open], remembers the focused element, joins a modal stack;
 *  - Esc fires a cancelable `cancel` on the topmost modal; if not prevented the
 *    dialog closes (closedby="none" suppresses it, as in Chromium/Firefox);
 *  - close() removes [open], restores focus to the remembered element and fires
 *    `close` asynchronously (a queued task, like browsers).
 */
if (typeof HTMLDialogElement !== 'undefined' && !HTMLDialogElement.prototype.showModal) {
  const previousFocus = new WeakMap<HTMLDialogElement, Element | null>();
  const modalStack: HTMLDialogElement[] = [];
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { returnValue: string };

  if (!('returnValue' in proto)) {
    const values = new WeakMap<HTMLDialogElement, string>();
    Object.defineProperty(proto, 'returnValue', {
      configurable: true,
      get(this: HTMLDialogElement) {
        return values.get(this) ?? '';
      },
      set(this: HTMLDialogElement, v: string) {
        values.set(this, String(v));
      },
    });
  }

  proto.show = function show(this: HTMLDialogElement) {
    if (this.open) return;
    this.setAttribute('open', '');
  };
  proto.showModal = function showModal(this: HTMLDialogElement) {
    if (this.open) return;
    if (!this.isConnected) throw new DOMException('Dialog is not connected', 'InvalidStateError');
    previousFocus.set(this, document.activeElement);
    this.setAttribute('open', '');
    modalStack.push(this);
  };
  proto.close = function close(this: HTMLDialogElement, returnValue?: string) {
    if (!this.open) return;
    this.removeAttribute('open');
    if (returnValue !== undefined) this.returnValue = returnValue;
    const i = modalStack.indexOf(this);
    if (i >= 0) modalStack.splice(i, 1);
    const prev = previousFocus.get(this);
    previousFocus.delete(this);
    if (prev instanceof HTMLElement && prev.isConnected) prev.focus();
    setTimeout(() => this.dispatchEvent(new Event('close')), 0);
  };

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    const top = [...modalStack].reverse().find((d) => d.isConnected && d.open);
    if (!top) return;
    if (top.getAttribute('closedby') === 'none') return;
    const cancel = new Event('cancel', { cancelable: true });
    if (top.dispatchEvent(cancel)) top.close();
  });
}

if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}
