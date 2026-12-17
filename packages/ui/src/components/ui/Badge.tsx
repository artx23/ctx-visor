import type { ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger';

export interface BadgeProps {
  tone?: BadgeTone;
  children: ReactNode;
}

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: 'border-visor-border bg-visor-elevated text-visor-muted',
  accent: 'border-visor-accent/40 bg-visor-accent/10 text-visor-accent',
  ok: 'border-visor-ok/40 bg-visor-ok/10 text-visor-ok',
  warn: 'border-visor-warn/40 bg-visor-warn/10 text-visor-warn',
  danger: 'border-visor-danger/40 bg-visor-danger/10 text-visor-danger',
};

export function Badge({ tone = 'neutral', children }: BadgeProps) {
  return (
    <span
      className={`inline-flex items-center rounded border px-2 py-0.5 font-mono text-xs font-medium ${TONE_CLASSES[tone]}`}
    >
      {children}
    </span>
  );
}
