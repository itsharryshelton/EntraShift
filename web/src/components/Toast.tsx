/**
 * Toast (§7.3). Bottom-right. success/info auto-dismiss after 5s; errors NEVER
 * auto-dismiss (must be dismissed manually). Exposed via a context provider +
 * useToast() hook so any screen can push a toast.
 *
 * Accessibility (§9):
 *  - The stack is a named region ("Notifications") in the same place on every
 *    page, so a screen reader user can find and dismiss toasts.
 *  - Announcements go through two visually hidden live regions that exist
 *    before any toast is added and hold only the toast text (tone, title,
 *    message) — never the close button: success/info are polite
 *    (`role="status"`), errors are assertive (`role="alert"`).
 *  - The 5s timer pauses while the pointer or keyboard focus is on a toast
 *    (WCAG 2.2.1 Timing Adjustable).
 *  - Dismissing the toast that has focus moves focus to the next toast's close
 *    button, or back to where focus was before it entered the stack.
 *  - Toasts fade out over 140ms (EXIT_MS) before they are removed.
 *  - A modal dialog makes everything outside it inert, toasts included: report
 *    failures inside a dialog with the Modal `error` slot instead.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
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
  leaving?: boolean;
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
/** Exit animation length; the toast is removed from the DOM after this. */
export const EXIT_MS = 140;
/** Oldest toasts are dropped past this many, so a burst can't fill the screen. */
export const MAX_TOASTS = 5;

function Announcement({ t }: { t: ToastItem }) {
  return (
    <p>
      <span>{TONE_LABEL[t.tone]}: </span>
      {t.title && <span>{t.title}. </span>}
      <span>{t.message}</span>
    </p>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const regionRef = useRef<HTMLElement>(null);
  /** Where focus was before it entered the toast stack. */
  const returnFocus = useRef<HTMLElement | null>(null);

  const clearTimer = useCallback((id: number) => {
    const t = timers.current.get(id);
    if (t) clearTimeout(t);
    timers.current.delete(id);
  }, []);

  /** Start the exit animation, then remove. Moves focus first if it is inside. */
  const remove = useCallback(
    (id: number) => {
      clearTimer(id);
      const region = regionRef.current;
      const el = region?.querySelector<HTMLElement>(`[data-toast-id="${id}"]`);
      if (el && el.contains(document.activeElement)) {
        const others = Array.from(
          region!.querySelectorAll<HTMLElement>('[data-toast-id]:not([data-leaving])'),
        ).filter((n) => n !== el);
        // The next toast in the stack, else the previous one, else where focus came from.
        const next =
          others.find((n) => (el.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) ??
          others[others.length - 1];
        const target =
          next?.querySelector<HTMLElement>('.toast__close') ??
          (returnFocus.current?.isConnected ? returnFocus.current : null);
        if (target) target.focus();
        else (document.activeElement as HTMLElement | null)?.blur();
      }
      setItems((prev) => prev.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
      timers.current.set(
        id,
        setTimeout(() => {
          timers.current.delete(id);
          setItems((prev) => prev.filter((t) => t.id !== id));
        }, EXIT_MS),
      );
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

  const onRegionFocus = (e: FocusEvent<HTMLElement>) => {
    const from = e.relatedTarget;
    if (from instanceof HTMLElement && !e.currentTarget.contains(from)) returnFocus.current = from;
  };

  const renderToast = (t: ToastItem) => {
    const pause = () => {
      if (t.tone !== 'error' && !t.leaving) clearTimer(t.id);
    };
    const resume = () => {
      if (t.tone !== 'error' && !t.leaving) arm(t.id);
    };
    return (
      <li
        key={t.id}
        data-toast-id={t.id}
        data-leaving={t.leaving ? '' : undefined}
        className={`toast toast--${t.tone} ${t.leaving ? 'toast--leaving' : ''}`.trim()}
        aria-hidden={t.leaving ? true : undefined}
        onMouseEnter={pause}
        onMouseLeave={resume}
        onFocus={pause}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) resume();
        }}
      >
        <span className="toast__icon">
          <Icon icon={TONE_ICON[t.tone]} size={18} />
        </span>
        <div className="toast__body">
          {t.title && <div className="toast__title">{t.title}</div>}
          <div className="toast__msg">{t.message}</div>
        </div>
        <button
          type="button"
          className="close-btn toast__close"
          onClick={() => remove(t.id)}
          aria-label="Dismiss notification"
        >
          <Icon icon={X} size={16} />
        </button>
      </li>
    );
  };

  const live = items.filter((t) => !t.leaving);
  const region = (
    <section
      ref={regionRef}
      className="toast-region"
      role="region"
      aria-label="Notifications"
      onFocus={onRegionFocus}
    >
      <div role="status" aria-live="polite" className="sr-only">
        {live.filter((t) => t.tone !== 'error').map((t) => (
          <Announcement key={t.id} t={t} />
        ))}
      </div>
      <div role="alert" aria-live="assertive" className="sr-only">
        {live.filter((t) => t.tone === 'error').map((t) => (
          <Announcement key={t.id} t={t} />
        ))}
      </div>
      {items.length > 0 && <ol className="toast-stack">{items.map(renderToast)}</ol>}
    </section>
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
