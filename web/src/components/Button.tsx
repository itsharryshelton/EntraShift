/**
 * Button (§7.1). Variants: primary | secondary | ghost | danger | danger-ghost.
 * Loading state keeps the label AND shows an inline spinner (never spinner-only).
 *
 * `loading` sets aria-disabled="true" (not the `disabled` attribute) and swallows
 * clicks and form submission, so a focused button keeps focus while its action
 * runs and a screen reader still finds it. An explicit `disabled` prop sets the
 * real attribute as before. Disabled = 50% opacity + not-allowed (CSS).
 *
 * `danger-ghost`: a quiet destructive action (error-text label, error-subtle
 * hover) for rows and secondary placements; `danger` is the filled confirm.
 */
import { forwardRef, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router-dom';
import type { LucideIcon } from 'lucide-react';
import { Icon } from './Icon';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-ghost';
export type ButtonSize = 'sm' | 'md' | 'lg';

function buttonClasses(variant: ButtonVariant, size: ButtonSize, block?: boolean, className?: string) {
  return [
    'btn',
    `btn--${variant}`,
    size !== 'md' && `btn--${size}`,
    block && 'btn--block',
    className,
  ]
    .filter(Boolean)
    .join(' ');
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Busy: aria-disabled + spinner; clicks/submits are ignored, focus is kept. */
  loading?: boolean;
  /** Label shown while loading (defaults to children). */
  loadingLabel?: ReactNode;
  leftIcon?: LucideIcon;
  rightIcon?: LucideIcon;
  block?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'secondary',
    size = 'md',
    loading = false,
    loadingLabel,
    leftIcon,
    rightIcon,
    block,
    disabled,
    children,
    className,
    type = 'button',
    onClick,
    ...rest
  }: ButtonProps,
  ref,
) {
  const classes = buttonClasses(variant, size, block, className);
  const iconSize = size === 'lg' ? 20 : 16;

  const handleClick = (e: MouseEvent<HTMLButtonElement>) => {
    if (loading) {
      // Swallow the click; for type="submit" this also cancels implicit submission.
      e.preventDefault();
      return;
    }
    onClick?.(e);
  };

  return (
    <button
      {...rest}
      ref={ref}
      type={type}
      className={classes}
      disabled={disabled}
      aria-disabled={loading && !disabled ? true : rest['aria-disabled']}
      aria-busy={loading || undefined}
      onClick={handleClick}
    >
      {loading ? (
        <span className="btn__spinner" aria-hidden="true" />
      ) : (
        leftIcon && <Icon icon={leftIcon} size={iconSize} />
      )}
      <span>{loading ? (loadingLabel ?? children) : children}</span>
      {!loading && rightIcon && <Icon icon={rightIcon} size={iconSize} />}
    </button>
  );
});

interface ButtonLinkProps extends Omit<LinkProps, 'className'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  leftIcon?: LucideIcon;
  rightIcon?: LucideIcon;
  block?: boolean;
  className?: string;
}

/**
 * A router link styled as a button. Use this instead of wrapping <Button> in
 * <Link>: nesting a <button> inside an <a> is invalid HTML and creates two tab
 * stops for one action.
 */
export function ButtonLink({
  variant = 'secondary',
  size = 'md',
  leftIcon,
  rightIcon,
  block,
  className,
  children,
  ...rest
}: ButtonLinkProps) {
  const iconSize = size === 'lg' ? 20 : 16;
  return (
    <Link className={buttonClasses(variant, size, block, `btn--link ${className ?? ''}`.trim())} {...rest}>
      {leftIcon && <Icon icon={leftIcon} size={iconSize} />}
      <span>{children}</span>
      {rightIcon && <Icon icon={rightIcon} size={iconSize} />}
    </Link>
  );
}
