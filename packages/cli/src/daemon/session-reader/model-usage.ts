import type {
  LocalModelUsage,
  LocalSessionTokenBreakdown,
  LocalUsageCost,
} from '../../shared/ipc-protocol.js';
import type { FileReadCursor } from './incremental-jsonl.js';
import { estimateCallCost } from './model-prices.js';

/** One request to a model, as far as the transcript describes it. */
export interface ModelCall {
  /** Null when the transcript does not name the model. */
  model: string | null;
  /** Reasoning effort, e.g. `high`. Null when the transcript does not say. */
  effort: string | null;
  /** Zero when the transcript does not say. */
  atMs: number;
  tokens: LocalSessionTokenBreakdown;
  /** The part of `cacheWriteTokens` cached for an hour, which costs more than the usual minutes. */
  hourCacheWriteTokens?: number;
  /** Fast mode, at twice the price. */
  isFast?: boolean;
}

/** What is kept of a transcript that belongs to a subagent. */
export interface SubagentTranscript {
  cursor?: FileReadCursor;
  /** By message or step id, because a transcript can describe one call several times. */
  calls: Map<string, ModelCall>;
}

export interface UsageRow {
  model: string | null;
  effort: string | null;
  /** Calendar day in local time, e.g. `2026-12-22`. */
  day: string;
  callCount: number;
  tokens: LocalSessionTokenBreakdown;
  cost: LocalUsageCost | null;
}

export function emptyTokenBreakdown(): LocalSessionTokenBreakdown {
  return {
    newInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalModelTokens: 0,
  };
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function toNonNegInt(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
}

export function addTokensMutable(
  target: LocalSessionTokenBreakdown,
  delta: LocalSessionTokenBreakdown,
  sign: 1 | -1 = 1,
): void {
  target.newInputTokens = Math.max(0, target.newInputTokens + sign * delta.newInputTokens);
  target.cacheReadTokens = Math.max(0, target.cacheReadTokens + sign * delta.cacheReadTokens);
  target.cacheWriteTokens = Math.max(0, target.cacheWriteTokens + sign * delta.cacheWriteTokens);
  target.outputTokens = Math.max(0, target.outputTokens + sign * delta.outputTokens);
  target.totalModelTokens =
    target.newInputTokens +
    target.cacheReadTokens +
    target.cacheWriteTokens +
    target.outputTokens;
}

function addCostMutable(target: LocalUsageCost, delta: LocalUsageCost, sign: 1 | -1 = 1): void {
  target.newContextUsd = Math.max(0, target.newContextUsd + sign * delta.newContextUsd);
  target.cachedUsd = Math.max(0, target.cachedUsd + sign * delta.cachedUsd);
  target.outputUsd = Math.max(0, target.outputUsd + sign * delta.outputUsd);
}

const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Accepts only known levels, so no other text of a transcript can pass as one. */
export function parseEffort(raw: unknown): string | null {
  return EFFORT_LEVELS.find((level) => level === raw) ?? null;
}

export function localDay(atMs: number): string {
  const date = new Date(atMs);
  const [month, day] = [date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, '0'));
  return `${date.getFullYear()}-${month}-${day}`;
}

/** Counts model calls by model, effort and day. Keeps totals only, so it hardly grows. */
export class ModelUsageTally {
  private readonly rows = new Map<string, UsageRow>();

  public static of(calls: Iterable<ModelCall>): ModelUsageTally {
    const tally = new ModelUsageTally();
    for (const call of calls) {
      tally.add(call);
    }
    return tally;
  }

  /** With `sign` -1, takes back a call that was added before. */
  public add(call: ModelCall, sign: 1 | -1 = 1): void {
    const day = localDay(call.atMs);
    const key = JSON.stringify([call.model, call.effort, day]);
    const cost = estimateCallCost(call);
    let row = this.rows.get(key);
    if (!row) {
      row = {
        model: call.model,
        effort: call.effort,
        day,
        callCount: 0,
        tokens: emptyTokenBreakdown(),
        cost: cost && { newContextUsd: 0, cachedUsd: 0, outputUsd: 0 },
      };
      this.rows.set(key, row);
    }
    row.callCount += sign;
    addTokensMutable(row.tokens, call.tokens, sign);
    if (row.cost && cost) {
      addCostMutable(row.cost, cost, sign);
    }
    if (row.callCount <= 0) {
      this.rows.delete(key);
    }
  }

  /**
   * Adds the calls of a transcript, except those `counted` already has from another one. Of two
   * versions of a call the longer one stays: a response is logged several times while it grows.
   */
  public addOnce(calls: ReadonlyMap<string, ModelCall>, counted: Map<string, ModelCall>): void {
    for (const [id, call] of calls) {
      const known = counted.get(id);
      if (known && known.tokens.totalModelTokens >= call.tokens.totalModelTokens) {
        continue;
      }
      if (known) {
        this.add(known, -1);
      }
      this.add(call);
      counted.set(id, call);
    }
  }

  public clear(): void {
    this.rows.clear();
  }

  public list(): UsageRow[] {
    return Array.from(this.rows.values());
  }
}

export function summarizeModelUsage(
  chat: ModelUsageTally,
  subagents: readonly ModelUsageTally[],
): LocalModelUsage[] {
  return summarizeRows(
    chat.list(),
    subagents.flatMap((tally) => tally.list()),
  );
}

/** One entry per model, most called first. */
export function summarizeRows(
  chatRows: readonly UsageRow[],
  subagentRows: readonly UsageRow[],
): LocalModelUsage[] {
  const byModel = new Map<string | null, LocalModelUsage>();
  const addRow = (row: UsageRow, isSubagent: boolean) => {
    let usage = byModel.get(row.model);
    if (!usage) {
      usage = {
        model: row.model,
        callCount: 0,
        subagentCallCount: 0,
        efforts: [],
        tokens: emptyTokenBreakdown(),
        // Whether a model has a price depends only on its name, so all its rows agree.
        listPrice: row.cost && { newContextUsd: 0, cachedUsd: 0, outputUsd: 0 },
      };
      byModel.set(row.model, usage);
    }
    usage.callCount += row.callCount;
    usage.subagentCallCount += isSubagent ? row.callCount : 0;
    addTokensMutable(usage.tokens, row.tokens);
    if (usage.listPrice && row.cost) {
      addCostMutable(usage.listPrice, row.cost);
    }
    if (row.effort) {
      const known = usage.efforts.find((e) => e.effort === row.effort);
      if (known) {
        known.callCount += row.callCount;
      } else {
        usage.efforts.push({ effort: row.effort, callCount: row.callCount });
      }
    }
  };
  for (const row of chatRows) {
    addRow(row, false);
  }
  for (const row of subagentRows) {
    addRow(row, true);
  }

  const usages = Array.from(byModel.values());
  for (const usage of usages) {
    usage.efforts.sort((a, b) => b.callCount - a.callCount);
  }
  return usages.sort((a, b) => b.callCount - a.callCount);
}

/** Tokens of the chat itself plus those of its subagents. */
export function sumTokens(
  own: LocalSessionTokenBreakdown,
  subagents: readonly ModelUsageTally[],
): LocalSessionTokenBreakdown {
  const total = { ...own };
  for (const row of subagents.flatMap((tally) => tally.list())) {
    addTokensMutable(total, row.tokens);
  }
  return total;
}
