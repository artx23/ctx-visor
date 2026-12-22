import type {
  LocalPlanLimitWindow,
  LocalSubscriptionUsage,
  LocalTopSession,
} from '../types/studio';

type Source = LocalSubscriptionUsage['source'];

export type UsageHint =
  | {
      kind: 'limit';
      source: Source;
      limit: LocalPlanLimitWindow;
      reportedAt: string;
      usedPercent: number;
      /** How much of the time of the limit has passed. */
      passedPercent: number;
      /** Null when nothing is left already. */
      runsOutAtMs: number | null;
    }
  | { kind: 'session'; source: Source; session: LocalTopSession; costShare: number }
  | { kind: 'day'; source: Source; ratio: number; earlierDayCount: number };

/** Early in a period a short burst looks like a pace that cannot last, so wait for this much. */
const MIN_USED_PERCENT = 60;
const MIN_SESSION_SHARE = 0.3;
/** With fewer sessions, it says nothing that one of them has a large share. */
const MIN_SESSIONS = 5;
const MIN_DAY_RATIO = 3;
const MIN_EARLIER_DAYS = 3;
/** With more calls of unknown cost, comparing costs says little. */
const MAX_UNPRICED_SHARE = 0.5;

/** The start of a day such as `2026-12-22`, in local time. */
export function parseLocalDay(date: string): Date {
  // Without a time, `new Date` would read the day as UTC and could give the one before.
  return new Date(`${date}T00:00`);
}

export function limitPassedPercent(limit: LocalPlanLimitWindow, nowMs: number): number {
  const leftMs = Date.parse(limit.resetsAt) - nowMs;
  const passed = 100 - (leftMs / (limit.windowMinutes * 60_000)) * 100;
  return Math.min(100, Math.max(0, passed));
}

/** What may be going wrong, the most urgent first. */
export function findUsageHints(
  usage: readonly LocalSubscriptionUsage[],
  nowMs: number,
): UsageHint[] {
  return [
    ...usage.flatMap((subscription) => findLimitHints(subscription, nowMs)),
    ...findSessionHint(usage),
    ...usage.flatMap((subscription) => findDayHint(subscription, nowMs)),
  ];
}

function findLimitHints({ source, limits }: LocalSubscriptionUsage, nowMs: number): UsageHint[] {
  if (!limits) {
    return [];
  }
  const { reportedAt, windows } = limits;
  return windows.flatMap((limit): UsageHint[] => {
    // Rounded as they are shown, so a hint never says that 60% is used after 60% of the time.
    const usedPercent = Math.round(limit.usedPercent);
    const passedPercent = Math.round(limitPassedPercent(limit, nowMs));
    // After the reset all the time has passed, so an old report gives no hint.
    if (usedPercent < MIN_USED_PERCENT || usedPercent <= passedPercent) {
      return [];
    }
    const windowMs = limit.windowMinutes * 60_000;
    const elapsedMs = nowMs - (Date.parse(limit.resetsAt) - windowMs);
    const runsOutAtMs =
      usedPercent < 100 ? nowMs + elapsedMs * (100 / limit.usedPercent - 1) : null;
    return [{ kind: 'limit', source, limit, reportedAt, usedPercent, passedPercent, runsOutAtMs }];
  });
}

function hasKnownCost(usage: readonly LocalSubscriptionUsage[]): boolean {
  let callCount = 0;
  let unpricedCount = 0;
  for (const model of usage.flatMap((subscription) => subscription.models)) {
    callCount += model.callCount;
    unpricedCount += model.listPrice ? 0 : model.callCount;
  }
  return unpricedCount <= callCount * MAX_UNPRICED_SHARE;
}

function findSessionHint(usage: readonly LocalSubscriptionUsage[]): UsageHint[] {
  const sessionCount = usage.reduce((sum, subscription) => sum + subscription.sessionCount, 0);
  if (sessionCount < MIN_SESSIONS || !hasKnownCost(usage)) {
    return [];
  }
  const weekCost = usage
    .flatMap((subscription) => subscription.days)
    .reduce((sum, day) => sum + day.listPriceUsd, 0);
  return usage.flatMap(({ source, topSession }): UsageHint[] => {
    const costShare = topSession && weekCost > 0 ? topSession.listPriceUsd / weekCost : 0;
    return topSession && costShare >= MIN_SESSION_SHARE
      ? [{ kind: 'session', source, session: topSession, costShare }]
      : [];
  });
}

function findDayHint(subscription: LocalSubscriptionUsage, nowMs: number): UsageHint[] {
  const { source, days } = subscription;
  const today = days.at(-1);
  const earlier = days.slice(0, -1).filter((day) => day.listPriceUsd > 0);
  if (
    !today ||
    earlier.length < MIN_EARLIER_DAYS ||
    !hasKnownCost([subscription]) ||
    parseLocalDay(today.date).toDateString() !== new Date(nowMs).toDateString()
  ) {
    return [];
  }
  const usualCost = earlier.reduce((sum, day) => sum + day.listPriceUsd, 0) / earlier.length;
  const ratio = today.listPriceUsd / usualCost;
  return ratio >= MIN_DAY_RATIO
    ? [{ kind: 'day', source, ratio, earlierDayCount: earlier.length }]
    : [];
}
