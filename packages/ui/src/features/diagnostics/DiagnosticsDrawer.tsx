import { Cpu, Network, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Badge, Button, Drawer, Switch } from '../../components/ui';
import type {
  LocalSessionReaderStatus,
  ServerSummaryRecord,
  SessionRecord,
  StoredRpcEventRecord,
} from '../../types/studio';
import { LiveFeedView } from '../live-feed/LiveFeedView';
import { ProcessHealthView } from '../process-health/ProcessHealthView';

export interface DiagnosticsDrawerProps {
  open: boolean;
  onClose: () => void;
  daemonPid: number;
  version: string;
  sessions: SessionRecord[];
  servers: ServerSummaryRecord[];
  events: StoredRpcEventRecord[];
  serverNames: string[];
  localReader: LocalSessionReaderStatus;
  onConfigureLocalReader: (input: {
    enabled?: boolean;
    claude?: boolean;
    codex?: boolean;
    antigravity?: boolean;
  }) => Promise<boolean>;
  onRescanLocalSessions: () => Promise<boolean>;
  onKillSession: (sessionId: string) => Promise<boolean>;
  feedPaused: boolean;
  pausedEventCount: number;
  onTogglePause: (paused: boolean) => void;
}

export function DiagnosticsDrawer({
  open,
  onClose,
  daemonPid,
  version,
  sessions,
  servers,
  events,
  serverNames,
  localReader,
  onConfigureLocalReader,
  onRescanLocalSessions,
  onKillSession,
  feedPaused,
  pausedEventCount,
  onTogglePause,
}: DiagnosticsDrawerProps) {
  const [section, setSection] = useState<'processes' | 'rpc'>('processes');
  const [sessionFilter, setSessionFilter] = useState<string | null>(null);
  const [rescanBusy, setRescanBusy] = useState(false);

  const handleRescan = async () => {
    setRescanBusy(true);
    try {
      await onRescanLocalSessions();
    } finally {
      setRescanBusy(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      widthClass="max-w-7xl"
      title="Diagnostics & Advanced Inspector"
      subtitle={
        <span className="tabular-nums">
          127.0.0.1 · Daemon PID {daemonPid || '—'} · v{version}
        </span>
      }
    >
      <div className="flex flex-col gap-5">
        <section
          aria-label="Local session reader settings"
          className="rounded-lg border border-visor-border bg-visor-bg p-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-visor-fg">
                  Local AI Session Reader (Read-Only)
                </h2>
                <Badge tone={localReader.enabled ? 'ok' : 'neutral'}>
                  {localReader.enabled ? 'Connected' : 'Off'}
                </Badge>
              </div>
              <p className="mt-0.5 text-ui text-visor-muted">
                Reads the session logs on this computer for titles, times, models and token counts.
                Short excerpts, such as the start of a prompt, stay in memory and are never written
                to disk.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {localReader.enabled && (
                <>
                  <Switch
                    checked={localReader.claudeEnabled}
                    onCheckedChange={(next) => void onConfigureLocalReader({ claude: next })}
                    label="Claude sessions"
                    visibleLabel="Claude"
                    showLabel
                  />
                  <Switch
                    checked={localReader.codexEnabled}
                    onCheckedChange={(next) => void onConfigureLocalReader({ codex: next })}
                    label="OpenAI Codex sessions"
                    visibleLabel="Codex"
                    showLabel
                  />
                  <Switch
                    checked={localReader.antigravityEnabled ?? true}
                    onCheckedChange={(next) => void onConfigureLocalReader({ antigravity: next })}
                    label="Google Antigravity sessions"
                    visibleLabel="Antigravity"
                    showLabel
                  />
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={rescanBusy}
                    onClick={() => void handleRescan()}
                  >
                    <RefreshCw className={rescanBusy ? 'animate-spin' : ''} />
                    {rescanBusy ? 'Scanning...' : 'Rescan'}
                  </Button>
                </>
              )}
              <Button
                variant={localReader.enabled ? 'ghost' : 'primary'}
                size="xs"
                onClick={() =>
                  void onConfigureLocalReader({ enabled: !localReader.enabled })
                }
              >
                {localReader.enabled ? 'Disconnect' : 'Connect'}
              </Button>
            </div>
          </div>
        </section>

        <div className="flex flex-wrap items-center gap-2 border-b border-visor-border pb-2.5">
          <button
            type="button"
            aria-pressed={section === 'processes'}
            onClick={() => setSection('processes')}
            className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
              section === 'processes'
                ? 'bg-visor-elevated text-visor-fg'
                : 'text-visor-muted hover:text-visor-fg'
            }`}
          >
            <Cpu className="size-4" />
            MCP Processes ({sessions.length})
          </button>
          <button
            type="button"
            aria-pressed={section === 'rpc'}
            onClick={() => setSection('rpc')}
            className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
              section === 'rpc'
                ? 'bg-visor-elevated text-visor-fg'
                : 'text-visor-muted hover:text-visor-fg'
            }`}
          >
            <Network className="size-4" />
            Raw JSON-RPC Traffic ({events.length})
          </button>
        </div>

        {section === 'processes' ? (
          <ProcessHealthView
            sessions={sessions}
            servers={servers}
            onKillSession={onKillSession}
            onInspectSessionFeed={(sessionId) => {
              setSessionFilter(sessionId);
              setSection('rpc');
            }}
          />
        ) : (
          <LiveFeedView
            events={events}
            serverNames={serverNames}
            sessions={sessions}
            sessionFilter={sessionFilter}
            onClearSessionFilter={() => setSessionFilter(null)}
            paused={feedPaused}
            pausedCount={pausedEventCount}
            onTogglePause={onTogglePause}
          />
        )}
      </div>
    </Drawer>
  );
}
