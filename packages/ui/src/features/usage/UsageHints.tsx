import { CircleCheck, Gauge, MessagesSquare, TrendingUp } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { Button, formatSharePct, IconChip } from '../../components/ui';
import {
  escapeVisualSpoofingText,
  formatInteger,
  formatRelativeAgo,
  formatTokensCompact,
} from '../../lib/format';
import type { UsageHint } from '../../lib/usage-hints';
import { formatLimitTime, limitName } from './PlanLimits';
import { SUBSCRIPTIONS } from './subscriptions';

/** Every call sends the whole conversation again, so a long one makes each call more expensive. */
const LONG_CONTEXT_TOKENS = 200_000;

export function UsageHints({
  hints,
  nowMs,
  onOpenSession,
}: {
  hints: readonly UsageHint[];
  nowMs: number;
  onOpenSession: (sessionId: string) => void;
}) {
  if (hints.length === 0) {
    return (
      <p className="flex items-center gap-2 text-sm text-visor-muted">
        <CircleCheck aria-hidden="true" className="size-4 shrink-0 text-visor-ok" />
        Nothing to warn about. Limits are checked when the logs report them, sessions and days once
        there are enough of them to compare.
      </p>
    );
  }
  return (
    <section
      aria-labelledby="usage-hints-heading"
      className="rounded-lg border border-visor-border bg-visor-surface p-4"
    >
      <h2 id="usage-hints-heading" className="text-base font-semibold text-visor-fg">
        Worth a look
      </h2>
      <ul className="mt-1 divide-y divide-visor-border">
        {hints.map((hint) => (
          <HintRow key={hintKey(hint)} hint={hint} nowMs={nowMs} onOpenSession={onOpenSession} />
        ))}
      </ul>
    </section>
  );
}

function hintKey(hint: UsageHint): string {
  const detail = hint.kind === 'limit' ? hint.limit.windowMinutes : '';
  return `${hint.kind}-${hint.source}-${detail}`;
}

function HintRow({
  hint,
  nowMs,
  onOpenSession,
}: {
  hint: UsageHint;
  nowMs: number;
  onOpenSession: (sessionId: string) => void;
}) {
  const titleId = useId();
  const { icon, title, text } = describeHint(hint, nowMs);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3 last:pb-0 sm:flex-nowrap">
      <IconChip tone={hint.kind === 'limit' ? 'warn' : 'accent'}>{icon}</IconChip>
      <div className="min-w-0 flex-1">
        <h3 id={titleId} className="text-sm font-semibold text-visor-fg">
          {title}
        </h3>
        <p className="text-ui text-visor-muted">{text}</p>
      </div>
      {hint.kind === 'session' && (
        <div className="w-full pl-12 sm:w-auto sm:pl-0">
          <Button aria-describedby={titleId} onClick={() => onOpenSession(hint.session.id)}>
            Open session
          </Button>
        </div>
      )}
    </li>
  );
}

function describeHint(
  hint: UsageHint,
  nowMs: number,
): { icon: ReactNode; title: string; text: string } {
  const { label } = SUBSCRIPTIONS[hint.source];
  switch (hint.kind) {
    case 'limit': {
      const name = limitName(hint.limit).toLowerCase();
      const resetsAt = formatLimitTime(Date.parse(hint.limit.resetsAt), nowMs);
      const reported = `reported ${formatRelativeAgo(hint.reportedAt, nowMs)}`;
      return {
        icon: <Gauge />,
        ...(hint.runsOutAtMs === null
          ? {
              title: `${label}: the ${name} is used up`,
              text: `Next reset: ${resetsAt} (${reported}).`,
            }
          : {
              title: `${label}: the ${name} may run out before it resets`,
              text:
                `${hint.usedPercent}% is used (${reported}) and ${hint.passedPercent}% of the ` +
                'time has passed. At this pace it runs out around ' +
                `${formatLimitTime(hint.runsOutAtMs, nowMs)}, before the reset (${resetsAt}).`,
            }),
      };
    }
    case 'session': {
      const { title, callCount, contextTokensPerCall } = hint.session;
      const share = formatSharePct(hint.costShare, 1);
      return {
        icon: <MessagesSquare />,
        title: `One ${label} session took ${share} of the week's cost`,
        text:
          `“${escapeVisualSpoofingText(title)}” made ${formatInteger(callCount)} calls and sent ` +
          `about ${formatTokensCompact(contextTokensPerCall)} tokens of context with each. ` +
          (contextTokensPerCall >= LONG_CONTEXT_TOKENS
            ? 'A new session for the next task starts short, so its calls cost less.'
            : 'Open it to see which models it called.'),
      };
    }
    case 'day':
      return {
        icon: <TrendingUp />,
        title: `${label} cost ${hint.ratio.toFixed(1)} times as much today as usual`,
        text:
          `Compared with the average of the ${hint.earlierDayCount} earlier days this week that ` +
          'have a cost. Check that no session runs longer than you expected.',
      };
  }
}
