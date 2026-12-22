import {
  MAX_APPROVAL_TIMEOUT_MS,
  MIN_APPROVAL_TIMEOUT_MS,
} from '../engines/policy-store.js';
import type { SecretRedactor } from '../engines/secret-redactor.js';
import type { ApprovalRequest, ApprovalResolution } from '../proxy/stdio-proxy.js';
import type { PendingApprovalItem } from '../shared/ipc-protocol.js';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from '../shared/version.js';

const DEFAULT_MAX_QUEUE_SIZE = 128;
const MAX_APPROVAL_ARGS_BYTES = 256 * 1024;

function boundRedactedApprovalArgs(value: unknown): unknown {
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== 'string') {
      return null;
    }
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength <= MAX_APPROVAL_ARGS_BYTES) {
      return value;
    }
    return {
      _truncated: true,
      originalBytes: byteLength,
      preview: serialized.slice(0, 16_384),
    };
  } catch {
    return { _truncated: true, preview: '[Unserializable approval arguments]' };
  }
}

interface ActiveApprovalEntry {
  item: PendingApprovalItem;
  expiresAtMs: number;
  timer: NodeJS.Timeout;
  onOutcome: (resolution: ApprovalResolution) => void;
}

export type ApprovalOutcomeKind = 'approved' | 'blocked' | 'timeout' | 'cancelled';

export interface DaemonApprovalQueueOptions {
  maxQueueSize?: number;
  minTimeoutMs?: number;
  maxTimeoutMs?: number;
  onResolved?: (info: {
    requestId: string;
    sessionId: string;
    serverName: string;
    toolName: string;
    ruleId?: string;
    approved: boolean;
    outcome: ApprovalOutcomeKind;
    reason?: string;
    pendingCount: number;
  }) => void;
}

export class DaemonApprovalQueue {
  private readonly entries = new Map<string, ActiveApprovalEntry>();
  private readonly maxQueueSize: number;
  private readonly minTimeoutMs: number;
  private readonly maxTimeoutMs: number;
  private readonly onResolved: DaemonApprovalQueueOptions['onResolved'];

  public constructor(options: DaemonApprovalQueueOptions = {}) {
    this.maxQueueSize = Math.max(8, options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE);
    this.minTimeoutMs = Math.max(100, options.minTimeoutMs ?? MIN_APPROVAL_TIMEOUT_MS);
    this.maxTimeoutMs = Math.max(
      this.minTimeoutMs,
      options.maxTimeoutMs ?? MAX_APPROVAL_TIMEOUT_MS,
    );
    this.onResolved = options.onResolved;
  }

  public get size(): number {
    this.evictExpired();
    return this.entries.size;
  }

  public listPending(): PendingApprovalItem[] {
    this.evictExpired();
    return Array.from(this.entries.values()).map((entry) => ({ ...entry.item }));
  }

  public enqueue(params: {
    sessionId: string;
    request: ApprovalRequest;
    redactor: SecretRedactor;
    onOutcome: (resolution: ApprovalResolution) => void;
  }):
    | { accepted: true; item: PendingApprovalItem; pendingCount: number }
    | { accepted: false; reason: string } {
    this.evictExpired();

    const requestId =
      typeof params.request?.requestId === 'string' ? params.request.requestId.trim() : '';
    if (!requestId) {
      return { accepted: false, reason: 'Invalid approval request ID.' };
    }

    if (this.entries.has(requestId)) {
      return { accepted: false, reason: 'Duplicate approval request ID.' };
    }

    if (this.entries.size >= this.maxQueueSize) {
      return { accepted: false, reason: 'Approval queue capacity reached.' };
    }

    const rawTimeout =
      typeof params.request.timeoutMs === 'number' && Number.isFinite(params.request.timeoutMs)
        ? params.request.timeoutMs
        : DEFAULT_APPROVAL_TIMEOUT_MS;

    const clampedTimeout = Math.max(
      this.minTimeoutMs,
      Math.min(this.maxTimeoutMs, Math.round(rawTimeout)),
    );

    const nowMs = Date.now();
    const expiresAtMs = nowMs + clampedTimeout;
    const safeRuleId =
      params.request.ruleId !== undefined
        ? params.redactor.redactString(params.request.ruleId).value
        : undefined;

    const item: PendingApprovalItem = {
      requestId: params.redactor.redactString(requestId).value,
      sessionId: params.sessionId,
      serverName: params.redactor.redactString(params.request.serverName).value,
      toolName: params.redactor.redactString(params.request.toolName).value,
      redactedArguments: boundRedactedApprovalArgs(
        params.redactor.redactValue(params.request.redactedArguments).value,
      ),
      reason: params.redactor.redactString(params.request.reason).value,
      ruleId: safeRuleId,
      timeoutMs: clampedTimeout,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };

    const timer = setTimeout(() => {
      this.expireEntry(requestId);
    }, clampedTimeout);
    timer.unref();

    this.entries.set(requestId, {
      item,
      expiresAtMs,
      timer,
      onOutcome: params.onOutcome,
    });

    return {
      accepted: true,
      item: { ...item },
      pendingCount: this.entries.size,
    };
  }

  public resolve(requestId: string, resolution: ApprovalResolution): boolean {
    const entry = this.entries.get(requestId);
    if (!entry) {
      return false;
    }

    if (Date.now() >= entry.expiresAtMs) {
      this.expireEntry(requestId);
      return false;
    }

    this.entries.delete(requestId);
    clearTimeout(entry.timer);

    const safeResolution: ApprovalResolution = {
      approved: resolution.approved === true,
      reason: resolution.reason,
    };

    try {
      entry.onOutcome(safeResolution);
    } catch {
      // Proxy socket may have already closed.
    }

    this.onResolved?.({
      requestId: entry.item.requestId,
      sessionId: entry.item.sessionId,
      serverName: entry.item.serverName,
      toolName: entry.item.toolName,
      ruleId: entry.item.ruleId,
      approved: safeResolution.approved,
      outcome: safeResolution.approved ? 'approved' : 'blocked',
      reason: safeResolution.reason ?? entry.item.reason,
      pendingCount: this.entries.size,
    });
    return true;
  }

  public cancelByRequestId(
    requestId: string,
    expectedSessionId?: string,
    reason = 'Cancelled by MCP client.',
  ): boolean {
    const entry = this.entries.get(requestId);
    if (!entry) {
      return false;
    }
    if (expectedSessionId !== undefined && entry.item.sessionId !== expectedSessionId) {
      return false;
    }

    this.entries.delete(requestId);
    clearTimeout(entry.timer);

    this.onResolved?.({
      requestId: entry.item.requestId,
      sessionId: entry.item.sessionId,
      serverName: entry.item.serverName,
      toolName: entry.item.toolName,
      ruleId: entry.item.ruleId,
      approved: false,
      outcome: 'cancelled',
      reason,
      pendingCount: this.entries.size,
    });
    return true;
  }

  public cancelBySession(sessionId: string, reason = 'MCP proxy session disconnected.'): number {
    let cancelled = 0;
    for (const [requestId, entry] of Array.from(this.entries.entries())) {
      if (entry.item.sessionId === sessionId) {
        this.cancelByRequestId(requestId, sessionId, reason);
        cancelled += 1;
      }
    }
    return cancelled;
  }

  public clearAll(reason = 'Daemon shutting down.'): void {
    for (const [requestId, entry] of Array.from(this.entries.entries())) {
      this.entries.delete(requestId);
      clearTimeout(entry.timer);
      try {
        entry.onOutcome({ approved: false, reason });
      } catch {
        // Ignore closed socket.
      }
      this.onResolved?.({
        requestId: entry.item.requestId,
        sessionId: entry.item.sessionId,
        serverName: entry.item.serverName,
        toolName: entry.item.toolName,
        ruleId: entry.item.ruleId,
        approved: false,
        outcome: 'cancelled',
        reason,
        pendingCount: this.entries.size,
      });
    }
  }

  private expireEntry(requestId: string): void {
    const entry = this.entries.get(requestId);
    if (!entry) {
      return;
    }
    this.entries.delete(requestId);
    clearTimeout(entry.timer);

    const timeoutSec = Math.max(1, Math.round(entry.item.timeoutMs / 1_000));
    const reason = `Approval timed out after ${timeoutSec}s.`;

    try {
      entry.onOutcome({ approved: false, reason });
    } catch {
      // Ignore closed socket.
    }

    this.onResolved?.({
      requestId: entry.item.requestId,
      sessionId: entry.item.sessionId,
      serverName: entry.item.serverName,
      toolName: entry.item.toolName,
      ruleId: entry.item.ruleId,
      approved: false,
      outcome: 'timeout',
      reason,
      pendingCount: this.entries.size,
    });
  }

  private evictExpired(): void {
    const now = Date.now();
    for (const [requestId, entry] of Array.from(this.entries.entries())) {
      if (now >= entry.expiresAtMs) {
        this.expireEntry(requestId);
      }
    }
  }
}
