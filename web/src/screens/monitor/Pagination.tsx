/** Client-side pager for the job grid: "51–100 of 132" + Previous / Next. */
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '../../components';
import { formatCount } from '../../lib/format';
import { pageCount, PAGE_SIZE } from './jobModel';

export function Pagination({
  page,
  total,
  onPage,
  size = PAGE_SIZE,
}: {
  page: number;
  total: number;
  onPage: (page: number) => void;
  size?: number;
}) {
  const pages = pageCount(total, size);
  if (pages <= 1) return null;
  const first = (page - 1) * size + 1;
  const last = Math.min(total, page * size);
  return (
    <nav className="monitor-pager" aria-label="Job pages">
      <span className="monitor-pager__range tabular-nums">
        {formatCount(first)}–{formatCount(last)} of {formatCount(total)}
      </span>
      <Button
        variant="ghost"
        size="sm"
        leftIcon={ChevronLeft}
        disabled={page <= 1}
        onClick={() => onPage(page - 1)}
      >
        Previous
      </Button>
      <span className="monitor-pager__page tabular-nums">
        Page {page} of {pages}
      </span>
      <Button
        variant="ghost"
        size="sm"
        rightIcon={ChevronRight}
        disabled={page >= pages}
        onClick={() => onPage(page + 1)}
      >
        Next
      </Button>
    </nav>
  );
}
