import { Badge } from '../../components/ui';
import { findUsageHints } from '../../lib/usage-hints';
import { useNow } from '../../lib/use-now';
import type { LocalSubscriptionUsage } from '../../types/studio';

/** Shown on the tab while a limit is used up or may run out before it resets. */
export function LimitBadge({ usage }: { usage: readonly LocalSubscriptionUsage[] }) {
  const nowMs = useNow();
  if (!findUsageHints(usage, nowMs).some((hint) => hint.kind === 'limit')) {
    return null;
  }
  return (
    <Badge tone="warn" dot>
      Limit
      <span className="visually-hidden"> warning</span>
    </Badge>
  );
}
