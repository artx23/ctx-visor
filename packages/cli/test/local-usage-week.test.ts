import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LocalSessionManager,
  type SessionReaderRoots,
  type SessionScanOptions,
} from '../src/daemon/session-reader/local-session-manager.js';
import { summarizeWeek, withFilesOfWeek } from '../src/daemon/session-reader/usage-week.js';
import { SecretRedactor } from '../src/engines/secret-redactor.js';
import { scanToEnd } from './scan-to-end.js';

const NOW = new Date(2026, 11, 21, 15, 0);
const ALL_SOURCES = { enabled: true, claude: true, codex: true, antigravity: true };

/** Local time, because the days of the overview are the days of the user's calendar. */
function at(daysAgo: number, hours = 12, minutes = 0): string {
  return new Date(2026, 11, 21 - daysAgo, hours, minutes).toISOString();
}

function jsonl(lines: unknown[]): string {
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

function claudePrompt(sessionId: string, timestamp: string): unknown {
  return {
    type: 'user',
    sessionId,
    cwd: '/Users/dev/shop',
    timestamp,
    message: { role: 'user', content: 'Check the tables' },
  };
}

function claudeCall(
  id: string | undefined,
  timestamp: string,
  outputTokens = 100,
  inputTokens = 10,
): unknown {
  return {
    type: 'assistant',
    timestamp,
    effort: 'high',
    message: {
      id,
      role: 'assistant',
      model: 'claude-opus-5-6',
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
      content: [],
    },
  };
}

function codexMeta(id: string, extra: Record<string, unknown> = {}): unknown[] {
  return [
    { timestamp: at(0), type: 'session_meta', payload: { id, timestamp: at(0), ...extra } },
    {
      timestamp: at(0),
      type: 'turn_context',
      payload: { model: 'gpt-6.3-astra', effort: 'medium' },
    },
    { timestamp: at(0), type: 'event_msg', payload: { type: 'user_message', message: 'Go' } },
  ];
}

function codexCall(id: string, timestamp: string): unknown {
  return {
    timestamp,
    type: 'token_usage_record',
    payload: { response_id: id, usage: { input_tokens: 100, output_tokens: 10 } },
  };
}

function limitWindow(usedPercent: number, windowMinutes: number, resetsAt: string) {
  return {
    used_percent: usedPercent,
    window_minutes: windowMinutes,
    resets_at: Date.parse(resetsAt) / 1_000,
  };
}

function codexLimits(timestamp: string, rateLimits: unknown, ordinal?: number): unknown {
  return {
    timestamp,
    ordinal,
    type: 'event_msg',
    payload: { type: 'token_count', info: null, rate_limits: rateLimits },
  };
}

describe('usage of each subscription in the last seven days', () => {
  const tempDirs: string[] = [];
  const originalTimeZone = process.env.TZ;

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-visor-week-'));
    tempDirs.push(dir);
    return dir;
  }

  function write(path: string, lines: unknown[]): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, jsonl(lines), 'utf8');
  }

  function scanOptions(settings = ALL_SOURCES): SessionScanOptions {
    return {
      settings,
      knownServers: new Set(),
      readFirewallData: () => ({ recentEvents: [], proxySessions: [] }),
      redactor: new SecretRedactor(),
      nowMs: NOW.getTime(),
    };
  }

  function readUsage(roots: SessionReaderRoots) {
    const manager = new LocalSessionManager(roots);
    scanToEnd(manager, scanOptions());
    return manager.listUsage();
  }

  afterEach(() => {
    if (originalTimeZone === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = originalTimeZone;
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts a Claude call once, on its day, however many files repeat it', () => {
    const projectsDir = makeTempDir();
    const project = join(projectsDir, '-Users-dev-shop');
    // A resumed session starts with the calls of the one before it.
    write(join(project, 'resumed.jsonl'), [
      claudePrompt('resumed', at(1)),
      claudeCall('shared', at(1), 900),
      claudeCall('late', at(1, 23, 59)),
      claudeCall(undefined, at(1)),
    ]);
    write(join(project, 'first.jsonl'), [
      claudePrompt('first', at(7)),
      claudeCall('too-old', at(7, 23, 59)),
      claudeCall('oldest', at(6, 0, 0)),
      claudeCall('shared', at(1)),
      claudeCall(undefined, at(1)),
      claudeCall('late', at(1, 23, 59), 900),
      claudeCall('early', at(0, 0, 0)),
    ]);
    for (const session of ['first', 'resumed']) {
      write(join(project, session, 'subagents', 'agent-a.jsonl'), [
        claudeCall('sub', at(2), 100, 610),
        claudeCall('early', at(0, 0, 0)),
      ]);
    }

    const [claude, ...others] = readUsage({ claudeProjectsDir: projectsDir });
    expect(others).toEqual([]);
    expect(claude!.source).toBe('claude');
    expect(claude!.limits).toBeNull();
    expect(claude!.days.map(({ date, callCount }) => [date, callCount])).toEqual([
      ['2026-12-15', 1],
      ['2026-12-16', 0],
      ['2026-12-17', 0],
      ['2026-12-18', 0],
      ['2026-12-19', 1],
      ['2026-12-20', 4],
      ['2026-12-21', 1],
    ]);
    expect(claude!.models).toMatchObject([
      { model: 'claude-opus-5-6', callCount: 7, subagentCallCount: 1 },
    ]);
    // The longest copy of a call is the finished one, in whichever file it is.
    expect(claude!.models[0]!.tokens.outputTokens).toBe(5 * 100 + 2 * 900);

    // Each session has the calls of its own file and of its subagents, copied or not, each once.
    expect(claude!.sessionCount).toBe(2);
    expect(claude!.topSession).toMatchObject({
      id: 'claude:first',
      title: 'Check the tables',
      callCount: 6,
      contextTokensPerCall: (5 * 10 + 610) / 6,
    });

    const price = claude!.models[0]!.listPrice!;
    const weekCost = claude!.days.reduce((sum, day) => sum + day.listPriceUsd, 0);
    expect(weekCost).toBeGreaterThan(0);
    expect(weekCost).toBeCloseTo(price.newContextUsd + price.cachedUsd + price.outputUsd, 10);
  });

  it('adds up Codex threads and takes the limits from the latest report of the plan', () => {
    const codexHomeDir = makeTempDir();
    const thread = (id: string, lines: unknown[], meta?: Record<string, unknown>) =>
      write(join(codexHomeDir, 'sessions', '2026', '12', '21', `${id}.jsonl`), [
        ...codexMeta(id, meta),
        ...lines,
      ]);
    const plan = (used: number) => ({
      limit_id: 'codex',
      plan_type: 'plus',
      primary: limitWindow(used, 300, at(0, 18)),
      secondary: limitWindow(24.5, 10_080, at(-3)),
    });
    thread('main', [
      codexCall('r1', at(1)),
      codexLimits(at(0, 13), plan(60)),
      codexLimits(at(0, 14), { limit_id: 'premium', primary: limitWindow(99, 300, at(0, 18)) }),
      codexLimits(at(0, 14), { limit_id: 'codex', primary: null, secondary: null }),
      codexLimits(at(0, 14), null),
    ]);
    // A thread that has not called a model yet can already know the limits.
    write(join(codexHomeDir, 'sessions', '2026', '12', '21', 'new.jsonl'), [
      codexMeta('new')[0],
      codexLimits(at(0, 13, 30), plan(61)),
    ]);
    thread('older', [codexLimits(at(0, 9), plan(10))]);
    thread('review', [codexLimits(at(0, 14), plan(77), 4), codexCall('r2', at(0))], {
      parent_thread_id: 'main',
      subagent_history_start_ordinal: 5,
    });

    // The session that started this one is no longer among the files.
    thread('orphan', [codexCall('r3', at(1)), codexCall('r4', at(1)), codexCall('r5', at(1))], {
      parent_thread_id: 'deleted',
    });

    const [codex] = readUsage({ codexHomeDir });
    expect(codex!.days.map((day) => day.callCount)).toEqual([0, 0, 0, 0, 0, 4, 1]);
    expect(codex!.models).toMatchObject([{ callCount: 5, subagentCallCount: 4 }]);
    // Neither the reviews nor the threads without a call are sessions of their own.
    expect(codex!.sessionCount).toBe(1);
    expect(codex!.topSession).toMatchObject({ id: 'codex:main', title: 'Go', callCount: 2 });
    expect(codex!.limits).toEqual({
      plan: 'plus',
      reportedAt: at(0, 13, 30),
      windows: [
        { windowMinutes: 300, usedPercent: 61, resetsAt: at(0, 18) },
        { windowMinutes: 10_080, usedPercent: 24.5, resetsAt: at(-3) },
      ],
    });
  });

  it('counts an Antigravity subagent once, also when two conversations name it', () => {
    const brainDir = makeTempDir();
    const ids = ['a', 'b', 'c'].map((letter) => `${letter.repeat(8)}-1111-4222-8333-444444444444`);
    const [first, second, helper] = ids as [string, string, string];
    const step = (index: number, timestamp: string) => ({
      step_index: index,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: timestamp,
      model: 'gemini-4-carbon-high',
      input_tokens: 100,
      output_tokens: 10,
    });
    const prompt = {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: at(3),
      content: '<USER_REQUEST>Compare the layouts</USER_REQUEST>',
    };
    const conversation = (id: string, lines: unknown[]) =>
      write(join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl'), lines);
    conversation(helper, [step(1, at(2)), step(2, at(2))]);
    for (const [id, daysAgo] of [
      [first, 3],
      [second, 1],
    ] as const) {
      conversation(id, [prompt, step(1, at(daysAgo))]);
      write(join(brainDir, id, '.system_generated', 'subagents', `${helper}.json`), [
        { conversationId: helper },
      ]);
    }

    const [antigravity] = readUsage({ antigravityBrainDir: brainDir });
    expect(antigravity!.days.map((day) => day.callCount)).toEqual([0, 0, 0, 1, 2, 1, 0]);
    expect(antigravity!.models).toMatchObject([
      { model: 'gemini-4-carbon', callCount: 4, subagentCallCount: 2 },
    ]);
    expect(antigravity!.sessionCount).toBe(2);
    expect(antigravity!.topSession).toMatchObject({ title: 'Compare the layouts', callCount: 3 });
  });

  it('keeps the last usage of a source that can no longer be read', () => {
    const root = makeTempDir();
    const claudeProjectsDir = join(root, 'projects');
    const codexSessionsDir = join(root, 'codex', 'sessions');
    const antigravityBrainDir = join(root, 'brain');
    write(join(claudeProjectsDir, '-Users-dev-shop', 'a.jsonl'), [
      claudePrompt('a', at(1)),
      claudeCall('call', at(1)),
    ]);
    write(join(codexSessionsDir, '2026', '12', '20', 'a.jsonl'), [
      ...codexMeta('a'),
      codexCall('call', at(1)),
    ]);
    write(join(antigravityBrainDir, 'a1', '.system_generated', 'logs', 'transcript.jsonl'), [
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: at(1),
        model: 'gemini-4-carbon-high',
        input_tokens: 100,
        output_tokens: 10,
      },
    ]);
    const manager = new LocalSessionManager({
      claudeProjectsDir,
      codexHomeDir: join(root, 'codex'),
      antigravityBrainDir,
    });
    scanToEnd(manager, scanOptions());
    const before = manager.listUsage();
    expect(before.map(({ models }) => models[0]!.callCount)).toEqual([1, 1, 1]);

    for (const dir of [claudeProjectsDir, codexSessionsDir, antigravityBrainDir]) {
      rmSync(dir, { recursive: true });
      writeFileSync(dir, 'not a folder', 'utf8');
    }
    scanToEnd(manager, scanOptions());
    expect(manager.listUsage()).toEqual(before);
  });

  it('compares only sessions with a known cost', () => {
    const projectsDir = makeTempDir();
    const project = join(projectsDir, '-Users-dev-shop');
    write(join(project, 'known.jsonl'), [
      claudePrompt('known', at(1)),
      claudeCall('priced', at(1)),
    ]);
    const unknown = claudeCall('unpriced', at(1), 9_000) as { message: { model: string } };
    unknown.message.model = 'some-new-model';
    write(join(project, 'unknown.jsonl'), [claudePrompt('unknown', at(1)), unknown]);

    const [claude] = readUsage({ claudeProjectsDir: projectsDir });
    expect(claude!.models).toHaveLength(2);
    expect(claude!.sessionCount).toBe(1);
    expect(claude!.topSession).toMatchObject({ id: 'claude:known', callCount: 1 });
  });

  it('shows a source only once it is read to the end, and drops it when it is turned off', () => {
    const projectsDir = makeTempDir();
    const codexHomeDir = makeTempDir();
    for (const id of ['a', 'b']) {
      write(join(projectsDir, '-Users-dev-shop', `${id}.jsonl`), [
        claudePrompt(id, at(0)),
        claudeCall(`call-${id}`, at(0)),
      ]);
      write(join(codexHomeDir, 'sessions', '2026', '12', '21', `${id}.jsonl`), [
        ...codexMeta(id),
        codexCall(`call-${id}`, at(0)),
      ]);
    }
    const manager = new LocalSessionManager({ claudeProjectsDir: projectsDir, codexHomeDir });
    const sources = () => manager.listUsage().map((usage) => usage.source);

    const steps = manager.scanSteps(scanOptions());
    steps.next();
    expect(sources()).toEqual([]);
    while (!steps.next().done) {
      for (const usage of manager.listUsage()) {
        expect(usage.models[0]!.callCount).toBe(2);
      }
    }
    expect(sources()).toEqual(['claude', 'codex']);

    scanToEnd(manager, scanOptions({ ...ALL_SOURCES, codex: false }));
    expect(sources()).toEqual(['claude']);
    manager.clear();
    expect(sources()).toEqual([]);
  });

  it('lists seven different days across a change of the clocks', () => {
    for (const [timeZone, now] of [
      ['Europe/Kyiv', '2026-10-28T00:30:00+02:00'],
      ['America/New_York', '2026-03-11T23:30:00-04:00'],
    ] as const) {
      process.env.TZ = timeZone;
      const nothing = { chats: [], subagents: [], sessions: new Map() };
      const { days } = summarizeWeek('claude', nothing, Date.parse(now));
      const today = Number(now.slice(8, 10));
      expect(days.map((day) => Number(day.date.slice(8)))).toEqual(
        Array.from({ length: 7 }, (_, index) => today - 6 + index),
      );
    }
  });

  it('reads every file of the week, even past the usual number of sessions', () => {
    const file = (name: string, daysAgo: number) => ({ name, mtimeMs: Date.parse(at(daysAgo)) });
    const files = [file('a', 0), file('b', 9), file('c', 6), file('d', 7)];
    expect(withFilesOfWeek(files, 2, NOW.getTime()).map(({ name }) => name)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });
});
