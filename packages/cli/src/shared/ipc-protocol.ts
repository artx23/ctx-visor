import type {
  ApprovalRequest,
  ProxyTelemetryEvent,
} from '../proxy/stdio-proxy.js';
import type {
  JsonRpcId,
  PolicyAction,
  PolicyConfig,
  PolicyDecisionSource,
  RedactionHit,
} from './protocol.js';

export const IPC_PROTOCOL_VERSION = 1;

export type SessionLifecycleStatus = 'active' | 'disconnected' | 'exited';

export interface SessionRecord {
  sessionId: string;
  serverName: string;
  proxyPid: number;
  childPid: number | null;
  command: string;
  args: string[];
  cwd: string | null;
  status: SessionLifecycleStatus;
  exitCode: number | null;
  exitSignal: string | null;
  startedAt: string;
  endedAt: string | null;
  updatedAt: string;
}

export interface ServerSummaryRecord {
  serverName: string;
  activeToolsCount: number;
  totalToolsCount: number;
  activeSchemaTokens: number;
  savedSchemaTokens: number;
  totalCallTokens: number;
  totalCalls: number;
  blockedCalls: number;
  redactedSecretsCount: number;
  lastSeenAt: string;
}

export interface StoredToolCatalogRecord {
  serverName: string;
  toolName: string;
  description: string | null;
  schemaJson: string;
  estimatedTokens: number;
  exactTokens: number;
  tokensExact: boolean;
  enabled: boolean;
  callCount: number;
  payloadTokensTotal: number;
  updatedAt: string;
}

export interface StoredRpcEventRecord {
  id: number;
  sessionId: string | null;
  serverName: string;
  direction: 'agent_to_server' | 'server_to_agent';
  rpcId: JsonRpcId | undefined;
  method: string | null;
  toolName: string | null;
  latencyMs: number | null;
  estimatedTokens: number;
  exactTokens: number;
  tokensExact: boolean;
  blocked: boolean;
  policyAction: PolicyAction | null;
  policySource: PolicyDecisionSource | null;
  policyRuleId: string | null;
  policyReason: string | null;
  redactionCount: number;
  redactionHits: RedactionHit[];
  payload: unknown;
  createdAt: string;
}

export interface PendingApprovalItem {
  requestId: string;
  sessionId: string;
  serverName: string;
  toolName: string;
  redactedArguments: unknown;
  reason: string;
  ruleId?: string;
  timeoutMs: number;
  createdAt: string;
  expiresAt: string;
}

export interface GlobalTelemetryStats {
  activeSessionsCount: number;
  serversCount: number;
  activeSchemaTokens: number;
  savedSchemaTokens: number;
  totalCallTokens: number;
  totalRpcEvents: number;
  blockedCallsCount: number;
  redactedSecretsCount: number;
  pendingApprovalsCount: number;
}

export interface StudioSnapshot {
  daemonPid: number;
  version: string;
  startedAt: string;
  stats: GlobalTelemetryStats;
  servers: ServerSummaryRecord[];
  sessions: SessionRecord[];
  tools: StoredToolCatalogRecord[];
  recentEvents: StoredRpcEventRecord[];
  pendingApprovals: PendingApprovalItem[];
  policies: PolicyConfig;
}

export type ProxyToDaemonMessage =
  | {
      type: 'proxy_hello';
      protocolVersion?: number;
      sessionId: string;
      serverName: string;
      proxyPid: number;
      childPid?: number;
      command: string;
      commandArgs: string[];
      cwd?: string;
      startedAt: string;
    }
  | {
      type: 'proxy_child_status';
      sessionId: string;
      childPid?: number;
      status: 'active' | 'exited';
      exitCode?: number | null;
      exitSignal?: string | null;
      timestamp: string;
    }
  | {
      type: 'proxy_telemetry';
      sessionId: string;
      event: ProxyTelemetryEvent;
    }
  | {
      type: 'proxy_approval_request';
      sessionId: string;
      request: ApprovalRequest;
    }
  | {
      type: 'proxy_approval_cancel';
      sessionId: string;
      requestId: string;
      reason?: string;
    };

export type DaemonToProxyMessage =
  | {
      type: 'daemon_welcome';
      protocolVersion: number;
      daemonPid: number;
      version: string;
      policyConfig: PolicyConfig;
    }
  | {
      type: 'policy_updated';
      policyConfig: PolicyConfig;
    }
  | {
      type: 'approval_resolved';
      requestId: string;
      approved: boolean;
      reason?: string;
    }
  | {
      type: 'kill_session';
      sessionId: string;
      reason?: string;
    };

export type DaemonToUiMessage =
  | {
      type: 'ui_snapshot';
      snapshot: StudioSnapshot;
    }
  | {
      type: 'rpc_event_recorded';
      event: StoredRpcEventRecord;
      stats: GlobalTelemetryStats;
      server?: ServerSummaryRecord;
      tool?: StoredToolCatalogRecord;
    }
  | {
      type: 'tools_updated';
      serverName: string;
      tools: StoredToolCatalogRecord[];
      server?: ServerSummaryRecord;
      stats: GlobalTelemetryStats;
    }
  | {
      type: 'session_updated';
      session: SessionRecord;
      stats: GlobalTelemetryStats;
    }
  | {
      type: 'approval_requested';
      approval: PendingApprovalItem;
      pendingCount: number;
    }
  | {
      type: 'approval_resolved';
      requestId: string;
      approved: boolean;
      reason?: string;
      pendingCount: number;
    }
  | {
      type: 'policy_updated';
      policies: PolicyConfig;
      servers: ServerSummaryRecord[];
      tools: StoredToolCatalogRecord[];
      stats: GlobalTelemetryStats;
    };
