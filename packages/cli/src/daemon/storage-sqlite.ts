import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isToolDisabled } from '../engines/policy-store.js';
import { SecretRedactor } from '../engines/secret-redactor.js';
import type {
  GlobalTelemetryStats,
  ResolvedApprovalRecord,
  ServerSummaryRecord,
  SessionLifecycleStatus,
  SessionRecord,
  StoredRpcEventRecord,
  StoredToolCatalogRecord,
} from '../shared/ipc-protocol.js';
import type {
  CustomRedactionPattern,
  JsonRpcId,
  PolicyAction,
  PolicyConfig,
  PolicyDecision,
  PolicyDecisionSource,
  RedactionHit,
} from '../shared/protocol.js';

export const DEFAULT_RING_BUFFER_MAX_EVENTS = 10_000;
export const DEFAULT_RING_BUFFER_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_STORED_PAYLOAD_BYTES = 256 * 1024;
const MAX_STORED_SCHEMA_BYTES = 128 * 1024;
const MAX_STORED_SESSIONS = 500;
const MAX_STORED_APPROVAL_DECISIONS = 200;
const SCHEMA_USER_VERSION = 1;

export interface SqliteStorageOptions {
  dbPath: string;
  maxEvents?: number;
  maxBytes?: number;
  maxPayloadBytes?: number;
  customRedactionPatterns?: CustomRedactionPattern[];
}

export interface ProfiledToolInput {
  name: string;
  description?: string;
  schemaJson: string;
  estimatedTokens: number;
  exactTokens: number;
  tokensExact?: boolean;
  enabled: boolean;
}

export interface RecordRpcEventInput {
  sessionId?: string;
  serverName: string;
  direction: 'agent_to_server' | 'server_to_agent';
  rpcId?: JsonRpcId;
  method?: string;
  toolName?: string;
  latencyMs?: number;
  estimatedTokens: number;
  exactTokens: number;
  tokensExact?: boolean;
  blocked: boolean;
  policyDecision?: PolicyDecision;
  redactionHits: RedactionHit[];
  payload: unknown;
  timestamp: string;
}

function sanitizeRpcId(
  id: JsonRpcId | undefined,
  redactor: SecretRedactor,
): JsonRpcId | undefined {
  if (id === undefined || id === null) {
    return id;
  }
  if (typeof id === 'number') {
    return Number.isFinite(id) ? id : undefined;
  }
  if (typeof id === 'string') {
    return redactor.redactString(id).value;
  }
  return undefined;
}

function encodeStoredRpcId(id: JsonRpcId | undefined): string | null {
  if (id === undefined) {
    return null;
  }
  return JSON.stringify(id);
}

function decodeStoredRpcId(encoded: string | null): JsonRpcId | undefined {
  if (encoded === null) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(encoded);
    if (parsed === null || typeof parsed === 'string' || typeof parsed === 'number') {
      return parsed;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function toNonNegativeInt(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, Math.round(num)) : 0;
}

function normalizeIsoTimestamp(raw: string | undefined): string {
  if (typeof raw === 'string' && raw.length <= 64 && Number.isFinite(Date.parse(raw))) {
    return raw;
  }
  return new Date().toISOString();
}

function truncateUtf8String(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  const buf = Buffer.from(text, 'utf8');
  return buf.subarray(0, Math.max(0, maxBytes)).toString('utf8').replace(/\uFFFD+$/, '');
}

function serializeBoundedJson(sanitizedPayload: unknown, maxBytes: number): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(sanitizedPayload) ?? 'null';
  } catch {
    serialized = JSON.stringify(String(sanitizedPayload));
  }

  const originalBytes = Buffer.byteLength(serialized, 'utf8');
  if (originalBytes <= maxBytes) {
    return serialized;
  }

  // Iteratively shrink UTF-8 byte budget so JSON escaping of multi-byte or control chars never exceeds maxBytes.
  let previewBudget = Math.max(64, maxBytes - 160);
  while (previewBudget > 32) {
    const preview = truncateUtf8String(serialized, previewBudget);
    const wrapped = JSON.stringify({
      _truncatedByCtxVisor: true,
      originalBytes,
      preview,
    });
    if (Buffer.byteLength(wrapped, 'utf8') <= maxBytes) {
      return wrapped;
    }
    previewBudget = Math.floor(previewBudget * 0.7);
  }

  return JSON.stringify({
    _truncatedByCtxVisor: true,
    originalBytes,
    preview: '',
  });
}

function sanitizeAndMergeRedactionHits(
  primary: readonly RedactionHit[],
  extra: readonly RedactionHit[],
  redactor: SecretRedactor,
): RedactionHit[] {
  const merged = new Map<string, RedactionHit>();
  for (const hit of [...primary, ...extra]) {
    const count = toNonNegativeInt(hit.count);
    if (count <= 0) {
      continue;
    }
    const safeRuleId = truncateUtf8String(redactor.redactString(hit.ruleId).value, 128);
    const safePlaceholder = truncateUtf8String(redactor.redactString(hit.placeholder).value, 128);
    const key = `${safeRuleId}\0${safePlaceholder}`;
    const existing = merged.get(key);
    if (existing) {
      existing.count += count;
    } else {
      merged.set(key, {
        ruleId: safeRuleId,
        placeholder: safePlaceholder,
        count,
      });
    }
  }
  return Array.from(merged.values());
}

function extractInitializeClientInfo(
  payload: unknown,
): { name: string; version?: string } | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return undefined;
  }
  const params = (payload as Record<string, unknown>).params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return undefined;
  }
  const clientInfo = (params as Record<string, unknown>).clientInfo;
  if (!clientInfo || typeof clientInfo !== 'object' || Array.isArray(clientInfo)) {
    return undefined;
  }
  const rawName = (clientInfo as Record<string, unknown>).name;
  if (typeof rawName !== 'string' || !rawName.trim()) {
    return undefined;
  }
  const rawVersion = (clientInfo as Record<string, unknown>).version;
  return {
    name: rawName.trim(),
    version: typeof rawVersion === 'string' && rawVersion.trim() ? rawVersion.trim() : undefined,
  };
}

function tightenPosixFileMode(filePath: string): void {
  if (process.platform === 'win32') {
    return;
  }
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore if file does not exist yet.
  }
}

export class SqliteStorage {
  private readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly maxPayloadBytes: number;
  private redactor: SecretRedactor;
  private closed = false;
  private eventCount = 0;

  public constructor(options: SqliteStorageOptions) {
    this.dbPath = options.dbPath;
    this.maxEvents = Math.max(10, options.maxEvents ?? DEFAULT_RING_BUFFER_MAX_EVENTS);
    this.maxBytes = Math.max(64 * 1024, options.maxBytes ?? DEFAULT_RING_BUFFER_MAX_BYTES);
    this.maxPayloadBytes = Math.max(
      1024,
      options.maxPayloadBytes ?? DEFAULT_MAX_STORED_PAYLOAD_BYTES,
    );
    this.redactor = new SecretRedactor({
      customPatterns: options.customRedactionPatterns,
    });

    mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.dbPath);
    this.initializeDatabase();
    tightenPosixFileMode(this.dbPath);
    tightenPosixFileMode(`${this.dbPath}-wal`);
    tightenPosixFileMode(`${this.dbPath}-shm`);
  }

  public updateCustomRedactionPatterns(patterns: CustomRedactionPattern[]): void {
    this.redactor = new SecretRedactor({ customPatterns: patterns });
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Best-effort checkpoint on close.
    }
    this.db.close();
  }

  // On a fresh daemon boot no WebSocket connections exist yet; any lingering 'active'
  // sessions from a crashed run are marked disconnected until live proxies re-register.
  public reconcileStaleSessionsOnBoot(nowIso: string = new Date().toISOString()): number {
    const safeNow = normalizeIsoTimestamp(nowIso);
    const res = this.db
      .prepare(
        "UPDATE sessions SET status = 'disconnected', ended_at = COALESCE(ended_at, ?), updated_at = ? WHERE status = 'active'",
      )
      .run(safeNow, safeNow);
    return Number(res.changes);
  }

  public upsertSession(input: {
    sessionId: string;
    serverName: string;
    proxyPid: number;
    parentPid?: number;
    childPid?: number;
    clientName?: string;
    clientVersion?: string;
    command: string;
    commandArgs: string[];
    cwd?: string;
    status?: SessionLifecycleStatus;
    startedAt: string;
  }): SessionRecord {
    const safeSessionId = truncateUtf8String(this.redactor.redactString(input.sessionId).value, 256);
    const safeServer = truncateUtf8String(this.redactor.redactString(input.serverName).value, 256);
    const safeCommand = truncateUtf8String(this.redactor.redactString(input.command).value, 2_048);
    const safeArgs = this.redactor
      .redactCommandArgs(input.commandArgs)
      .map((arg) => truncateUtf8String(arg, 4_096));
    const safeCwd =
      input.cwd !== undefined
        ? truncateUtf8String(this.redactor.redactString(input.cwd).value, 2_048)
        : null;
    const safeClientName =
      input.clientName !== undefined && input.clientName.trim()
        ? truncateUtf8String(this.redactor.redactString(input.clientName.trim()).value, 128)
        : null;
    const safeClientVersion =
      input.clientVersion !== undefined && input.clientVersion.trim()
        ? truncateUtf8String(this.redactor.redactString(input.clientVersion.trim()).value, 64)
        : null;
    const safeStartedAt = normalizeIsoTimestamp(input.startedAt);
    const nowIso = new Date().toISOString();
    const status: SessionLifecycleStatus = input.status ?? 'active';
    const endedAt = status === 'active' ? null : nowIso;

    this.runInTransaction(() => {
      this.ensureServerExists(safeServer, nowIso);
      this.db
        .prepare(
          `INSERT INTO sessions (
             session_id, server_name, proxy_pid, parent_pid, child_pid,
             client_name, client_version, command, args_json, cwd,
             status, exit_code, exit_signal, started_at, ended_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             server_name = excluded.server_name,
             proxy_pid = excluded.proxy_pid,
             parent_pid = COALESCE(excluded.parent_pid, sessions.parent_pid),
             child_pid = COALESCE(excluded.child_pid, sessions.child_pid),
             client_name = COALESCE(excluded.client_name, sessions.client_name),
             client_version = COALESCE(excluded.client_version, sessions.client_version),
             command = excluded.command,
             args_json = excluded.args_json,
             cwd = excluded.cwd,
             status = excluded.status,
             exit_code = CASE WHEN excluded.status = 'active' THEN NULL ELSE sessions.exit_code END,
             exit_signal = CASE WHEN excluded.status = 'active' THEN NULL ELSE sessions.exit_signal END,
             ended_at = CASE WHEN excluded.status = 'active' THEN NULL ELSE COALESCE(sessions.ended_at, excluded.ended_at) END,
             updated_at = excluded.updated_at`,
        )
        .run(
          safeSessionId,
          safeServer,
          toNonNegativeInt(input.proxyPid),
          input.parentPid !== undefined ? toNonNegativeInt(input.parentPid) : null,
          input.childPid !== undefined ? toNonNegativeInt(input.childPid) : null,
          safeClientName,
          safeClientVersion,
          safeCommand,
          JSON.stringify(safeArgs),
          safeCwd,
          status,
          safeStartedAt,
          endedAt,
          nowIso,
        );

      this.pruneInactiveSessionsIfNeeded();
    });

    return this.getSession(safeSessionId)!;
  }

  public updateSessionStatus(input: {
    sessionId: string;
    status: SessionLifecycleStatus;
    childPid?: number;
    exitCode?: number | null;
    exitSignal?: string | null;
    timestamp?: string;
  }): SessionRecord | undefined {
    const safeSessionId = truncateUtf8String(this.redactor.redactString(input.sessionId).value, 256);
    const nowIso = normalizeIsoTimestamp(input.timestamp);
    const endedAt = input.status === 'active' ? null : nowIso;
    const safeSignal =
      typeof input.exitSignal === 'string'
        ? truncateUtf8String(this.redactor.redactString(input.exitSignal).value, 32)
        : null;
    const safeExitCode =
      typeof input.exitCode === 'number' && Number.isInteger(input.exitCode)
        ? input.exitCode
        : null;

    this.db
      .prepare(
        `UPDATE sessions
         SET status = ?,
             child_pid = COALESCE(?, child_pid),
             exit_code = CASE WHEN ? = 'active' THEN NULL ELSE COALESCE(?, exit_code) END,
             exit_signal = CASE WHEN ? = 'active' THEN NULL ELSE COALESCE(?, exit_signal) END,
             ended_at = CASE WHEN ? = 'active' THEN NULL ELSE COALESCE(?, ended_at) END,
             updated_at = ?
         WHERE session_id = ?`,
      )
      .run(
        input.status,
        input.childPid !== undefined ? toNonNegativeInt(input.childPid) : null,
        input.status,
        safeExitCode,
        input.status,
        safeSignal,
        input.status,
        endedAt,
        nowIso,
        safeSessionId,
      );

    return this.getSession(safeSessionId);
  }

  public getSession(sessionId: string): SessionRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? this.mapSessionRow(row) : undefined;
  }

  public listSessions(limit = 100): SessionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT *
         FROM sessions
         ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, updated_at DESC
         LIMIT ?`,
      )
      .all(Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapSessionRow(row));
  }

  public upsertToolsCatalog(
    serverName: string,
    tools: readonly ProfiledToolInput[],
    options: { timestamp?: string; isPartialPage?: boolean } = {},
  ): StoredToolCatalogRecord[] {
    const safeServer = truncateUtf8String(this.redactor.redactString(serverName).value, 256);
    const timestamp = normalizeIsoTimestamp(options.timestamp);
    const isPartialPage = options.isPartialPage === true;

    this.runInTransaction(() => {
      this.ensureServerExists(safeServer, timestamp);

      const seenToolNames = new Set<string>();
      const upsertStmt = this.db.prepare(
        `INSERT INTO tools_catalog (
           server_name, tool_name, description, schema_json,
           estimated_tokens, exact_tokens, tokens_exact, enabled,
           call_count, payload_tokens_total, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)
         ON CONFLICT(server_name, tool_name) DO UPDATE SET
           description = excluded.description,
           schema_json = excluded.schema_json,
           estimated_tokens = excluded.estimated_tokens,
           exact_tokens = excluded.exact_tokens,
           tokens_exact = excluded.tokens_exact,
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      );

      for (const tool of tools) {
        const safeName = truncateUtf8String(this.redactor.redactString(tool.name).value, 256);
        const safeDesc =
          tool.description !== undefined
            ? truncateUtf8String(this.redactor.redactString(tool.description).value, 8_192)
            : null;
        const redactedSchema = this.redactor.redactString(tool.schemaJson).value;
        const safeSchema = serializeBoundedJson(
          (() => {
            try {
              return JSON.parse(redactedSchema) as unknown;
            } catch {
              return redactedSchema;
            }
          })(),
          MAX_STORED_SCHEMA_BYTES,
        );
        seenToolNames.add(safeName);

        upsertStmt.run(
          safeServer,
          safeName,
          safeDesc,
          safeSchema,
          toNonNegativeInt(tool.estimatedTokens),
          toNonNegativeInt(tool.exactTokens),
          tool.tokensExact === false ? 0 : 1,
          tool.enabled ? 1 : 0,
          timestamp,
        );
      }

      if (!isPartialPage) {
        const existingRows = this.db
          .prepare('SELECT tool_name FROM tools_catalog WHERE server_name = ?')
          .all(safeServer) as Array<{ tool_name: string }>;

        const deleteStmt = this.db.prepare(
          'DELETE FROM tools_catalog WHERE server_name = ? AND tool_name = ?',
        );
        for (const row of existingRows) {
          if (!seenToolNames.has(row.tool_name)) {
            deleteStmt.run(safeServer, row.tool_name);
          }
        }
      }

      this.recomputeServerSchemaTotals(safeServer, timestamp);
    });

    return this.listTools(safeServer);
  }

  public syncDisabledToolsFromPolicy(
    policyConfig: PolicyConfig,
    timestamp: string = new Date().toISOString(),
  ): void {
    const safeTimestamp = normalizeIsoTimestamp(timestamp);
    this.runInTransaction(() => {
      const rows = this.db
        .prepare('SELECT server_name, tool_name, enabled FROM tools_catalog')
        .all() as Array<{ server_name: string; tool_name: string; enabled: number }>;

      const touchedServers = new Set<string>();
      const updateStmt = this.db.prepare(
        'UPDATE tools_catalog SET enabled = ?, updated_at = ? WHERE server_name = ? AND tool_name = ?',
      );

      for (const row of rows) {
        const nextEnabled = isToolDisabled(policyConfig, row.server_name, row.tool_name) ? 0 : 1;
        if (nextEnabled !== row.enabled) {
          updateStmt.run(nextEnabled, safeTimestamp, row.server_name, row.tool_name);
          touchedServers.add(row.server_name);
        }
      }

      for (const serverName of touchedServers) {
        this.recomputeServerSchemaTotals(serverName, safeTimestamp);
      }
    });
  }

  public recordRpcEvent(input: RecordRpcEventInput): StoredRpcEventRecord {
    const safeSessionId =
      input.sessionId !== undefined
        ? truncateUtf8String(this.redactor.redactString(input.sessionId).value, 256)
        : null;
    const safeServer = truncateUtf8String(this.redactor.redactString(input.serverName).value, 256);
    const safeRpcId = sanitizeRpcId(input.rpcId, this.redactor);
    const safeMethod =
      input.method !== undefined
        ? truncateUtf8String(this.redactor.redactString(input.method).value, 256)
        : null;
    const safeTool =
      input.toolName !== undefined
        ? truncateUtf8String(this.redactor.redactString(input.toolName).value, 256)
        : null;
    const safePolicyRuleId =
      input.policyDecision?.ruleId !== undefined
        ? truncateUtf8String(this.redactor.redactString(input.policyDecision.ruleId).value, 256)
        : null;
    const safePolicyReason =
      input.policyDecision?.reason !== undefined
        ? truncateUtf8String(this.redactor.redactString(input.policyDecision.reason).value, 2_048)
        : null;
    const safeTimestamp = normalizeIsoTimestamp(input.timestamp);
    const tokensExact = input.tokensExact !== false;

    const payloadRedaction = this.redactor.redactValue(input.payload);
    const mergedHits = sanitizeAndMergeRedactionHits(
      input.redactionHits,
      payloadRedaction.hits,
      this.redactor,
    );
    const totalRedactionCount = mergedHits.reduce((acc, hit) => acc + hit.count, 0);
    const storedPayloadJson = serializeBoundedJson(payloadRedaction.value, this.maxPayloadBytes);
    const encodedRpcId = encodeStoredRpcId(safeRpcId);

    let insertedId = 0;

    this.runInTransaction(() => {
      this.ensureServerExists(safeServer, safeTimestamp);

      const insertResult = this.db
        .prepare(
          `INSERT INTO rpc_events (
             session_id, server_name, direction, rpc_id, method, tool_name,
             latency_ms, estimated_tokens, exact_tokens, tokens_exact, blocked,
             policy_action, policy_source, policy_rule_id, policy_reason,
             redaction_count, payload_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          safeSessionId,
          safeServer,
          input.direction,
          encodedRpcId,
          safeMethod,
          safeTool,
          input.latencyMs !== undefined && Number.isFinite(input.latencyMs)
            ? Math.max(0, Math.round(input.latencyMs))
            : null,
          toNonNegativeInt(input.estimatedTokens),
          toNonNegativeInt(input.exactTokens),
          tokensExact ? 1 : 0,
          input.blocked ? 1 : 0,
          input.policyDecision?.action ?? null,
          input.policyDecision?.source ?? null,
          safePolicyRuleId,
          safePolicyReason,
          totalRedactionCount,
          storedPayloadJson,
          safeTimestamp,
        );

      insertedId = Number(insertResult.lastInsertRowid);

      if (safeSessionId && safeMethod === 'initialize' && input.direction === 'agent_to_server') {
        const clientInfo = extractInitializeClientInfo(payloadRedaction.value);
        if (clientInfo) {
          const safeClientName = truncateUtf8String(
            this.redactor.redactString(clientInfo.name).value,
            128,
          );
          const safeClientVer = clientInfo.version
            ? truncateUtf8String(this.redactor.redactString(clientInfo.version).value, 64)
            : null;
          this.db
            .prepare(
              `UPDATE sessions
               SET client_name = COALESCE(?, client_name),
                   client_version = COALESCE(?, client_version),
                   updated_at = ?
               WHERE session_id = ?`,
            )
            .run(safeClientName, safeClientVer, safeTimestamp, safeSessionId);
        }
      }

      if (mergedHits.length > 0) {
        const hitStmt = this.db.prepare(
          `INSERT INTO redaction_hits (
             rpc_event_id, server_name, tool_name, rule_id, placeholder, hit_count, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const hit of mergedHits) {
          hitStmt.run(
            insertedId,
            safeServer,
            safeTool,
            hit.ruleId,
            hit.placeholder,
            hit.count,
            safeTimestamp,
          );
        }
      }

      const isAgentToolCall =
        input.direction === 'agent_to_server' &&
        (safeMethod === 'tools/call' ||
          safeMethod === 'resources/read' ||
          safeMethod === 'prompts/get');
      const isToolCallTraffic =
        safeMethod === 'tools/call' ||
        safeMethod === 'resources/read' ||
        safeMethod === 'prompts/get' ||
        safeTool !== null;
      const exactTokensVal = toNonNegativeInt(input.exactTokens);
      const callTokensDelta = isToolCallTraffic ? exactTokensVal : 0;
      const safeLatencyVal =
        isToolCallTraffic && input.latencyMs !== undefined && Number.isFinite(input.latencyMs)
          ? Math.max(0, Math.round(input.latencyMs))
          : 0;

      this.db
        .prepare(
          `UPDATE servers
           SET total_call_tokens = total_call_tokens + ?,
               total_calls = total_calls + ?,
               blocked_calls = blocked_calls + ?,
               redacted_secrets_count = redacted_secrets_count + ?,
               last_seen_at = ?
           WHERE server_name = ?`,
        )
        .run(
          callTokensDelta,
          isAgentToolCall ? 1 : 0,
          input.blocked ? 1 : 0,
          totalRedactionCount,
          safeTimestamp,
          safeServer,
        );

      if (safeSessionId) {
        this.db
          .prepare(
            `UPDATE sessions
             SET total_tokens = total_tokens + ?,
                 call_tokens = call_tokens + ?,
                 call_count = call_count + ?,
                 rpc_count = rpc_count + 1,
                 blocked_count = blocked_count + ?,
                 redaction_count = redaction_count + ?,
                 total_latency_ms = total_latency_ms + ?,
                 updated_at = ?
             WHERE session_id = ?`,
          )
          .run(
            exactTokensVal,
            callTokensDelta,
            isAgentToolCall ? 1 : 0,
            input.blocked ? 1 : 0,
            totalRedactionCount,
            safeLatencyVal,
            safeTimestamp,
            safeSessionId,
          );
      }

      if (safeTool && isToolCallTraffic) {
        this.db
          .prepare(
            `UPDATE tools_catalog
             SET call_count = call_count + ?,
                 payload_tokens_total = payload_tokens_total + ?,
                 updated_at = ?
             WHERE server_name = ? AND tool_name = ?`,
          )
          .run(isAgentToolCall ? 1 : 0, callTokensDelta, safeTimestamp, safeServer, safeTool);
      }
    });

    // Only increment after transaction COMMIT succeeds so rollbacks never drift the counter.
    this.eventCount += 1;
    this.pruneIfNeeded();

    return {
      id: insertedId,
      sessionId: safeSessionId,
      serverName: safeServer,
      direction: input.direction,
      rpcId: safeRpcId,
      method: safeMethod,
      toolName: safeTool,
      latencyMs:
        input.latencyMs !== undefined && Number.isFinite(input.latencyMs)
          ? Math.max(0, Math.round(input.latencyMs))
          : null,
      estimatedTokens: toNonNegativeInt(input.estimatedTokens),
      exactTokens: toNonNegativeInt(input.exactTokens),
      tokensExact,
      blocked: input.blocked,
      policyAction: input.policyDecision?.action ?? null,
      policySource: input.policyDecision?.source ?? null,
      policyRuleId: safePolicyRuleId,
      policyReason: safePolicyReason,
      redactionCount: totalRedactionCount,
      redactionHits: mergedHits,
      payload: JSON.parse(storedPayloadJson),
      createdAt: safeTimestamp,
    };
  }

  public listServers(): ServerSummaryRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM servers ORDER BY (active_schema_tokens + total_call_tokens) DESC, server_name ASC',
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapServerRow(row));
  }

  public getServer(serverName: string): ServerSummaryRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM servers WHERE server_name = ?')
      .get(serverName) as Record<string, unknown> | undefined;
    return row ? this.mapServerRow(row) : undefined;
  }

  public getTool(serverName: string, toolName: string): StoredToolCatalogRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM tools_catalog WHERE server_name = ? AND tool_name = ?')
      .get(serverName, toolName) as Record<string, unknown> | undefined;
    return row ? this.mapToolRow(row) : undefined;
  }

  public listUnusedEnabledToolNames(serverName: string): string[] {
    const rows = this.db
      .prepare(
        'SELECT tool_name FROM tools_catalog WHERE server_name = ? AND enabled = 1 AND call_count = 0 ORDER BY tool_name ASC',
      )
      .all(serverName) as Array<{ tool_name: string }>;
    return rows.map((r) => String(r.tool_name));
  }

  public listTools(serverName?: string): StoredToolCatalogRecord[] {
    const rows = serverName
      ? (this.db
          .prepare(
            'SELECT * FROM tools_catalog WHERE server_name = ? ORDER BY exact_tokens DESC, tool_name ASC',
          )
          .all(serverName) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            'SELECT * FROM tools_catalog ORDER BY exact_tokens DESC, server_name ASC, tool_name ASC',
          )
          .all() as Array<Record<string, unknown>>);

    return rows.map((row) => this.mapToolRow(row));
  }

  private mapToolRow(row: Record<string, unknown>): StoredToolCatalogRecord {
    return {
      serverName: String(row.server_name),
      toolName: String(row.tool_name),
      description: row.description === null ? null : String(row.description),
      schemaJson: String(row.schema_json),
      estimatedTokens: Number(row.estimated_tokens),
      exactTokens: Number(row.exact_tokens),
      tokensExact: Number(row.tokens_exact ?? 1) === 1,
      enabled: Number(row.enabled) === 1,
      callCount: Number(row.call_count),
      payloadTokensTotal: Number(row.payload_tokens_total),
      updatedAt: String(row.updated_at),
    };
  }

  public listRpcEvents(
    options: {
      limit?: number;
      beforeId?: number;
      serverName?: string;
    } = {},
  ): StoredRpcEventRecord[] {
    const limit = Math.max(1, Math.min(250, options.limit ?? 100));
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (options.beforeId !== undefined && Number.isFinite(options.beforeId)) {
      clauses.push('id < ?');
      params.push(options.beforeId);
    }
    if (options.serverName) {
      clauses.push('server_name = ?');
      params.push(options.serverName);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM rpc_events ${whereSql} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;

    if (rows.length === 0) {
      return [];
    }

    const eventIds = rows.map((r) => Number(r.id));
    const placeholders = eventIds.map(() => '?').join(', ');
    const hitRows = this.db
      .prepare(
        `SELECT rpc_event_id, rule_id, placeholder, hit_count
         FROM redaction_hits
         WHERE rpc_event_id IN (${placeholders})
         ORDER BY id ASC`,
      )
      .all(...eventIds) as Array<{
      rpc_event_id: number;
      rule_id: string;
      placeholder: string;
      hit_count: number;
    }>;

    const hitsByEvent = new Map<number, RedactionHit[]>();
    for (const hit of hitRows) {
      const list = hitsByEvent.get(hit.rpc_event_id) ?? [];
      list.push({
        ruleId: hit.rule_id,
        placeholder: hit.placeholder,
        count: hit.hit_count,
      });
      hitsByEvent.set(hit.rpc_event_id, list);
    }

    return rows.map((row) => {
      const id = Number(row.id);
      let parsedPayload: unknown = null;
      try {
        parsedPayload = JSON.parse(String(row.payload_json));
      } catch {
        parsedPayload = String(row.payload_json);
      }

      return {
        id,
        sessionId: row.session_id === null ? null : String(row.session_id),
        serverName: String(row.server_name),
        direction: row.direction as 'agent_to_server' | 'server_to_agent',
        rpcId: decodeStoredRpcId(row.rpc_id === null ? null : String(row.rpc_id)),
        method: row.method === null ? null : String(row.method),
        toolName: row.tool_name === null ? null : String(row.tool_name),
        latencyMs: row.latency_ms === null ? null : Number(row.latency_ms),
        estimatedTokens: Number(row.estimated_tokens),
        exactTokens: Number(row.exact_tokens),
        tokensExact: Number(row.tokens_exact ?? 1) === 1,
        blocked: Number(row.blocked) === 1,
        policyAction: (row.policy_action as PolicyAction | null) ?? null,
        policySource: (row.policy_source as PolicyDecisionSource | null) ?? null,
        policyRuleId: row.policy_rule_id === null ? null : String(row.policy_rule_id),
        policyReason: row.policy_reason === null ? null : String(row.policy_reason),
        redactionCount: Number(row.redaction_count),
        redactionHits: hitsByEvent.get(id) ?? [],
        payload: parsedPayload,
        createdAt: String(row.created_at),
      };
    });
  }

  public recordApprovalDecision(input: {
    requestId: string;
    sessionId?: string | null;
    serverName: string;
    toolName: string;
    approved: boolean;
    outcome: 'approved' | 'blocked' | 'timeout' | 'cancelled';
    reason?: string | null;
    ruleId?: string | null;
    createdAt?: string;
  }): ResolvedApprovalRecord {
    const safeRequestId = truncateUtf8String(this.redactor.redactString(input.requestId).value, 256);
    const safeSessionId =
      input.sessionId !== undefined && input.sessionId !== null
        ? truncateUtf8String(this.redactor.redactString(input.sessionId).value, 256)
        : null;
    const safeServer = truncateUtf8String(this.redactor.redactString(input.serverName).value, 256);
    const safeTool = truncateUtf8String(this.redactor.redactString(input.toolName).value, 256);
    const safeReason =
      input.reason !== undefined && input.reason !== null && input.reason.trim()
        ? truncateUtf8String(this.redactor.redactString(input.reason.trim()).value, 1_024)
        : null;
    const safeRuleId =
      input.ruleId !== undefined && input.ruleId !== null && input.ruleId.trim()
        ? truncateUtf8String(this.redactor.redactString(input.ruleId.trim()).value, 256)
        : null;
    const safeCreatedAt = normalizeIsoTimestamp(input.createdAt);

    let insertedId = 0;
    this.runInTransaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO approval_decisions (
             request_id, session_id, server_name, tool_name,
             approved, outcome, reason, rule_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          safeRequestId,
          safeSessionId,
          safeServer,
          safeTool,
          input.approved ? 1 : 0,
          input.outcome,
          safeReason,
          safeRuleId,
          safeCreatedAt,
        );
      insertedId = Number(res.lastInsertRowid);

      const countRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM approval_decisions')
        .get() as { cnt: number };
      const excess = Number(countRow.cnt) - MAX_STORED_APPROVAL_DECISIONS;
      if (excess > 0) {
        this.db
          .prepare(
            'DELETE FROM approval_decisions WHERE id IN (SELECT id FROM approval_decisions ORDER BY id ASC LIMIT ?)',
          )
          .run(excess);
      }
    });

    return {
      id: insertedId,
      requestId: safeRequestId,
      sessionId: safeSessionId,
      serverName: safeServer,
      toolName: safeTool,
      approved: input.approved,
      outcome: input.outcome,
      reason: safeReason,
      ruleId: safeRuleId,
      createdAt: safeCreatedAt,
    };
  }

  public listApprovalDecisions(limit = 50): ResolvedApprovalRecord[] {
    const safeLimit = Math.max(1, Math.min(MAX_STORED_APPROVAL_DECISIONS, limit));
    const rows = this.db
      .prepare('SELECT * FROM approval_decisions ORDER BY id DESC LIMIT ?')
      .all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      requestId: String(row.request_id),
      sessionId: row.session_id === null ? null : String(row.session_id),
      serverName: String(row.server_name),
      toolName: String(row.tool_name),
      approved: Number(row.approved) === 1,
      outcome: row.outcome as ResolvedApprovalRecord['outcome'],
      reason: row.reason === null ? null : String(row.reason),
      ruleId: row.rule_id === null ? null : String(row.rule_id),
      createdAt: String(row.created_at),
    }));
  }

  public getGlobalStats(pendingApprovalsCount = 0): GlobalTelemetryStats {
    const activeSessionsRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM sessions WHERE status = 'active'")
      .get() as { cnt: number };

    const serversAgg = this.db
      .prepare(
        `SELECT
           COUNT(*) AS servers_cnt,
           COALESCE(SUM(active_schema_tokens), 0) AS active_schema,
           COALESCE(SUM(saved_schema_tokens), 0) AS saved_schema,
           COALESCE(SUM(total_call_tokens), 0) AS call_tokens,
           COALESCE(SUM(total_calls), 0) AS total_calls,
           COALESCE(SUM(blocked_calls), 0) AS blocked_cnt,
           COALESCE(SUM(redacted_secrets_count), 0) AS redacted_cnt
         FROM servers`,
      )
      .get() as {
      servers_cnt: number;
      active_schema: number;
      saved_schema: number;
      call_tokens: number;
      total_calls: number;
      blocked_cnt: number;
      redacted_cnt: number;
    };

    return {
      activeSessionsCount: Number(activeSessionsRow.cnt),
      serversCount: Number(serversAgg.servers_cnt),
      activeSchemaTokens: Number(serversAgg.active_schema),
      savedSchemaTokens: Number(serversAgg.saved_schema),
      totalCallTokens: Number(serversAgg.call_tokens),
      totalCallsCount: Number(serversAgg.total_calls),
      totalRpcEvents: this.eventCount,
      blockedCallsCount: Number(serversAgg.blocked_cnt),
      redactedSecretsCount: Number(serversAgg.redacted_cnt),
      pendingApprovalsCount,
    };
  }

  public getStoredEventCount(): number {
    return this.eventCount;
  }

  public getTotalDiskBytes(): number {
    const pageCountRow = this.db.prepare('PRAGMA page_count;').get() as { page_count: number };
    const freeCountRow = this.db.prepare('PRAGMA freelist_count;').get() as {
      freelist_count: number;
    };
    const pageSizeRow = this.db.prepare('PRAGMA page_size;').get() as { page_size: number };
    const usedBytes =
      Math.max(0, Number(pageCountRow.page_count) - Number(freeCountRow.freelist_count)) *
      Number(pageSizeRow.page_size);
    return usedBytes + this.getWalFileBytes();
  }

  private initializeDatabase(): void {
    const tableCheck = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name = 'rpc_events'",
      )
      .get() as { cnt: number };

    if (Number(tableCheck.cnt) === 0) {
      this.db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    }

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 3000;
      PRAGMA user_version = ${SCHEMA_USER_VERSION};

      CREATE TABLE IF NOT EXISTS servers (
        server_name TEXT PRIMARY KEY,
        active_tools_count INTEGER NOT NULL DEFAULT 0,
        total_tools_count INTEGER NOT NULL DEFAULT 0,
        active_schema_tokens INTEGER NOT NULL DEFAULT 0,
        saved_schema_tokens INTEGER NOT NULL DEFAULT 0,
        total_call_tokens INTEGER NOT NULL DEFAULT 0,
        total_calls INTEGER NOT NULL DEFAULT 0,
        blocked_calls INTEGER NOT NULL DEFAULT 0,
        redacted_secrets_count INTEGER NOT NULL DEFAULT 0,
        first_seen_at TEXT,
        last_seen_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        server_name TEXT NOT NULL,
        proxy_pid INTEGER NOT NULL,
        parent_pid INTEGER,
        child_pid INTEGER,
        client_name TEXT,
        client_version TEXT,
        command TEXT NOT NULL,
        args_json TEXT NOT NULL,
        cwd TEXT,
        status TEXT NOT NULL,
        exit_code INTEGER,
        exit_signal TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        updated_at TEXT NOT NULL,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        call_tokens INTEGER NOT NULL DEFAULT 0,
        call_count INTEGER NOT NULL DEFAULT 0,
        rpc_count INTEGER NOT NULL DEFAULT 0,
        blocked_count INTEGER NOT NULL DEFAULT 0,
        redaction_count INTEGER NOT NULL DEFAULT 0,
        total_latency_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS tools_catalog (
        server_name TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        description TEXT,
        schema_json TEXT NOT NULL,
        estimated_tokens INTEGER NOT NULL,
        exact_tokens INTEGER NOT NULL,
        tokens_exact INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        call_count INTEGER NOT NULL DEFAULT 0,
        payload_tokens_total INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (server_name, tool_name)
      );

      CREATE TABLE IF NOT EXISTS rpc_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        server_name TEXT NOT NULL,
        direction TEXT NOT NULL,
        rpc_id TEXT,
        method TEXT,
        tool_name TEXT,
        latency_ms INTEGER,
        estimated_tokens INTEGER NOT NULL,
        exact_tokens INTEGER NOT NULL,
        tokens_exact INTEGER NOT NULL DEFAULT 1,
        blocked INTEGER NOT NULL DEFAULT 0,
        policy_action TEXT,
        policy_source TEXT,
        policy_rule_id TEXT,
        policy_reason TEXT,
        redaction_count INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS redaction_hits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rpc_event_id INTEGER NOT NULL REFERENCES rpc_events(id) ON DELETE CASCADE,
        server_name TEXT NOT NULL,
        tool_name TEXT,
        rule_id TEXT NOT NULL,
        placeholder TEXT NOT NULL,
        hit_count INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approval_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL,
        session_id TEXT,
        server_name TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        approved INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        reason TEXT,
        rule_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_rpc_events_server_id ON rpc_events(server_name, id DESC);
      CREATE INDEX IF NOT EXISTS idx_rpc_events_session_id ON rpc_events(session_id);
      CREATE INDEX IF NOT EXISTS idx_redaction_hits_event ON redaction_hits(rpc_event_id);
    `);

    const serverColumns = new Set(
      (
        this.db.prepare('PRAGMA table_info(servers);').all() as Array<{ name: string }>
      ).map((col) => col.name),
    );
    if (!serverColumns.has('first_seen_at')) {
      this.db.exec('ALTER TABLE servers ADD COLUMN first_seen_at TEXT;');
      this.db.exec('UPDATE servers SET first_seen_at = last_seen_at WHERE first_seen_at IS NULL;');
    }

    const sessionColumns = new Set(
      (
        this.db.prepare('PRAGMA table_info(sessions);').all() as Array<{ name: string }>
      ).map((col) => col.name),
    );
    if (!sessionColumns.has('parent_pid')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN parent_pid INTEGER;');
    }
    if (!sessionColumns.has('client_name')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN client_name TEXT;');
    }
    if (!sessionColumns.has('client_version')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN client_version TEXT;');
    }
    const missingCounters = [
      'total_tokens',
      'call_tokens',
      'call_count',
      'rpc_count',
      'blocked_count',
      'redaction_count',
      'total_latency_ms',
    ].filter((counterCol) => !sessionColumns.has(counterCol));
    if (missingCounters.length > 0) {
      // Together, because once the columns exist a backfill lost to a crash would never run again.
      this.runInTransaction(() => {
        for (const counterCol of missingCounters) {
          this.db.exec(`ALTER TABLE sessions ADD COLUMN ${counterCol} INTEGER NOT NULL DEFAULT 0;`);
        }
        this.backfillSessionCountersFromEvents();
      });
    }

    this.backfillSessionClientInfoFromInitEvents();

    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM rpc_events').get() as {
      cnt: number;
    };
    this.eventCount = Number(countRow.cnt);
    this.pruneIfNeeded();
  }

  private backfillSessionClientInfoFromInitEvents(): void {
    const missing = this.db
      .prepare('SELECT session_id FROM sessions WHERE client_name IS NULL LIMIT 500')
      .all() as Array<{ session_id: string }>;
    if (missing.length === 0) {
      return;
    }

    const findInitStmt = this.db.prepare(
      `SELECT payload_json
       FROM rpc_events
       WHERE session_id = ? AND method = 'initialize' AND direction = 'agent_to_server'
       ORDER BY id DESC
       LIMIT 1`,
    );
    const updateStmt = this.db.prepare(
      'UPDATE sessions SET client_name = ?, client_version = ? WHERE session_id = ?',
    );

    this.runInTransaction(() => {
      for (const row of missing) {
        const initEvent = findInitStmt.get(row.session_id) as { payload_json: string } | undefined;
        if (!initEvent) {
          continue;
        }
        try {
          const parsed: unknown = JSON.parse(initEvent.payload_json);
          const info = extractInitializeClientInfo(parsed);
          if (info) {
            const safeName = truncateUtf8String(this.redactor.redactString(info.name).value, 128);
            const safeVer = info.version
              ? truncateUtf8String(this.redactor.redactString(info.version).value, 64)
              : null;
            updateStmt.run(safeName, safeVer, row.session_id);
          }
        } catch {
          // Ignore unparseable historical payload.
        }
      }
    });
  }

  private backfillSessionCountersFromEvents(): void {
    this.db.exec(`
      UPDATE sessions
      SET
        total_tokens = COALESCE((SELECT SUM(exact_tokens) FROM rpc_events r WHERE r.session_id = sessions.session_id), 0),
        call_tokens = COALESCE((SELECT SUM(CASE WHEN r.method IN ('tools/call', 'resources/read', 'prompts/get') OR r.tool_name IS NOT NULL THEN r.exact_tokens ELSE 0 END) FROM rpc_events r WHERE r.session_id = sessions.session_id), 0),
        call_count = COALESCE((SELECT SUM(CASE WHEN r.direction = 'agent_to_server' AND r.method IN ('tools/call', 'resources/read', 'prompts/get') THEN 1 ELSE 0 END) FROM rpc_events r WHERE r.session_id = sessions.session_id), 0),
        rpc_count = COALESCE((SELECT COUNT(*) FROM rpc_events r WHERE r.session_id = sessions.session_id), 0),
        blocked_count = COALESCE((SELECT SUM(blocked) FROM rpc_events r WHERE r.session_id = sessions.session_id), 0),
        redaction_count = COALESCE((SELECT SUM(redaction_count) FROM rpc_events r WHERE r.session_id = sessions.session_id), 0),
        total_latency_ms = COALESCE((SELECT SUM(CASE WHEN r.method IN ('tools/call', 'resources/read', 'prompts/get') OR r.tool_name IS NOT NULL THEN r.latency_ms ELSE 0 END) FROM rpc_events r WHERE r.session_id = sessions.session_id), 0)
    `);
  }

  private ensureServerExists(serverName: string, timestamp: string): void {
    this.db
      .prepare(
        `INSERT INTO servers (server_name, first_seen_at, last_seen_at)
         VALUES (?, ?, ?)
         ON CONFLICT(server_name) DO UPDATE SET
           first_seen_at = COALESCE(servers.first_seen_at, excluded.first_seen_at),
           last_seen_at = excluded.last_seen_at`,
      )
      .run(serverName, timestamp, timestamp);
  }

  private recomputeServerSchemaTotals(serverName: string, timestamp: string): void {
    const agg = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_cnt,
           COALESCE(SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END), 0) AS active_cnt,
           COALESCE(SUM(CASE WHEN enabled = 1 THEN exact_tokens ELSE 0 END), 0) AS active_tokens,
           COALESCE(SUM(CASE WHEN enabled = 0 THEN exact_tokens ELSE 0 END), 0) AS saved_tokens
         FROM tools_catalog
         WHERE server_name = ?`,
      )
      .get(serverName) as {
      total_cnt: number;
      active_cnt: number;
      active_tokens: number;
      saved_tokens: number;
    };

    this.db
      .prepare(
        `UPDATE servers
         SET total_tools_count = ?,
             active_tools_count = ?,
             active_schema_tokens = ?,
             saved_schema_tokens = ?,
             last_seen_at = ?
         WHERE server_name = ?`,
      )
      .run(
        Number(agg.total_cnt),
        Number(agg.active_cnt),
        Number(agg.active_tokens),
        Number(agg.saved_tokens),
        timestamp,
        serverName,
      );
  }

  private pruneInactiveSessionsIfNeeded(): void {
    const totalRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM sessions').get() as {
      cnt: number;
    };
    const excess = Number(totalRow.cnt) - MAX_STORED_SESSIONS;
    if (excess > 0) {
      this.db
        .prepare(
          `DELETE FROM sessions
           WHERE session_id IN (
             SELECT session_id FROM sessions
             WHERE status != 'active'
             ORDER BY updated_at ASC
             LIMIT ?
           )`,
        )
        .run(excess);
    }
  }

  private pruneIfNeeded(): void {
    let deletedAny = false;

    if (this.eventCount > this.maxEvents) {
      const excess = this.eventCount - this.maxEvents;
      const batchDelete = Math.max(excess, Math.ceil(this.maxEvents * 0.05));
      const deleted = this.deleteOldestEvents(batchDelete);
      if (deleted > 0) {
        deletedAny = true;
      }
    }

    const eventPayloadBudget = Math.floor(this.maxBytes * 0.85);
    if (this.getTotalDiskBytes() > this.maxBytes && this.eventCount > 1) {
      const payloadBytesRow = this.db
        .prepare('SELECT COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) AS bytes FROM rpc_events')
        .get() as { bytes: number };
      let currentEventBytes = Number(payloadBytesRow.bytes);
      let safetyIterations = 0;

      while (
        this.eventCount > 1 &&
        currentEventBytes > eventPayloadBudget &&
        safetyIterations < 16
      ) {
        const dropCount = Math.max(1, Math.ceil(this.eventCount * 0.2));
        const deleted = this.deleteOldestEvents(dropCount);
        if (deleted === 0) {
          break;
        }
        deletedAny = true;
        safetyIterations += 1;
        const nextRow = this.db
          .prepare(
            'SELECT COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) AS bytes FROM rpc_events',
          )
          .get() as { bytes: number };
        currentEventBytes = Number(nextRow.bytes);
      }
    }

    if (deletedAny) {
      try {
        this.db.exec('PRAGMA incremental_vacuum;');
      } catch {
        // Best-effort incremental vacuum.
      }
    }

    if (this.getWalFileBytes() > Math.floor(this.maxBytes * 0.5)) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
      } catch {
        // Best-effort WAL checkpoint.
      }
    }
  }

  private getWalFileBytes(): number {
    try {
      return statSync(`${this.dbPath}-wal`).size;
    } catch {
      return 0;
    }
  }

  private deleteOldestEvents(count: number): number {
    if (count <= 0 || this.eventCount === 0) {
      return 0;
    }
    const res = this.db
      .prepare('DELETE FROM rpc_events WHERE id IN (SELECT id FROM rpc_events ORDER BY id ASC LIMIT ?)')
      .run(count);
    const removed = Number(res.changes);
    this.eventCount = Math.max(0, this.eventCount - removed);
    return removed;
  }

  private runInTransaction(work: () => void): void {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      work();
      this.db.exec('COMMIT;');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  }

  private mapSessionRow(row: Record<string, unknown>): SessionRecord {
    let args: string[] = [];
    try {
      const parsed: unknown = JSON.parse(String(row.args_json));
      if (Array.isArray(parsed)) {
        args = parsed.filter((item): item is string => typeof item === 'string');
      }
    } catch {
      args = [];
    }

    return {
      sessionId: String(row.session_id),
      serverName: String(row.server_name),
      proxyPid: Number(row.proxy_pid),
      parentPid:
        row.parent_pid === null || row.parent_pid === undefined ? null : Number(row.parent_pid),
      childPid: row.child_pid === null ? null : Number(row.child_pid),
      clientName:
        row.client_name === null || row.client_name === undefined ? null : String(row.client_name),
      clientVersion:
        row.client_version === null || row.client_version === undefined
          ? null
          : String(row.client_version),
      command: String(row.command),
      args,
      cwd: row.cwd === null ? null : String(row.cwd),
      status: row.status as SessionLifecycleStatus,
      exitCode: row.exit_code === null ? null : Number(row.exit_code),
      exitSignal: row.exit_signal === null ? null : String(row.exit_signal),
      startedAt: String(row.started_at),
      endedAt: row.ended_at === null ? null : String(row.ended_at),
      updatedAt: String(row.updated_at),
      totalTokens: toNonNegativeInt(row.total_tokens),
      callTokens: toNonNegativeInt(row.call_tokens),
      callCount: toNonNegativeInt(row.call_count),
      rpcCount: toNonNegativeInt(row.rpc_count),
      blockedCount: toNonNegativeInt(row.blocked_count),
      redactionCount: toNonNegativeInt(row.redaction_count),
      totalLatencyMs: toNonNegativeInt(row.total_latency_ms),
    };
  }

  private mapServerRow(row: Record<string, unknown>): ServerSummaryRecord {
    return {
      serverName: String(row.server_name),
      activeToolsCount: Number(row.active_tools_count),
      totalToolsCount: Number(row.total_tools_count),
      activeSchemaTokens: Number(row.active_schema_tokens),
      savedSchemaTokens: Number(row.saved_schema_tokens),
      totalCallTokens: Number(row.total_call_tokens),
      totalCalls: Number(row.total_calls),
      blockedCalls: Number(row.blocked_calls),
      redactedSecretsCount: Number(row.redacted_secrets_count),
      firstSeenAt:
        row.first_seen_at === null || row.first_seen_at === undefined
          ? String(row.last_seen_at)
          : String(row.first_seen_at),
      lastSeenAt: String(row.last_seen_at),
    };
  }
}
