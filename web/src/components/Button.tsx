/**
 * Button (§7.1). Variants: primary | secondary | ghost | danger.
 * Loading state keeps the label AND shows an inline spinner (never spinner-only).
 * Disabled = 50% opacity + not-allowed (handled in CSS).
 */
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router-dom';
import type { LucideIcon } from 'lucide-react';
import { Icon } from './Icon';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'sm' | 'md' | 'lg';

function buttonClasses(variant: Variant, size: Size, block?: boolean, className?: string) {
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

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  /** Label shown while loading (defaults to children). */
  loadingLabel?: ReactNode;
  leftIcon?: LucideIcon;
  rightIcon?: LucideIcon;
  block?: boolean;
}

export function Button({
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
  ...rest
}: ButtonProps) {
  const classes = buttonClasses(variant, size, block, className);

  const iconSize = size === 'lg' ? 20 : 16;

  return (
    <button
      type={type}
      className={classes}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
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
}

interface ButtonLinkProps extends Omit<LinkProps, 'className'> {
  variant?: Variant;
  size?: Size;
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
