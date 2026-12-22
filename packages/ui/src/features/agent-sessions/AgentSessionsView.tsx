import {
  ArrowLeft,
  ArrowLeftRight,
  ChevronRight,
  Clock,
  Coins,
  ListChecks,
  MessagesSquare,
  Plug,
  RefreshCw,
  ShieldCheck,
  SquareTerminal,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Badge,
  Button,
  DonutChart,
  Drawer,
  EmptyState,
  ProgressBar,
  IconChip,
  JsonViewer,
  MetricCard,
  SearchInput,
} from '../../components/ui';
import { agentIcon } from '../../lib/domain-icons';
import {
  createVerifiedRedactionHighlighter,
  escapeVisualSpoofingText,
  formatClockTime,
  formatDurationShort,
  formatInteger,
  formatTokensCompact,
  REDACTED_PLACEHOLDER_REGEX,
} from '../../lib/format';
import {
  groupAgentSessions,
  normalizeAgentClientName,
  type GroupedAgentSession,
} from '../../lib/session-grouping';
import type {
  LocalCorrelatedFirewallCall,
  LocalSessionDetail,
  LocalSessionReaderStatus,
  LocalSessionSummary,
  ServerSummaryRecord,
  SessionRecord,
  StoredRpcEventRecord,
} from '../../types/studio';

export { groupAgentSessions, normalizeAgentClientName, type GroupedAgentSession };

function formatClockTimer(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return '00:00';
  }
  const totalSeconds = Math.floor(durationMs / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

function formatRelativeAgo(iso: string, nowMs: number): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) {
    return '';
  }
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1_000));
  if (diffSec < 60) {
    return 'just now';
  }
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) {
    return `${mins}m ago`;
  }
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) {
    return `${hrs}h ago`;
  }
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function computeActiveModelTokens(tokens: {
  newInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}): number {
  return tokens.newInputTokens + tokens.cacheWriteTokens + tokens.outputTokens;
}

/** Only heavy steps stand out; everything else stays quiet. */
function stepTokensClass(tokens: number): string {
  if (tokens >= 8_000) {
    return 'font-semibold text-visor-warn';
  }
  return tokens >= 1_200 ? 'font-medium text-visor-fg' : '';
}

export interface AgentSessionsViewProps {
  sessions: SessionRecord[];
  servers: ServerSummaryRecord[];
  events: StoredRpcEventRecord[];
  localReader: LocalSessionReaderStatus;
  localSessions: LocalSessionSummary[];
  /** Changes whenever the redaction rules change, so text masked by the old rules is dropped. */
  redactionKey: string;
  onConfigureLocalReader: (input: {
    enabled?: boolean;
    claude?: boolean;
    codex?: boolean;
    antigravity?: boolean;
  }) => Promise<boolean>;
  onRescanLocalSessions: () => Promise<boolean>;
  onFetchLocalSessionDetail: (sessionId: string) => Promise<LocalSessionDetail | null>;
  onOpenDiagnostics: () => void;
}

export function AgentSessionsView({
  sessions,
  servers,
  events,
  localReader,
  localSessions,
  redactionKey,
  onConfigureLocalReader,
  onRescanLocalSessions,
  onFetchLocalSessionDetail,
  onOpenDiagnostics,
}: AgentSessionsViewProps) {
  const [providerFilter, setProviderFilter] = useState<
    'all' | 'claude' | 'codex' | 'antigravity'
  >('all');
  const [query, setQuery] = useState('');
  const [selectedLocalId, setSelectedLocalId] = useState<string | null>(null);
  const [localDetail, setLocalDetail] = useState<LocalSessionDetail | null>(null);
  const [detailReceivedAtMs, setDetailReceivedAtMs] = useState(0);
  const [detailLoading, setDetailLoading] = useState(false);
  const [expandedTaskIds, setExpandedTaskIds] = useState<Set<string>>(() => new Set());
  const initializedExpansionSessionRef = useRef<string | null>(null);
  const loadedDetailIdRef = useRef<string | null>(null);
  const loadedRedactionKeyRef = useRef(redactionKey);
  const [inspectedFirewallCall, setInspectedFirewallCall] =
    useState<LocalCorrelatedFirewallCall | null>(null);
  const [selectedMcpGroupId, setSelectedMcpGroupId] = useState<string | null>(null);
  const [connectingReader, setConnectingReader] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const groupedMcp = useMemo(
    () => groupAgentSessions(sessions, servers, events),
    [events, servers, sessions],
  );

  // Separate real MCP tool-calling sessions from 0-call idle background pipes.
  const activeMcpActivityGroups = useMemo(
    () =>
      groupedMcp.filter(
        (g) => g.callCount > 0 || g.blockedCount > 0 || g.redactionCount > 0,
      ),
    [groupedMcp],
  );
  const idleMcpPipeGroups = useMemo(
    () =>
      groupedMcp.filter(
        (g) =>
          g.status === 'active' &&
          g.callCount === 0 &&
          g.blockedCount === 0 &&
          g.redactionCount === 0,
      ),
    [groupedMcp],
  );

  const anyWorkingTimer =
    localSessions.some((s) => s.status === 'working') ||
    localDetail?.status === 'working' ||
    activeMcpActivityGroups.some((g) => g.status === 'active');

  useEffect(() => {
    setNowMs(Date.now());
    // Idle sessions still need a slow tick, or "just now" would stay on screen forever.
    const timer = setInterval(() => setNowMs(Date.now()), anyWorkingTimer ? 1_000 : 30_000);
    return () => clearInterval(timer);
  }, [anyWorkingTimer]);

  const selectedSummaryFingerprint = useMemo(() => {
    if (!selectedLocalId) {
      return '';
    }
    const match = localSessions.find((s) => s.id === selectedLocalId);
    if (!match) {
      return 'missing';
    }
    return [
      match.status,
      match.taskCount,
      match.lastActivityAt,
      match.tokens.totalModelTokens,
      match.mcpTokens,
      match.mcpCallCount,
      match.blockedCount,
      match.redactionCount,
    ].join('|');
  }, [localSessions, selectedLocalId]);

  // Load and keep selected local session detail synchronized without disturbing user-toggled dropdowns.
  useEffect(() => {
    if (!selectedLocalId || !localReader.enabled) {
      setSelectedLocalId(null);
      setInspectedFirewallCall(null);
      setDetailLoading(false);
      setLocalDetail(null);
      initializedExpansionSessionRef.current = null;
      loadedDetailIdRef.current = null;
      return;
    }
    let cancelled = false;
    if (loadedRedactionKeyRef.current !== redactionKey) {
      loadedRedactionKeyRef.current = redactionKey;
      loadedDetailIdRef.current = null;
      setLocalDetail(null);
    }
    if (loadedDetailIdRef.current !== selectedLocalId) {
      setDetailLoading(true);
    }

    void onFetchLocalSessionDetail(selectedLocalId).then((detail) => {
      if (cancelled) {
        return;
      }
      loadedDetailIdRef.current = detail ? detail.id : null;
      setLocalDetail(detail);
      setDetailReceivedAtMs(Date.now());
      setDetailLoading(false);
      if (detail && initializedExpansionSessionRef.current !== selectedLocalId) {
        initializedExpansionSessionRef.current = selectedLocalId;
        setExpandedTaskIds(
          detail.tasks.length > 0 ? new Set([detail.tasks[0]!.taskId]) : new Set(),
        );
      }
    });

    return () => {
      cancelled = true;
    };
  }, [
    localReader.enabled,
    onFetchLocalSessionDetail,
    redactionKey,
    selectedLocalId,
    selectedSummaryFingerprint,
  ]);

  const filteredLocalSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return localSessions.filter((s) => {
      if (
        providerFilter === 'claude' &&
        s.provider !== 'claude-desktop-code' &&
        s.provider !== 'claude-code'
      ) {
        return false;
      }
      if (providerFilter === 'codex' && s.provider !== 'codex') {
        return false;
      }
      if (providerFilter === 'antigravity' && s.provider !== 'antigravity') {
        return false;
      }
      if (!q) {
        return true;
      }
      return (
        s.title.toLowerCase().includes(q) ||
        s.projectName.toLowerCase().includes(q) ||
        s.providerLabel.toLowerCase().includes(q) ||
        (s.cwd ?? '').toLowerCase().includes(q)
      );
    });
  }, [localSessions, providerFilter, query]);

  const workingLocalSessions = useMemo(
    () => filteredLocalSessions.filter((s) => s.status === 'working'),
    [filteredLocalSessions],
  );
  const recentLocalSessions = useMemo(
    () => filteredLocalSessions.filter((s) => s.status !== 'working'),
    [filteredLocalSessions],
  );

  const { scanProgress } = localReader;
  const sessionsTotal = scanProgress?.filesTotal ?? null;
  const isReadingHistory = scanProgress !== null || localReader.lastScannedAt === null;

  const inspectedEvents = useMemo(() => {
    if (!inspectedFirewallCall) {
      return { req: undefined, res: undefined };
    }
    const req = events.find((e) => e.id === inspectedFirewallCall.eventId);
    const res =
      inspectedFirewallCall.responseEventId !== null
        ? events.find((e) => e.id === inspectedFirewallCall.responseEventId)
        : undefined;
    return { req, res };
  }, [events, inspectedFirewallCall]);

  const inspectedHighlighter = useMemo(
    () =>
      createVerifiedRedactionHighlighter(
        new Set(inspectedFirewallCall?.redactionPlaceholders ?? []),
      ),
    [inspectedFirewallCall],
  );

  const handleConnectReader = async () => {
    setConnectingReader(true);
    try {
      // Keep the sources the user turned off, unless that would leave nothing to read.
      const anySourceOn =
        localReader.claudeEnabled || localReader.codexEnabled || localReader.antigravityEnabled;
      await onConfigureLocalReader(
        anySourceOn
          ? { enabled: true }
          : { enabled: true, claude: true, codex: true, antigravity: true },
      );
    } finally {
      setConnectingReader(false);
    }
  };

  const handleRescan = async () => {
    setRescanning(true);
    try {
      await onRescanLocalSessions();
    } finally {
      setRescanning(false);
    }
  };

  if (selectedLocalId) {
    const summaryFallback = localSessions.find((s) => s.id === selectedLocalId);
    const activeSession = localDetail ?? summaryFallback;

    if (!activeSession) {
      return (
        <div className="flex flex-col gap-4">
          <div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setSelectedLocalId(null);
                setLocalDetail(null);
                setExpandedTaskIds(new Set());
              }}
            >
              <ArrowLeft />
              Back to sessions
            </Button>
          </div>
          {detailLoading ? (
            <EmptyState title="Loading session" description="Reading its history again." />
          ) : (
            <EmptyState
              title="Session not found"
              description="This session may have been archived or removed."
            />
          )}
        </div>
      );
    }

    if (activeSession) {
      const startedMs = Date.parse(activeSession.startedAt);
      const lastMs =
        activeSession.status === 'working'
          ? nowMs
          : Date.parse(activeSession.lastActivityAt);
      const totalElapsedMs =
        Number.isFinite(startedMs) && Number.isFinite(lastMs)
          ? Math.max(0, lastMs - startedMs)
          : 0;

      const currentTaskStartMs = activeSession.currentTaskStartedAt
        ? Date.parse(activeSession.currentTaskStartedAt)
        : Number.NaN;
      const tasks = localDetail?.tasks ?? [];
      // Count on from the daemon's durations: they leave out idle gaps and include dropped tasks.
      const sinceDetailMs =
        localDetail?.status === 'working' ? Math.max(0, nowMs - detailReceivedAtMs) : 0;
      const workingTask = tasks.find((t) => t.status === 'working');
      const liveTaskElapsedMs = workingTask
        ? workingTask.durationMs + sinceDetailMs
        : activeSession.status === 'working' && Number.isFinite(currentTaskStartMs)
          ? Math.max(0, nowMs - currentTaskStartMs)
          : 0;
      const liveWorkingDurationMs = activeSession.workingDurationMs + sinceDetailMs;

      return (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-visor-border bg-visor-surface p-4">
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => {
                    setSelectedLocalId(null);
                    setLocalDetail(null);
                    setExpandedTaskIds(new Set());
                  }}
                >
                  <ArrowLeft />
                  Sessions
                </Button>
                <span className="text-ui text-visor-muted">
                  <span className="font-semibold text-visor-fg">
                    {escapeVisualSpoofingText(activeSession.projectName)}
                  </span>
                  {' · '}
                  {escapeVisualSpoofingText(activeSession.providerLabel)}
                  {activeSession.model
                    ? ` · ${escapeVisualSpoofingText(activeSession.model)}`
                    : ''}
                </span>
              </div>

              <h2 className="text-lg font-semibold text-visor-fg">
                {escapeVisualSpoofingText(activeSession.title)}
              </h2>

              {activeSession.cwd && (
                <div className="font-mono text-xs text-visor-muted">
                  {escapeVisualSpoofingText(activeSession.cwd)}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {activeSession.status === 'working' ? (
                <Badge tone="ok" dot pulse>
                  Working · {formatClockTimer(liveTaskElapsedMs)}
                </Badge>
              ) : (
                <Badge tone="neutral">
                  Idle · {formatRelativeAgo(activeSession.lastActivityAt, nowMs)}
                </Badge>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              icon={<Clock />}
              label="Working time"
              value={
                liveWorkingDurationMs > 0
                  ? formatDurationShort(liveWorkingDurationMs)
                  : activeSession.status === 'working'
                    ? formatClockTimer(liveTaskElapsedMs)
                    : '—'
              }
              sublabel={`Total session span: ${formatDurationShort(totalElapsedMs)}`}
              tone={activeSession.status === 'working' ? 'ok' : 'neutral'}
            />
            <MetricCard
              icon={<ListChecks />}
              label="Tasks"
              value={formatInteger(activeSession.taskCount)}
              sublabel={
                activeSession.status === 'working'
                  ? '1 task running now'
                  : 'User prompts in this session'
              }
              tone="neutral"
            />
            <MetricCard
              icon={<Coins />}
              label="New & output tokens"
              value={
                activeSession.tokensAvailable
                  ? formatTokensCompact(computeActiveModelTokens(activeSession.tokens))
                  : 'VM isolated'
              }
              sublabel={
                activeSession.tokensAvailable
                  ? `${formatTokensCompact(activeSession.tokens.newInputTokens + activeSession.tokens.cacheWriteTokens)} new in · ${formatTokensCompact(activeSession.tokens.outputTokens)} out`
                  : 'Transcript stored inside Cowork VM'
              }
              tone="accent"
            />
            <MetricCard
              icon={<ArrowLeftRight />}
              label={
                activeSession.mcpTokens > 0
                  ? 'MCP call tokens'
                  : activeSession.mcpCallCount > 0
                    ? 'MCP calls in log'
                    : 'Context window'
              }
              value={
                activeSession.mcpTokens > 0
                  ? formatTokensCompact(activeSession.mcpTokens)
                  : activeSession.mcpCallCount > 0
                    ? `${formatInteger(activeSession.mcpCallCount)} calls`
                    : activeSession.lastContextWindowTokens &&
                        activeSession.lastContextWindowTokens > 0
                      ? `~${formatTokensCompact(activeSession.lastContextWindowTokens)}`
                      : '0'
              }
              sublabel={
                activeSession.mcpTokens > 0
                  ? `${activeSession.measuredMcpCallCount < activeSession.mcpCallCount ? `${activeSession.measuredMcpCallCount} of ${activeSession.mcpCallCount} calls measured` : `${activeSession.mcpCallCount} wrapped call${activeSession.mcpCallCount === 1 ? '' : 's'}`}${activeSession.redactionCount > 0 ? ` · ${activeSession.redactionCount} secret${activeSession.redactionCount === 1 ? '' : 's'} hidden` : ''}${activeSession.blockedCount > 0 ? ` · ${activeSession.blockedCount} blocked` : ''}`
                  : activeSession.mcpCallCount > 0
                    ? 'From the transcript, no recent ctx-visor data'
                    : 'Current conversation context size'
              }
              tone={
                activeSession.blockedCount > 0
                  ? 'danger'
                  : activeSession.redactionCount > 0
                    ? 'warn'
                    : 'neutral'
              }
            />
          </div>

          {activeSession.tokensAvailable && activeSession.tokens.totalModelTokens > 0 && (
            <section
              aria-label="Model token breakdown"
              className="rounded-lg border border-visor-border bg-visor-surface p-4"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-sm font-semibold text-visor-fg">
                  Where the model tokens went
                </h3>
                {activeSession.lastContextWindowTokens &&
                  activeSession.lastContextWindowTokens > 0 && (
                    <span className="text-ui text-visor-muted tabular-nums">
                      Current chat context: ~
                      {formatTokensCompact(activeSession.lastContextWindowTokens)} tokens
                    </span>
                  )}
              </div>
              <div className="mt-4">
                <DonutChart
                  label="Model tokens by type"
                  centerValue={formatTokensCompact(activeSession.tokens.totalModelTokens)}
                  centerLabel="tokens in all API calls"
                  segments={[
                    {
                      id: 'new',
                      label: 'New context',
                      hint: 'Your prompts, files and tool results (input + cache write)',
                      value:
                        activeSession.tokens.newInputTokens + activeSession.tokens.cacheWriteTokens,
                      color: 'var(--color-visor-chart-1)',
                      valueText: formatInteger(
                        activeSession.tokens.newInputTokens + activeSession.tokens.cacheWriteTokens,
                      ),
                    },
                    {
                      id: 'output',
                      label: 'Output',
                      hint: 'Written by the model',
                      value: activeSession.tokens.outputTokens,
                      color: 'var(--color-visor-chart-4)',
                      valueText: formatInteger(activeSession.tokens.outputTokens),
                    },
                    {
                      id: 'cached',
                      label: 'Cached history',
                      hint: 'Earlier conversation re-read on every call, ~90% cheaper',
                      value: activeSession.tokens.cacheReadTokens,
                      color: 'var(--color-visor-chart-3)',
                      valueText: formatInteger(activeSession.tokens.cacheReadTokens),
                    },
                  ]}
                />
              </div>
            </section>
          )}

          <section aria-label="Tasks in this session" className="flex flex-col gap-3">
            <h3 className="text-base font-semibold text-visor-fg">
              Tasks &amp; execution steps ({tasks.length})
            </h3>

            {detailLoading && tasks.length === 0 ? (
              <div className="rounded-lg border border-visor-border bg-visor-surface p-4 text-sm text-visor-muted">
                Loading task timeline...
              </div>
            ) : tasks.length === 0 ? (
              <div className="rounded-lg border border-visor-border bg-visor-surface p-4 text-sm text-visor-muted">
                Detailed per-step log is not available on disk for this session.
              </div>
            ) : (
              <div className="flex flex-col gap-2.5">
                {tasks.map((task) => {
                  const isExpanded = expandedTaskIds.has(task.taskId);
                  const taskDisplayDuration =
                    task.status === 'working'
                      ? formatClockTimer(task.durationMs + sinceDetailMs)
                      : formatDurationShort(task.durationMs);

                  return (
                    <div
                      key={task.taskId}
                      className="overflow-hidden rounded-lg border border-visor-border bg-visor-surface"
                    >
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        onClick={() => {
                          setExpandedTaskIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(task.taskId)) {
                              next.delete(task.taskId);
                            } else {
                              next.add(task.taskId);
                            }
                            return next;
                          });
                        }}
                        className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-3 px-4 py-3 text-left hover:bg-visor-elevated/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-visor-accent"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <ChevronRight
                            className={`size-4 shrink-0 text-visor-muted transition-transform ${
                              isExpanded ? 'rotate-90' : ''
                            }`}
                          />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-ui text-visor-muted tabular-nums">
                                #{task.taskNumber}
                              </span>
                              <span className="truncate text-sm font-medium text-visor-fg">
                                {escapeVisualSpoofingText(task.title)}
                              </span>
                              {task.status === 'working' && (
                                <Badge tone="ok" dot pulse>
                                  Working
                                </Badge>
                              )}
                              {task.status === 'aborted' && <Badge tone="warn">Stopped</Badge>}
                              {task.blockedCount > 0 && (
                                <Badge tone="danger">{task.blockedCount} blocked</Badge>
                              )}
                              {task.redactionCount > 0 && (
                                <Badge tone="warn">
                                  {task.redactionCount} secret{task.redactionCount === 1 ? '' : 's'}{' '}
                                  hidden
                                </Badge>
                              )}
                            </div>
                            <div className="mt-0.5 text-ui text-visor-muted">
                              Started {formatClockTime(task.startedAt)} · {task.steps.length} step
                              {task.steps.length === 1 ? '' : 's'}
                              {task.mcpCallCount > 0
                                ? ` (${task.mcpCallCount} MCP)`
                                : ''}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-5 text-ui text-visor-muted tabular-nums">
                          <div className="text-right">
                            {task.tokens.totalModelTokens > 0 && (
                              <div
                                title={`New input + cache write: ${formatInteger(task.tokens.newInputTokens + task.tokens.cacheWriteTokens)} · Output: ${formatInteger(task.tokens.outputTokens)}`}
                                className="font-semibold text-visor-fg"
                              >
                                {formatTokensCompact(computeActiveModelTokens(task.tokens))} new +
                                out
                              </div>
                            )}
                            {(task.tokens.cacheReadTokens > 0 || task.mcpTokens > 0) && (
                              <div
                                title={
                                  task.tokens.cacheReadTokens > 0
                                    ? `Existing conversation history re-read from prompt cache (${formatInteger(task.tokens.cacheReadTokens)} tokens, ~90% cheaper than new tokens)`
                                    : undefined
                                }
                              >
                                {[
                                  task.tokens.cacheReadTokens > 0
                                    ? `${formatTokensCompact(task.tokens.cacheReadTokens)} cached`
                                    : null,
                                  task.mcpTokens > 0
                                    ? `${formatTokensCompact(task.mcpTokens)} MCP`
                                    : null,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </div>
                            )}
                          </div>
                          <span
                            className={`w-14 text-right font-medium ${
                              task.status === 'working' ? 'text-visor-ok' : 'text-visor-fg'
                            }`}
                          >
                            {taskDisplayDuration}
                          </span>
                        </div>
                      </button>

                      {isExpanded && (
                        <div className="border-t border-visor-border bg-visor-bg/40 px-4 py-3">
                          {task.steps.length === 0 ? (
                            <p className="text-sm text-visor-muted">
                              Direct model reply (no tool steps invoked).
                            </p>
                          ) : (
                            <ul className="divide-y divide-visor-border/50">
                              {task.steps.map((step) => {
                                const fw = step.firewallCall;
                                const estStepTokens = step.stepTokens ?? 0;
                                const safeSummary = step.summary
                                  ? escapeVisualSpoofingText(step.summary)
                                  : null;
                                const durationLabel =
                                  fw?.latencyMs !== null && fw?.latencyMs !== undefined
                                    ? formatDurationShort(fw.latencyMs)
                                    : step.durationMs !== null
                                      ? formatDurationShort(step.durationMs)
                                      : task.status === 'working'
                                        ? 'running...'
                                        : 'no result';

                                return (
                                  <li
                                    key={step.stepId}
                                    className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-sm md:flex-nowrap"
                                  >
                                    <div className="flex min-w-0 grow basis-full flex-wrap items-center gap-x-2 gap-y-1 md:basis-0 md:flex-nowrap">
                                      <span className="inline-flex w-16 shrink-0 items-center gap-1.5 text-xs text-visor-muted">
                                        {step.kind === 'mcp' ? (
                                          <Plug className="size-3.5" />
                                        ) : (
                                          <SquareTerminal className="size-3.5" />
                                        )}
                                        {step.kind === 'mcp' ? 'MCP' : 'Local'}
                                      </span>
                                      <span className="min-w-0 font-mono font-medium break-words text-visor-fg md:shrink-0">
                                        {step.serverName
                                          ? `${escapeVisualSpoofingText(step.serverName)} / ${escapeVisualSpoofingText(step.toolName)}`
                                          : escapeVisualSpoofingText(step.toolName)}
                                      </span>
                                      {safeSummary && (
                                        <span
                                          title={safeSummary}
                                          className="min-w-0 truncate text-visor-muted"
                                        >
                                          — {safeSummary}
                                        </span>
                                      )}
                                      {fw?.blocked && <Badge tone="danger">Blocked</Badge>}
                                      {fw && fw.redactionCount > 0 && (
                                        <Badge tone="warn">
                                          {fw.redactionCount} secret
                                          {fw.redactionCount === 1 ? '' : 's'} hidden
                                        </Badge>
                                      )}
                                      {step.isError && !fw?.blocked && (
                                        <Badge tone="warn">Tool error</Badge>
                                      )}
                                    </div>

                                    <div className="ml-auto flex shrink-0 items-center gap-2.5 text-ui text-visor-muted tabular-nums">
                                      {fw && fw.mcpTokens > 0 ? (
                                        <span
                                          title={`Exact MCP call tokens profiled by ctx-visor (${formatInteger(fw.mcpTokens)} o200k_base tokens)`}
                                          className={stepTokensClass(fw.mcpTokens)}
                                        >
                                          {formatTokensCompact(fw.mcpTokens)} tokens
                                        </span>
                                      ) : estStepTokens > 0 ? (
                                        <span
                                          title={`Arguments: ~${formatInteger(step.inputTokens ?? 0)} tokens · Output added to context: ~${formatInteger(step.outputTokens ?? 0)} tokens`}
                                          className={stepTokensClass(estStepTokens)}
                                        >
                                          ~{formatTokensCompact(estStepTokens)} tokens
                                        </span>
                                      ) : null}
                                      <span className="inline-block w-14 text-right">
                                        {durationLabel}
                                      </span>
                                      {fw && (
                                        <Button
                                          variant="ghost"
                                          size="xs"
                                          onClick={() => setInspectedFirewallCall(fw)}
                                        >
                                          Inspect
                                        </Button>
                                      )}
                                    </div>
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <Drawer
            open={inspectedFirewallCall !== null}
            onClose={() => setInspectedFirewallCall(null)}
            title={
              inspectedFirewallCall
                ? `${escapeVisualSpoofingText(inspectedFirewallCall.serverName)} / ${escapeVisualSpoofingText(inspectedFirewallCall.toolName)}`
                : 'MCP call details'
            }
            subtitle={
              inspectedFirewallCall
                ? `${formatInteger(inspectedFirewallCall.mcpTokens)} MCP tokens${inspectedFirewallCall.latencyMs !== null ? ` · ${formatDurationShort(inspectedFirewallCall.latencyMs)}` : ''}`
                : undefined
            }
          >
            {inspectedFirewallCall && (
              <div className="flex flex-col gap-4">
                {inspectedFirewallCall.policyReason && (
                  <div className="rounded-lg border border-visor-danger-fill/40 bg-visor-danger-fill/10 p-3 text-sm text-visor-danger">
                    {escapeVisualSpoofingText(inspectedFirewallCall.policyReason)}
                  </div>
                )}
                {inspectedFirewallCall.redactionPlaceholders.length > 0 && (
                  <div className="rounded-lg border border-visor-warn-fill/40 bg-visor-warn-fill/10 p-3">
                    <div className="text-sm font-semibold text-visor-warn">
                      Secrets hidden from agent
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {inspectedFirewallCall.redactionPlaceholders.map((p) => (
                        <Badge key={p} tone="warn" className="font-mono">
                          {escapeVisualSpoofingText(p)}
                        </Badge>
                      ))}
                    </div>
                  </div>
                )}
                {!inspectedEvents.req && !inspectedEvents.res && (
                  <p className="text-sm text-visor-muted">
                    The request and result are no longer available: ctx-visor shows only recent
                    calls.
                  </p>
                )}
                {inspectedEvents.req && (
                  <JsonViewer
                    title="Sanitized request"
                    value={inspectedEvents.req.payload}
                    maxHeightClass="max-h-[260px]"
                    highlightRegex={REDACTED_PLACEHOLDER_REGEX}
                    renderHighlight={inspectedHighlighter}
                  />
                )}
                {inspectedEvents.res && (
                  <JsonViewer
                    title="Sanitized tool result"
                    value={inspectedEvents.res.payload}
                    maxHeightClass="max-h-[320px]"
                    highlightRegex={REDACTED_PLACEHOLDER_REGEX}
                    renderHighlight={inspectedHighlighter}
                  />
                )}
              </div>
            )}
          </Drawer>
        </div>
      );
    }
  }

  const selectedMcpGroup = selectedMcpGroupId
    ? (activeMcpActivityGroups.find((g) => g.groupId === selectedMcpGroupId) ?? null)
    : null;
  if (selectedMcpGroup) {
    const grpEvents = events.filter(
      (e) =>
        e.sessionId !== null &&
        selectedMcpGroup.sessionIds.has(e.sessionId) &&
        (e.method === 'tools/call' ||
          e.method === 'resources/read' ||
          e.method === 'prompts/get' ||
          e.toolName !== null),
    );
    const elapsedMs = Math.max(
      0,
      (selectedMcpGroup.endedAtMs ?? nowMs) - selectedMcpGroup.startedAtMs,
    );

    return (
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-visor-border bg-visor-surface p-4">
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="secondary" size="xs" onClick={() => setSelectedMcpGroupId(null)}>
              <ArrowLeft />
              Sessions
            </Button>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-lg font-semibold text-visor-fg">
                  {escapeVisualSpoofingText(selectedMcpGroup.agentLabel)}
                </h2>
                <Badge tone="neutral">MCP activity only</Badge>
              </div>
              <p className="mt-0.5 text-ui text-visor-muted">
                Connected servers:{' '}
                {escapeVisualSpoofingText(selectedMcpGroup.serverNames.join(', '))}
              </p>
            </div>
          </div>
          <Badge tone={selectedMcpGroup.status === 'active' ? 'ok' : 'neutral'}>
            Elapsed {formatClockTimer(elapsedMs)}
          </Badge>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <MetricCard
            icon={<Plug />}
            label="MCP tool calls"
            value={formatInteger(selectedMcpGroup.callCount)}
            sublabel={`${formatDurationShort(selectedMcpGroup.totalLatencyMs)} total tool wait`}
            tone="neutral"
          />
          <MetricCard
            icon={<ArrowLeftRight />}
            label="MCP call tokens"
            value={formatTokensCompact(selectedMcpGroup.callTokens)}
            sublabel="Arguments + tool results"
            tone="accent"
          />
          <MetricCard
            icon={<ShieldCheck />}
            label="Protection"
            value={`${selectedMcpGroup.redactionCount} hidden · ${selectedMcpGroup.blockedCount} blocked`}
            sublabel="Secrets masked & calls stopped"
            tone={
              selectedMcpGroup.blockedCount > 0
                ? 'danger'
                : selectedMcpGroup.redactionCount > 0
                  ? 'warn'
                  : 'ok'
            }
          />
        </div>

        <div className="rounded-lg border border-visor-border bg-visor-surface p-4">
          <h3 className="mb-3 text-sm font-semibold text-visor-fg">Recent MCP tool calls</h3>
          {grpEvents.length === 0 ? (
            <p className="text-sm text-visor-muted">No recent calls in memory buffer.</p>
          ) : (
            <ul className="divide-y divide-visor-border/60">
              {grpEvents
                .filter((e) => e.direction === 'agent_to_server')
                .map((evt) => (
                  <li
                    key={evt.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-2 text-ui"
                  >
                    <div className="flex items-center gap-2 font-mono">
                      <span className="text-visor-muted">
                        {escapeVisualSpoofingText(evt.serverName)} /
                      </span>
                      <span className="font-medium text-visor-fg">
                        {escapeVisualSpoofingText(evt.toolName ?? evt.method ?? 'call')}
                      </span>
                      {evt.blocked && <Badge tone="danger">Blocked</Badge>}
                    </div>
                    <div className="text-visor-muted tabular-nums">
                      {formatClockTime(evt.createdAt)}
                    </div>
                  </li>
                ))}
            </ul>
          )}
        </div>
      </div>
    );
  }

  const renderLocalSessionCard = (sess: LocalSessionSummary) => {
    const taskStartMs = sess.currentTaskStartedAt ? Date.parse(sess.currentTaskStartedAt) : Number.NaN;
    const liveTaskMs =
      sess.status === 'working' && Number.isFinite(taskStartMs)
        ? Math.max(0, nowMs - taskStartMs)
        : 0;

    const AgentIcon = agentIcon(sess.provider);

    return (
      <li key={sess.id}>
        <button
          type="button"
          onClick={() => {
            setExpandedTaskIds(new Set());
            setSelectedLocalId(sess.id);
          }}
          className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-3 rounded-lg border border-visor-border bg-visor-surface px-4 py-3.5 text-left transition-colors hover:border-visor-accent-fill/60 hover:bg-visor-elevated/40 focus-visible:outline-2 focus-visible:outline-visor-accent"
        >
          <IconChip tone={sess.status === 'working' ? 'ok' : 'neutral'}>
            <AgentIcon />
          </IconChip>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-ui text-visor-muted">
                <span className="font-semibold text-visor-fg">
                  {escapeVisualSpoofingText(sess.projectName)}
                </span>
                {' · '}
                {escapeVisualSpoofingText(sess.providerLabel)}
                {sess.status === 'working'
                  ? ''
                  : ` · ${formatRelativeAgo(sess.lastActivityAt, nowMs)}`}
              </span>
              {sess.status === 'working' && (
                <Badge tone="ok" dot pulse>
                  Working {formatClockTimer(liveTaskMs)}
                </Badge>
              )}
              {sess.blockedCount > 0 && (
                <Badge tone="danger">{sess.blockedCount} blocked</Badge>
              )}
              {sess.redactionCount > 0 && (
                <Badge tone="warn">
                  {sess.redactionCount} secret{sess.redactionCount === 1 ? '' : 's'} hidden
                </Badge>
              )}
            </div>

            <div className="mt-1 truncate text-base font-semibold text-visor-fg">
              {escapeVisualSpoofingText(sess.title)}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-4 text-ui tabular-nums">
            <div className="text-right">
              <div className="font-semibold text-visor-fg">
                {sess.tokensAvailable
                  ? `${formatTokensCompact(computeActiveModelTokens(sess.tokens))} new + out`
                  : `${formatInteger(sess.taskCount)} turns`}
              </div>
              <div className="text-visor-muted">
                {sess.mcpTokens > 0
                  ? `${formatTokensCompact(sess.mcpTokens)} MCP (${sess.measuredMcpCallCount} call${sess.measuredMcpCallCount === 1 ? '' : 's'})`
                  : sess.tokensAvailable && sess.tokens.cacheReadTokens > 0
                    ? `${formatTokensCompact(sess.tokens.cacheReadTokens)} cached · ${formatInteger(sess.taskCount)} task${sess.taskCount === 1 ? '' : 's'}`
                    : `${formatInteger(sess.taskCount)} task${sess.taskCount === 1 ? '' : 's'}${sess.workingDurationMs > 0 ? ` · ${formatDurationShort(sess.workingDurationMs)}` : ''}`}
              </div>
            </div>
            <ChevronRight className="size-4 text-visor-muted" />
          </div>
        </button>
      </li>
    );
  };

  return (
    <div className="flex flex-col gap-5">
      {!localReader.enabled ? (
        <section
          aria-label="Connect local AI sessions"
          className="rounded-xl border border-visor-accent-fill/45 bg-visor-surface p-5"
        >
          <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
            <div className="max-w-2xl">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-visor-fg">
                  See your real Claude, OpenAI Codex &amp; Antigravity sessions
                </h2>
                {localReader.claudeDetected && <Badge tone="ok">Claude detected</Badge>}
                {localReader.codexDetected && <Badge tone="ok">Codex detected</Badge>}
                {localReader.antigravityDetected && <Badge tone="ok">Antigravity detected</Badge>}
              </div>
              <p className="mt-1.5 text-sm leading-relaxed text-visor-muted">
                Connect local session metadata in read-only mode to inspect project folders, session
                titles, task execution timers, and model token usage alongside MCP firewall calls.
                Raw chat messages are never copied into ctx-visor.
              </p>
            </div>

            <div className="shrink-0">
              <Button
                variant="primary"
                size="md"
                disabled={connectingReader}
                onClick={() => void handleConnectReader()}
              >
                {connectingReader ? 'Connecting...' : 'Connect local sessions (read-only)'}
              </Button>
            </div>
          </div>
        </section>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div
              role="group"
              aria-label="Filter by AI assistant"
              className="inline-flex flex-wrap rounded-md border border-visor-border bg-visor-surface p-0.5"
            >
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'claude', label: 'Claude' },
                  { id: 'codex', label: 'OpenAI Codex' },
                  { id: 'antigravity', label: 'Antigravity' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={providerFilter === opt.id}
                  onClick={() => setProviderFilter(opt.id)}
                  className={`cursor-pointer rounded px-3 py-1 text-ui font-medium transition-colors ${
                    providerFilter === opt.id
                      ? 'bg-visor-elevated text-visor-fg'
                      : 'text-visor-muted hover:text-visor-fg'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <SearchInput
                value={query}
                onChange={setQuery}
                label="Search sessions"
                placeholder="Search project or session title..."
                className="w-60 sm:w-72"
              />
              <Button
                variant="secondary"
                size="xs"
                disabled={rescanning}
                onClick={() => void handleRescan()}
              >
                <RefreshCw className={rescanning ? 'animate-spin' : ''} />
                {rescanning ? 'Refreshing...' : 'Refresh'}
              </Button>
            </div>
          </div>

          {isReadingHistory && (
            <div className="flex flex-col gap-2 rounded-lg border border-visor-border bg-visor-surface px-4 py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <p className="text-sm font-medium text-visor-fg">Reading your session history</p>
                {scanProgress && sessionsTotal !== null && (
                  <p className="text-ui tabular-nums text-visor-muted">
                    Session {formatInteger(scanProgress.filesStarted)} of{' '}
                    {formatInteger(sessionsTotal)}
                  </p>
                )}
              </div>
              {scanProgress && sessionsTotal !== null && (
                <ProgressBar
                  value={scanProgress.filesStarted}
                  max={sessionsTotal}
                  label="Reading session history"
                />
              )}
              <p className="text-ui text-visor-muted">
                Newest sessions appear first. Approvals and blocking work as usual meanwhile.
              </p>
            </div>
          )}

          {workingLocalSessions.length > 0 && (
            <section aria-label="Sessions working right now" className="flex flex-col gap-2">
              <h2 className="text-sm font-semibold text-visor-fg">
                Working now ({workingLocalSessions.length})
              </h2>
              <ul className="flex flex-col gap-2">
                {workingLocalSessions.map(renderLocalSessionCard)}
              </ul>
            </section>
          )}

          {/* An empty list means nothing until the history has been read. */}
          {!(isReadingHistory && filteredLocalSessions.length === 0) && (
            <section aria-label="Recent sessions" className="flex flex-col gap-2">
              <h2 className="text-sm font-semibold text-visor-fg">
                Recent sessions ({recentLocalSessions.length})
              </h2>
              {recentLocalSessions.length === 0 && workingLocalSessions.length === 0 ? (
                <EmptyState
                  icon={<MessagesSquare />}
                  title="No matching local sessions found"
                  description="Start a task in Claude Desktop (Code), Claude Code, OpenAI Codex, or Antigravity to see it here."
                />
              ) : (
                <ul className="flex flex-col gap-2">
                  {recentLocalSessions.map(renderLocalSessionCard)}
                </ul>
              )}
            </section>
          )}
        </div>
      )}

      {activeMcpActivityGroups.length > 0 && (
        <section aria-label="MCP activity without local transcript" className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-visor-fg">
              MCP tool activity ({activeMcpActivityGroups.length})
            </h2>
            <span className="text-ui text-visor-muted">
              Live MCP tool calls observed through ctx-visor
            </span>
          </div>
          <ul className="flex flex-col gap-2">
            {activeMcpActivityGroups.map((grp) => {
              const AgentIcon = agentIcon(grp.agentLabel);
              return (
                <li key={grp.groupId}>
                  <button
                    type="button"
                    onClick={() => setSelectedMcpGroupId(grp.groupId)}
                    className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-3 rounded-lg border border-visor-border bg-visor-surface px-4 py-3 text-left hover:border-visor-border-strong hover:bg-visor-elevated/40 focus-visible:outline-2 focus-visible:outline-visor-accent"
                  >
                    <IconChip>
                      <AgentIcon />
                    </IconChip>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-base font-semibold text-visor-fg">{escapeVisualSpoofingText(grp.agentLabel)}</span>
                        {grp.blockedCount > 0 && (
                          <Badge tone="danger">{grp.blockedCount} blocked</Badge>
                        )}
                        {grp.redactionCount > 0 && (
                          <Badge tone="warn">
                            {grp.redactionCount} secret{grp.redactionCount === 1 ? '' : 's'} hidden
                          </Badge>
                        )}
                      </div>
                      <div className="mt-0.5 text-ui text-visor-muted">
                        {grp.status === 'active' ? 'Connected' : 'Ended'} ·{' '}
                        {escapeVisualSpoofingText(grp.serverNames.join(', '))}
                      </div>
                    </div>
                    <div className="flex items-center gap-3 text-ui tabular-nums">
                      <div className="text-right">
                        <div className="font-semibold text-visor-fg">
                          {formatTokensCompact(grp.callTokens)} MCP tokens
                        </div>
                        <div className="text-visor-muted">
                          {formatInteger(grp.callCount)} call{grp.callCount === 1 ? '' : 's'}
                        </div>
                      </div>
                      <ChevronRight className="size-4 text-visor-muted" />
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {idleMcpPipeGroups.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-visor-border/70 bg-visor-surface/60 px-4 py-2.5 text-ui text-visor-muted">
          <span>
            Connected &amp; ready (0 tool calls yet):{' '}
            <strong className="font-medium text-visor-fg">
              {idleMcpPipeGroups
                .map((g) => `${escapeVisualSpoofingText(g.agentLabel)} (${g.serverNames.length} servers)`)
                .join(', ')}
            </strong>
          </span>
          <Button variant="ghost" size="xs" onClick={onOpenDiagnostics}>
            View MCP processes
          </Button>
        </div>
      )}

      {!localReader.enabled &&
        activeMcpActivityGroups.length === 0 &&
        idleMcpPipeGroups.length === 0 && (
          <EmptyState
            icon={<MessagesSquare />}
            title="No active sessions yet"
            description="Connect local sessions above or run a tool call in your wrapped AI assistant."
          />
        )}
    </div>
  );
}
