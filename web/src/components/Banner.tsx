/**
 * Banner (§7.3). Full-width, functional-state colored 4px left border, icon +
 * message, optional action. Auth-expiry and quota warnings persist (no
 * auto-dismiss) — that persistence is the caller's responsibility; this
 * component only shows a close button when `onClose` is provided.
 *
 * Not a live region by default: a banner that is on screen when the page loads
 * is content, not news. Pass `live` only for a banner that appears in response
 * to something the user just did (`assertive` for failures that block them,
 * `polite` otherwise). Icons use the text-safe `-text` state tokens.
 */
import type { ReactNode } from 'react';
import { Info, CheckCircle2, AlertTriangle, XCircle, X } from 'lucide-react';
import { Icon } from './Icon';

export type BannerTone = 'info' | 'success' | 'warning' | 'error';

const TONE_ICON = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  error: XCircle,
} as const;

interface BannerProps {
  tone?: BannerTone;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  /** Provide to show a dismiss button. Omit for persistent banners (§7.3). */
  onClose?: () => void;
  /**
   * Announce the banner: `assertive` → role="alert", `polite` → role="status".
   * Default none (a plain, non-live container).
   */
  live?: 'polite' | 'assertive';
  className?: string;
}

export function Banner({ tone = 'info', title, children, action, onClose, live, className }: BannerProps) {
  const role = live === 'assertive' ? 'alert' : live === 'polite' ? 'status' : undefined;
  return (
    <div className={`banner banner--${tone} ${className ?? ''}`.trim()} role={role}>
      <span className="banner__icon">
        <Icon icon={TONE_ICON[tone]} size={20} />
      </span>
      <div className="banner__body">
        {title && <div className="banner__title">{title}</div>}
        {children && <div className="banner__message">{children}</div>}
      </div>
      {action && <div className="banner__actions">{action}</div>}
      {onClose && (
        <button type="button" className="close-btn banner__close" onClick={onClose} aria-label="Dismiss">
          <Icon icon={X} size={16} />
        </button>
      )}
    </div>
  );
}
