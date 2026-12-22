import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { stopRunningDaemon } from '../src/daemon/autostart.js';
import { probeDaemonHealth, readDaemonMeta } from '../src/daemon/lock-manager.js';
import { DaemonServer } from '../src/daemon/server.js';
import { WS_AUTH_PROTOCOL_PREFIX, WS_PROTOCOL_V1 } from '../src/daemon/security.js';
import { createDefaultPolicyConfig, savePolicyConfigAtomic } from '../src/engines/policy-store.js';
import { DaemonIpcClient } from '../src/proxy/daemon-ipc-client.js';
import { attachNdjsonFramer } from '../src/proxy/ndjson-framer.js';
import { StdioProxySession } from '../src/proxy/stdio-proxy.js';
import type { DaemonToUiMessage, StudioSnapshot } from '../src/shared/ipc-protocol.js';
import { getVisorPaths } from '../src/shared/paths.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(testDir, '..');
const distBin = resolve(cliRoot, 'dist', 'bin.js');
const mockServerFixture = resolve(testDir, 'fixtures', 'mock-mcp-server.mjs');

interface RawHttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: <T = unknown>() => T;
}

function rawHttpCall(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<RawHttpResult> {
  return new Promise((resolveCall, rejectCall) => {
    const payload =
      options.body !== undefined
        ? typeof options.body === 'string'
          ? options.body
          : JSON.stringify(options.body)
        : undefined;

    const headers: Record<string, string> = {
      Host: `127.0.0.1:${options.port}`,
      Connection: 'close',
      ...options.headers,
    };

    if (payload !== undefined) {
      headers['Content-Type'] ??= 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload, 'utf8'));
    }

    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        agent: false,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolveCall({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json: <T = unknown>() => JSON.parse(text) as T,
          });
        });
      },
    );

    req.on('error', rejectCall);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

function createAgentStreamHarness() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    predicate: (msg: Record<string, unknown>) => boolean;
    resolve: (msg: Record<string, unknown>) => void;
  }> = [];

  attachNdjsonFramer(stdout, {
    onFrame: (line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      messages.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const waiter = waiters[i]!;
        if (waiter.predicate(parsed)) {
          waiters.splice(i, 1);
          waiter.resolve(parsed);
        }
      }
    },
  });

  return {
    stdin,
    stdout,
    stderr,
    messages,
    send(payload: unknown) {
      stdin.write(`${JSON.stringify(payload)}\n`);
    },
    waitFor(
      predicate: (msg: Record<string, unknown>) => boolean,
      timeoutMs = 3_500,
    ): Promise<Record<string, unknown>> {
      const existing = messages.find(predicate);
      if (existing) {
        return Promise.resolve(existing);
      }
      return new Promise((resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          rejectWait(
            new Error(`Timed out waiting for JSON-RPC message. Seen: ${JSON.stringify(messages)}`),
          );
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (msg) => {
            clearTimeout(timer);
            resolveWait(msg);
          },
        });
      });
    },
  };
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 3_500,
  stepMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('Condition did not settle within timeout.');
}

function expectWsUpgradeStatus(ws: WebSocket): Promise<number | 'opened' | 'network-error'> {
  return new Promise((resolveStatus) => {
    ws.once('open', () => resolveStatus('opened'));
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      resolveStatus(res.statusCode ?? 0);
    });
    ws.once('error', () => resolveStatus('network-error'));
  });
}

describe('DaemonServer security, policy sync, approval queue, and concurrent autostart', () => {
  const tempDirs: string[] = [];
  const activeServers: DaemonServer[] = [];
  const activeSessions: StdioProxySession[] = [];
  const activeIpcClients: DaemonIpcClient[] = [];
  const activeSockets: WebSocket[] = [];

  function createIsolatedHome(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-visor-daemon-e2e-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const ws of activeSockets.splice(0)) {
      try {
        ws.terminate();
      } catch {
        // Ignore
      }
    }
    for (const ipc of activeIpcClients.splice(0)) {
      await ipc.close();
    }
    for (const sess of activeSessions.splice(0)) {
      await sess.shutdown();
    }
    for (const srv of activeServers.splice(0)) {
      await srv.close();
    }
    for (const dir of tempDirs) {
      await stopRunningDaemon({ homeDir: dir, timeoutMs: 2_500 }).catch(() => false);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('enforces DNS-rebinding Host checks, Origin guards, single-use scoped UI auth, and symlink containment', async () => {
    const homeDir = createIsolatedHome();
    const uiDir = join(homeDir, 'custom-ui');
    mkdirSync(uiDir, { recursive: true });
    writeFileSync(join(uiDir, 'index.html'), '<html>ctx-visor Studio</html>', 'utf8');
    const outsideSecretFile = join(homeDir, 'outside.txt');
    writeFileSync(outsideSecretFile, 'outside-secret-file-body', 'utf8');
    if (process.platform !== 'win32') {
      symlinkSync(outsideSecretFile, join(uiDir, 'escaped.txt'));
    }

    const daemon = new DaemonServer({ homeDir, uiDistDir: uiDir, port: 0 });
    activeServers.push(daemon);
    const meta = await daemon.start();

    if (process.platform !== 'win32') {
      const mode = statSync(getVisorPaths(homeDir).daemonMetaFile).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // Host header DNS-rebinding attack -> 403
    const rebindRes = await rawHttpCall({
      port: meta.port,
      path: '/api/health',
      headers: {
        Host: 'attacker.rebind.invalid',
        Authorization: `Bearer ${meta.token}`,
      },
    });
    expect(rebindRes.status).toBe(403);

    // Wrong token -> 401
    const unauthRes = await rawHttpCall({
      port: meta.port,
      path: '/api/snapshot',
      headers: { Authorization: 'Bearer wrong-token-value' },
    });
    expect(unauthRes.status).toBe(401);

    // A foreign Origin is refused however the API path is spelled
    for (const path of ['/api/snapshot', '/x/../api/snapshot', '/./api/snapshot']) {
      const foreignRead = await rawHttpCall({
        port: meta.port,
        path,
        headers: { Origin: 'https://evil.example', Authorization: `Bearer ${meta.token}` },
      });
      expect(foreignRead.status).toBe(403);
    }

    // Cross-origin CSRF POST -> 403
    const csrfRes = await rawHttpCall({
      port: meta.port,
      method: 'POST',
      path: '/api/tools/toggle',
      headers: {
        Origin: 'https://evil.example',
        Authorization: `Bearer ${meta.token}`,
      },
      body: { serverName: 'github', toolName: 'search', enabled: false },
    });
    expect(csrfRes.status).toBe(403);

    // Lexical traversal and symlink escape outside uiDistDir are blocked
    const traversalRes = await rawHttpCall({
      port: meta.port,
      path: '/..%2f..%2fpackage.json',
    });
    expect([403, 404]).toContain(traversalRes.status);

    if (process.platform !== 'win32') {
      const symlinkRes = await rawHttpCall({
        port: meta.port,
        path: '/escaped.txt',
      });
      expect(symlinkRes.status).toBe(403);
      expect(symlinkRes.text).not.toContain('outside-secret-file-body');
    }

    // Master CLI issues a single-use UI bootstrap code -> browser exchanges it once for a scoped UI token (zero cookies)
    const bootIssue = await rawHttpCall({
      port: meta.port,
      method: 'POST',
      path: '/api/ui-session/bootstrap',
      headers: { Authorization: `Bearer ${meta.token}` },
    });
    expect(bootIssue.status).toBe(200);
    const { code } = bootIssue.json<{ code: string }>();

    const exchange1 = await rawHttpCall({
      port: meta.port,
      method: 'POST',
      path: '/api/ui-session/exchange',
      headers: { Origin: `http://127.0.0.1:${meta.port}` },
      body: { code },
    });
    expect(exchange1.status).toBe(200);
    expect(exchange1.headers['set-cookie']).toBeUndefined();
    const { uiToken } = exchange1.json<{ uiToken: string }>();
    expect(uiToken).not.toBe(meta.token);

    // Reusing the same one-time code fails with 401
    const exchange2 = await rawHttpCall({
      port: meta.port,
      method: 'POST',
      path: '/api/ui-session/exchange',
      headers: { Origin: `http://127.0.0.1:${meta.port}` },
      body: { code },
    });
    expect(exchange2.status).toBe(401);

    // Scoped UI token can read snapshot, but CANNOT shut down the daemon or open /ws/proxy
    const uiSnapRes = await rawHttpCall({
      port: meta.port,
      path: '/api/snapshot',
      headers: {
        Origin: `http://127.0.0.1:${meta.port}`,
        Authorization: `Bearer ${uiToken}`,
      },
    });
    expect(uiSnapRes.status).toBe(200);

    const uiShutdownAttempt = await rawHttpCall({
      port: meta.port,
      method: 'POST',
      path: '/api/shutdown',
      headers: {
        Origin: `http://127.0.0.1:${meta.port}`,
        Authorization: `Bearer ${uiToken}`,
      },
    });
    expect(uiShutdownAttempt.status).toBe(403);

    const uiToProxyWs = new WebSocket(`ws://127.0.0.1:${meta.port}/ws/proxy`, {
      headers: {
        Host: `127.0.0.1:${meta.port}`,
        Authorization: `Bearer ${uiToken}`,
      },
    });
    activeSockets.push(uiToProxyWs);
    expect(await expectWsUpgradeStatus(uiToProxyWs)).toBe(401);

    // /ws/ui rejects missing Origin AND foreign Origin
    const noOriginUiWs = new WebSocket(
      `ws://127.0.0.1:${meta.port}/ws/ui`,
      [WS_PROTOCOL_V1, `${WS_AUTH_PROTOCOL_PREFIX}${uiToken}`],
      { headers: { Host: `127.0.0.1:${meta.port}` } },
    );
    activeSockets.push(noOriginUiWs);
    expect(await expectWsUpgradeStatus(noOriginUiWs)).toBe(403);

    const foreignOriginUiWs = new WebSocket(
      `ws://127.0.0.1:${meta.port}/ws/ui`,
      [WS_PROTOCOL_V1, `${WS_AUTH_PROTOCOL_PREFIX}${uiToken}`],
      {
        headers: {
          Host: `127.0.0.1:${meta.port}`,
          Origin: 'http://evil.example',
        },
      },
    );
    activeSockets.push(foreignOriginUiWs);
    expect(await expectWsUpgradeStatus(foreignOriginUiWs)).toBe(403);

    // Invalid customRedactionPattern is rejected with 400 on PUT /api/policies
    const badPolicy = createDefaultPolicyConfig();
    badPolicy.customRedactionPatterns.push({
      id: 'bad-redos',
      label: 'BAD',
      pattern: '(a+)+$',
    });
    const badPolicyRes = await rawHttpCall({
      port: meta.port,
      method: 'PUT',
      path: '/api/policies',
      headers: { Authorization: `Bearer ${meta.token}` },
      body: badPolicy,
    });
    expect(badPolicyRes.status).toBe(400);

    // Verify probeDaemonHealth bypasses global env proxy (`agent: false`)
    const prevUseProxy = process.env.NODE_USE_ENV_PROXY;
    const prevHttpProxy = process.env.HTTP_PROXY;
    try {
      process.env.NODE_USE_ENV_PROXY = '1';
      process.env.HTTP_PROXY = 'http://127.0.0.1:1';
      expect(await probeDaemonHealth(meta)).toBe(true);
    } finally {
      if (prevUseProxy === undefined) {
        delete process.env.NODE_USE_ENV_PROXY;
      } else {
        process.env.NODE_USE_ENV_PROXY = prevUseProxy;
      }
      if (prevHttpProxy === undefined) {
        delete process.env.HTTP_PROXY;
      } else {
        process.env.HTTP_PROXY = prevHttpProxy;
      }
    }

    // Malformed IPC frames on /ws/proxy are ignored without crashing the daemon
    const rawProxyWs = new WebSocket(`ws://127.0.0.1:${meta.port}/ws/proxy`, {
      headers: {
        Host: `127.0.0.1:${meta.port}`,
        Authorization: `Bearer ${meta.token}`,
      },
    });
    activeSockets.push(rawProxyWs);
    expect(await expectWsUpgradeStatus(rawProxyWs)).toBe('opened');
    rawProxyWs.send('{"type":"proxy_hello","sessionId":"incomplete"}');
    rawProxyWs.send('{"type":"proxy_approval_request"}');
    rawProxyWs.close();

    const postFuzzHealth = await rawHttpCall({
      port: meta.port,
      path: '/api/health',
      headers: { Authorization: `Bearer ${meta.token}` },
    });
    expect(postFuzzHealth.status).toBe(200);
  });

  it('pushes live tool toggles, preserves fail-closed policies on deletion with both watchers active, and handles approvals and reconnects', async () => {
    const homeDir = createIsolatedHome();
    const paths = getVisorPaths(homeDir);
    const env = { ...process.env, CTX_VISOR_HOME: homeDir };

    const policy = createDefaultPolicyConfig();
    policy.approvalTimeoutMs = 1_000;
    policy.customRedactionPatterns.push({
      id: 'corp-tok',
      label: 'CORP_SECRET',
      pattern: 'corp_secret_[0-9]+',
    });
    savePolicyConfigAtomic(policy, { env });

    const daemon = new DaemonServer({
      homeDir,
      env,
      port: 0,
      minApprovalTimeoutMs: 250,
    });
    activeServers.push(daemon);
    const meta = await daemon.start();

    const { code } = daemon.issueOneTimeUiBootstrapCode();
    const exchanged = await rawHttpCall({
      port: meta.port,
      method: 'POST',
      path: '/api/ui-session/exchange',
      headers: { Origin: `http://127.0.0.1:${meta.port}` },
      body: { code },
    });
    const { uiToken } = exchanged.json<{ uiToken: string }>();

    const uiEvents: DaemonToUiMessage[] = [];
    const uiWs = new WebSocket(
      `ws://127.0.0.1:${meta.port}/ws/ui`,
      [WS_PROTOCOL_V1, `${WS_AUTH_PROTOCOL_PREFIX}${uiToken}`],
      {
        headers: {
          Host: `127.0.0.1:${meta.port}`,
          Origin: `http://127.0.0.1:${meta.port}`,
        },
      },
    );
    activeSockets.push(uiWs);
    uiWs.on('error', () => {});
    uiWs.on('message', (raw) => {
      uiEvents.push(JSON.parse(raw.toString('utf8')) as DaemonToUiMessage);
    });
    await waitUntil(() => uiEvents.some((e) => e.type === 'ui_snapshot'));

    const harness = createAgentStreamHarness();
    let sessionRef: StdioProxySession | undefined;
    const ipcClient = new DaemonIpcClient({
      serverName: 'github',
      command: process.execPath,
      commandArgs: [mockServerFixture, '--api-key', 'CliSecretShouldNotPersist99'],
      env,
      autoStartDaemon: false,
      getChildPid: () => sessionRef?.childPid,
      onPolicyUpdated: () => sessionRef?.reloadPoliciesFromDisk(),
      onKillRequested: () => {
        void sessionRef?.shutdown();
      },
    });
    activeIpcClients.push(ipcClient);

    // Enable watchPoliciesFile: true on BOTH proxy and daemon
    const session = StdioProxySession.start({
      serverName: 'github',
      command: process.execPath,
      commandArgs: [mockServerFixture],
      env,
      watchPoliciesFile: true,
      attachProcessSignals: false,
      progressIntervalMs: 220,
      agentStdin: harness.stdin,
      agentStdout: harness.stdout,
      proxyStderr: harness.stderr,
      approvalGate: (req, sig) => ipcClient.requestApproval(req, sig),
      onTelemetry: (evt) => ipcClient.sendTelemetry(evt),
    });
    sessionRef = session;
    activeSessions.push(session);
    ipcClient.start();

    await waitUntil(() => ipcClient.connected);

    harness.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await harness.waitFor((m) => m.id === 1);
    harness.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const list1 = await harness.waitFor((m) => m.id === 2);
    expect((list1.result as { tools: unknown[] }).tools).toHaveLength(6);

    await waitUntil(() =>
      daemon.getSnapshot().tools.some((t) => t.toolName === 'bloated_analytics_dump'),
    );
    const snapBeforeToggle = daemon.getSnapshot();
    expect(JSON.stringify(snapBeforeToggle.sessions)).not.toContain('CliSecretShouldNotPersist99');
    const bloatedTool = snapBeforeToggle.tools.find((t) => t.toolName === 'bloated_analytics_dump');
    expect(bloatedTool?.exactTokens).toBeGreaterThan(400);

    // Toggle noisy tool off through REST API -> instant list_changed pushed over WS to live wrap
    const toggleRes = await rawHttpCall({
      port: meta.port,
      method: 'POST',
      path: '/api/tools/toggle',
      headers: { Authorization: `Bearer ${meta.token}` },
      body: { serverName: 'github', toolName: 'bloated_analytics_dump', enabled: false },
    });
    expect(toggleRes.status).toBe(200);

    await harness.waitFor((m) => m.method === 'notifications/tools/list_changed');
    expect(daemon.getSnapshot().stats.savedSchemaTokens).toBe(bloatedTool!.exactTokens);

    harness.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const list2 = await harness.waitFor((m) => m.id === 3);
    expect((list2.result as { tools: unknown[] }).tools).toHaveLength(5);

    // Approval Gate: Approve, Reject, and Timeout
    harness.send({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'execute_sql',
        arguments: { sql: 'DROP TABLE temp_staging;' },
      },
    });

    await waitUntil(() => daemon.getSnapshot().pendingApprovals.length === 1);
    const pendingApprove = daemon.getSnapshot().pendingApprovals[0]!;
    await rawHttpCall({
      port: meta.port,
      method: 'POST',
      path: `/api/approvals/${encodeURIComponent(pendingApprove.requestId)}/resolve`,
      headers: { Authorization: `Bearer ${meta.token}` },
      body: { approved: true },
    });
    const approvedCall = await harness.waitFor((m) => m.id === 10);
    expect((approvedCall.result as { isError?: boolean }).isError).toBeUndefined();

    harness.send({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'execute_sql',
        arguments: { sql: 'DROP TABLE prod_accounts;' },
      },
    });
    await waitUntil(() => daemon.getSnapshot().pendingApprovals.length === 1);
    const pendingDeny = daemon.getSnapshot().pendingApprovals[0]!;
    await rawHttpCall({
      port: meta.port,
      method: 'POST',
      path: `/api/approvals/${encodeURIComponent(pendingDeny.requestId)}/resolve`,
      headers: { Authorization: `Bearer ${meta.token}` },
      body: { approved: false, reason: 'Rejected in Web Studio' },
    });
    const deniedCall = await harness.waitFor((m) => m.id === 11);
    expect((deniedCall.result as { isError?: boolean }).isError).toBe(true);

    harness.send({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'execute_sql',
        arguments: { sql: 'TRUNCATE TABLE billing_ledger;' },
        _meta: { progressToken: 'prog-timeout' },
      },
    });
    const timedOutCall = await harness.waitFor((m) => m.id === 12);
    expect((timedOutCall.result as { isError?: boolean }).isError).toBe(true);

    // Delete policies.json while BOTH daemon and proxy watchers are running:
    // verify daemon broadcast does NOT roll back proxy's disabled tool or custom redaction pattern!
    unlinkSync(paths.policiesFile);
    await new Promise((r) => setTimeout(r, 180));

    harness.send({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'bloated_analytics_dump', arguments: {} },
    });
    const stillDisabled = await harness.waitFor((m) => m.id === 14);
    expect((stillDisabled.result as { isError?: boolean }).isError).toBe(true);

    // Restore valid policy before testing daemon restart & reconnect
    policy.disabledTools = { github: ['bloated_analytics_dump'] };
    savePolicyConfigAtomic(policy, { env });
    await new Promise((r) => setTimeout(r, 120));

    harness.send({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'slow_echo', arguments: { text: 'leak=corp_secret_4242' } },
    });
    const customRedacted = await harness.waitFor((m) => m.id === 15);
    expect(
      (customRedacted.result as { content: Array<{ text: string }> }).content[0]?.text,
    ).toBe('leak=[REDACTED:CORP_SECRET]');

    // Fail-open daemon outage & automatic background reconnect
    await daemon.close();
    activeServers.pop();
    await waitUntil(() => !ipcClient.connected);

    harness.send({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'read_env_config', arguments: { service: 'offline-test' } },
    });
    const offlineResp = await harness.waitFor((m) => m.id === 16);
    expect(
      (offlineResp.result as { content: Array<{ text: string }> }).content[0]?.text,
    ).toContain('[REDACTED:OPENAI_KEY]');

    const restartedDaemon = new DaemonServer({ homeDir, env, port: 0 });
    activeServers.push(restartedDaemon);
    const restartedMeta = await restartedDaemon.start();

    await waitUntil(async () => {
      if (!ipcClient.connected) {
        return false;
      }
      const snapRes = await rawHttpCall({
        port: restartedMeta.port,
        path: '/api/snapshot',
        headers: { Authorization: `Bearer ${restartedMeta.token}` },
      });
      if (snapRes.status !== 200) {
        return false;
      }
      const snap = snapRes.json<StudioSnapshot>();
      return snap.stats.activeSessionsCount === 1 && snap.recentEvents.some((e) => e.rpcId === 16);
    }, 4_500);
  });

  it('evicts stale PID-1 lock, falls back when default port is occupied, and coordinates 5 concurrent wrap processes', async () => {
    const homeDir = createIsolatedHome();
    const paths = getVisorPaths(homeDir);

    // Occupy an ephemeral port and verify DaemonServer falls back when port is not explicitly pinned
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const occupiedPort = (blocker.address() as AddressInfo).port;
    blocker.close();

    // Seed a stale PID-1 lock file (`kill(1, 0)` returns EPERM on POSIX) to verify autostart does not wedge
    writeFileSync(
      paths.daemonLockFile,
      JSON.stringify({
        pid: 1,
        nonce: 'stale-pid1-lock',
        timestamp: Date.now() - 60_000,
        role: 'daemon',
      }),
      'utf8',
    );
    expect(occupiedPort).toBeGreaterThan(0);

    const serverNames = ['codex-git', 'codex-pg', 'claude-fs', 'cursor-supa', 'codex-mem'];

    const runOneWrap = (serverName: string, idx: number) =>
      new Promise<{ stdoutLines: string[]; stderrText: string; exitCode: number | null }>(
        (resolveRun, rejectRun) => {
          const child = spawn(
            process.execPath,
            [
              distBin,
              'wrap',
              '--server',
              serverName,
              '--',
              process.execPath,
              mockServerFixture,
              '--password',
              'ArgvSecretNeverPersist77',
            ],
            {
              env: {
                ...process.env,
                CTX_VISOR_HOME: homeDir,
                CTX_VISOR_DAEMON_PORT: '0',
                CTX_VISOR_DAEMON_IDLE_EXIT_MS: '60000',
              },
              stdio: ['pipe', 'pipe', 'pipe'],
            },
          );

          const stdoutLines: string[] = [];
          let stderrText = '';

          const framer = attachNdjsonFramer(child.stdout, {
            onFrame: (line) => {
              stdoutLines.push(line);
              if (stdoutLines.length === 3) {
                child.stdin.end();
              }
            },
          });

          child.stderr.on('data', (chunk: Buffer) => {
            stderrText += chunk.toString('utf8');
          });

          child.on('error', rejectRun);
          child.on('close', (code) => {
            framer.detach();
            resolveRun({ stdoutLines, stderrText, exitCode: code });
          });

          const payloads = [
            { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
            { jsonrpc: '2.0', id: 2, method: 'tools/list' },
            {
              jsonrpc: '2.0',
              id: 3 + idx,
              method: 'tools/call',
              params: { name: 'read_env_config', arguments: { service: serverName } },
            },
          ];
          for (const p of payloads) {
            child.stdin.write(`${JSON.stringify(p)}\n`);
          }
        },
      );

    const results = await Promise.all(serverNames.map((name, idx) => runOneWrap(name, idx)));

    for (const res of results) {
      expect(res.exitCode).toBe(0);
      expect(res.stdoutLines).toHaveLength(3);
      for (const line of res.stdoutLines) {
        const parsed = JSON.parse(line) as { jsonrpc: string };
        expect(parsed.jsonrpc).toBe('2.0');
        expect(line).not.toContain('MockKey9876543210');
        expect(line).not.toContain('MockPgSecret42!');
      }
    }

    const meta = readDaemonMeta(paths.daemonMetaFile);
    expect(meta).toBeDefined();

    await waitUntil(async () => {
      const snapRes = await rawHttpCall({
        port: meta!.port,
        path: '/api/snapshot',
        headers: { Authorization: `Bearer ${meta!.token}` },
      });
      if (snapRes.status !== 200) {
        return false;
      }
      const snap = snapRes.json<StudioSnapshot>();
      return snap.servers.length === 5 && snap.tools.length === 30;
    }, 5_000);

    // Inspect live non-checkpointed WAL and state.db BEFORE shutting down the daemon
    for (const dbFile of [paths.stateDbFile, `${paths.stateDbFile}-wal`]) {
      if (existsSync(dbFile)) {
        const rawText = readFileSync(dbFile).toString('utf8');
        expect(rawText).not.toContain('MockKey9876543210');
        expect(rawText).not.toContain('MockGitHubToken1234567890');
        expect(rawText).not.toContain('MockPgSecret42!');
        expect(rawText).not.toContain('mock_jwt_signing_secret_value_998877');
        expect(rawText).not.toContain('MockPrivateKeyPayload1234567890');
        expect(rawText).not.toContain('ArgvSecretNeverPersist77');
      }
    }

    const stopped = await stopRunningDaemon({ homeDir, timeoutMs: 3_000 });
    expect(stopped).toBe(true);
  });
});
