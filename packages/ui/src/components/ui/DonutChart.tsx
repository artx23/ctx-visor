import { type ReactNode, useState } from 'react';

export interface DonutSegment {
  id: string;
  label: string;
  value: number;
  /** Any CSS color, normally a `var(--color-visor-chart-*)` token. */
  color: string;
  /** Formatted value, always visible in the legend so nothing depends on hover or color. */
  valueText: string;
  /** Optional second line under the label. */
  hint?: string;
  /** A decorative icon: the label must carry the meaning. */
  icon?: ReactNode;
  /** The figure for `extraColumnLabel`. */
  extraText?: string;
}

export interface DonutChartProps {
  label: string;
  segments: readonly DonutSegment[];
  centerValue: string;
  centerLabel: string;
  /** Adds a column after the share, e.g. to compare it with a share of something else. */
  extraColumnLabel?: string;
  /** Heading of the share column. Needed once there is another one to tell it from. */
  shareColumnLabel?: string;
}

const SIZE = 120;
const STROKE = 17;
const RADIUS = (SIZE - STROKE) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const GAP = 1.5;
const MIN_ARC = 1;

export function formatSharePct(value: number, total: number): string {
  if (!(total > 0) || !(value > 0)) {
    return '0%';
  }
  const pct = Math.round((value / total) * 100);
  if (pct === 0) {
    return '<1%';
  }
  // Sums of the same numbers in another order can differ in the last digit.
  return pct === 100 && total - value > total * 1e-9 ? '>99%' : `${pct}%`;
}

export function DonutChart({
  label,
  segments,
  centerValue,
  centerLabel,
  extraColumnLabel,
  shareColumnLabel,
}: DonutChartProps) {
  const [activeId, setActiveId] = useState<string | null>(null);

  const total = segments.reduce((sum, s) => sum + Math.max(0, s.value), 0);
  const visible = segments.filter((s) => s.value > 0);
  const gap = visible.length > 1 ? GAP : 0;
  const active = segments.find((s) => s.id === activeId);

  // Every slice gets a minimum arc first and shares the rest, so tiny slices are never covered.
  const shared = Math.max(0, CIRCUMFERENCE - visible.length * (MIN_ARC + gap));
  let cursor = 0;
  const arcs = visible.map((segment) => {
    const start = cursor + gap / 2;
    const length = MIN_ARC + (segment.value / total) * shared;
    cursor += length + gap;
    return { segment, start, length };
  });

  return (
    <figure
      aria-label={label}
      className="flex flex-col items-center gap-x-8 gap-y-4 sm:flex-row"
      onPointerLeave={() => setActiveId(null)}
    >
      <div className="relative size-40 shrink-0">
        {/* Hidden from assistive tech: the legend lists every name, value and share as text. */}
        <svg
          aria-hidden="true"
          viewBox={`0 0 ${SIZE} ${SIZE}`}
          className="size-full -rotate-90"
          fill="none"
        >
          {arcs.length === 0 && (
            <circle
              cx={SIZE / 2}
              cy={SIZE / 2}
              r={RADIUS}
              strokeWidth={STROKE}
              className="stroke-visor-hover"
            />
          )}
          {arcs.map(({ segment, start, length }) => (
            <circle
              key={segment.id}
              cx={SIZE / 2}
              cy={SIZE / 2}
              r={RADIUS}
              stroke={segment.color}
              strokeWidth={STROKE}
              strokeDasharray={`${length} ${CIRCUMFERENCE - length}`}
              strokeDashoffset={-start}
              onPointerEnter={() => setActiveId(segment.id)}
              className={`transition-[stroke-dasharray,stroke-dashoffset,opacity] duration-300 [pointer-events:stroke] ${
                active && active.id !== segment.id ? 'opacity-30' : ''
              }`}
            />
          ))}
        </svg>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-8 text-center">
          <span className="text-2xl leading-tight font-semibold text-visor-fg">
            {active ? formatSharePct(active.value, total) : centerValue}
          </span>
          <span className="line-clamp-2 text-xs text-visor-muted">
            {active ? active.label : centerLabel}
          </span>
        </div>
      </div>

      <div className="w-full min-w-0 flex-1">
        {extraColumnLabel && (
          // Hidden from assistive tech: every row repeats the names of its figures.
          <div
            aria-hidden="true"
            className="flex justify-end gap-2.5 px-2 pb-1 text-right text-xs text-visor-muted"
          >
            <span className="w-12">{shareColumnLabel}</span>
            <span className="w-12">{extraColumnLabel}</span>
          </div>
        )}
        <ul>
          {segments.map((segment) => (
            <li
              key={segment.id}
              onPointerEnter={() => setActiveId(segment.id)}
              className={`flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm transition-colors ${
                extraColumnLabel ? 'flex-wrap sm:flex-nowrap' : ''
              } ${active?.id === segment.id ? 'bg-visor-elevated' : ''}`}
            >
              <span
                aria-hidden="true"
                className="size-3 shrink-0 rounded-sm"
                style={{ backgroundColor: segment.color }}
              />
              {segment.icon && (
                <span aria-hidden="true" className="shrink-0 text-visor-muted [&>svg]:size-4">
                  {segment.icon}
                </span>
              )}
              {/* On a phone the wide basis moves a longer set of figures to a line of its own. */}
              <span
                className={`min-w-0 flex-1 ${extraColumnLabel ? 'basis-2/3 sm:basis-0' : ''}`}
              >
                <span className="block truncate font-medium text-visor-fg">{segment.label}</span>
                {segment.hint && (
                  <span className="block text-ui text-visor-muted">{segment.hint}</span>
                )}
              </span>
              <span className="ml-auto flex shrink-0 gap-2.5 tabular-nums">
                <span className="text-visor-muted">{segment.valueText}</span>{' '}
                <span className="w-12 text-right font-semibold text-visor-fg">
                  {extraColumnLabel && <span className="sr-only">{shareColumnLabel}: </span>}
                  {formatSharePct(segment.value, total)}
                </span>{' '}
                {extraColumnLabel && (
                  <span className="w-12 text-right font-semibold text-visor-fg">
                    <span className="sr-only">{extraColumnLabel}: </span>
                    {segment.extraText}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </figure>
  );
}
