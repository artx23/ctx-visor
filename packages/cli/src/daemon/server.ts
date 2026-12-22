import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs';
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, dirname, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { setImmediate as nextEventLoopTurn, setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  createFailClosedPolicyConfig,
  isToolDisabled,
  loadPolicyConfig,
  PolicyDegradedError,
  savePolicyConfigAtomic,
  setServerEnabled,
  setToolEnabled,
  updatePolicyConfigAtomic,
  validatePolicyConfigInput,
} from '../engines/policy-store.js';
import { SecretRedactor } from '../engines/secret-redactor.js';
import type { ApprovalResolution, ProxyTelemetryEvent } from '../proxy/stdio-proxy.js';
import { formatErrorMessage, getErrnoCode } from '../shared/errors.js';
import {
  IPC_PROTOCOL_VERSION,
  type DaemonToProxyMessage,
  type DaemonToUiMessage,
  type PendingApprovalItem,
  type ProxyToDaemonMessage,
  type ServerSummaryRecord,
  type StoredRpcEventRecord,
  type StudioSnapshot,
} from '../shared/ipc-protocol.js';
import { parseProxyToDaemonMessage } from '../shared/ipc-validators.js';
import { getVisorPaths, resolveVisorHome, type VisorPaths } from '../shared/paths.js';
import type { CustomRedactionPattern, DaemonMeta, PolicyConfig } from '../shared/protocol.js';
import { CTX_VISOR_VERSION, DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from '../shared/version.js';
import { DaemonApprovalQueue } from './approval-queue.js';
import { handleDaemonHttpRequest, type DaemonHttpController } from './http-router.js';
import {
  probeDaemonHealth,
  readDaemonMeta,
  releaseDaemonLockIfOwned,
  removeDaemonMetaIfOwned,
  tryAcquireDaemonLock,
  writeDaemonMetaAtomic,
} from './lock-manager.js';
import {
  DaemonAuthManager,
  generateDaemonAuthToken,
  isAllowedLoopbackHost,
  isAllowedLoopbackOrigin,
  WS_PROTOCOL_V1,
} from './security.js';
import { SqliteStorage, type ProfiledToolInput } from './storage-sqlite.js';
import { TokenProfiler } from './token-profiler.js';
import {
  LocalSessionManager,
  resolveSessionReaderRoots,
  type SessionReaderRoots,
} from './session-reader/local-session-manager.js';
import {
  createDefaultVisorSettings,
  loadVisorSettings,
  saveVisorSettingsAtomic,
  type VisorSettings,
} from './visor-settings.js';

const MAX_WS_PAYLOAD_BYTES = 34 * 1024 * 1024;
const MAX_UI_BUFFERED_BYTES = 4 * 1024 * 1024;
const MAX_QUEUED_TELEMETRY_ITEMS = 512;
const MAX_QUEUED_TELEMETRY_BYTES = 16 * 1024 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 25_000;
const LOCAL_SESSIONS_POLL_INTERVAL_MS = 2_500;
const LOCAL_SESSIONS_SNAPSHOT_MIN_REFRESH_MS = 750;
/** The longest a session scan keeps approvals and other requests waiting, give or take one step. */
const LOCAL_SESSIONS_SCAN_SLICE_MS = 10;
const LOCAL_SESSIONS_PROGRESS_INTERVAL_MS = 400;
const POLICY_WATCH_DEBOUNCE_MS = 50;
const DEFAULT_DAEMON_IDLE_EXIT_MS = 15 * 60_000;
const SOCKET_CLOSE_DEADLINE_MS = 1_000;
const TELEMETRY_DRAIN_DEADLINE_MS = 2_000;

export class DaemonContentionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'DaemonContentionError';
  }
}

interface ConnectedProxySession {
  socket: WebSocket;
  sessionId?: string;
  serverName?: string;
  alive: boolean;
  exitedCleanly: boolean;
}

interface ConnectedUiClient {
  socket: WebSocket;
  alive: boolean;
  sessionToken: string;
}

interface QueuedTelemetryWork {
  sessionId?: string;
  event: ProxyTelemetryEvent;
  approxBytes: number;
}

export interface DaemonServerOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  port?: number;
  authToken?: string;
  handoffLockNonce?: string;
  uiDistDir?: string;
  ringBufferMaxEvents?: number;
  ringBufferMaxBytes?: number;
  idleExitMs?: number;
  minApprovalTimeoutMs?: number;
  sessionReaderRoots?: SessionReaderRoots;
}

function resolveDefaultUiDistDir(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, 'ui'),
    resolve(here, '../dist/ui'),
    resolve(here, '../../dist/ui'),
    resolve(here, '../../../ui/dist'),
  ];
  for (const candidate of candidates) {
    if (existsSync(resolve(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return undefined;
}

function rejectUpgradeSocket(socket: Duplex, statusCode: number, reason: string): void {
  const body = `${reason}\n`;
  try {
    socket.end(
      `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  } catch {
    socket.destroy();
  }
}

function decodeWsData(rawData: unknown): string {
  if (typeof rawData === 'string') {
    return rawData;
  }
  if (Buffer.isBuffer(rawData)) {
    return rawData.toString('utf8');
  }
  if (Array.isArray(rawData)) {
    return Buffer.concat(rawData.filter((item): item is Buffer => Buffer.isBuffer(item))).toString(
      'utf8',
    );
  }
  if (rawData instanceof ArrayBuffer) {
    return Buffer.from(rawData).toString('utf8');
  }
  return String(rawData);
}

function sendWsJson(socket: WebSocket, payload: DaemonToProxyMessage | DaemonToUiMessage): void {
  if (socket.readyState === WebSocket.OPEN) {
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      // Ignore send failure on closing socket.
    }
  }
}

function yieldImmediate(): Promise<void> {
  return new Promise((resolveYield) => {
    setImmediate(resolveYield);
  });
}

export class DaemonServer {
  private readonly env: NodeJS.ProcessEnv;
  private readonly paths: VisorPaths;
  private readonly requestedPort: number;
  private readonly allowEphemeralPortFallback: boolean;
  private readonly authToken: string;
  private readonly authManager: DaemonAuthManager;
  private readonly handoffLockNonce: string | undefined;
  private readonly uiDistDir: string | undefined;
  private readonly ringBufferMaxEvents: number | undefined;
  private readonly ringBufferMaxBytes: number | undefined;
  private readonly idleExitMs: number | undefined;
  private readonly minApprovalTimeoutMs: number | undefined;
  private readonly sessionReaderRoots: SessionReaderRoots;

  private storage: SqliteStorage | undefined;
  private profiler: TokenProfiler | undefined;
  private approvalQueue: DaemonApprovalQueue | undefined;
  private localSessionManager: LocalSessionManager;
  private visorSettings: VisorSettings = createDefaultVisorSettings();
  private lastLocalSessionRefreshMs = 0;
  private lastLocalSessionBroadcastHash = '';
  private localSessionScan: Promise<void> | null = null;
  private redactor: SecretRedactor = new SecretRedactor();
  private policyConfig: PolicyConfig;
  private hadPolicyFileOnDisk = false;
  private policyDegraded = false;
  private lastValidCustomPatterns: CustomRedactionPattern[] = [];

  private httpServer: HttpServer | undefined;
  private proxyWss: WebSocketServer | undefined;
  private uiWss: WebSocketServer | undefined;
  private policyWatcher: FSWatcher | undefined;
  private policyDebounceTimer: NodeJS.Timeout | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private localSessionsTimer: NodeJS.Timeout | undefined;
  private idleTimer: NodeJS.Timeout | undefined;

  private readonly proxyClients = new Set<ConnectedProxySession>();
  private readonly proxyBySessionId = new Map<string, ConnectedProxySession>();
  private readonly uiClients = new Set<ConnectedUiClient>();

  private readonly telemetryQueue: QueuedTelemetryWork[] = [];
  private queuedTelemetryBytes = 0;
  private telemetryWorkerPromise: Promise<void> | undefined;

  private lockNonce: string | undefined;
  private meta: DaemonMeta | undefined;
  private startedAt = new Date().toISOString();
  private acceptingNewWork = false;
  private storageClosed = false;
  private closePromise: Promise<void> | undefined;

  public constructor(options: DaemonServerOptions = {}) {
    this.env = options.env ?? process.env;
    const homeDir = options.homeDir ?? resolveVisorHome(this.env);
    this.paths = getVisorPaths(homeDir);

    const hasExplicitEnvPort = this.env.CTX_VISOR_DAEMON_PORT !== undefined;
    const envPort = hasExplicitEnvPort ? Number(this.env.CTX_VISOR_DAEMON_PORT) : undefined;

    this.requestedPort =
      options.port !== undefined
        ? options.port
        : envPort !== undefined && Number.isInteger(envPort) && envPort >= 0 && envPort <= 65_535
          ? envPort
          : DEFAULT_DAEMON_PORT;

    this.allowEphemeralPortFallback = options.port === undefined && !hasExplicitEnvPort;

    this.authToken = options.authToken ?? generateDaemonAuthToken();
    this.authManager = new DaemonAuthManager(this.authToken, {
      onUiSessionInvalidated: (token) => {
        this.closeUiClientsForSession(token);
      },
    });
    this.handoffLockNonce = options.handoffLockNonce ?? this.env.CTX_VISOR_LOCK_NONCE;
    this.uiDistDir = options.uiDistDir ?? resolveDefaultUiDistDir();
    this.ringBufferMaxEvents = options.ringBufferMaxEvents;
    this.ringBufferMaxBytes = options.ringBufferMaxBytes;
    this.minApprovalTimeoutMs = options.minApprovalTimeoutMs;
    this.sessionReaderRoots = resolveSessionReaderRoots(this.env, options.sessionReaderRoots);
    this.localSessionManager = new LocalSessionManager(this.sessionReaderRoots);

    const envIdle =
      this.env.CTX_VISOR_DAEMON_IDLE_EXIT_MS !== undefined
        ? Number(this.env.CTX_VISOR_DAEMON_IDLE_EXIT_MS)
        : undefined;
    if (options.idleExitMs !== undefined) {
      this.idleExitMs = options.idleExitMs > 0 ? options.idleExitMs : undefined;
    } else if (envIdle !== undefined && Number.isFinite(envIdle)) {
      this.idleExitMs = envIdle > 0 ? envIdle : undefined;
    } else {
      this.idleExitMs = DEFAULT_DAEMON_IDLE_EXIT_MS;
    }

    this.policyConfig = {
      version: 1,
      disabledTools: {},
      rules: [],
      customRedactionPatterns: [],
      approvalTimeoutMs: 35_000,
    };
  }

  public getMeta(): DaemonMeta {
    if (!this.meta) {
      throw new Error('DaemonServer has not been started.');
    }
    return { ...this.meta };
  }

  public issueOneTimeUiBootstrapCode(): { code: string; expiresAt: string } {
    return this.authManager.issueOneTimeUiBootstrapCode();
  }

  public async start(): Promise<DaemonMeta> {
    if (this.meta) {
      return this.getMeta();
    }

    mkdirSync(this.paths.homeDir, { recursive: true, mode: 0o700 });

    const existingMeta = readDaemonMeta(this.paths.daemonMetaFile);
    if (existingMeta && (await probeDaemonHealth(existingMeta))) {
      throw new DaemonContentionError(
        `Daemon already running on 127.0.0.1:${existingMeta.port} (pid ${existingMeta.pid}).`,
      );
    }

    const lockAttempt = tryAcquireDaemonLock(this.paths.daemonLockFile, 'daemon', {
      handoffNonce: this.handoffLockNonce,
    });
    if (!lockAttempt.acquired) {
      throw new DaemonContentionError('Another daemon startup holds daemon.lock.');
    }
    this.lockNonce = lockAttempt.nonce;

    try {
      this.visorSettings = loadVisorSettings(this.paths.settingsFile);

      const loadedPolicies = loadPolicyConfig({
        policiesFile: this.paths.policiesFile,
        env: this.env,
      });
      this.hadPolicyFileOnDisk = loadedPolicies.exists;
      this.policyDegraded = loadedPolicies.corrupted;
      this.policyConfig = loadedPolicies.config;
      this.lastValidCustomPatterns = [...loadedPolicies.config.customRedactionPatterns];
      this.redactor = new SecretRedactor({
        customPatterns: this.lastValidCustomPatterns,
      });

      this.profiler = new TokenProfiler();
      this.storage = new SqliteStorage({
        dbPath: this.paths.stateDbFile,
        maxEvents: this.ringBufferMaxEvents,
        maxBytes: this.ringBufferMaxBytes,
        customRedactionPatterns: this.lastValidCustomPatterns,
      });
      this.storage.reconcileStaleSessionsOnBoot();
      this.storage.syncDisabledToolsFromPolicy(this.policyConfig);
      this.storageClosed = false;

      this.approvalQueue = new DaemonApprovalQueue({
        minTimeoutMs: this.minApprovalTimeoutMs,
        onResolved: (info) => {
          let record;
          if (this.acceptingNewWork && this.storage && !this.storageClosed) {
            try {
              record = this.storage.recordApprovalDecision({
                requestId: info.requestId,
                sessionId: info.sessionId,
                serverName: info.serverName,
                toolName: info.toolName,
                approved: info.approved,
                outcome: info.outcome,
                reason: info.reason,
                ruleId: info.ruleId,
              });
            } catch {
              // Best-effort approval history persistence.
            }
          }
          this.broadcastToUi({
            type: 'approval_resolved',
            requestId: info.requestId,
            approved: info.approved,
            reason: info.reason,
            pendingCount: info.pendingCount,
            record,
          });
        },
      });

      this.proxyWss = new WebSocketServer({
        noServer: true,
        maxPayload: MAX_WS_PAYLOAD_BYTES,
        handleProtocols: () => false,
      });
      this.uiWss = new WebSocketServer({
        noServer: true,
        maxPayload: MAX_WS_PAYLOAD_BYTES,
        handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL_V1) ? WS_PROTOCOL_V1 : false),
      });

      this.proxyWss.on('connection', (socket) => this.handleProxyConnection(socket));
      this.uiWss.on('connection', (socket: WebSocket, sessionToken: string) =>
        this.handleUiConnection(socket, sessionToken),
      );

      const boundPort = await this.listenWithFallback();
      this.startedAt = new Date().toISOString();
      this.acceptingNewWork = true;
      this.meta = {
        pid: process.pid,
        host: DEFAULT_DAEMON_HOST,
        port: boundPort,
        token: this.authToken,
        startedAt: this.startedAt,
        version: CTX_VISOR_VERSION,
      };

      writeDaemonMetaAtomic(this.paths.daemonMetaFile, this.meta);
      this.startPoliciesWatcher();
      this.startHeartbeat();
      this.startLocalSessionsPoller();
      this.resetIdleTimer();

      return this.getMeta();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  public close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.acceptingNewWork = false;
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  public async flushTelemetry(): Promise<void> {
    if (this.telemetryWorkerPromise) {
      await this.telemetryWorkerPromise;
    }
  }

  public getSnapshot(): StudioSnapshot {
    const storage = this.requireStorage();
    const pendingApprovals = this.approvalQueue?.listPending() ?? [];
    const servers = storage.listServers();
    const sessions = storage.listSessions(100);
    const recentEvents = storage.listRpcEvents({ limit: 100 });
    const approvalHistory = storage.listApprovalDecisions(50);

    // The sessions known so far go out right away; anything newer follows as a broadcast.
    if (this.areLocalSessionsStale()) {
      void this.scanLocalSessions();
    }

    return {
      daemonPid: process.pid,
      version: CTX_VISOR_VERSION,
      startedAt: this.startedAt,
      stats: storage.getGlobalStats(pendingApprovals.length),
      servers,
      sessions,
      tools: storage.listTools(),
      recentEvents,
      pendingApprovals,
      approvalHistory,
      localSessionReader: this.localSessionManager.getStatus(
        this.visorSettings.localSessionReader,
      ),
      localSessions: this.localSessionManager.listSummaries(),
      localUsage: this.localSessionManager.listUsage(),
      policies: this.policyConfig,
    };
  }

  private async performClose(): Promise<void> {
    this.acceptingNewWork = false;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.localSessionsTimer) {
      clearInterval(this.localSessionsTimer);
      this.localSessionsTimer = undefined;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.stopPoliciesWatcher();
    this.localSessionManager.cancelScan();

    this.approvalQueue?.clearAll('Daemon shutting down.');

    // Snapshot disconnected proxy sessions before terminating sockets.
    const activeSessionIdsToDisconnect: string[] = [];
    for (const client of this.proxyClients) {
      if (client.sessionId && !client.exitedCleanly) {
        activeSessionIdsToDisconnect.push(client.sessionId);
      }
      try {
        client.socket.close(1001, 'Daemon shutting down');
      } catch {
        client.socket.terminate();
      }
    }
    for (const client of this.uiClients) {
      try {
        client.socket.close(1001, 'Daemon shutting down');
      } catch {
        client.socket.terminate();
      }
    }

    const forceTerminateTimer = setTimeout(() => {
      for (const client of this.proxyClients) {
        client.socket.terminate();
      }
      for (const client of this.uiClients) {
        client.socket.terminate();
      }
    }, SOCKET_CLOSE_DEADLINE_MS);
    forceTerminateTimer.unref();

    this.proxyWss?.close();
    this.uiWss?.close();

    if (this.httpServer?.listening) {
      const server = this.httpServer;
      await new Promise<void>((resolveClose) => {
        const httpDeadline = setTimeout(() => {
          server.closeAllConnections?.();
          resolveClose();
        }, SOCKET_CLOSE_DEADLINE_MS);
        httpDeadline.unref();
        server.close(() => {
          clearTimeout(httpDeadline);
          resolveClose();
        });
        server.closeIdleConnections?.();
      });
    }

    clearTimeout(forceTerminateTimer);

    // Drain accepted telemetry before closing SQLite so in-flight events are not discarded.
    const drainDeadline = Date.now() + TELEMETRY_DRAIN_DEADLINE_MS;
    while (this.telemetryWorkerPromise && Date.now() < drainDeadline) {
      const remainingMs = Math.max(1, drainDeadline - Date.now());
      await Promise.race([
        this.telemetryWorkerPromise,
        new Promise<void>((resolveDrain) => {
          const timer = setTimeout(resolveDrain, remainingMs);
          timer.unref();
        }),
      ]);
    }

    this.storageClosed = true;
    this.telemetryQueue.length = 0;
    this.queuedTelemetryBytes = 0;

    if (this.storage) {
      for (const sessionId of activeSessionIdsToDisconnect) {
        this.storage.updateSessionStatus({
          sessionId,
          status: 'disconnected',
        });
      }
      this.storage.close();
      this.storage = undefined;
    }

    this.proxyClients.clear();
    this.proxyBySessionId.clear();
    this.uiClients.clear();

    removeDaemonMetaIfOwned(this.paths.daemonMetaFile, process.pid);
    releaseDaemonLockIfOwned(this.paths.daemonLockFile, this.lockNonce);
  }

  private async listenWithFallback(): Promise<number> {
    try {
      return await this.tryListenOnPort(this.requestedPort);
    } catch (error: unknown) {
      if (
        getErrnoCode(error) === 'EADDRINUSE' &&
        this.allowEphemeralPortFallback &&
        this.requestedPort !== 0
      ) {
        return this.tryListenOnPort(0);
      }
      throw error;
    }
  }

  private tryListenOnPort(port: number): Promise<number> {
    return new Promise<number>((resolvePort, rejectPort) => {
      const controller = this.buildHttpController(() => this.meta?.port ?? port);
      const server = createServer((req, res) => {
        void handleDaemonHttpRequest(req, res, controller).catch(() => {
          if (!res.headersSent) {
            res.statusCode = 500;
            res.end('{"error":"Internal server error."}\n');
          } else {
            res.destroy();
          }
        });
      });

      server.on('upgrade', (req, socket, head) => {
        this.handleWsUpgrade(req, socket, head);
      });

      const onListenError = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        rejectPort(err);
      };

      const onListening = () => {
        server.off('error', onListenError);
        const addr = server.address() as AddressInfo;
        this.httpServer = server;
        resolvePort(addr.port);
      };

      server.once('error', onListenError);
      server.once('listening', onListening);
      server.listen(port, DEFAULT_DAEMON_HOST);
    });
  }

  private handleWsUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.acceptingNewWork || !this.meta || !this.proxyWss || !this.uiWss) {
      rejectUpgradeSocket(socket, 503, 'Service Unavailable');
      return;
    }

    const boundPort = this.meta.port;
    if (!isAllowedLoopbackHost(req.headers.host, boundPort)) {
      rejectUpgradeSocket(socket, 403, 'Forbidden Host');
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`).pathname;
    } catch {
      rejectUpgradeSocket(socket, 400, 'Bad Request');
      return;
    }

    if (pathname === '/ws/proxy') {
      // Native IPC connections must never originate from a browser tab.
      if (req.headers.origin !== undefined) {
        rejectUpgradeSocket(socket, 403, 'Forbidden Origin');
        return;
      }
      if (!this.authManager.verifyMasterBearer(req)) {
        rejectUpgradeSocket(socket, 401, 'Unauthorized');
        return;
      }
      this.proxyWss.handleUpgrade(req, socket, head, (ws) => {
        this.proxyWss!.emit('connection', ws, req);
      });
      return;
    }

    if (pathname === '/ws/ui') {
      // Browser Studio WebSocket connections unconditionally require a loopback Origin.
      if (!isAllowedLoopbackOrigin(req.headers.origin, boundPort, { requireOrigin: true })) {
        rejectUpgradeSocket(socket, 403, 'Forbidden Origin');
        return;
      }
      const uiAuth = this.authManager.verifyUiWebSocketUpgrade(req);
      if (!uiAuth.authorized) {
        rejectUpgradeSocket(socket, 401, 'Unauthorized');
        return;
      }
      this.uiWss.handleUpgrade(req, socket, head, (ws) => {
        this.uiWss!.emit('connection', ws, uiAuth.token);
      });
      return;
    }

    rejectUpgradeSocket(socket, 404, 'Not Found');
  }

  private handleProxyConnection(socket: WebSocket): void {
    const client: ConnectedProxySession = {
      socket,
      alive: true,
      exitedCleanly: false,
    };
    this.proxyClients.add(client);
    this.resetIdleTimer();

    sendWsJson(socket, {
      type: 'daemon_welcome',
      protocolVersion: IPC_PROTOCOL_VERSION,
      daemonPid: process.pid,
      version: CTX_VISOR_VERSION,
      policyConfig: this.policyConfig,
    });

    socket.on('pong', () => {
      client.alive = true;
    });

    socket.on('message', (rawData) => {
      if (!this.acceptingNewWork) {
        return;
      }
      this.resetIdleTimer();
      try {
        const rawText = decodeWsData(rawData);
        const rawParsed: unknown = JSON.parse(rawText);
        const validated = parseProxyToDaemonMessage(rawParsed);
        if (!validated) {
          return;
        }
        this.handleProxyMessage(client, validated, Buffer.byteLength(rawText, 'utf8'));
      } catch (err: unknown) {
        const safeErr = this.redactor.redactString(formatErrorMessage(err)).value;
        process.stderr.write(`[ctx-visor:daemon] Ignored invalid proxy message: ${safeErr}\n`);
      }
    });

    socket.on('close', () => {
      try {
        this.proxyClients.delete(client);
        if (client.sessionId && this.proxyBySessionId.get(client.sessionId) === client) {
          this.proxyBySessionId.delete(client.sessionId);
          this.approvalQueue?.cancelBySession(client.sessionId);
          if (!client.exitedCleanly && this.storage && !this.storageClosed) {
            const updated = this.storage.updateSessionStatus({
              sessionId: client.sessionId,
              status: 'disconnected',
            });
            if (updated) {
              this.broadcastToUi({
                type: 'session_updated',
                session: updated,
                stats: this.storage.getGlobalStats(this.approvalQueue?.size ?? 0),
              });
            }
          }
        }
        this.resetIdleTimer();
      } catch {
        // Never allow close cleanup errors to crash daemon.
      }
    });

    socket.on('error', () => {
      // Handled by 'close'.
    });
  }

  private handleProxyMessage(
    client: ConnectedProxySession,
    msg: ProxyToDaemonMessage,
    rawFrameBytes: number,
  ): void {
    if (!this.acceptingNewWork || !this.storage || !this.approvalQueue) {
      return;
    }

    if (msg.type === 'proxy_hello') {
      // Bind each socket to at most one sessionId and block hijacking of another live socket's session.
      if (client.sessionId !== undefined && client.sessionId !== msg.sessionId) {
        return;
      }
      const existingOwner = this.proxyBySessionId.get(msg.sessionId);
      if (existingOwner && existingOwner !== client && existingOwner.socket.readyState === WebSocket.OPEN) {
        return;
      }

      client.sessionId = msg.sessionId;
      client.serverName = msg.serverName;
      this.proxyBySessionId.set(msg.sessionId, client);

      const session = this.storage.upsertSession({
        sessionId: msg.sessionId,
        serverName: msg.serverName,
        proxyPid: msg.proxyPid,
        parentPid: msg.parentPid,
        childPid: msg.childPid,
        command: msg.command,
        commandArgs: msg.commandArgs,
        cwd: msg.cwd,
        status: 'active',
        startedAt: msg.startedAt,
      });

      this.broadcastToUi({
        type: 'session_updated',
        session,
        stats: this.storage.getGlobalStats(this.approvalQueue.size),
      });
      return;
    }

    // All post-hello messages must match this socket's authenticated sessionId.
    if (!client.sessionId || msg.sessionId !== client.sessionId) {
      return;
    }

    if (msg.type === 'proxy_child_status') {
      if (msg.status === 'exited') {
        client.exitedCleanly = true;
      }
      const updated = this.storage.updateSessionStatus({
        sessionId: client.sessionId,
        status: msg.status,
        childPid: msg.childPid,
        exitCode: msg.exitCode,
        exitSignal: msg.exitSignal,
        timestamp: msg.timestamp,
      });
      if (updated) {
        this.broadcastToUi({
          type: 'session_updated',
          session: updated,
          stats: this.storage.getGlobalStats(this.approvalQueue.size),
        });
      }
      return;
    }

    if (msg.type === 'proxy_telemetry') {
      this.enqueueTelemetryWork(client.sessionId, msg.event, rawFrameBytes);
      return;
    }

    if (msg.type === 'proxy_approval_request') {
      const enqueued = this.approvalQueue.enqueue({
        sessionId: client.sessionId,
        request: msg.request,
        redactor: this.redactor,
        onOutcome: (resolution) => {
          sendWsJson(client.socket, {
            type: 'approval_resolved',
            requestId: msg.request.requestId,
            approved: resolution.approved,
            reason: resolution.reason,
          });
        },
      });

      if (!enqueued.accepted) {
        sendWsJson(client.socket, {
          type: 'approval_resolved',
          requestId: msg.request.requestId,
          approved: false,
          reason: enqueued.reason,
        });
        return;
      }

      this.broadcastToUi({
        type: 'approval_requested',
        approval: enqueued.item,
        pendingCount: enqueued.pendingCount,
      });
      return;
    }

    if (msg.type === 'proxy_approval_cancel') {
      this.approvalQueue.cancelByRequestId(msg.requestId, client.sessionId, msg.reason);
    }
  }

  private handleUiConnection(socket: WebSocket, sessionToken: string): void {
    const client: ConnectedUiClient = { socket, alive: true, sessionToken };
    this.uiClients.add(client);
    this.resetIdleTimer();

    if (this.storage && !this.storageClosed) {
      sendWsJson(socket, {
        type: 'ui_snapshot',
        snapshot: this.getSnapshot(),
      });
    }

    socket.on('pong', () => {
      client.alive = true;
    });

    socket.on('close', () => {
      this.uiClients.delete(client);
      this.resetIdleTimer();
    });

    socket.on('error', () => {
      // Handled by 'close'.
    });
  }

  private enqueueTelemetryWork(
    sessionId: string | undefined,
    event: ProxyTelemetryEvent,
    approxBytes: number,
  ): void {
    if (!this.acceptingNewWork || this.storageClosed) {
      return;
    }

    const itemBytes = Math.max(64, approxBytes);
    if (itemBytes > MAX_QUEUED_TELEMETRY_BYTES) {
      return;
    }

    while (
      this.telemetryQueue.length >= MAX_QUEUED_TELEMETRY_ITEMS ||
      (this.telemetryQueue.length > 0 &&
        this.queuedTelemetryBytes + itemBytes > MAX_QUEUED_TELEMETRY_BYTES)
    ) {
      const dropped = this.telemetryQueue.shift();
      if (dropped) {
        this.queuedTelemetryBytes = Math.max(0, this.queuedTelemetryBytes - dropped.approxBytes);
      }
    }

    this.telemetryQueue.push({ sessionId, event, approxBytes: itemBytes });
    this.queuedTelemetryBytes += itemBytes;
    this.scheduleTelemetryDrain();
  }

  private scheduleTelemetryDrain(): void {
    if (this.telemetryWorkerPromise || this.storageClosed || this.telemetryQueue.length === 0) {
      return;
    }

    this.telemetryWorkerPromise = Promise.resolve()
      .then(() => this.drainTelemetryQueue())
      .finally(() => {
        this.telemetryWorkerPromise = undefined;
        if (this.telemetryQueue.length > 0 && !this.storageClosed) {
          this.scheduleTelemetryDrain();
        }
      });
  }

  private async drainTelemetryQueue(): Promise<void> {
    let processedSinceYield = 0;

    while (this.telemetryQueue.length > 0 && !this.storageClosed) {
      const job = this.telemetryQueue.shift()!;
      this.queuedTelemetryBytes = Math.max(0, this.queuedTelemetryBytes - job.approxBytes);

      try {
        this.processSingleTelemetryJob(job);
      } catch (err: unknown) {
        const safeErr = this.redactor.redactString(formatErrorMessage(err)).value;
        process.stderr.write(`[ctx-visor:daemon] Telemetry processing error: ${safeErr}\n`);
      }

      processedSinceYield += 1;
      if (this.telemetryQueue.length > 0 && processedSinceYield % 4 === 0) {
        await yieldImmediate();
      }
    }
  }

  private processSingleTelemetryJob(job: QueuedTelemetryWork): void {
    if (this.storageClosed || !this.storage || !this.profiler) {
      return;
    }

    const { sessionId, event } = job;

    if (event.type === 'tools_catalog') {
      const profiledTools: ProfiledToolInput[] = [];
      for (const tool of event.tools) {
        const profiled = this.profiler.profileToolSchema(tool.schemaJson);
        // Derive enabled status from the daemon's current authoritative policy at commit time.
        const enabledAtCommit = !isToolDisabled(this.policyConfig, event.serverName, tool.name);
        profiledTools.push({
          name: tool.name,
          description: tool.description,
          schemaJson: tool.schemaJson,
          estimatedTokens: tool.estimatedTokens,
          exactTokens: profiled.tokens,
          tokensExact: profiled.exact,
          enabled: enabledAtCommit,
        });
      }

      const storedTools = this.storage.upsertToolsCatalog(event.serverName, profiledTools, {
        timestamp: event.timestamp,
        isPartialPage: event.isPartialPage,
      });

      this.broadcastToUi({
        type: 'tools_updated',
        serverName: event.serverName,
        tools: storedTools,
        server: this.storage.getServer(event.serverName),
        stats: this.storage.getGlobalStats(this.approvalQueue?.size ?? 0),
      });
      return;
    }

    if (event.type === 'rpc_event') {
      const profiled = this.profiler.profilePayload(event.payload);
      const storedEvent = this.storage.recordRpcEvent({
        sessionId,
        serverName: event.serverName,
        direction: event.direction,
        rpcId: event.rpcId,
        method: event.method,
        toolName: event.toolName,
        latencyMs: event.latencyMs,
        estimatedTokens: event.estimatedTokens,
        exactTokens: profiled.tokens,
        tokensExact: profiled.exact,
        blocked: event.blocked,
        policyDecision: event.policyDecision,
        redactionHits: event.redactionHits,
        payload: event.payload,
        timestamp: event.timestamp,
      });

      this.broadcastToUi({
        type: 'rpc_event_recorded',
        event: storedEvent,
        server: this.storage.getServer(event.serverName),
        tool: event.toolName ? this.storage.getTool(event.serverName, event.toolName) : undefined,
        session: storedEvent.sessionId ? this.storage.getSession(storedEvent.sessionId) : undefined,
        stats: this.storage.getGlobalStats(this.approvalQueue?.size ?? 0),
      });
    }
  }

  private applyAndBroadcastPolicyUpdate(
    nextConfig: PolicyConfig,
    options: { preserveCustomPatternsOnEmpty?: boolean } = {},
  ): void {
    this.policyConfig = nextConfig;
    let rescanLocalSessions = false;
    const shouldUpdatePatterns =
      !options.preserveCustomPatternsOnEmpty || nextConfig.customRedactionPatterns.length > 0;

    if (shouldUpdatePatterns) {
      const patternsChanged =
        JSON.stringify(this.lastValidCustomPatterns) !==
        JSON.stringify(nextConfig.customRedactionPatterns);
      this.lastValidCustomPatterns = [...nextConfig.customRedactionPatterns];
      this.redactor = new SecretRedactor({
        customPatterns: this.lastValidCustomPatterns,
      });
      this.storage?.updateCustomRedactionPatterns(this.lastValidCustomPatterns);
      if (patternsChanged) {
        this.localSessionManager.clear();
        rescanLocalSessions = this.visorSettings.localSessionReader.enabled;
      }
    }

    if (this.storage && !this.storageClosed) {
      this.storage.syncDisabledToolsFromPolicy(nextConfig);
    }

    for (const proxyClient of this.proxyClients) {
      sendWsJson(proxyClient.socket, {
        type: 'policy_updated',
        policyConfig: nextConfig,
      });
    }

    if (this.storage && !this.storageClosed) {
      this.broadcastToUi({
        type: 'policy_updated',
        policies: nextConfig,
        servers: this.storage.listServers(),
        tools: this.storage.listTools(),
        stats: this.storage.getGlobalStats(this.approvalQueue?.size ?? 0),
      });
    }

    if (rescanLocalSessions) {
      this.broadcastLocalSessionsIfChanged();
      void this.restartLocalSessionScan();
    }
  }

  private reloadPoliciesFromDiskSafe(): void {
    const loaded = loadPolicyConfig({
      policiesFile: this.paths.policiesFile,
      env: this.env,
      previousConfig: this.policyConfig,
    });

    if (!loaded.exists && this.hadPolicyFileOnDisk) {
      this.policyDegraded = true;
      const reason = 'policies.json was removed while daemon is active; requiring manual approval.';
      const failClosed = createFailClosedPolicyConfig(reason, this.policyConfig);
      this.applyAndBroadcastPolicyUpdate(failClosed, { preserveCustomPatternsOnEmpty: true });
      return;
    }

    if (loaded.exists) {
      this.hadPolicyFileOnDisk = true;
    }

    if (loaded.corrupted) {
      this.policyDegraded = true;
      this.applyAndBroadcastPolicyUpdate(loaded.config, { preserveCustomPatternsOnEmpty: true });
      return;
    }

    this.policyDegraded = false;
    if (JSON.stringify(loaded.config) !== JSON.stringify(this.policyConfig)) {
      this.applyAndBroadcastPolicyUpdate(loaded.config);
    }
  }

  private closeUiClientsForSession(sessionToken: string): void {
    for (const client of Array.from(this.uiClients)) {
      if (client.sessionToken === sessionToken) {
        this.uiClients.delete(client);
        try {
          client.socket.close(1008, 'Session expired');
        } catch {
          client.socket.terminate();
        }
      }
    }
  }

  private broadcastToUi(msg: DaemonToUiMessage): void {
    if (this.uiClients.size === 0) {
      return;
    }
    const serialized = JSON.stringify(msg);
    for (const client of Array.from(this.uiClients)) {
      if (client.socket.readyState !== WebSocket.OPEN) {
        continue;
      }
      if (!this.authManager.isUiSessionActive(client.sessionToken)) {
        this.uiClients.delete(client);
        try {
          client.socket.close(1008, 'Session expired');
        } catch {
          client.socket.terminate();
        }
        continue;
      }
      if (client.socket.bufferedAmount > MAX_UI_BUFFERED_BYTES) {
        // Disconnect congested UI sockets so the client reconnects and resynchronizes from a fresh snapshot.
        this.uiClients.delete(client);
        try {
          client.socket.close(1013, 'Backpressure resync');
        } catch {
          client.socket.terminate();
        }
        continue;
      }
      try {
        client.socket.send(serialized);
      } catch {
        // Ignore send failure on closing client.
      }
    }
  }

  private buildHttpController(getBoundPort: () => number): DaemonHttpController {
    return {
      get boundPort() {
        return getBoundPort();
      },
      authManager: this.authManager,
      version: CTX_VISOR_VERSION,
      startedAt: this.startedAt,
      uiDistDir: this.uiDistDir,
      noteAuthenticatedActivity: () => this.resetIdleTimer(),
      getActiveSessionCount: () => this.proxyClients.size,
      getSnapshot: () => this.getSnapshot(),
      listEvents: (opts) => this.requireStorage().listRpcEvents(opts),
      getPolicies: () => this.policyConfig,
      replacePolicies: (rawInput: unknown) => {
        const validated = validatePolicyConfigInput(rawInput);
        if (!validated.ok) {
          return validated;
        }
        const saved = savePolicyConfigAtomic(validated.config, {
          policiesFile: this.paths.policiesFile,
          env: this.env,
        });
        this.hadPolicyFileOnDisk = true;
        this.policyDegraded = false;
        this.applyAndBroadcastPolicyUpdate(saved);
        return { ok: true, policies: saved };
      },
      toggleTools: ({ serverName, updates, muteUnused }) => {
        if (this.policyDegraded) {
          return {
            ok: false,
            status: 409,
            error:
              'Cannot toggle tools while policies.json is missing or corrupted. Restore policies.json first.',
          };
        }

        const effectiveUpdates = [...updates];
        if (muteUnused && this.storage && !this.storageClosed) {
          const unusedNames = this.storage
            .listUnusedEnabledToolNames(serverName)
            .filter((name) => name !== '*');
          for (const toolName of unusedNames) {
            effectiveUpdates.push({ toolName, enabled: false });
          }
        }

        if (effectiveUpdates.length === 0) {
          return {
            ok: true,
            policies: this.policyConfig,
            server: this.storage?.getServer(serverName),
          };
        }

        try {
          const nextPolicies = updatePolicyConfigAtomic(
            (current) => {
              let acc = current;
              for (const item of effectiveUpdates) {
                acc = setToolEnabled(acc, serverName, item.toolName, item.enabled);
              }
              return acc;
            },
            {
              policiesFile: this.paths.policiesFile,
              env: this.env,
              requireExistingValidFile: this.hadPolicyFileOnDisk,
            },
          );
          this.hadPolicyFileOnDisk = true;
          this.policyDegraded = false;
          this.applyAndBroadcastPolicyUpdate(nextPolicies);
          return {
            ok: true,
            policies: nextPolicies,
            server: this.storage?.getServer(serverName),
          };
        } catch (err: unknown) {
          if (err instanceof PolicyDegradedError) {
            this.policyDegraded = true;
            return { ok: false, status: 409, error: err.message };
          }
          throw err;
        }
      },
      toggleServer: ({ serverName, enabled, enableAllTools }) => {
        if (this.policyDegraded) {
          return {
            ok: false,
            status: 409,
            error:
              'Cannot toggle servers while policies.json is missing or corrupted. Restore policies.json first.',
          };
        }

        try {
          const nextPolicies = updatePolicyConfigAtomic(
            (current) =>
              setServerEnabled(current, serverName, enabled, {
                clearIndividualTools: enableAllTools,
              }),
            {
              policiesFile: this.paths.policiesFile,
              env: this.env,
              requireExistingValidFile: this.hadPolicyFileOnDisk,
            },
          );
          this.hadPolicyFileOnDisk = true;
          this.policyDegraded = false;
          this.applyAndBroadcastPolicyUpdate(nextPolicies);
          return {
            ok: true,
            policies: nextPolicies,
            server: this.storage?.getServer(serverName),
          };
        } catch (err: unknown) {
          if (err instanceof PolicyDegradedError) {
            this.policyDegraded = true;
            return { ok: false, status: 409, error: err.message };
          }
          throw err;
        }
      },
      getLocalSessions: async () => {
        // A scan that is already running may be past a file that has just changed.
        await this.settleLocalSessionScans();
        void this.scanLocalSessions();
        await this.settleLocalSessionScans();
        return this.currentLocalSessions();
      },
      getLocalSessionDetail: async (sessionId: string) => {
        // Studio asks again when a scan finds something new in this session.
        if (this.areLocalSessionsStale()) {
          void this.scanLocalSessions();
        }
        // While history is still being read, wait for this session only, not for all of it.
        let detail = this.localSessionManager.getSessionDetail(sessionId);
        while (!detail && this.localSessionScan) {
          await Promise.race([
            this.localSessionScan,
            delay(LOCAL_SESSIONS_PROGRESS_INTERVAL_MS, undefined, { ref: false }),
          ]);
          detail = this.localSessionManager.getSessionDetail(sessionId);
        }
        return detail;
      },
      configureLocalSessionReader: async (input) => {
        const currentReader = this.visorSettings.localSessionReader;
        const nextSettings: VisorSettings = {
          version: 1,
          localSessionReader: {
            enabled: input.enabled ?? currentReader.enabled,
            claude: input.claude ?? currentReader.claude,
            codex: input.codex ?? currentReader.codex,
            antigravity: input.antigravity ?? currentReader.antigravity,
          },
        };
        this.visorSettings = saveVisorSettingsAtomic(this.paths.settingsFile, nextSettings);
        this.localSessionManager.applySettings(this.visorSettings.localSessionReader);
        this.broadcastLocalSessionsIfChanged();
        await this.restartLocalSessionScan();
        return this.currentLocalSessions();
      },
      rescanLocalSessions: async () => {
        this.localSessionManager.dropIndexes();
        await this.restartLocalSessionScan();
        return this.currentLocalSessions();
      },
      listPendingApprovals: () => this.approvalQueue?.listPending() ?? [],
      resolveApproval: (requestId: string, resolution: ApprovalResolution) =>
        this.approvalQueue?.resolve(requestId, resolution) ?? false,
      killSession: (sessionId: string, reason?: string) => {
        const target = this.proxyBySessionId.get(sessionId);
        if (!target) {
          return false;
        }
        sendWsJson(target.socket, {
          type: 'kill_session',
          sessionId,
          reason,
        });
        return true;
      },
      requestShutdown: () => {
        void this.close();
      },
    };
  }

  private startPoliciesWatcher(): void {
    const dir = dirname(this.paths.policiesFile);
    const targetName = basename(this.paths.policiesFile);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      this.policyWatcher = watch(dir, { persistent: false }, (_evt, filename) => {
        if (!this.acceptingNewWork) {
          return;
        }
        if (filename && filename !== targetName && !filename.startsWith(targetName)) {
          return;
        }
        if (this.policyDebounceTimer) {
          clearTimeout(this.policyDebounceTimer);
        }
        this.policyDebounceTimer = setTimeout(() => {
          this.policyDebounceTimer = undefined;
          if (this.acceptingNewWork) {
            this.reloadPoliciesFromDiskSafe();
          }
        }, POLICY_WATCH_DEBOUNCE_MS);
        this.policyDebounceTimer.unref();
      });
      this.policyWatcher.on('error', () => {
        this.stopPoliciesWatcher();
      });
    } catch {
      // Ignore watcher errors in restricted environments.
    }
  }

  private stopPoliciesWatcher(): void {
    if (this.policyDebounceTimer) {
      clearTimeout(this.policyDebounceTimer);
      this.policyDebounceTimer = undefined;
    }
    if (this.policyWatcher) {
      this.policyWatcher.close();
      this.policyWatcher = undefined;
    }
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      for (const client of this.proxyClients) {
        if (!client.alive) {
          client.socket.terminate();
          continue;
        }
        client.alive = false;
        client.socket.ping();
      }
      for (const client of Array.from(this.uiClients)) {
        if (!this.authManager.isUiSessionActive(client.sessionToken)) {
          this.uiClients.delete(client);
          try {
            client.socket.close(1008, 'Session expired');
          } catch {
            client.socket.terminate();
          }
          continue;
        }
        if (!client.alive) {
          client.socket.terminate();
          continue;
        }
        client.alive = false;
        client.socket.ping();
      }
    }, WS_HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();
  }

  private startLocalSessionsPoller(): void {
    this.localSessionsTimer = setInterval(() => {
      if (
        !this.acceptingNewWork ||
        this.storageClosed ||
        this.uiClients.size === 0 ||
        !this.visorSettings.localSessionReader.enabled
      ) {
        return;
      }
      void this.scanLocalSessions();
    }, LOCAL_SESSIONS_POLL_INTERVAL_MS);
    this.localSessionsTimer.unref();
  }

  private areLocalSessionsStale(): boolean {
    return (
      this.visorSettings.localSessionReader.enabled &&
      Date.now() - this.lastLocalSessionRefreshMs >= LOCAL_SESSIONS_SNAPSHOT_MIN_REFRESH_MS
    );
  }

  private currentLocalSessions(): {
    status: ReturnType<LocalSessionManager['getStatus']>;
    sessions: ReturnType<LocalSessionManager['listSummaries']>;
    usage: ReturnType<LocalSessionManager['listUsage']>;
  } {
    return {
      status: this.localSessionManager.getStatus(this.visorSettings.localSessionReader),
      sessions: this.localSessionManager.listSummaries(),
      usage: this.localSessionManager.listUsage(),
    };
  }

  /** Joins the running scan or starts one. Never rejects: the session reader is fail-open. */
  private scanLocalSessions(): Promise<void> {
    if (!this.localSessionScan) {
      const scan = this.runLocalSessionScan()
        .catch(() => {
          // Otherwise Studio would show the progress of a scan that no longer runs.
          if (this.localSessionScan === scan) {
            this.localSessionManager.cancelScan();
            this.broadcastLocalSessionsIfChanged();
          }
        })
        .finally(() => {
          if (this.localSessionScan === scan) {
            this.localSessionScan = null;
          }
        });
      this.localSessionScan = scan;
    }
    return this.localSessionScan;
  }

  /** Resolves once no scan is running, including one that replaced the scan being waited for. */
  private async settleLocalSessionScans(): Promise<void> {
    while (this.localSessionScan) {
      await this.localSessionScan;
    }
  }

  /** For changes that make a running scan pointless. */
  private restartLocalSessionScan(): Promise<void> {
    this.localSessionManager.cancelScan();
    this.localSessionScan = null;
    void this.scanLocalSessions();
    return this.settleLocalSessionScans();
  }

  /**
   * A first scan can read hundreds of megabytes. It runs in short slices, so approvals, policy
   * changes and Studio requests are answered in between.
   */
  private async runLocalSessionScan(): Promise<void> {
    const { storage } = this;
    if (!storage || this.storageClosed || !this.acceptingNewWork) {
      return;
    }
    const steps = this.localSessionManager.scanSteps({
      settings: this.visorSettings.localSessionReader,
      knownServers: new Set(storage.listServers().map((s) => s.serverName)),
      redactor: this.redactor,
      readFirewallData: () => ({
        recentEvents: storage.listRpcEvents({ limit: 100 }),
        proxySessions: storage.listSessions(100),
      }),
    });

    let nextProgressAt = performance.now() + LOCAL_SESSIONS_PROGRESS_INTERVAL_MS;
    for (;;) {
      await nextEventLoopTurn();
      if (!this.acceptingNewWork || this.storageClosed) {
        return;
      }
      const sliceEndsAt = performance.now() + LOCAL_SESSIONS_SCAN_SLICE_MS;
      let step;
      do {
        step = steps.next();
      } while (!step.done && performance.now() < sliceEndsAt);

      if (step.done) {
        if (step.value) {
          this.lastLocalSessionRefreshMs = Date.now();
          this.broadcastLocalSessionsIfChanged();
        }
        return;
      }
      if (performance.now() >= nextProgressAt) {
        this.localSessionManager.publishProgress();
        this.broadcastLocalSessionsIfChanged();
        nextProgressAt = performance.now() + LOCAL_SESSIONS_PROGRESS_INTERVAL_MS;
      }
    }
  }

  private broadcastLocalSessionsIfChanged(): void {
    const { status, sessions, usage } = this.currentLocalSessions();
    const { lastScannedAt, ...comparable } = status;
    const fingerprint = JSON.stringify({
      ...comparable,
      everScanned: lastScannedAt !== null,
      sessions,
      usage,
    });
    if (fingerprint === this.lastLocalSessionBroadcastHash) {
      return;
    }
    this.lastLocalSessionBroadcastHash = fingerprint;
    this.broadcastToUi({
      type: 'local_sessions_updated',
      localSessionReader: status,
      localSessions: sessions,
      localUsage: usage,
    });
  }

  private resetIdleTimer(): void {
    if (!this.idleExitMs) {
      return;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (!this.acceptingNewWork || this.proxyClients.size > 0 || this.uiClients.size > 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      if (this.proxyClients.size === 0 && this.uiClients.size === 0) {
        void this.close();
      }
    }, this.idleExitMs);
    this.idleTimer.unref();
  }

  private requireStorage(): SqliteStorage {
    if (!this.storage || this.storageClosed) {
      throw new Error('Daemon storage is not available.');
    }
    return this.storage;
  }
}
