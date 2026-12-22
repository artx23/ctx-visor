import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { buildUnifiedProtectionActions } from '../../ui/src/lib/session-grouping.js';
import { DaemonServer } from '../src/daemon/server.js';
import { WS_AUTH_PROTOCOL_PREFIX, WS_PROTOCOL_V1 } from '../src/daemon/security.js';
import { readIncrementalJsonlLines } from '../src/daemon/session-reader/incremental-jsonl.js';
import { LocalSessionManager } from '../src/daemon/session-reader/local-session-manager.js';
import {
  extractRedactedStepSummary,
  sanitizeSessionTitle,
} from '../src/daemon/session-reader/title-sanitizer.js';
import { SqliteStorage } from '../src/daemon/storage-sqlite.js';
import { SecretRedactor } from '../src/engines/secret-redactor.js';
import type {
  DaemonToUiMessage,
  ResolvedApprovalRecord,
  StoredRpcEventRecord,
} from '../src/shared/ipc-protocol.js';
import { scanToEnd } from './scan-to-end.js';

const ALL_SOURCES = { enabled: true, claude: true, codex: true, antigravity: true };
const NOW_MS = Date.parse('2026-12-21T15:00:00.000Z');

function rpcEvent(overrides: Partial<StoredRpcEventRecord>): StoredRpcEventRecord {
  return {
    id: 1,
    sessionId: 'proxy-1',
    serverName: 'postgres',
    direction: 'agent_to_server',
    rpcId: 1,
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
    createdAt: '2026-12-21T14:00:20.000Z',
    ...overrides,
  };
}

function decision(overrides: Partial<ResolvedApprovalRecord>): ResolvedApprovalRecord {
  return {
    id: 1,
    requestId: 'req-1',
    sessionId: 'proxy-1',
    serverName: 'postgres',
    toolName: 'query',
    approved: true,
    outcome: 'approved',
    reason: 'Approved in Studio',
    ruleId: null,
    createdAt: '2026-12-21T14:00:19.900Z',
    ...overrides,
  };
}

/** One prompt followed by a `query` call to postgres at each given time. */
function claudeTranscript(callTimes: string[], prompt = 'Check the tables'): string {
  const base = { sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', cwd: '/Users/dev/shop' };
  const lines: unknown[] = [
    {
      ...base,
      type: 'user',
      timestamp: '2026-12-21T13:59:59.000Z',
      message: { role: 'user', content: prompt },
    },
    ...callTimes.map((timestamp, i) => ({
      ...base,
      type: 'assistant',
      timestamp,
      message: {
        id: `msg-${i}`,
        role: 'assistant',
        usage: { input_tokens: 10, output_tokens: 5 },
        content: [{ type: 'tool_use', id: `call-${i}`, name: 'mcp__postgres__query', input: {} }],
      },
    })),
  ];
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

describe('local session accuracy and Protection merging', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => unknown> = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-visor-accuracy-'));
    tempDirs.push(dir);
    return dir;
  }

  function writeClaudeTranscript(content: string): { projectsDir: string; file: string } {
    const projectsDir = makeTempDir();
    mkdirSync(join(projectsDir, '-Users-dev-shop'));
    const file = join(projectsDir, '-Users-dev-shop', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl');
    writeFileSync(file, content, 'utf8');
    return { projectsDir, file };
  }

  function readSessions(projectsDir: string, recentEvents: StoredRpcEventRecord[]) {
    const manager = new LocalSessionManager({ claudeProjectsDir: projectsDir });
    const summaries = scanToEnd(manager, {
      settings: ALL_SOURCES,
      knownServers: new Set(['postgres']),
      readFirewallData: () => ({ recentEvents, proxySessions: [] }),
      redactor: new SecretRedactor(),
      nowMs: NOW_MS,
    });
    expect(summaries).toHaveLength(1);
    return { summary: summaries[0]!, detail: manager.getSessionDetail(summaries[0]!.id)! };
  }

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('masks assignments that start a line inside a longer prompt or command', () => {
    const redactor = new SecretRedactor();
    const secret = 'ExampleSecret987654';
    for (const prompt of [
      `Debug this config:\nDB_PASSWORD=${secret}`,
      `Debug this config:\r\nDB_PASSWORD=${secret}\r\nthanks`,
      `Fix the config:\n  password: ${secret}\n  user: app`,
      `password:\n  ${secret}`,
      `DB_PASSWORD =\n${secret}`,
      `please set password: ${secret} for me`,
      `please set password:\n  ${secret}\nthanks`,
      `note: password: "two ${secret}" is wrong`,
      `note: password: "two ${secret}`,
    ]) {
      const title = sanitizeSessionTitle(prompt, redactor);
      expect(title).not.toContain(secret);
      expect(title).toContain('[REDACTED:');
      expect(title).not.toMatch(/[\r\n]/);
    }
    for (const input of [
      { command: `set -e\nexport API_TOKEN=${secret}\nnpm start` },
      { cmd: ['env', `API_TOKEN=${secret}`, 'npm', 'start'] },
    ]) {
      expect(extractRedactedStepSummary(input, redactor)).not.toContain(secret);
    }

    for (const command of [
      `psql --password ${secret} appdb`,
      `mycli --api-key=${secret} deploy`,
      `mycli --token "${secret} with spaces" deploy`,
      `cd app && DB_PASSWORD=${secret} npm start`,
      `mycli --password "${secret} with spaces`,
      `bash -lc "psql --password ${secret} appdb"`,
      `bash -lc 'DB_PASSWORD=${secret} npm start'`,
      `bash -lc "mycli --password \\"my ${secret}\\" deploy"`,
      `sh -c 'echo don"t; DB_PASSWORD="two ${secret}" npm start'`,
      `mycli --password "${'long '.repeat(900)}${secret}" deploy`,
    ]) {
      const [tool] = command.split(' ');
      for (const input of [
        { command },
        { CommandLine: command },
        { cmd: ['bash', '-lc', command] },
        command,
        JSON.stringify({ command }),
      ]) {
        const summary = extractRedactedStepSummary(input, redactor, 200);
        expect(summary).toContain(tool);
        expect(summary).toContain('[REDACTED:');
        expect(summary).not.toContain(secret);
      }
    }
    expect(extractRedactedStepSummary({ command: `echo "it's fine" don't` }, redactor)).toBe(
      `echo "it's fine" don't`,
    );
    expect(extractRedactedStepSummary({ command: '[ -f a.txt ] && cat a.txt' }, redactor)).toBe(
      '[ -f a.txt ] && cat a.txt',
    );
    for (const prompt of [
      `please run DB_PASSWORD=${secret} now`,
      `please run DB_PASSWORD="two ${secret}" now`,
      `it doesn't start: DB_PASSWORD=${secret} isn't read`,
      `why does \`DB_PASSWORD=${secret}\` fail (DB_PASSWORD=${secret})?`,
      `the 5" screen: DB_PASSWORD="two ${secret}" fails`,
      `run DB_PASSWORD="two ${secret}`,
      `run DB_PASSWORD=ab"two ${secret}" now`,
      `use {"password": "two ${secret}", "user": "me"} here`,
      `run CMD="DB_PASSWORD=${secret} start" now`,
      `run mycli --password=${secret} now`,
      `set db.password=${secret} there`,
    ]) {
      const title = sanitizeSessionTitle(prompt, redactor);
      expect(title).toContain('[REDACTED:');
      expect(title).not.toContain(secret);
    }
    expect(sanitizeSessionTitle(`why doesn't "npm test"  print 'ok: done'?`, redactor)).toBe(
      `why doesn't "npm test" print 'ok: done'?`,
    );
    // Too long to parse: the escaped text would hide the secret from the redactor.
    const hugeArgs = JSON.stringify({ content: `x\nDB_PASSWORD=${secret}\n${'y'.repeat(17_000)}` });
    expect(extractRedactedStepSummary(hugeArgs, redactor)).toBeNull();
    const hugeList = JSON.stringify([`DB_PASSWORD=${secret}`, 'y'.repeat(17_000)]);
    expect(extractRedactedStepSummary(hugeList, redactor)).toBeNull();

    // The scan window must not cut a secret in half, nor blank out text without spaces.
    const token = `sk-proj-${'A9b8C7d6E5f4G3h2'.repeat(3)}`;
    for (const spaces of [4_096 - 3 - 12, 65_536 - 3 - 12]) {
      const cut = sanitizeSessionTitle(`Use${' '.repeat(spaces)}${token}`, redactor);
      expect(cut).toMatch(/^Use( \[REDACTED:\w+\])?$/);
    }
    // Longer than the window even without the blank space.
    const run = `${token}?${'a'.repeat(5_000)}`;
    expect(sanitizeSessionTitle(`Use${' '.repeat(3_050)}${run}`, redactor)).not.toContain('A9b8');
    expect(sanitizeSessionTitle('検'.repeat(3_000), redactor)).toHaveLength(120);
  });

  it('re-reads a transcript that was rewritten in place without changing its size', () => {
    const file = join(makeTempDir(), 'session.jsonl');
    writeFileSync(file, '{"title":"old"}\n');
    utimesSync(file, 1_000, 1_000);
    const first = readIncrementalJsonlLines(file);
    expect(first.lines).toEqual(['{"title":"old"}']);

    const unchanged = readIncrementalJsonlLines(file, first.cursor);
    expect(unchanged).toMatchObject({ reset: false, lines: [] });

    writeFileSync(file, '{"title":"new"}\n');
    utimesSync(file, 2_000, 2_000);
    const rewritten = readIncrementalJsonlLines(file, unchanged.cursor);
    expect(rewritten).toMatchObject({ reset: true, lines: ['{"title":"new"}'] });

    appendFileSync(file, '{"title":"more"}\n');
    utimesSync(file, 3_000, 3_000);
    expect(readIncrementalJsonlLines(file, rewritten.cursor)).toMatchObject({
      reset: false,
      lines: ['{"title":"more"}'],
    });
  });

  it('notices a short transcript replaced by a longer one', () => {
    const file = join(makeTempDir(), 'session.jsonl');
    writeFileSync(file, '{"title":"old"}\n');
    const first = readIncrementalJsonlLines(file);
    writeFileSync(file, '{"title":"brand new"}\n{"title":"second"}\n');
    expect(readIncrementalJsonlLines(file, first.cursor)).toMatchObject({
      reset: true,
      lines: ['{"title":"brand new"}', '{"title":"second"}'],
    });
  });

  it('gets past a line longer than one read pass', () => {
    const file = join(makeTempDir(), 'session.jsonl');
    const longLine = 'x'.repeat(20_000);
    const nextLine = 'y'.repeat(9_000);
    writeFileSync(file, `${longLine}\n${nextLine}\nlast\n`);
    const options = { chunkBytes: 4_096, maxSingleLineBytes: 32_768, maxPassBytes: 8_192 };
    const lines: string[] = [];
    let cursor;
    let passes = 0;
    for (let hasMore = true; hasMore && passes < 10; passes += 1) {
      const result = readIncrementalJsonlLines(file, cursor, options);
      lines.push(...result.lines);
      ({ cursor, hasMore } = result);
    }
    expect(lines).toEqual([longLine, nextLine, 'last']);
    expect(passes).toBeGreaterThan(1);
  });

  it('dates a session by its events, not by when its file was last touched', () => {
    const { projectsDir, file } = writeClaudeTranscript(
      `${JSON.stringify({ type: 'summary', summary: 'Yesterday' })}\n${claudeTranscript([
        '2026-12-21T14:00:00.000Z',
      ])}${JSON.stringify({ type: 'custom-title', customTitle: 'Renamed today' })}\n`,
    );
    const nextDayMs = NOW_MS + 86_400_000;
    utimesSync(file, nextDayMs / 1_000, nextDayMs / 1_000);
    const summaries = scanToEnd(new LocalSessionManager({ claudeProjectsDir: projectsDir }), {
      settings: ALL_SOURCES,
      knownServers: new Set(),
      readFirewallData: () => ({ recentEvents: [], proxySessions: [] }),
      redactor: new SecretRedactor(),
      nowMs: nextDayMs + 1_000,
    });
    expect(summaries[0]).toMatchObject({
      title: 'Renamed today',
      status: 'idle',
      startedAt: '2026-12-21T13:59:59.000Z',
      lastActivityAt: '2026-12-21T14:00:00.000Z',
    });
  });

  it('shows the most recent copy when two transcripts share a session id', () => {
    const { projectsDir, file } = writeClaudeTranscript(
      claudeTranscript(['2026-12-21T14:30:00.000Z']),
    );
    mkdirSync(join(projectsDir, '-Users-dev-copy'));
    const staleCopy = join(projectsDir, '-Users-dev-copy', 'stale.jsonl');
    writeFileSync(staleCopy, claudeTranscript(['2026-12-21T14:00:00.000Z']));
    for (const [newerFile, olderFile] of [
      [file, staleCopy],
      [staleCopy, file],
    ] as const) {
      utimesSync(newerFile, 2_000, 2_000);
      utimesSync(olderFile, 1_000, 1_000);
      const { summary } = readSessions(projectsDir, []);
      expect(summary.lastActivityAt).toBe('2026-12-21T14:30:00.000Z');
    }
  });

  it('finds the current Codex session behind a history larger than the scan budget', () => {
    const codexHomeDir = makeTempDir();
    for (const [day, count] of [['2026/12/20', 2_600], ['2026/12/21', 1]] as const) {
      const folder = join(codexHomeDir, 'sessions', ...day.split('/'));
      mkdirSync(folder, { recursive: true });
      for (let i = 0; i < count; i += 1) {
        const isCurrent = day === '2026/12/21';
        writeFileSync(
          join(folder, `rollout-${day.replaceAll('/', '-')}-${String(i).padStart(5, '0')}.jsonl`),
          isCurrent
            ? `${JSON.stringify({
                timestamp: '2026-12-21T14:00:00.000Z',
                type: 'event_msg',
                payload: { type: 'user_message', message: 'Current session' },
              })}\n`
            : '',
        );
      }
    }
    const summaries = scanToEnd(new LocalSessionManager({ codexHomeDir }), {
      settings: ALL_SOURCES,
      knownServers: new Set(),
      readFirewallData: () => ({ recentEvents: [], proxySessions: [] }),
      redactor: new SecretRedactor(),
      nowMs: NOW_MS,
    });
    expect(summaries.map((s) => s.title)).toEqual(['Current session']);
  });

  it('finds the current Antigravity conversation behind more folders than it scans', () => {
    const antigravityBrainDir = makeTempDir();
    // First, middle and last names, so no fixed directory order passes by luck.
    for (const current of ['0000', '0300', '0599']) {
      for (let i = 0; i < 600; i += 1) {
        const id = String(i).padStart(4, '0');
        const logs = join(antigravityBrainDir, id, '.system_generated', 'logs');
        mkdirSync(logs, { recursive: true });
        const file = join(logs, 'transcript.jsonl');
        writeFileSync(
          file,
          `${JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-21T14:00:00Z',
            content: `Conversation ${id}`,
          })}\n`,
        );
        const mtimeSec = (id === current ? NOW_MS : NOW_MS - 86_400_000) / 1_000;
        utimesSync(file, mtimeSec, mtimeSec);
      }
      const summaries = scanToEnd(new LocalSessionManager({ antigravityBrainDir }), {
        settings: ALL_SOURCES,
        knownServers: new Set(),
        readFirewallData: () => ({ recentEvents: [], proxySessions: [] }),
        redactor: new SecretRedactor(),
        nowMs: NOW_MS,
      });
      expect(summaries.map((s) => s.title)).toContain(`Conversation ${current}`);
    }
  });

  it('matches a proxied call to the closest step and reports how many calls were measured', () => {
    const { projectsDir } = writeClaudeTranscript(
      claudeTranscript(['2026-12-21T14:00:00.000Z', '2026-12-21T14:00:20.000Z']),
    );
    // Only the second call is still among the recent events.
    const { summary, detail } = readSessions(projectsDir, [rpcEvent({ id: 7 })]);
    const steps = detail.tasks[0]!.steps;
    expect(steps.map((s) => s.firewallCall?.eventId ?? null)).toEqual([null, 7]);
    expect(summary).toMatchObject({ mcpCallCount: 2, measuredMcpCallCount: 1, mcpTokens: 10 });

    // A call held for approval is recorded late and must still match through the wide window.
    const held = readSessions(projectsDir, [
      rpcEvent({ id: 8, createdAt: '2026-12-21T14:00:55.000Z' }),
    ]);
    expect(held.summary.measuredMcpCallCount).toBe(1);
  });

  it('keeps the order of calls that were made one after another', () => {
    const at = (time: string) => `2026-12-21T14:00:${time}Z`;
    const base = { sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', cwd: '/Users/dev/shop' };
    const call = (id: string, start: string, end: string) => [
      {
        ...base,
        type: 'assistant',
        timestamp: at(start),
        message: {
          id: `msg-${id}`,
          role: 'assistant',
          usage: { input_tokens: 10, output_tokens: 5 },
          content: [{ type: 'tool_use', id, name: 'mcp__postgres__query', input: {} }],
        },
      },
      {
        ...base,
        type: 'user',
        timestamp: at(end),
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
        },
      },
    ];
    const matchedEvents = (steps: unknown[], events: StoredRpcEventRecord[]) => {
      const lines = steps.map((line) => JSON.stringify(line)).join('\n');
      const { projectsDir } = writeClaudeTranscript(`${claudeTranscript([])}${lines}\n`);
      return readSessions(projectsDir, events).detail.tasks[0]!.steps.map(
        (s) => s.firewallCall?.eventId ?? null,
      );
    };
    // The first call waited for approval, so it was recorded just before the second one started.
    expect(
      matchedEvents(
        [...call('a', '00.000', '02.900'), ...call('b', '03.000', '04.000')],
        [
          rpcEvent({ id: 1, rpcId: 1, createdAt: at('02.500') }),
          rpcEvent({ id: 2, rpcId: 2, createdAt: at('03.800') }),
        ],
      ),
    ).toEqual([1, 2]);
    // Side by side: the short call cannot have waited for the late event.
    const [slowStart, slowEnd] = call('slow', '00.000', '25.000');
    const [fastStart, fastEnd] = call('fast', '00.100', '00.900');
    expect(
      matchedEvents(
        [slowStart, fastStart, fastEnd, slowEnd],
        [
          rpcEvent({ id: 1, rpcId: 1, createdAt: at('00.200') }),
          rpcEvent({ id: 2, rpcId: 2, createdAt: at('24.000') }),
        ],
      ),
    ).toEqual([2, 1]);
  });

  it('keeps the newest copy of a session even when the desktop app was used later', () => {
    const projectsDir = makeTempDir();
    const desktopDir = makeTempDir();
    const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const write = (project: string, content: string, mtimeSec: number) => {
      mkdirSync(join(projectsDir, project));
      const file = join(projectsDir, project, `${sessionId}.jsonl`);
      writeFileSync(file, content, 'utf8');
      utimesSync(file, mtimeSec, mtimeSec);
    };
    const recent = claudeTranscript(['2026-12-21T14:30:00.000Z', '2026-12-21T14:31:00.000Z']);
    write('-Users-dev-shop', recent, 1_000);
    // Copied last, so its file is newer although it stops earlier.
    write('-Users-dev-copy', claudeTranscript(['2026-12-21T14:00:00.000Z']), 2_000);
    const metaDir = join(desktopDir, 'claude-code-sessions', 'account', 'org');
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(
      join(metaDir, 'local_1.json'),
      JSON.stringify({
        sessionId: 'local_1',
        cliSessionId: sessionId,
        title: 'Shop',
        createdAt: Date.parse('2026-12-21T13:00:00.000Z'),
        lastActivityAt: Date.parse('2026-12-21T14:50:00.000Z'),
      }),
    );
    const summaries = scanToEnd(
      new LocalSessionManager({ claudeProjectsDir: projectsDir, claudeDesktopDir: desktopDir }),
      {
        settings: ALL_SOURCES,
        knownServers: new Set(['postgres']),
        readFirewallData: () => ({ recentEvents: [], proxySessions: [] }),
        redactor: new SecretRedactor(),
        nowMs: NOW_MS,
      },
    );
    expect(summaries).toMatchObject([
      { title: 'Shop', mcpCallCount: 2, lastActivityAt: '2026-12-21T14:50:00.000Z' },
    ]);
  });

  it('keeps numeric and string JSON-RPC ids apart when pairing responses', () => {
    const events = [
      rpcEvent({ id: 1, rpcId: 1 }),
      rpcEvent({ id: 2, rpcId: '1', createdAt: '2026-12-21T14:00:20.100Z' }),
      rpcEvent({ id: 3, rpcId: 1, direction: 'server_to_agent', exactTokens: 100 }),
      rpcEvent({ id: 4, rpcId: '1', direction: 'server_to_agent', exactTokens: 1_000 }),
    ];
    const actions = buildUnifiedProtectionActions(events);
    expect(actions.map((a) => a.tokens).sort((a, b) => a - b)).toEqual([110, 1_010]);

    const { projectsDir } = writeClaudeTranscript(claudeTranscript(['2026-12-21T14:00:20.000Z']));
    expect(readSessions(projectsDir, events).summary.mcpTokens).toBe(110);
  });

  it('merges each approval decision with the call it belongs to', () => {
    const approved = buildUnifiedProtectionActions(
      [rpcEvent({ id: 1, payload: { sql: 'select 1' } })],
      [decision({})],
    );
    expect(approved).toHaveLength(1);
    expect(approved[0]).toMatchObject({ status: 'approved', requestPayload: { sql: 'select 1' } });

    const blockedCall = rpcEvent({ id: 1, blocked: true, policyReason: 'Rejected' });
    const denied = { approved: false, outcome: 'blocked' } as const;
    expect(buildUnifiedProtectionActions([blockedCall], [decision(denied)])).toHaveLength(1);

    // A decision from another session, or a second one, is a separate action.
    expect(
      buildUnifiedProtectionActions(
        [blockedCall],
        [decision(denied), decision({ ...denied, id: 2, sessionId: 'proxy-2' })],
      ),
    ).toHaveLength(2);
    expect(
      buildUnifiedProtectionActions([blockedCall], [decision(denied), decision({ ...denied, id: 2 })]),
    ).toHaveLength(2);
  });

  it('never credits the user with a call that policy allowed on its own', () => {
    const at = (time: string) => `2026-12-21T14:00:${time}Z`;
    const asked = { policyAction: 'ask', policyRuleId: 'ask-query' } as const;
    const actions = buildUnifiedProtectionActions(
      [
        rpcEvent({ id: 1, rpcId: 1, createdAt: at('19.890'), policyAction: 'allow' }),
        rpcEvent({ id: 2, rpcId: 2, createdAt: at('20.400'), ...asked }),
        rpcEvent({ id: 3, rpcId: 3, createdAt: at('20.600'), ...asked }),
      ],
      // Newest first, as the daemon lists them.
      [
        decision({ id: 2, reason: 'second', ruleId: 'ask-query', createdAt: at('20.450') }),
        decision({ id: 1, reason: 'first', ruleId: 'ask-query', createdAt: at('19.900') }),
      ],
    );
    expect(actions.map((a) => [a.key, a.status, a.detail])).toEqual([
      ['rpc-3', 'approved', 'second'],
      ['rpc-2', 'approved', 'first'],
      ['rpc-1', 'allowed', null],
    ]);
  });

  it('counts only tool traffic as tool wait time and call tokens', () => {
    const storage = new SqliteStorage({ dbPath: join(makeTempDir(), 'state.db') });
    cleanups.push(() => storage.close());
    storage.upsertSession({
      sessionId: 'proxy-1',
      serverName: 'postgres',
      proxyPid: 1,
      childPid: 2,
      command: 'node',
      commandArgs: [],
      startedAt: '2026-12-21T14:00:00.000Z',
    });
    for (const [method, toolName, latencyMs] of [
      ['initialize', undefined, 4_000],
      ['tools/list', undefined, 900],
      ['tools/call', 'query', 25],
    ] as const) {
      storage.recordRpcEvent({
        sessionId: 'proxy-1',
        serverName: 'postgres',
        direction: 'server_to_agent',
        rpcId: method,
        method,
        toolName,
        latencyMs,
        estimatedTokens: 1,
        exactTokens: 1,
        blocked: false,
        redactionHits: [],
        payload: {},
        timestamp: '2026-12-21T14:00:01.000Z',
      });
    }
    expect(storage.getSession('proxy-1')).toMatchObject({ totalLatencyMs: 25, callTokens: 1 });
  });

  it('still pushes a session update that an HTTP request saw first', async () => {
    const { projectsDir, file } = writeClaudeTranscript(claudeTranscript([]));
    const authToken = 'b'.repeat(64);
    const daemon = new DaemonServer({
      homeDir: makeTempDir(),
      port: 0,
      authToken,
      idleExitMs: 0,
      sessionReaderRoots: { claudeProjectsDir: projectsDir },
    });
    cleanups.push(() => daemon.close());
    const { port } = await daemon.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' };
    await fetch(`${baseUrl}/api/local-sessions/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: true }),
    });

    const { code } = daemon.issueOneTimeUiBootstrapCode();
    const exchange = await fetch(`${baseUrl}/api/ui-session/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ code }),
    });
    const { uiToken } = (await exchange.json()) as { uiToken: string };
    const pushedTitles: string[][] = [];
    const uiWs = new WebSocket(
      `ws://127.0.0.1:${port}/ws/ui`,
      [WS_PROTOCOL_V1, `${WS_AUTH_PROTOCOL_PREFIX}${uiToken}`],
      { headers: { Origin: baseUrl } },
    );
    cleanups.push(() => uiWs.terminate());
    uiWs.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as DaemonToUiMessage;
      if (msg.type === 'local_sessions_updated') {
        pushedTitles.push(msg.localSessions.map((s) => `${s.title} ${s.taskCount}`));
      }
    });
    await new Promise<void>((resolveOpen, rejectOpen) => {
      uiWs.once('open', () => resolveOpen());
      uiWs.once('error', rejectOpen);
    });

    appendFileSync(
      file,
      claudeTranscript([], 'Second prompt').replaceAll('13:59:59', '14:05:00'),
      'utf8',
    );
    const listed = await fetch(`${baseUrl}/api/local-sessions`, { headers });
    const seen = (await listed.json()) as { sessions: Array<{ taskCount: number }> };
    expect(seen.sessions[0]!.taskCount).toBe(2);

    await expect.poll(() => pushedTitles.at(-1), { timeout: 6_000 }).toEqual(['Check the tables 2']);
  }, 10_000);
});
