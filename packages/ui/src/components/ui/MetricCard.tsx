import type { ReactNode } from 'react';
import type { BadgeTone } from './Badge';

export interface MetricCardProps {
  label: string;
  value: string | number;
  sublabel?: ReactNode;
  tone?: BadgeTone;
}

const TONE_ACCENT_BORDER: Record<BadgeTone, string> = {
  neutral: 'border-visor-border',
  accent: 'border-visor-accent/35',
  ok: 'border-visor-ok/35',
  warn: 'border-visor-warn/40',
  danger: 'border-visor-danger/45',
};

const TONE_VALUE_COLOR: Record<BadgeTone, string> = {
  neutral: 'text-visor-fg',
  accent: 'text-visor-accent',
  ok: 'text-visor-ok',
  warn: 'text-visor-warn',
  danger: 'text-visor-danger',
};

export function MetricCard({ label, value, sublabel, tone = 'neutral' }: MetricCardProps) {
  return (
    <div
      className={`flex flex-col justify-between rounded-lg border bg-visor-surface px-3.5 py-2.5 ${TONE_ACCENT_BORDER[tone]}`}
    >
      <span className="font-mono text-[11px] font-medium tracking-wider text-visor-muted uppercase">
        {label}
      </span>
      <div className="mt-1 flex items-baseline justify-between gap-2">
        <span className={`font-mono text-xl font-semibold tabular-nums ${TONE_VALUE_COLOR[tone]}`}>
          {value}
        </span>
        {sublabel && <span className="font-mono text-[11px] text-visor-muted">{sublabel}</span>}
      </div>
    </div>
  );
}
