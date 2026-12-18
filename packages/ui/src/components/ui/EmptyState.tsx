import type { ReactNode } from 'react';

export interface EmptyStateProps {
  title: string;
  description: ReactNode;
  action?: ReactNode;
}

export function EmptyState({ title, description, action }: EmptyStateProps) {
  return (
    <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-visor-border bg-visor-surface/60 px-6 py-12 text-center">
      <p className="font-mono text-sm font-medium text-visor-fg">{title}</p>
      <div className="mt-1.5 max-w-md text-xs leading-relaxed text-visor-muted">{description}</div>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}
