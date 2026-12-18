export type JsonRpcId = string | number | null;
export type PolicyAction = 'allow' | 'ask' | 'deny';
export type SessionLifecycleStatus = 'active' | 'disconnected' | 'exited';

export type PolicyDecisionSource =
  | 'disabled_tool'
  | 'user_rule'
  | 'builtin_self_protection'
  | 'builtin_heuristic'
  | 'default_allow';

export interface PolicyRule {
  id: string;
  server?: string;
  tool?: string;
  argumentPattern?: string;
  action: PolicyAction;
  reason?: string;
}

export interface CustomRedactionPattern {
  id: string;
  label: string;
  pattern: string;
}

export interface PolicyConfig {
  version: 1;
  disabledTools: Record<string, string[]>;
  rules: PolicyRule[];
  customRedactionPatterns: CustomRedactionPattern[];
  approvalTimeoutMs: number;
}

export interface RedactionHit {
  ruleId: string;
  placeholder: string;
  count: number;
}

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
