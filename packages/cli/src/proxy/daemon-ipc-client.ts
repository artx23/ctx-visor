import { randomUUID } from 'node:crypto';
import type WebSocketType from 'ws';
import { SecretRedactor } from '../engines/secret-redactor.js';
import {
  IPC_PROTOCOL_VERSION,
  type ProxyToDaemonMessage,
} from '../shared/ipc-protocol.js';
import { parseDaemonToProxyMessage } from '../shared/ipc-validators.js';
import { getVisorPaths, resolveVisorHome } from '../shared/paths.js';
import type { DaemonMeta, PolicyConfig } from '../shared/protocol.js';
import type {
  ApprovalRequest,
  ApprovalResolution,
  ProxyTelemetryEvent,
} from './stdio-proxy.js';
import type { ChildExitInfo } from './zombie-reaper.js';

const WS_OPEN_STATE = 1;
const MAX_BUFFERED_EVENTS = 256;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const INITIAL_BACKOFF_MS = 100;
const MAX_BACKOFF_MS = 4_000;
const DEFAULT_APPROVAL_CONNECT_WAIT_MS = 1_800;
const TOTAL_CLOSE_DEADLINE_MS = 3_000;

interface BufferedTelemetryItem {
  serialized: string;
  bytes: number;
}

interface DeferredDaemonModules {
  ws: typeof import('ws');
  lockManager: typeof import('../daemon/lock-manager.js');
  autostart: typeof import('../daemon/autostart.js');
}

export interface DaemonIpcClientOptions {
  serverName: string;
  command: string;
  commandArgs: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  autoStartDaemon?: boolean;
  approvalConnectWaitMs?: number;
  getChildPid?: () => number | undefined;
  onPolicyUpdated?: (config?: PolicyConfig) => void;
  onKillRequested?: (reason?: string) => void;
}

export class DaemonIpcClient {
  public readonly sessionId: string = randomUUID();

  private readonly serverName: string;
  private readonly safeCommand: string;
  private readonly safeCommandArgs: string[];
  private readonly safeCwd: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDir: string;
  private readonly metaFile: string;
  private readonly autoStartDaemon: boolean;
  private readonly approvalConnectWaitMs: number;
  private readonly startedAt = new Date().toISOString();
  private readonly getChildPid: (() => number | undefined) | undefined;
  private readonly onPolicyUpdated: ((config?: PolicyConfig) => void) | undefined;
  private readonly onKillRequested: ((reason?: string) => void) | undefined;

  private readonly telemetryBuffer: BufferedTelemetryItem[] = [];
  private bufferedBytes = 0;

  private readonly pendingApprovals = new Map<
    string,
    (resolution: ApprovalResolution) => void
  >();
  private readonly connectWaiters = new Set<(connected: boolean) => void>();

  private deferredModulesPromise: Promise<DeferredDaemonModules> | undefined;
  private socket: WebSocketType | undefined;
  private isSocketReady = false;
  private connecting = false;
  private disposed = false;
  private closePromise: Promise<void> | undefined;
  private backoffMs = INITIAL_BACKOFF_MS;
  private reconnectTimer: NodeJS.Timeout | undefined;

  public constructor(options: DaemonIpcClientOptions) {
    const argvRedactor = new SecretRedactor();
    this.serverName = argvRedactor.redactString(options.serverName).value;
    this.safeCommand = argvRedactor.redactString(options.command).value;
    this.safeCommandArgs = argvRedactor.redactCommandArgs(options.commandArgs);
    this.safeCwd =
      options.cwd !== undefined ? argvRedactor.redactString(options.cwd).value : undefined;

    this.env = options.env ?? process.env;
    this.homeDir = resolveVisorHome(this.env);
    this.metaFile = getVisorPaths(this.homeDir).daemonMetaFile;
    this.autoStartDaemon = options.autoStartDaemon ?? true;
    this.approvalConnectWaitMs =
      options.approvalConnectWaitMs ?? DEFAULT_APPROVAL_CONNECT_WAIT_MS;
    this.getChildPid = options.getChildPid;
    this.onPolicyUpdated = options.onPolicyUpdated;
    this.onKillRequested = options.onKillRequested;
  }

  public start(): void {
    if (this.disposed) {
      return;
    }
    const immediate = setImmediate(() => {
      void this.connectOnce();
    });
    immediate.unref();
  }

  public get connected(): boolean {
    return (
      this.isSocketReady &&
      this.socket !== undefined &&
      this.socket.readyState === WS_OPEN_STATE
    );
  }

  public sendTelemetry(event: ProxyTelemetryEvent): void {
    if (this.disposed) {
      return;
    }

    const envelope: ProxyToDaemonMessage = {
      type: 'proxy_telemetry',
      sessionId: this.sessionId,
      event,
    };

    let serialized: string;
    try {
      serialized = JSON.stringify(envelope);
    } catch {
      return;
    }

    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > MAX_BUFFERED_BYTES) {
      return;
    }

    if (
      this.connected &&
      this.socket &&
      this.telemetryBuffer.length === 0 &&
      this.socket.bufferedAmount + bytes <= MAX_BUFFERED_BYTES
    ) {
      try {
        this.socket.send(serialized);
        return;
      } catch {
        // Fall back to bounded queue.
      }
    }

    this.enqueueBufferedFrame(serialized, bytes);
  }

  public async requestApproval(
    request: ApprovalRequest,
    signal: AbortSignal,
  ): Promise<ApprovalResolution> {
    if (this.disposed || signal.aborted) {
      return { approved: false, reason: 'Approval cancelled.' };
    }

    if (!this.connected) {
      const becameReady = await this.waitForConnection(this.approvalConnectWaitMs, signal);
      if (!becameReady || !this.connected) {
        return {
          approved: false,
          reason: 'Local ctx-visor daemon is offline; manual approval unavailable.',
        };
      }
    }

    return new Promise<ApprovalResolution>((resolveApproval) => {
      let settled = false;

      const finish = (resolution: ApprovalResolution) => {
        if (settled) {
          return;
        }
        settled = true;
        this.pendingApprovals.delete(request.requestId);
        signal.removeEventListener('abort', onAbort);
        resolveApproval(resolution);
      };

      const onAbort = () => {
        this.sendControlMessage({
          type: 'proxy_approval_cancel',
          sessionId: this.sessionId,
          requestId: request.requestId,
          reason: 'Approval request cancelled or timed out in proxy.',
        });
        finish({ approved: false, reason: 'Approval cancelled.' });
      };

      if (signal.aborted) {
        finish({ approved: false, reason: 'Approval cancelled.' });
        return;
      }

      this.pendingApprovals.set(request.requestId, finish);
      signal.addEventListener('abort', onAbort, { once: true });

      const sent = this.sendControlMessage({
        type: 'proxy_approval_request',
        sessionId: this.sessionId,
        request,
      });

      if (!sent) {
        finish({
          approved: false,
          reason: 'Unable to transmit approval request to local ctx-visor daemon.',
        });
      }
    });
  }

  public close(exitInfo?: ChildExitInfo): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closePromise = this.performCloseWithSingleDeadline(exitInfo);
    return this.closePromise;
  }

  private async performCloseWithSingleDeadline(exitInfo?: ChildExitInfo): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }

    let hardDeadlineTimer: NodeJS.Timeout | undefined;
    const deadlinePromise = new Promise<'deadline'>((resolveDeadline) => {
      hardDeadlineTimer = setTimeout(() => resolveDeadline('deadline'), TOTAL_CLOSE_DEADLINE_MS);
    });

    const gracefulSequence = (async (): Promise<'done'> => {
      if (!this.isSocketReady && this.telemetryBuffer.length > 0 && this.autoStartDaemon) {
        if (!this.connecting) {
          void this.connectOnce();
        }
        while (!this.isSocketReady && (this.connecting || this.reconnectTimer !== undefined)) {
          if (this.reconnectTimer !== undefined) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
            void this.connectOnce();
          }
          if (!this.isSocketReady && this.connecting) {
            await new Promise<void>((resolveConnect) => {
              const onSettled = () => {
                this.connectWaiters.delete(onSettled);
                resolveConnect();
              };
              this.connectWaiters.add(onSettled);
            });
          }
        }
      }

      this.disposed = true;
      this.notifyConnectWaiters(false);
      this.failAllPendingApprovals('MCP proxy session closed.');

      const activeSocket = this.socket;
      if (!activeSocket) {
        this.telemetryBuffer.length = 0;
        this.bufferedBytes = 0;
        return 'done';
      }

      if (activeSocket.readyState === WS_OPEN_STATE) {
        this.flushBufferedTelemetry();
        await new Promise<void>((resolveSend) => {
          try {
            const statusMsg: ProxyToDaemonMessage = {
              type: 'proxy_child_status',
              sessionId: this.sessionId,
              childPid: this.getChildPid?.(),
              status: 'exited',
              exitCode: exitInfo?.code ?? null,
              exitSignal: exitInfo?.signal ?? null,
              timestamp: new Date().toISOString(),
            };
            activeSocket.send(JSON.stringify(statusMsg), () => resolveSend());
          } catch {
            resolveSend();
          }
        });
      }

      await new Promise<void>((resolveSocketClose) => {
        activeSocket.once('close', () => resolveSocketClose());
        try {
          activeSocket.close(1000, 'Proxy session exited');
        } catch {
          resolveSocketClose();
        }
      });

      return 'done';
    })();

    try {
      const winner = await Promise.race([gracefulSequence, deadlinePromise]);
      if (winner === 'deadline') {
        this.disposed = true;
        this.notifyConnectWaiters(false);
        this.failAllPendingApprovals('MCP proxy session closed.');
        try {
          this.socket?.terminate();
        } catch {
          // Ignore terminate error.
        }
      }
    } finally {
      if (hardDeadlineTimer !== undefined) {
        clearTimeout(hardDeadlineTimer);
      }
      this.disposed = true;
      this.socket = undefined;
      this.isSocketReady = false;
      this.telemetryBuffer.length = 0;
      this.bufferedBytes = 0;
    }
  }

  private loadDeferredModules(): Promise<DeferredDaemonModules> {
    if (!this.deferredModulesPromise) {
      this.deferredModulesPromise = Promise.all([
        import('ws'),
        import('../daemon/lock-manager.js'),
        import('../daemon/autostart.js'),
      ]).then(([ws, lockManager, autostart]) => ({ ws, lockManager, autostart }));
    }
    return this.deferredModulesPromise;
  }

  private async resolveTargetDaemon(mods: DeferredDaemonModules): Promise<DaemonMeta | undefined> {
    const existing = mods.lockManager.readDaemonMeta(this.metaFile);
    if (existing && (await mods.lockManager.probeDaemonHealth(existing, 350))) {
      return existing;
    }

    if (!this.autoStartDaemon || this.disposed) {
      return undefined;
    }

    try {
      return await mods.autostart.ensureDaemonRunning({
        env: this.env,
        homeDir: this.homeDir,
        unrefTimers: true,
      });
    } catch {
      return undefined;
    }
  }

  private async connectOnce(): Promise<void> {
    if (this.disposed || this.connecting || this.isSocketReady) {
      return;
    }

    this.connecting = true;

    try {
      const mods = await this.loadDeferredModules();
      const meta = await this.resolveTargetDaemon(mods);

      if (this.disposed || !meta) {
        this.connecting = false;
        this.notifyConnectWaiters(false);
        this.scheduleReconnect();
        return;
      }

      const WebSocketCtor = mods.ws.WebSocket;
      const wsUrl = `ws://127.0.0.1:${meta.port}/ws/proxy`;
      const socket = new WebSocketCtor(wsUrl, {
        headers: {
          Host: `127.0.0.1:${meta.port}`,
          Authorization: `Bearer ${meta.token}`,
        },
        handshakeTimeout: 1_500,
      });

      this.socket = socket;

      socket.on('open', () => {
        if (this.disposed || this.socket !== socket) {
          socket.terminate();
          return;
        }
        this.connecting = false;
        this.isSocketReady = true;
        this.backoffMs = INITIAL_BACKOFF_MS;

        this.sendControlMessage({
          type: 'proxy_hello',
          protocolVersion: IPC_PROTOCOL_VERSION,
          sessionId: this.sessionId,
          serverName: this.serverName,
          proxyPid: process.pid,
          parentPid: process.ppid > 0 ? process.ppid : undefined,
          childPid: this.getChildPid?.(),
          command: this.safeCommand,
          commandArgs: this.safeCommandArgs,
          cwd: this.safeCwd,
          startedAt: this.startedAt,
        });
        this.flushBufferedTelemetry();
        this.notifyConnectWaiters(true);
      });

      socket.on('message', (rawData) => {
        if (this.disposed || this.socket !== socket) {
          return;
        }
        try {
          const text =
            typeof rawData === 'string'
              ? rawData
              : Buffer.isBuffer(rawData)
                ? rawData.toString('utf8')
                : Array.isArray(rawData)
                  ? Buffer.concat(rawData).toString('utf8')
                  : Buffer.from(rawData).toString('utf8');
          const parsed = parseDaemonToProxyMessage(JSON.parse(text));
          if (!parsed) {
            return;
          }
          this.handleDaemonMessage(parsed);
        } catch {
          // Never allow malformed daemon frames to interrupt MCP stdio proxying.
        }
      });

      socket.on('close', () => {
        if (this.socket === socket) {
          this.socket = undefined;
          this.isSocketReady = false;
          this.connecting = false;
        }
        this.notifyConnectWaiters(false);
        this.failAllPendingApprovals('Connection to local ctx-visor daemon lost during approval.');
        this.scheduleReconnect();
      });

      socket.on('error', () => {
        // Handled by 'close' event.
      });
    } catch {
      this.connecting = false;
      this.notifyConnectWaiters(false);
      this.scheduleReconnect();
    }
  }

  private handleDaemonMessage(
    msg: NonNullable<ReturnType<typeof parseDaemonToProxyMessage>>,
  ): void {
    if (msg.type === 'daemon_welcome' || msg.type === 'policy_updated') {
      this.onPolicyUpdated?.(msg.policyConfig);
      return;
    }

    if (msg.type === 'approval_resolved') {
      const resolver = this.pendingApprovals.get(msg.requestId);
      if (resolver) {
        resolver({
          approved: msg.approved === true,
          reason: msg.reason,
        });
      }
      return;
    }

    if (msg.type === 'kill_session') {
      if (msg.sessionId === this.sessionId) {
        this.onKillRequested?.(msg.reason);
      }
    }
  }

  private enqueueBufferedFrame(serialized: string, bytes: number): void {
    while (
      this.telemetryBuffer.length >= MAX_BUFFERED_EVENTS ||
      (this.telemetryBuffer.length > 0 && this.bufferedBytes + bytes > MAX_BUFFERED_BYTES)
    ) {
      const evicted = this.telemetryBuffer.shift();
      if (evicted) {
        this.bufferedBytes = Math.max(0, this.bufferedBytes - evicted.bytes);
      }
    }
    this.telemetryBuffer.push({ serialized, bytes });
    this.bufferedBytes += bytes;
  }

  private flushBufferedTelemetry(): void {
    if (!this.connected || !this.socket || this.telemetryBuffer.length === 0) {
      return;
    }
    while (this.telemetryBuffer.length > 0) {
      const item = this.telemetryBuffer[0]!;
      if (this.socket.bufferedAmount + item.bytes > MAX_BUFFERED_BYTES) {
        break;
      }
      try {
        this.socket.send(item.serialized);
        this.telemetryBuffer.shift();
        this.bufferedBytes = Math.max(0, this.bufferedBytes - item.bytes);
      } catch {
        break;
      }
    }
  }

  private sendControlMessage(msg: ProxyToDaemonMessage): boolean {
    if (!this.connected || !this.socket) {
      return false;
    }
    try {
      this.socket.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  private waitForConnection(timeoutMs: number, signal: AbortSignal): Promise<boolean> {
    if (this.connected) {
      return Promise.resolve(true);
    }
    if (this.disposed || signal.aborted || timeoutMs <= 0) {
      return Promise.resolve(false);
    }

    if (!this.connecting) {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
      }
      void this.connectOnce();
    }

    return new Promise<boolean>((resolveWait) => {
      let settled = false;

      const finish = (ready: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.connectWaiters.delete(onConnectAttemptDone);
        signal.removeEventListener('abort', onAbort);
        resolveWait(ready);
      };

      const onConnectAttemptDone = (connected: boolean) => {
        if (connected || !this.autoStartDaemon) {
          finish(connected);
        }
      };

      const onAbort = () => {
        finish(false);
      };

      const timer = setTimeout(() => {
        finish(this.connected);
      }, timeoutMs);
      timer.unref();

      this.connectWaiters.add(onConnectAttemptDone);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private notifyConnectWaiters(connected: boolean): void {
    for (const waiter of Array.from(this.connectWaiters)) {
      waiter(connected);
    }
  }

  private failAllPendingApprovals(reason: string): void {
    for (const resolver of Array.from(this.pendingApprovals.values())) {
      resolver({ approved: false, reason });
    }
    this.pendingApprovals.clear();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer || this.connecting || this.isSocketReady) {
      return;
    }
    const jitter = Math.floor(Math.random() * 40);
    const delay = this.backoffMs + jitter;
    this.backoffMs = Math.min(MAX_BACKOFF_MS, Math.round(this.backoffMs * 1.8));

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connectOnce();
    }, delay);
    this.reconnectTimer.unref();
  }
}
