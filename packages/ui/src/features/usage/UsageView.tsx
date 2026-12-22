import { ChartColumn } from 'lucide-react';
import { useState } from 'react';
import {
  Badge,
  Button,
  EmptyState,
  formatSharePct,
  IconChip,
  SegmentedControl,
  StackedColumns,
} from '../../components/ui';
import { agentIcon } from '../../lib/domain-icons';
import { escapeVisualSpoofingText, formatInteger } from '../../lib/format';
import { findUsageHints, parseLocalDay } from '../../lib/usage-hints';
import { useNow } from '../../lib/use-now';
import type { LocalSessionReaderStatus, LocalSubscriptionUsage } from '../../types/studio';
import { HistoryProgress, isReadingHistory } from '../agent-sessions/HistoryProgress';
import { ModelTable, PriceNote } from '../agent-sessions/ModelUsageCard';
import { PlanLimits } from './PlanLimits';
import { SUBSCRIPTIONS } from './subscriptions';
import { UsageHints } from './UsageHints';

const METRICS = [
  { id: 'cost', label: 'Cost' },
  { id: 'calls', label: 'Calls' },
] as const;

export interface UsageViewProps {
  localReader: LocalSessionReaderStatus;
  usage: readonly LocalSubscriptionUsage[];
  onOpenSessions: () => void;
  onOpenSession: (sessionId: string) => void;
}

function sumCalls({ days }: LocalSubscriptionUsage): number {
  return days.reduce((sum, day) => sum + day.callCount, 0);
}

function sumCost({ days }: LocalSubscriptionUsage): number {
  return days.reduce((sum, day) => sum + day.listPriceUsd, 0);
}

function formatCalls(count: number): string {
  return `${formatInteger(count)} call${count === 1 ? '' : 's'}`;
}

export function UsageView({
  localReader,
  usage,
  onOpenSessions,
  onOpenSession,
}: UsageViewProps) {
  const nowMs = useNow();
  if (!localReader.enabled) {
    return (
      <EmptyState
        icon={<ChartColumn />}
        title="No usage to show yet"
        description="Connect your local sessions to see which models your subscriptions call."
        action={
          <Button variant="primary" size="md" onClick={onOpenSessions}>
            Go to Sessions
          </Button>
        }
      />
    );
  }

  const weekCost = usage.reduce((sum, subscription) => sum + sumCost(subscription), 0);
  return (
    <div className="flex flex-col gap-5">
      {isReadingHistory(localReader) && (
        <HistoryProgress
          reader={localReader}
          note="Each subscription appears here once all its sessions are read."
        />
      )}
      {usage.length > 0 && !isReadingHistory(localReader) && (
        <UsageHints
          hints={findUsageHints(usage, nowMs)}
          nowMs={nowMs}
          onOpenSession={onOpenSession}
        />
      )}
      {usage.length > 0 && <WeekCard usage={usage} weekCost={weekCost} nowMs={nowMs} />}
      {usage.map((subscription) => (
        <SubscriptionCard
          key={subscription.source}
          usage={subscription}
          weekCost={weekCost}
          nowMs={nowMs}
        />
      ))}
      {usage.length === 0 && !isReadingHistory(localReader) && (
        <EmptyState
          icon={<ChartColumn />}
          title="No sessions found"
          description="Start a task in one of your AI apps, or turn its sessions on in Diagnostics."
        />
      )}
    </div>
  );
}

function WeekCard({
  usage,
  weekCost,
  nowMs,
}: {
  usage: readonly LocalSubscriptionUsage[];
  weekCost: number;
  nowMs: number;
}) {
  const [chosenMetric, setMetric] = useState<(typeof METRICS)[number]['id']>('cost');
  const metric = weekCost > 0 ? chosenMetric : 'calls';
  const models = usage.flatMap((subscription) => subscription.models);
  // Just after midnight, or when a source cannot be read, one of them can still end yesterday.
  const [dates] = usage
    .map(({ days }) => days.map((day) => day.date))
    .sort((a, b) => b[0]!.localeCompare(a[0]!)) as [string[]];

  const columns = dates.map((date) => {
    const day = parseLocalDay(date);
    const isToday = day.toDateString() === new Date(nowMs).toDateString();
    return {
      id: date,
      label: isToday ? 'Today' : day.toLocaleDateString('en-GB', { weekday: 'short' }),
      title: day.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }),
      values: Object.fromEntries(
        usage.map(({ source, days }) => {
          const total = days.find((entry) => entry.date === date);
          return [source, (metric === 'cost' ? total?.listPriceUsd : total?.callCount) ?? 0];
        }),
      ),
    };
  });

  return (
    <section
      aria-label="Usage in the last 7 days"
      className="rounded-lg border border-visor-border bg-visor-surface p-4"
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-visor-fg">Last 7 days</h2>
          <p className="text-ui text-visor-muted">
            {metric === 'cost'
              ? 'Share of the cost of the whole week, by day and subscription'
              : 'Calls to models, by day and subscription'}
          </p>
        </div>
        {weekCost > 0 && (
          <SegmentedControl
            label="What the columns show"
            options={METRICS}
            value={metric}
            onChange={setMetric}
          />
        )}
      </div>
      <StackedColumns
        label={`${metric === 'cost' ? 'Share of cost' : 'Calls'} by day and subscription`}
        totalLabel="Last 7 days"
        series={usage.map(({ source }) => {
          const { label, color } = SUBSCRIPTIONS[source];
          const Icon = agentIcon(source);
          return { id: source, label, color, icon: <Icon /> };
        })}
        columns={columns}
        formatValue={(value) =>
          metric === 'cost' ? formatSharePct(value, weekCost) : formatInteger(value)
        }
      />
      {weekCost > 0 && <PriceNote modelUsage={models} />}
    </section>
  );
}

function SubscriptionCard({
  usage,
  weekCost,
  nowMs,
}: {
  usage: LocalSubscriptionUsage;
  weekCost: number;
  nowMs: number;
}) {
  const { source, models, limits } = usage;
  const { label } = SUBSCRIPTIONS[source];
  const Icon = agentIcon(source);
  const cost = sumCost(usage);
  return (
    <section
      aria-label={`${label} in the last 7 days`}
      className="rounded-lg border border-visor-border bg-visor-surface p-4"
    >
      <div className="flex flex-wrap items-center gap-3">
        <IconChip>
          <Icon />
        </IconChip>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-visor-fg">{label}</h3>
            {limits?.plan && (
              <Badge tone="neutral">
                <span>
                  <span className="capitalize">{escapeVisualSpoofingText(limits.plan)}</span> plan
                </span>
              </Badge>
            )}
          </div>
          <p className="text-ui text-visor-muted tabular-nums">
            {formatCalls(sumCalls(usage))}
            {cost > 0 && ` · ${formatSharePct(cost, weekCost)} of the week's cost`}
          </p>
        </div>
      </div>

      <div className="mt-4">
        {limits ? (
          <PlanLimits limits={limits} nowMs={nowMs} />
        ) : (
          <p className="text-ui text-visor-muted">
            Its logs do not say how much of the plan limit is used.
          </p>
        )}
      </div>

      {models.length > 0 && (
        <ModelTable
          modelUsage={models}
          costShare={(usd) => (weekCost > 0 ? formatSharePct(usd, weekCost) : undefined)}
        />
      )}
    </section>
  );
}
