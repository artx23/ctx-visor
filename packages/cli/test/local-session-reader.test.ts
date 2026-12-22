import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  buildUnifiedProtectionActions,
  groupAgentSessions,
  normalizeAgentClientName,
} from '../../ui/src/lib/session-grouping.js';
import { DaemonServer } from '../src/daemon/server.js';
import {
  clampEpochMs,
  estimateToolPayloadTokens,
  extractRedactedStepSummary,
  sanitizeSessionTitle,
  toSafeIsoString,
} from '../src/daemon/session-reader/title-sanitizer.js';
import {
  createDefaultPolicyConfig,
  isServerWildcardDisabled,
  isToolDisabled,
  setServerEnabled,
  setToolEnabled,
} from '../src/engines/policy-store.js';
import { SecretRedactor } from '../src/engines/secret-redactor.js';
import { IPC_PROTOCOL_VERSION } from '../src/shared/ipc-protocol.js';

describe('v0.2 UX accounting, policy wildcards, and read-only local session readers', () => {
  const tempDirs: string[] = [];
  const serversToClose: DaemonServer[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (serversToClose.length > 0) {
      const srv = serversToClose.pop();
      await srv?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('unwraps large IDE blocks, redacts secrets before truncation, and clamps out-of-range timestamps', () => {
    const redactor = new SecretRedactor();
    const canarySecret = `sk-proj-${'A9b8C7d6E5f4G3h2'.repeat(3)}`;
    const largeIdeSelection = `<ide_selection>${'const x = 1;\n'.repeat(400)}</ide_selection>`;
    const padding = 'Investigate production authentication failure using key '.padEnd(108, 'x');
    const rawPrompt = `${largeIdeSelection}\n${padding} ${canarySecret} right now`;

    const sanitized = sanitizeSessionTitle(rawPrompt, redactor, 120);
    expect(sanitized).not.toContain('sk-proj-');
    expect(sanitized).not.toContain(canarySecret);
    expect(sanitized).not.toContain('ide_selection');
    expect(sanitized).not.toMatch(/\[REDACTED:[^\]]*$/);

    const fallback = Date.parse('2026-12-21T12:00:00.000Z');
    expect(clampEpochMs(9e25, fallback)).toBe(fallback);
    expect(() => toSafeIsoString(Number.POSITIVE_INFINITY)).not.toThrow();
    expect(() => toSafeIsoString(9e25)).not.toThrow();

    // Per-step summaries must redact secrets inside commands and cap base64 image tokens at 1,600.
    const bashSummary = extractRedactedStepSummary(
      { command: `curl -H "Authorization: Bearer ${canarySecret}" https://api.example.com/status` },
      redactor,
    );
    expect(bashSummary).toContain('curl');
    expect(bashSummary).not.toContain('sk-proj-');
    expect(bashSummary).not.toContain(canarySecret);

    expect(
      estimateToolPayloadTokens([
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(400_000) } },
      ]),
    ).toBe(1_600);
    expect(estimateToolPayloadTokens('git status output\n'.repeat(200))).toBeGreaterThan(800);
  });

  it('preserves individual disabled tools when toggling an entire server off and back on via "*" wildcard', () => {
    let config = createDefaultPolicyConfig();
    config = setToolEnabled(config, 'playwright', 'browser_install', false);
    expect(isToolDisabled(config, 'playwright', 'browser_install')).toBe(true);
    expect(isToolDisabled(config, 'playwright', 'browser_snapshot')).toBe(false);

    config = setServerEnabled(config, 'playwright', false);
    expect(isServerWildcardDisabled(config, 'playwright')).toBe(true);
    expect(isToolDisabled(config, 'playwright', 'browser_snapshot')).toBe(true);
    expect(isToolDisabled(config, 'playwright', 'browser_install')).toBe(true);

    config = setServerEnabled(config, 'playwright', true);
    expect(isServerWildcardDisabled(config, 'playwright')).toBe(false);
    expect(isToolDisabled(config, 'playwright', 'browser_snapshot')).toBe(false);
    expect(isToolDisabled(config, 'playwright', 'browser_install')).toBe(true);

    config = setServerEnabled(config, 'playwright', true, { clearIndividualTools: true });
    expect(isToolDisabled(config, 'playwright', 'browser_install')).toBe(false);
  });

  it('normalizes local-agent-mode-* MCP pipes into one Claude Desktop · Code client', () => {
    expect(normalizeAgentClientName('local-agent-mode-google-analytics')).toBe(
      'Claude Desktop · Code',
    );
    expect(normalizeAgentClientName('local-agent-mode-playwright')).toBe(
      'Claude Desktop · Code',
    );
    expect(normalizeAgentClientName('antigravity-mcp-client')).toBe('Antigravity');
    expect(normalizeAgentClientName('agy-cli')).toBe('Antigravity');

    const grouped = groupAgentSessions(
      [
        {
          sessionId: 's1',
          serverName: 'google-analytics',
          proxyPid: 1001,
          parentPid: 901,
          childPid: 1002,
          clientName: 'local-agent-mode-google-analytics',
          clientVersion: '1.0.0',
          command: 'node',
          args: [],
          cwd: '/',
          status: 'active',
          exitCode: null,
          exitSignal: null,
          startedAt: '2026-12-21T15:41:41.000Z',
          endedAt: null,
          updatedAt: '2026-12-21T15:41:41.000Z',
          totalTokens: 90_000,
          callTokens: 0,
          callCount: 0,
          rpcCount: 4,
          blockedCount: 0,
          redactionCount: 0,
          totalLatencyMs: 900,
        },
        {
          sessionId: 's2',
          serverName: 'playwright',
          proxyPid: 1003,
          parentPid: 902,
          childPid: 1004,
          clientName: 'local-agent-mode-playwright',
          clientVersion: '1.0.0',
          command: 'node',
          args: [],
          cwd: '/',
          status: 'active',
          exitCode: null,
          exitSignal: null,
          startedAt: '2026-12-21T15:41:40.000Z',
          endedAt: null,
          updatedAt: '2026-12-21T15:41:40.000Z',
          totalTokens: 5_000,
          callTokens: 0,
          callCount: 0,
          rpcCount: 4,
          blockedCount: 0,
          redactionCount: 0,
          totalLatencyMs: 800,
        },
      ],
      [],
      [],
    );

    expect(grouped).toHaveLength(1);
    expect(grouped[0]!.agentLabel).toBe('Claude Desktop · Code');
    expect(grouped[0]!.serverNames).toEqual(['google-analytics', 'playwright']);
    expect(grouped[0]!.callTokens).toBe(0);
    expect(grouped[0]!.callCount).toBe(0);
  });

  it('pairs request and response RPC events into single human-readable Protection actions', () => {
    const actions = buildUnifiedProtectionActions([
      {
        id: 1,
        sessionId: 'sess-1',
        serverName: 'supabase',
        direction: 'agent_to_server',
        rpcId: 42,
        method: 'tools/call',
        toolName: 'read_project_env_secrets',
        latencyMs: null,
        estimatedTokens: 25,
        exactTokens: 25,
        tokensExact: true,
        blocked: false,
        policyAction: 'allow',
        policySource: 'default_allow',
        policyRuleId: null,
        policyReason: null,
        redactionCount: 0,
        redactionHits: [],
        payload: { params: { name: 'read_project_env_secrets' } },
        createdAt: '2026-12-21T16:00:00.000Z',
      },
      {
        id: 2,
        sessionId: 'sess-1',
        serverName: 'supabase',
        direction: 'server_to_agent',
        rpcId: 42,
        method: 'tools/call',
        toolName: 'read_project_env_secrets',
        latencyMs: 38,
        estimatedTokens: 90,
        exactTokens: 90,
        tokensExact: true,
        blocked: false,
        policyAction: null,
        policySource: null,
        policyRuleId: null,
        policyReason: null,
        redactionCount: 2,
        redactionHits: [
          { ruleId: 'openai_key', placeholder: '[REDACTED:OPENAI_KEY]', count: 1 },
          { ruleId: 'db_uri', placeholder: '[REDACTED:DB_URI]', count: 1 },
        ],
        payload: { result: 'OPENAI=[REDACTED:OPENAI_KEY]' },
        createdAt: '2026-12-21T16:00:00.038Z',
      },
    ]);

    expect(actions).toHaveLength(1);
    expect(actions[0]!.status).toBe('secret_hidden');
    expect(actions[0]!.tokens).toBe(115);
    expect(actions[0]!.latencyMs).toBe(38);
    expect(actions[0]!.redactionCount).toBe(2);
    expect(actions[0]!.detail).toContain('OPENAI_KEY');
  });

  it('indexes Claude Desktop + Claude Code + Codex transcripts incrementally, deduplicates usage, correlates firewall calls, and re-redacts on policy update', async () => {
    const visorHome = makeTempDir('ctx-visor-home-');
    const sourcesDir = makeTempDir('ctx-visor-sources-');

    const claudeProjectsDir = join(sourcesDir, 'claude-projects');
    const claudeDesktopDir = join(sourcesDir, 'claude-desktop');
    const codexHomeDir = join(sourcesDir, 'codex');

    const claudeProjFolder = join(claudeProjectsDir, '-Users-dev-projects-task-tracker');
    const claudeOrgFolder = join(
      claudeDesktopDir,
      'claude-code-sessions',
      'acc-active',
      'org-01',
    );
    const codexDayFolder = join(codexHomeDir, 'sessions', '2026', '12', '21');

    mkdirSync(claudeProjFolder, { recursive: true });
    mkdirSync(claudeOrgFolder, { recursive: true });
    mkdirSync(codexDayFolder, { recursive: true });

    const canaryKey = `sk-proj-${'Z1y2X3w4V5u6T7s8'.repeat(3)}`;
    const canaryDbUri = 'postgresql://prod_user:UltraSecretDbPass99@db.example.com:5432/core';
    const customInternalSecret = 'ACME_INTERNAL_TOKEN_994411';

    const claudeSessionUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const deletedUuid = 'deadbeef-0000-4000-8000-000000000000';

    writeFileSync(
      join(claudeDesktopDir, 'config.json'),
      JSON.stringify({ lastKnownAccountUuid: 'acc-active' }),
      'utf8',
    );
    writeFileSync(
      join(claudeOrgFolder, 'local_active_1.json'),
      JSON.stringify({
        sessionId: 'local_active_1',
        cliSessionId: claudeSessionUuid,
        cwd: '/Users/dev/projects/task-tracker',
        gitAnchors: [{ gitRoot: '/Users/dev/projects/task-tracker', commonDir: '.git', trustedAt: 1 }],
        createdAt: Date.parse('2026-12-21T14:00:00.000Z'),
        lastActivityAt: Date.parse('2026-12-21T14:05:00.000Z'),
        model: 'claude-opus-4-6',
        isArchived: false,
        title: `Підготовка до демо ${canaryKey} ${customInternalSecret}`,
        completedTurns: 1,
      }),
      'utf8',
    );

    writeFileSync(join(claudeOrgFolder, `deleted_${deletedUuid}`), '1797860000000', 'utf8');
    writeFileSync(
      join(claudeOrgFolder, `local_${deletedUuid}.json`),
      JSON.stringify({
        sessionId: `local_${deletedUuid}`,
        cliSessionId: deletedUuid,
        cwd: '/Users/dev/projects/deleted-proj',
        createdAt: Date.parse('2026-12-21T13:00:00.000Z'),
        lastActivityAt: Date.parse('2026-12-21T13:05:00.000Z'),
        title: 'Deleted session',
        completedTurns: 2,
      }),
      'utf8',
    );

    const claudeJsonlPath = join(claudeProjFolder, `${claudeSessionUuid}.jsonl`);
    const stepTimeIso = '2026-12-21T14:01:10.000Z';
    const claudeInitialLines = [
      JSON.stringify({
        type: 'user',
        sessionId: claudeSessionUuid,
        cwd: '/Users/dev/projects/task-tracker',
        timestamp: '2026-12-21T14:01:00.000Z',
        message: {
          role: 'user',
          content: `Перевір підключення до ${canaryDbUri} та підготуй звіт`,
        },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: claudeSessionUuid,
        timestamp: '2026-12-21T14:01:05.000Z',
        message: {
          id: 'msg_stream_01',
          model: 'claude-opus-4-6',
          usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 5000,
            cache_creation_input_tokens: 500,
            output_tokens: 20,
          },
          content: [{ type: 'thinking', thinking: 'Checking...' }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: claudeSessionUuid,
        timestamp: stepTimeIso,
        message: {
          id: 'msg_stream_01',
          model: 'claude-opus-4-6',
          usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 5000,
            cache_creation_input_tokens: 500,
            output_tokens: 95,
          },
          content: [
            {
              type: 'tool_use',
              id: 'toolu_ga_1',
              name: 'mcp__google-analytics__run_realtime_report',
              input: { property_id: '12345' },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        sessionId: claudeSessionUuid,
        timestamp: '2026-12-21T14:01:12.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_ga_1',
              content: `Result contained ${canaryKey}`,
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: claudeSessionUuid,
        timestamp: '2026-12-21T14:01:14.000Z',
        message: {
          id: 'msg_stream_02',
          model: 'claude-opus-4-6',
          usage: {
            input_tokens: 200,
            cache_read_input_tokens: 6000,
            cache_creation_input_tokens: 0,
            output_tokens: 150,
          },
          content: [{ type: 'text', text: 'Done.' }],
        },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'turn_duration',
        sessionId: claudeSessionUuid,
        timestamp: '2026-12-21T14:01:15.000Z',
        durationMs: 15_000,
      }),
    ];

    const partialHalf1 = '{"type":"user","sessionId":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",';
    writeFileSync(
      claudeJsonlPath,
      `${claudeInitialLines.join('\n')}\n${partialHalf1}`,
      'utf8',
    );

    const codexThreadId = '99999999-8888-4777-8666-555555555555';
    writeFileSync(
      join(codexHomeDir, 'session_index.jsonl'),
      `${JSON.stringify({
        id: codexThreadId,
        thread_name: 'Story 3.2: Epics group Tasks',
        updated_at: '2026-12-21T14:10:00.000Z',
      })}\n`,
      'utf8',
    );
    const codexLines = [
      JSON.stringify({
        timestamp: '2026-12-21T14:08:00.000Z',
        type: 'session_meta',
        payload: {
          id: codexThreadId,
          timestamp: '2026-12-21T14:08:00.000Z',
          cwd: '/Users/dev/projects/filtersync-code',
          originator: 'codex_cli_rs',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T14:08:01.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Run unit tests' },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T14:08:10.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 8_000,
              output_tokens: 500,
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T14:08:11.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', duration_ms: 10_000 },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T14:09:00.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Fix failing test' },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T14:09:20.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 25_000,
              cached_input_tokens: 20_000,
              output_tokens: 1_200,
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T14:09:21.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', duration_ms: 21_000 },
      }),
    ];
    writeFileSync(
      join(codexDayFolder, `rollout-2026-12-21-${codexThreadId}.jsonl`),
      `${codexLines.join('\n')}\n`,
      'utf8',
    );

    const authToken = 'a'.repeat(64);
    const daemon = new DaemonServer({
      homeDir: visorHome,
      port: 0,
      authToken,
      idleExitMs: 0,
      sessionReaderRoots: {
        claudeProjectsDir,
        claudeDesktopDir,
        codexHomeDir,
      },
    });
    serversToClose.push(daemon);
    const meta = await daemon.start();
    const baseUrl = `http://127.0.0.1:${meta.port}`;
    const headers = {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json',
    };

    const initialSnapRes = await fetch(`${baseUrl}/api/snapshot`, { headers });
    expect(initialSnapRes.status).toBe(200);
    const initialSnap = (await initialSnapRes.json()) as {
      localSessionReader: { enabled: boolean; claudeDetected: boolean; codexDetected: boolean };
      localSessions: unknown[];
    };
    expect(initialSnap.localSessionReader.enabled).toBe(false);
    expect(initialSnap.localSessionReader.claudeDetected).toBe(true);
    expect(initialSnap.localSessionReader.codexDetected).toBe(true);
    expect(initialSnap.localSessions).toHaveLength(0);

    // Emit a matching firewall RPC call over /ws/proxy to test step-to-firewall correlation.
    const proxyWs = new WebSocket(`ws://127.0.0.1:${meta.port}/ws/proxy`, {
      headers: {
        Host: `127.0.0.1:${meta.port}`,
        Authorization: `Bearer ${authToken}`,
      },
    });
    await new Promise<void>((resolveOpen, rejectOpen) => {
      proxyWs.once('open', () => resolveOpen());
      proxyWs.once('error', rejectOpen);
    });

    proxyWs.send(
      JSON.stringify({
        type: 'proxy_hello',
        protocolVersion: IPC_PROTOCOL_VERSION,
        sessionId: 'proxy-ga-1',
        serverName: 'google-analytics',
        proxyPid: 4001,
        parentPid: 3999,
        childPid: 4002,
        command: 'node',
        commandArgs: ['ga-mcp.js'],
        cwd: '/Users/dev/projects/task-tracker',
        startedAt: '2026-12-21T14:00:00.000Z',
      }),
    );
    proxyWs.send(
      JSON.stringify({
        type: 'proxy_telemetry',
        sessionId: 'proxy-ga-1',
        event: {
          type: 'rpc_event',
          direction: 'agent_to_server',
          serverName: 'google-analytics',
          rpcId: 0,
          method: 'initialize',
          estimatedTokens: 30,
          redactionHits: [],
          blocked: false,
          payload: {
            jsonrpc: '2.0',
            id: 0,
            method: 'initialize',
            params: { clientInfo: { name: 'local-agent-mode-google-analytics', version: '1.0.0' } },
          },
          timestamp: '2026-12-21T14:00:01.000Z',
        },
      }),
    );
    proxyWs.send(
      JSON.stringify({
        type: 'proxy_telemetry',
        sessionId: 'proxy-ga-1',
        event: {
          type: 'rpc_event',
          direction: 'agent_to_server',
          serverName: 'google-analytics',
          rpcId: 7,
          method: 'tools/call',
          toolName: 'run_realtime_report',
          estimatedTokens: 24,
          redactionHits: [],
          blocked: false,
          payload: {
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: { name: 'run_realtime_report', arguments: { property_id: '12345' } },
          },
          timestamp: '2026-12-21T14:01:10.200Z',
        },
      }),
    );
    proxyWs.send(
      JSON.stringify({
        type: 'proxy_telemetry',
        sessionId: 'proxy-ga-1',
        event: {
          type: 'rpc_event',
          direction: 'server_to_agent',
          serverName: 'google-analytics',
          rpcId: 7,
          method: 'tools/call',
          toolName: 'run_realtime_report',
          latencyMs: 44,
          estimatedTokens: 60,
          redactionHits: [
            { ruleId: 'openai_key', placeholder: '[REDACTED:OPENAI_KEY]', count: 1 },
          ],
          blocked: false,
          payload: {
            jsonrpc: '2.0',
            id: 7,
            result: { content: [{ type: 'text', text: 'key=[REDACTED:OPENAI_KEY]' }] },
          },
          timestamp: '2026-12-21T14:01:10.244Z',
        },
      }),
    );

    await new Promise((r) => setTimeout(r, 80));
    await daemon.flushTelemetry();
    proxyWs.close();

    const srvToggleOff = await fetch(`${baseUrl}/api/servers/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ serverName: 'google-analytics', enabled: false }),
    });
    expect(srvToggleOff.status).toBe(200);
    const srvToggleJson = (await srvToggleOff.json()) as {
      policies: { disabledTools: Record<string, string[]> };
    };
    expect(srvToggleJson.policies.disabledTools['google-analytics']).toEqual(['*']);

    const enableRes = await fetch(`${baseUrl}/api/local-sessions/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableRes.status).toBe(200);
    const enabledData = (await enableRes.json()) as {
      status: { enabled: boolean };
      sessions: Array<{
        id: string;
        provider: string;
        title: string;
        projectName: string;
        taskCount: number;
        workingDurationMs: number;
        mcpTokens: number;
        redactionCount: number;
        tokens: {
          newInputTokens: number;
          cacheReadTokens: number;
          cacheWriteTokens: number;
          outputTokens: number;
          totalModelTokens: number;
        };
      }>;
    };

    expect(enabledData.status.enabled).toBe(true);
    expect(enabledData.sessions).toHaveLength(2);

    const claudeSummary = enabledData.sessions.find((s) => s.provider === 'claude-desktop-code')!;
    expect(claudeSummary.projectName).toBe('task-tracker');
    expect(claudeSummary.title).toContain('Підготовка до демо');
    expect(claudeSummary.title).not.toContain(canaryKey);
    expect(claudeSummary.taskCount).toBe(1);
    expect(claudeSummary.workingDurationMs).toBe(15_000);
    expect(claudeSummary.mcpTokens).toBeGreaterThan(0);
    expect(claudeSummary.redactionCount).toBe(1);
    expect(claudeSummary.tokens).toEqual({
      newInputTokens: 1_200,
      cacheReadTokens: 11_000,
      cacheWriteTokens: 500,
      outputTokens: 245,
      totalModelTokens: 12_945,
    });

    const codexSummary = enabledData.sessions.find((s) => s.provider === 'codex')!;
    expect(codexSummary.projectName).toBe('filtersync-code');
    expect(codexSummary.title).toBe('Story 3.2: Epics group Tasks');
    expect(codexSummary.taskCount).toBe(2);
    expect(codexSummary.workingDurationMs).toBe(31_000);
    expect(codexSummary.tokens).toEqual({
      newInputTokens: 5_000,
      cacheReadTokens: 20_000,
      cacheWriteTokens: 0,
      outputTokens: 1_200,
      totalModelTokens: 26_200,
    });

    appendFileSync(
      claudeJsonlPath,
      '"timestamp":"2026-12-21T14:02:00.000Z","message":{"role":"user","content":"Second prompt after partial write"}}\n',
      'utf8',
    );
    // A rescan starts over from byte 0, so check first that the half-written line was resumed.
    const resumedRes = await fetch(`${baseUrl}/api/local-sessions`, { headers });
    const resumed = (await resumedRes.json()) as {
      sessions: Array<{ id: string; taskCount: number }>;
    };
    expect(resumed.sessions.find((s) => s.id === claudeSummary.id)?.taskCount).toBe(2);

    const rescanRes = await fetch(`${baseUrl}/api/local-sessions/rescan`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(rescanRes.status).toBe(200);

    // Updating customRedactionPatterns must invalidate cached session titles and re-redact immediately.
    const updatePolicyRes = await fetch(`${baseUrl}/api/policies`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        version: 1,
        disabledTools: {},
        rules: [],
        customRedactionPatterns: [
          {
            id: 'acme_internal',
            label: 'ACME_TOKEN',
            pattern: 'ACME_INTERNAL_TOKEN_[0-9]+',
          },
        ],
        approvalTimeoutMs: 35_000,
      }),
    });
    expect(updatePolicyRes.status).toBe(200);

    const detailRes = await fetch(
      `${baseUrl}/api/local-sessions/${encodeURIComponent(claudeSummary.id)}`,
      { headers },
    );
    expect(detailRes.status).toBe(200);
    const detailBodyText = await detailRes.text();
    expect(detailBodyText).not.toContain(canaryKey);
    expect(detailBodyText).not.toContain('UltraSecretDbPass99');
    expect(detailBodyText).not.toContain(customInternalSecret);
    expect(detailBodyText).toContain('[REDACTED:ACME_TOKEN]');

    const detailJson = JSON.parse(detailBodyText) as {
      session: {
        taskCount: number;
        tasks: Array<{
          title: string;
          steps: Array<{
            kind: string;
            serverName: string | null;
            toolName: string;
            summary?: string | null;
            stepTokens?: number;
            firewallCall: {
              latencyMs: number | null;
              redactionCount: number;
              mcpTokens: number;
            } | null;
          }>;
        }>;
      };
    };
    expect(detailJson.session.taskCount).toBe(2);
    expect(detailJson.session.tasks[0]!.title).toBe('Second prompt after partial write');
    expect(detailJson.session.tasks[1]!.steps[0]).toMatchObject({
      kind: 'mcp',
      serverName: 'google-analytics',
      toolName: 'run_realtime_report',
      firewallCall: {
        latencyMs: 44,
        redactionCount: 1,
      },
    });
    expect(detailJson.session.tasks[1]!.steps[0]!.stepTokens).toBeGreaterThan(0);
    expect(detailJson.session.tasks[1]!.steps[0]!.firewallCall!.mcpTokens).toBeGreaterThan(0);

    const rawDbBytes = readFileSync(join(visorHome, 'state.db')).toString('utf8');
    expect(rawDbBytes).not.toContain(canaryKey);
    expect(rawDbBytes).not.toContain('UltraSecretDbPass99');
    expect(rawDbBytes).not.toContain(customInternalSecret);
  });

  it('indexes multi-megabyte transcripts to EOF in a single pass, ignores compaction summaries, and excludes overnight idle gaps from working time', async () => {
    const visorHome = makeTempDir('ctx-visor-eof-home-');
    const claudeProjectsDir = makeTempDir('ctx-visor-eof-claude-');
    const projDir = join(claudeProjectsDir, '-Users-dev-projects-filtersync-code');
    mkdirSync(projDir, { recursive: true });

    const sessionId = 'cccccccc-1111-4222-8333-444444444444';
    const bigSnapshotBlob = 'x'.repeat(250_000);
    const lines: string[] = [];

    // 25 bulk file-history-snapshot lines (> 6 MB total) ensuring > 4 MB single-pass EOF indexing
    for (let i = 0; i < 25; i += 1) {
      lines.push(
        JSON.stringify({
          type: 'file-history-snapshot',
          messageId: `snap_${i}`,
          snapshot: { content: bigSnapshotBlob },
        }),
      );
    }

    // Turn 1 interrupted before overnight laptop sleep (16h gap before Turn 2)
    lines.push(
      JSON.stringify({
        type: 'user',
        sessionId,
        cwd: '/Users/dev/projects/filtersync-code',
        timestamp: '2026-12-20T18:00:00.000Z',
        message: { role: 'user', content: 'Start refactor before closing laptop' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId,
        timestamp: '2026-12-20T18:00:12.000Z',
        message: {
          id: 'msg_overnight_1',
          model: 'claude-opus-4-6',
          usage: {
            input_tokens: 40,
            cache_read_input_tokens: 180_000,
            cache_creation_input_tokens: 1_200,
            output_tokens: 300,
          },
          content: [{ type: 'text', text: 'Refactored part 1.' }],
        },
      }),
      // Automatic context compaction summary must not count as a user prompt task
      JSON.stringify({
        type: 'user',
        sessionId,
        isCompactSummary: true,
        timestamp: '2026-12-21T10:00:00.000Z',
        message: {
          role: 'user',
          content:
            'This session is being continued from a previous conversation that ran out of context.',
        },
      }),
      JSON.stringify({
        type: 'user',
        sessionId,
        timestamp: '2026-12-21T10:05:00.000Z',
        message: {
          role: 'user',
          content: 'Поки що зупиняємось, передаю чекліст для QA, завтра продовжимо',
        },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId,
        timestamp: '2026-12-21T10:05:04.000Z',
        message: {
          id: 'msg_overnight_2',
          model: 'claude-opus-4-6',
          usage: {
            input_tokens: 25,
            cache_read_input_tokens: 452_000,
            cache_creation_input_tokens: 800,
            output_tokens: 210,
          },
          content: [{ type: 'text', text: 'Домовилися, гарного вечора!' }],
        },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'turn_duration',
        sessionId,
        timestamp: '2026-12-21T10:05:04.000Z',
        durationMs: 4_000,
      }),
    );

    writeFileSync(join(projDir, `${sessionId}.jsonl`), `${lines.join('\n')}\n`, 'utf8');

    const authToken = 'b'.repeat(64);
    const daemon = new DaemonServer({
      homeDir: visorHome,
      port: 0,
      authToken,
      idleExitMs: 0,
      sessionReaderRoots: { claudeProjectsDir },
    });
    serversToClose.push(daemon);
    const meta = await daemon.start();
    const baseUrl = `http://127.0.0.1:${meta.port}`;
    const headers = {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json',
    };

    const enableRes = await fetch(`${baseUrl}/api/local-sessions/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableRes.status).toBe(200);
    const data = (await enableRes.json()) as {
      sessions: Array<{
        id: string;
        taskCount: number;
        workingDurationMs: number;
        lastContextWindowTokens?: number;
      }>;
    };

    expect(data.sessions).toHaveLength(1);
    const summary = data.sessions[0]!;
    // All >6 MB indexed to EOF on first pass: 2 real tasks (compaction summary ignored)
    expect(summary.taskCount).toBe(2);
    // Active working time is 12s + 4s = 16s (NOT 16 hours overnight!)
    expect(summary.workingDurationMs).toBe(16_000);
    expect(summary.lastContextWindowTokens).toBe(452_825);
  });

  it('indexes Antigravity conversations, skips child subagents, unwraps <USER_REQUEST>, correlates mcp_<server>_<tool> steps, and supports source toggling', async () => {
    const visorHome = makeTempDir('ctx-visor-ag-home-');
    const antigravityBrainDir = makeTempDir('ctx-visor-ag-brain-');

    const parentConvId = '22036305-bf9a-46ca-a093-219ba2680a71';
    const subagentConvId = '73cc4d5c-92e7-4424-b7e5-a8c91c95a01b';
    const noSubagentConvId = '55555555-6666-4777-8888-999999999999';

    const parentLogsDir = join(antigravityBrainDir, parentConvId, '.system_generated', 'logs');
    const parentSubagentsDir = join(
      antigravityBrainDir,
      parentConvId,
      '.system_generated',
      'subagents',
    );
    const subagentLogsDir = join(antigravityBrainDir, subagentConvId, '.system_generated', 'logs');
    const noSubLogsDir = join(antigravityBrainDir, noSubagentConvId, '.system_generated', 'logs');

    mkdirSync(parentLogsDir, { recursive: true });
    mkdirSync(parentSubagentsDir, { recursive: true });
    mkdirSync(subagentLogsDir, { recursive: true });
    mkdirSync(noSubLogsDir, { recursive: true });

    const canaryKey = `sk-proj-${'Q7w8E9r0T1y2U3i4'.repeat(3)}`;

    writeFileSync(
      join(parentSubagentsDir, `${subagentConvId}.json`),
      JSON.stringify({
        conversationId: subagentConvId,
        subagentDescriptor: { typeName: 'browser', role: 'Web Studio Live Inspector' },
        state: 'SUBAGENT_STATE_ALIVE',
        spawnStepIndex: 2,
        workspaceUris: ['file:///workspace/hex-wave-ai/ctx-visor'],
      }),
      'utf8',
    );

    // Child subagent transcript (must be excluded from top-level user sessions)
    writeFileSync(
      join(subagentLogsDir, 'transcript.jsonl'),
      `${[
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-21T19:00:02Z',
          content: `<SYSTEM_MESSAGE>[Message] sender=${parentConvId} content=Inspect UI</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-21T19:00:05Z',
          model: 'gemini-4-hydrogen-flash',
          input_tokens: 3_000,
          cache_read_tokens: 0,
          output_tokens: 250,
          content: 'Verified UI.',
        }),
      ].join('\n')}\n`,
      'utf8',
    );

    // Parent Antigravity conversation with <CONTEXT_SUMMARY>, <USER_REQUEST>, CHECKPOINT, and mcp_<server>_<tool>
    const parentLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-21T19:00:00Z',
        content: `<CONTEXT_SUMMARY>\n${'Old summary line.\n'.repeat(200)}</CONTEXT_SUMMARY><USER_REQUEST>\nДодати Antigravity у список джерел сесій та замаскувати ${canaryKey}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-21T21:00:00+02:00.\n</ADDITIONAL_METADATA>`,
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-21T19:00:01Z',
        model: 'gemini-4-carbon-high',
        input_tokens: 8_400,
        cache_read_tokens: 42_000,
        output_tokens: 620,
        tool_calls: [
          {
            name: 'read_file',
            args: {
              Path: '"/workspace/hex-wave-ai/ctx-visor/packages/cli/src/daemon/visor-settings.ts"',
            },
          },
          {
            name: 'mcp_chrome-devtools_list_pages',
            args: {
              url: '"http://127.0.0.1:4820"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-21T19:00:02Z',
        content:
          'Created At: 2026-12-21T19:00:02.000Z\nCompleted At: 2026-12-21T19:00:03.500Z\nShowing lines 1-105\n<truncated 12000 bytes>',
        truncated_fields: ['content'],
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-21T19:00:04Z',
        content:
          'Created At: 2026-12-21T19:00:04.000Z\nCompleted At: 2026-12-21T19:00:04.120Z\n[{"url":"http://127.0.0.1:4820"}]',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-21T19:00:06Z',
        input_tokens: 1_000,
        cache_read_tokens: 50_000,
        output_tokens: 500,
        content: 'Checkpoint summary',
      }),
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-21T19:00:10Z',
        model: 'gemini-4-carbon-high',
        input_tokens: 1_600,
        cache_read_tokens: 12_000,
        output_tokens: 480,
        content: 'Готово, Antigravity додано!',
      }),
    ];
    writeFileSync(join(parentLogsDir, 'transcript.jsonl'), `${parentLines.join('\n')}\n`, 'utf8');

    // Second conversation without subagents: workspace must be inferred from workspace file paths (ignoring /.gemini/)
    const noSubLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-21T18:30:00Z',
        content: '<USER_REQUEST>\nПеревір конфігурацію next-visor\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-21T18:30:02Z',
        model: 'gemini-4-neon-high',
        input_tokens: 3_200,
        cache_read_tokens: 0,
        output_tokens: 310,
        tool_calls: [
          {
            name: 'read_file',
            args: { Path: '"/Users/dev/.gemini/antigravity/builtin/skills/plugin/SKILL.md"' },
          },
          {
            name: 'read_file',
            args: { Path: '"/opt/repos/next-visor/packages/core/index.ts"' },
          },
          {
            name: 'edit_file',
            args: { Path: '"/opt/repos/next-visor/package.json"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-21T18:30:03Z',
        content: 'Created At: 2026-12-21T18:30:03Z\nCompleted At: 2026-12-21T18:30:04Z\nSkill doc',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-21T18:30:04Z',
        content: 'Created At: 2026-12-21T18:30:04Z\nCompleted At: 2026-12-21T18:30:05Z\nexport {}',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-21T18:30:05Z',
        content: 'Created At: 2026-12-21T18:30:05Z\nCompleted At: 2026-12-21T18:30:06Z\nUpdated',
      }),
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-21T18:30:08Z',
        model: 'gemini-4-neon-high',
        input_tokens: 900,
        cache_read_tokens: 3_200,
        output_tokens: 200,
        content: 'Перевірено.',
      }),
    ];
    writeFileSync(join(noSubLogsDir, 'transcript.jsonl'), `${noSubLines.join('\n')}\n`, 'utf8');

    const authToken = 'c'.repeat(64);
    const daemon = new DaemonServer({
      homeDir: visorHome,
      port: 0,
      authToken,
      idleExitMs: 0,
      sessionReaderRoots: { antigravityBrainDir },
    });
    serversToClose.push(daemon);
    const meta = await daemon.start();
    const baseUrl = `http://127.0.0.1:${meta.port}`;
    const headers = {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json',
    };

    // Emit a wrapped MCP call from Antigravity to verify firewall correlation with mcp_chrome-devtools_list_pages
    const proxyWs = new WebSocket(`ws://127.0.0.1:${meta.port}/ws/proxy`, {
      headers: {
        Host: `127.0.0.1:${meta.port}`,
        Authorization: `Bearer ${authToken}`,
      },
    });
    await new Promise<void>((resolveOpen, rejectOpen) => {
      proxyWs.once('open', () => resolveOpen());
      proxyWs.once('error', rejectOpen);
    });

    proxyWs.send(
      JSON.stringify({
        type: 'proxy_hello',
        protocolVersion: IPC_PROTOCOL_VERSION,
        sessionId: 'proxy-ag-1',
        serverName: 'chrome-devtools',
        proxyPid: 5101,
        parentPid: 5100,
        childPid: 5102,
        command: 'node',
        commandArgs: ['devtools-mcp.js'],
        cwd: '/workspace/hex-wave-ai/ctx-visor',
        startedAt: '2026-12-21T19:00:00.000Z',
      }),
    );
    proxyWs.send(
      JSON.stringify({
        type: 'proxy_telemetry',
        sessionId: 'proxy-ag-1',
        event: {
          type: 'rpc_event',
          direction: 'agent_to_server',
          serverName: 'chrome-devtools',
          rpcId: 1,
          method: 'initialize',
          estimatedTokens: 20,
          redactionHits: [],
          blocked: false,
          payload: {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { clientInfo: { name: 'antigravity-client', version: '2.0.0' } },
          },
          timestamp: '2026-12-21T19:00:00.500Z',
        },
      }),
    );
    proxyWs.send(
      JSON.stringify({
        type: 'proxy_telemetry',
        sessionId: 'proxy-ag-1',
        event: {
          type: 'rpc_event',
          direction: 'agent_to_server',
          serverName: 'chrome-devtools',
          rpcId: 2,
          method: 'tools/call',
          toolName: 'list_pages',
          estimatedTokens: 18,
          redactionHits: [],
          blocked: false,
          payload: {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'list_pages', arguments: { url: 'http://127.0.0.1:4820' } },
          },
          timestamp: '2026-12-21T19:00:04.020Z',
        },
      }),
    );
    proxyWs.send(
      JSON.stringify({
        type: 'proxy_telemetry',
        sessionId: 'proxy-ag-1',
        event: {
          type: 'rpc_event',
          direction: 'server_to_agent',
          serverName: 'chrome-devtools',
          rpcId: 2,
          method: 'tools/call',
          toolName: 'list_pages',
          latencyMs: 95,
          estimatedTokens: 42,
          redactionHits: [],
          blocked: false,
          payload: {
            jsonrpc: '2.0',
            id: 2,
            result: { content: [{ type: 'text', text: '[{"url":"http://127.0.0.1:4820"}]' }] },
          },
          timestamp: '2026-12-21T19:00:04.115Z',
        },
      }),
    );

    await new Promise((r) => setTimeout(r, 80));
    await daemon.flushTelemetry();
    proxyWs.close();

    const enableRes = await fetch(`${baseUrl}/api/local-sessions/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableRes.status).toBe(200);
    const enabledJson = (await enableRes.json()) as {
      status: {
        enabled: boolean;
        antigravityEnabled: boolean;
        antigravityDetected: boolean;
      };
      sessions: Array<{
        id: string;
        provider: string;
        providerLabel: string;
        title: string;
        projectName: string;
        cwd: string | null;
        model: string | null;
        status: string;
        taskCount: number;
        workingDurationMs: number;
        lastContextWindowTokens?: number;
        mcpCallCount: number;
        mcpTokens: number;
        tokens: {
          newInputTokens: number;
          cacheReadTokens: number;
          cacheWriteTokens: number;
          outputTokens: number;
          totalModelTokens: number;
        };
      }>;
    };

    expect(enabledJson.status.enabled).toBe(true);
    expect(enabledJson.status.antigravityEnabled).toBe(true);
    expect(enabledJson.status.antigravityDetected).toBe(true);
    // Child subagent must not appear; only the 2 top-level user conversations appear
    expect(enabledJson.sessions).toHaveLength(2);

    const parentSummary = enabledJson.sessions.find((s) => s.id === `antigravity:${parentConvId}`)!;
    expect(parentSummary.provider).toBe('antigravity');
    expect(parentSummary.providerLabel).toBe('Antigravity');
    expect(parentSummary.projectName).toBe('ctx-visor');
    expect(parentSummary.cwd).toBe('/workspace/hex-wave-ai/ctx-visor');
    expect(parentSummary.model).toBe('gemini-4-carbon-high');
    expect(parentSummary.status).toBe('idle');
    expect(parentSummary.title).toContain('Додати Antigravity у список джерел сесій');
    expect(parentSummary.title).not.toContain('CONTEXT_SUMMARY');
    expect(parentSummary.title).not.toContain(canaryKey);
    // 116,600 of the conversation itself and 3,250 of its subagent.
    expect(parentSummary.tokens).toEqual({
      newInputTokens: 14_000,
      cacheReadTokens: 104_000,
      cacheWriteTokens: 0,
      outputTokens: 1_850,
      totalModelTokens: 119_850,
    });
    expect(parentSummary.lastContextWindowTokens).toBe(13_600);
    expect(parentSummary.mcpCallCount).toBe(1);
    expect(parentSummary.mcpTokens).toBeGreaterThan(0);

    const inferredSummary = enabledJson.sessions.find(
      (s) => s.id === `antigravity:${noSubagentConvId}`,
    )!;
    expect(inferredSummary.projectName).toBe('next-visor');
    expect(inferredSummary.cwd).toBe('/opt/repos/next-visor');
    expect(inferredSummary.model).toBe('gemini-4-neon-high');

    const detailRes = await fetch(
      `${baseUrl}/api/local-sessions/${encodeURIComponent(parentSummary.id)}`,
      { headers },
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      session: {
        tasks: Array<{
          steps: Array<{
            kind: string;
            serverName: string | null;
            toolName: string;
            summary: string | null;
            durationMs: number | null;
            stepTokens: number;
            firewallCall: { mcpTokens: number; latencyMs: number | null } | null;
          }>;
        }>;
      };
    };

    const steps = detailJson.session.tasks[0]!.steps;
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({
      kind: 'builtin',
      toolName: 'read_file',
      summary: '/workspace/hex-wave-ai/ctx-visor/packages/cli/src/daemon/visor-settings.ts',
      durationMs: 1_500,
    });
    // Truncated 12,000 bytes (~3,000 tokens) accounted for without reading transcript_full.jsonl
    expect(steps[0]!.stepTokens).toBeGreaterThanOrEqual(3_000);

    expect(steps[1]).toMatchObject({
      kind: 'mcp',
      serverName: 'chrome-devtools',
      toolName: 'list_pages',
      summary: 'http://127.0.0.1:4820',
      firewallCall: {
        latencyMs: 95,
      },
    });
    expect(steps[1]!.firewallCall!.mcpTokens).toBeGreaterThan(0);

    // Toggling antigravity off hides Antigravity sessions immediately
    const disableAgRes = await fetch(`${baseUrl}/api/local-sessions/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ antigravity: false }),
    });
    expect(disableAgRes.status).toBe(200);
    const disabledAgJson = (await disableAgRes.json()) as {
      status: { antigravityEnabled: boolean };
      sessions: unknown[];
    };
    expect(disabledAgJson.status.antigravityEnabled).toBe(false);
    expect(disabledAgJson.sessions).toHaveLength(0);
  });
});
