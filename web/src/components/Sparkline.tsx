/**
 * Sparkline — lightweight inline throughput chart. Pure SVG, no charting
 * dependency (keeps the bundle small for an edge-served admin app).
 *
 *  - Line in --color-accent-line (data in motion) with a faint gradient area;
 *    the gradient id comes from useId() so two charts never share one.
 *  - The SVG stretches to its box (preserveAspectRatio="none"), so the stroke
 *    uses vector-effect="non-scaling-stroke" and the last-point dot is an HTML
 *    overlay (an SVG circle would be squashed into an ellipse).
 *  - Start / peak / end labels under the plot, and a "View data" table in a
 *    <details> as the non-visual (and exact) alternative.
 */
import { useId } from 'react';
import { formatCount } from '../lib/format';

interface SparklineProps {
  data: number[];
  /** Timestamps aligned with `data` (ISO strings or Dates): start/end labels and the table's first column. */
  times?: ReadonlyArray<string | Date>;
  /** Value formatter for the peak label and the table. Default: grouped integer. */
  formatValue?: (v: number) => string;
  /** Time formatter. Default: UTC "HH:mm" within 36h, else "MMM d, HH:mm". */
  formatTime?: (d: Date) => string;
  /** Plot height in px. Default 48. */
  height?: number;
  /** Accessible name for the chart image (summarise the trend). */
  ariaLabel?: string;
  /** Caption for the data table. Default: `ariaLabel`. */
  tableCaption?: string;
  /** Column header for the values in the data table. Default "Value". */
  valueLabel?: string;
}

const WIDTH = 240;

const timeShort = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const dateTimeShort = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function toDate(t: string | Date | undefined): Date | null {
  if (t == null) return null;
  const d = t instanceof Date ? t : new Date(t);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function Sparkline({
  data,
  times,
  formatValue = formatCount,
  formatTime,
  height = 48,
  ariaLabel,
  tableCaption,
  valueLabel = 'Value',
}: SparklineProps) {
  const gradientId = `es-spark-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;

  if (data.length < 2) {
    return (
      <div className="sparkline">
        <svg
          className="sparkline__svg"
          viewBox={`0 0 ${WIDTH} ${height}`}
          preserveAspectRatio="none"
          style={{ height }}
          role="img"
          aria-label={ariaLabel}
        >
          <line
            x1="0"
            y1={height - 1}
            x2={WIDTH}
            y2={height - 1}
            stroke="var(--color-border)"
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      </div>
    );
  }

  const max = Math.max(...data, 1);
  const min = Math.min(...data, 0);
  const range = max - min || 1;
  const stepX = WIDTH / (data.length - 1);
  const points = data.map((v, i) => {
    const x = i * stepX;
    const y = height - 2 - ((v - min) / range) * (height - 4);
    return [x, y] as const;
  });

  const line = points
    .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`)
    .join(' ');
  const area = `${line} L${WIDTH},${height} L0,${height} Z`;
  const [lastX, lastY] = points[points.length - 1]!;

  const dates = times ? times.map((t) => toDate(t)) : null;
  const first = dates?.[0] ?? null;
  const last = dates?.[dates.length - 1] ?? null;
  const spanHours = first && last ? (last.getTime() - first.getTime()) / 3_600_000 : 0;
  const fmtTime =
    formatTime ?? ((d: Date) => (spanHours <= 36 ? timeShort : dateTimeShort).format(d));
  const peak = Math.max(...data);

  return (
    <div className="sparkline">
      <div className="sparkline__plot" style={{ height }}>
        <svg
          className="sparkline__svg"
          viewBox={`0 0 ${WIDTH} ${height}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={ariaLabel ?? 'Throughput sparkline'}
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--color-accent-line)" stopOpacity="0.24" />
              <stop offset="100%" stopColor="var(--color-accent-line)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={area} fill={`url(#${gradientId})`} />
          <path
            d={line}
            fill="none"
            stroke="var(--color-accent-line)"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
        <span
          className="sparkline__dot"
          aria-hidden="true"
          style={{ left: `${(lastX / WIDTH) * 100}%`, top: `${(lastY / height) * 100}%` }}
        />
      </div>
      <div className="sparkline__axis" aria-hidden="true">
        <span>{first ? fmtTime(first) : ''}</span>
        {peak > 0 && <span className="sparkline__peak">Peak {formatValue(peak)}</span>}
        <span>{last ? fmtTime(last) : ''}</span>
      </div>
      <details className="sparkline__data">
        <summary>View data</summary>
        <div className="sparkline__table-wrap">
          <table className="sparkline__table">
            <caption className="sr-only">{tableCaption ?? ariaLabel ?? 'Chart data'}</caption>
            <thead>
              <tr>
                <th scope="col">{dates ? 'Time (UTC)' : 'Point'}</th>
                <th scope="col" className="col-end">
                  {valueLabel}
                </th>
              </tr>
            </thead>
            <tbody>
              {data.map((v, i) => {
                const d = dates?.[i] ?? null;
                return (
                  <tr key={i}>
                    <th scope="row">
                      {d ? <time dateTime={d.toISOString()}>{fmtTime(d)}</time> : i + 1}
                    </th>
                    <td className="col-end tabular-nums">{formatValue(v)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
