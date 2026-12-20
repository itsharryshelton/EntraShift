/**
 * Card (§6.3). Optional header with title/subtitle + trailing actions slot.
 * A titled card is a <section> named by its title, which is a real heading
 * (`headingLevel`, default 2) so screen-reader users can jump between cards.
 */
import { useId, type ReactNode } from 'react';

export type HeadingLevel = 2 | 3 | 4 | 5 | 6;

interface CardProps {
  title?: ReactNode;
  /** Heading level for `title`. Default 2 (cards sit under the page h1). */
  headingLevel?: HeadingLevel;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  /** Remove body padding (for edge-to-edge data grids). */
  flush?: boolean;
  className?: string;
  bodyClassName?: string;
}

export function Card({
  title,
  headingLevel = 2,
  subtitle,
  actions,
  children,
  flush,
  className,
  bodyClassName,
}: CardProps) {
  const titleId = useId();
  const hasHeader = title || subtitle || actions;
  const Heading = `h${headingLevel}` as const;
  return (
    <section
      className={`card ${className ?? ''}`.trim()}
      aria-labelledby={title ? titleId : undefined}
    >
      {hasHeader && (
        <header className="card__header">
          <div className="card__heading">
            {title && (
              <Heading className="card__title" id={titleId}>
                {title}
              </Heading>
            )}
            {subtitle && <div className="card__subtitle">{subtitle}</div>}
          </div>
          {actions && <div className="row gap-2 wrap">{actions}</div>}
        </header>
      )}
      <div
        className={`card__body ${flush ? 'card__body--flush' : ''} ${bodyClassName ?? ''}`.trim()}
      >
        {children}
      </div>
    </section>
  );
}
