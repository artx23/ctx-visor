import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { runCli } from '../src/cli.js';
import { stopRunningDaemon } from '../src/daemon/autostart.js';
import { probeDaemonHealth, readDaemonMeta } from '../src/daemon/lock-manager.js';
import { WS_AUTH_PROTOCOL_PREFIX, WS_PROTOCOL_V1 } from '../src/daemon/security.js';
import { savePolicyConfigAtomic } from '../src/engines/policy-store.js';
import type { DaemonToUiMessage, StudioSnapshot } from '../src/shared/ipc-protocol.js';
import { getVisorPaths } from '../src/shared/paths.js';
import { isProcessAlive } from '../src/shared/process-utils.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const distBin = resolve(testDir, '..', 'dist', 'bin.js');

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

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 35,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition did not become true within ${timeoutMs}ms.`);
}

describe('ctx-visor ui and --demo live E2E', () => {
  const tempDirs: string[] = [];

  function makeTempHome(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-visor-ui-e2e-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await stopRunningDaemon({ homeDir: dir }).catch(() => {});
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('cold-starts standalone dist/bin.js ui subprocess without premature event-loop exit, serves scoped CSP assets, and evicts /ws/ui on session rotation', async () => {
    const homeDir = makeTempHome();
    const paths = getVisorPaths(homeDir);

    savePolicyConfigAtomic(
      {
        version: 1,
        disabledTools: { github: ['old_tool'] },
        rules: [
          {
            id: 'deny-prod-drop',
            server: 'postgres',
            tool: 'drop_db',
            action: 'deny',
            reason: 'Never drop production database.',
          },
        ],
        customRedactionPatterns: [
          { id: 'internal_tok', label: 'INTERNAL_TOK', pattern: 'ACME_SEC_[A-Z0-9]{10}' },
        ],
        approvalTimeoutMs: 35_000,
      },
      { policiesFile: paths.policiesFile },
    );

    const subprocResult = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolveProc, rejectProc) => {
        const child = spawn(process.execPath, [distBin, 'ui', '--no-open', '--port', '0'], {
          env: {
            ...process.env,
            CTX_VISOR_HOME: homeDir,
            CI: 'true',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c: Buffer) => {
          stdout += c.toString('utf8');
        });
        child.stderr.on('data', (c: Buffer) => {
          stderr += c.toString('utf8');
        });
        child.once('error', rejectProc);
        child.once('exit', (code) => {
          resolveProc({ code, stdout, stderr });
        });
      },
    );

    expect(subprocResult.code).toBe(0);
    expect(subprocResult.stderr).toBe('');

    const urlMatch = /http:\/\/127\.0\.0\.1:(\d+)\/#code=([0-9a-f]{32,128})/i.exec(
      subprocResult.stdout,
    );
    expect(urlMatch).not.toBeNull();
    const port = Number(urlMatch![1]);
    const bootstrapCode = urlMatch![2]!;
    const origin = `http://127.0.0.1:${port}`;

    const htmlRes = await rawHttpCall({ port, path: '/' });
    expect(htmlRes.status).toBe(200);
    expect(String(htmlRes.headers['content-type'])).toContain('text/html');
    expect(String(htmlRes.headers['cross-origin-resource-policy'])).toBe('same-origin');
    const csp = String(htmlRes.headers['content-security-policy']);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain(`ws://127.0.0.1:${port}`);
    expect(csp).not.toContain('ws://127.0.0.1:*');

    const jsAssetMatch = /src="(\/assets\/[^"]+\.js)"/.exec(htmlRes.text);
    expect(jsAssetMatch?.[1]).toBeTruthy();
    const assetRes = await rawHttpCall({ port, path: jsAssetMatch![1]! });
    expect(assetRes.status).toBe(200);
    expect(String(assetRes.headers['cache-control'])).toContain('immutable');

    const exchangeRes = await rawHttpCall({
      port,
      method: 'POST',
      path: '/api/ui-session/exchange',
      headers: { Origin: origin },
      body: { code: bootstrapCode },
    });
    expect(exchangeRes.status).toBe(200);
    const { uiToken } = exchangeRes.json<{ uiToken: string }>();

    // Replay of single-use code must fail.
    const replayRes = await rawHttpCall({
      port,
      method: 'POST',
      path: '/api/ui-session/exchange',
      headers: { Origin: origin },
      body: { code: bootstrapCode },
    });
    expect(replayRes.status).toBe(401);

    // UI-scoped token must be forbidden from overwriting global policies via PUT /api/policies.
    const forbiddenPutRes = await rawHttpCall({
      port,
      method: 'PUT',
      path: '/api/policies',
      headers: { Authorization: `Bearer ${uiToken}`, Origin: origin },
      body: {
        version: 1,
        disabledTools: {},
        rules: [],
        customRedactionPatterns: [],
        approvalTimeoutMs: 35_000,
      },
    });
    expect(forbiddenPutRes.status).toBe(403);

    // Wildcard and oversized multibyte tool identifiers must be rejected by /api/tools/toggle.
    const wildcardRes = await rawHttpCall({
      port,
      method: 'POST',
      path: '/api/tools/toggle',
      headers: { Authorization: `Bearer ${uiToken}`, Origin: origin },
      body: { serverName: 'github', tools: [{ toolName: '*', enabled: false }] },
    });
    expect(wildcardRes.status).toBe(400);

    const oversizedUnicodeRes = await rawHttpCall({
      port,
      method: 'POST',
      path: '/api/tools/toggle',
      headers: { Authorization: `Bearer ${uiToken}`, Origin: origin },
      body: { serverName: 'github', tools: [{ toolName: 'é'.repeat(130), enabled: false }] },
    });
    expect(oversizedUnicodeRes.status).toBe(400);

    // Connect /ws/ui with session #1 and verify initial snapshot.
    const ws1 = new WebSocket(
      `ws://127.0.0.1:${port}/ws/ui`,
      [WS_PROTOCOL_V1, `${WS_AUTH_PROTOCOL_PREFIX}${uiToken}`],
      { headers: { Host: `127.0.0.1:${port}`, Origin: origin } },
    );

    const ws1ClosePromise = new Promise<number>((resolveClose) => {
      ws1.once('close', (closeCode) => resolveClose(closeCode));
    });

    await new Promise<void>((resolveSnap, rejectSnap) => {
      ws1.once('error', rejectSnap);
      ws1.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as DaemonToUiMessage;
        if (parsed.type === 'ui_snapshot') {
          resolveSnap();
        }
      });
    });

    // Delete policies.json and verify fail-closed guard rejects incremental Studio toggles with 409 Conflict.
    unlinkSync(paths.policiesFile);
    const meta = readDaemonMeta(paths.daemonMetaFile)!;

    await waitUntil(async () => {
      const polRes = await rawHttpCall({
        port,
        path: '/api/policies',
        headers: { Authorization: `Bearer ${meta.token}` },
      });
      const data = polRes.json<{ policies: { rules: Array<{ id: string }> } }>();
      return data.policies.rules.some((r) => r.id === 'builtin:corrupted-policies-guard');
    });

    const degradedToggleRes = await rawHttpCall({
      port,
      method: 'POST',
      path: '/api/tools/toggle',
      headers: { Authorization: `Bearer ${uiToken}`, Origin: origin },
      body: { serverName: 'other_srv', tools: [{ toolName: 'ping', enabled: false }] },
    });
    expect(degradedToggleRes.status).toBe(409);

    const preservedPolRes = await rawHttpCall({
      port,
      path: '/api/policies',
      headers: { Authorization: `Bearer ${meta.token}` },
    });
    const preserved = preservedPolRes.json<{
      policies: {
        disabledTools: Record<string, string[]>;
        rules: Array<{ id: string }>;
        customRedactionPatterns: Array<{ id: string }>;
      };
    }>().policies;
    expect(preserved.disabledTools.github).toEqual(['old_tool']);
    expect(preserved.rules.some((r) => r.id === 'deny-prod-drop')).toBe(true);
    expect(preserved.rules.some((r) => r.id === 'builtin:corrupted-policies-guard')).toBe(true);
    expect(preserved.customRedactionPatterns.some((p) => p.id === 'internal_tok')).toBe(true);

    // Mint 32 new UI sessions to evict session #1 and verify ws1 is actively closed with 1008.
    for (let i = 0; i < 32; i += 1) {
      const boot = await rawHttpCall({
        port,
        method: 'POST',
        path: '/api/ui-session/bootstrap',
        headers: { Authorization: `Bearer ${meta.token}` },
        body: {},
      });
      const { code } = boot.json<{ code: string }>();
      await rawHttpCall({
        port,
        method: 'POST',
        path: '/api/ui-session/exchange',
        headers: { Origin: origin },
        body: { code },
      });
    }

    const closeCode = await ws1ClosePromise;
    expect(closeCode).toBe(1008);
  });

  it('runs ctx-visor ui --demo in an isolated ephemeral directory, updates per-tool counters live, supports authoritative muteUnused, and removes demoHomeDir on stop', async () => {
    const callerHomeDir = makeTempHome();
    const abortController = new AbortController();

    let readyResolve!: (info: {
      url: string;
      port: number;
      code: string;
      demo: boolean;
      demoHomeDir?: string;
    }) => void;
    const readyPromise = new Promise<{
      url: string;
      port: number;
      code: string;
      demo: boolean;
      demoHomeDir?: string;
    }>((resolveReady) => {
      readyResolve = resolveReady;
    });

    let stdoutText = '';
    let stderrText = '';
    const cliRunPromise = runCli(
      ['ui', '--demo', '--no-open', '--port', '0'],
      {
        stdout: {
          write: (chunk) => {
            stdoutText += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
            return true;
          },
        },
        stderr: {
          write: (chunk) => {
            stderrText += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
            return true;
          },
        },
      },
      { ...process.env, CTX_VISOR_HOME: callerHomeDir, CI: 'true' },
      {
        stopSignal: abortController.signal,
        onUiReady: (info) => {
          readyResolve(info);
        },
      },
    );

    let capturedDemoDir: string | undefined;

    try {
      const ready = await Promise.race([
        readyPromise,
        cliRunPromise.then((code) => {
          throw new Error(`CLI exited prematurely with code ${code}. stderr: ${stderrText}`);
        }),
      ]);
      capturedDemoDir = ready.demoHomeDir;
      expect(ready.demo).toBe(true);
      expect(capturedDemoDir).toBeTruthy();
      expect(existsSync(capturedDemoDir!)).toBe(true);
      expect(stdoutText).toContain('demo mode');

      // Caller CTX_VISOR_HOME must remain completely empty during --demo mode.
      expect(readdirSync(callerHomeDir)).toEqual([]);

      const origin = `http://127.0.0.1:${ready.port}`;
      const exchangeRes = await rawHttpCall({
        port: ready.port,
        method: 'POST',
        path: '/api/ui-session/exchange',
        headers: { Origin: origin },
        body: { code: ready.code },
      });
      expect(exchangeRes.status).toBe(200);
      const { uiToken } = exchangeRes.json<{ uiToken: string }>();
      const authHeaders = {
        Authorization: `Bearer ${uiToken}`,
        Origin: origin,
      };

      let snapshot!: StudioSnapshot;
      await waitUntil(async () => {
        const snapRes = await rawHttpCall({
          port: ready.port,
          path: '/api/snapshot',
          headers: { Authorization: `Bearer ${uiToken}` },
        });
        if (snapRes.status !== 200) {
          return false;
        }
        snapshot = snapRes.json<StudioSnapshot>();
        return (
          snapshot.stats.activeSessionsCount === 4 &&
          snapshot.tools.length === 12 &&
          snapshot.tools.every((t) => t.tokensExact === true && t.exactTokens > 0) &&
          snapshot.pendingApprovals.length === 1 &&
          snapshot.recentEvents.length >= 5
        );
      });

      expect(snapshot.servers.map((s) => s.serverName).sort()).toEqual([
        'filesystem',
        'github',
        'postgres',
        'supabase',
      ]);
      expect(snapshot.stats.redactedSecretsCount).toBeGreaterThanOrEqual(3);
      expect(snapshot.stats.blockedCallsCount).toBeGreaterThanOrEqual(1);

      // Verify seeded github.search_issues has callCount >= 1, and authoritative muteUnused preserves it while muting unused tools.
      const searchIssuesBefore = snapshot.tools.find(
        (t) => t.serverName === 'github' && t.toolName === 'search_issues',
      )!;
      expect(searchIssuesBefore.callCount).toBeGreaterThanOrEqual(1);

      const muteUnusedRes = await rawHttpCall({
        port: ready.port,
        method: 'POST',
        path: '/api/tools/toggle',
        headers: authHeaders,
        body: { serverName: 'github', muteUnused: true },
      });
      expect(muteUnusedRes.status).toBe(200);

      const afterMuteSnap = (
        await rawHttpCall({
          port: ready.port,
          path: '/api/snapshot',
          headers: { Authorization: `Bearer ${uiToken}` },
        })
      ).json<StudioSnapshot>();

      const githubToolsAfter = afterMuteSnap.tools.filter((t) => t.serverName === 'github');
      expect(githubToolsAfter.find((t) => t.toolName === 'search_issues')?.enabled).toBe(true);
      expect(
        githubToolsAfter.find((t) => t.toolName === 'enterprise_audit_export_all')?.enabled,
      ).toBe(false);
      expect(afterMuteSnap.stats.savedSchemaTokens).toBeGreaterThan(1_000);

      // Reject the pending DROP TABLE approval request and verify DemoSimulator records the blocked call.
      const pendingApproval = snapshot.pendingApprovals[0]!;
      const priorBlocked = afterMuteSnap.stats.blockedCallsCount;
      const resolveRes = await rawHttpCall({
        port: ready.port,
        method: 'POST',
        path: `/api/approvals/${encodeURIComponent(pendingApproval.requestId)}/resolve`,
        headers: authHeaders,
        body: { approved: false, reason: 'Rejected during automated demo test.' },
      });
      expect(resolveRes.status).toBe(200);

      await waitUntil(async () => {
        const snap = (
          await rawHttpCall({
            port: ready.port,
            path: '/api/snapshot',
            headers: { Authorization: `Bearer ${uiToken}` },
          })
        ).json<StudioSnapshot>();
        return (
          snap.pendingApprovals.length === 0 &&
          snap.stats.blockedCallsCount >= priorBlocked + 1
        );
      });

      // Terminate an active simulated session from Process Health.
      const supaSession = snapshot.sessions.find(
        (s) => s.serverName === 'supabase' && s.status === 'active',
      )!;
      const killRes = await rawHttpCall({
        port: ready.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(supaSession.sessionId)}/kill`,
        headers: authHeaders,
        body: {},
      });
      expect(killRes.status).toBe(200);

      await waitUntil(async () => {
        const snap = (
          await rawHttpCall({
            port: ready.port,
            path: '/api/snapshot',
            headers: { Authorization: `Bearer ${uiToken}` },
          })
        ).json<StudioSnapshot>();
        const updatedSession = snap.sessions.find((s) => s.sessionId === supaSession.sessionId);
        return snap.stats.activeSessionsCount === 3 && updatedSession?.status === 'exited';
      });
    } finally {
      abortController.abort();
    }

    const demoExitCode = await cliRunPromise;
    expect(demoExitCode).toBe(0);
    expect(readdirSync(callerHomeDir)).toEqual([]);
    expect(existsSync(capturedDemoDir!)).toBe(false);
  });

  it('stops the demo daemon when the CLI that started it is killed without any cleanup', async () => {
    const homeDir = makeTempHome();
    // The demo creates its own home in the temp directory, so give it a private one to look in.
    const demoTmpDir = makeTempHome();

    const cli = spawn(process.execPath, [distBin, 'ui', '--demo', '--no-open', '--port', '0'], {
      env: {
        ...process.env,
        CTX_VISOR_HOME: homeDir,
        TMPDIR: demoTmpDir,
        TEMP: demoTmpDir,
        TMP: demoTmpDir,
        CI: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const cliExited = new Promise<void>((resolveExit) => cli.once('exit', () => resolveExit()));
    let stdout = '';
    let stderr = '';
    cli.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
    });
    cli.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });

    let daemonPid: number | undefined;
    try {
      await waitUntil(() => stdout.includes('demo mode') || cli.exitCode !== null, 10_000);
      expect(stderr).toBe('');

      const demoDirName = readdirSync(demoTmpDir).find((n) => n.startsWith('ctx-visor-demo-'))!;
      const meta = readDaemonMeta(getVisorPaths(join(demoTmpDir, demoDirName)).daemonMetaFile)!;
      daemonPid = meta.pid;
      expect(daemonPid).not.toBe(cli.pid);
      expect(await probeDaemonHealth(meta)).toBe(true);

      cli.kill('SIGKILL');
      await cliExited;

      await waitUntil(() => !isProcessAlive(meta.pid));
    } finally {
      cli.kill('SIGKILL');
      if (daemonPid !== undefined && isProcessAlive(daemonPid)) {
        process.kill(daemonPid, 'SIGKILL');
      }
    }
  });
});
