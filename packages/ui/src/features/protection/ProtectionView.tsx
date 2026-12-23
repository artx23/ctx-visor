import {
  Ban,
  Check,
  CircleCheck,
  EyeOff,
  Hand,
  KeyRound,
  Search,
  ShieldCheck,
  type LucideIcon,
} from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import {
  Badge,
  type BadgeTone,
  Button,
  Drawer,
  EmptyState,
  IconChip,
  JsonViewer,
  MetricCard,
  SearchInput,
} from '../../components/ui';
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
  buildUnifiedProtectionActions,
  isProtectionEvent,
  type UnifiedProtectionAction,
} from '../../lib/session-grouping';
import type {
  GlobalTelemetryStats,
  PendingApprovalItem,
  ResolvedApprovalRecord,
  StoredRpcEventRecord,
} from '../../types/studio';
import { ApprovalQueueView } from '../approval-gate/ApprovalGateModal';

export { buildUnifiedProtectionActions, type UnifiedProtectionAction };

const STATUS_META: Record<
  UnifiedProtectionAction['status'],
  { label: string; tone: BadgeTone; Icon: LucideIcon }
> = {
  blocked: { label: 'Blocked', tone: 'danger', Icon: Ban },
  secret_hidden: { label: 'Secret masked', tone: 'warn', Icon: EyeOff },
  approved: { label: 'Allowed once', tone: 'ok', Icon: CircleCheck },
  allowed: { label: 'Allowed', tone: 'neutral', Icon: Check },
};

export interface ProtectionViewProps {
  stats: GlobalTelemetryStats;
  events: StoredRpcEventRecord[];
  serverNames: string[];
  approvals: PendingApprovalItem[];
  approvalHistory: ResolvedApprovalRecord[];
  connectionLive: boolean;
  onResolveApproval: (requestId: string, approved: boolean, reason?: string) => Promise<boolean>;
}

export function ProtectionView({
  stats,
  events,
  serverNames,
  approvals,
  approvalHistory,
  connectionLive,
  onResolveApproval,
}: ProtectionViewProps) {
  const serverSelectId = useId();
  const [filterMode, setFilterMode] = useState<'protection' | 'all'>('protection');
  const [serverFilter, setServerFilter] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const allActions = useMemo(
    () => buildUnifiedProtectionActions(events, approvalHistory),
    [approvalHistory, events],
  );

  const protectionCount = useMemo(
    () => allActions.filter(isProtectionEvent).length,
    [allActions],
  );

  const filteredActions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allActions.filter((item) => {
      if (filterMode === 'protection' && !isProtectionEvent(item)) {
        return false;
      }
      if (serverFilter !== null && item.serverName !== serverFilter) {
        return false;
      }
      if (!q) {
        return true;
      }
      const text = `${item.serverName} ${item.toolName} ${item.headline} ${item.detail ?? ''}`.toLowerCase();
      return text.includes(q);
    });
  }, [allActions, filterMode, query, serverFilter]);

  const hasActiveFilter = query.trim() !== '' || serverFilter !== null;

  const selectedAction = useMemo(
    () => (selectedKey ? (allActions.find((a) => a.key === selectedKey) ?? null) : null),
    [allActions, selectedKey],
  );

  const verifiedHighlighter = useMemo(() => {
    const placeholders = new Set(
      selectedAction?.redactionHits.map((h) => h.placeholder) ?? [],
    );
    return createVerifiedRedactionHighlighter(placeholders);
  }, [selectedAction]);

  return (
    <div className="flex flex-col gap-5">
      {approvals.length > 0 && (
        <section aria-label="Actions waiting for your approval" className="flex flex-col gap-2.5">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold text-visor-fg">Needs your approval</h2>
            <Badge tone="warn" dot pulse>
              {approvals.length}
            </Badge>
          </div>
          <ApprovalQueueView
            approvals={approvals}
            connectionLive={connectionLive}
            onResolve={onResolveApproval}
          />
        </section>
      )}

      <section aria-label="Protection summary" className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <MetricCard
          icon={<KeyRound />}
          label="Secrets masked"
          value={formatInteger(stats.redactedSecretsCount)}
          sublabel="API keys, tokens and DB URIs in MCP traffic"
          tone={stats.redactedSecretsCount > 0 ? 'warn' : 'neutral'}
        />
        <MetricCard
          icon={<Ban />}
          label="Blocked actions"
          value={formatInteger(stats.blockedCallsCount)}
          sublabel="Stopped before reaching the MCP server"
          tone={stats.blockedCallsCount > 0 ? 'danger' : 'neutral'}
        />
        <MetricCard
          icon={<Hand />}
          label="Pending approvals"
          value={formatInteger(approvals.length)}
          sublabel={
            approvals.length > 0
              ? 'Waiting for your decision above'
              : 'High-risk calls pause for review'
          }
          tone={approvals.length > 0 ? 'warn' : 'ok'}
        />
      </section>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Activity filter"
            className="inline-flex flex-wrap rounded-md border border-visor-border bg-visor-surface p-0.5"
          >
            <button
              type="button"
              aria-pressed={filterMode === 'protection'}
              onClick={() => setFilterMode('protection')}
              className={`cursor-pointer rounded px-3 py-1 text-ui font-medium transition-colors ${
                filterMode === 'protection'
                  ? 'bg-visor-elevated text-visor-fg'
                  : 'text-visor-muted hover:text-visor-fg'
              }`}
            >
              Protection events ({protectionCount})
            </button>
            <button
              type="button"
              aria-pressed={filterMode === 'all'}
              onClick={() => setFilterMode('all')}
              className={`cursor-pointer rounded px-3 py-1 text-ui font-medium transition-colors ${
                filterMode === 'all'
                  ? 'bg-visor-elevated text-visor-fg'
                  : 'text-visor-muted hover:text-visor-fg'
              }`}
            >
              All tool calls ({allActions.length})
            </button>
          </div>

          {serverNames.length > 1 && (
            <div>
              <label htmlFor={serverSelectId} className="visually-hidden">
                Filter by server
              </label>
              <select
                id={serverSelectId}
                value={serverFilter ?? ''}
                onChange={(e) => setServerFilter(e.target.value === '' ? null : e.target.value)}
                className="min-h-9 rounded-md border border-visor-border bg-visor-surface px-2.5 py-1 text-ui text-visor-fg focus-visible:outline-2 focus-visible:outline-visor-accent"
              >
                <option value="">All servers</option>
                {serverNames.map((srv) => (
                  <option key={srv} value={srv}>
                    {escapeVisualSpoofingText(srv)}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <SearchInput
          value={query}
          onChange={setQuery}
          label="Search protection events"
          placeholder="Search tool, server, or reason..."
          className="w-64 sm:w-72"
        />
      </div>

      {filteredActions.length === 0 && hasActiveFilter ? (
        <EmptyState
          icon={<Search />}
          title="Nothing matches your search"
          description="Try another word or server."
          action={
            <Button
              variant="secondary"
              size="xs"
              onClick={() => {
                setQuery('');
                setServerFilter(null);
              }}
            >
              Clear search
            </Button>
          }
        />
      ) : filteredActions.length === 0 ? (
        <EmptyState
          icon={<ShieldCheck />}
          title={
            filterMode === 'protection'
              ? 'Nothing blocked or masked in recent calls'
              : 'No MCP tool calls recorded yet'
          }
          description={
            filterMode === 'protection' && allActions.length > 0 ? (
              <div className="flex flex-col items-center gap-2">
                <span>
                  {allActions.length} normal tool call{allActions.length === 1 ? '' : 's'} passed
                  cleanly without triggering blocks or secret redactions.
                </span>
                <Button variant="secondary" size="xs" onClick={() => setFilterMode('all')}>
                  Show all {allActions.length} tool calls
                </Button>
              </div>
            ) : (
              'Whenever ctx-visor masks a secret or blocks a risky action, a plain-English summary appears here.'
            )
          }
        />
      ) : (
        <ul className="flex flex-col gap-2">
          {filteredActions.map((action) => {
            const { label, tone, Icon } = STATUS_META[action.status];

            return (
              <li key={action.key}>
                <button
                  type="button"
                  onClick={() => setSelectedKey(action.key)}
                  className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-3 rounded-lg border border-visor-border bg-visor-surface px-4 py-3 text-left transition-colors hover:border-visor-border-strong hover:bg-visor-elevated/40 focus-visible:outline-2 focus-visible:outline-visor-accent"
                >
                  <IconChip tone={tone}>
                    <Icon />
                  </IconChip>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={tone}>{label}</Badge>
                      <span className="text-sm font-medium text-visor-fg">
                        {escapeVisualSpoofingText(action.headline)}
                      </span>
                    </div>
                    {action.detail && (
                      <p className="mt-1 truncate text-sm text-visor-muted">
                        {escapeVisualSpoofingText(action.detail)}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-3 text-ui text-visor-muted tabular-nums">
                    {action.tokens > 0 && <span>{formatTokensCompact(action.tokens)} tokens</span>}
                    {action.latencyMs !== null && (
                      <span>{formatDurationShort(action.latencyMs)}</span>
                    )}
                    <span>{formatClockTime(action.timestampIso)}</span>
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <Drawer
        open={selectedAction !== null}
        onClose={() => setSelectedKey(null)}
        title={
          selectedAction
            ? `${escapeVisualSpoofingText(selectedAction.serverName)} / ${escapeVisualSpoofingText(selectedAction.toolName)}`
            : 'Action details'
        }
        subtitle={selectedAction ? formatClockTime(selectedAction.timestampIso) : undefined}
      >
        {selectedAction && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={STATUS_META[selectedAction.status].tone}>
                {STATUS_META[selectedAction.status].label}
              </Badge>
              {selectedAction.tokens > 0 && (
                <Badge tone="neutral">{formatInteger(selectedAction.tokens)} MCP tokens</Badge>
              )}
              {selectedAction.latencyMs !== null && (
                <Badge tone="neutral">{formatDurationShort(selectedAction.latencyMs)}</Badge>
              )}
            </div>

            {selectedAction.detail && (
              <div className="rounded-lg border border-visor-border bg-visor-bg p-3 text-sm leading-relaxed text-visor-fg">
                {escapeVisualSpoofingText(selectedAction.detail)}
              </div>
            )}

            {selectedAction.redactionHits.length > 0 && (
              <div className="rounded-lg border border-visor-warn-fill/40 bg-visor-warn-fill/10 p-3">
                <div className="text-sm font-semibold text-visor-warn">
                  Secrets masked
                </div>
                <p className="mt-0.5 text-ui text-visor-muted">
                  In tool results, the agent sees only the masked text. Arguments from the agent are
                  masked here, but the server gets them unchanged.
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {selectedAction.redactionHits.map((hit, idx) => (
                    <Badge key={`${hit.ruleId}-${idx}`} tone="warn" className="font-mono">
                      {escapeVisualSpoofingText(hit.placeholder)} ×{hit.count}
                    </Badge>
                  ))}
                </div>
              </div>
            )}

            {selectedAction.requestPayload !== undefined && (
              <JsonViewer
                title="Sanitized request"
                value={selectedAction.requestPayload}
                maxHeightClass="max-h-[260px]"
                highlightRegex={
                  selectedAction.redactionHits.length > 0 ? REDACTED_PLACEHOLDER_REGEX : undefined
                }
                renderHighlight={
                  selectedAction.redactionHits.length > 0 ? verifiedHighlighter : undefined
                }
              />
            )}

            {selectedAction.responsePayload !== undefined && (
              <JsonViewer
                title="Sanitized tool result"
                value={selectedAction.responsePayload}
                maxHeightClass="max-h-[320px]"
                highlightRegex={
                  selectedAction.redactionHits.length > 0 ? REDACTED_PLACEHOLDER_REGEX : undefined
                }
                renderHighlight={
                  selectedAction.redactionHits.length > 0 ? verifiedHighlighter : undefined
                }
              />
            )}
          </div>
        )}
      </Drawer>
    </div>
  );
}
