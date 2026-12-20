/**
 * Toast (§7.3). Bottom-right. success/info auto-dismiss after 5s; errors NEVER
 * auto-dismiss (must be dismissed manually). Exposed via a context provider +
 * useToast() hook so any screen can push a toast.
 *
 * Accessibility (§9):
 *  - Two live regions that exist before any toast is added (so the first one
 *    is announced): success/info are polite (`role="status"`), errors are
 *    assertive (`role="alert"`).
 *  - The regions are portalled to <body> so they keep announcing while a modal
 *    has made the app root inert.
 *  - The 5s timer pauses while the pointer or keyboard focus is on a toast
 *    (WCAG 2.2.1 Timing Adjustable).
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, Info, XCircle, X } from 'lucide-react';
import { Icon } from './Icon';

type ToastTone = 'success' | 'info' | 'error';

interface ToastItem {
  id: number;
  tone: ToastTone;
  title?: string;
  message: string;
}

export interface ToastApi {
  success: (message: string, title?: string) => void;
  info: (message: string, title?: string) => void;
  /** Errors never auto-dismiss (§7.3). */
  error: (message: string, title?: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

const TONE_ICON = { success: CheckCircle2, info: Info, error: XCircle } as const;
const TONE_LABEL = { success: 'Success', info: 'Information', error: 'Error' } as const;
export const AUTO_DISMISS_MS = 5000;
/** Oldest toasts are dropped past this many, so a burst can't fill the screen. */
export const MAX_TOASTS = 5;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const clearTimer = useCallback((id: number) => {
    const t = timers.current.get(id);
    if (t) clearTimeout(t);
    timers.current.delete(id);
  }, []);

  const remove = useCallback(
    (id: number) => {
      clearTimer(id);
      setItems((prev) => prev.filter((t) => t.id !== id));
    },
    [clearTimer],
  );

  const arm = useCallback(
    (id: number) => {
      clearTimer(id);
      timers.current.set(
        id,
        setTimeout(() => remove(id), AUTO_DISMISS_MS),
      );
    },
    [clearTimer, remove],
  );

  const push = useCallback(
    (tone: ToastTone, message: string, title?: string) => {
      const id = nextId.current++;
      setItems((prev) => {
        // Collapse an identical toast that is already showing (e.g. repeated clicks).
        const deduped = prev.filter(
          (t) => !(t.tone === tone && t.message === message && t.title === title),
        );
        for (const t of prev) if (!deduped.includes(t)) clearTimer(t.id);
        const next = [...deduped, { id, tone, message, title }];
        const overflow = next.slice(0, Math.max(0, next.length - MAX_TOASTS));
        overflow.forEach((t) => clearTimer(t.id));
        return next.slice(-MAX_TOASTS);
      });
      // Errors persist until dismissed; success/info auto-dismiss after 5s.
      if (tone !== 'error') arm(id);
    },
    [arm, clearTimer],
  );

  // Clear every pending timer on unmount.
  useEffect(() => {
    const map = timers.current;
    return () => {
      map.forEach((t) => clearTimeout(t));
      map.clear();
    };
  }, []);

  const api = useMemo<ToastApi>(
    () => ({
      success: (m, t) => push('success', m, t),
      info: (m, t) => push('info', m, t),
      error: (m, t) => push('error', m, t),
    }),
    [push],
  );

  const render = (t: ToastItem) => {
    const pause = () => {
      if (t.tone !== 'error') clearTimer(t.id);
    };
    const resume = () => {
      if (t.tone !== 'error') arm(t.id);
    };
    return (
      <div
        key={t.id}
        className={`toast toast--${t.tone}`}
        onMouseEnter={pause}
        onMouseLeave={resume}
        onFocus={pause}
        onBlur={resume}
      >
        <span className="toast__icon">
          <Icon icon={TONE_ICON[t.tone]} size={18} />
        </span>
        <div className="toast__body">
          <span className="sr-only">{TONE_LABEL[t.tone]}: </span>
          {t.title && <div className="toast__title">{t.title}</div>}
          <div className="toast__msg">{t.message}</div>
        </div>
        <button
          type="button"
          className="toast__close"
          onClick={() => remove(t.id)}
          aria-label="Dismiss notification"
        >
          <Icon icon={X} size={16} />
        </button>
      </div>
    );
  };

  const region = (
    <div className="toast-region" aria-label="Notifications">
      <div role="status" aria-live="polite" aria-atomic="false" className="toast-stack">
        {items.filter((t) => t.tone !== 'error').map(render)}
      </div>
      <div role="alert" aria-live="assertive" aria-atomic="false" className="toast-stack">
        {items.filter((t) => t.tone === 'error').map(render)}
      </div>
    </div>
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      {typeof document !== 'undefined' ? createPortal(region, document.body) : region}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used within a ToastProvider');
  return ctx;
}
