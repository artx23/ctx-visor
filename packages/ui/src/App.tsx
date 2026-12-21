import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Badge,
  Button,
  ErrorBoundary,
  MetricCard,
  Tabs,
  type TabDefinition,
} from './components/ui';
import {
  ApprovalGateModal,
  ApprovalQueueView,
} from './features/approval-gate/ApprovalGateModal';
import { LiveFeedView } from './features/live-feed/LiveFeedView';
import { ProcessHealthView } from './features/process-health/ProcessHealthView';
import { TokenXRayView } from './features/token-xray/TokenXRayView';
import { formatInteger, formatTokensCompact } from './lib/format';
import { useStudioStore, type ConnectionState } from './lib/use-studio-store';

type StudioTabId = 'xray' | 'feed' | 'approvals' | 'processes';

function connectionBadgeProps(state: ConnectionState): {
  tone: 'ok' | 'warn' | 'danger' | 'neutral';
  label: string;
  pulse: boolean;
} {
  if (state === 'live') {
    return { tone: 'ok', label: 'LIVE · 127.0.0.1', pulse: true };
  }
  if (state === 'connecting' || state === 'bootstrapping') {
    return { tone: 'neutral', label: 'CONNECTING...', pulse: true };
  }
  if (state === 'reconnecting') {
    return { tone: 'warn', label: 'RECONNECTING...', pulse: true };
  }
  return { tone: 'danger', label: 'SESSION LOCKED', pulse: false };
}

export function App() {
  const store = useStudioStore();
  const codeInputId = useId();
  const [activeTab, setActiveTab] = useState<StudioTabId>('xray');
  const [manualCode, setManualCode] = useState('');
  const [approvalModalMinimized, setApprovalModalMinimized] = useState(false);

  const { snapshot, connectionState, authError, actionError } = store;
  const { stats } = snapshot;
  const connectionLive = connectionState === 'live';

  // Surface the modal whenever a brand-new head approval request arrives.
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

  const tabs: readonly TabDefinition<StudioTabId>[] = useMemo(
    () => [
      {
        id: 'xray',
        label: 'Token X-Ray',
        badge:
          snapshot.tools.length > 0 ? (
            <Badge tone="neutral">
              {snapshot.tools.length}
              <span className="visually-hidden"> profiled tools</span>
            </Badge>
          ) : undefined,
      },
      {
        id: 'feed',
        label: 'Live JSON-RPC Feed',
        badge:
          snapshot.recentEvents.length > 0 ? (
            <Badge tone="neutral">
              {snapshot.recentEvents.length}
              <span className="visually-hidden"> recent events</span>
            </Badge>
          ) : undefined,
      },
      {
        id: 'approvals',
        label: 'Approval Gate',
        badge:
          snapshot.pendingApprovals.length > 0 ? (
            <Badge tone="warn" dot pulse>
              {snapshot.pendingApprovals.length}
              <span className="visually-hidden"> pending approvals</span>
            </Badge>
          ) : undefined,
      },
      {
        id: 'processes',
        label: 'Process Health',
        badge:
          stats.activeSessionsCount > 0 ? (
            <Badge tone="ok">
              {stats.activeSessionsCount}
              <span className="visually-hidden"> active sessions</span>
            </Badge>
          ) : undefined,
      },
    ],
    [
      snapshot.pendingApprovals.length,
      snapshot.recentEvents.length,
      snapshot.tools.length,
      stats.activeSessionsCount,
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
      <header className="border-b border-visor-border bg-visor-surface px-4 py-3 sm:px-6">
        <a
          href="#studio-main-heading"
          className="visually-hidden fixed top-2 left-2 z-50 rounded border border-visor-accent bg-visor-surface px-3 py-1.5 font-mono text-xs text-visor-accent"
        >
          Skip to main content
        </a>

        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="font-mono text-sm font-semibold tracking-tight text-visor-fg">
              ctx-visor
            </span>
            <Badge tone={conn.tone} dot pulse={conn.pulse}>
              {conn.label}
            </Badge>
            {snapshot.daemonPid > 0 && (
              <Badge tone="neutral">
                PID {snapshot.daemonPid} · v{snapshot.version}
              </Badge>
            )}
          </div>

          <div className="flex items-center gap-2.5">
            {snapshot.pendingApprovals.length > 0 && approvalModalMinimized && (
              <Button
                variant="danger"
                size="sm"
                onClick={() => setApprovalModalMinimized(false)}
              >
                Review Pending Approval ({snapshot.pendingApprovals.length})
              </Button>
            )}
            <span className="font-mono text-xs text-visor-muted">hex-wave-ai studio</span>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1440px] px-4 py-5 sm:px-6">
        <h1 id="studio-main-heading" tabIndex={-1} className="visually-hidden">
          ctx-visor Local Context Firewall and Token X-Ray Studio
        </h1>

        {actionError && (
          <div
            role="alert"
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-visor-danger/50 bg-visor-danger/10 px-4 py-2.5"
          >
            <span className="font-mono text-xs text-visor-danger">{actionError}</span>
            <Button variant="ghost" size="xs" onClick={store.clearActionError}>
              Dismiss
            </Button>
          </div>
        )}

        {connectionState === 'auth_required' && (
          <section
            aria-label="Session authentication"
            className="mb-5 rounded-lg border border-visor-accent/40 bg-visor-surface p-4"
          >
            <div className="flex flex-col justify-between gap-3 lg:flex-row lg:items-center">
              <div>
                <h2 className="font-mono text-xs font-semibold text-visor-accent uppercase">
                  Local Loopback Session Protection
                </h2>
                <p className="mt-1 text-xs text-visor-muted">
                  Launch{' '}
                  <code className="rounded bg-visor-elevated px-1.5 py-0.5 font-mono text-visor-fg">
                    npx ctx-visor ui
                  </code>{' '}
                  (or{' '}
                  <code className="rounded bg-visor-elevated px-1.5 py-0.5 font-mono text-visor-fg">
                    npx ctx-visor ui --demo
                  </code>
                  ) to open an authenticated tab automatically, or paste a one-time bootstrap code
                  below.
                </p>
                {authError && (
                  <p role="alert" className="mt-1.5 font-mono text-xs text-visor-danger">
                    {authError}
                  </p>
                )}
              </div>

              <form onSubmit={(e) => void handleManualUnlock(e)} className="flex items-center gap-2">
                <label htmlFor={codeInputId} className="visually-hidden">
                  One-time bootstrap code
                </label>
                <input
                  id={codeInputId}
                  type="password"
                  autoComplete="off"
                  value={manualCode}
                  onChange={(e) => setManualCode(e.target.value)}
                  placeholder="Paste bootstrap code..."
                  className="min-h-8 w-56 rounded border border-visor-border bg-visor-bg px-2.5 py-1 font-mono text-xs text-visor-fg placeholder:text-visor-subtle focus-visible:border-visor-accent focus-visible:outline-2 focus-visible:outline-visor-accent"
                />
                <Button type="submit" variant="primary" size="md">
                  Connect
                </Button>
              </form>
            </div>
          </section>
        )}

        <section aria-label="Context firewall telemetry summary" className="mb-5">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
            <MetricCard
              label="Saved Schema Tax"
              value={formatTokensCompact(stats.savedSchemaTokens)}
              sublabel="o200k muted"
              tone={stats.savedSchemaTokens > 0 ? 'ok' : 'neutral'}
            />
            <MetricCard
              label="Active Schema Tax"
              value={formatTokensCompact(stats.activeSchemaTokens)}
              sublabel={`${stats.serversCount} servers`}
              tone="accent"
            />
            <MetricCard
              label="Call Payload Burn"
              value={formatTokensCompact(stats.totalCallTokens)}
              sublabel={`${formatInteger(stats.totalRpcEvents)} RPCs`}
              tone="neutral"
            />
            <MetricCard
              label="Secrets Redacted"
              value={formatInteger(stats.redactedSecretsCount)}
              sublabel="secret shield"
              tone={stats.redactedSecretsCount > 0 ? 'warn' : 'neutral'}
            />
            <MetricCard
              label="Blocked Calls"
              value={formatInteger(stats.blockedCallsCount)}
              sublabel="policy gate"
              tone={stats.blockedCallsCount > 0 ? 'danger' : 'neutral'}
            />
            <MetricCard
              label="Active Sessions"
              value={formatInteger(stats.activeSessionsCount)}
              sublabel={
                stats.pendingApprovalsCount > 0
                  ? `${stats.pendingApprovalsCount} awaiting ok`
                  : `${snapshot.sessions.length} tracked`
              }
              tone={stats.pendingApprovalsCount > 0 ? 'warn' : 'ok'}
            />
          </div>
        </section>

        <Tabs
          ariaLabel="Studio workspace views"
          tabs={tabs}
          activeTab={activeTab}
          onTabChange={setActiveTab}
          renderPanel={(tabId) => {
            if (tabId === 'xray') {
              return (
                <ErrorBoundary fallbackTitle="Token X-Ray panel error">
                  <TokenXRayView
                    servers={snapshot.servers}
                    tools={snapshot.tools}
                    onToggleTools={store.toggleServerTools}
                    onMuteUnusedServer={store.muteUnusedServerTools}
                  />
                </ErrorBoundary>
              );
            }
            if (tabId === 'feed') {
              return (
                <ErrorBoundary fallbackTitle="Live Feed panel error">
                  <LiveFeedView
                    events={snapshot.recentEvents}
                    serverNames={serverNames}
                    paused={store.feedPaused}
                    pausedCount={store.pausedEventCount}
                    onTogglePause={store.setFeedPaused}
                  />
                </ErrorBoundary>
              );
            }
            if (tabId === 'approvals') {
              return (
                <ErrorBoundary fallbackTitle="Approval Queue panel error">
                  <ApprovalQueueView
                    approvals={snapshot.pendingApprovals}
                    connectionLive={connectionLive}
                    onResolve={store.resolveApproval}
                  />
                </ErrorBoundary>
              );
            }
            return (
              <ErrorBoundary fallbackTitle="Process Health panel error">
                <ProcessHealthView
                  sessions={snapshot.sessions}
                  onKillSession={store.killSession}
                />
              </ErrorBoundary>
            );
          }}
        />
      </main>

      <ErrorBoundary fallbackTitle="Approval Gate modal error">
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
