import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonToUiMessage,
  GlobalTelemetryStats,
  ServerSummaryRecord,
  StoredRpcEventRecord,
  StoredToolCatalogRecord,
  StudioSnapshot,
} from '../types/studio';

const WS_PROTOCOL_V1 = 'ctx-visor.v1';
const WS_AUTH_PROTOCOL_PREFIX = 'ctx-visor-auth.';
const MAX_CLIENT_EVENTS = 250;
const MAX_CLIENT_SESSIONS = 200;
const HEALTH_PROBE_TIMEOUT_MS = 2_500;

export type ConnectionState =
  | 'bootstrapping'
  | 'auth_required'
  | 'connecting'
  | 'live'
  | 'reconnecting';

const EMPTY_STATS: GlobalTelemetryStats = {
  activeSessionsCount: 0,
  serversCount: 0,
  activeSchemaTokens: 0,
  savedSchemaTokens: 0,
  totalCallTokens: 0,
  totalRpcEvents: 0,
  blockedCallsCount: 0,
  redactedSecretsCount: 0,
  pendingApprovalsCount: 0,
};

const EMPTY_SNAPSHOT: StudioSnapshot = {
  daemonPid: 0,
  version: '0.1.0',
  startedAt: '',
  stats: EMPTY_STATS,
  servers: [],
  sessions: [],
  tools: [],
  recentEvents: [],
  pendingApprovals: [],
  policies: {
    version: 1,
    disabledTools: {},
    rules: [],
    customRedactionPatterns: [],
    approvalTimeoutMs: 35_000,
  },
};

export function extractAndClearBootstrapParams(): { code?: string } {
  if (typeof window === 'undefined') {
    return {};
  }

  const currentUrl = new URL(window.location.href);
  const hashRaw = currentUrl.hash.startsWith('#') ? currentUrl.hash.slice(1) : currentUrl.hash;
  const hashParams = new URLSearchParams(hashRaw);

  const code = hashParams.get('code')?.trim() || undefined;
  const hadQueryCode = currentUrl.searchParams.has('code');

  if (code || hadQueryCode) {
    hashParams.delete('code');
    currentUrl.searchParams.delete('code');
    const nextHash = hashParams.toString();
    const cleanUrl = `${currentUrl.pathname}${currentUrl.search}${nextHash ? `#${nextHash}` : ''}`;
    window.history.replaceState(null, '', cleanUrl);
  }

  return { code };
}

function upsertServerList(
  servers: ServerSummaryRecord[],
  updated: ServerSummaryRecord | undefined,
): ServerSummaryRecord[] {
  if (!updated) {
    return servers;
  }
  const idx = servers.findIndex((s) => s.serverName === updated.serverName);
  if (idx < 0) {
    return [updated, ...servers];
  }
  const next = [...servers];
  next[idx] = updated;
  return next;
}

function upsertToolList(
  tools: StoredToolCatalogRecord[],
  updated: StoredToolCatalogRecord | undefined,
): StoredToolCatalogRecord[] {
  if (!updated) {
    return tools;
  }
  const idx = tools.findIndex(
    (t) => t.serverName === updated.serverName && t.toolName === updated.toolName,
  );
  if (idx < 0) {
    return [...tools, updated].sort(
      (a, b) => b.exactTokens - a.exactTokens || a.toolName.localeCompare(b.toolName),
    );
  }
  const next = [...tools];
  next[idx] = updated;
  return next;
}

function deduplicateEventsDesc(events: StoredRpcEventRecord[]): StoredRpcEventRecord[] {
  const seen = new Set<number>();
  const unique: StoredRpcEventRecord[] = [];
  for (const evt of events) {
    if (!seen.has(evt.id)) {
      seen.add(evt.id);
      unique.push(evt);
    }
  }
  unique.sort((a, b) => b.id - a.id);
  return unique.slice(0, MAX_CLIENT_EVENTS);
}

export interface StudioStore {
  snapshot: StudioSnapshot;
  connectionState: ConnectionState;
  authError: string | null;
  actionError: string | null;
  clearActionError: () => void;
  feedPaused: boolean;
  pausedEventCount: number;
  setFeedPaused: (paused: boolean) => void;
  authenticateWithBootstrapCode: (code: string) => Promise<boolean>;
  toggleServerTools: (
    serverName: string,
    updates: Array<{ toolName: string; enabled: boolean }>,
  ) => Promise<boolean>;
  muteUnusedServerTools: (serverName: string) => Promise<boolean>;
  resolveApproval: (
    requestId: string,
    approved: boolean,
    reason?: string,
  ) => Promise<boolean>;
  killSession: (sessionId: string) => Promise<boolean>;
}

export function useStudioStore(): StudioStore {
  const [snapshot, setSnapshot] = useState<StudioSnapshot>(EMPTY_SNAPSHOT);
  const [connectionState, setConnectionState] = useState<ConnectionState>('bootstrapping');
  const [authError, setAuthError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [uiToken, setUiToken] = useState<string | null>(null);
  const [feedPaused, setFeedPausedState] = useState(false);
  const [pausedEventCount, setPausedEventCount] = useState(0);

  const authGenerationRef = useRef(0);
  const feedPausedRef = useRef(false);
  const pausedBufferRef = useRef<StoredRpcEventRecord[]>([]);

  const lockAndScrubSession = useCallback((reasonMessage: string) => {
    authGenerationRef.current += 1;
    pausedBufferRef.current = [];
    setPausedEventCount(0);
    setUiToken(null);
    setSnapshot(EMPTY_SNAPSHOT);
    setConnectionState('auth_required');
    setAuthError(reasonMessage);
  }, []);

  const clearActionError = useCallback(() => {
    setActionError(null);
  }, []);

  const exchangeCode = useCallback(
    async (rawInput: string): Promise<boolean> => {
      const trimmed = rawInput.trim();
      if (!trimmed) {
        setAuthError('Enter a valid bootstrap code from "npx ctx-visor ui".');
        return false;
      }

      const currentGen = authGenerationRef.current + 1;
      authGenerationRef.current = currentGen;
      setAuthError(null);
      setActionError(null);

      try {
        const res = await fetch('/api/ui-session/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: trimmed }),
        });

        if (authGenerationRef.current !== currentGen) {
          return false;
        }

        if (res.ok) {
          const data = (await res.json()) as { uiToken?: string };
          if (authGenerationRef.current !== currentGen) {
            return false;
          }
          if (data.uiToken) {
            setUiToken(data.uiToken);
            setConnectionState('connecting');
            return true;
          }
        }

        lockAndScrubSession(
          'Bootstrap code expired or invalid. Run "npx ctx-visor ui" (or restart "--demo") for a fresh session.',
        );
        return false;
      } catch {
        if (authGenerationRef.current === currentGen) {
          lockAndScrubSession('Cannot reach local ctx-visor daemon on 127.0.0.1.');
        }
        return false;
      }
    },
    [lockAndScrubSession],
  );

  useEffect(() => {
    const { code } = extractAndClearBootstrapParams();
    if (code) {
      void exchangeCode(code);
      return;
    }
    setConnectionState((prev) => (prev === 'bootstrapping' ? 'auth_required' : prev));
  }, [exchangeCode]);

  const setFeedPaused = useCallback((paused: boolean) => {
    feedPausedRef.current = paused;
    setFeedPausedState(paused);
    if (!paused && pausedBufferRef.current.length > 0) {
      const flushed = pausedBufferRef.current.splice(0);
      setPausedEventCount(0);
      setSnapshot((prev) => ({
        ...prev,
        recentEvents: deduplicateEventsDesc([...flushed, ...prev.recentEvents]),
      }));
    }
  }, []);

  const handleIncomingWsMessage = useCallback(
    (msg: DaemonToUiMessage, onSnapshotApplied?: () => void) => {
      if (msg.type === 'ui_snapshot') {
        onSnapshotApplied?.();
        const cappedSessions = msg.snapshot.sessions.slice(0, MAX_CLIENT_SESSIONS);

        if (feedPausedRef.current) {
          setSnapshot((prev) => {
            const frozenIds = new Set(prev.recentEvents.map((e) => e.id));
            const newIncoming = msg.snapshot.recentEvents.filter((e) => !frozenIds.has(e.id));
            if (newIncoming.length > 0) {
              pausedBufferRef.current = deduplicateEventsDesc([
                ...newIncoming,
                ...pausedBufferRef.current,
              ]);
              setPausedEventCount(pausedBufferRef.current.length);
            }
            return {
              ...msg.snapshot,
              sessions: cappedSessions,
              recentEvents: prev.recentEvents.length > 0 ? prev.recentEvents : msg.snapshot.recentEvents,
            };
          });
          return;
        }

        pausedBufferRef.current = [];
        setPausedEventCount(0);
        setSnapshot({
          ...msg.snapshot,
          sessions: cappedSessions,
          recentEvents: msg.snapshot.recentEvents.slice(0, MAX_CLIENT_EVENTS),
        });
        return;
      }

      if (msg.type === 'rpc_event_recorded') {
        if (feedPausedRef.current) {
          pausedBufferRef.current = deduplicateEventsDesc([msg.event, ...pausedBufferRef.current]);
          setPausedEventCount(pausedBufferRef.current.length);
          setSnapshot((prev) => ({
            ...prev,
            stats: msg.stats,
            servers: upsertServerList(prev.servers, msg.server),
            tools: upsertToolList(prev.tools, msg.tool),
          }));
          return;
        }

        setSnapshot((prev) => ({
          ...prev,
          stats: msg.stats,
          servers: upsertServerList(prev.servers, msg.server),
          tools: upsertToolList(prev.tools, msg.tool),
          recentEvents: deduplicateEventsDesc([msg.event, ...prev.recentEvents]),
        }));
        return;
      }

      if (msg.type === 'tools_updated') {
        setSnapshot((prev) => {
          const otherTools = prev.tools.filter((t) => t.serverName !== msg.serverName);
          const mergedTools = [...otherTools, ...msg.tools].sort(
            (a, b) => b.exactTokens - a.exactTokens || a.toolName.localeCompare(b.toolName),
          );
          return {
            ...prev,
            stats: msg.stats,
            servers: upsertServerList(prev.servers, msg.server),
            tools: mergedTools,
          };
        });
        return;
      }

      if (msg.type === 'session_updated') {
        setSnapshot((prev) => {
          const without = prev.sessions.filter((s) => s.sessionId !== msg.session.sessionId);
          const combined = [msg.session, ...without].sort((a, b) => {
            const aActive = a.status === 'active' ? 0 : 1;
            const bActive = b.status === 'active' ? 0 : 1;
            return aActive - bActive;
          });
          return {
            ...prev,
            stats: msg.stats,
            sessions: combined.slice(0, MAX_CLIENT_SESSIONS),
          };
        });
        return;
      }

      if (msg.type === 'approval_requested') {
        setSnapshot((prev) => {
          const exists = prev.pendingApprovals.some(
            (a) => a.requestId === msg.approval.requestId,
          );
          const nextPending = exists
            ? prev.pendingApprovals
            : [...prev.pendingApprovals, msg.approval];
          return {
            ...prev,
            pendingApprovals: nextPending,
            stats: {
              ...prev.stats,
              pendingApprovalsCount: msg.pendingCount,
            },
          };
        });
        return;
      }

      if (msg.type === 'approval_resolved') {
        setSnapshot((prev) => ({
          ...prev,
          pendingApprovals: prev.pendingApprovals.filter((a) => a.requestId !== msg.requestId),
          stats: {
            ...prev.stats,
            pendingApprovalsCount: msg.pendingCount,
          },
        }));
        return;
      }

      if (msg.type === 'policy_updated') {
        setSnapshot((prev) => ({
          ...prev,
          policies: msg.policies,
          servers: msg.servers,
          tools: msg.tools,
          stats: msg.stats,
        }));
      }
    },
    [],
  );

  useEffect(() => {
    if (!uiToken || typeof window === 'undefined') {
      return;
    }

    const tokenGen = authGenerationRef.current;
    let cancelled = false;
    let backoffMs = 300;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let activeSocket: WebSocket | undefined;

    const connectWs = () => {
      if (cancelled || authGenerationRef.current !== tokenGen) {
        return;
      }

      const wsScheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsScheme}//${window.location.host}/ws/ui`;
      const socket = new WebSocket(wsUrl, [
        WS_PROTOCOL_V1,
        `${WS_AUTH_PROTOCOL_PREFIX}${uiToken}`,
      ]);
      activeSocket = socket;

      socket.addEventListener('message', (evt) => {
        if (cancelled || authGenerationRef.current !== tokenGen || typeof evt.data !== 'string') {
          return;
        }
        try {
          const parsed = JSON.parse(evt.data) as DaemonToUiMessage;
          handleIncomingWsMessage(parsed, () => {
            backoffMs = 300;
            setConnectionState('live');
            setAuthError(null);
          });
        } catch {
          // Ignore malformed WS frame.
        }
      });

      socket.addEventListener('close', async () => {
        if (cancelled || authGenerationRef.current !== tokenGen) {
          return;
        }

        setConnectionState('reconnecting');

        try {
          const probe = await fetch('/api/health', {
            headers: { Authorization: `Bearer ${uiToken}` },
            signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
          });
          if (cancelled || authGenerationRef.current !== tokenGen) {
            return;
          }
          if (probe.status === 401 || probe.status === 403) {
            lockAndScrubSession(
              'Studio session expired or daemon restarted. Run "npx ctx-visor ui" for a new session code.',
            );
            return;
          }
        } catch {
          // Daemon offline or restarting; retry with backoff.
        }

        if (cancelled || authGenerationRef.current !== tokenGen) {
          return;
        }
        const delay = backoffMs;
        backoffMs = Math.min(4_000, Math.round(backoffMs * 1.7));
        reconnectTimer = setTimeout(connectWs, delay);
      });
    };

    connectWs();

    return () => {
      cancelled = true;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
      }
      activeSocket?.close();
    };
  }, [handleIncomingWsMessage, lockAndScrubSession, uiToken]);

  const callAuthedJson = useCallback(
    async (
      path: string,
      init: RequestInit,
    ): Promise<{ ok: boolean; status: number; errorMessage?: string }> => {
      if (!uiToken) {
        setActionError('Session is locked. Connect with a fresh bootstrap code first.');
        return { ok: false, status: 401 };
      }
      const reqGen = authGenerationRef.current;
      try {
        const res = await fetch(path, {
          ...init,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${uiToken}`,
            ...(init.headers ?? {}),
          },
        });
        if (authGenerationRef.current !== reqGen) {
          return { ok: false, status: 0 };
        }
        if (res.status === 401) {
          lockAndScrubSession('Session expired. Run "npx ctx-visor ui" for a new session code.');
          return { ok: false, status: 401 };
        }
        if (!res.ok) {
          let serverErr: string | undefined;
          try {
            const payload = (await res.json()) as { error?: string };
            serverErr = payload.error;
          } catch {
            // Non-JSON error body.
          }
          const msg = serverErr ?? `Request to ${path} failed (HTTP ${res.status}).`;
          if (res.status !== 404) {
            setActionError(msg);
          }
          return { ok: false, status: res.status, errorMessage: msg };
        }
        setActionError(null);
        return { ok: true, status: res.status };
      } catch {
        if (authGenerationRef.current === reqGen) {
          setActionError('Network request to local ctx-visor daemon failed.');
        }
        return { ok: false, status: 0 };
      }
    },
    [lockAndScrubSession, uiToken],
  );

  const toggleServerTools = useCallback(
    async (
      serverName: string,
      updates: Array<{ toolName: string; enabled: boolean }>,
    ): Promise<boolean> => {
      if (updates.length === 0) {
        return true;
      }
      const outcome = await callAuthedJson('/api/tools/toggle', {
        method: 'POST',
        body: JSON.stringify({ serverName, tools: updates }),
      });
      return outcome.ok;
    },
    [callAuthedJson],
  );

  const muteUnusedServerTools = useCallback(
    async (serverName: string): Promise<boolean> => {
      const outcome = await callAuthedJson('/api/tools/toggle', {
        method: 'POST',
        body: JSON.stringify({ serverName, muteUnused: true }),
      });
      return outcome.ok;
    },
    [callAuthedJson],
  );

  const resolveApproval = useCallback(
    async (requestId: string, approved: boolean, reason?: string): Promise<boolean> => {
      const outcome = await callAuthedJson(
        `/api/approvals/${encodeURIComponent(requestId)}/resolve`,
        {
          method: 'POST',
          body: JSON.stringify({ approved, reason }),
        },
      );
      if (outcome.status === 404) {
        // Evict expired or already-resolved approval locally so the modal queue never stalls.
        setSnapshot((prev) => {
          const filtered = prev.pendingApprovals.filter((a) => a.requestId !== requestId);
          return {
            ...prev,
            pendingApprovals: filtered,
            stats: {
              ...prev.stats,
              pendingApprovalsCount: filtered.length,
            },
          };
        });
      }
      return outcome.ok;
    },
    [callAuthedJson],
  );

  const killSession = useCallback(
    async (sessionId: string): Promise<boolean> => {
      const outcome = await callAuthedJson(
        `/api/sessions/${encodeURIComponent(sessionId)}/kill`,
        {
          method: 'POST',
          body: '{}',
        },
      );
      if (outcome.status === 404) {
        setActionError('Process session already exited.');
      }
      return outcome.ok;
    },
    [callAuthedJson],
  );

  return {
    snapshot,
    connectionState,
    authError,
    actionError,
    clearActionError,
    feedPaused,
    pausedEventCount,
    setFeedPaused,
    authenticateWithBootstrapCode: exchangeCode,
    toggleServerTools,
    muteUnusedServerTools,
    resolveApproval,
    killSession,
  };
}
