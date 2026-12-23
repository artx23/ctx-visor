import {
  ChartColumn,
  Hand,
  Layers,
  MessagesSquare,
  Moon,
  ScanEye,
  ShieldCheck,
  Sun,
  Wrench,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Badge,
  Button,
  ErrorBoundary,
  Tabs,
  type TabDefinition,
} from './components/ui';
import {
  AgentSessionsView,
  groupAgentSessions,
} from './features/agent-sessions/AgentSessionsView';
import { ApprovalGateModal } from './features/approval-gate/ApprovalGateModal';
import { DiagnosticsDrawer } from './features/diagnostics/DiagnosticsDrawer';
import {
  buildUnifiedProtectionActions,
  ProtectionView,
} from './features/protection/ProtectionView';
import { TokenXRayView } from './features/token-xray/TokenXRayView';
import { LimitBadge } from './features/usage/LimitBadge';
import { UsageView } from './features/usage/UsageView';
import { formatTokensCompact } from './lib/format';
import { isProtectionEvent } from './lib/session-grouping';
import { useColorScheme } from './lib/use-color-scheme';
import { useStudioStore, type ConnectionState } from './lib/use-studio-store';
import type { LocalSessionReaderStatus } from './types/studio';

type StudioTabId = 'context' | 'sessions' | 'usage' | 'protection';

const FALLBACK_LOCAL_READER: LocalSessionReaderStatus = {
  enabled: false,
  claudeEnabled: true,
  codexEnabled: true,
  antigravityEnabled: true,
  claudeDetected: false,
  codexDetected: false,
  antigravityDetected: false,
  indexedSessionsCount: 0,
  lastScannedAt: null,
  scanProgress: null,
};

function connectionBadgeProps(state: ConnectionState): {
  tone: 'ok' | 'warn' | 'danger' | 'neutral';
  label: string;
  pulse: boolean;
} {
  if (state === 'live') {
    return { tone: 'ok', label: 'Connected', pulse: true };
  }
  if (state === 'connecting' || state === 'bootstrapping') {
    return { tone: 'neutral', label: 'Connecting...', pulse: true };
  }
  if (state === 'reconnecting') {
    return { tone: 'warn', label: 'Reconnecting...', pulse: true };
  }
  return { tone: 'danger', label: 'Locked', pulse: false };
}

export function App() {
  const store = useStudioStore();
  const { resolvedScheme, toggleColorScheme } = useColorScheme();
  const codeInputId = useId();
  const [activeTab, setActiveTab] = useState<StudioTabId>('context');
  const [openedSessionId, setOpenedSessionId] = useState<string | null>(null);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [approvalModalMinimized, setApprovalModalMinimized] = useState(false);

  const { snapshot, connectionState, authError, actionError } = store;
  const { stats } = snapshot;
  const connectionLive = connectionState === 'live';

  const localReader = snapshot.localSessionReader ?? FALLBACK_LOCAL_READER;
  const localSessions = snapshot.localSessions ?? [];
  const approvalHistory = snapshot.approvalHistory ?? [];

  const prevTopApprovalIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const topId = snapshot.pendingApprovals[0]?.requestId;
    if (topId && topId !== prevTopApprovalIdRef.current) {
      setApprovalModalMinimized(false);
    }
    prevTopApprovalIdRef.current = topId;
  }, [snapshot.pendingApprovals]);

  const serverNames = useMemo(
    () => snapshot.servers.map((s) => s.serverName),
    [snapshot.servers],
  );

  const redactionKey = useMemo(
    () => JSON.stringify(snapshot.policies.customRedactionPatterns),
    [snapshot.policies.customRedactionPatterns],
  );

  const workingLocalCount = useMemo(
    () => localSessions.filter((s) => s.status === 'working').length,
    [localSessions],
  );

  const activeMcpCallGroupsCount = useMemo(
    () =>
      groupAgentSessions(snapshot.sessions, snapshot.servers, snapshot.recentEvents).filter(
        (g) =>
          g.status === 'active' &&
          (g.callCount > 0 || g.blockedCount > 0 || g.redactionCount > 0),
      ).length,
    [snapshot.recentEvents, snapshot.servers, snapshot.sessions],
  );

  const protectionEventsCount = useMemo(
    () =>
      buildUnifiedProtectionActions(snapshot.recentEvents, approvalHistory).filter(
        isProtectionEvent,
      ).length,
    [approvalHistory, snapshot.recentEvents],
  );

  const sessionsTabBadge = useMemo(() => {
    if (workingLocalCount > 0) {
      return (
        <Badge tone="ok" dot pulse>
          {workingLocalCount} working
        </Badge>
      );
    }
    if (localReader.enabled && localSessions.length > 0) {
      return (
        <Badge tone="neutral">
          {localSessions.length}
          <span className="visually-hidden"> sessions</span>
        </Badge>
      );
    }
    if (activeMcpCallGroupsCount > 0) {
      return (
        <Badge tone="ok">
          {activeMcpCallGroupsCount}
          <span className="visually-hidden"> active sessions</span>
        </Badge>
      );
    }
    return undefined;
  }, [activeMcpCallGroupsCount, localReader.enabled, localSessions.length, workingLocalCount]);

  const tabs: readonly TabDefinition<StudioTabId>[] = useMemo(
    () => [
      {
        id: 'context',
        label: 'Context',
        icon: <Layers />,
        badge:
          stats.activeSchemaTokens > 0 ? (
            <Badge tone="neutral">
              {formatTokensCompact(stats.activeSchemaTokens)}
              <span className="visually-hidden"> tokens of tool definitions</span>
            </Badge>
          ) : undefined,
      },
      {
        id: 'sessions',
        label: 'Sessions',
        icon: <MessagesSquare />,
        badge: sessionsTabBadge,
      },
      {
        id: 'usage',
        label: 'Usage',
        icon: <ChartColumn />,
        badge: <LimitBadge usage={snapshot.localUsage ?? []} />,
      },
      {
        id: 'protection',
        label: 'Protection',
        icon: <ShieldCheck />,
        badge:
          snapshot.pendingApprovals.length > 0 ? (
            <Badge tone="warn" dot pulse>
              {snapshot.pendingApprovals.length}
              <span className="visually-hidden"> pending approvals</span>
            </Badge>
          ) : protectionEventsCount > 0 ? (
            <Badge tone="neutral">
              {protectionEventsCount}
              <span className="visually-hidden"> protection events</span>
            </Badge>
          ) : undefined,
      },
    ],
    [
      protectionEventsCount,
      sessionsTabBadge,
      snapshot.localUsage,
      snapshot.pendingApprovals.length,
      stats.activeSchemaTokens,
    ],
  );

  const handleManualUnlock = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await store.authenticateWithBootstrapCode(manualCode);
    if (ok) {
      setManualCode('');
    }
  };

  const conn = connectionBadgeProps(connectionState);

  return (
    <div className="min-h-screen bg-visor-bg text-visor-fg">
      <header className="border-b border-visor-border bg-visor-surface py-2.5">
        <a
          href="#studio-main-heading"
          className="visually-hidden fixed top-2 left-2 z-50 rounded border border-visor-accent bg-visor-surface px-3 py-1.5 text-ui text-visor-accent"
        >
          Skip to main content
        </a>

        <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="inline-flex items-center gap-2 font-mono text-base font-semibold tracking-tight text-visor-fg">
              <ScanEye className="size-5 text-visor-accent" />
              ctx-visor
            </span>
            <Badge tone={conn.tone} dot pulse={conn.pulse}>
              {conn.label}
            </Badge>
          </div>

          <div className="flex items-center gap-2">
            {snapshot.pendingApprovals.length > 0 && approvalModalMinimized && (
              <Button
                variant="danger"
                size="xs"
                onClick={() => setApprovalModalMinimized(false)}
              >
                <Hand className="hidden sm:block" />
                Needs approval ({snapshot.pendingApprovals.length})
              </Button>
            )}
            <Button
              variant="secondary"
              size="xs"
              onClick={toggleColorScheme}
              aria-label={
                resolvedScheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'
              }
              title={resolvedScheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            >
              {resolvedScheme === 'dark' ? <Sun /> : <Moon />}
              <span>{resolvedScheme === 'dark' ? 'Light' : 'Dark'}</span>
            </Button>
            <Button
              variant="secondary"
              size="xs"
              onClick={() => setDiagnosticsOpen(true)}
              aria-label="Open diagnostics and raw inspector"
            >
              <Wrench />
              <span>Diagnostics</span>
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1280px] px-4 py-5 sm:px-6">
        <h1 id="studio-main-heading" tabIndex={-1} className="visually-hidden">
          ctx-visor Context Firewall and AI Session Tracker
        </h1>

        {actionError && (
          <div
            role="alert"
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-visor-danger-fill/50 bg-visor-danger-fill/10 px-4 py-2.5"
          >
            <span className="text-sm text-visor-danger">{actionError}</span>
            <Button variant="ghost" size="xs" onClick={store.clearActionError}>
              Dismiss
            </Button>
          </div>
        )}

        {connectionState === 'auth_required' && (
          <section
            aria-label="Session authentication"
            className="mb-5 rounded-lg border border-visor-accent-fill/40 bg-visor-surface p-4"
          >
            <div className="flex flex-col justify-between gap-3 lg:flex-row lg:items-center">
              <div>
                <h2 className="text-base font-semibold text-visor-fg">
                  Connect to local ctx-visor
                </h2>
                <p className="mt-1 text-sm leading-relaxed text-visor-muted">
                  Run{' '}
                  <code className="rounded bg-visor-elevated px-1.5 py-0.5 font-mono text-visor-fg">
                    ctx-visor ui
                  </code>{' '}
                  (or{' '}
                  <code className="rounded bg-visor-elevated px-1.5 py-0.5 font-mono text-visor-fg">
                    npx ctx-visor ui --demo
                  </code>
                  ) to open a connected tab, or paste the code from the link that{' '}
                  <code className="rounded bg-visor-elevated px-1.5 py-0.5 font-mono whitespace-nowrap text-visor-fg">
                    ctx-visor ui --no-open
                  </code>{' '}
                  prints.
                </p>
                {authError && (
                  <p role="alert" className="mt-1.5 text-sm text-visor-danger">
                    {authError}
                  </p>
                )}
              </div>

              <form
                onSubmit={(e) => void handleManualUnlock(e)}
                className="flex flex-wrap items-center gap-2 lg:shrink-0"
              >
                <label htmlFor={codeInputId} className="visually-hidden">
                  One-time session code
                </label>
                <input
                  id={codeInputId}
                  type="password"
                  autoComplete="off"
                  value={manualCode}
                  onChange={(e) => setManualCode(e.target.value)}
                  placeholder="Paste session code..."
                  className="min-h-9 min-w-0 flex-1 rounded-md border border-visor-border bg-visor-bg px-2.5 py-1 text-sm text-visor-fg placeholder:text-visor-subtle focus-visible:border-visor-accent focus-visible:outline-2 focus-visible:outline-visor-accent sm:w-56 sm:flex-none"
                />
                <Button type="submit" variant="primary" size="md">
                  Connect
                </Button>
              </form>
            </div>
          </section>
        )}

        <Tabs
          ariaLabel="Main workspace views"
          tabs={tabs}
          activeTab={activeTab}
          onTabChange={setActiveTab}
          renderPanel={(tabId) => {
            if (tabId === 'context') {
              return (
                <ErrorBoundary fallbackTitle="Context panel error">
                  <TokenXRayView
                    stats={stats}
                    servers={snapshot.servers}
                    tools={snapshot.tools}
                    policies={snapshot.policies}
                    onToggleTools={store.toggleServerTools}
                    onToggleServer={store.toggleServer}
                    onMuteUnusedServer={store.muteUnusedServerTools}
                  />
                </ErrorBoundary>
              );
            }
            if (tabId === 'sessions') {
              return (
                <ErrorBoundary fallbackTitle="Sessions panel error">
                  <AgentSessionsView
                    sessions={snapshot.sessions}
                    servers={snapshot.servers}
                    events={snapshot.recentEvents}
                    localReader={localReader}
                    localSessions={localSessions}
                    redactionKey={redactionKey}
                    selectedLocalId={openedSessionId}
                    onSelectLocalSession={setOpenedSessionId}
                    onConfigureLocalReader={store.configureLocalSessionReader}
                    onRescanLocalSessions={store.rescanLocalSessions}
                    onFetchLocalSessionDetail={store.fetchLocalSessionDetail}
                    onOpenDiagnostics={() => setDiagnosticsOpen(true)}
                  />
                </ErrorBoundary>
              );
            }
            if (tabId === 'usage') {
              return (
                <ErrorBoundary fallbackTitle="Usage panel error">
                  <UsageView
                    localReader={localReader}
                    usage={snapshot.localUsage ?? []}
                    onOpenSessions={() => setActiveTab('sessions')}
                    onOpenSession={(sessionId) => {
                      setOpenedSessionId(sessionId);
                      setActiveTab('sessions');
                    }}
                  />
                </ErrorBoundary>
              );
            }
            return (
              <ErrorBoundary fallbackTitle="Protection panel error">
                <ProtectionView
                  stats={stats}
                  events={snapshot.recentEvents}
                  serverNames={serverNames}
                  approvals={snapshot.pendingApprovals}
                  approvalHistory={approvalHistory}
                  connectionLive={connectionLive}
                  onResolveApproval={store.resolveApproval}
                />
              </ErrorBoundary>
            );
          }}
        />
      </main>

      <ErrorBoundary fallbackTitle="Diagnostics panel error">
        <DiagnosticsDrawer
          open={diagnosticsOpen}
          onClose={() => setDiagnosticsOpen(false)}
          daemonPid={snapshot.daemonPid}
          version={snapshot.version}
          sessions={snapshot.sessions}
          servers={snapshot.servers}
          events={store.feedEvents}
          serverNames={serverNames}
          localReader={localReader}
          onConfigureLocalReader={store.configureLocalSessionReader}
          onRescanLocalSessions={store.rescanLocalSessions}
          onKillSession={store.killSession}
          feedPaused={store.feedPaused}
          pausedEventCount={store.pausedEventCount}
          onTogglePause={store.setFeedPaused}
        />
      </ErrorBoundary>

      <ErrorBoundary fallbackTitle="Approval prompt error">
        <ApprovalGateModal
          approvals={snapshot.pendingApprovals}
          minimized={approvalModalMinimized}
          connectionLive={connectionLive}
          onMinimizeChange={setApprovalModalMinimized}
          onResolve={store.resolveApproval}
        />
      </ErrorBoundary>
    </div>
  );
}
