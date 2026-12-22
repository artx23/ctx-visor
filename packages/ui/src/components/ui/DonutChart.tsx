import { useState } from 'react';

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
}

export interface DonutChartProps {
  label: string;
  segments: readonly DonutSegment[];
  centerValue: string;
  centerLabel: string;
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
  return pct === 0 ? '<1%' : `${pct}%`;
}

export function DonutChart({ label, segments, centerValue, centerLabel }: DonutChartProps) {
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

      <ul className="w-full min-w-0 flex-1">
        {segments.map((segment) => (
          <li
            key={segment.id}
            onPointerEnter={() => setActiveId(segment.id)}
            className={`flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm transition-colors ${
              active?.id === segment.id ? 'bg-visor-elevated' : ''
            }`}
          >
            <span
              aria-hidden="true"
              className="size-3 shrink-0 rounded-sm"
              style={{ backgroundColor: segment.color }}
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-visor-fg">{segment.label}</span>
              {segment.hint && (
                <span className="block text-ui text-visor-muted">{segment.hint}</span>
              )}
            </span>
            <span className="shrink-0 text-visor-muted tabular-nums">{segment.valueText}</span>
            <span className="w-11 shrink-0 text-right font-semibold text-visor-fg tabular-nums">
              {formatSharePct(segment.value, total)}
            </span>
          </li>
        ))}
      </ul>
    </figure>
  );
}
