import { useWidth } from './useWidth.js';
import { lastIndex, linePath } from './geometry.js';

/**
 * A trend line for a stat tile. The value it trends is printed beside it, so
 * the sparkline itself is decorative to assistive technology.
 */
export function Sparkline({
  values,
  height = 32,
  min = 0,
}: {
  values: ReadonlyArray<number | null>;
  height?: number;
  min?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>(160);
  const present = values.filter((v): v is number => v !== null);
  const max = Math.max(min, ...present);
  const span = max - min || 1;
  const pad = 5;
  const x = (index: number) =>
    values.length <= 1
      ? width - pad
      : pad + (index / (values.length - 1)) * (width - pad * 2);
  const y = (value: number) =>
    height - pad - ((value - min) / span) * (height - pad * 2);
  const end = lastIndex(values);
  return (
    <div ref={ref} className="sparkline" aria-hidden="true">
      <svg width={width} height={height}>
        <path d={linePath(values, x, y)} className="spark-line" />
        {end >= 0 && (
          <circle
            cx={x(end)}
            cy={y(values[end]!)}
            r={4}
            className="spark-dot"
          />
        )}
      </svg>
    </div>
  );
}
