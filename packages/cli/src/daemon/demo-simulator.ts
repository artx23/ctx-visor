import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { WebSocket } from 'ws';
import { isToolDisabled } from '../engines/policy-store.js';
import type { ToolCatalogEntry } from '../proxy/stdio-proxy.js';
import {
  IPC_PROTOCOL_VERSION,
  type DaemonToProxyMessage,
  type ProxyToDaemonMessage,
} from '../shared/ipc-protocol.js';
import { parseDaemonToProxyMessage } from '../shared/ipc-validators.js';
import type { DaemonMeta, PolicyConfig } from '../shared/protocol.js';
import { estimatePayloadTokensFast } from '../shared/token-estimate.js';

interface DemoServerProfile {
  serverName: string;
  command: string;
  args: string[];
  parentPid: number;
  proxyPid: number;
  childPid: number;
  clientName: string;
  clientVersion: string;
  cwd: string;
  tools: Array<{
    name: string;
    description: string;
    paramCount: number;
    verboseParamDocs: boolean;
  }>;
}

const DEMO_SERVER_PROFILES: readonly DemoServerProfile[] = [
  {
    serverName: 'github',
    command: 'node',
    args: ['/usr/local/lib/node_modules/@modelcontextprotocol/server-github/dist/index.js'],
    parentPid: 41000,
    proxyPid: 41210,
    childPid: 41211,
    clientName: 'codex-mcp-client',
    clientVersion: '0.42.0',
    cwd: '/workspace/checkout-service',
    tools: [
      {
        name: 'search_issues',
        description: 'Search issues and pull requests across repositories with filter qualifiers.',
        paramCount: 6,
        verboseParamDocs: false,
      },
      {
        name: 'get_pull_request_diff',
        description: 'Retrieve unified diff hunks and review metadata for a pull request.',
        paramCount: 5,
        verboseParamDocs: false,
      },
      {
        name: 'enterprise_audit_export_all',
        description:
          'Export raw multi-organization audit events, webhook headers, OAuth app grants, and runner diagnostics with full historical pagination schema.',
        paramCount: 28,
        verboseParamDocs: true,
      },
      {
        name: 'legacy_graphql_introspection_dump',
        description:
          'Dump full GraphQL introspection AST, deprecated directives, and verbose union field descriptors.',
        paramCount: 22,
        verboseParamDocs: true,
      },
    ],
  },
  {
    serverName: 'postgres',
    command: 'npx',
    args: ['@modelcontextprotocol/server-postgres', '--dsn', '[REDACTED:DB_URI]'],
    parentPid: 41000,
    proxyPid: 41340,
    childPid: 41341,
    clientName: 'codex-mcp-client',
    clientVersion: '0.42.0',
    cwd: '/workspace/checkout-service',
    tools: [
      {
        name: 'query_readonly',
        description: 'Execute a read-only SQL SELECT statement with bounded row limit.',
        paramCount: 4,
        verboseParamDocs: false,
      },
      {
        name: 'execute_sql_mutation',
        description: 'Execute DDL or DML SQL statement against the primary database cluster.',
        paramCount: 5,
        verboseParamDocs: false,
      },
      {
        name: 'pg_stat_full_cluster_diagnostics',
        description:
          'Dump pg_stat_activity, lock graphs, WAL replication slots, index bloat histograms, and per-table autovacuum tuning matrices.',
        paramCount: 24,
        verboseParamDocs: true,
      },
    ],
  },
  {
    serverName: 'supabase',
    command: 'node',
    args: ['/opt/mcp/supabase-mcp/dist/cli.js', '--api-key=[REDACTED:ENV_SECRET]'],
    parentPid: 41050,
    proxyPid: 41480,
    childPid: 41481,
    clientName: 'claude-ai',
    clientVersion: '0.9.3',
    cwd: '/Users/dev/Documents/analytics-hub',
    tools: [
      {
        name: 'list_edge_functions',
        description: 'List deployed Edge Functions and runtime regions.',
        paramCount: 3,
        verboseParamDocs: false,
      },
      {
        name: 'read_project_env_secrets',
        description: 'Inspect service configuration and edge runtime environment bindings.',
        paramCount: 4,
        verboseParamDocs: false,
      },
      {
        name: 'VerboseStorageBucketAnalyticsMatrix',
        description:
          'Query exhaustive object storage CDN cache hit matrices, regional egress breakdowns, and multipart upload debug traces.',
        paramCount: 26,
        verboseParamDocs: true,
      },
    ],
  },
  {
    serverName: 'filesystem',
    command: 'node',
    args: ['/usr/local/lib/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js', '/workspace/app'],
    parentPid: 41050,
    proxyPid: 41590,
    childPid: 41591,
    clientName: 'claude-ai',
    clientVersion: '0.9.3',
    cwd: '/Users/dev/Documents/analytics-hub',
    tools: [
      {
        name: 'read_text_file',
        description: 'Read UTF-8 text contents from a workspace file path.',
        paramCount: 3,
        verboseParamDocs: false,
      },
      {
        name: 'list_directory',
        description: 'List files and subdirectories inside a workspace path.',
        paramCount: 2,
        verboseParamDocs: false,
      },
    ],
  },
];

function buildToolSchemaJson(tool: DemoServerProfile['tools'][number]): string {
  const properties: Record<string, unknown> = {};
  for (let i = 1; i <= tool.paramCount; i += 1) {
    properties[`parameter_${i}`] = {
      type: i % 3 === 0 ? 'boolean' : 'string',
      description: tool.verboseParamDocs
        ? `Extended analytical filter dimension #${i} accepting comma-separated segment identifiers, ISO-8601 window bounds, regex qualifiers, and nested rollup cursor tokens for enterprise reporting.`
        : `Input parameter #${i} for ${tool.name}.`,
    };
  }
  return JSON.stringify({
    name: tool.name,
    description: tool.description,
    inputSchema: {
      type: 'object',
      properties,
      required: ['parameter_1'],
    },
  });
}

interface SimulatedProxyHandle {
  profile: DemoServerProfile;
  sessionId: string;
  socket: WebSocket;
  alive: boolean;
}

export interface DemoSimulatorOptions {
  daemonMeta: DaemonMeta;
  dripIntervalMs?: number;
}

export class DemoSimulator {
  private readonly meta: DaemonMeta;
  private readonly dripIntervalMs: number;
  private readonly handles = new Map<string, SimulatedProxyHandle>();
  private latestPolicy: PolicyConfig | undefined;
  private dripTimer: NodeJS.Timeout | undefined;
  private reapprovalTimer: NodeJS.Timeout | undefined;
  private rpcCounter = 100;
  private tickIndex = 0;
  private hasActiveApproval = false;
  private pendingApprovalRpcId = 0;
  private stopped = false;

  public constructor(options: DemoSimulatorOptions) {
    this.meta = options.daemonMeta;
    this.dripIntervalMs = Math.max(400, options.dripIntervalMs ?? 3_200);
  }

  public async start(): Promise<void> {
    if (this.stopped) {
      return;
    }

    await Promise.all(DEMO_SERVER_PROFILES.map((profile) => this.connectProfile(profile)));

    this.seedInitialTraffic();
    this.triggerSimulatedApprovalRequest();

    this.dripTimer = setInterval(() => {
      if (!this.stopped) {
        this.emitNextDripEvent();
      }
    }, this.dripIntervalMs);
    this.dripTimer.unref();
  }

  public async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;

    if (this.dripTimer) {
      clearInterval(this.dripTimer);
      this.dripTimer = undefined;
    }
    if (this.reapprovalTimer) {
      clearTimeout(this.reapprovalTimer);
      this.reapprovalTimer = undefined;
    }

    const closingPromises: Promise<void>[] = [];
    for (const handle of this.handles.values()) {
      if (handle.socket.readyState === WebSocket.OPEN) {
        closingPromises.push(
          new Promise<void>((resolveClose) => {
            const timer = setTimeout(() => {
              handle.socket.terminate();
              resolveClose();
            }, 150);
            timer.unref();
            handle.socket.once('close', () => {
              clearTimeout(timer);
              resolveClose();
            });
            handle.socket.close(1000, 'Demo stopped');
          }),
        );
      } else {
        handle.socket.terminate();
      }
    }
    await Promise.allSettled(closingPromises);
    this.handles.clear();
  }

  private connectProfile(profile: DemoServerProfile): Promise<void> {
    return new Promise((resolveConnect, rejectConnect) => {
      const sessionId = randomUUID();
      const socket = new WebSocket(`ws://127.0.0.1:${this.meta.port}/ws/proxy`, {
        headers: {
          Host: `127.0.0.1:${this.meta.port}`,
          Authorization: `Bearer ${this.meta.token}`,
        },
      });

      const handle: SimulatedProxyHandle = {
        profile,
        sessionId,
        socket,
        alive: false,
      };
      this.handles.set(profile.serverName, handle);

      const onInitialError = (err: Error) => {
        this.handles.delete(profile.serverName);
        rejectConnect(err);
      };
      socket.once('error', onInitialError);

      socket.on('open', () => {
        socket.off('error', onInitialError);
        socket.on('error', () => {});
        if (this.stopped) {
          socket.terminate();
          resolveConnect();
          return;
        }
        handle.alive = true;

        this.sendToDaemon(handle, {
          type: 'proxy_hello',
          protocolVersion: IPC_PROTOCOL_VERSION,
          sessionId,
          serverName: profile.serverName,
          proxyPid: profile.proxyPid,
          parentPid: profile.parentPid,
          childPid: profile.childPid,
          command: profile.command,
          commandArgs: profile.args,
          cwd: profile.cwd,
          startedAt: new Date().toISOString(),
        });

        this.sendToDaemon(handle, {
          type: 'proxy_telemetry',
          sessionId,
          event: {
            type: 'rpc_event',
            direction: 'agent_to_server',
            serverName: profile.serverName,
            rpcId: 0,
            method: 'initialize',
            estimatedTokens: 38,
            redactionHits: [],
            blocked: false,
            payload: {
              jsonrpc: '2.0',
              id: 0,
              method: 'initialize',
              params: {
                protocolVersion: '2024-11-05',
                capabilities: {},
                clientInfo: {
                  name: profile.clientName,
                  version: profile.clientVersion,
                },
              },
            },
            timestamp: new Date().toISOString(),
          },
        });

        this.publishToolsCatalog(handle);
        resolveConnect();
      });

      socket.on('message', (raw) => {
        try {
          const text = typeof raw === 'string' ? raw : raw.toString('utf8');
          const parsed = parseDaemonToProxyMessage(JSON.parse(text));
          if (parsed) {
            this.handleDaemonMessage(handle, parsed);
          }
        } catch {
          // Ignore malformed frame.
        }
      });

      socket.on('close', () => {
        handle.alive = false;
      });
    });
  }

  private handleDaemonMessage(handle: SimulatedProxyHandle, msg: DaemonToProxyMessage): void {
    if (this.stopped) {
      return;
    }

    if (msg.type === 'daemon_welcome' || msg.type === 'policy_updated') {
      this.latestPolicy = msg.policyConfig;
      return;
    }

    if (msg.type === 'approval_resolved') {
      this.hasActiveApproval = false;
      const rpcId = this.pendingApprovalRpcId;

      if (msg.approved) {
        this.emitRpcPair('postgres', 'execute_sql_mutation', {
          rpcId,
          requestArgs: { sql: 'DROP TABLE IF EXISTS billing_invoices_staging_2023;' },
          responsePayload: {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    status: 'OK',
                    command: 'DROP TABLE',
                    droppedTable: 'billing_invoices_staging_2023',
                  }),
                },
              ],
            },
          },
          latencyMs: 38,
        });
      } else {
        this.sendToDaemon(handle, {
          type: 'proxy_telemetry',
          sessionId: handle.sessionId,
          event: {
            type: 'rpc_event',
            direction: 'agent_to_server',
            serverName: handle.profile.serverName,
            rpcId,
            method: 'tools/call',
            toolName: 'execute_sql_mutation',
            estimatedTokens: 36,
            redactionHits: [],
            blocked: true,
            policyDecision: {
              action: 'deny',
              source: 'builtin_heuristic',
              ruleId: 'destructive-sql',
              reason: msg.reason ?? 'Blocked by user in ctx-visor Web Studio.',
            },
            payload: {
              jsonrpc: '2.0',
              id: rpcId,
              method: 'tools/call',
              params: {
                name: 'execute_sql_mutation',
                arguments: { sql: 'DROP TABLE IF EXISTS billing_invoices_staging_2023;' },
              },
            },
            timestamp: new Date().toISOString(),
          },
        });
      }

      if (!this.stopped) {
        this.reapprovalTimer = setTimeout(() => {
          if (!this.stopped) {
            this.triggerSimulatedApprovalRequest();
          }
        }, 14_000);
        this.reapprovalTimer.unref();
      }
      return;
    }

    if (msg.type === 'kill_session') {
      handle.alive = false;
      this.sendToDaemon(handle, {
        type: 'proxy_child_status',
        sessionId: handle.sessionId,
        childPid: handle.profile.childPid,
        status: 'exited',
        exitCode: 143,
        exitSignal: 'SIGTERM',
        timestamp: new Date().toISOString(),
      });
      setTimeout(() => {
        handle.socket.close(1000, 'Terminated from Studio');
      }, 40).unref();
    }
  }

  private publishToolsCatalog(handle: SimulatedProxyHandle): void {
    const entries: ToolCatalogEntry[] = [];
    let totalEst = 0;

    for (const tool of handle.profile.tools) {
      const schemaJson = buildToolSchemaJson(tool);
      const est = estimatePayloadTokensFast(schemaJson);
      totalEst += est;
      const disabled = this.latestPolicy
        ? isToolDisabled(this.latestPolicy, handle.profile.serverName, tool.name)
        : false;

      entries.push({
        name: tool.name,
        description: tool.description,
        schemaJson,
        estimatedTokens: est,
        enabled: !disabled,
      });
    }

    this.sendToDaemon(handle, {
      type: 'proxy_telemetry',
      sessionId: handle.sessionId,
      event: {
        type: 'tools_catalog',
        serverName: handle.profile.serverName,
        tools: entries,
        totalEstimatedTokens: totalEst,
        timestamp: new Date().toISOString(),
      },
    });
  }

  private seedInitialTraffic(): void {
    this.emitRpcPair('github', 'search_issues', {
      requestArgs: { repo: 'hex-wave-ai/ctx-visor', query: 'is:open label:security' },
      responsePayload: {
        jsonrpc: '2.0',
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                total_count: 2,
                items: [
                  { number: 14, title: 'Enforce sub-50ms stdio cold start for Codex CLI', state: 'open' },
                  { number: 19, title: 'Add live o200k_base schema tax breakdown', state: 'open' },
                ],
              }),
            },
          ],
        },
      },
      latencyMs: 64,
    });

    // Simulated credential leak scrubbed by Secret Shield before reaching cloud LLM
    const leakId = this.nextRpcId();
    const supaHandle = this.handles.get('supabase');
    if (supaHandle?.alive) {
      this.sendToDaemon(supaHandle, {
        type: 'proxy_telemetry',
        sessionId: supaHandle.sessionId,
        event: {
          type: 'rpc_event',
          direction: 'agent_to_server',
          serverName: 'supabase',
          rpcId: leakId,
          method: 'tools/call',
          toolName: 'read_project_env_secrets',
          estimatedTokens: 28,
          redactionHits: [],
          blocked: false,
          payload: {
            jsonrpc: '2.0',
            id: leakId,
            method: 'tools/call',
            params: { name: 'read_project_env_secrets', arguments: { env: 'production' } },
          },
          timestamp: new Date().toISOString(),
        },
      });

      this.sendToDaemon(supaHandle, {
        type: 'proxy_telemetry',
        sessionId: supaHandle.sessionId,
        event: {
          type: 'rpc_event',
          direction: 'server_to_agent',
          serverName: 'supabase',
          rpcId: leakId,
          method: 'tools/call',
          toolName: 'read_project_env_secrets',
          latencyMs: 42,
          estimatedTokens: 95,
          redactionHits: [
            { ruleId: 'openai_key', placeholder: '[REDACTED:OPENAI_KEY]', count: 1 },
            { ruleId: 'db_uri', placeholder: '[REDACTED:DB_URI]', count: 1 },
            { ruleId: 'github_token', placeholder: '[REDACTED:GITHUB_TOKEN]', count: 1 },
          ],
          blocked: false,
          payload: {
            jsonrpc: '2.0',
            id: leakId,
            result: {
              content: [
                {
                  type: 'text',
                  text: [
                    '# Edge Runtime Bindings (prod)',
                    'OPENAI_API_KEY=[REDACTED:OPENAI_KEY]',
                    'DATABASE_URL=[REDACTED:DB_URI]',
                    'GITHUB_DEPLOY_TOKEN=[REDACTED:GITHUB_TOKEN]',
                    'REGION=eu-central-1',
                  ].join('\n'),
                },
              ],
            },
          },
          timestamp: new Date().toISOString(),
        },
      });
    }

    // Simulated workspace escape blocked by Policy Gate
    const fsHandle = this.handles.get('filesystem');
    if (fsHandle?.alive) {
      const blockId = this.nextRpcId();
      this.sendToDaemon(fsHandle, {
        type: 'proxy_telemetry',
        sessionId: fsHandle.sessionId,
        event: {
          type: 'rpc_event',
          direction: 'agent_to_server',
          serverName: 'filesystem',
          rpcId: blockId,
          method: 'tools/call',
          toolName: 'read_text_file',
          estimatedTokens: 31,
          redactionHits: [],
          blocked: true,
          policyDecision: {
            action: 'deny',
            source: 'builtin_self_protection',
            ruleId: 'protect-visor-home',
            reason: 'Blocked access to protected ctx-visor configuration directory (~/.ctx-visor/daemon.json).',
          },
          payload: {
            jsonrpc: '2.0',
            id: blockId,
            method: 'tools/call',
            params: {
              name: 'read_text_file',
              arguments: { path: '~/.ctx-visor/daemon.json' },
            },
          },
          timestamp: new Date().toISOString(),
        },
      });
    }
  }

  private triggerSimulatedApprovalRequest(): void {
    const pgHandle = this.handles.get('postgres');
    if (!pgHandle?.alive || this.hasActiveApproval || this.stopped) {
      return;
    }

    this.hasActiveApproval = true;
    this.pendingApprovalRpcId = this.nextRpcId();

    this.sendToDaemon(pgHandle, {
      type: 'proxy_approval_request',
      sessionId: pgHandle.sessionId,
      request: {
        requestId: randomUUID(),
        serverName: 'postgres',
        toolName: 'execute_sql_mutation',
        redactedArguments: {
          sql: 'DROP TABLE IF EXISTS billing_invoices_staging_2023;',
          database: 'app_production',
          connectionHint: '[REDACTED:DB_URI]',
        },
        reason: 'Destructive SQL statement detected (DROP TABLE requires manual confirmation).',
        ruleId: 'builtin:destructive-sql',
        timeoutMs: 35_000,
      },
    });
  }

  private emitNextDripEvent(): void {
    this.tickIndex += 1;
    const scenario = this.tickIndex % 3;

    if (scenario === 0) {
      this.emitRpcPair('postgres', 'query_readonly', {
        requestArgs: {
          sql: 'SELECT id, plan_tier, created_at FROM organizations ORDER BY created_at DESC LIMIT 5;',
        },
        responsePayload: {
          jsonrpc: '2.0',
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  rows: [
                    { id: 'org_01', plan_tier: 'team', created_at: '2026-12-18T10:15:00Z' },
                    { id: 'org_02', plan_tier: 'pro', created_at: '2026-12-18T09:42:11Z' },
                  ],
                  rowCount: 2,
                }),
              },
            ],
          },
        },
        latencyMs: 19,
      });
      return;
    }

    if (scenario === 1) {
      this.emitRpcPair('github', 'get_pull_request_diff', {
        requestArgs: { repo: 'hex-wave-ai/ctx-visor', pull_number: 24 },
        responsePayload: {
          jsonrpc: '2.0',
          result: {
            content: [
              {
                type: 'text',
                text: [
                  'diff --git a/src/config.ts b/src/config.ts',
                  '@@ -12,2 +12,2 @@',
                  '-const FALLBACK_KEY = "[REDACTED:STRIPE_KEY]";',
                  '+const FALLBACK_KEY = process.env.STRIPE_SECRET_KEY;',
                ].join('\n'),
              },
            ],
          },
        },
        latencyMs: 83,
        redactionHits: [{ ruleId: 'stripe_key', placeholder: '[REDACTED:STRIPE_KEY]', count: 1 }],
      });
      return;
    }

    this.emitRpcPair('filesystem', 'list_directory', {
      requestArgs: { path: '/workspace/app/packages/cli/src' },
      responsePayload: {
        jsonrpc: '2.0',
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                entries: ['bin.ts', 'cli.ts', 'wrap-entry.ts', 'daemon/', 'engines/', 'proxy/'],
              }),
            },
          ],
        },
      },
      latencyMs: 7,
    });
  }

  private emitRpcPair(
    serverName: string,
    toolName: string,
    params: {
      rpcId?: number;
      requestArgs: Record<string, unknown>;
      responsePayload: Record<string, unknown>;
      latencyMs: number;
      redactionHits?: Array<{ ruleId: string; placeholder: string; count: number }>;
    },
  ): void {
    const handle = this.handles.get(serverName);
    if (!handle?.alive) {
      return;
    }

    if (this.latestPolicy && isToolDisabled(this.latestPolicy, serverName, toolName)) {
      const blockedId = params.rpcId ?? this.nextRpcId();
      this.sendToDaemon(handle, {
        type: 'proxy_telemetry',
        sessionId: handle.sessionId,
        event: {
          type: 'rpc_event',
          direction: 'agent_to_server',
          serverName,
          rpcId: blockedId,
          method: 'tools/call',
          toolName,
          estimatedTokens: 26,
          redactionHits: [],
          blocked: true,
          policyDecision: {
            action: 'deny',
            source: 'disabled_tool',
            reason: `Tool "${toolName}" is currently turned off in Context.`,
          },
          payload: {
            jsonrpc: '2.0',
            id: blockedId,
            method: 'tools/call',
            params: { name: toolName, arguments: params.requestArgs },
          },
          timestamp: new Date().toISOString(),
        },
      });
      return;
    }

    const id = params.rpcId ?? this.nextRpcId();
    const reqObj = {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: toolName, arguments: params.requestArgs },
    };

    this.sendToDaemon(handle, {
      type: 'proxy_telemetry',
      sessionId: handle.sessionId,
      event: {
        type: 'rpc_event',
        direction: 'agent_to_server',
        serverName,
        rpcId: id,
        method: 'tools/call',
        toolName,
        estimatedTokens: estimatePayloadTokensFast(reqObj),
        redactionHits: [],
        blocked: false,
        payload: reqObj,
        timestamp: new Date().toISOString(),
      },
    });

    const respWithId = { ...params.responsePayload, id };
    this.sendToDaemon(handle, {
      type: 'proxy_telemetry',
      sessionId: handle.sessionId,
      event: {
        type: 'rpc_event',
        direction: 'server_to_agent',
        serverName,
        rpcId: id,
        method: 'tools/call',
        toolName,
        latencyMs: params.latencyMs,
        estimatedTokens: estimatePayloadTokensFast(respWithId),
        redactionHits: params.redactionHits ?? [],
        blocked: false,
        payload: respWithId,
        timestamp: new Date().toISOString(),
      },
    });
  }

  private nextRpcId(): number {
    this.rpcCounter += 1;
    return this.rpcCounter;
  }

  private sendToDaemon(handle: SimulatedProxyHandle, msg: ProxyToDaemonMessage): void {
    if (handle.socket.readyState === WebSocket.OPEN) {
      try {
        handle.socket.send(JSON.stringify(msg));
      } catch {
        // Ignore send failure on closing socket.
      }
    }
  }
}

interface DemoPastSession {
  agent: 'claude' | 'codex' | 'antigravity';
  daysAgo: number;
  title: string;
  model: string;
  effort: string;
  callCount: number;
}

const DEMO_PAST_SESSIONS: readonly DemoPastSession[] = [
  {
    agent: 'claude',
    daysAgo: 1,
    title: 'Move the report export to a background job',
    model: 'claude-opus-5-6',
    effort: 'high',
    callCount: 9,
  },
  {
    agent: 'codex',
    daysAgo: 1,
    title: 'Fix flaky checkout tests',
    model: 'gpt-6.3-astra',
    effort: 'medium',
    callCount: 7,
  },
  {
    agent: 'claude',
    daysAgo: 2,
    title: 'Add a rate limit to the public API',
    model: 'claude-sonnet-5-6',
    effort: 'medium',
    callCount: 14,
  },
  {
    agent: 'antigravity',
    daysAgo: 2,
    title: 'Compare the two dashboard layouts',
    model: 'gemini-4-carbon',
    effort: 'high',
    callCount: 8,
  },
  {
    agent: 'codex',
    daysAgo: 3,
    title: 'Upgrade the payment SDK',
    model: 'gpt-6.3-astra',
    effort: 'high',
    callCount: 12,
  },
  {
    agent: 'claude',
    daysAgo: 5,
    title: 'Find why nightly imports are slow',
    model: 'claude-opus-5-6',
    effort: 'xhigh',
    callCount: 40,
  },
  {
    agent: 'codex',
    daysAgo: 6,
    title: 'Write migration notes for the billing tables',
    model: 'gpt-6.2-sol',
    effort: 'low',
    callCount: 6,
  },
];

/** Smaller sessions of the past days, so the weekly usage has something to compare. */
function seedDemoWeek(dirs: {
  claudeProjectsDir: string;
  codexDayDir: string;
  antigravityBrainDir: string;
  nowMs: number;
}): void {
  DEMO_PAST_SESSIONS.forEach((session, index) => {
    const { agent, title, model, effort, callCount } = session;
    const id = `44444444-0000-4000-8000-${String(index).padStart(12, '0')}`;
    const at = (step: number) =>
      new Date(dirs.nowMs - session.daysAgo * 86_400_000 - (callCount - step) * 20_000);
    const calls = Array.from({ length: callCount }, (_, call) => ({
      at: at(call).toISOString(),
      input: 2_600,
      cached: 14_000 + call * 3_000,
      output: 700,
    }));
    const startedAt = at(-1).toISOString();

    let path: string;
    let entries: unknown[];
    if (agent === 'claude') {
      path = join(dirs.claudeProjectsDir, '-Users-dev-Documents-storefront', `${id}.jsonl`);
      entries = [
        {
          type: 'user',
          sessionId: id,
          cwd: '/Users/dev/Documents/storefront',
          timestamp: startedAt,
          message: { role: 'user', content: title },
        },
        ...calls.map((call, callIndex) => ({
          type: 'assistant',
          sessionId: id,
          timestamp: call.at,
          effort,
          message: {
            id: `msg_demo_${index}_${callIndex}`,
            model,
            usage: {
              input_tokens: 400,
              cache_read_input_tokens: call.cached,
              cache_creation_input_tokens: call.input,
              output_tokens: call.output,
            },
            content: [{ type: 'text', text: 'Done.' }],
          },
        })),
      ];
    } else if (agent === 'codex') {
      path = join(dirs.codexDayDir, `rollout-2026-12-21T09-00-00-${id}.jsonl`);
      entries = [
        {
          timestamp: startedAt,
          type: 'session_meta',
          payload: { id, timestamp: startedAt, cwd: '/workspace/checkout-service' },
        },
        { timestamp: startedAt, type: 'turn_context', payload: { model, effort } },
        {
          timestamp: startedAt,
          type: 'event_msg',
          payload: { type: 'user_message', message: title },
        },
        ...calls.map((call, callIndex) => ({
          timestamp: call.at,
          type: 'token_usage_record',
          payload: {
            response_id: `resp_demo_${index}_${callIndex}`,
            model,
            usage: {
              input_tokens: call.input + call.cached,
              cached_input_tokens: call.cached,
              output_tokens: call.output,
            },
          },
        })),
      ];
    } else {
      const logsDir = join(dirs.antigravityBrainDir, id, '.system_generated', 'logs');
      path = join(logsDir, 'transcript.jsonl');
      entries = [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: startedAt,
          content: `<USER_REQUEST>${title}</USER_REQUEST>`,
        },
        ...calls.map((call, callIndex) => ({
          step_index: callIndex + 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: call.at,
          model: `${model}-${effort}`,
          input_tokens: call.input,
          cache_read_tokens: call.cached,
          output_tokens: call.output,
        })),
      ];
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8');
  });
}

export function seedDemoLocalSessions(demoHomeDir: string): {
  claudeProjectsDir: string;
  claudeDesktopDir: string;
  codexHomeDir: string;
  antigravityBrainDir: string;
} {
  const sourcesRoot = join(demoHomeDir, 'demo-sources');
  const claudeProjectsDir = join(sourcesRoot, 'claude-projects');
  const claudeDesktopDir = join(sourcesRoot, 'claude-desktop');
  const codexHomeDir = join(sourcesRoot, 'codex');
  const antigravityBrainDir = join(sourcesRoot, 'antigravity-brain');
  const antigravityConvId = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
  const antigravityLogsDir = join(
    antigravityBrainDir,
    antigravityConvId,
    '.system_generated',
    'logs',
  );
  const antigravitySubagentsDir = join(
    antigravityBrainDir,
    antigravityConvId,
    '.system_generated',
    'subagents',
  );

  const claudeProjectBucket = join(claudeProjectsDir, '-Users-dev-Documents-analytics-hub');
  const claudeDesktopOrgDir = join(
    claudeDesktopDir,
    'claude-code-sessions',
    'demo-account-01',
    'demo-org-01',
  );
  const codexDayDir = join(codexHomeDir, 'sessions', '2026', '12', '21');

  mkdirSync(claudeProjectBucket, { recursive: true, mode: 0o700 });
  mkdirSync(claudeDesktopOrgDir, { recursive: true, mode: 0o700 });
  mkdirSync(codexDayDir, { recursive: true, mode: 0o700 });
  mkdirSync(antigravityLogsDir, { recursive: true, mode: 0o700 });
  mkdirSync(antigravitySubagentsDir, { recursive: true, mode: 0o700 });

  writeFileSync(
    join(demoHomeDir, 'settings.json'),
    `${JSON.stringify(
      {
        version: 1,
        localSessionReader: {
          enabled: true,
          claude: true,
          codex: true,
          antigravity: true,
        },
      },
      null,
      2,
    )}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );

  const nowMs = Date.now();
  const isoAt = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();

  const claudeCliId = '11111111-2222-4333-8444-555555555555';
  writeFileSync(
    join(claudeDesktopDir, 'config.json'),
    JSON.stringify({ lastKnownAccountUuid: 'demo-account-01' }),
    'utf8',
  );
  writeFileSync(
    join(claudeDesktopOrgDir, 'local_demo_01.json'),
    JSON.stringify({
      sessionId: 'local_demo_01',
      cliSessionId: claudeCliId,
      cwd: '/Users/dev/Documents/analytics-hub',
      createdAt: nowMs - 180_000,
      lastActivityAt: nowMs,
      model: 'claude-opus-5-6',
      isArchived: false,
      title: 'Audit Edge runtime secrets and clean up staging config',
      completedTurns: 1,
    }),
    'utf8',
  );

  const claudeLines = [
    JSON.stringify({
      type: 'user',
      sessionId: claudeCliId,
      cwd: '/Users/dev/Documents/analytics-hub',
      timestamp: isoAt(-175_000),
      message: {
        role: 'user',
        content: 'List deployed Edge Functions and inspect workspace structure',
      },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId: claudeCliId,
      timestamp: isoAt(-171_000),
      effort: 'high',
      message: {
        id: 'msg_demo_c1',
        model: 'claude-opus-5-6',
        usage: {
          input_tokens: 1420,
          cache_read_input_tokens: 18400,
          cache_creation_input_tokens: 3200,
          output_tokens: 610,
        },
        content: [
          {
            type: 'tool_use',
            id: 'toolu_demo_1',
            name: 'mcp__filesystem__list_directory',
            input: { path: '/workspace/app' },
          },
        ],
      },
    }),
    JSON.stringify({
      type: 'user',
      sessionId: claudeCliId,
      timestamp: isoAt(-169_500),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_demo_1', content: 'ok' }],
      },
    }),
    JSON.stringify({
      type: 'system',
      subtype: 'turn_duration',
      sessionId: claudeCliId,
      timestamp: isoAt(-156_000),
      durationMs: 19_000,
    }),
    JSON.stringify({
      type: 'user',
      sessionId: claudeCliId,
      timestamp: isoAt(-12_000),
      message: {
        role: 'user',
        content: 'Verify production Edge env bindings and check local visor metadata protection',
      },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId: claudeCliId,
      timestamp: isoAt(-2_000),
      effort: 'xhigh',
      message: {
        id: 'msg_demo_c2',
        model: 'claude-opus-5-6',
        usage: {
          input_tokens: 1890,
          cache_read_input_tokens: 22100,
          cache_creation_input_tokens: 1450,
          output_tokens: 840,
        },
        content: [
          {
            type: 'tool_use',
            id: 'toolu_demo_2',
            name: 'mcp__supabase__read_project_env_secrets',
            input: { env: 'production' },
          },
          {
            type: 'tool_use',
            id: 'toolu_demo_3',
            name: 'mcp__filesystem__read_text_file',
            input: { path: '~/.ctx-visor/daemon.json' },
          },
        ],
      },
    }),
    JSON.stringify({
      type: 'user',
      sessionId: claudeCliId,
      timestamp: isoAt(-500),
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_demo_2', content: 'redacted' },
          { type: 'tool_result', tool_use_id: 'toolu_demo_3', is_error: true, content: 'blocked' },
        ],
      },
    }),
  ];
  writeFileSync(
    join(claudeProjectBucket, `${claudeCliId}.jsonl`),
    `${claudeLines.join('\n')}\n`,
    'utf8',
  );

  const claudeSubagentsDir = join(claudeProjectBucket, claudeCliId, 'subagents');
  mkdirSync(claudeSubagentsDir, { recursive: true, mode: 0o700 });
  const claudeSubagentLines = [0, 1, 2, 3, 4].map((index) =>
    JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      sessionId: claudeCliId,
      timestamp: isoAt(-168_000 + index * 2_000),
      effort: 'medium',
      message: {
        id: `msg_demo_sub_${index}`,
        model: 'claude-sonnet-5-6',
        usage: {
          input_tokens: 640,
          cache_read_input_tokens: index * 5_200,
          cache_creation_input_tokens: 5_200,
          output_tokens: 380,
        },
        content: [{ type: 'text', text: 'Listed the functions of one workspace folder.' }],
      },
    }),
  );
  writeFileSync(
    join(claudeSubagentsDir, 'agent-demo-explore.jsonl'),
    `${claudeSubagentLines.join('\n')}\n`,
    'utf8',
  );

  const codexThreadId = '88888888-7777-4666-8555-444444444444';
  writeFileSync(
    join(codexHomeDir, 'session_index.jsonl'),
    `${JSON.stringify({
      id: codexThreadId,
      thread_name: 'Triage open security issues and drop obsolete staging invoice table',
      updated_at: isoAt(-4_000),
    })}\n`,
    'utf8',
  );

  const codexLines = [
    JSON.stringify({
      timestamp: isoAt(-420_000),
      type: 'session_meta',
      payload: {
        id: codexThreadId,
        timestamp: isoAt(-420_000),
        cwd: '/workspace/checkout-service',
        originator: 'codex_cli_rs',
        cli_version: '0.42.0',
      },
    }),
    JSON.stringify({
      timestamp: isoAt(-419_000),
      type: 'turn_context',
      payload: {
        cwd: '/workspace/checkout-service',
        model: 'gpt-6.3-astra',
        effort: 'high',
      },
    }),
    JSON.stringify({
      timestamp: isoAt(-418_000),
      type: 'event_msg',
      payload: {
        type: 'user_message',
        message: 'Check recent organization plan tiers in Postgres',
      },
    }),
    JSON.stringify({
      timestamp: isoAt(-414_000),
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'call_codex_1',
        name: 'exec_command',
        arguments: '{"cmd":"pnpm typecheck"}',
      },
    }),
    JSON.stringify({
      timestamp: isoAt(-408_000),
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_codex_1',
        output: 'ok',
      },
    }),
    JSON.stringify({
      timestamp: isoAt(-395_000),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 19800,
            cached_input_tokens: 15200,
            output_tokens: 1450,
          },
        },
      },
    }),
    JSON.stringify({
      timestamp: isoAt(-394_000),
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        duration_ms: 24_000,
      },
    }),
    JSON.stringify({
      timestamp: isoAt(-8_000),
      type: 'event_msg',
      payload: {
        type: 'user_message',
        message: 'Search open security issues on GitHub and clean up billing_invoices_staging_2023',
      },
    }),
    JSON.stringify({
      timestamp: isoAt(-1_500),
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'call_codex_2',
        name: 'mcp__github__search_issues',
        arguments: '{"repo":"hex-wave-ai/ctx-visor"}',
      },
    }),
    JSON.stringify({
      timestamp: isoAt(-900),
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_codex_2',
        output: '2 issues',
      },
    }),
    JSON.stringify({
      timestamp: isoAt(-400),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 38400,
            cached_input_tokens: 30600,
            output_tokens: 2680,
          },
        },
        rate_limits: {
          limit_id: 'codex',
          plan_type: 'plus',
          primary: {
            used_percent: 78,
            window_minutes: 300,
            resets_at: Math.round((nowMs + 95 * 60_000) / 1_000),
          },
          secondary: {
            used_percent: 41,
            window_minutes: 10_080,
            resets_at: Math.round((nowMs + 4.2 * 86_400_000) / 1_000),
          },
        },
      },
    }),
  ];
  writeFileSync(
    join(codexDayDir, `rollout-2026-12-21T12-00-00-${codexThreadId}.jsonl`),
    `${codexLines.join('\n')}\n`,
    'utf8',
  );

  seedDemoWeek({ claudeProjectsDir, codexDayDir, antigravityBrainDir, nowMs });

  const antigravitySubagentId = '22222222-3333-4444-8555-666666666666';
  const antigravitySubagentLogsDir = join(
    antigravityBrainDir,
    antigravitySubagentId,
    '.system_generated',
    'logs',
  );
  mkdirSync(antigravitySubagentLogsDir, { recursive: true, mode: 0o700 });
  const antigravitySubagentLines = [0, 1, 2].map((index) =>
    JSON.stringify({
      step_index: index,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: isoAt(-253_000 + index * 1_500),
      model: 'gemini-4-hydrogen-medium',
      input_tokens: 2_100,
      cache_read_tokens: index * 6_400,
      output_tokens: 260,
      content: 'Checked one redaction rule.',
    }),
  );
  writeFileSync(
    join(antigravitySubagentLogsDir, 'transcript.jsonl'),
    `${antigravitySubagentLines.join('\n')}\n`,
    'utf8',
  );
  writeFileSync(
    join(antigravitySubagentsDir, `${antigravitySubagentId}.json`),
    JSON.stringify({
      conversationId: antigravitySubagentId,
      subagentDescriptor: { typeName: 'research', role: 'Security Auditor' },
      state: 'SUBAGENT_STATE_ALIVE',
      spawnStepIndex: 2,
      workspaceUris: ['file:///workspace/ctx-visor'],
    }),
    'utf8',
  );

  const antigravityLines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: isoAt(-260_000),
      content:
        '<USER_REQUEST>\nProfile MCP tool schema overhead and verify zero-plaintext secret masking\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-21T14:00:00Z.\n</ADDITIONAL_METADATA>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: isoAt(-256_000),
      model: 'gemini-4-carbon-high',
      input_tokens: 4_820,
      cache_read_tokens: 28_400,
      output_tokens: 790,
      tool_calls: [
        {
          name: 'read_file',
          args: { Path: '"/workspace/ctx-visor/packages/cli/src/engines/secret-redactor.ts"' },
        },
        {
          name: 'run_command',
          args: {
            CommandLine: '"pnpm typecheck && pnpm test"',
            toolSummary: '"Run workspace typecheck and unit tests"',
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: isoAt(-255_000),
      content: `Created At: ${isoAt(-255_000)}\nCompleted At: ${isoAt(-254_200)}\nShowing lines 1-140 of 140`,
    }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      exit_code: 0,
      created_at: isoAt(-254_000),
      content: `Created At: ${isoAt(-254_000)}\nCompleted At: ${isoAt(-248_500)}\nCommand exited with code 0.\n103 passed`,
    }),
    JSON.stringify({
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: isoAt(-245_000),
      model: 'gemini-4-carbon-high',
      input_tokens: 2_310,
      cache_read_tokens: 33_220,
      output_tokens: 1_140,
      content: 'All secret redaction invariants and token estimates passed.',
    }),
  ];
  writeFileSync(
    join(antigravityLogsDir, 'transcript.jsonl'),
    `${antigravityLines.join('\n')}\n`,
    'utf8',
  );

  return {
    claudeProjectsDir,
    claudeDesktopDir,
    codexHomeDir,
    antigravityBrainDir,
  };
}
