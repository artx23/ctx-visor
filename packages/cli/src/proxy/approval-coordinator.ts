import { randomUUID } from 'node:crypto';
import type { SecretRedactor } from '../engines/secret-redactor.js';
import type { JsonRpcId, PolicyDecision } from '../shared/protocol.js';
import { encodeProgressTokenKey, encodeRpcIdKey, isPlainObject } from './jsonrpc-envelope.js';

export interface ApprovalRequest {
  requestId: string;
  serverName: string;
  toolName: string;
  redactedArguments: unknown;
  reason: string;
  ruleId?: string;
  timeoutMs: number;
}

export interface ApprovalResolution {
  approved: boolean;
  reason?: string;
}

export type ApprovalGateHandler = (
  request: ApprovalRequest,
  signal: AbortSignal,
) => Promise<ApprovalResolution>;

interface ActiveApprovalState {
  controller: AbortController;
  cancelledByClient: boolean;
}

interface ProgressTokenState {
  lastEmitted: number;
  approvalOffset: number;
}

export class ApprovalCoordinator {
  private readonly activeById = new Map<string, ActiveApprovalState>();
  private readonly progressByToken = new Map<string, ProgressTokenState>();

  public constructor(
    private readonly serverName: string,
    private readonly approvalGate: ApprovalGateHandler | undefined,
    private readonly progressIntervalMs: number,
    private readonly emitAgentMessage: (payload: unknown) => void,
  ) {}

  public hasActiveRequest(idKey: string): boolean {
    return this.activeById.has(idKey);
  }

  public get activeCount(): number {
    return this.activeById.size;
  }

  public cancelByRequestId(id: JsonRpcId): boolean {
    if (id === null) {
      return false;
    }
    const state = this.activeById.get(encodeRpcIdKey(id));
    if (!state) {
      return false;
    }
    state.cancelledByClient = true;
    state.controller.abort();
    return true;
  }

  public abortAll(): void {
    for (const state of this.activeById.values()) {
      state.cancelledByClient = true;
      state.controller.abort();
    }
    this.activeById.clear();
    this.progressByToken.clear();
  }

  public clearProgressToken(progressTokenKey: string | undefined): void {
    if (progressTokenKey) {
      this.progressByToken.delete(progressTokenKey);
    }
  }

  public rebaseUpstreamProgress(message: Record<string, unknown>): {
    message: Record<string, unknown>;
    mutated: boolean;
  } {
    if (!isPlainObject(message.params)) {
      return { message, mutated: false };
    }
    const rawToken = message.params.progressToken;
    if (typeof rawToken !== 'string' && typeof rawToken !== 'number') {
      return { message, mutated: false };
    }
    const state = this.progressByToken.get(encodeProgressTokenKey(rawToken));
    if (!state || state.approvalOffset <= 0) {
      return { message, mutated: false };
    }

    const rawProgress = message.params.progress;
    if (typeof rawProgress !== 'number' || !Number.isFinite(rawProgress)) {
      return { message, mutated: false };
    }

    const nextProgress = Math.max(state.lastEmitted + 1, state.approvalOffset + rawProgress);
    state.lastEmitted = nextProgress;

    const nextParams: Record<string, unknown> = {
      ...message.params,
      progress: nextProgress,
    };
    if (typeof message.params.total === 'number' && Number.isFinite(message.params.total)) {
      nextParams.total = Math.max(nextProgress, state.approvalOffset + message.params.total);
    }

    return {
      message: { ...message, params: nextParams },
      mutated: true,
    };
  }

  public async requestApproval(params: {
    rpcId: JsonRpcId | undefined;
    toolName: string;
    toolArgs: unknown;
    decision: PolicyDecision;
    timeoutMs: number;
    progressToken: string | number | undefined;
    progressTokenKey: string | undefined;
    redactor: SecretRedactor;
    isSessionClosed: () => boolean;
  }): Promise<{ approved: boolean; cancelled?: boolean; reason?: string }> {
    if (!this.approvalGate) {
      return {
        approved: false,
        reason: `${params.decision.reason} (Approval Gate unavailable — local daemon offline).`,
      };
    }

    const redactedArgs = params.redactor.redactValue(params.toolArgs).value;
    const safeToolName = params.redactor.redactString(params.toolName).value;
    const safeReason = params.redactor.redactString(params.decision.reason).value;

    const approvalKey =
      params.rpcId !== undefined ? encodeRpcIdKey(params.rpcId) : `anon:${randomUUID()}`;
    const approvalState: ActiveApprovalState = {
      controller: new AbortController(),
      cancelledByClient: false,
    };
    this.activeById.set(approvalKey, approvalState);

    let progressTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;

    if (
      params.progressToken !== undefined &&
      params.progressTokenKey !== undefined &&
      this.progressIntervalMs > 0
    ) {
      const estimatedTicks = Math.max(2, Math.ceil(params.timeoutMs / this.progressIntervalMs));
      const tokenState: ProgressTokenState = { lastEmitted: 0, approvalOffset: 0 };
      this.progressByToken.set(params.progressTokenKey, tokenState);

      progressTimer = setInterval(() => {
        if (params.isSessionClosed() || approvalState.controller.signal.aborted) {
          return;
        }
        tokenState.lastEmitted += 1;
        tokenState.approvalOffset = tokenState.lastEmitted;
        const dynamicTotal = Math.max(estimatedTicks, tokenState.lastEmitted + 1);
        this.emitAgentMessage({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: {
            progressToken: params.progressToken,
            progress: tokenState.lastEmitted,
            total: dynamicTotal,
            message: `[ctx-visor] Waiting for user approval of ${this.serverName}/${safeToolName}...`,
          },
        });
      }, this.progressIntervalMs);
      progressTimer.unref();
    }

    const timeoutPromise = new Promise<{ approved: boolean; reason: string }>((resolve) => {
      timeoutTimer = setTimeout(() => {
        approvalState.controller.abort();
        resolve({
          approved: false,
          reason: `Approval timed out after ${Math.round(params.timeoutMs / 1_000)}s.`,
        });
      }, params.timeoutMs);
      timeoutTimer.unref();
    });

    const cancelPromise = new Promise<{ approved: boolean; cancelled: boolean }>((resolve) => {
      approvalState.controller.signal.addEventListener(
        'abort',
        () => {
          if (approvalState.cancelledByClient || params.isSessionClosed()) {
            resolve({ approved: false, cancelled: true });
          }
        },
        { once: true },
      );
    });

    try {
      const gatePromise = Promise.resolve()
        .then(() =>
          this.approvalGate!(
            {
              requestId: randomUUID(),
              serverName: this.serverName,
              toolName: safeToolName,
              redactedArguments: redactedArgs,
              reason: safeReason,
              ruleId: params.decision.ruleId,
              timeoutMs: params.timeoutMs,
            },
            approvalState.controller.signal,
          ),
        )
        .then((res) => {
          if (!isPlainObject(res) || res.approved !== true) {
            const customReason =
              isPlainObject(res) && typeof res.reason === 'string' && res.reason.trim()
                ? res.reason.trim()
                : undefined;
            return { approved: false, reason: customReason };
          }
          return { approved: true };
        })
        .catch(() => ({
          approved: false,
          reason: 'Approval Gate request failed.',
        }));

      const outcome = await Promise.race([gatePromise, timeoutPromise, cancelPromise]);
      if (approvalState.cancelledByClient || params.isSessionClosed()) {
        return { approved: false, cancelled: true };
      }
      return outcome;
    } finally {
      this.activeById.delete(approvalKey);
      if (progressTimer !== undefined) {
        clearInterval(progressTimer);
      }
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
    }
  }
}
