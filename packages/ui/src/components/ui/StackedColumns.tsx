import { useState, type ReactNode } from 'react';

export interface ColumnSeries {
  id: string;
  label: string;
  /** Any CSS color, usually a `--color-visor-chart-*` token. */
  color: string;
  icon?: ReactNode;
}

export interface StackedColumn {
  id: string;
  /** Short text under the column. */
  label: string;
  /** Full name, shown while the column is active. */
  title: string;
  values: Readonly<Record<string, number>>;
}

export interface StackedColumnsProps {
  label: string;
  /** Names the sum of all columns in the legend. */
  totalLabel: string;
  series: readonly ColumnSeries[];
  columns: readonly StackedColumn[];
  formatValue: (value: number) => string;
}

/** The legend lists the sums of all columns, or of the one that is pointed at or selected. */
export function StackedColumns({
  label,
  totalLabel,
  series,
  columns,
  formatValue,
}: StackedColumnsProps) {
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const valueOf = (column: StackedColumn, id: string) => Math.max(0, column.values[id] ?? 0);
  const sumOf = (column: StackedColumn) =>
    series.reduce((sum, s) => sum + valueOf(column, s.id), 0);
  const highest = Math.max(...columns.map(sumOf), 0);
  const active = columns.find((column) => column.id === (hoveredId ?? selectedId));
  const listed = active ? [active] : columns;

  return (
    <figure
      aria-label={label}
      className="flex flex-col gap-x-10 gap-y-5 lg:flex-row lg:items-center"
    >
      <div
        className="flex h-52 min-w-0 items-stretch gap-1 sm:gap-3 lg:flex-1"
        onPointerLeave={() => setHoveredId(null)}
      >
        {columns.map((column) => {
          const sum = sumOf(column);
          const parts = series.filter((s) => valueOf(column, s.id) > 0);
          const split = parts.map((s) => `${s.label} ${formatValue(valueOf(column, s.id))}`);
          return (
            <button
              key={column.id}
              type="button"
              aria-pressed={column.id === selectedId}
              aria-label={[`${column.title}: ${formatValue(sum)}`, ...split].join(', ')}
              onPointerEnter={() => setHoveredId(column.id)}
              // A pointer that rests on another column must not hide what the keyboard selects.
              onFocus={() => setHoveredId(null)}
              onClick={() => setSelectedId(column.id === selectedId ? null : column.id)}
              className={`flex min-w-0 flex-1 cursor-pointer flex-col items-center gap-1 rounded-md px-0.5 py-1.5 transition-[background-color,opacity] focus-visible:outline-2 focus-visible:outline-visor-accent ${
                column.id === active?.id ? 'bg-visor-elevated' : ''
              } ${active && column.id !== active.id ? 'opacity-55' : ''}`}
            >
              <span className="flex min-h-0 w-full flex-1 flex-col items-center justify-end gap-1">
                <span className="text-xs font-semibold text-visor-fg tabular-nums">
                  {formatValue(sum)}
                </span>
                <span
                  className={`flex w-full max-w-12 flex-col-reverse gap-0.5 overflow-hidden rounded-t ${
                    sum > 0 ? 'min-h-0.5' : ''
                  }`}
                  // The number above the highest column needs its own room.
                  style={{ height: highest > 0 ? `${(sum / highest) * 85}%` : 0 }}
                >
                  {parts.map((s) => (
                    <span
                      key={s.id}
                      className="min-h-0.5 basis-0"
                      // Growth factors that add up to less than 1 would leave the column short.
                      style={{ flexGrow: valueOf(column, s.id) / sum, backgroundColor: s.color }}
                    />
                  ))}
                </span>
              </span>
              <span className="w-full border-t border-visor-border pt-1 text-xs whitespace-nowrap text-visor-muted">
                {column.label}
              </span>
            </button>
          );
        })}
      </div>

      <div className="w-full lg:w-72">
        <div className="flex items-baseline justify-between gap-3 px-2 pb-1.5 text-sm">
          <span className="font-semibold text-visor-fg">{active?.title ?? totalLabel}</span>
          <span className="font-semibold text-visor-fg tabular-nums">
            {formatValue(listed.reduce((sum, column) => sum + sumOf(column), 0))}
          </span>
        </div>
        <ul>
          {series.map((s) => (
            <li key={s.id} className="flex items-center gap-2.5 px-2 py-1.5 text-sm">
              <span
                aria-hidden="true"
                className="size-3 shrink-0 rounded-sm"
                style={{ backgroundColor: s.color }}
              />
              {s.icon && (
                <span aria-hidden="true" className="shrink-0 text-visor-muted [&>svg]:size-4">
                  {s.icon}
                </span>
              )}
              <span className="min-w-0 flex-1 truncate text-visor-fg">{s.label}</span>{' '}
              <span className="font-semibold text-visor-fg tabular-nums">
                {formatValue(listed.reduce((sum, column) => sum + valueOf(column, s.id), 0))}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </figure>
  );
}
