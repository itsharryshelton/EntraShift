/**
 * Modal (§6.3, §7.3, §9) on the native <dialog> element, opened with
 * showModal(). The browser provides the top layer, ::backdrop, an inert page,
 * focus containment and focus return to the opener, so there is no manual
 * focus trap, `inert` toggling or body overflow lock here.
 *
 * Lifecycle: the <dialog> only exists while `open`. showModal() runs in a
 * layout effect after it mounts, and close() runs in that effect's cleanup,
 * which React calls before it removes the element (so the browser still
 * restores focus). The `close` event is handled for closes we did not start
 * (e.g. a browser forcing Esc through); it ignores the event when the dialog
 * is open again, which is what StrictMode's mount → unmount → mount produces.
 *
 * Dismissal:
 *  - Esc / the close button go through `requestClose`: nothing while
 *    `dismissable` is false (busy), a "Discard changes?" prompt while `dirty`,
 *    otherwise `onClose`. The native `cancel` is always prevented so React
 *    state stays the source of truth.
 *  - Backdrop click closes only with `lightDismiss` (read-only dialogs). Form
 *    dialogs never light-dismiss.
 *
 * Initial focus: an explicit [data-autofocus], else the first form field in
 * the body, else the first control that is not the header close button, else
 * the dialog itself — so screen readers start with the content.
 *
 * `error` renders an assertive error banner above the footer, so a failed
 * action is reported inside the dialog instead of as a toast behind it.
 *
 * Also exports ConfirmModal (destructive confirmations with consequence text
 * and optional typed confirmation, §7.3) and useModalClose().
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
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
import { Banner } from './Banner';

const FIELD_SELECTOR =
  '.modal__body input:not([disabled]):not([type="hidden"]), .modal__body textarea:not([disabled]), .modal__body select:not([disabled])';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function initialFocusTarget(root: HTMLElement): HTMLElement {
  return (
    root.querySelector<HTMLElement>('[data-autofocus]') ??
    root.querySelector<HTMLElement>(FIELD_SELECTOR) ??
    Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).find(
      (el) => !el.classList.contains('modal__close'),
    ) ??
    root
  );
}

/** Light dismiss where <dialog closedby> is unsupported (Safari). */
const SUPPORTS_CLOSEDBY =
  typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;

function isOutside(e: PointerEvent, dialog: HTMLDialogElement): boolean {
  const r = dialog.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
}

const ModalCloseContext = createContext<(() => void) | null>(null);

/**
 * Inside a Modal: a close function that honours `dismissable` and `dirty`
 * (shows the discard prompt). Use it for a footer Cancel that should behave
 * like Esc. Outside a Modal it returns a no-op.
 */
export function useModalClose(): () => void {
  return useContext(ModalCloseContext) ?? noop;
}
function noop() {}

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** Short description announced with the title (aria-describedby). */
  description?: ReactNode;
  wide?: boolean;
  /** false blocks Esc, backdrop and the close button (e.g. while an action is in flight). */
  dismissable?: boolean;
  /** Render the body + footer inside a <form>; Enter submits via onSubmit. */
  onSubmit?: () => void;
  /** role="alertdialog": only for destructive or consequential confirmations. */
  alert?: boolean;
  /** In-dialog failure, shown as an assertive error banner above the footer. */
  error?: ReactNode;
  /** Unsaved changes: Esc / close button ask "Discard changes?" instead of closing. */
  dirty?: boolean;
  /** Close on a backdrop click. Only for read-only dialogs; ignored when dirty. */
  lightDismiss?: boolean;
}

export function Modal(props: ModalProps) {
  if (!props.open) return null;
  return <ModalDialog {...props} />;
}

function ModalDialog({
  onClose,
  title,
  children,
  footer,
  description,
  wide,
  dismissable = true,
  onSubmit,
  alert = false,
  error,
  dirty = false,
  lightDismiss = false,
}: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const discardRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descId = useId();
  const discardMsgId = useId();
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  // Keep the latest props in refs so parent re-renders (polling, typing) never
  // re-run the open/close effect — that would steal focus mid-typing.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dismissableRef = useRef(dismissable);
  dismissableRef.current = dismissable;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const confirmRef = useRef(confirmDiscard);
  confirmRef.current = confirmDiscard;

  const requestClose = useCallback(() => {
    if (!dismissableRef.current) return;
    if (dirtyRef.current) {
      setConfirmDiscard(true);
      return;
    }
    onCloseRef.current();
  }, []);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    initialFocusTarget(dialog).focus();

    const onCancel = (e: Event) => {
      e.preventDefault();
      // Esc while the discard prompt is up backs out of the prompt.
      if (confirmRef.current) {
        setConfirmDiscard(false);
        return;
      }
      requestClose();
    };
    const onNativeClose = () => {
      // Open again: StrictMode re-mount, or we re-opened below.
      if (dialog.open || !dialog.isConnected) return;
      if (dismissableRef.current && !dirtyRef.current) {
        onCloseRef.current();
        return;
      }
      // The browser closed it anyway (e.g. repeated Esc without user
      // activation); keep it up and, if dirty, ask.
      dialog.showModal();
      if (dismissableRef.current) setConfirmDiscard(true);
    };

    let pressedOutside = false;
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = e.target === dialog && isOutside(e, dialog);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && e.target === dialog && isOutside(e, dialog)) {
        if (dialog.getAttribute('closedby') === 'any') requestClose();
      }
      pressedOutside = false;
    };

    dialog.addEventListener('cancel', onCancel);
    dialog.addEventListener('close', onNativeClose);
    if (!SUPPORTS_CLOSEDBY) {
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
    }
    return () => {
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('close', onNativeClose);
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
      if (dialog.open) dialog.close();
    };
  }, [requestClose]);

  // The prompt goes away once there is nothing left to discard.
  useEffect(() => {
    if (!dirty) setConfirmDiscard(false);
  }, [dirty]);

  // Move focus to Discard when the prompt appears (it is described by the
  // message, so a screen reader reads why the dialog stayed open).
  useEffect(() => {
    if (confirmDiscard) discardRef.current?.focus();
  }, [confirmDiscard]);

  const keepEditing = () => {
    setConfirmDiscard(false);
    const dialog = ref.current;
    if (dialog) initialFocusTarget(dialog).focus();
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit?.();
  };

  const closedBy = !dismissable ? 'none' : lightDismiss && !dirty ? 'any' : 'closerequest';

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
      {/* Always present so inserted errors are announced. */}
      <div className="modal__error" role="alert">
        {error ? <Banner tone="error">{error}</Banner> : null}
      </div>
      {confirmDiscard && (
        <div className="modal__discard">
          <p id={discardMsgId} className="modal__discard-msg">
            <Icon icon={AlertTriangle} size={16} />
            You have unsaved changes. Discard them?
          </p>
          <div className="row gap-2">
            <Button size="sm" variant="ghost" onClick={keepEditing}>
              Keep editing
            </Button>
            <Button
              ref={discardRef}
              size="sm"
              variant="danger-ghost"
              aria-describedby={discardMsgId}
              onClick={() => onCloseRef.current()}
            >
              Discard changes
            </Button>
          </div>
        </div>
      )}
      {footer && <footer className="modal__footer">{footer}</footer>}
    </>
  );

  return createPortal(
    <ModalCloseContext.Provider value={requestClose}>
      <dialog
        ref={ref}
        className={`modal ${wide ? 'modal--wide' : ''}`.trim()}
        role={alert ? 'alertdialog' : undefined}
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        closedby={closedBy}
        tabIndex={-1}
      >
        <header className="modal__header">
          <h1 className="modal__title" id={titleId}>
            {title}
          </h1>
          {dismissable && (
            <button
              type="button"
              className="close-btn modal__close"
              onClick={requestClose}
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
      </dialog>
    </ModalCloseContext.Provider>,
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
  /** Label of the safe button that closes without acting, e.g. "Keep running". Default "Cancel". */
  dismissLabel?: string;
  destructive?: boolean;
  /**
   * When set, the confirm button stays disabled until the engineer types this
   * exact string (typed-confirmation, required for tenant disconnect — §7.3).
   */
  typedConfirmation?: string;
  loading?: boolean;
  /** In-dialog failure (see Modal `error`). */
  error?: ReactNode;
  children?: ReactNode;
}

export function ConfirmModal({
  open,
  onClose,
  onConfirm,
  title,
  consequence,
  confirmLabel = 'Confirm',
  dismissLabel = 'Cancel',
  destructive = true,
  typedConfirmation,
  loading = false,
  error,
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
  // GUIDs and other identifiers read best in mono; display names stay in the UI face.
  const typedIsId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(typedConfirmation ?? '');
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
      error={error}
      footer={
        <>
          {/* The safe action takes initial focus unless a typed confirmation needs it. */}
          <Button
            variant="ghost"
            onClick={onClose}
            disabled={loading}
            data-autofocus={needsTyped ? undefined : ''}
          >
            {dismissLabel}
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
      <div className={`modal__consequence ${destructive ? '' : 'modal__consequence--neutral'}`.trim()}>
        <span className="modal__consequence-icon">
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
                Type <code className={typedIsId ? 'mono' : undefined}>{typedConfirmation}</code> to confirm
              </>
            }
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onBlur={() => setTouched(true)}
            autoComplete="off"
            spellCheck={false}
            className={typedIsId ? 'input--mono' : undefined}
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
