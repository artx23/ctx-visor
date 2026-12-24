import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDefaultPolicyConfig,
  savePolicyConfigAtomic,
  setToolEnabled,
} from '../src/engines/policy-store.js';
import { DiagnosticLineRedactor } from '../src/proxy/diagnostic-redactor.js';
import { attachNdjsonFramer } from '../src/proxy/ndjson-framer.js';
import {
  StdioProxySession,
  type ApprovalResolution,
  type ProxyTelemetryEvent,
} from '../src/proxy/stdio-proxy.js';
import { SecretRedactor } from '../src/engines/secret-redactor.js';
import type { JsonRpcMessage } from '../src/shared/protocol.js';
import { fakeToken } from './fixtures/synthetic-secrets.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(testDir, '..');
const distBin = resolve(cliRoot, 'dist/bin.js');
const mockServerFixture = resolve(testDir, 'fixtures/mock-mcp-server.mjs');

const tempDirs: string[] = [];
const activeSessions: StdioProxySession[] = [];

function createIsolatedHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-visor-proxy-test-'));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

async function waitForPidExit(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return !isPidAlive(pid);
}

class RpcStreamHarness {
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly rawLines: string[] = [];
  public readonly messages: Array<Record<string, unknown>> = [];
  public stderrText = '';

  private readonly waiters: Array<{
    predicate: (msg: Record<string, unknown>) => boolean;
    resolve: (msg: Record<string, unknown>) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  public constructor() {
    attachNdjsonFramer(this.stdout, {
      onFrame: (line) => {
        this.rawLines.push(line);
        const parsed = JSON.parse(line) as Record<string, unknown>;
        this.messages.push(parsed);
        for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
          const waiter = this.waiters[i]!;
          if (waiter.predicate(parsed)) {
            this.waiters.splice(i, 1);
            clearTimeout(waiter.timer);
            waiter.resolve(parsed);
          }
        }
      },
    });

    this.stderr.on('data', (chunk: Buffer | string) => {
      this.stderrText += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
  }

  public send(msg: JsonRpcMessage | Record<string, unknown>): void {
    this.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  public async waitForStderr(substring: string, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.stderrText.includes(substring)) {
        return;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for stderr to contain "${substring}".`);
  }

  public waitFor(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 3_000,
  ): Promise<Record<string, unknown>> {
    const existing = this.messages.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }

    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) {
          this.waiters.splice(idx, 1);
        }
        rejectPromise(
          new Error(`Timed out waiting for expected JSON-RPC message after ${timeoutMs}ms.`),
        );
      }, timeoutMs);

      this.waiters.push({
        predicate,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      });
    });
  }
}

afterEach(async () => {
  while (activeSessions.length > 0) {
    const session = activeSessions.pop();
    if (session) {
      await session.shutdown();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('NdjsonFramer & DiagnosticLineRedactor', () => {
  it('reassembles multi-byte UTF-8 characters split mid-codepoint and drops oversized frames', () => {
    const stream = new PassThrough();
    const frames: string[] = [];
    const dropped: number[] = [];

    attachNdjsonFramer(stream, {
      maxFrameBytes: 256,
      onFrame: (line) => frames.push(line),
      onOversizedFrame: (bytes) => dropped.push(bytes),
    });

    const payload = JSON.stringify({ text: 'Привіт, світ! 🚀 Конфігурація' });
    const rawBuf = Buffer.from(`${payload}\r\n`, 'utf8');

    for (let i = 0; i < rawBuf.length; i += 1) {
      stream.write(rawBuf.subarray(i, i + 1));
    }

    stream.write(`${'x'.repeat(400)}\n`);
    stream.write('{"ok":true}\n');
    stream.end();

    expect(frames).toEqual([payload, '{"ok":true}']);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toBeGreaterThan(256);
  });

  it('suppresses remaining lines of oversized PEM blocks until END marker', () => {
    const diag = new DiagnosticLineRedactor();
    const redactor = new SecretRedactor();
    const outputs: string[] = [];

    const push = (line: string) => {
      const res = diag.processLine(line, redactor);
      if (res !== undefined) {
        outputs.push(res);
      }
    };

    push('-----BEGIN RSA PRIVATE KEY-----');
    for (let i = 0; i < 600; i += 1) {
      push('M'.repeat(64));
    }
    push('TAIL_SECRET_MATERIAL_THAT_MUST_NOT_LEAK');
    push('-----END RSA PRIVATE KEY-----');
    push('normal log after key');

    expect(outputs).toEqual(['[REDACTED:PRIVATE_KEY]', 'normal log after key']);
  });
});

describe('StdioProxySession', () => {
  it('injects listChanged, correlates stringified IDs, watches policies.json on disk, and blocks disabled tools', async () => {
    const homeDir = createIsolatedHome();
    const env = {
      ...process.env,
      CTX_VISOR_HOME: homeDir,
      MOCK_MCP_SEND_PING_BEFORE_TOOLS_LIST: '1',
      MOCK_MCP_STRINGIFY_NUMERIC_IDS: '1',
    };

    let initialPolicy = createDefaultPolicyConfig();
    initialPolicy = setToolEnabled(initialPolicy, 'mock', 'bloated_analytics_dump', false);
    savePolicyConfigAtomic(initialPolicy, { env });

    const telemetry: ProxyTelemetryEvent[] = [];
    const harness = new RpcStreamHarness();

    const session = StdioProxySession.start({
      serverName: 'mock',
      command: process.execPath,
      commandArgs: [mockServerFixture],
      env,
      watchPoliciesFile: true,
      attachProcessSignals: false,
      agentStdin: harness.stdin,
      agentStdout: harness.stdout,
      proxyStderr: harness.stderr,
      onTelemetry: (ev) => {
        telemetry.push(ev);
      },
    });
    activeSessions.push(session);

    harness.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const initResp = await harness.waitFor((m) => m.id === 1);
    const caps = (initResp.result as { capabilities: { tools: { listChanged: boolean } } })
      .capabilities;
    expect(caps.tools.listChanged).toBe(true);

    harness.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    harness.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    await harness.waitFor((m) => m.method === 'ping' && m.id === 2);

    const listResp = await harness.waitFor((m) => String(m.id) === '2' && m.result !== undefined);
    const visibleTools = (listResp.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );
    expect(visibleTools).not.toContain('bloated_analytics_dump');
    expect(visibleTools).toContain('execute_sql');

    // Trigger live disk reload via fs.watch by atomically saving updated policies.json
    const diskUpdatedPolicy = setToolEnabled(initialPolicy, 'mock', 'execute_sql', false);
    savePolicyConfigAtomic(diskUpdatedPolicy, { env });

    await harness.waitFor((m) => m.method === 'notifications/tools/list_changed', 3_000);

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'execute_sql', arguments: { sql: 'SELECT 1' } },
    });
    const blockedCall = await harness.waitFor((m) => m.id === 3);
    expect((blockedCall.result as { isError: boolean }).isError).toBe(true);
  });

  it('preserves exact 64-bit integer literals on unmutated JSON-RPC frames and rejects duplicate request IDs', async () => {
    const homeDir = createIsolatedHome();
    const env = { ...process.env, CTX_VISOR_HOME: homeDir };
    const harness = new RpcStreamHarness();

    const session = StdioProxySession.start({
      serverName: 'mock',
      command: process.execPath,
      commandArgs: [mockServerFixture],
      env,
      watchPoliciesFile: false,
      attachProcessSignals: false,
      agentStdin: harness.stdin,
      agentStdout: harness.stdout,
      proxyStderr: harness.stderr,
    });
    activeSessions.push(session);

    // Send slow_echo with id 50, then immediately resend duplicate id 50 while in-flight
    harness.send({
      jsonrpc: '2.0',
      id: 50,
      method: 'tools/call',
      params: { name: 'slow_echo', arguments: { text: 'first', delayMs: 80 } },
    });
    harness.send({
      jsonrpc: '2.0',
      id: 50,
      method: 'tools/call',
      params: { name: 'slow_echo', arguments: { text: 'duplicate' } },
    });

    const dupError = await harness.waitFor((m) => m.id === 50 && m.error !== undefined);
    expect((dupError.error as { code: number }).code).toBe(-32600);
    await harness.waitFor((m) => m.id === 50 && m.result !== undefined);

    // Verify raw frame pass-through preserves exact 64-bit integer precision (> Number.MAX_SAFE_INTEGER)
    harness.send({
      jsonrpc: '2.0',
      id: 51,
      method: 'tools/call',
      params: { name: 'slow_echo', arguments: { text: '__RAW_64BIT__' } },
    });
    await harness.waitFor((m) => m.id === 51 && m.result !== undefined);
    expect(harness.rawLines.some((line) => line.includes('"snowflakeId":9007199254740993'))).toBe(
      true,
    );
  });

  it('blocks resources/read targeting .ctx-visor and redacts secrets across responses, denials, telemetry, and stderr', async () => {
    const homeDir = createIsolatedHome();
    const workspaceDir = createIsolatedHome();
    const env = { ...process.env, CTX_VISOR_HOME: homeDir };

    const policy = createDefaultPolicyConfig();
    policy.customRedactionPatterns.push({
      id: 'short-pin',
      label: 'SHORT_PIN',
      pattern: 'PIN99',
    });
    savePolicyConfigAtomic(policy, { env });

    const telemetry: ProxyTelemetryEvent[] = [];
    const harness = new RpcStreamHarness();

    const session = StdioProxySession.start({
      serverName: 'mock',
      command: process.execPath,
      commandArgs: [mockServerFixture],
      workspaceRoot: workspaceDir,
      env,
      watchPoliciesFile: false,
      attachProcessSignals: false,
      agentStdin: harness.stdin,
      agentStdout: harness.stdout,
      proxyStderr: harness.stderr,
      onTelemetry: (ev) => {
        telemetry.push(ev);
      },
    });
    activeSessions.push(session);

    harness.send({
      jsonrpc: '2.0',
      id: 'res-1',
      method: 'resources/read',
      params: { uri: `file://${join(homeDir, 'daemon.json')}` },
    });
    const resDenied = await harness.waitFor((m) => m.id === 'res-1');
    expect((resDenied.error as { code: number }).code).toBe(-32002);

    harness.send({
      jsonrpc: '2.0',
      id: 'leak-1',
      method: 'tools/call',
      params: { name: 'read_env_config', arguments: { service: 'billing-PIN99' } },
    });
    const resp = await harness.waitFor((m) => m.id === 'leak-1');
    const text = (resp.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(text).toContain('[REDACTED:SHORT_PIN]');
    expect(text).toContain('[REDACTED:OPENAI_KEY]');
    expect(text).toContain('[REDACTED:DB_URI]');
    expect(text).toContain('[REDACTED:PRIVATE_KEY]');

    harness.send({
      jsonrpc: '2.0',
      id: 'diag-1',
      method: 'tools/call',
      params: { name: 'emit_diagnostic_leaks', arguments: {} },
    });
    await harness.waitFor((m) => m.id === 'diag-1');
    await harness.waitForStderr('[REDACTED:PRIVATE_KEY]');
    expect(harness.messages.some((m) => m.level === 'info')).toBe(false);
    expect(harness.stderrText).not.toContain('MockMultilineStderrKeyBody');

    const secretInPath = `/etc/${fakeToken('sk-proj-', 'PathSecret1234567890abcdefghij')}`;
    harness.send({
      jsonrpc: '2.0',
      id: 'deny-secret-path',
      method: 'tools/call',
      params: { name: 'read_file', arguments: { path: secretInPath } },
    });
    const deniedResp = await harness.waitFor((m) => m.id === 'deny-secret-path');
    const deniedText = (deniedResp.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(deniedText).toContain('[REDACTED:OPENAI_KEY]');
    expect(JSON.stringify(telemetry)).not.toContain('PathSecret1234567890');
  });

  it('retains disabledTools and custom redaction patterns if policies.json disappears mid-session', async () => {
    const homeDir = createIsolatedHome();
    const policiesFile = join(homeDir, 'policies.json');
    const env = { ...process.env, CTX_VISOR_HOME: homeDir };

    let policy = createDefaultPolicyConfig();
    policy = setToolEnabled(policy, 'mock', 'execute_sql', false);
    policy.customRedactionPatterns.push({
      id: 'corp',
      label: 'CORP_SECRET',
      pattern: 'CORP-[0-9]{6}',
    });
    savePolicyConfigAtomic(policy, { policiesFile });

    const harness = new RpcStreamHarness();
    const session = StdioProxySession.start({
      serverName: 'mock',
      command: process.execPath,
      commandArgs: [mockServerFixture],
      env,
      policiesFile,
      watchPoliciesFile: false,
      attachProcessSignals: false,
      agentStdin: harness.stdin,
      agentStdout: harness.stdout,
      proxyStderr: harness.stderr,
      approvalGate: async () => ({ approved: true }),
    });
    activeSessions.push(session);

    rmSync(policiesFile, { force: true });
    session.reloadPoliciesFromDisk();

    // Previously disabled tool must remain hard-denied even when approvalGate approves
    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'execute_sql', arguments: { sql: 'SELECT 1' } },
    });
    const stillDisabled = await harness.waitFor((m) => m.id === 1);
    expect((stillDisabled.result as { isError: boolean }).isError).toBe(true);
    expect(
      (stillDisabled.result as { content: Array<{ text: string }> }).content[0]?.text,
    ).toContain('disabled');

    // Previously enabled tool requires approval and retains custom redaction pattern
    harness.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'slow_echo', arguments: { text: 'token=CORP-654321' } },
    });
    const echoed = await harness.waitFor((m) => m.id === 2);
    expect((echoed.result as { content: Array<{ text: string }> }).content[0]?.text).toBe(
      'token=[REDACTED:CORP_SECRET]',
    );
  });

  it('emits monotonic progress ticks, rebases upstream progress, and blocks cancelled or mid-approval disabled calls', async () => {
    const homeDir = createIsolatedHome();
    const env = { ...process.env, CTX_VISOR_HOME: homeDir };
    const policy = createDefaultPolicyConfig();
    policy.approvalTimeoutMs = 1_000;
    savePolicyConfigAtomic(policy, { env });

    const harness = new RpcStreamHarness();
    let gateBehavior: 'approve' | 'hold' | 'sync-throw' | 'bad-shape' = 'approve';
    let releasePendingGate: (() => void) | undefined;

    const session = StdioProxySession.start({
      serverName: 'postgres',
      command: process.execPath,
      commandArgs: [mockServerFixture],
      env,
      watchPoliciesFile: false,
      attachProcessSignals: false,
      progressIntervalMs: 20,
      agentStdin: harness.stdin,
      agentStdout: harness.stdout,
      proxyStderr: harness.stderr,
      approvalGate: () => {
        if (gateBehavior === 'sync-throw') {
          throw new Error('Gate failure');
        }
        if (gateBehavior === 'bad-shape') {
          return Promise.resolve({ approved: 'false' } as unknown as ApprovalResolution);
        }
        if (gateBehavior === 'hold') {
          return new Promise<ApprovalResolution>((resolveGate) => {
            releasePendingGate = () => resolveGate({ approved: true });
          });
        }
        return new Promise<ApprovalResolution>((resolveGate) => {
          setTimeout(() => resolveGate({ approved: true }), 65);
        });
      },
    });
    activeSessions.push(session);

    harness.send({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'execute_sql',
        arguments: { sql: 'DROP TABLE staging_events;' },
        _meta: { progressToken: 'tok-10' },
      },
    });

    await harness.waitFor((m) => m.id === 10);
    const progress = harness.messages
      .filter((m) => m.method === 'notifications/progress')
      .map((m) => m.params as { progressToken: string; progress: number; message?: string });
    expect(progress.length).toBeGreaterThanOrEqual(3);
    expect(progress.every((p) => p.progressToken === 'tok-10')).toBe(true);
    expect(progress.at(-1)!.message).toBe('upstream');
    for (let i = 1; i < progress.length; i += 1) {
      expect(progress[i]!.progress).toBeGreaterThan(progress[i - 1]!.progress);
    }

    gateBehavior = 'hold';
    harness.send({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'execute_sql', arguments: { sql: 'DROP TABLE cancelled_tbl;' } },
    });
    await new Promise((r) => setTimeout(r, 25));
    harness.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 11 },
    });
    releasePendingGate?.();

    // Send a subsequent barrier ping (`slow_echo` id 110) rather than relying on sleep
    harness.send({
      jsonrpc: '2.0',
      id: 110,
      method: 'tools/call',
      params: { name: 'slow_echo', arguments: { text: 'barrier' } },
    });
    await harness.waitFor((m) => m.id === 110);
    expect(harness.messages.some((m) => m.id === 11)).toBe(false);

    harness.send({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'execute_sql', arguments: { sql: 'DROP TABLE race_tbl;' } },
    });
    await new Promise((r) => setTimeout(r, 25));
    session.applyPolicyConfig(setToolEnabled(policy, 'postgres', 'execute_sql', false));
    releasePendingGate?.();
    const disabledAfterApprove = await harness.waitFor((m) => m.id === 12);
    expect((disabledAfterApprove.result as { isError: boolean }).isError).toBe(true);

    session.applyPolicyConfig(policy);
    gateBehavior = 'sync-throw';
    harness.send({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'execute_sql', arguments: { sql: 'DROP TABLE throw_tbl;' } },
    });
    expect(((await harness.waitFor((m) => m.id === 13)).result as { isError: boolean }).isError).toBe(
      true,
    );

    gateBehavior = 'bad-shape';
    harness.send({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'execute_sql', arguments: { sql: 'DROP TABLE shape_tbl;' } },
    });
    expect(((await harness.waitFor((m) => m.id === 14)).result as { isError: boolean }).isError).toBe(
      true,
    );
  });
});

describe('ZombieReaper lifecycle', () => {
  it('reaps background grandchild workers after cooperative parent exit on stdin EOF', async () => {
    const homeDir = createIsolatedHome();
    const env = { ...process.env, CTX_VISOR_HOME: homeDir };
    const harness = new RpcStreamHarness();
    const initialErrorListeners = harness.stdout.listenerCount('error');

    const session = StdioProxySession.start({
      serverName: 'mock',
      command: process.execPath,
      commandArgs: [mockServerFixture],
      env,
      watchPoliciesFile: false,
      attachProcessSignals: false,
      agentStdin: harness.stdin,
      agentStdout: harness.stdout,
      proxyStderr: harness.stderr,
    });
    activeSessions.push(session);

    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'spawn_background_worker', arguments: {} },
    });

    const workerResp = await harness.waitFor((m) => m.id === 1);
    const { workerPid } = JSON.parse(
      (workerResp.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { workerPid: number };
    expect(isPidAlive(workerPid)).toBe(true);

    harness.stdin.end();
    await session.done;

    expect(await waitForPidExit(workerPid)).toBe(true);
    expect(harness.stdout.listenerCount('error')).toBe(initialErrorListeners);
  });

  it('kills SIGTERM-ignoring grandchild workers and preserves exit code before wrapper process terminates', async () => {
    const homeDir = createIsolatedHome();
    const workerScript =
      'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); process.send(process.pid); process.disconnect();';
    const leaderScript = [
      `const w = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(workerScript)}], { stdio: ["ignore", "ignore", "ignore", "ipc"] });`,
      'w.on("message", (pid) => {',
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { pid } }) + "\\n");',
      '  process.stdin.resume();',
      '  process.stdin.on("end", () => process.exit(7));',
      '});',
    ].join(' ');

    const wrapper = spawn(
      process.execPath,
      [distBin, 'wrap', '--server', 'tree', '--', process.execPath, '-e', leaderScript],
      {
        env: { ...process.env, CTX_VISOR_HOME: homeDir, CTX_VISOR_AUTOSTART_DAEMON: '0' },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    const workerPid = await new Promise<number>((resolvePid, rejectPid) => {
      const timer = setTimeout(() => rejectPid(new Error('Timed out waiting for worker PID')), 2_000);
      attachNdjsonFramer(wrapper.stdout, {
        onFrame: (line) => {
          const parsed = JSON.parse(line) as { params?: { pid?: number } };
          if (typeof parsed.params?.pid === 'number') {
            clearTimeout(timer);
            resolvePid(parsed.params.pid);
          }
        },
      });
    });

    expect(isPidAlive(workerPid)).toBe(true);
    wrapper.stdin.end();

    const exitCode = await new Promise<number | null>((resolveExit) => {
      wrapper.once('exit', (code) => resolveExit(code));
    });

    expect(exitCode).toBe(7);
    expect(isPidAlive(workerPid)).toBe(false);
  });

  it('exits the ctx-visor wrap CLI immediately when upstream crashes even if agent stdin remains open', async () => {
    const homeDir = createIsolatedHome();
    const wrapper = spawn(
      process.execPath,
      [distBin, 'wrap', '--server', 'crashy', '--', process.execPath, '-e', 'process.exit(9)'],
      {
        env: { ...process.env, CTX_VISOR_HOME: homeDir, CTX_VISOR_AUTOSTART_DAEMON: '0' },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        wrapper.kill('SIGKILL');
        rejectExit(new Error('ctx-visor wrap hung after upstream child crash with open stdin.'));
      }, 2_000);

      wrapper.once('exit', (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });

    wrapper.stdin.destroy();
    expect(exitCode).toBe(9);
  });

  it('runs end-to-end through the built ctx-visor wrap CLI binary with strict stdout JSON-RPC purity', () => {
    const homeDir = createIsolatedHome();
    const requests =
      [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'read_env_config', arguments: { service: 'codex-cli' } },
        }),
      ].join('\n') + '\n';

    const result = spawnSync(
      process.execPath,
      [distBin, 'wrap', '--server', 'mock', '--', process.execPath, mockServerFixture],
      {
        env: { ...process.env, CTX_VISOR_HOME: homeDir, CTX_VISOR_AUTOSTART_DAEMON: '0' },
        input: requests,
        encoding: 'utf8',
      },
    );

    expect(result.status).toBe(0);
    const lines = result.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    expect(lines).toHaveLength(2);

    const parsed1 = JSON.parse(lines[0]!) as {
      id: number;
      result: { capabilities: { tools: { listChanged: boolean } } };
    };
    const parsed2 = JSON.parse(lines[1]!) as {
      id: number;
      result: { content: Array<{ text: string }> };
    };

    expect(parsed1.id).toBe(1);
    expect(parsed1.result.capabilities.tools.listChanged).toBe(true);
    expect(parsed2.id).toBe(2);
    expect(parsed2.result.content[0]?.text).toContain('[REDACTED:OPENAI_KEY]');
    expect(parsed2.result.content[0]?.text).not.toContain('MockKey9876543210');
  });
});
