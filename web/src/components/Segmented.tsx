/**
 * Segmented filter: a small group of toggle buttons (aria-pressed) for
 * mutually exclusive views such as "Active / Failed / Completed / All".
 */
interface SegmentedOption<V extends string> {
  value: V;
  label: string;
  count?: number;
}

interface SegmentedProps<V extends string> {
  label: string;
  value: V;
  options: SegmentedOption<V>[];
  onChange: (value: V) => void;
}

export function Segmented<V extends string>({ label, value, options, onChange }: SegmentedProps<V>) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className="segmented__btn"
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
        >
          {o.label}
          {o.count != null && <span className="segmented__count">{o.count}</span>}
        </button>
      ))}
    </div>
  );
}
