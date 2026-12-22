import { ProgressBar } from '../../components/ui';
import { formatRelativeAgo } from '../../lib/format';
import type { LocalPlanLimits, LocalPlanLimitWindow } from '../../types/studio';

const HOUR_MINUTES = 60;
const DAY_MINUTES = 24 * HOUR_MINUTES;

function limitName({ windowMinutes }: LocalPlanLimitWindow): string {
  if (windowMinutes === 7 * DAY_MINUTES) {
    return 'Weekly limit';
  }
  if (windowMinutes % DAY_MINUTES === 0) {
    return `${windowMinutes / DAY_MINUTES}-day limit`;
  }
  return windowMinutes % HOUR_MINUTES === 0
    ? `${windowMinutes / HOUR_MINUTES}-hour limit`
    : `${windowMinutes}-minute limit`;
}

/** Only the time for a moment of today, otherwise with its day. */
function formatLimitTime(atMs: number, nowMs: number): string {
  const at = new Date(atMs);
  const isToday = at.toDateString() === new Date(nowMs).toDateString();
  return at.toLocaleString('en-GB', {
    ...(isToday ? {} : { weekday: 'short', day: 'numeric', month: 'short' }),
    hour: '2-digit',
    minute: '2-digit',
  });
}

function limitPassedPercent(limit: LocalPlanLimitWindow, nowMs: number): number {
  const leftMs = Date.parse(limit.resetsAt) - nowMs;
  const passed = 100 - (leftMs / (limit.windowMinutes * 60_000)) * 100;
  return Math.min(100, Math.max(0, passed));
}

function limitTone(usedPercent: number): 'accent' | 'warn' | 'danger' {
  if (usedPercent >= 90) {
    return 'danger';
  }
  return usedPercent >= 75 ? 'warn' : 'accent';
}

export function PlanLimits({ limits, nowMs }: { limits: LocalPlanLimits; nowMs: number }) {
  return (
    <div>
      <ul className="grid grid-cols-1 gap-x-8 gap-y-4 md:grid-cols-2">
        {limits.windows.map((limit) => (
          <LimitMeter key={limit.windowMinutes} limit={limit} nowMs={nowMs} />
        ))}
      </ul>
      <p className="mt-3 text-ui text-visor-muted">
        Limits of the whole account, reported {formatRelativeAgo(limits.reportedAt, nowMs)}.
        {limits.windows.some((limit) => Date.parse(limit.resetsAt) > nowMs) &&
          ' The mark on a bar shows how much of the time has passed.'}
      </p>
    </div>
  );
}

function LimitMeter({ limit, nowMs }: { limit: LocalPlanLimitWindow; nowMs: number }) {
  const name = limitName(limit);
  const resetsAtMs = Date.parse(limit.resetsAt);
  const hasReset = resetsAtMs <= nowMs;
  const usedPercent = hasReset ? 0 : Math.round(limit.usedPercent);
  const status = hasReset ? 'Not known yet' : `${usedPercent}% used`;
  const passedPercent = Math.round(limitPassedPercent(limit, nowMs));
  return (
    <li>
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="font-medium text-visor-fg">{name}</span>{' '}
        <span className="font-semibold text-visor-fg tabular-nums">{status}</span>
      </div>
      <ProgressBar
        value={usedPercent}
        marker={hasReset ? undefined : passedPercent}
        tone={limitTone(usedPercent)}
        label={name}
        valueText={status}
        className="mt-1.5"
      />
      <p className="mt-1.5 text-ui text-visor-muted tabular-nums">
        {hasReset
          ? `Was reset ${formatLimitTime(resetsAtMs, nowMs)}. The next call reports the new state.`
          : `${passedPercent}% of the time passed · resets ${formatLimitTime(resetsAtMs, nowMs)}`}
      </p>
    </li>
  );
}
