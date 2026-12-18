import { useEffect, useId, useState } from 'react';
import { Badge, Button, EmptyState } from '../../components/ui';
import { escapeVisualSpoofingText, formatDurationShort } from '../../lib/format';
import type { SessionRecord } from '../../types/studio';

const TH_BASE_CLASS =
  'border-b border-visor-border bg-visor-elevated px-3 py-2 font-mono text-[11px] font-semibold tracking-wider text-visor-muted uppercase';

export interface ProcessHealthViewProps {
  sessions: SessionRecord[];
  onKillSession: (sessionId: string) => Promise<boolean>;
}

export function ProcessHealthView({ sessions, onKillSession }: ProcessHealthViewProps) {
  const captionId = useId();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [terminatingIds, setTerminatingIds] = useState<Set<string>>(() => new Set());

  const hasActive = sessions.some((s) => s.status === 'active');

  useEffect(() => {
    if (!hasActive) {
      return;
    }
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
        title="No wrapped MCP processes recorded"
        description="Active and recently terminated stdio MCP child process trees supervised by Zombie Reaper are listed here."
      />
    );
  }

  return (
    <div
      tabIndex={0}
      role="region"
      aria-labelledby={captionId}
      className="max-h-[560px] overflow-auto rounded-lg border border-visor-border bg-visor-surface"
    >
      <table className="min-w-[720px] w-full border-separate border-spacing-0 text-left">
        <caption id={captionId} className="visually-hidden">
          Supervised MCP stdio proxy and child process tree health
        </caption>
        <thead className="sticky top-0 z-10">
          <tr>
            <th scope="col" className={TH_BASE_CLASS}>
              Server
            </th>
            <th scope="col" className={TH_BASE_CLASS}>
              Status
            </th>
            <th scope="col" className={TH_BASE_CLASS}>
              PIDs (Shim → Child)
            </th>
            <th scope="col" className={TH_BASE_CLASS}>
              Command (Sanitized)
            </th>
            <th scope="col" className={`${TH_BASE_CLASS} text-right`}>
              Uptime / Exit
            </th>
            <th scope="col" className={`${TH_BASE_CLASS} text-right`}>
              Action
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

            return (
              <tr key={sess.sessionId} className="hover:bg-visor-elevated/40">
                <th
                  scope="row"
                  className="border-b border-visor-border/60 px-3 py-2.5 font-mono text-xs font-semibold text-visor-fg"
                >
                  {safeServer}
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
                    {sess.status.toUpperCase()}
                  </Badge>
                </td>
                <td className="border-b border-visor-border/60 px-3 py-2.5 font-mono text-xs text-visor-muted tabular-nums whitespace-nowrap">
                  {sess.proxyPid} → {sess.childPid ?? '—'}
                </td>
                <td className="max-w-md truncate border-b border-visor-border/60 px-3 py-2.5 font-mono text-xs text-visor-muted">
                  <code>{safeCmd}</code>
                </td>
                <td className="border-b border-visor-border/60 px-3 py-2.5 text-right font-mono text-xs text-visor-muted tabular-nums whitespace-nowrap">
                  {isActive
                    ? duration
                    : sess.exitSignal
                      ? `${duration} (${escapeVisualSpoofingText(sess.exitSignal)})`
                      : sess.exitCode !== null
                        ? `${duration} (exit ${sess.exitCode})`
                        : duration}
                </td>
                <td className="border-b border-visor-border/60 px-3 py-2.5 text-right">
                  {isActive ? (
                    <Button
                      variant="danger"
                      size="xs"
                      disabled={isTerminating}
                      aria-label={`Terminate ${safeServer} session ${sess.proxyPid}`}
                      onClick={() => void handleTerminate(sess.sessionId)}
                    >
                      {isTerminating ? 'Stopping...' : 'Terminate'}
                    </Button>
                  ) : (
                    <span className="font-mono text-xs text-visor-subtle">
                      {sess.status === 'exited' ? 'Ended' : 'Disconnected'}
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
