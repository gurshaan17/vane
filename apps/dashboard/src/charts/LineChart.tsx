import { useId, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { clock, niceTicks } from '../format.js';
import { lastIndex, linePath, nearestIndex } from './geometry.js';
import { useWidth } from './useWidth.js';

export interface Series {
  key: string;
  label: string;
  /** A categorical slot variable, e.g. var(--series-1). */
  color: string;
  values: ReadonlyArray<number | null>;
}

const MARGIN = { top: 12, right: 76, bottom: 24, left: 56 };

/**
 * Time series on one shared y-axis. Hover or arrow keys move a crosshair that
 * reads out every series at that sample; the table view carries every value
 * without hovering.
 */
export function LineChart({
  title,
  times,
  series,
  format,
  height = 220,
}: {
  title: string;
  times: readonly number[];
  series: readonly Series[];
  format: (value: number) => string;
  height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const titleId = useId();
  const plotWidth = Math.max(10, width - MARGIN.left - MARGIN.right);
  const plotHeight = height - MARGIN.top - MARGIN.bottom;
  const max = Math.max(
    0,
    ...series.flatMap((s) => s.values.filter((v): v is number => v !== null)),
  );
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1];
  const count = times.length;
  const x = (index: number) =>
    count <= 1 ? plotWidth : (index / (count - 1)) * plotWidth;
  const y = (value: number) => plotHeight - (value / top) * plotHeight;

  // Direct end labels only when they would not collide; otherwise the legend carries identity.
  const ends = series
    .map((s) => {
      const index = lastIndex(s.values);
      return index < 0 ? null : { s, index, at: y(s.values[index]!) };
    })
    .filter((end) => end !== null)
    .sort((a, b) => a.at - b.at);
  const labelsFit = ends.every(
    (end, i) => i === 0 || end.at - ends[i - 1].at >= 14,
  );

  const move = (event: PointerEvent<SVGRectElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    setActive(nearestIndex(event.clientX - box.left, count, box.width));
  };
  const key = (event: KeyboardEvent) => {
    if (!count) return;
    const current = active ?? count - 1;
    const next =
      event.key === 'ArrowLeft'
        ? Math.max(0, current - 1)
        : event.key === 'ArrowRight'
          ? Math.min(count - 1, current + 1)
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? count - 1
              : undefined;
    if (event.key === 'Escape') setActive(null);
    if (next === undefined) return;
    event.preventDefault();
    setActive(next);
  };

  const tooltipLeft =
    active === null
      ? 0
      : MARGIN.left + x(active) + (x(active) > plotWidth * 0.6 ? -12 : 12);

  return (
    <figure className="chart">
      <figcaption className="chart-head">
        <span id={titleId} className="chart-title">
          {title}
        </span>
        <ul className="legend" aria-label="Series">
          {series.map((s) => (
            <li key={s.key}>
              <span className="line-key" style={{ background: s.color }} />
              {s.label}
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="link-button"
          onClick={() => setTable((value) => !value)}
          aria-expanded={table}
        >
          {table ? 'Hide table' : 'Show table'}
        </button>
      </figcaption>
      <div
        ref={ref}
        className="chart-plot"
        tabIndex={count ? 0 : -1}
        role="group"
        aria-labelledby={titleId}
        aria-describedby={`${titleId}-hint`}
        onKeyDown={key}
        onBlur={() => setActive(null)}
      >
        <span id={`${titleId}-hint`} className="visually-hidden">
          Use the left and right arrow keys to read values over time.
        </span>
        <svg width={width} height={height} aria-hidden="true">
          <g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
            {ticks.map((tick) => (
              <g key={tick} transform={`translate(0,${y(tick)})`}>
                <line
                  x2={plotWidth}
                  className={tick === 0 ? 'axis-base' : 'grid'}
                />
                <text x={-8} dy="0.32em" className="tick" textAnchor="end">
                  {format(tick)}
                </text>
              </g>
            ))}
            {count > 1 &&
              [0, count - 1].map((index) => (
                <text
                  key={index}
                  x={x(index)}
                  y={plotHeight + 17}
                  className="tick"
                  textAnchor={index === 0 ? 'start' : 'end'}
                >
                  {clock(times[index])}
                </text>
              ))}
            {series.map((s) => (
              <path
                key={s.key}
                d={linePath(s.values, x, y)}
                className="series-line"
                style={{ stroke: s.color }}
              />
            ))}
            {active === null &&
              ends.map((end) => (
                <g key={end.s.key}>
                  <circle
                    cx={x(end.index)}
                    cy={end.at}
                    r={4}
                    className="marker"
                    style={{ fill: end.s.color }}
                  />
                  {labelsFit && (
                    <text
                      x={x(end.index) + 10}
                      y={end.at}
                      dy="0.32em"
                      className="end-label"
                    >
                      {end.s.label} {format(end.s.values[end.index]!)}
                    </text>
                  )}
                </g>
              ))}
            {active !== null && (
              <g>
                <line
                  x1={x(active)}
                  x2={x(active)}
                  y2={plotHeight}
                  className="crosshair"
                />
                {series.map((s) => {
                  const value = s.values[active];
                  return value === null || value === undefined ? null : (
                    <circle
                      key={s.key}
                      cx={x(active)}
                      cy={y(value)}
                      r={4}
                      className="marker"
                      style={{ fill: s.color }}
                    />
                  );
                })}
              </g>
            )}
            <rect
              width={plotWidth}
              height={plotHeight}
              fill="transparent"
              onPointerMove={move}
              onPointerLeave={() => setActive(null)}
            />
          </g>
        </svg>
        {active !== null && (
          <div
            className="tooltip"
            role="status"
            style={{
              left: tooltipLeft,
              top: MARGIN.top,
              transform:
                x(active) > plotWidth * 0.6 ? 'translateX(-100%)' : undefined,
            }}
          >
            <div className="tooltip-time">{clock(times[active])}</div>
            {series.map((s) => {
              const value = s.values[active];
              return (
                <div key={s.key} className="tooltip-row">
                  <span className="line-key" style={{ background: s.color }} />
                  <strong>
                    {value === null || value === undefined
                      ? 'no data'
                      : format(value)}
                  </strong>
                  <span className="muted">{s.label}</span>
                </div>
              );
            })}
          </div>
        )}
        {count === 0 && <p className="chart-empty muted">Waiting for data</p>}
      </div>
      {table && (
        <div className="table-scroll">
          <table className="data-table">
            <caption className="visually-hidden">{title}</caption>
            <thead>
              <tr>
                <th scope="col">Time</th>
                {series.map((s) => (
                  <th key={s.key} scope="col" className="num">
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {times
                .map((at, index) => ({ at, index }))
                .reverse()
                .map(({ at, index }) => (
                  <tr key={at}>
                    <td>{clock(at)}</td>
                    {series.map((s) => {
                      const value = s.values[index];
                      return (
                        <td key={s.key} className="num">
                          {value === null || value === undefined
                            ? '—'
                            : format(value)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
    </figure>
  );
}
