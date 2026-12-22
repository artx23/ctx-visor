import {
  Bot,
  Coins,
  Cpu,
  FilePlus,
  Gauge,
  History,
  PenLine,
  Repeat,
  Signal,
  SignalHigh,
  SignalLow,
  SignalMedium,
  SignalZero,
  type LucideIcon,
} from 'lucide-react';
import { useId } from 'react';
import { Button, DonutChart, formatSharePct, ProgressBar } from '../../components/ui';
import { escapeVisualSpoofingText, formatInteger, formatTokensCompact } from '../../lib/format';
import { sumListPrices, totalUsd } from '../../lib/list-price';
import type { LocalModelUsage, LocalSessionSummary } from '../../types/studio';

const EFFORT_ICONS: Readonly<Record<string, LucideIcon>> = {
  minimal: SignalZero,
  low: SignalLow,
  medium: SignalMedium,
  high: SignalHigh,
  xhigh: Signal,
  max: Signal,
};

export interface ModelUsageCardProps {
  session: LocalSessionSummary;
  /** Empty until the details of the session are loaded. */
  modelUsage: readonly LocalModelUsage[];
  /** Set for a background thread; opens the session its calls are counted in. */
  onOpenParent?: () => void;
}

function countOf(count: number, noun: string): string {
  return `${formatInteger(count)} ${noun}${count === 1 ? '' : 's'}`;
}

function modelName({ model }: LocalModelUsage): string {
  return model ? escapeVisualSpoofingText(model) : 'Not named in the log';
}

export function ModelUsageCard({ session, modelUsage, onOpenParent }: ModelUsageCardProps) {
  const { tokens, lastContextWindowTokens = 0 } = session;
  const newContextTokens = tokens.newInputTokens + tokens.cacheWriteTokens;
  const price = sumListPrices(modelUsage);
  const costShare = (usd: number) => (price ? formatSharePct(usd, totalUsd(price)) : undefined);

  return (
    <section
      aria-label="Model token breakdown"
      className="rounded-lg border border-visor-border bg-visor-surface p-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-visor-fg">Where the model tokens went</h3>
        {lastContextWindowTokens > 0 && (
          <span className="text-ui text-visor-muted tabular-nums">
            Current chat context: ~{formatTokensCompact(lastContextWindowTokens)} tokens
          </span>
        )}
      </div>
      {onOpenParent && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-ui text-visor-muted">
          Another session started this one in the background and already includes its calls.
          <Button variant="secondary" size="xs" onClick={onOpenParent}>
            Open that session
          </Button>
        </div>
      )}

      <div className="mt-4">
        <DonutChart
          label="Model tokens by type"
          centerValue={formatTokensCompact(tokens.totalModelTokens)}
          centerLabel="tokens in all API calls"
          shareColumnLabel="Tokens"
          extraColumnLabel={price ? 'Cost' : undefined}
          segments={[
            {
              id: 'new',
              label: 'New context',
              hint: 'Your prompts, files and tool results (input + cache write)',
              icon: <FilePlus />,
              value: newContextTokens,
              color: 'var(--color-visor-chart-1)',
              valueText: formatInteger(newContextTokens),
              extraText: price ? costShare(price.newContextUsd) : undefined,
            },
            {
              id: 'output',
              label: 'Output',
              hint: 'Written by the model',
              icon: <PenLine />,
              value: tokens.outputTokens,
              color: 'var(--color-visor-chart-4)',
              valueText: formatInteger(tokens.outputTokens),
              extraText: price ? costShare(price.outputUsd) : undefined,
            },
            {
              id: 'cached',
              label: 'Cached history',
              hint: 'Earlier conversation, re-read from the cache at a much lower price',
              icon: <History />,
              value: tokens.cacheReadTokens,
              color: 'var(--color-visor-chart-3)',
              valueText: formatInteger(tokens.cacheReadTokens),
              extraText: price ? costShare(price.cachedUsd) : undefined,
            },
          ]}
        />
      </div>

      {modelUsage.length > 0 && <ModelTable modelUsage={modelUsage} costShare={costShare} />}
      {price && <PriceNote modelUsage={modelUsage} />}
    </section>
  );
}

export function ModelTable({
  modelUsage,
  costShare,
}: {
  modelUsage: readonly LocalModelUsage[];
  costShare: (usd: number) => string | undefined;
}) {
  const headingId = useId();
  const callCount = modelUsage.reduce((sum, usage) => sum + usage.callCount, 0);
  const subagentCallCount = modelUsage.reduce((sum, usage) => sum + usage.subagentCallCount, 0);
  const hasPrices = modelUsage.some((usage) => usage.listPrice);

  return (
    <div className="mt-5 border-t border-visor-border pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 id={headingId} className="text-sm font-semibold text-visor-fg">
          Which models were called
        </h4>
        <span className="text-ui text-visor-muted tabular-nums">
          {countOf(callCount, 'call')}
          {subagentCallCount > 0 && `, ${formatInteger(subagentCallCount)} by subagents`}
        </span>
      </div>

      <div tabIndex={0} role="region" aria-labelledby={headingId} className="mt-2 overflow-x-auto">
        <table aria-labelledby={headingId} className="w-full min-w-[640px] text-left text-sm">
          <thead>
            <tr className="text-xs text-visor-muted">
              <HeaderCell icon={Cpu}>Model</HeaderCell>
              <HeaderCell icon={Repeat}>Calls</HeaderCell>
              <HeaderCell icon={Gauge}>Reasoning effort</HeaderCell>
              <HeaderCell icon={Bot}>By subagents</HeaderCell>
              {hasPrices && <HeaderCell icon={Coins}>Cost</HeaderCell>}
            </tr>
          </thead>
          <tbody>
            {modelUsage.map((usage) => (
              <tr key={usage.model ?? ''} className="border-t border-visor-border/60 align-top">
                <th scope="row" className="py-2 pr-4 font-medium break-words text-visor-fg">
                  {modelName(usage)}
                </th>
                <td className="py-2 pr-4">
                  <div className="flex items-center gap-2.5">
                    {/* A fixed width, or bars of different rows could not be compared. */}
                    <div className="w-16 shrink-0 sm:w-24">
                      <ProgressBar
                        value={usage.callCount}
                        max={callCount}
                        label={`Share of calls to ${modelName(usage)}`}
                        valueText={formatSharePct(usage.callCount, callCount)}
                      />
                    </div>
                    <span className="text-visor-fg tabular-nums">
                      {formatInteger(usage.callCount)}
                    </span>
                  </div>
                </td>
                <td className="py-2 pr-4">
                  <EffortList usage={usage} />
                </td>
                <td className="py-2 pr-4 text-visor-muted tabular-nums">
                  {usage.subagentCallCount > 0
                    ? `${formatInteger(usage.subagentCallCount)} of ${formatInteger(usage.callCount)}`
                    : 'None'}
                </td>
                {hasPrices && (
                  <td className="py-2 font-semibold text-visor-fg tabular-nums">
                    {usage.listPrice ? (
                      costShare(totalUsd(usage.listPrice))
                    ) : (
                      <span className="font-normal text-visor-muted">Unknown</span>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function HeaderCell({ icon: Icon, children }: { icon: LucideIcon; children: string }) {
  return (
    <th scope="col" className="py-1.5 pr-4 font-medium whitespace-nowrap">
      <span className="inline-flex items-center gap-1.5">
        <Icon aria-hidden="true" className="size-3.5" />
        {children}
      </span>
    </th>
  );
}

function EffortList({ usage }: { usage: LocalModelUsage }) {
  if (usage.efforts.length === 0) {
    return <span className="text-visor-muted">Unknown</span>;
  }
  // One level for every call needs no number: it would only repeat the call count.
  const isOnlyLevel = usage.efforts[0]!.callCount === usage.callCount;
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1">
      {usage.efforts.map(({ effort, callCount }) => {
        const Icon = EFFORT_ICONS[effort] ?? Gauge;
        return (
          <li key={effort} className="inline-flex items-center gap-1.5 text-visor-fg">
            <Icon aria-hidden="true" className="size-4 text-visor-accent" />
            {effort}{' '}
            {!isOnlyLevel && (
              <span className="text-visor-muted tabular-nums">{formatInteger(callCount)}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function PriceNote({ modelUsage }: { modelUsage: readonly LocalModelUsage[] }) {
  const unpriced = modelUsage.filter((usage) => !usage.listPrice);
  const sumTokens = (usages: readonly LocalModelUsage[]) =>
    usages.reduce((sum, usage) => sum + usage.tokens.totalModelTokens, 0);
  const leftOutShare = formatSharePct(sumTokens(unpriced), sumTokens(modelUsage));
  const names = unpriced.map((usage) =>
    usage.model ? modelName(usage) : 'calls with no model name',
  );
  const leftOutNames = Array.from(new Set(names)).join(', ');
  return (
    <p className="mt-3 text-ui text-visor-muted">
      Cost is an estimate from public API prices, not your subscription quota.
      {unpriced.length > 0 &&
        ` It leaves out ${leftOutShare} of the tokens: no price is known for ${leftOutNames}.`}
    </p>
  );
}
