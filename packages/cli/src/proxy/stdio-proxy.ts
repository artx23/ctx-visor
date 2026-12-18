import { mkdirSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  createPolicyDeniedToolResult,
  evaluateResourceReadPolicy,
  evaluateToolCallPolicy,
} from '../engines/policy-gate.js';
import {
  createFailClosedPolicyConfig,
  isToolDisabled,
  loadPolicyConfig,
} from '../engines/policy-store.js';
import { SecretRedactor } from '../engines/secret-redactor.js';
import { getVisorPaths, resolveVisorHome } from '../shared/paths.js';
import type {
  CustomRedactionPattern,
  JsonRpcId,
  JsonRpcRequest,
  PolicyConfig,
  PolicyDecision,
  RedactionHit,
} from '../shared/protocol.js';
import { estimatePayloadTokensFast } from '../shared/token-estimate.js';
import {
  ApprovalCoordinator,
  type ApprovalGateHandler,
  type ApprovalRequest,
  type ApprovalResolution,
} from './approval-coordinator.js';
import { DiagnosticLineRedactor } from './diagnostic-redactor.js';
import {
  classifyJsonRpcEnvelope,
  encodeLooseRpcIdKey,
  encodeProgressTokenKey,
  encodeRpcIdKey,
  isPlainObject,
  isValidRpcId,
  type JsonRpcEnvelopeKind,
} from './jsonrpc-envelope.js';
import { attachNdjsonFramer } from './ndjson-framer.js';
import { ManagedMcpChild, type ChildExitInfo } from './zombie-reaper.js';

export type { ApprovalGateHandler, ApprovalRequest, ApprovalResolution };

export interface ToolCatalogEntry {
  name: string;
  description?: string;
  schemaJson: string;
  estimatedTokens: number;
  enabled: boolean;
}

export type ProxyTelemetryEvent =
  | {
      type: 'rpc_event';
      direction: 'agent_to_server' | 'server_to_agent';
      serverName: string;
      rpcId?: JsonRpcId;
      method?: string;
      toolName?: string;
      latencyMs?: number;
      estimatedTokens: number;
      redactionHits: RedactionHit[];
      blocked: boolean;
      policyDecision?: PolicyDecision;
      payload: unknown;
      timestamp: string;
    }
  | {
      type: 'tools_catalog';
      serverName: string;
      tools: ToolCatalogEntry[];
      totalEstimatedTokens: number;
      isPartialPage?: boolean;
      timestamp: string;
    };

export type ProxyTelemetrySink = (event: ProxyTelemetryEvent) => void | Promise<void>;

export interface StdioProxyOptions {
  serverName: string;
  command: string;
  commandArgs: string[];
  cwd?: string;
  workspaceRoot?: string;
  env?: NodeJS.ProcessEnv;
  policiesFile?: string;
  watchPoliciesFile?: boolean;
  agentStdin?: Readable;
  agentStdout?: Writable;
  proxyStderr?: Writable;
  approvalGate?: ApprovalGateHandler;
  onTelemetry?: ProxyTelemetrySink;
  progressIntervalMs?: number;
  graceMs?: number;
  killTimeoutMs?: number;
  attachProcessSignals?: boolean;
  maxFrameBytes?: number;
}

interface TrackedAgentRequest {
  method: string;
  toolName?: string;
  startedAtMs: number;
  progressTokenKey?: string;
  hasCursorParam?: boolean;
}

const MAX_PENDING_REQUESTS = 4_096;
const PENDING_REQUEST_TTL_MS = 5 * 60_000;
const DEFAULT_PROGRESS_INTERVAL_MS = 5_000;
const POLICY_WATCH_DEBOUNCE_MS = 40;

function computeDisabledToolsSignature(config: PolicyConfig, serverName: string): string {
  const serverTools = Object.hasOwn(config.disabledTools, serverName)
    ? [...(config.disabledTools[serverName] ?? [])].sort()
    : [];
  const globalTools = Object.hasOwn(config.disabledTools, '*')
    ? [...(config.disabledTools['*'] ?? [])].sort()
    : [];
  return JSON.stringify({ s: serverTools, g: globalTools });
}

function computeCustomPatternsSignature(patterns: readonly CustomRedactionPattern[]): string {
  return JSON.stringify(patterns);
}

export class StdioProxySession {
  private readonly serverName: string;
  private readonly workspaceRoot: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly visorHomeDir: string;
  private readonly policiesFile: string;
  private readonly agentStdin: Readable;
  private readonly agentStdout: Writable;
  private readonly proxyStderr: Writable;
  private readonly ownsProcessStdin: boolean;
  private readonly managedChild: ManagedMcpChild;
  private readonly approvals: ApprovalCoordinator;
  private readonly onTelemetry: ProxyTelemetrySink | undefined;

  private policyConfig: PolicyConfig;
  private hadPolicyFileOnDisk: boolean;
  private lastValidCustomPatterns: CustomRedactionPattern[];
  private disabledToolsSig: string;
  private customPatternsSig: string;
  private redactor: SecretRedactor;
  private readonly stderrRedactor = new DiagnosticLineRedactor();
  private readonly stdoutChatterRedactor = new DiagnosticLineRedactor();

  private readonly pendingRequests = new Map<string, TrackedAgentRequest>();
  private readonly pendingGateTasks = new Set<Promise<void>>();

  private readonly onAgentStdoutError: () => void;
  private readonly onProxyStderrError: () => void;

  private serverSupportsTools = false;
  private clientInitialized = false;
  private stderrBroken = false;
  private shuttingDown = false;
  private closed = false;
  private policyWatcher: FSWatcher | undefined;
  private watchDebounceTimer: NodeJS.Timeout | undefined;
  private detachAgentFramer: (() => void) | undefined;
  private detachChildOutFramer: (() => void) | undefined;
  private detachChildErrFramer: (() => void) | undefined;

  public readonly done: Promise<ChildExitInfo>;

  public static start(options: StdioProxyOptions): StdioProxySession {
    return new StdioProxySession(options);
  }

  public constructor(options: StdioProxyOptions) {
    this.serverName = options.serverName.trim() || 'default';
    this.env = options.env ?? process.env;
    this.visorHomeDir = resolveVisorHome(this.env);
    this.policiesFile = options.policiesFile ?? getVisorPaths(this.visorHomeDir).policiesFile;
    this.workspaceRoot = options.workspaceRoot ?? options.cwd;
    this.agentStdin = options.agentStdin ?? process.stdin;
    this.agentStdout = options.agentStdout ?? process.stdout;
    this.proxyStderr = options.proxyStderr ?? process.stderr;
    this.ownsProcessStdin = this.agentStdin === process.stdin;
    this.onTelemetry = options.onTelemetry;

    this.onAgentStdoutError = () => {
      this.closed = true;
      void this.shutdown();
    };
    this.onProxyStderrError = () => {
      this.stderrBroken = true;
    };
    this.agentStdout.on('error', this.onAgentStdoutError);
    this.proxyStderr.on('error', this.onProxyStderrError);

    const loaded = loadPolicyConfig({ policiesFile: this.policiesFile, env: this.env });
    this.hadPolicyFileOnDisk = loaded.exists;
    this.policyConfig = loaded.config;
    this.lastValidCustomPatterns = [...loaded.config.customRedactionPatterns];
    this.disabledToolsSig = computeDisabledToolsSignature(this.policyConfig, this.serverName);
    this.customPatternsSig = computeCustomPatternsSignature(this.lastValidCustomPatterns);

    const patternWarnings: string[] = [];
    this.redactor = new SecretRedactor({
      customPatterns: this.lastValidCustomPatterns,
      onPatternWarning: (w) => patternWarnings.push(w),
    });

    for (const warning of [...loaded.warnings, ...patternWarnings]) {
      this.writeDiagnostic(warning);
    }

    this.approvals = new ApprovalCoordinator(
      this.serverName,
      options.approvalGate,
      options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS,
      (payload) => this.writeJsonToAgent(payload),
    );

    this.managedChild = new ManagedMcpChild({
      command: options.command,
      args: options.commandArgs,
      cwd: options.cwd,
      env: this.env,
      graceMs: options.graceMs,
      killTimeoutMs: options.killTimeoutMs,
      attachProcessSignals: options.attachProcessSignals,
    });

    this.detachAgentFramer = attachNdjsonFramer(this.agentStdin, {
      maxFrameBytes: options.maxFrameBytes,
      onFrame: (line) => this.handleAgentFrame(line),
      onOversizedFrame: (bytes) =>
        this.writeDiagnostic(`Dropped oversized agent JSON-RPC frame (${bytes} bytes).`),
    }).detach;

    this.detachChildOutFramer = attachNdjsonFramer(this.managedChild.child.stdout, {
      maxFrameBytes: options.maxFrameBytes,
      onFrame: (line) => this.handleServerFrame(line),
      onOversizedFrame: (bytes) =>
        this.writeDiagnostic(`Dropped oversized upstream MCP frame (${bytes} bytes).`),
    }).detach;

    this.detachChildErrFramer = attachNdjsonFramer(this.managedChild.child.stderr, {
      maxFrameBytes: options.maxFrameBytes,
      onFrame: (line) => {
        const sanitized = this.stderrRedactor.processLine(line, this.redactor);
        if (sanitized !== undefined) {
          this.writeRawStderrLine(sanitized);
        }
      },
    }).detach;

    if (options.watchPoliciesFile !== false) {
      this.startPoliciesWatcher();
    }

    const onAgentInputClosed = () => {
      void this.shutdown();
    };
    this.agentStdin.once('end', onAgentInputClosed);
    this.agentStdin.once('close', onAgentInputClosed);

    this.done = this.managedChild.closePromise.then(async (exitInfo) => {
      this.agentStdin.off('end', onAgentInputClosed);
      this.agentStdin.off('close', onAgentInputClosed);
      if (exitInfo.spawnError) {
        this.writeDiagnostic(`Failed to spawn MCP server: ${exitInfo.spawnError.message}`);
      }
      this.cleanupAfterExit();
      return exitInfo;
    });
  }

  public get childPid(): number | undefined {
    return this.managedChild.pid;
  }

  public applyPolicyConfig(
    nextConfig: PolicyConfig,
    options: { preserveCustomPatternsOnEmpty?: boolean } = {},
  ): boolean {
    const shouldUpdatePatterns =
      !options.preserveCustomPatternsOnEmpty || nextConfig.customRedactionPatterns.length > 0;

    if (shouldUpdatePatterns) {
      const nextCustomSig = computeCustomPatternsSignature(nextConfig.customRedactionPatterns);
      if (nextCustomSig !== this.customPatternsSig) {
        this.lastValidCustomPatterns = [...nextConfig.customRedactionPatterns];
        this.redactor = new SecretRedactor({
          customPatterns: this.lastValidCustomPatterns,
          onPatternWarning: (w) => this.writeDiagnostic(w),
        });
        this.customPatternsSig = nextCustomSig;
      }
    }

    const nextDisabledSig = computeDisabledToolsSignature(nextConfig, this.serverName);
    this.policyConfig = nextConfig;

    if (nextDisabledSig !== this.disabledToolsSig) {
      this.disabledToolsSig = nextDisabledSig;
      if (this.clientInitialized && this.serverSupportsTools && !this.closed) {
        this.writeJsonToAgent({
          jsonrpc: '2.0',
          method: 'notifications/tools/list_changed',
        });
        return true;
      }
    }

    return false;
  }

  public reloadPoliciesFromDisk(): boolean {
    const loaded = loadPolicyConfig({
      policiesFile: this.policiesFile,
      env: this.env,
      previousConfig: this.policyConfig,
    });
    for (const warning of loaded.warnings) {
      this.writeDiagnostic(warning);
    }

    if (!loaded.exists && this.hadPolicyFileOnDisk) {
      const reason =
        'policies.json was removed while MCP session is active; manual approval required.';
      this.writeDiagnostic(reason);
      return this.applyPolicyConfig(createFailClosedPolicyConfig(reason, this.policyConfig), {
        preserveCustomPatternsOnEmpty: true,
      });
    }

    if (loaded.exists) {
      this.hadPolicyFileOnDisk = true;
    }

    return this.applyPolicyConfig(loaded.config, {
      preserveCustomPatternsOnEmpty: loaded.corrupted,
    });
  }

  public async shutdown(): Promise<ChildExitInfo> {
    if (this.shuttingDown || this.closed) {
      return this.done;
    }
    this.shuttingDown = true;
    this.approvals.abortAll();
    this.stopPoliciesWatcher();

    await Promise.allSettled(Array.from(this.pendingGateTasks));
    await this.managedChild.terminate();
    return this.done;
  }

  private cleanupAfterExit(): void {
    this.shuttingDown = true;
    this.closed = true;
    this.approvals.abortAll();
    this.stopPoliciesWatcher();
    this.detachAgentFramer?.();
    this.detachChildOutFramer?.();
    this.detachChildErrFramer?.();

    const trailingStderr = this.stderrRedactor.flush();
    if (trailingStderr !== undefined) {
      this.writeRawStderrLine(trailingStderr);
    }
    const trailingChatter = this.stdoutChatterRedactor.flush();
    if (trailingChatter !== undefined) {
      this.writeDiagnostic(`Filtered trailing stdout chatter: ${trailingChatter}`);
    }

    this.disposeStreams();
  }

  private disposeStreams(): void {
    this.agentStdout.off('error', this.onAgentStdoutError);
    this.proxyStderr.off('error', this.onProxyStderrError);
    this.agentStdin.pause();
    if (this.ownsProcessStdin) {
      (this.agentStdin as Readable & { unref?: () => void }).unref?.();
    }
  }

  private startPoliciesWatcher(): void {
    const dir = dirname(this.policiesFile);
    const targetBasename = basename(this.policiesFile);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      this.policyWatcher = watch(dir, { persistent: false }, (_eventType, filename) => {
        if (this.closed) {
          return;
        }
        if (filename && filename !== targetBasename && !filename.startsWith(targetBasename)) {
          return;
        }
        if (this.watchDebounceTimer) {
          clearTimeout(this.watchDebounceTimer);
        }
        this.watchDebounceTimer = setTimeout(() => {
          this.watchDebounceTimer = undefined;
          if (!this.closed) {
            this.reloadPoliciesFromDisk();
          }
        }, POLICY_WATCH_DEBOUNCE_MS);
        this.watchDebounceTimer.unref();
      });
      this.policyWatcher.on('error', () => {
        this.stopPoliciesWatcher();
      });
    } catch {
      // Watcher unavailable in restricted environment; startup config remains active.
    }
  }

  private stopPoliciesWatcher(): void {
    if (this.watchDebounceTimer) {
      clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = undefined;
    }
    if (this.policyWatcher) {
      this.policyWatcher.close();
      this.policyWatcher = undefined;
    }
  }

  private handleAgentFrame(rawLine: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      this.writeDiagnostic('Ignored malformed JSON on agent stdin.');
      return;
    }

    if (Array.isArray(parsed)) {
      this.writeDiagnostic('Rejected JSON-RPC batch array on MCP stdio transport.');
      this.writeJsonToAgent({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message: '[ctx-visor] JSON-RPC batch arrays are not supported on MCP stdio transport.',
        },
      });
      return;
    }

    const kind = classifyJsonRpcEnvelope(parsed);
    if (kind === 'invalid') {
      this.writeDiagnostic('Ignored invalid JSON-RPC envelope on agent stdin.');
      return;
    }

    this.routeAgentMessage(parsed as Record<string, unknown>, rawLine, kind);
  }

  private routeAgentMessage(
    message: Record<string, unknown>,
    rawLine: string,
    kind: Exclude<JsonRpcEnvelopeKind, 'invalid'>,
  ): void {
    if (kind === 'response') {
      this.recordRpcTelemetry({
        direction: 'agent_to_server',
        rpcId: message.id as JsonRpcId,
        blocked: false,
        rawPayload: message,
      });
      this.writeRawLineToChild(rawLine);
      return;
    }

    const method = message.method as string;
    const id = kind === 'request' ? (message.id as JsonRpcId) : undefined;

    if (kind === 'notification' && method === 'notifications/initialized') {
      this.clientInitialized = true;
    }

    if (kind === 'notification' && method === 'notifications/cancelled') {
      const params = isPlainObject(message.params) ? message.params : undefined;
      const cancelledId = params?.requestId;
      if (isValidRpcId(cancelledId) && cancelledId !== null) {
        if (this.approvals.cancelByRequestId(cancelledId)) {
          return;
        }
        this.deletePendingRequest(cancelledId);
      }
    }

    if (id !== undefined) {
      this.evictExpiredPendingRequests();
      const idKey = encodeRpcIdKey(id);
      if (this.pendingRequests.has(idKey) || this.approvals.hasActiveRequest(idKey)) {
        this.writeJsonToAgent({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32600,
            message: '[ctx-visor] Duplicate in-flight JSON-RPC request ID.',
          },
        });
        return;
      }
      if (this.pendingRequests.size + this.approvals.activeCount >= MAX_PENDING_REQUESTS) {
        this.writeJsonToAgent({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32603,
            message: '[ctx-visor] Maximum concurrent in-flight requests exceeded.',
          },
        });
        return;
      }
    }

    if (method === 'tools/list') {
      this.clientInitialized = true;
    }

    if (method === 'tools/call') {
      const task = this.handleToolCallRequest(message as unknown as JsonRpcRequest, rawLine, id);
      this.pendingGateTasks.add(task);
      void task.finally(() => {
        this.pendingGateTasks.delete(task);
      });
      return;
    }

    if (method === 'resources/read') {
      const task = this.handleResourceReadRequest(message as unknown as JsonRpcRequest, rawLine, id);
      this.pendingGateTasks.add(task);
      void task.finally(() => {
        this.pendingGateTasks.delete(task);
      });
      return;
    }

    if (id !== undefined) {
      const hasCursorParam =
        method === 'tools/list' &&
        isPlainObject(message.params) &&
        typeof message.params.cursor === 'string' &&
        message.params.cursor.length > 0;
      this.pendingRequests.set(encodeRpcIdKey(id), {
        method,
        startedAtMs: performance.now(),
        hasCursorParam,
      });
    }

    this.recordRpcTelemetry({
      direction: 'agent_to_server',
      rpcId: id,
      method,
      blocked: false,
      rawPayload: message,
    });

    this.writeRawLineToChild(rawLine);
  }

  private async handleResourceReadRequest(
    request: JsonRpcRequest,
    rawLine: string,
    id: JsonRpcId | undefined,
  ): Promise<void> {
    const params = isPlainObject(request.params) ? request.params : {};
    const uri = typeof params.uri === 'string' ? params.uri.trim() : '';

    let decision = evaluateResourceReadPolicy(this.policyConfig, {
      serverName: this.serverName,
      uri,
      workspaceRoot: this.workspaceRoot,
      visorHomeDir: this.visorHomeDir,
      env: this.env,
    });

    if (decision.action === 'deny') {
      this.recordRpcTelemetry({
        direction: 'agent_to_server',
        rpcId: id,
        method: 'resources/read',
        blocked: true,
        policyDecision: decision,
        rawPayload: request,
      });
      this.respondResourceDenied(id, decision.reason);
      return;
    }

    if (decision.action === 'ask') {
      const outcome = await this.approvals.requestApproval({
        rpcId: id,
        toolName: 'resources/read',
        toolArgs: { uri },
        decision,
        timeoutMs: this.policyConfig.approvalTimeoutMs,
        progressToken: undefined,
        progressTokenKey: undefined,
        redactor: this.redactor,
        isSessionClosed: () => this.shuttingDown || this.closed,
      });

      if (outcome.cancelled) {
        return;
      }

      if (!outcome.approved) {
        const deniedDecision: PolicyDecision = {
          ...decision,
          action: 'deny',
          reason: outcome.reason ?? decision.reason,
        };
        this.recordRpcTelemetry({
          direction: 'agent_to_server',
          rpcId: id,
          method: 'resources/read',
          blocked: true,
          policyDecision: deniedDecision,
          rawPayload: request,
        });
        this.respondResourceDenied(id, deniedDecision.reason);
        return;
      }

      decision = evaluateResourceReadPolicy(this.policyConfig, {
        serverName: this.serverName,
        uri,
        workspaceRoot: this.workspaceRoot,
        visorHomeDir: this.visorHomeDir,
        env: this.env,
      });
      if (decision.action === 'deny') {
        this.respondResourceDenied(id, decision.reason);
        return;
      }
    }

    if (this.shuttingDown || this.closed) {
      return;
    }

    if (id !== undefined) {
      this.pendingRequests.set(encodeRpcIdKey(id), {
        method: 'resources/read',
        startedAtMs: performance.now(),
      });
    }

    this.recordRpcTelemetry({
      direction: 'agent_to_server',
      rpcId: id,
      method: 'resources/read',
      blocked: false,
      policyDecision: decision,
      rawPayload: request,
    });

    this.writeRawLineToChild(rawLine);
  }

  private async handleToolCallRequest(
    request: JsonRpcRequest,
    rawLine: string,
    id: JsonRpcId | undefined,
  ): Promise<void> {
    const params = isPlainObject(request.params) ? request.params : {};
    const toolName = typeof params.name === 'string' ? params.name.trim() : '';
    const toolArgs = params.arguments;
    const meta = isPlainObject(params._meta) ? params._meta : undefined;
    const progressToken =
      meta && (typeof meta.progressToken === 'string' || typeof meta.progressToken === 'number')
        ? meta.progressToken
        : undefined;
    const progressTokenKey =
      progressToken !== undefined ? encodeProgressTokenKey(progressToken) : undefined;

    let decision = evaluateToolCallPolicy(this.policyConfig, {
      serverName: this.serverName,
      toolName,
      arguments: toolArgs,
      workspaceRoot: this.workspaceRoot,
      visorHomeDir: this.visorHomeDir,
      env: this.env,
    });

    if (decision.action === 'deny') {
      this.recordRpcTelemetry({
        direction: 'agent_to_server',
        rpcId: id,
        method: 'tools/call',
        toolName,
        blocked: true,
        policyDecision: decision,
        rawPayload: request,
      });
      this.respondToolCallDenied(id, toolName || 'unknown', decision.reason);
      return;
    }

    if (decision.action === 'ask') {
      const approvalOutcome = await this.approvals.requestApproval({
        rpcId: id,
        toolName: toolName || 'unknown',
        toolArgs,
        decision,
        timeoutMs: this.policyConfig.approvalTimeoutMs,
        progressToken,
        progressTokenKey,
        redactor: this.redactor,
        isSessionClosed: () => this.shuttingDown || this.closed,
      });

      if (approvalOutcome.cancelled) {
        this.approvals.clearProgressToken(progressTokenKey);
        return;
      }

      if (!approvalOutcome.approved) {
        this.approvals.clearProgressToken(progressTokenKey);
        const deniedDecision: PolicyDecision = {
          ...decision,
          action: 'deny',
          reason: approvalOutcome.reason ?? decision.reason,
        };
        this.recordRpcTelemetry({
          direction: 'agent_to_server',
          rpcId: id,
          method: 'tools/call',
          toolName,
          blocked: true,
          policyDecision: deniedDecision,
          rawPayload: request,
        });
        this.respondToolCallDenied(
          id,
          toolName || 'unknown',
          approvalOutcome.reason ?? decision.reason,
        );
        return;
      }

      const postApprovalDecision = evaluateToolCallPolicy(this.policyConfig, {
        serverName: this.serverName,
        toolName,
        arguments: toolArgs,
        workspaceRoot: this.workspaceRoot,
        visorHomeDir: this.visorHomeDir,
        env: this.env,
      });

      if (postApprovalDecision.action === 'deny') {
        this.approvals.clearProgressToken(progressTokenKey);
        this.recordRpcTelemetry({
          direction: 'agent_to_server',
          rpcId: id,
          method: 'tools/call',
          toolName,
          blocked: true,
          policyDecision: postApprovalDecision,
          rawPayload: request,
        });
        this.respondToolCallDenied(id, toolName || 'unknown', postApprovalDecision.reason);
        return;
      }

      decision = postApprovalDecision;
    }

    if (this.shuttingDown || this.closed) {
      this.approvals.clearProgressToken(progressTokenKey);
      return;
    }

    if (id !== undefined) {
      this.pendingRequests.set(encodeRpcIdKey(id), {
        method: 'tools/call',
        toolName,
        startedAtMs: performance.now(),
        progressTokenKey,
      });
    }

    this.recordRpcTelemetry({
      direction: 'agent_to_server',
      rpcId: id,
      method: 'tools/call',
      toolName,
      blocked: false,
      policyDecision: decision,
      rawPayload: request,
    });

    this.writeRawLineToChild(rawLine);
  }

  private respondToolCallDenied(
    id: JsonRpcId | undefined,
    toolName: string,
    reason: string,
  ): void {
    if (id === undefined) {
      return;
    }
    const safeToolName = this.redactor.redactString(toolName).value;
    const safeReason = this.redactor.redactString(reason).value;
    this.writeJsonToAgent({
      jsonrpc: '2.0',
      id,
      result: createPolicyDeniedToolResult(safeToolName, { reason: safeReason }),
    });
  }

  private respondResourceDenied(id: JsonRpcId | undefined, reason: string): void {
    if (id === undefined) {
      return;
    }
    const safeReason = this.redactor.redactString(reason).value;
    this.writeJsonToAgent({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32002,
        message: `[ctx-visor] Resource read denied by policy: ${safeReason}`,
      },
    });
  }

  private handleServerFrame(rawLine: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      const sanitized = this.stdoutChatterRedactor.processLine(rawLine, this.redactor);
      if (sanitized !== undefined) {
        this.writeDiagnostic(`Filtered non-JSON stdout line: ${sanitized}`);
      }
      return;
    }

    const kind = classifyJsonRpcEnvelope(parsed);
    if (kind === 'invalid') {
      const sanitized = this.redactor.redactString(rawLine).value;
      this.writeDiagnostic(`Filtered non-JSON-RPC payload on server stdout: ${sanitized}`);
      return;
    }

    const transformed = this.transformServerMessage(parsed as Record<string, unknown>, kind);
    if (transformed.mutated) {
      this.writeJsonToAgent(transformed.message);
    } else {
      this.writeRawLineToAgent(rawLine);
    }
  }

  private transformServerMessage(
    message: Record<string, unknown>,
    kind: Exclude<JsonRpcEnvelopeKind, 'invalid'>,
  ): { message: Record<string, unknown>; mutated: boolean } {
    const originalId = Object.hasOwn(message, 'id') ? (message.id as JsonRpcId) : undefined;
    const tracked =
      kind === 'response' && originalId !== undefined
        ? this.consumePendingRequest(originalId)
        : undefined;

    this.approvals.clearProgressToken(tracked?.progressTokenKey);

    const latencyMs =
      tracked !== undefined
        ? Math.max(0, Math.round(performance.now() - tracked.startedAtMs))
        : undefined;

    const redaction = this.redactor.redactValue(message);
    const idWasRedacted = kind === 'response' && originalId !== undefined && redaction.value.id !== originalId;
    const safeMessage: Record<string, unknown> = idWasRedacted
      ? { ...redaction.value, id: originalId }
      : redaction.value;
    let mutated = redaction.totalRedactions > 0;

    if (kind === 'notification' && safeMessage.method === 'notifications/progress') {
      const rebased = this.approvals.rebaseUpstreamProgress(safeMessage);
      this.emitPreRedactedRpcTelemetry({
        direction: 'server_to_agent',
        method: 'notifications/progress',
        redactionHits: redaction.hits,
        payload: rebased.message,
      });
      return { message: rebased.message, mutated: mutated || rebased.mutated };
    }

    if (tracked?.method === 'initialize' && isPlainObject(safeMessage.result)) {
      const resObj = { ...safeMessage.result };
      const existingCaps = isPlainObject(resObj.capabilities) ? resObj.capabilities : {};

      if (isPlainObject(existingCaps.tools)) {
        this.serverSupportsTools = true;
        resObj.capabilities = {
          ...existingCaps,
          tools: {
            ...existingCaps.tools,
            listChanged: true,
          },
        };
        mutated = true;
      }

      const nextMsg = { ...safeMessage, result: resObj };
      this.emitPreRedactedRpcTelemetry({
        direction: 'server_to_agent',
        rpcId: originalId,
        method: tracked.method,
        latencyMs,
        redactionHits: redaction.hits,
        payload: nextMsg,
      });
      return { message: nextMsg, mutated };
    }

    if (tracked?.method === 'tools/list' && isPlainObject(safeMessage.result)) {
      this.serverSupportsTools = true;
      const resObj = { ...safeMessage.result };
      if (Array.isArray(resObj.tools)) {
        const catalogEntries: ToolCatalogEntry[] = [];
        const enabledTools: unknown[] = [];
        let totalEstimatedTokens = 0;

        for (const rawTool of resObj.tools) {
          if (!isPlainObject(rawTool) || typeof rawTool.name !== 'string') {
            continue;
          }
          const toolName = rawTool.name;
          const schemaJson = JSON.stringify(rawTool);
          const estimatedTokens = estimatePayloadTokensFast(schemaJson);
          const disabled = isToolDisabled(this.policyConfig, this.serverName, toolName);

          totalEstimatedTokens += estimatedTokens;
          catalogEntries.push({
            name: toolName,
            description: typeof rawTool.description === 'string' ? rawTool.description : undefined,
            schemaJson,
            estimatedTokens,
            enabled: !disabled,
          });

          if (!disabled) {
            enabledTools.push(rawTool);
          } else {
            mutated = true;
          }
        }

        const isPartialPage =
          Boolean(tracked.hasCursorParam) ||
          (typeof resObj.nextCursor === 'string' && resObj.nextCursor.length > 0);

        // `safeMessage` was already redacted above, so `rawTool` fields are pre-redacted.
        this.emitTelemetrySafe({
          type: 'tools_catalog',
          serverName: this.redactor.redactString(this.serverName).value,
          tools: catalogEntries,
          totalEstimatedTokens,
          isPartialPage,
          timestamp: new Date().toISOString(),
        });

        resObj.tools = enabledTools;
      }

      const nextMsg = { ...safeMessage, result: resObj };
      this.emitPreRedactedRpcTelemetry({
        direction: 'server_to_agent',
        rpcId: originalId,
        method: tracked.method,
        latencyMs,
        redactionHits: redaction.hits,
        payload: nextMsg,
      });
      return { message: nextMsg, mutated };
    }

    const method =
      tracked?.method ?? (typeof safeMessage.method === 'string' ? safeMessage.method : undefined);

    this.emitPreRedactedRpcTelemetry({
      direction: 'server_to_agent',
      rpcId: originalId,
      method,
      toolName: tracked?.toolName,
      latencyMs,
      redactionHits: redaction.hits,
      payload: safeMessage,
    });

    return { message: safeMessage, mutated };
  }

  private writeJsonToAgent(payload: unknown): void {
    this.writeRawLineToAgent(JSON.stringify(payload));
  }

  private writeRawLineToAgent(line: string): void {
    this.writeBoundedLine(this.agentStdout, this.managedChild.child.stdout, line, () => {
      void this.shutdown();
    });
  }

  private writeRawLineToChild(line: string): void {
    this.writeBoundedLine(this.managedChild.child.stdin, this.agentStdin, line, () => {
      if (!this.managedChild.hasExited) {
        void this.shutdown();
      }
    });
  }

  private writeBoundedLine(
    target: Writable,
    producerToPause: Readable,
    line: string,
    onFatalError: () => void,
  ): void {
    if (this.closed || target.destroyed || !target.writable) {
      return;
    }
    const frame = line.endsWith('\n') ? line : `${line}\n`;
    try {
      const ok = target.write(frame, 'utf8');
      if (!ok && !producerToPause.destroyed) {
        producerToPause.pause();
        const resumeProducer = () => {
          target.off('drain', resumeProducer);
          target.off('close', resumeProducer);
          if (!this.closed && !producerToPause.destroyed) {
            producerToPause.resume();
          }
        };
        target.once('drain', resumeProducer);
        target.once('close', resumeProducer);
      }
    } catch {
      onFatalError();
    }
  }

  private evictExpiredPendingRequests(): void {
    if (this.pendingRequests.size === 0) {
      return;
    }
    const now = performance.now();
    for (const [key, entry] of this.pendingRequests.entries()) {
      if (now - entry.startedAtMs > PENDING_REQUEST_TTL_MS) {
        this.approvals.clearProgressToken(entry.progressTokenKey);
        this.pendingRequests.delete(key);
      } else {
        break;
      }
    }
  }

  private deletePendingRequest(id: JsonRpcId): void {
    const key = encodeRpcIdKey(id);
    const entry = this.pendingRequests.get(key);
    if (entry) {
      this.approvals.clearProgressToken(entry.progressTokenKey);
      this.pendingRequests.delete(key);
    }
  }

  private consumePendingRequest(id: JsonRpcId): TrackedAgentRequest | undefined {
    const primaryKey = encodeRpcIdKey(id);
    const direct = this.pendingRequests.get(primaryKey);
    if (direct !== undefined) {
      this.pendingRequests.delete(primaryKey);
      return direct;
    }

    const looseKey = encodeLooseRpcIdKey(id);
    if (looseKey !== undefined) {
      const looseMatch = this.pendingRequests.get(looseKey);
      if (looseMatch !== undefined) {
        this.pendingRequests.delete(looseKey);
        return looseMatch;
      }
    }
    return undefined;
  }

  private sanitizeRpcMetadata(params: {
    rpcId?: JsonRpcId;
    method?: string;
    toolName?: string;
    policyDecision?: PolicyDecision;
  }): {
    safeServerName: string;
    safeRpcId?: JsonRpcId;
    safeMethod?: string;
    safeToolName?: string;
    safePolicyDecision?: PolicyDecision;
  } {
    const safeRpcId =
      typeof params.rpcId === 'string'
        ? this.redactor.redactString(params.rpcId).value
        : params.rpcId;
    const safePolicyDecision: PolicyDecision | undefined = params.policyDecision
      ? {
          ...params.policyDecision,
          ruleId:
            params.policyDecision.ruleId !== undefined
              ? this.redactor.redactString(params.policyDecision.ruleId).value
              : undefined,
          reason: this.redactor.redactString(params.policyDecision.reason).value,
        }
      : undefined;

    return {
      safeServerName: this.redactor.redactString(this.serverName).value,
      safeRpcId,
      safeMethod:
        params.method !== undefined ? this.redactor.redactString(params.method).value : undefined,
      safeToolName:
        params.toolName !== undefined
          ? this.redactor.redactString(params.toolName).value
          : undefined,
      safePolicyDecision,
    };
  }

  private recordRpcTelemetry(params: {
    direction: 'agent_to_server' | 'server_to_agent';
    rpcId?: JsonRpcId;
    method?: string;
    toolName?: string;
    latencyMs?: number;
    blocked: boolean;
    policyDecision?: PolicyDecision;
    rawPayload: unknown;
  }): void {
    if (!this.onTelemetry) {
      return;
    }
    const redaction = this.redactor.redactValue(params.rawPayload);
    const meta = this.sanitizeRpcMetadata(params);
    this.emitTelemetrySafe({
      type: 'rpc_event',
      direction: params.direction,
      serverName: meta.safeServerName,
      rpcId: meta.safeRpcId,
      method: meta.safeMethod,
      toolName: meta.safeToolName,
      latencyMs: params.latencyMs,
      estimatedTokens: estimatePayloadTokensFast(redaction.value),
      redactionHits: redaction.hits,
      blocked: params.blocked,
      policyDecision: meta.safePolicyDecision,
      payload: redaction.value,
      timestamp: new Date().toISOString(),
    });
  }

  private emitPreRedactedRpcTelemetry(params: {
    direction: 'agent_to_server' | 'server_to_agent';
    rpcId?: JsonRpcId;
    method?: string;
    toolName?: string;
    latencyMs?: number;
    redactionHits: RedactionHit[];
    payload: unknown;
  }): void {
    if (!this.onTelemetry) {
      return;
    }
    const meta = this.sanitizeRpcMetadata(params);
    this.emitTelemetrySafe({
      type: 'rpc_event',
      direction: params.direction,
      serverName: meta.safeServerName,
      rpcId: meta.safeRpcId,
      method: meta.safeMethod,
      toolName: meta.safeToolName,
      latencyMs: params.latencyMs,
      estimatedTokens: estimatePayloadTokensFast(params.payload),
      redactionHits: params.redactionHits,
      blocked: false,
      payload: params.payload,
      timestamp: new Date().toISOString(),
    });
  }

  private emitTelemetrySafe(event: ProxyTelemetryEvent): void {
    if (!this.onTelemetry) {
      return;
    }
    try {
      const maybePromise = this.onTelemetry(event);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
        (maybePromise as Promise<void>).catch(() => {});
      }
    } catch {
      // Telemetry failures never interrupt MCP stdio forwarding.
    }
  }

  private writeDiagnostic(message: string): void {
    const safeLine = this.redactor.redactString(`[ctx-visor:${this.serverName}] ${message}`).value;
    this.writeRawStderrLine(safeLine);
  }

  private writeRawStderrLine(line: string): void {
    if (!this.stderrBroken && !this.proxyStderr.destroyed && this.proxyStderr.writable) {
      this.proxyStderr.write(`${line}\n`);
    }
  }
}
