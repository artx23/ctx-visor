import { describe, expect, it } from 'vitest';
import { findUsageHints } from '../../ui/src/lib/usage-hints.js';
import type { LocalModelUsage, LocalSubscriptionUsage } from '../../ui/src/types/studio.js';

const NOW_MS = new Date(2026, 11, 21, 15, 0).getTime();
const HOUR_MS = 3_600_000;

function subscription(
  options: Partial<LocalSubscriptionUsage> & { dayCosts?: readonly number[] } = {},
): LocalSubscriptionUsage {
  const { dayCosts = [1, 1, 1, 1, 1, 1, 1], ...rest } = options;
  return {
    source: 'claude',
    days: dayCosts.map((listPriceUsd, index) => ({
      date: `2026-12-${15 + index}`,
      callCount: listPriceUsd > 0 ? 10 : 0,
      listPriceUsd,
    })),
    models: [],
    sessionCount: 10,
    topSession: null,
    limits: null,
    ...rest,
  };
}

function models(pricedCalls: number, unpricedCalls: number): LocalModelUsage[] {
  const tokens = {
    newInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalModelTokens: 0,
  };
  const listPrice = { newContextUsd: 1, cachedUsd: 0, outputUsd: 0 };
  const shared = { subagentCallCount: 0, efforts: [], tokens };
  return [
    { ...shared, model: 'known', callCount: pricedCalls, listPrice },
    { ...shared, model: 'new', callCount: unpricedCalls, listPrice: null },
  ];
}

describe('hints about unusual usage', () => {
  function withLimit(usedPercent: number, windowHours: number, hoursLeft: number) {
    return subscription({
      source: 'codex',
      limits: {
        plan: 'plus',
        reportedAt: new Date(NOW_MS).toISOString(),
        windows: [
          {
            windowMinutes: windowHours * 60,
            usedPercent,
            resetsAt: new Date(NOW_MS + hoursLeft * HOUR_MS).toISOString(),
          },
        ],
      },
    });
  }

  it('warns about a limit that runs out before its reset, and says when', () => {
    // 80% in 3 of 5 hours: the rest lasts another 45 minutes.
    expect(findUsageHints([withLimit(80, 5, 2)], NOW_MS)).toMatchObject([
      {
        kind: 'limit',
        source: 'codex',
        reportedAt: new Date(NOW_MS).toISOString(),
        usedPercent: 80,
        passedPercent: 60,
        runsOutAtMs: NOW_MS + 0.75 * HOUR_MS,
      },
    ]);
    expect(findUsageHints([withLimit(100, 5, 2)], NOW_MS)).toMatchObject([
      { kind: 'limit', runsOutAtMs: null },
    ]);
  });

  it('says nothing about a limit that lasts, was reset, or has only just begun', () => {
    expect(findUsageHints([withLimit(80, 5, 1)], NOW_MS)).toEqual([]);
    expect(findUsageHints([withLimit(100, 5, 0)], NOW_MS)).toEqual([]);
    expect(findUsageHints([withLimit(59, 168, 150)], NOW_MS)).toEqual([]);
  });

  it('drops the warning when nothing was used for so long that the limit lasts again', () => {
    const usage = [withLimit(80, 5, 2)];
    // An hour and a half after the report, 90% of the time has passed.
    expect(findUsageHints(usage, NOW_MS + 0.9 * HOUR_MS)).toMatchObject([{ passedPercent: 78 }]);
    expect(findUsageHints(usage, NOW_MS + 1.5 * HOUR_MS)).toEqual([]);
  });

  it('compares a limit by the numbers that are shown', () => {
    expect(findUsageHints([withLimit(60.4, 5, 2)], NOW_MS)).toEqual([]);
    expect(findUsageHints([withLimit(99.6, 5, 2)], NOW_MS)).toMatchObject([
      { usedPercent: 100, runsOutAtMs: null },
    ]);
  });

  it('names a session that takes a large part of what all subscriptions cost', () => {
    const topSession = {
      id: 'claude-code:a',
      title: 'Long one',
      callCount: 900,
      listPriceUsd: 4.2,
      contextTokensPerCall: 450_000,
    };
    const claude = subscription({ sessionCount: 3, topSession });
    const codex = subscription({ source: 'codex', sessionCount: 2 });
    expect(findUsageHints([claude, codex], NOW_MS)).toEqual([
      { kind: 'session', source: 'claude', session: topSession, costShare: expect.closeTo(0.3) },
    ]);

    // The same session is small next to a third subscription, and normal among few sessions.
    const antigravity = subscription({ source: 'antigravity' });
    expect(findUsageHints([claude, codex, antigravity], NOW_MS)).toEqual([]);
    expect(findUsageHints([claude], NOW_MS)).toEqual([]);
  });

  it('notices a day that costs several times more than the earlier ones', () => {
    const today = subscription({ dayCosts: [0, 0, 0, 1, 2, 3, 6] });
    expect(findUsageHints([today], NOW_MS)).toEqual([
      { kind: 'day', source: 'claude', ratio: 3, earlierDayCount: 3 },
    ]);

    expect(findUsageHints([subscription({ dayCosts: [0, 0, 0, 1, 2, 3, 5] })], NOW_MS)).toEqual([]);
    // Two days are too few to know what is usual.
    expect(findUsageHints([subscription({ dayCosts: [0, 0, 0, 0, 1, 1, 9] })], NOW_MS)).toEqual([]);
    // After midnight the last day is not today until the next scan.
    expect(findUsageHints([today], NOW_MS + 12 * HOUR_MS)).toEqual([]);
  });

  it('does not compare costs when most calls have no known price', () => {
    const topSession = {
      id: 'claude:a',
      title: 'Long one',
      callCount: 40,
      listPriceUsd: 9,
      contextTokensPerCall: 1_000,
    };
    const usage = { dayCosts: [0, 0, 0, 1, 1, 1, 9], topSession };
    const kinds = (pricedCalls: number, unpricedCalls: number) =>
      findUsageHints(
        [subscription({ ...usage, models: models(pricedCalls, unpricedCalls) })],
        NOW_MS,
      ).map((hint) => hint.kind);
    expect(kinds(50, 50)).toEqual(['session', 'day']);
    expect(kinds(50, 51)).toEqual([]);
  });

  it('has nothing to say without any usage', () => {
    expect(findUsageHints([], NOW_MS)).toEqual([]);
    expect(findUsageHints([subscription({ dayCosts: [0, 0, 0, 0, 0, 0, 0] })], NOW_MS)).toEqual([]);
  });
});
