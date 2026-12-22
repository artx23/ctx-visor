import type { ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger';

export interface BadgeProps {
  tone?: BadgeTone;
  dot?: boolean;
  pulse?: boolean;
  className?: string;
  children: ReactNode;
}

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: 'border-visor-border bg-visor-elevated text-visor-muted',
  accent: 'border-visor-accent-fill/40 bg-visor-accent-fill/10 text-visor-accent',
  ok: 'border-visor-ok-fill/40 bg-visor-ok-fill/10 text-visor-ok',
  warn: 'border-visor-warn-fill/40 bg-visor-warn-fill/10 text-visor-warn',
  danger: 'border-visor-danger-fill/40 bg-visor-danger-fill/10 text-visor-danger',
};

const DOT_CLASSES: Record<BadgeTone, string> = {
  neutral: 'bg-visor-muted',
  accent: 'bg-visor-accent-fill',
  ok: 'bg-visor-ok-fill',
  warn: 'bg-visor-warn-fill',
  danger: 'bg-visor-danger-fill',
};

export function Badge({
  tone = 'neutral',
  dot = false,
  pulse = false,
  className = '',
  children,
}: BadgeProps) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium whitespace-nowrap [&>svg]:size-3 [&>svg]:shrink-0 ${TONE_CLASSES[tone]} ${className}`.trim()}
    >
      {dot && (
        <span
          aria-hidden="true"
          className={`inline-block size-1.5 rounded-full ${DOT_CLASSES[tone]} ${pulse ? 'animate-pulse' : ''}`.trim()}
        />
      )}
      {children}
    </span>
  );
}
