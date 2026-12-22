import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sumListPrices, totalUsd } from '../../ui/src/lib/list-price.js';
import {
  LocalSessionManager,
  type SessionReaderRoots,
} from '../src/daemon/session-reader/local-session-manager.js';
import { estimateCallCost } from '../src/daemon/session-reader/model-prices.js';
import { SecretRedactor } from '../src/engines/secret-redactor.js';
import type { LocalModelUsage, LocalUsageCost } from '../src/shared/ipc-protocol.js';
import { scanToEnd } from './scan-to-end.js';

const NOW_MS = Date.parse('2026-12-21T15:00:00.000Z');
const TIME = '2026-12-21T14:00:00.000Z';
const CLAUDE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function jsonl(lines: unknown[]): string {
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

function claudePrompt(): unknown {
  return {
    type: 'user',
    sessionId: CLAUDE_ID,
    cwd: '/Users/dev/shop',
    timestamp: TIME,
    message: { role: 'user', content: 'Check the tables' },
  };
}

function claudeCall(
  id: string,
  model: string,
  usage: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): unknown {
  return {
    type: 'assistant',
    sessionId: CLAUDE_ID,
    timestamp: TIME,
    message: { id, role: 'assistant', model, usage, content: [] },
    ...extra,
  };
}

function codexThread(
  id: string,
  options: { model: string; effort: string; parentId?: string; calls: number },
): unknown[] {
  return [
    {
      timestamp: TIME,
      type: 'session_meta',
      payload: { id, timestamp: TIME, cwd: '/Users/dev/shop', parent_thread_id: options.parentId },
    },
    {
      timestamp: TIME,
      type: 'turn_context',
      payload: { model: options.model, effort: options.effort },
    },
    {
      timestamp: TIME,
      type: 'event_msg',
      payload: { type: 'user_message', message: `Prompt of ${id}` },
    },
    ...Array.from({ length: options.calls }, (_, index) => ({
      timestamp: TIME,
      type: 'token_usage_record',
      payload: {
        response_id: `${id}-${index}`,
        model: options.model,
        usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 10 },
      },
    })),
  ];
}

describe('model calls, effort and subagents of local sessions', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-visor-usage-'));
    tempDirs.push(dir);
    return dir;
  }

  function write(path: string, content: string): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, 'utf8');
    return path;
  }

  function openReader(roots: SessionReaderRoots) {
    const manager = new LocalSessionManager(roots);
    return {
      manager,
      scan: () =>
        scanToEnd(manager, {
          settings: { enabled: true, claude: true, codex: true, antigravity: true },
          knownServers: new Set(),
          readFirewallData: () => ({ recentEvents: [], proxySessions: [] }),
          redactor: new SecretRedactor(),
          nowMs: NOW_MS,
        }),
    };
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts each Claude call once, with its model, effort and subagents', () => {
    const projectsDir = makeTempDir();
    const project = join(projectsDir, '-Users-dev-shop');
    const usage = { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 };
    write(
      join(project, `${CLAUDE_ID}.jsonl`),
      jsonl([
        claudePrompt(),
        // One response is logged once per content block, with growing output.
        claudeCall('m1', 'claude-opus-5-6', { ...usage, output_tokens: 1 }, { effort: 'xhigh' }),
        claudeCall('m1', 'claude-opus-5-6', usage, { effort: 'xhigh' }),
        claudeCall('m2', 'claude-opus-5-6', usage, { effort: 'high' }),
        claudeCall('m3', 'claude-opus-5-6', usage, { effort: 'high' }),
        claudeCall('m4', '<synthetic>', usage),
        claudeCall('m5', 'claude-opus-5-6', usage, { isApiErrorMessage: true }),
        // Older Claude Code versions kept subagents in the main file.
        claudeCall('s0', 'claude-haiku-5-5', usage, { isSidechain: true }),
      ]),
    );
    const subagents = join(project, CLAUDE_ID, 'subagents');
    const sidechain = { isSidechain: true, effort: 'medium' };
    const first = write(
      join(subagents, 'agent-1.jsonl'),
      jsonl([
        claudePrompt(),
        claudeCall('s1', 'claude-sonnet-5-6', { ...usage, output_tokens: 1 }, sidechain),
        claudeCall('s2', 'claude-sonnet-5-6', usage, sidechain),
      ]),
    );
    // Copied calls count once, in their longest version, whichever file is read first.
    write(
      join(subagents, 'agent-2.jsonl'),
      jsonl([
        claudeCall('s2', 'claude-sonnet-5-6', { ...usage, output_tokens: 1 }, sidechain),
        claudeCall('s1', 'claude-sonnet-5-6', usage, sidechain),
        claudeCall('s3', 'claude-opus-5-6', usage, { isSidechain: true, effort: 'high' }),
      ]),
    );
    const outside = write(
      join(makeTempDir(), 'other.jsonl'),
      jsonl([claudeCall('x1', 'claude-opus-5-6', usage)]),
    );
    symlinkSync(outside, join(subagents, 'agent-3.jsonl'));

    const reader = openReader({ claudeProjectsDir: projectsDir });
    const [summary] = reader.scan();
    const detail = reader.manager.getSessionDetail(summary!.id)!;

    expect(
      detail.modelUsage.map(({ model, callCount, subagentCallCount, efforts }) => ({
        model,
        callCount,
        subagentCallCount,
        efforts,
      })),
    ).toEqual([
      {
        model: 'claude-opus-5-6',
        callCount: 4,
        subagentCallCount: 1,
        efforts: [
          { effort: 'high', callCount: 3 },
          { effort: 'xhigh', callCount: 1 },
        ],
      },
      {
        model: 'claude-sonnet-5-6',
        callCount: 2,
        subagentCallCount: 2,
        efforts: [{ effort: 'medium', callCount: 2 }],
      },
      { model: 'claude-haiku-5-5', callCount: 1, subagentCallCount: 1, efforts: [] },
    ]);
    // Seven calls of 115 tokens in all, three of them made by the chat itself.
    expect(summary!.tokens.totalModelTokens).toBe(7 * 115);
    expect(detail.tasks[0]!.tokens.totalModelTokens).toBe(3 * 115);
    expect(summary).not.toHaveProperty('modelUsage');

    // Only a subagent went on: the session has to show it.
    appendFileSync(first, jsonl([claudeCall('s4', 'claude-sonnet-5-6', usage, sidechain)]));
    expect(reader.scan()[0]!.tokens.totalModelTokens).toBe(8 * 115);
    expect(reader.scan()[0]!.tokens.totalModelTokens).toBe(8 * 115);
  });

  it('never shows a secret as a model, or anything but a known level as an effort', () => {
    const projectsDir = makeTempDir();
    const secret = `sk-proj-${'A1b2C3d4E5f6G7h8'.repeat(3)}`;
    const usage = { input_tokens: 10, output_tokens: 5 };
    write(
      join(projectsDir, '-Users-dev-shop', `${CLAUDE_ID}.jsonl`),
      jsonl([
        claudePrompt(),
        claudeCall('m1', secret, usage, { effort: secret }),
        claudeCall('m2', 'claude-opus-5-6', usage, { effort: 'high; then more text' }),
        claudeCall('m3', 'claude-opus-5-6', usage, { effort: 'constructor' }),
      ]),
    );
    const reader = openReader({ claudeProjectsDir: projectsDir });
    const { modelUsage } = reader.manager.getSessionDetail(reader.scan()[0]!.id)!;
    expect(JSON.stringify(modelUsage)).not.toContain(secret);
    expect(modelUsage.flatMap((entry) => entry.efforts)).toEqual([]);
  });

  it('adds Codex background threads to the session that started them', () => {
    const codexHomeDir = makeTempDir();
    const threads = [
      codexThread('root', { model: 'gpt-6.3-astra', effort: 'high', calls: 3 }),
      codexThread('review', {
        model: 'codex-auto-review',
        effort: 'low',
        parentId: 'root',
        calls: 2,
      }),
      codexThread('nested', {
        model: 'gpt-6.3-astra',
        effort: 'medium',
        parentId: 'review',
        calls: 1,
      }),
      codexThread('orphan', {
        model: 'gpt-6.3-astra',
        effort: 'high',
        parentId: 'gone',
        calls: 1,
      }),
      codexThread('loop', { model: 'gpt-6.3-astra', effort: 'high', parentId: 'loop', calls: 1 }),
    ];
    threads.forEach((lines, index) => {
      write(join(codexHomeDir, 'sessions', '2026', '12', '21', `${index}.jsonl`), jsonl(lines));
    });

    const reader = openReader({ codexHomeDir });
    expect(reader.scan()).toHaveLength(5);
    const detail = (id: string) => reader.manager.getSessionDetail(`codex:${id}`)!;

    expect(detail('root').modelUsage).toMatchObject([
      {
        model: 'gpt-6.3-astra',
        callCount: 4,
        subagentCallCount: 1,
        efforts: [
          { effort: 'high', callCount: 3 },
          { effort: 'medium', callCount: 1 },
        ],
      },
      { model: 'codex-auto-review', callCount: 2, subagentCallCount: 2, listPrice: null },
    ]);
    expect(detail('root').tokens).toMatchObject({
      newInputTokens: 6 * 40,
      cacheReadTokens: 6 * 60,
      outputTokens: 6 * 10,
    });
    expect(detail('review').parentSessionId).toBe('codex:root');
    expect(detail('nested').parentSessionId).toBe('codex:root');
    expect(detail('nested').modelUsage).toMatchObject([{ callCount: 1, subagentCallCount: 0 }]);
    for (const id of ['root', 'orphan', 'loop']) {
      expect(detail(id).parentSessionId).toBeUndefined();
    }

    // A second scan starts from the same files and must not add them again.
    const summaries = reader.scan();
    expect(detail('root').modelUsage[0]!.callCount).toBe(4);
    // Studio reloads an open session when its summary changes, so the link has to be there.
    const review = summaries.find((session) => session.id === 'codex:review');
    expect(review!.parentSessionId).toBe('codex:root');
  });

  it('counts only the own calls of a Codex thread that starts or continues with totals', () => {
    const codexHomeDir = makeTempDir();
    const usage = (input: number, output: number) => ({
      input_tokens: input,
      cached_input_tokens: 0,
      output_tokens: output,
    });
    const total = (input: number, output: number) => ({
      timestamp: TIME,
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: usage(input, output) } },
    });
    const record = (id: string, thread: unknown, extra: Record<string, unknown> = {}) => ({
      timestamp: TIME,
      type: 'token_usage_record',
      payload: { response_id: id, usage: usage(50, 5), thread_token_usage: thread, ...extra },
    });
    const context = (model: string, effort: string) => ({
      timestamp: TIME,
      type: 'turn_context',
      payload: { model, effort },
    });
    const start = codexThread('any', { model: 'gpt-5.4', effort: 'low', calls: 0 }).slice(1);
    const thread = (id: string, lines: unknown[], meta: Record<string, unknown> = {}) =>
      write(
        join(codexHomeDir, 'sessions', '2026', '12', '21', `${id}.jsonl`),
        jsonl([
          { timestamp: TIME, type: 'session_meta', payload: { id, timestamp: TIME, ...meta } },
          ...start,
          ...lines,
        ]),
      );
    thread('continued', [
      total(100, 10),
      context('gpt-5.5', 'high'),
      record('r1', usage(150, 15)),
      total(150, 15),
      context('gpt-6.2-sol', 'medium'),
      // A late repeat without a model belongs to the turn that made the call.
      record('r1', usage(150, 15)),
    ]);
    // Here the running total already includes the response of the first record.
    thread('overlap', [total(50, 5), record('r1', usage(50, 5))]);
    // A background thread starts with the total of the one before it, which is counted there.
    const copied = { ...total(1000, 100), ordinal: 4 };
    const meta = { parent_thread_id: 'overlap', subagent_history_start_ordinal: 5 };
    thread('review', [copied, record('r2', usage(1050, 105)), total(1050, 105)], meta);
    // The same without a record per response: only the growth of the total is its own.
    thread('review-totals', [copied, { ...total(1020, 102), ordinal: 9 }], meta);

    const reader = openReader({ codexHomeDir });
    reader.scan();
    const detail = (id: string) => reader.manager.getSessionDetail(`codex:${id}`)!;
    expect(detail('continued').tokens.totalModelTokens).toBe(165);
    expect(detail('continued').tasks[0]!.tokens.totalModelTokens).toBe(165);
    expect(
      detail('continued').modelUsage.map(({ model, callCount, efforts }) => [
        model,
        callCount,
        efforts[0]?.effort,
      ]),
    ).toEqual([
      ['gpt-5.4', 1, 'low'],
      ['gpt-5.5', 1, 'high'],
    ]);
    expect(detail('review').tokens.totalModelTokens).toBe(55);
    expect(detail('review-totals').tokens.totalModelTokens).toBe(22);
    expect(detail('overlap').tokens.totalModelTokens).toBe(55 + 55 + 22);
    expect(detail('overlap').modelUsage).toMatchObject([{ callCount: 3, subagentCallCount: 2 }]);
  });

  it('counts calls of older Codex logs by the growth of the running total', () => {
    const codexHomeDir = makeTempDir();
    const total = (input: number, cached: number, output: number) => ({
      timestamp: TIME,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: input,
            cached_input_tokens: cached,
            output_tokens: output,
          },
        },
      },
    });
    write(
      join(codexHomeDir, 'sessions', '2026', '12', '21', 'old.jsonl'),
      jsonl([
        ...codexThread('old', { model: 'gpt-5.4', effort: 'medium', calls: 0 }),
        total(100, 0, 10),
        total(100, 0, 10),
        total(300, 100, 30),
      ]),
    );
    const reader = openReader({ codexHomeDir });
    reader.scan();
    expect(reader.manager.getSessionDetail('codex:old')!.modelUsage).toMatchObject([
      { model: 'gpt-5.4', callCount: 2, efforts: [{ effort: 'medium', callCount: 2 }] },
    ]);
  });

  it('splits the effort from Antigravity model names and counts nested subagents', () => {
    const antigravityBrainDir = join(makeTempDir(), 'brain');
    const conversation = (
      id: string,
      model: string | null,
      subagentIds: string[],
      root = join(antigravityBrainDir, id, '.system_generated'),
    ) => {
      write(
        join(root, 'logs', 'transcript.jsonl'),
        jsonl([
          {
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            created_at: TIME,
            content: '<USER_REQUEST>Check the tables</USER_REQUEST>',
          },
          {
            step_index: 1,
            source: 'MODEL',
            type: model ? 'PLANNER_RESPONSE' : 'CHECKPOINT',
            status: 'DONE',
            created_at: TIME,
            model: model ?? undefined,
            input_tokens: 100,
            output_tokens: 10,
          },
        ]),
      );
      subagentIds.forEach((conversationId, index) => {
        write(join(root, 'subagents', `${index}.json`), JSON.stringify({ conversationId }));
      });
    };
    conversation('parent', 'gemini-4-carbon-high', ['child', '../outside', 'linked']);
    conversation('../outside', 'gemini-4-neon-high', []);
    conversation('child', 'gemini-4-hydrogen-xhigh', ['grandchild']);
    // A linked folder is never read, even under a name that a descriptor lists.
    const elsewhere = join(makeTempDir(), 'generated');
    conversation('linked', 'gemini-4-neon-high', [], elsewhere);
    mkdirSync(join(antigravityBrainDir, 'linked'));
    symlinkSync(elsewhere, join(antigravityBrainDir, 'linked', '.system_generated'));
    // Points back to its parent, which must not start an endless walk.
    conversation('grandchild', null, ['child']);

    const reader = openReader({ antigravityBrainDir });
    const summaries = reader.scan();
    expect(summaries.map((session) => session.id)).toEqual(['antigravity:parent']);
    expect(summaries[0]!.tokens.totalModelTokens).toBe(3 * 110);
    const { modelUsage } = reader.manager.getSessionDetail('antigravity:parent')!;
    expect(modelUsage).toHaveLength(3);
    expect(modelUsage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          model: 'gemini-4-carbon',
          subagentCallCount: 0,
          efforts: [{ effort: 'high', callCount: 1 }],
        }),
        expect.objectContaining({
          model: 'gemini-4-hydrogen',
          subagentCallCount: 1,
          efforts: [{ effort: 'xhigh', callCount: 1 }],
        }),
        expect.objectContaining({ model: null, subagentCallCount: 1, listPrice: null }),
      ]),
    );
  });

  it('prices cache writes, long prompts and fast mode, and never guesses a price', () => {
    const cost = (
      model: string | null,
      tokens: { input?: number; cached?: number; write?: number; output?: number },
      extra: { hourCacheWriteTokens?: number; isFast?: boolean } = {},
    ) =>
      estimateCallCost({
        model,
        effort: null,
        atMs: 0,
        tokens: {
          newInputTokens: tokens.input ?? 0,
          cacheReadTokens: tokens.cached ?? 0,
          cacheWriteTokens: tokens.write ?? 0,
          outputTokens: tokens.output ?? 0,
          totalModelTokens: 0,
        },
        ...extra,
      });
    const million = 1_000_000;

    const opus = cost('claude-opus-5-6', { cached: million, output: million })!;
    expect(opus.cachedUsd).toBeCloseTo(0.2, 6);
    expect(opus.outputUsd).toBeCloseTo(20);
    // 4 for input, 5 for a five-minute cache write, 8 for an hour.
    expect(
      cost(
        'claude-opus-5-6',
        { input: million, write: 2 * million },
        { hourCacheWriteTokens: million },
      )!.newContextUsd,
    ).toBeCloseTo(4 + 5 + 8);
    const fast = cost('claude-opus-5-6', { output: million }, { isFast: true })!;
    expect(fast.outputUsd).toBeCloseTo(40);

    expect(cost('claude-haiku-5-5', { input: 100_000 })!.newContextUsd).toBeCloseTo(0.01, 6);
    const longHaiku = cost('claude-haiku-5-5', { input: 1, cached: 100_000 })!;
    expect(longHaiku.cachedUsd).toBeCloseTo(0.005, 6);
    expect(cost('gpt-6.2-sol', { input: 272_000 })!.newContextUsd).toBeCloseTo(0.544, 6);
    expect(cost('gpt-6.2-sol', { input: 272_001, output: million })!.outputUsd).toBeCloseTo(15);

    expect(cost('claude-haiku-4-5-20251001', { output: million })!.outputUsd).toBeCloseTo(5);
    expect(cost('claude-opus-5-6[1m]', { output: million })!.outputUsd).toBeCloseTo(20);
    const unlisted = [null, 'codex-auto-review', 'gemini-4-hydrogen-tiered', 'gpt-5.4[custom]'];
    for (const model of unlisted) {
      expect(cost(model, { output: million })).toBeNull();
    }
  });

  it('sums the prices that are known and says when there are none', () => {
    const usage = (listPrice: LocalUsageCost | null): LocalModelUsage => ({
      model: 'any',
      callCount: 1,
      subagentCallCount: 0,
      efforts: [],
      tokens: {
        newInputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        totalModelTokens: 1,
      },
      listPrice,
    });
    const known = usage({ newContextUsd: 1, cachedUsd: 2, outputUsd: 3 });
    expect(sumListPrices([])).toBeNull();
    expect(sumListPrices([usage(null)])).toBeNull();
    const sum = sumListPrices([known, usage(null), known])!;
    expect(sum).toEqual({ newContextUsd: 2, cachedUsd: 4, outputUsd: 6 });
    expect(totalUsd(sum)).toBe(12);
  });
});
