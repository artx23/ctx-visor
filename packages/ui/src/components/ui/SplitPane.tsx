import type { ReactNode } from 'react';

export interface SplitPaneProps {
  primary: ReactNode;
  secondary?: ReactNode;
  secondaryLabel?: string;
  className?: string;
}

export function SplitPane({
  primary,
  secondary,
  secondaryLabel = 'Selected item details',
  className = '',
}: SplitPaneProps) {
  if (!secondary) {
    return <div className={className}>{primary}</div>;
  }

  return (
    <div
      className={`grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(340px,440px)] ${className}`.trim()}
    >
      <div className="min-w-0">{primary}</div>
      <aside aria-label={secondaryLabel} className="min-w-0 lg:sticky lg:top-4">
        {secondary}
      </aside>
    </div>
  );
}
