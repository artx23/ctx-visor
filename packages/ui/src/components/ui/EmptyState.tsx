import type { ReactNode } from 'react';
import { IconChip } from './IconChip';

export interface EmptyStateProps {
  title: string;
  description: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
}

export function EmptyState({ title, description, action, icon }: EmptyStateProps) {
  return (
    <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-visor-border bg-visor-surface/60 px-6 py-12 text-center">
      {icon && (
        <div className="mb-3">
          <IconChip>{icon}</IconChip>
        </div>
      )}
      <p className="text-base font-medium text-visor-fg">{title}</p>
      <div className="mt-1.5 max-w-md text-sm leading-relaxed text-visor-muted">{description}</div>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}
