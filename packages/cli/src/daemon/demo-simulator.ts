import { randomUUID } from 'node:crypto';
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
  proxyPid: number;
  childPid: number;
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
    proxyPid: 41210,
    childPid: 41211,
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
    proxyPid: 41340,
    childPid: 41341,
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
    proxyPid: 41480,
    childPid: 41481,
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
    proxyPid: 41590,
    childPid: 41591,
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
          childPid: profile.childPid,
          command: profile.command,
          commandArgs: profile.args,
          cwd: '/workspace/demo-project',
          startedAt: new Date().toISOString(),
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
            reason: `Tool "${toolName}" is currently muted in Token X-Ray.`,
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
