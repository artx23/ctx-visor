import type { LocalPlanLimits, LocalSubscriptionUsage } from '../../shared/ipc-protocol.js';
import { localDay, type ModelUsageTally, summarizeRows } from './model-usage.js';

const WEEK_DAYS = 7;
const MAX_SCANNED_FILES = 600;

/** Every call a source has in its transcripts, each counted once. */
export interface SourceUsage {
  chats: readonly ModelUsageTally[];
  subagents: readonly ModelUsageTally[];
  limits?: LocalPlanLimits | null;
}

/** Midnights that start the last seven calendar days in local time, oldest first, today last. */
function weekStarts(nowMs: number): Date[] {
  const now = new Date(nowMs);
  return Array.from(
    { length: WEEK_DAYS },
    (_, index) =>
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - (WEEK_DAYS - 1 - index)),
  );
}

export function weekStartMs(nowMs: number): number {
  return weekStarts(nowMs)[0]!.getTime();
}

/** The first `limit` files, and every later one written this week: the weekly totals need them. */
export function withFilesOfWeek<T extends { mtimeMs: number }>(
  files: readonly T[],
  limit: number,
  nowMs: number,
): T[] {
  const sinceMs = weekStartMs(nowMs);
  return files
    .filter((file, index) => index < limit || file.mtimeMs >= sinceMs)
    .slice(0, MAX_SCANNED_FILES);
}

export function summarizeWeek(
  source: LocalSubscriptionUsage['source'],
  usage: SourceUsage,
  nowMs: number,
): LocalSubscriptionUsage {
  const days = weekStarts(nowMs).map((start) => ({
    date: localDay(start.getTime()),
    callCount: 0,
    listPriceUsd: 0,
  }));
  const dayByDate = new Map(days.map((day) => [day.date, day]));
  const recentRows = (tallies: readonly ModelUsageTally[]) =>
    tallies.flatMap((tally) => tally.list()).filter((row) => dayByDate.has(row.day));

  const chatRows = recentRows(usage.chats);
  const subagentRows = recentRows(usage.subagents);
  for (const { day, callCount, cost } of [...chatRows, ...subagentRows]) {
    const total = dayByDate.get(day)!;
    total.callCount += callCount;
    total.listPriceUsd += cost ? cost.newContextUsd + cost.cachedUsd + cost.outputUsd : 0;
  }
  return {
    source,
    days,
    models: summarizeRows(chatRows, subagentRows),
    limits: usage.limits ?? null,
  };
}
