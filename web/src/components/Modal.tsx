/**
 * Modal (§6.3, §7.3, §9). Rendered in a portal on <body>; while open the app
 * root is made `inert` so neither the mouse, Tab nor a screen reader can reach
 * the page behind it. Esc closes (when dismissable), Tab is trapped as a
 * fallback for browsers without `inert`, and focus returns to the element that
 * opened the dialog. Labelled by its title (`aria-labelledby`) and, when
 * given, described by `description` (`aria-describedby`).
 *
 * Includes ConfirmModal for destructive actions with explicit consequence text
 * and an optional typed confirmation (required for tenant disconnect, §7.3).
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, X } from 'lucide-react';
import { Icon } from './Icon';
import { Button } from './Button';
import { Input } from './Input';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.hasAttribute('inert') && el.getAttribute('aria-hidden') !== 'true',
  );
}

/** Stack depth so nested dialogs only un-inert the app when the last one closes. */
let openCount = 0;

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** Short description announced with the title. */
  description?: ReactNode;
  wide?: boolean;
  /** Prevent overlay-click / Esc close (e.g. mid-flight critical action). */
  dismissable?: boolean;
  /** Render the body + footer inside a <form>; Enter submits via onSubmit. */
  onSubmit?: () => void;
  /** role="alertdialog" for destructive confirmations. */
  alert?: boolean;
}

export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  description,
  wide,
  dismissable = true,
  onSubmit,
  alert = false,
}: ModalProps) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descId = useId();

  // Keep the latest callbacks in refs so parent re-renders (polling, typing)
  // never re-run the open/close effect — that would steal focus mid-typing.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dismissableRef = useRef(dismissable);
  dismissableRef.current = dismissable;

  useEffect(() => {
    if (!open) return;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    // Make the page behind the dialog inert (modal semantics for AT + pointer).
    const appRoot = document.getElementById('root');
    openCount += 1;
    if (appRoot) appRoot.setAttribute('inert', '');
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKey = (e: KeyboardEvent) => {
      const root = ref.current;
      if (!root) return;
      if (e.key === 'Escape') {
        if (dismissableRef.current) {
          e.stopPropagation();
          e.preventDefault();
          onCloseRef.current();
        }
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables(root);
      if (items.length === 0) {
        e.preventDefault();
        root.focus();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      const inside = active instanceof Node && root.contains(active);
      if (!inside) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && (active === first || active === root)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);

    // Initial focus: an explicit [data-autofocus], else the first form field,
    // else the first control in the body, else the dialog itself. Never the
    // header close button, so screen readers start with the content.
    const root = ref.current;
    if (root) {
      const target =
        root.querySelector<HTMLElement>('[data-autofocus]') ??
        root.querySelector<HTMLElement>(
          '.modal__body input:not([disabled]):not([type="hidden"]), .modal__body textarea:not([disabled]), .modal__body select:not([disabled])',
        ) ??
        focusables(root).find((el) => !el.classList.contains('modal__close')) ??
        root;
      target.focus();
    }

    return () => {
      document.removeEventListener('keydown', onKey, true);
      openCount = Math.max(0, openCount - 1);
      if (appRoot && openCount === 0) appRoot.removeAttribute('inert');
      document.body.style.overflow = prevOverflow;
      if (previouslyFocused && previouslyFocused.isConnected) previouslyFocused.focus();
    };
  }, [open]);

  if (!open) return null;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit?.();
  };

  const content = (
    <>
      <div className="modal__body">
        {description && (
          <p className="modal__description" id={descId}>
            {description}
          </p>
        )}
        {children}
      </div>
      {footer && <footer className="modal__footer">{footer}</footer>}
    </>
  );

  return createPortal(
    <div
      className="modal-overlay"
      onMouseDown={(e) => {
        if (dismissable && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`modal ${wide ? 'modal--wide' : ''}`}
        role={alert ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
        ref={ref}
      >
        <header className="modal__header">
          <h2 className="modal__title" id={titleId}>
            {title}
          </h2>
          {dismissable && (
            <button
              type="button"
              className="banner__close modal__close"
              onClick={onClose}
              aria-label="Close dialog"
            >
              <Icon icon={X} size={18} />
            </button>
          )}
        </header>
        {onSubmit ? (
          <form className="modal__form" onSubmit={handleSubmit} noValidate>
            {content}
          </form>
        ) : (
          content
        )}
      </div>
    </div>,
    document.body,
  );
}

interface ConfirmModalProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: ReactNode;
  /** Explicit consequence text (§7.3). */
  consequence: ReactNode;
  confirmLabel?: string;
  destructive?: boolean;
  /**
   * When set, the confirm button stays disabled until the engineer types this
   * exact string (typed-confirmation, required for tenant disconnect — §7.3).
   */
  typedConfirmation?: string;
  loading?: boolean;
  children?: ReactNode;
}

export function ConfirmModal({
  open,
  onClose,
  onConfirm,
  title,
  consequence,
  confirmLabel = 'Confirm',
  destructive = true,
  typedConfirmation,
  loading = false,
  children,
}: ConfirmModalProps) {
  const [typed, setTyped] = useState('');
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    if (!open) {
      setTyped('');
      setTouched(false);
    }
  }, [open]);

  const needsTyped = Boolean(typedConfirmation);
  const matches = !needsTyped || typed.trim() === typedConfirmation;
  const canConfirm = matches && !loading;

  const submit = () => {
    setTouched(true);
    if (!canConfirm) return;
    void onConfirm();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      alert={destructive}
      dismissable={!loading}
      onSubmit={submit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={loading}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant={destructive ? 'danger' : 'primary'}
            disabled={!matches}
            loading={loading}
            loadingLabel="Working…"
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="modal__consequence">
        <span style={{ flex: 'none' }}>
          <Icon icon={AlertTriangle} size={20} />
        </span>
        <div>{consequence}</div>
      </div>
      {children}
      {needsTyped && (
        <div style={{ marginTop: 'var(--space-4)' }}>
          <Input
            label={
              <>
                Type <code className="mono">{typedConfirmation}</code> to confirm
              </>
            }
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onBlur={() => setTouched(true)}
            autoComplete="off"
            spellCheck={false}
            className="input--mono"
            error={
              touched && typed.length > 0 && !matches
                ? 'The text does not match. Check for typos.'
                : null
            }
          />
        </div>
      )}
    </Modal>
  );
}
