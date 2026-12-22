import type {
  RedactionHit,
  ResolvedApprovalRecord,
  ServerSummaryRecord,
  SessionRecord,
  StoredRpcEventRecord,
} from '../types/studio';
import { escapeVisualSpoofingText } from './text-format';

export interface GroupedAgentSession {
  groupId: string;
  agentLabel: string;
  clientVersion: string | null;
  parentPid: number | null;
  cwd: string | null;
  status: 'active' | 'ended';
  startedAtMs: number;
  endedAtMs: number | null;
  startedAtIso: string;
  serverNames: string[];
  sessions: SessionRecord[];
  sessionIds: Set<string>;
  callTokens: number;
  callCount: number;
  blockedCount: number;
  redactionCount: number;
  totalLatencyMs: number;
}

export function normalizeAgentClientName(rawClientName?: string | null): string {
  const clean = (rawClientName ?? '').trim();
  if (!clean) {
    return 'MCP Client';
  }
  const lower = clean.toLowerCase();
  if (lower.startsWith('local-agent-mode')) {
    return 'Claude Desktop · Code';
  }
  if (
    lower === 'claude-ai' ||
    lower.includes('claude-desktop') ||
    lower.includes('claude desktop')
  ) {
    return 'Claude Desktop';
  }
  if (lower === 'claude-code' || lower === 'claude code') {
    return 'Claude Code';
  }
  if (lower.includes('codex')) {
    return 'OpenAI Codex';
  }
  if (
    lower.includes('antigravity') ||
    lower === 'agy' ||
    lower.startsWith('agy-') ||
    lower.startsWith('agy_')
  ) {
    return 'Antigravity';
  }
  if (lower.includes('cursor')) {
    return 'Cursor';
  }
  return escapeVisualSpoofingText(clean);
}

export function groupAgentSessions(
  sessions: readonly SessionRecord[],
  _servers: readonly ServerSummaryRecord[],
  events: readonly StoredRpcEventRecord[],
): GroupedAgentSession[] {
  if (sessions.length === 0) {
    return [];
  }

  const initClientBySession = new Map<string, { name: string; version?: string }>();
  const eventCallsBySession = new Map<string, number>();

  for (const evt of events) {
    if (!evt.sessionId) {
      continue;
    }
    if (
      evt.direction === 'agent_to_server' &&
      (evt.method === 'tools/call' ||
        evt.method === 'resources/read' ||
        evt.method === 'prompts/get')
    ) {
      eventCallsBySession.set(evt.sessionId, (eventCallsBySession.get(evt.sessionId) ?? 0) + 1);
    }
    if (
      evt.method === 'initialize' &&
      evt.direction === 'agent_to_server' &&
      !initClientBySession.has(evt.sessionId)
    ) {
      const payload = evt.payload as Record<string, unknown> | null;
      const params =
        payload && typeof payload === 'object'
          ? (payload.params as Record<string, unknown> | undefined)
          : undefined;
      const clientInfo =
        params && typeof params === 'object'
          ? (params.clientInfo as Record<string, unknown> | undefined)
          : undefined;
      if (clientInfo && typeof clientInfo.name === 'string' && clientInfo.name.trim()) {
        initClientBySession.set(evt.sessionId, {
          name: clientInfo.name.trim(),
          version:
            typeof clientInfo.version === 'string' ? clientInfo.version.trim() : undefined,
        });
      }
    }
  }

  const buckets = new Map<string, SessionRecord[]>();
  for (const sess of sessions) {
    const fb = initClientBySession.get(sess.sessionId);
    const rawClient = sess.clientName ?? fb?.name ?? null;
    const normalizedLabel = normalizeAgentClientName(rawClient);
    const isLive = sess.status === 'active';
    const startMs = Number.isFinite(Date.parse(sess.startedAt)) ? Date.parse(sess.startedAt) : 0;

    let groupKey: string;
    if (rawClient && rawClient.toLowerCase().startsWith('local-agent-mode')) {
      const bucketWindow = isLive ? 'live' : String(Math.floor(startMs / 30_000));
      groupKey = `family:claude-desktop-code:${sess.cwd ?? ''}:${bucketWindow}`;
    } else if (sess.parentPid && sess.parentPid > 1) {
      groupKey = `ppid:${sess.parentPid}`;
    } else if (rawClient) {
      const timeBucket = isLive ? 'live' : String(Math.floor(startMs / 20_000));
      groupKey = `client:${normalizedLabel}:${sess.cwd ?? ''}:${timeBucket}`;
    } else {
      const bootWindow = Math.floor(startMs / 10_000);
      groupKey = `boot:${isLive ? 'live' : 'ended'}:${sess.cwd ?? ''}:${bootWindow}`;
    }

    const list = buckets.get(groupKey);
    if (list) {
      list.push(sess);
    } else {
      buckets.set(groupKey, [sess]);
    }
  }

  const grouped: GroupedAgentSession[] = [];
  for (const [groupId, memberSessions] of buckets.entries()) {
    let earliestStartMs = Number.POSITIVE_INFINITY;
    let earliestIso = memberSessions[0]!.startedAt;
    let latestEndMs = 0;
    let anyActive = false;
    let callTokens = 0;
    let callCount = 0;
    let blockedCount = 0;
    let redactionCount = 0;
    let totalLatencyMs = 0;
    let resolvedClientName: string | null = null;
    let resolvedClientVersion: string | null = null;
    let resolvedParentPid: number | null = null;
    let resolvedCwd: string | null = null;

    const uniqueServers = new Set<string>();
    const sessionIds = new Set<string>();

    for (const s of memberSessions) {
      sessionIds.add(s.sessionId);
      uniqueServers.add(s.serverName);

      const sStart = Date.parse(s.startedAt);
      if (Number.isFinite(sStart) && sStart < earliestStartMs) {
        earliestStartMs = sStart;
        earliestIso = s.startedAt;
      }
      if (s.status === 'active') {
        anyActive = true;
      } else {
        const sEnd = Date.parse(s.endedAt ?? s.updatedAt);
        if (Number.isFinite(sEnd) && sEnd > latestEndMs) {
          latestEndMs = sEnd;
        }
      }

      if (!resolvedClientName) {
        const fb = initClientBySession.get(s.sessionId);
        resolvedClientName = s.clientName ?? fb?.name ?? null;
        resolvedClientVersion = s.clientVersion ?? fb?.version ?? null;
      }
      if (!resolvedParentPid && s.parentPid && s.parentPid > 1) {
        resolvedParentPid = s.parentPid;
      }
      if (!resolvedCwd && s.cwd && s.cwd !== '/') {
        resolvedCwd = s.cwd;
      }

      callTokens += s.callTokens ?? 0;
      callCount += Math.max(s.callCount ?? 0, eventCallsBySession.get(s.sessionId) ?? 0);
      blockedCount += s.blockedCount ?? 0;
      redactionCount += s.redactionCount ?? 0;
      totalLatencyMs += s.totalLatencyMs ?? 0;
    }

    grouped.push({
      groupId,
      agentLabel: normalizeAgentClientName(resolvedClientName),
      clientVersion: resolvedClientVersion
        ? escapeVisualSpoofingText(resolvedClientVersion)
        : null,
      parentPid: resolvedParentPid,
      cwd: resolvedCwd ? escapeVisualSpoofingText(resolvedCwd) : null,
      status: anyActive ? 'active' : 'ended',
      startedAtMs: Number.isFinite(earliestStartMs) ? earliestStartMs : Date.now(),
      endedAtMs: anyActive ? null : latestEndMs > 0 ? latestEndMs : Date.now(),
      startedAtIso: earliestIso,
      serverNames: Array.from(uniqueServers).sort((a, b) => a.localeCompare(b)),
      sessions: memberSessions,
      sessionIds,
      callTokens,
      callCount,
      blockedCount,
      redactionCount,
      totalLatencyMs,
    });
  }

  grouped.sort((a, b) => {
    if (a.status !== b.status) {
      return a.status === 'active' ? -1 : 1;
    }
    return b.startedAtMs - a.startedAtMs;
  });

  return grouped;
}

export interface UnifiedProtectionAction {
  key: string;
  timestampIso: string;
  timestampMs: number;
  serverName: string;
  toolName: string;
  status: 'blocked' | 'secret_hidden' | 'approved' | 'allowed';
  headline: string;
  detail: string | null;
  tokens: number;
  latencyMs: number | null;
  redactionCount: number;
  redactionHits: RedactionHit[];
  requestPayload: unknown;
  responsePayload: unknown;
}

/** Anything ctx-visor or the user acted on, as opposed to calls that simply went through. */
export function isProtectionEvent(action: UnifiedProtectionAction): boolean {
  return action.status !== 'allowed';
}

const DECISION_MATCH_WINDOW_MS = 3_000;

function cleanSecretLabels(hits: readonly RedactionHit[]): string {
  const labels = Array.from(
    new Set(
      hits.map((h) => h.placeholder.replace(/^\[REDACTED:/, '').replace(/\]$/, '')),
    ),
  );
  return labels.slice(0, 4).join(', ');
}

export function buildUnifiedProtectionActions(
  events: readonly StoredRpcEventRecord[],
  approvalHistory: readonly ResolvedApprovalRecord[] = [],
): UnifiedProtectionAction[] {
  const asc = [...events].sort((a, b) => a.id - b.id);
  const openByPairKey = new Map<string, UnifiedProtectionAction>();
  const actions: UnifiedProtectionAction[] = [];
  /** Requests a decision may belong to, with the event that recorded them. */
  const undecided = new Map<UnifiedProtectionAction, StoredRpcEventRecord>();

  for (const evt of asc) {
    const isToolCall =
      evt.method === 'tools/call' ||
      evt.method === 'resources/read' ||
      evt.method === 'prompts/get' ||
      evt.toolName !== null;

    if (!isToolCall && !evt.blocked && evt.redactionCount <= 0) {
      continue;
    }

    const pairKey =
      evt.sessionId && evt.rpcId !== undefined && evt.rpcId !== null
        ? `${evt.sessionId}\0${evt.serverName}\0${JSON.stringify(evt.rpcId)}`
        : null;

    const toolName = evt.toolName ?? evt.method ?? 'action';

    if (evt.direction === 'agent_to_server') {
      const tsMs = Number.isFinite(Date.parse(evt.createdAt)) ? Date.parse(evt.createdAt) : 0;
      const status: UnifiedProtectionAction['status'] = evt.blocked
        ? 'blocked'
        : evt.redactionCount > 0
          ? 'secret_hidden'
          : 'allowed';

      const action: UnifiedProtectionAction = {
        key: `rpc-${evt.id}`,
        timestampIso: evt.createdAt,
        timestampMs: tsMs,
        serverName: evt.serverName,
        toolName,
        status,
        headline: evt.blocked
          ? `Action blocked in ${evt.serverName} / ${toolName}`
          : evt.redactionCount > 0
            ? `Hid ${evt.redactionCount} secret${evt.redactionCount === 1 ? '' : 's'} in ${evt.serverName} / ${toolName}`
            : `${evt.serverName} / ${toolName}`,
        detail:
          evt.policyReason ??
          (evt.redactionHits.length > 0 ? cleanSecretLabels(evt.redactionHits) : null),
        tokens: evt.exactTokens,
        latencyMs: evt.latencyMs,
        redactionCount: evt.redactionCount,
        redactionHits: [...evt.redactionHits],
        requestPayload: evt.payload,
        responsePayload: undefined,
      };

      actions.push(action);
      // A call that policy let through on its own never waited for anyone.
      if (evt.policyAction !== 'allow') {
        undecided.set(action, evt);
      }
      if (pairKey) {
        openByPairKey.set(pairKey, action);
      }
      continue;
    }

    if (pairKey) {
      const reqAction = openByPairKey.get(pairKey);
      if (reqAction) {
        openByPairKey.delete(pairKey);
        reqAction.tokens += evt.exactTokens;
        if (evt.latencyMs !== null) {
          reqAction.latencyMs = evt.latencyMs;
        }
        reqAction.responsePayload = evt.payload;
        reqAction.redactionCount += evt.redactionCount;
        if (evt.redactionHits.length > 0) {
          reqAction.redactionHits = [...reqAction.redactionHits, ...evt.redactionHits];
        }
        if (evt.blocked) {
          reqAction.status = 'blocked';
          reqAction.headline = `Action blocked in ${reqAction.serverName} / ${reqAction.toolName}`;
          reqAction.detail = evt.policyReason ?? reqAction.detail;
        } else if (reqAction.redactionCount > 0 && reqAction.status !== 'blocked') {
          reqAction.status = 'secret_hidden';
          reqAction.headline = `Hid ${reqAction.redactionCount} secret${reqAction.redactionCount === 1 ? '' : 's'} from AI in ${reqAction.serverName} / ${reqAction.toolName}`;
          reqAction.detail = cleanSecretLabels(reqAction.redactionHits);
        }
        continue;
      }
    }

    const tsMs = Number.isFinite(Date.parse(evt.createdAt)) ? Date.parse(evt.createdAt) : 0;
    actions.push({
      key: `rpc-${evt.id}`,
      timestampIso: evt.createdAt,
      timestampMs: tsMs,
      serverName: evt.serverName,
      toolName,
      status: evt.blocked ? 'blocked' : evt.redactionCount > 0 ? 'secret_hidden' : 'allowed',
      headline: evt.blocked
        ? `Action blocked in ${evt.serverName} / ${toolName}`
        : evt.redactionCount > 0
          ? `Hid ${evt.redactionCount} secret${evt.redactionCount === 1 ? '' : 's'} from AI in ${evt.serverName} / ${toolName}`
          : `${evt.serverName} / ${toolName}`,
      detail:
        evt.policyReason ??
        (evt.redactionHits.length > 0 ? cleanSecretLabels(evt.redactionHits) : null),
      tokens: evt.exactTokens,
      latencyMs: evt.latencyMs,
      redactionCount: evt.redactionCount,
      redactionHits: [...evt.redactionHits],
      requestPayload: undefined,
      responsePayload: evt.payload,
    });
  }

  const decisions = [...approvalHistory].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const dec of decisions) {
    if (dec.outcome === 'cancelled') {
      continue;
    }
    const tsMs = Number.isFinite(Date.parse(dec.createdAt)) ? Date.parse(dec.createdAt) : 0;

    // The proxy records the call right after the decision, so the two describe one action. A call
    // recorded earlier is a last resort: on a timeout the proxy may give up just before the daemon.
    let matched: UnifiedProtectionAction | undefined;
    let shortestWait = Number.POSITIVE_INFINITY;
    for (const [action, evt] of undecided) {
      const delta = action.timestampMs - tsMs;
      const wait = delta >= 0 ? delta : DECISION_MATCH_WINDOW_MS - delta;
      if (
        (dec.sessionId === null || evt.sessionId === dec.sessionId) &&
        (dec.ruleId === null || evt.policyRuleId === null || evt.policyRuleId === dec.ruleId) &&
        action.serverName === dec.serverName &&
        action.toolName === dec.toolName &&
        (action.status === 'blocked') === !dec.approved &&
        Math.abs(delta) < DECISION_MATCH_WINDOW_MS &&
        wait < shortestWait
      ) {
        matched = action;
        shortestWait = wait;
      }
    }
    if (matched) {
      undecided.delete(matched);
      if (matched.status === 'allowed') {
        matched.status = 'approved';
        matched.headline = `Allowed once by you: ${dec.serverName} / ${dec.toolName}`;
        matched.detail = dec.reason ?? matched.detail;
      } else if (matched.status === 'secret_hidden') {
        matched.detail = [matched.detail, 'allowed once by you'].filter(Boolean).join(' · ');
      }
      continue;
    }

    actions.push({
      key: `approval-${dec.id}`,
      timestampIso: dec.createdAt,
      timestampMs: tsMs,
      serverName: dec.serverName,
      toolName: dec.toolName,
      status: dec.approved ? 'approved' : 'blocked',
      headline: dec.approved
        ? `Allowed once by you: ${dec.serverName} / ${dec.toolName}`
        : dec.outcome === 'timeout'
          ? `Auto-blocked after timeout: ${dec.serverName} / ${dec.toolName}`
          : `Blocked by you: ${dec.serverName} / ${dec.toolName}`,
      detail: dec.reason,
      tokens: 0,
      latencyMs: null,
      redactionCount: 0,
      redactionHits: [],
      requestPayload: undefined,
      responsePayload: undefined,
    });
  }

  actions.sort((a, b) => b.timestampMs - a.timestampMs);
  return actions;
}
