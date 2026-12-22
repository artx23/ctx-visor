import { Cpu } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import { Badge, Button, EmptyState } from '../../components/ui';
import {
  escapeVisualSpoofingText,
  formatDurationShort,
  formatInteger,
  formatTokensCompact,
} from '../../lib/format';
import type { ServerSummaryRecord, SessionRecord } from '../../types/studio';

const TH_BASE_CLASS =
  'border-b border-visor-border bg-visor-elevated px-3 py-2 text-xs font-semibold text-visor-muted';

export interface ProcessHealthViewProps {
  sessions: SessionRecord[];
  servers: ServerSummaryRecord[];
  onKillSession: (sessionId: string) => Promise<boolean>;
  onInspectSessionFeed?: (sessionId: string) => void;
}

export function ProcessHealthView({
  sessions,
  servers,
  onKillSession,
  onInspectSessionFeed,
}: ProcessHealthViewProps) {
  const captionId = useId();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [terminatingIds, setTerminatingIds] = useState<Set<string>>(() => new Set());

  const hasActive = sessions.some((s) => s.status === 'active');

  const serverSchemaMap = useMemo(() => {
    const map = new Map<string, ServerSummaryRecord>();
    for (const srv of servers) {
      map.set(srv.serverName, srv);
    }
    return map;
  }, [servers]);

  useEffect(() => {
    if (!hasActive) {
      return;
    }
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [hasActive]);

  const handleTerminate = async (sessionId: string) => {
    setTerminatingIds((prev) => new Set(prev).add(sessionId));
    try {
      await onKillSession(sessionId);
    } finally {
      setTerminatingIds((prev) => {
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
    }
  };

  if (sessions.length === 0) {
    return (
      <EmptyState
        icon={<Cpu />}
        title="No wrapped MCP processes recorded"
        description="Active and recently terminated stdio MCP child process trees supervised by Zombie Reaper are listed here."
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-ui text-visor-muted">
        <span>Supervised MCP child process trees and per-connection call tokens.</span>
        <span>
          Tip: turn any server or tool off in 1 click from{' '}
          <strong className="font-semibold text-visor-fg">Context</strong> without restarting your
          agent.
        </span>
      </div>

      <div
        tabIndex={0}
        role="region"
        aria-labelledby={captionId}
        className="max-h-[560px] overflow-auto rounded-lg border border-visor-border bg-visor-surface"
      >
        <table className="w-full min-w-[800px] table-fixed border-separate border-spacing-0 text-left">
          <caption id={captionId} className="visually-hidden">
            Supervised MCP stdio proxy sessions, per-connection call tokens, and child process health
          </caption>
          <colgroup>
            <col className="w-[136px]" />
            <col className="w-[112px]" />
            <col className="w-[120px]" />
            <col className="w-[108px]" />
            <col />
            <col className="w-[104px]" />
            <col className="w-[176px]" />
          </colgroup>
          <thead className="sticky top-0 z-10">
            <tr>
              <th scope="col" className={TH_BASE_CLASS}>
                Server
              </th>
              <th scope="col" className={TH_BASE_CLASS}>
                Status
              </th>
              <th scope="col" className={TH_BASE_CLASS}>
                PID (shim → child)
              </th>
              <th scope="col" className={`${TH_BASE_CLASS} text-right`}>
                Call tokens
              </th>
              <th scope="col" className={TH_BASE_CLASS}>
                Command (sanitized)
              </th>
              <th scope="col" className={`${TH_BASE_CLASS} text-right`}>
                Uptime / exit
              </th>
              <th scope="col" className={`${TH_BASE_CLASS} text-right`}>
                Actions
              </th>
            </tr>
          </thead>
          <tbody>
            {sessions.map((sess) => {
              const startMs = Date.parse(sess.startedAt);
              const endMs = sess.endedAt ? Date.parse(sess.endedAt) : nowMs;
              const duration =
                Number.isFinite(startMs) && Number.isFinite(endMs)
                  ? formatDurationShort(Math.max(0, endMs - startMs))
                  : '—';
              const safeServer = escapeVisualSpoofingText(sess.serverName);
              const safeCmd = escapeVisualSpoofingText([sess.command, ...sess.args].join(' '));
              const isActive = sess.status === 'active';
              const isTerminating = terminatingIds.has(sess.sessionId);
              const sessionCallTokens = sess.callTokens ?? 0;
              const sessionCalls = sess.callCount ?? 0;
              const srvSummary = serverSchemaMap.get(sess.serverName);

              return (
                <tr key={sess.sessionId} className="hover:bg-visor-elevated/40">
                  <th
                    scope="row"
                    title={safeServer}
                    className="border-b border-visor-border/60 px-3 py-2.5 text-sm font-semibold text-visor-fg"
                  >
                    <div className="truncate">{safeServer}</div>
                    {srvSummary && (
                      <div className="mt-0.5 text-xs font-normal text-visor-muted tabular-nums">
                        Schema: {formatTokensCompact(srvSummary.activeSchemaTokens)}
                      </div>
                    )}
                  </th>
                  <td className="border-b border-visor-border/60 px-3 py-2.5">
                    <Badge
                      tone={
                        isActive
                          ? 'ok'
                          : sess.status === 'exited'
                            ? 'neutral'
                            : 'warn'
                      }
                      dot={isActive}
                    >
                      {isActive ? 'Active' : sess.status === 'exited' ? 'Exited' : 'Disconnected'}
                    </Badge>
                  </td>
                  <td className="overflow-hidden border-b border-visor-border/60 px-3 py-2.5 font-mono text-xs text-visor-muted tabular-nums whitespace-nowrap">
                    {sess.proxyPid} → {sess.childPid ?? '—'}
                  </td>
                  <td className="overflow-hidden border-b border-visor-border/60 px-3 py-2.5 text-right text-ui tabular-nums whitespace-nowrap">
                    <div className="font-semibold text-visor-fg">
                      {formatTokensCompact(sessionCallTokens)}
                    </div>
                    <div className="text-xs text-visor-muted">
                      {formatInteger(sessionCalls)} call{sessionCalls === 1 ? '' : 's'}
                    </div>
                  </td>
                  <td
                    title={safeCmd}
                    className="truncate border-b border-visor-border/60 px-3 py-2.5 font-mono text-xs text-visor-muted"
                  >
                    <code>{safeCmd}</code>
                  </td>
                  <td className="border-b border-visor-border/60 px-3 py-2.5 text-right text-ui text-visor-muted tabular-nums whitespace-nowrap">
                    {isActive
                      ? duration
                      : sess.exitSignal
                        ? `${duration} (${escapeVisualSpoofingText(sess.exitSignal)})`
                        : sess.exitCode !== null
                          ? `${duration} (exit ${sess.exitCode})`
                          : duration}
                  </td>
                  <td className="border-b border-visor-border/60 px-3 py-2.5 text-right whitespace-nowrap">
                    <div className="inline-flex items-center justify-end gap-1.5">
                      {onInspectSessionFeed && (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => onInspectSessionFeed(sess.sessionId)}
                        >
                          Feed
                        </Button>
                      )}
                      {isActive ? (
                        <Button
                          variant="danger"
                          size="xs"
                          disabled={isTerminating}
                          title="Stops the MCP child process (agent must reconnect to restart it)"
                          aria-label={`Terminate ${safeServer} session ${sess.proxyPid}`}
                          onClick={() => void handleTerminate(sess.sessionId)}
                        >
                          {isTerminating ? 'Stopping...' : 'Terminate'}
                        </Button>
                      ) : (
                        <span className="text-ui text-visor-subtle">
                          {sess.status === 'exited' ? 'Ended' : 'Disconnected'}
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
