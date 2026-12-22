import type { ReactNode } from 'react';
import type { BadgeTone } from './Badge';
import { IconChip } from './IconChip';

export interface MetricCardProps {
  label: string;
  value: string | number;
  sublabel?: ReactNode;
  tone?: BadgeTone;
  icon?: ReactNode;
}

const TONE_ACCENT_BORDER: Record<BadgeTone, string> = {
  neutral: 'border-visor-border',
  accent: 'border-visor-accent-fill/35',
  ok: 'border-visor-ok-fill/35',
  warn: 'border-visor-warn-fill/40',
  danger: 'border-visor-danger-fill/45',
};

const TONE_VALUE_COLOR: Record<BadgeTone, string> = {
  neutral: 'text-visor-fg',
  accent: 'text-visor-accent',
  ok: 'text-visor-ok',
  warn: 'text-visor-warn',
  danger: 'text-visor-danger',
};

export function MetricCard({ label, value, sublabel, tone = 'neutral', icon }: MetricCardProps) {
  return (
    <div
      className={`flex h-full items-start justify-between gap-3 rounded-lg border bg-visor-surface px-4 py-3 ${TONE_ACCENT_BORDER[tone]}`}
    >
      <div className="flex min-w-0 flex-col">
        <span className="text-ui font-medium text-visor-muted">{label}</span>
        <span className={`mt-0.5 text-2xl font-semibold tabular-nums ${TONE_VALUE_COLOR[tone]}`}>
          {value}
        </span>
        {sublabel && <span className="mt-0.5 text-ui text-visor-muted">{sublabel}</span>}
      </div>
      {icon && <IconChip tone={tone}>{icon}</IconChip>}
    </div>
  );
}
