import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonServer } from '../src/daemon/server.js';
import {
  LocalSessionManager,
  type SessionScanOptions,
} from '../src/daemon/session-reader/local-session-manager.js';
import { SecretRedactor } from '../src/engines/secret-redactor.js';
import type {
  LocalSessionReaderStatus,
  LocalSessionSummary,
  StoredRpcEventRecord,
  StudioSnapshot,
} from '../src/shared/ipc-protocol.js';
import { scanToEnd } from './scan-to-end.js';

const SETTINGS = { enabled: true, claude: true, codex: true, antigravity: true };
const NOW_MS = Date.parse('2026-12-21T15:00:00.000Z');
const SECRET_PATTERN = { id: 'acme', label: 'ACME', pattern: 'ACME-[0-9]+' };

interface SessionsResponse {
  status: LocalSessionReaderStatus;
  sessions: LocalSessionSummary[];
}

/** `turns` prompts, each answered with one postgres call and `fillerBytes` of text. */
function transcript(sessionId: string, title: string, turns: number, fillerBytes: number): string {
  const lines: string[] = [];
  const at = (turn: number, second: number) =>
    new Date(Date.parse('2026-12-21T10:00:00.000Z') + turn * 60_000 + second * 1_000).toISOString();
  for (let turn = 0; turn < turns; turn += 1) {
    const base = { sessionId, cwd: '/Users/dev/shop' };
    lines.push(
      JSON.stringify({
        ...base,
        type: 'user',
        timestamp: at(turn, 0),
        message: { role: 'user', content: `${title} ${turn}` },
      }),
      JSON.stringify({
        ...base,
        type: 'assistant',
        timestamp: at(turn, 5),
        message: {
          id: `msg-${turn}`,
          role: 'assistant',
          usage: { input_tokens: 10, output_tokens: 5 },
          content: [
            { type: 'text', text: 'x'.repeat(fillerBytes) },
            { type: 'tool_use', id: `call-${turn}`, name: 'mcp__postgres__query', input: {} },
          ],
        },
      }),
    );
  }
  return `${lines.join('\n')}\n`;
}

function queryEvent(id: number, createdAt: string): StoredRpcEventRecord {
  return {
    id,
    sessionId: 'proxy-1',
    serverName: 'postgres',
    direction: 'agent_to_server',
    rpcId: id,
    method: 'tools/call',
    toolName: 'query',
    latencyMs: null,
    estimatedTokens: 10,
    exactTokens: 10,
    tokensExact: true,
    blocked: false,
    policyAction: null,
    policySource: null,
    policyRuleId: null,
    policyReason: null,
    redactionCount: 0,
    redactionHits: [],
    payload: {},
    createdAt,
  };
}

describe('scanning session history in slices', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => unknown> = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-visor-scan-'));
    tempDirs.push(dir);
    return dir;
  }

  function writeSession(projectsDir: string, name: string, content: string, mtimeSec: number) {
    const dir = join(projectsDir, '-Users-dev-shop');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.jsonl`), content, 'utf8');
    utimesSync(join(dir, `${name}.jsonl`), mtimeSec, mtimeSec);
  }

  function scanOptions(overrides: Partial<SessionScanOptions> = {}): SessionScanOptions {
    return {
      settings: SETTINGS,
      knownServers: new Set(['postgres']),
      redactor: new SecretRedactor(),
      readFirewallData: () => ({
        recentEvents: [
          queryEvent(1, '2026-12-21T10:00:05.100Z'),
          queryEvent(2, '2026-12-21T10:01:05.100Z'),
        ],
        proxySessions: [],
      }),
      nowMs: NOW_MS,
      ...overrides,
    };
  }

  function drain(manager: LocalSessionManager, options = scanOptions()) {
    return scanToEnd(manager, options)
      .map((summary) => manager.getSessionDetail(summary.id)!)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async function startDaemon(projectsDir: string) {
    const authToken = 'c'.repeat(64);
    const daemon = new DaemonServer({
      homeDir: makeTempDir(),
      port: 0,
      authToken,
      idleExitMs: 0,
      sessionReaderRoots: { claudeProjectsDir: projectsDir },
    });
    cleanups.push(() => daemon.close());
    const { port } = await daemon.start();
    return async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as T;
    };
  }

  /** Enough text that reading it takes many slices. */
  function writeLongHistory(projectsDir: string, title = 'Task'): void {
    for (let i = 0; i < 8; i += 1) {
      writeSession(projectsDir, `s${i}`, transcript(`s${i}`, `${title} s${i}`, 60, 100_000), 1_000 - i);
    }
  }

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shows newest sessions first and never a half-read one', () => {
    const projectsDir = makeTempDir();
    writeSession(projectsDir, 'old', transcript('old', 'Old', 30, 40_000), 1_000);
    writeSession(projectsDir, 'new', transcript('new', 'New', 30, 40_000), 3_000);
    writeSession(projectsDir, 'mid', transcript('mid', 'Mid', 30, 40_000), 2_000);
    const expected = drain(new LocalSessionManager({ claudeProjectsDir: projectsDir }));
    expect(expected.map((s) => s.taskCount)).toEqual([30, 30, 30]);
    expect(expected.reduce((sum, s) => sum + s.measuredMcpCallCount, 0)).toBe(2);

    const manager = new LocalSessionManager({ claudeProjectsDir: projectsDir });
    const steps = manager.scanSteps(scanOptions());
    const appeared: string[] = [];
    let stepCount = 0;
    while (!steps.next().done) {
      stepCount += 1;
      manager.publishProgress();
      for (const { title, taskCount } of manager.listSummaries()) {
        expect(taskCount).toBe(30);
        if (!appeared.includes(title)) {
          appeared.push(title);
        }
      }
    }
    expect(appeared).toEqual(['New 0', 'Mid 0', 'Old 0']);
    expect(stepCount).toBeGreaterThan(10);
    expect(manager.getStatus(SETTINGS).scanProgress).toBeNull();
    // Publishing on the way must not change the result, calls through the firewall included.
    expect(
      manager
        .listSummaries()
        .map((s) => manager.getSessionDetail(s.id)!)
        .sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(expected);
  });

  it('carries on from where a dropped scan stopped', () => {
    const projectsDir = makeTempDir();
    writeSession(projectsDir, 'one', transcript('one', 'One', 50, 40_000), 2_000);
    writeSession(projectsDir, 'two', transcript('two', 'Two', 50, 40_000), 1_000);
    const expected = drain(new LocalSessionManager({ claudeProjectsDir: projectsDir }));
    const countSteps = (manager: LocalSessionManager) => {
      const steps = manager.scanSteps(scanOptions());
      let count = 1;
      while (!steps.next().done) {
        count += 1;
      }
      return count;
    };
    const fullScan = countSteps(new LocalSessionManager({ claudeProjectsDir: projectsDir }));
    expect(fullScan).toBeGreaterThan(20);

    for (let stopAfter = 1; stopAfter < fullScan; stopAfter += 1) {
      const manager = new LocalSessionManager({ claudeProjectsDir: projectsDir });
      const dropped = manager.scanSteps(scanOptions());
      for (let i = 0; i < stopAfter; i += 1) {
        dropped.next();
      }
      const resumed = countSteps(manager);
      if (stopAfter > fullScan - 5) {
        expect(resumed).toBeLessThan(fullScan);
      }
      expect(drain(manager)).toEqual(expected);
      expect(dropped.next()).toEqual({ done: true, value: false });
    }
  });

  it('does not read anything for a scan that was replaced before it began', () => {
    const projectsDir = makeTempDir();
    writeSession(projectsDir, 'one', transcript('one', 'Deploy ACME-123', 2, 10), 1_000);
    const manager = new LocalSessionManager({ claudeProjectsDir: projectsDir });

    const outdated = manager.scanSteps(scanOptions());
    const redactor = new SecretRedactor({ customPatterns: [SECRET_PATTERN] });
    const current = manager.scanSteps(scanOptions({ redactor }));
    expect(outdated.next()).toEqual({ done: true, value: false });
    while (!current.next().done) {
      // Keep going.
    }
    expect(manager.listSummaries()[0]!.title).toBe('Deploy [REDACTED:ACME] 0');
  });

  it('stops a running scan when a source is turned off', () => {
    const projectsDir = makeTempDir();
    writeSession(projectsDir, 'one', transcript('one', 'One', 3, 300_000), 1_000);
    const manager = new LocalSessionManager({ claudeProjectsDir: projectsDir });
    const running = manager.scanSteps(scanOptions());
    running.next();
    running.next();
    manager.publishProgress();
    manager.applySettings({ ...SETTINGS, claude: false });
    expect(manager.getStatus(SETTINGS).scanProgress).toBeNull();
    expect(running.next()).toEqual({ done: true, value: false });
    expect(manager.listSummaries()).toEqual([]);
  });

  it('reports no total until every source has listed its files', () => {
    const projectsDir = makeTempDir();
    const brainDir = makeTempDir();
    writeSession(projectsDir, 'one', transcript('one', 'One', 2, 10), 1_000);
    for (let i = 0; i < 30; i += 1) {
      mkdirSync(join(brainDir, `empty-${i}`));
    }
    const manager = new LocalSessionManager({
      claudeProjectsDir: projectsDir,
      antigravityBrainDir: brainDir,
    });
    const totals: Array<number | null> = [];
    const steps = manager.scanSteps(scanOptions());
    while (!steps.next().done) {
      manager.publishProgress();
      totals.push(manager.getStatus(SETTINGS).scanProgress!.filesTotal);
    }
    expect(totals[0]).toBeNull();
    expect(new Set(totals)).toEqual(new Set([null, 1]));
    expect(totals.lastIndexOf(null)).toBeLessThan(totals.indexOf(1));
  });

  it('keeps the sessions of a source that fails, and only those', () => {
    const projectsDir = makeTempDir();
    const codexHomeDir = makeTempDir();
    const codexDay = join(codexHomeDir, 'sessions', '2026', '12', '21');
    mkdirSync(codexDay, { recursive: true });
    writeFileSync(
      join(codexDay, 'rollout-1.jsonl'),
      `${JSON.stringify({
        timestamp: '2026-12-21T14:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Codex task' },
      })}\n`,
    );
    writeSession(projectsDir, 'one', transcript('one', 'One', 1, 10), 1_000);
    const manager = new LocalSessionManager({ claudeProjectsDir: projectsDir, codexHomeDir });
    expect(drain(manager).map((s) => s.title).sort()).toEqual(['Codex task', 'One 0']);

    rmSync(join(projectsDir, '-Users-dev-shop', 'one.jsonl'));
    const codexIndex = (manager as unknown as { codexIndex: { scanSteps: () => unknown } })
      .codexIndex;
    codexIndex.scanSteps = () => {
      throw new Error('broken');
    };
    expect(drain(manager).map((s) => s.title)).toEqual(['Codex task']);
  });

  /** Resolves while the first scan is still going on. */
  async function untilScanning(call: Awaited<ReturnType<typeof startDaemon>>): Promise<void> {
    for (;;) {
      const { localSessionReader } = await call<StudioSnapshot>('GET', '/api/snapshot');
      expect(localSessionReader!.lastScannedAt).toBeNull();
      if (localSessionReader!.enabled) {
        return;
      }
    }
  }

  it('answers other requests while a long history is being read', async () => {
    const projectsDir = makeTempDir();
    writeLongHistory(projectsDir);
    const call = await startDaemon(projectsDir);

    let connected = false;
    const connecting = call<SessionsResponse>('POST', '/api/local-sessions/config', {
      enabled: true,
    }).finally(() => {
      connected = true;
    });
    let sawUnfinishedSnapshot = false;
    while (!connected) {
      const snapshot = await call<StudioSnapshot>('GET', '/api/snapshot');
      sawUnfinishedSnapshot ||=
        snapshot.localSessionReader!.enabled && snapshot.localSessionReader!.lastScannedAt === null;
    }
    expect(sawUnfinishedSnapshot).toBe(true);

    const { status, sessions } = await connecting;
    expect(sessions).toHaveLength(8);
    expect(status.lastScannedAt).not.toBeNull();
    expect(status.scanProgress).toBeNull();
  }, 20_000);

  it('applies a new redaction rule to a scan that is already running', async () => {
    const projectsDir = makeTempDir();
    writeLongHistory(projectsDir, 'Rotate ACME-456 for');
    const call = await startDaemon(projectsDir);

    const connecting = call<SessionsResponse>('POST', '/api/local-sessions/config', {
      enabled: true,
    });
    await untilScanning(call);
    await call('PUT', '/api/policies', {
      version: 1,
      disabledTools: {},
      rules: [],
      customRedactionPatterns: [SECRET_PATTERN],
      approvalTimeoutMs: 35_000,
    });
    // The first request waits for the scan that replaced its own.
    const { sessions } = await connecting;
    expect(sessions).toHaveLength(8);
    for (const { title } of sessions) {
      expect(title).toContain('[REDACTED:ACME]');
    }
  }, 20_000);

  it('stops reading as soon as the reader is disconnected', async () => {
    const projectsDir = makeTempDir();
    writeLongHistory(projectsDir);
    const call = await startDaemon(projectsDir);

    const connecting = call<SessionsResponse>('POST', '/api/local-sessions/config', {
      enabled: true,
    });
    await untilScanning(call);
    const off = await call<SessionsResponse>('POST', '/api/local-sessions/config', {
      enabled: false,
    });
    expect(off).toMatchObject({ status: { enabled: false, scanProgress: null }, sessions: [] });
    expect(await connecting).toMatchObject({ status: { enabled: false }, sessions: [] });
  }, 20_000);

  it('does not leave the progress on screen when a scan breaks', async () => {
    const projectsDir = makeTempDir();
    writeLongHistory(projectsDir);
    const authToken = 'e'.repeat(64);
    const daemon = new DaemonServer({
      homeDir: makeTempDir(),
      port: 0,
      authToken,
      idleExitMs: 0,
      sessionReaderRoots: { claudeProjectsDir: projectsDir },
    });
    cleanups.push(() => daemon.close());
    await daemon.start();
    const internals = daemon as unknown as {
      localSessionManager: LocalSessionManager;
      visorSettings: { localSessionReader: typeof SETTINGS };
      scanLocalSessions(): Promise<void>;
    };
    internals.visorSettings.localSessionReader = SETTINGS;
    const manager = internals.localSessionManager;
    const original = manager.scanSteps.bind(manager);
    manager.scanSteps = function* (options) {
      const steps = original(options);
      for (let i = 0; i < 20; i += 1) {
        steps.next();
        yield;
      }
      manager.publishProgress();
      expect(manager.getStatus(SETTINGS).scanProgress).not.toBeNull();
      throw new Error('database is locked');
    };
    await internals.scanLocalSessions();
    expect(manager.getStatus(SETTINGS).scanProgress).toBeNull();
  }, 20_000);
});
