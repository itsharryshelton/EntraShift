/**
 * "Sign in with Microsoft" button, built to Microsoft's identity-platform
 * branding redlines ("Sign in with Microsoft branding guidelines", Microsoft
 * Learn), checked against the official lockup SVGs
 * (ms-symbollockup_signin_light.svg / _dark.svg):
 *  - 41px tall, square corners, 12px start padding, 12px between logo and text;
 *  - Microsoft logo: four 9×9 squares with a 1px gap (19×19), unaltered colours
 *    #f25022 (top-left), #7fba00 (top-right), #00a4ef (bottom-left), #ffb900
 *    (bottom-right);
 *  - light: #ffffff fill, 1px #8c8c8c border, #5e5e5e text;
 *  - dark: #2f2f2f fill, no visible border, #ffffff text;
 *  - text "Sign in with Microsoft" in Segoe UI Semibold, 15px.
 * The variant follows the resolved theme (`[data-theme]` on <html>).
 *
 * The logo is decorative (aria-hidden): the button's accessible name is the
 * visible text only, so "Microsoft" is announced once.
 */
import { forwardRef, type ButtonHTMLAttributes } from 'react';

export function MicrosoftLogo({ size = 19 }: { size?: number }) {
  return (
    <svg
      className="ms-signin__logo"
      width={size}
      height={size}
      viewBox="0 0 19 19"
      aria-hidden="true"
      focusable="false"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect x="0" y="0" width="9" height="9" fill="#f25022" />
      <rect x="10" y="0" width="9" height="9" fill="#7fba00" />
      <rect x="0" y="10" width="9" height="9" fill="#00a4ef" />
      <rect x="10" y="10" width="9" height="9" fill="#ffb900" />
    </svg>
  );
}

type Props = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  /** Visible label. Microsoft allows "Sign in with Microsoft" or the short "Sign in". */
  label?: 'Sign in with Microsoft' | 'Sign in';
  /** Redirect in progress: stays focusable but ignores further clicks. */
  busy?: boolean;
};

export const MicrosoftSignInButton = forwardRef<HTMLButtonElement, Props>(function MicrosoftSignInButton(
  { label = 'Sign in with Microsoft', busy = false, className, onClick, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      {...rest}
      className={`ms-signin ${className ?? ''}`.trim()}
      aria-disabled={busy || undefined}
      onClick={(e) => {
        if (busy) {
          e.preventDefault();
          return;
        }
        onClick?.(e);
      }}
    >
      <MicrosoftLogo />
      <span className="ms-signin__text">{label}</span>
    </button>
  );
});
