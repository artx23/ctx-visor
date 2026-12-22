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
  parentPid?: number | null;
  childPid: number | null;
  clientName?: string | null;
  clientVersion?: string | null;
  command: string;
  args: string[];
  cwd: string | null;
  status: SessionLifecycleStatus;
  exitCode: number | null;
  exitSignal: string | null;
  startedAt: string;
  endedAt: string | null;
  updatedAt: string;
  totalTokens?: number;
  callTokens?: number;
  callCount?: number;
  rpcCount?: number;
  blockedCount?: number;
  redactionCount?: number;
  totalLatencyMs?: number;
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
  firstSeenAt?: string;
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

export interface ResolvedApprovalRecord {
  id: number;
  requestId: string;
  sessionId: string | null;
  serverName: string;
  toolName: string;
  approved: boolean;
  outcome: 'approved' | 'blocked' | 'timeout' | 'cancelled';
  reason: string | null;
  ruleId: string | null;
  createdAt: string;
}

export type LocalSessionProvider =
  | 'claude-desktop-code'
  | 'claude-code'
  | 'codex'
  | 'antigravity';

export interface LocalSessionTokenBreakdown {
  newInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalModelTokens: number;
}

export interface LocalUsageCost {
  /** Input and cache writes. */
  newContextUsd: number;
  cachedUsd: number;
  outputUsd: number;
}

export interface LocalModelUsage {
  /** Null when the transcript does not name the model. */
  model: string | null;
  callCount: number;
  /** The part of `callCount` made by subagents and automatic reviews. */
  subagentCallCount: number;
  /** Calls by reasoning effort, most used first. Calls with no recorded effort are left out. */
  efforts: Array<{ effort: string; callCount: number }>;
  tokens: LocalSessionTokenBreakdown;
  /** Estimate at public API prices, not a bill. Null when the model has no known price. */
  listPrice: LocalUsageCost | null;
}

export interface LocalCorrelatedFirewallCall {
  eventId: number;
  responseEventId: number | null;
  serverName: string;
  toolName: string;
  mcpTokens: number;
  latencyMs: number | null;
  blocked: boolean;
  policyReason: string | null;
  redactionCount: number;
  redactionPlaceholders: string[];
  createdAt: string;
}

export interface LocalTaskStep {
  stepId: string;
  kind: 'mcp' | 'builtin';
  toolName: string;
  serverName: string | null;
  summary?: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  inputTokens?: number;
  outputTokens?: number;
  stepTokens?: number;
  isError: boolean;
  firewallCall?: LocalCorrelatedFirewallCall | null;
}

export interface LocalSessionTask {
  taskId: string;
  taskNumber: number;
  title: string;
  status: 'working' | 'completed' | 'aborted';
  startedAt: string;
  endedAt: string | null;
  durationMs: number;
  tokens: LocalSessionTokenBreakdown;
  mcpCallCount: number;
  mcpTokens: number;
  blockedCount: number;
  redactionCount: number;
  steps: LocalTaskStep[];
}

export interface LocalSessionSummary {
  id: string;
  provider: LocalSessionProvider;
  providerLabel: string;
  title: string;
  projectName: string;
  cwd: string | null;
  accountId: string | null;
  isActiveAccount: boolean;
  model: string | null;
  status: 'working' | 'idle';
  isArchived: boolean;
  startedAt: string;
  lastActivityAt: string;
  workingDurationMs: number;
  currentTaskStartedAt: string | null;
  taskCount: number;
  /** Set for a background thread that is already counted in this other session. */
  parentSessionId?: string;
  /** Everything the session used, subagents included; `tasks` cover the chat itself only. */
  tokens: LocalSessionTokenBreakdown;
  lastContextWindowTokens?: number;
  tokensAvailable: boolean;
  mcpCallCount: number;
  /** How many of `mcpCallCount` were matched to recent proxy events; `mcpTokens` covers only these. */
  measuredMcpCallCount: number;
  mcpTokens: number;
  blockedCount: number;
  redactionCount: number;
}

export interface LocalSessionDetail extends LocalSessionSummary {
  tasks: LocalSessionTask[];
  /** One entry per model, most called first. */
  modelUsage: LocalModelUsage[];
}

/** One usage limit of a plan. It fills up for `windowMinutes` and is empty again at `resetsAt`. */
export interface LocalPlanLimitWindow {
  windowMinutes: number;
  usedPercent: number;
  resetsAt: string;
}

/** Limits as the provider last reported them. They cover the whole account, not this machine. */
export interface LocalPlanLimits {
  plan: string | null;
  reportedAt: string;
  windows: LocalPlanLimitWindow[];
}

/** The session that cost most in the last seven days. */
export interface LocalTopSession {
  id: string;
  title: string;
  callCount: number;
  listPriceUsd: number;
  /** What was sent with a call on average, from the cache or not. */
  contextTokensPerCall: number;
}

/** Use of one subscription in the last seven calendar days, over all sessions and subagents. */
export interface LocalSubscriptionUsage {
  source: 'claude' | 'codex' | 'antigravity';
  /** Oldest first, today last. `listPriceUsd` leaves out models without a public price. */
  days: Array<{ date: string; callCount: number; listPriceUsd: number }>;
  models: LocalModelUsage[];
  /** Sessions with a call in these days that has a public price. */
  sessionCount: number;
  /** Null when no session has a call with a public price. */
  topSession: LocalTopSession | null;
  /** Null when the transcripts of this source say nothing about limits. */
  limits: LocalPlanLimits | null;
}

export interface LocalSessionReaderStatus {
  enabled: boolean;
  claudeEnabled: boolean;
  codexEnabled: boolean;
  antigravityEnabled: boolean;
  claudeDetected: boolean;
  codexDetected: boolean;
  antigravityDetected: boolean;
  indexedSessionsCount: number;
  /** Null until the first scan has finished. */
  lastScannedAt: string | null;
  /** Set only while a scan takes long enough to be worth showing. No total while listing files. */
  scanProgress: { filesStarted: number; filesTotal: number | null } | null;
}

export interface GlobalTelemetryStats {
  activeSessionsCount: number;
  serversCount: number;
  activeSchemaTokens: number;
  savedSchemaTokens: number;
  totalCallTokens: number;
  totalCallsCount?: number;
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
  approvalHistory?: ResolvedApprovalRecord[];
  localSessionReader?: LocalSessionReaderStatus;
  localSessions?: LocalSessionSummary[];
  /** Has an entry for every source that was read to the end. */
  localUsage?: LocalSubscriptionUsage[];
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
      session?: SessionRecord;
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
      record?: ResolvedApprovalRecord;
    }
  | {
      type: 'policy_updated';
      policies: PolicyConfig;
      servers: ServerSummaryRecord[];
      tools: StoredToolCatalogRecord[];
      stats: GlobalTelemetryStats;
    }
  | {
      type: 'local_sessions_updated';
      localSessionReader: LocalSessionReaderStatus;
      localSessions: LocalSessionSummary[];
      localUsage: LocalSubscriptionUsage[];
    };
