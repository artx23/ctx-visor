import type { ReactNode } from 'react';
import type { BadgeTone } from './Badge';

export interface IconChipProps {
  tone?: BadgeTone;
  /** A decorative icon: the text next to the chip must carry the meaning. */
  children: ReactNode;
}

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: 'bg-visor-elevated text-visor-muted',
  accent: 'bg-visor-accent-fill/12 text-visor-accent',
  ok: 'bg-visor-ok-fill/12 text-visor-ok',
  warn: 'bg-visor-warn-fill/12 text-visor-warn',
  danger: 'bg-visor-danger-fill/12 text-visor-danger',
};

export function IconChip({ tone = 'neutral', children }: IconChipProps) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex size-9 shrink-0 items-center justify-center rounded-lg [&>svg]:size-4.5 ${TONE_CLASSES[tone]}`}
    >
      {children}
    </span>
  );
}
