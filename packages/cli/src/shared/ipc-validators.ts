import { validatePolicyConfigInput } from '../engines/policy-store.js';
import type {
  ApprovalRequest,
  ProxyTelemetryEvent,
  ToolCatalogEntry,
} from '../proxy/stdio-proxy.js';
import type {
  DaemonToProxyMessage,
  ProxyToDaemonMessage,
} from './ipc-protocol.js';
import type { JsonRpcId, PolicyDecision, RedactionHit } from './protocol.js';

const MAX_ID_LENGTH = 256;
const MAX_SHORT_STRING = 2_048;
const MAX_ARGS_COUNT = 256;
const MAX_TOOLS_COUNT = 2_048;

function isObjectRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isBoundedString(val: unknown, maxBytes: number, allowEmpty = false): val is string {
  if (typeof val !== 'string') {
    return false;
  }
  if (!allowEmpty && val.trim().length === 0) {
    return false;
  }
  return Buffer.byteLength(val, 'utf8') <= maxBytes;
}

function isPositiveInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val > 0;
}

function isNonNegativeNumber(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

function parseRedactionHits(raw: unknown): RedactionHit[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const hits: RedactionHit[] = [];
  for (const item of raw) {
    if (
      isObjectRecord(item) &&
      isBoundedString(item.ruleId, 128) &&
      isBoundedString(item.placeholder, 128) &&
      isPositiveInt(item.count)
    ) {
      hits.push({
        ruleId: item.ruleId,
        placeholder: item.placeholder,
        count: item.count,
      });
    }
  }
  return hits;
}

function parsePolicyDecision(raw: unknown): PolicyDecision | undefined {
  if (!isObjectRecord(raw)) {
    return undefined;
  }
  const action = raw.action;
  const source = raw.source;
  if (
    (action !== 'allow' && action !== 'ask' && action !== 'deny') ||
    (source !== 'disabled_tool' &&
      source !== 'user_rule' &&
      source !== 'builtin_self_protection' &&
      source !== 'builtin_heuristic' &&
      source !== 'default_allow') ||
    !isBoundedString(raw.reason, MAX_SHORT_STRING, true)
  ) {
    return undefined;
  }
  return {
    action,
    source,
    ruleId: isBoundedString(raw.ruleId, MAX_ID_LENGTH) ? raw.ruleId : undefined,
    reason: raw.reason,
  };
}

function parseTelemetryEvent(raw: unknown): ProxyTelemetryEvent | undefined {
  if (!isObjectRecord(raw)) {
    return undefined;
  }

  if (raw.type === 'tools_catalog') {
    if (
      !isBoundedString(raw.serverName, MAX_ID_LENGTH) ||
      !Array.isArray(raw.tools) ||
      raw.tools.length > MAX_TOOLS_COUNT ||
      !isBoundedString(raw.timestamp, 64)
    ) {
      return undefined;
    }

    const tools: ToolCatalogEntry[] = [];
    for (const item of raw.tools) {
      if (
        !isObjectRecord(item) ||
        !isBoundedString(item.name, MAX_ID_LENGTH) ||
        typeof item.schemaJson !== 'string' ||
        typeof item.enabled !== 'boolean'
      ) {
        return undefined;
      }
      tools.push({
        name: item.name.trim(),
        description: typeof item.description === 'string' ? item.description : undefined,
        schemaJson: item.schemaJson,
        estimatedTokens: isNonNegativeNumber(item.estimatedTokens) ? item.estimatedTokens : 0,
        enabled: item.enabled,
      });
    }

    return {
      type: 'tools_catalog',
      serverName: raw.serverName.trim(),
      tools,
      totalEstimatedTokens: isNonNegativeNumber(raw.totalEstimatedTokens)
        ? raw.totalEstimatedTokens
        : 0,
      isPartialPage: raw.isPartialPage === true,
      timestamp: raw.timestamp,
    };
  }

  if (raw.type === 'rpc_event') {
    if (
      (raw.direction !== 'agent_to_server' && raw.direction !== 'server_to_agent') ||
      !isBoundedString(raw.serverName, MAX_ID_LENGTH) ||
      typeof raw.blocked !== 'boolean' ||
      !isBoundedString(raw.timestamp, 64)
    ) {
      return undefined;
    }

    let rpcId: JsonRpcId | undefined;
    if (
      raw.rpcId === null ||
      (typeof raw.rpcId === 'number' && Number.isFinite(raw.rpcId)) ||
      (typeof raw.rpcId === 'string' && raw.rpcId.length <= MAX_SHORT_STRING)
    ) {
      rpcId = raw.rpcId;
    }

    return {
      type: 'rpc_event',
      direction: raw.direction,
      serverName: raw.serverName.trim(),
      rpcId,
      method: isBoundedString(raw.method, MAX_ID_LENGTH) ? raw.method.trim() : undefined,
      toolName: isBoundedString(raw.toolName, MAX_ID_LENGTH) ? raw.toolName.trim() : undefined,
      latencyMs: isNonNegativeNumber(raw.latencyMs) ? raw.latencyMs : undefined,
      estimatedTokens: isNonNegativeNumber(raw.estimatedTokens) ? raw.estimatedTokens : 0,
      redactionHits: parseRedactionHits(raw.redactionHits),
      blocked: raw.blocked,
      policyDecision: parsePolicyDecision(raw.policyDecision),
      payload: raw.payload,
      timestamp: raw.timestamp,
    };
  }

  return undefined;
}

function parseApprovalRequest(raw: unknown): ApprovalRequest | undefined {
  if (!isObjectRecord(raw)) {
    return undefined;
  }
  if (
    !isBoundedString(raw.requestId, MAX_ID_LENGTH) ||
    !isBoundedString(raw.serverName, MAX_ID_LENGTH) ||
    !isBoundedString(raw.toolName, MAX_ID_LENGTH) ||
    !isBoundedString(raw.reason, MAX_SHORT_STRING, true) ||
    !isPositiveInt(raw.timeoutMs)
  ) {
    return undefined;
  }
  return {
    requestId: raw.requestId.trim(),
    serverName: raw.serverName.trim(),
    toolName: raw.toolName.trim(),
    redactedArguments: raw.redactedArguments,
    reason: raw.reason,
    ruleId: isBoundedString(raw.ruleId, MAX_ID_LENGTH) ? raw.ruleId.trim() : undefined,
    timeoutMs: raw.timeoutMs,
  };
}

export function parseProxyToDaemonMessage(raw: unknown): ProxyToDaemonMessage | undefined {
  if (!isObjectRecord(raw) || typeof raw.type !== 'string') {
    return undefined;
  }

  if (raw.type === 'proxy_hello') {
    if (
      !isBoundedString(raw.sessionId, MAX_ID_LENGTH) ||
      !isBoundedString(raw.serverName, MAX_ID_LENGTH) ||
      !isPositiveInt(raw.proxyPid) ||
      !isBoundedString(raw.command, MAX_SHORT_STRING) ||
      !Array.isArray(raw.commandArgs) ||
      raw.commandArgs.length > MAX_ARGS_COUNT ||
      !raw.commandArgs.every((arg) => typeof arg === 'string' && arg.length <= 8_192) ||
      !isBoundedString(raw.startedAt, 64)
    ) {
      return undefined;
    }

    return {
      type: 'proxy_hello',
      protocolVersion: typeof raw.protocolVersion === 'number' ? raw.protocolVersion : undefined,
      sessionId: raw.sessionId.trim(),
      serverName: raw.serverName.trim(),
      proxyPid: raw.proxyPid,
      parentPid: isPositiveInt(raw.parentPid) ? raw.parentPid : undefined,
      childPid: isPositiveInt(raw.childPid) ? raw.childPid : undefined,
      command: raw.command,
      commandArgs: raw.commandArgs as string[],
      cwd: isBoundedString(raw.cwd, MAX_SHORT_STRING) ? raw.cwd : undefined,
      startedAt: raw.startedAt,
    };
  }

  if (raw.type === 'proxy_child_status') {
    if (
      !isBoundedString(raw.sessionId, MAX_ID_LENGTH) ||
      (raw.status !== 'active' && raw.status !== 'exited') ||
      !isBoundedString(raw.timestamp, 64)
    ) {
      return undefined;
    }
    return {
      type: 'proxy_child_status',
      sessionId: raw.sessionId.trim(),
      childPid: isPositiveInt(raw.childPid) ? raw.childPid : undefined,
      status: raw.status,
      exitCode:
        raw.exitCode === null || (typeof raw.exitCode === 'number' && Number.isInteger(raw.exitCode))
          ? raw.exitCode
          : undefined,
      exitSignal:
        raw.exitSignal === null || isBoundedString(raw.exitSignal, 32)
          ? (raw.exitSignal as string | null)
          : undefined,
      timestamp: raw.timestamp,
    };
  }

  if (raw.type === 'proxy_telemetry') {
    if (!isBoundedString(raw.sessionId, MAX_ID_LENGTH)) {
      return undefined;
    }
    const event = parseTelemetryEvent(raw.event);
    if (!event) {
      return undefined;
    }
    return {
      type: 'proxy_telemetry',
      sessionId: raw.sessionId.trim(),
      event,
    };
  }

  if (raw.type === 'proxy_approval_request') {
    if (!isBoundedString(raw.sessionId, MAX_ID_LENGTH)) {
      return undefined;
    }
    const request = parseApprovalRequest(raw.request);
    if (!request) {
      return undefined;
    }
    return {
      type: 'proxy_approval_request',
      sessionId: raw.sessionId.trim(),
      request,
    };
  }

  if (raw.type === 'proxy_approval_cancel') {
    if (
      !isBoundedString(raw.sessionId, MAX_ID_LENGTH) ||
      !isBoundedString(raw.requestId, MAX_ID_LENGTH)
    ) {
      return undefined;
    }
    return {
      type: 'proxy_approval_cancel',
      sessionId: raw.sessionId.trim(),
      requestId: raw.requestId.trim(),
      reason: isBoundedString(raw.reason, MAX_SHORT_STRING, true) ? raw.reason : undefined,
    };
  }

  return undefined;
}

export function parseDaemonToProxyMessage(raw: unknown): DaemonToProxyMessage | undefined {
  if (!isObjectRecord(raw) || typeof raw.type !== 'string') {
    return undefined;
  }

  if (raw.type === 'daemon_welcome') {
    if (!isPositiveInt(raw.daemonPid) || !isBoundedString(raw.version, 64)) {
      return undefined;
    }
    const validated = validatePolicyConfigInput(raw.policyConfig);
    if (!validated.ok) {
      return undefined;
    }
    return {
      type: 'daemon_welcome',
      protocolVersion: typeof raw.protocolVersion === 'number' ? raw.protocolVersion : 1,
      daemonPid: raw.daemonPid,
      version: raw.version,
      policyConfig: validated.config,
    };
  }

  if (raw.type === 'policy_updated') {
    const validated = validatePolicyConfigInput(raw.policyConfig);
    if (!validated.ok) {
      return undefined;
    }
    return {
      type: 'policy_updated',
      policyConfig: validated.config,
    };
  }

  if (raw.type === 'approval_resolved') {
    if (!isBoundedString(raw.requestId, MAX_ID_LENGTH) || typeof raw.approved !== 'boolean') {
      return undefined;
    }
    return {
      type: 'approval_resolved',
      requestId: raw.requestId,
      approved: raw.approved,
      reason: isBoundedString(raw.reason, MAX_SHORT_STRING, true) ? raw.reason : undefined,
    };
  }

  if (raw.type === 'kill_session') {
    if (!isBoundedString(raw.sessionId, MAX_ID_LENGTH)) {
      return undefined;
    }
    return {
      type: 'kill_session',
      sessionId: raw.sessionId,
      reason: isBoundedString(raw.reason, MAX_SHORT_STRING, true) ? raw.reason : undefined,
    };
  }

  return undefined;
}
