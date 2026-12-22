import type { BadgeTone } from './Badge';

export interface ProgressBarProps {
  value: number;
  max?: number;
  valueText?: string;
  tone?: BadgeTone;
  /** Overrides the tone, e.g. to match a chart slice. */
  color?: string;
  label: string;
  className?: string;
}

const FILL_CLASSES: Record<BadgeTone, string> = {
  neutral: 'bg-visor-muted',
  accent: 'bg-visor-accent-fill',
  ok: 'bg-visor-ok-fill',
  warn: 'bg-visor-warn-fill',
  danger: 'bg-visor-danger-fill',
};

export function ProgressBar({
  value,
  max = 100,
  valueText,
  tone = 'accent',
  color,
  label,
  className = '',
}: ProgressBarProps) {
  const safeMax = Number.isFinite(max) && max > 0 ? max : 100;
  const safeVal = Number.isFinite(value) ? Math.max(0, Math.min(safeMax, value)) : 0;
  const pct = Math.max(0, Math.min(100, (safeVal / safeMax) * 100));

  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={Math.max(1, Math.round(safeMax))}
      aria-valuenow={Math.round(safeVal)}
      aria-valuetext={valueText}
      className={`h-2 w-full overflow-hidden rounded-full bg-visor-hover ${className}`.trim()}
    >
      <div
        className={`h-full rounded-full transition-[width] duration-150 ${color ? '' : FILL_CLASSES[tone]}`}
        style={{ width: `${pct}%`, backgroundColor: color }}
      />
    </div>
  );
}
