import { Network, Pause, Play } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import {
  Badge,
  Button,
  EmptyState,
  JsonViewer,
  SearchInput,
  SplitPane,
  Switch,
} from '../../components/ui';
import {
  createVerifiedRedactionHighlighter,
  escapeVisualSpoofingText,
  formatDurationShort,
  formatInteger,
  formatTimeHms,
  formatTokensCompact,
  REDACTED_PLACEHOLDER_REGEX,
} from '../../lib/format';
import type { SessionRecord, StoredRpcEventRecord } from '../../types/studio';

const TH_BASE_CLASS =
  'border-b border-visor-border bg-visor-elevated px-3 py-2 text-xs font-semibold text-visor-muted';

export interface LiveFeedViewProps {
  events: StoredRpcEventRecord[];
  serverNames: string[];
  sessions?: SessionRecord[];
  sessionFilter?: string | null;
  onClearSessionFilter?: () => void;
  paused: boolean;
  pausedCount: number;
  onTogglePause: (nextPaused: boolean) => void;
}

export function LiveFeedView({
  events,
  serverNames,
  sessions = [],
  sessionFilter = null,
  onClearSessionFilter,
  paused,
  pausedCount,
  onTogglePause,
}: LiveFeedViewProps) {
  const captionId = useId();
  const serverSelectId = useId();
  const [query, setQuery] = useState('');
  const [serverFilter, setServerFilter] = useState<string | null>(null);
  const [secretsOnly, setSecretsOnly] = useState(false);
  const [blockedOnly, setBlockedOnly] = useState(false);
  const [selectedEventId, setSelectedEventId] = useState<number | null>(null);

  const sessionMap = useMemo(() => {
    const map = new Map<string, SessionRecord>();
    for (const s of sessions) {
      map.set(s.sessionId, s);
    }
    return map;
  }, [sessions]);

  const filteredEvents = useMemo(() => {
    const q = query.trim().toLowerCase();
    return events.filter((evt) => {
      if (sessionFilter !== null && evt.sessionId !== sessionFilter) {
        return false;
      }
      if (serverFilter !== null && evt.serverName !== serverFilter) {
        return false;
      }
      if (secretsOnly && evt.redactionCount <= 0) {
        return false;
      }
      if (blockedOnly && !evt.blocked) {
        return false;
      }
      if (!q) {
        return true;
      }
      const haystack = [
        evt.serverName,
        evt.method ?? '',
        evt.toolName ?? '',
        evt.rpcId !== undefined && evt.rpcId !== null ? String(evt.rpcId) : '',
        evt.policyReason ?? '',
        ...evt.redactionHits.map((h) => h.placeholder),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [blockedOnly, events, query, secretsOnly, serverFilter, sessionFilter]);

  const filteredTokensTotal = useMemo(
    () => filteredEvents.reduce((sum, evt) => sum + evt.exactTokens, 0),
    [filteredEvents],
  );

  const selectedEvent = useMemo(() => {
    if (selectedEventId !== null) {
      const exact = filteredEvents.find((e) => e.id === selectedEventId);
      if (exact) {
        return exact;
      }
    }
    return filteredEvents[0] ?? null;
  }, [filteredEvents, selectedEventId]);

  const verifiedRedactionHighlighter = useMemo(() => {
    const set = new Set<string>(selectedEvent?.redactionHits.map((h) => h.placeholder) ?? []);
    return createVerifiedRedactionHighlighter(set);
  }, [selectedEvent]);

  if (events.length === 0) {
    return (
      <EmptyState
        icon={<Network />}
        title="Waiting for MCP JSON-RPC traffic"
        description="Requests, responses, policy blocks, and Secret Shield redactions appear here in real time."
      />
    );
  }

  const primaryTable = (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            value={query}
            onChange={setQuery}
            label="Filter JSON-RPC stream"
            placeholder="Filter method, tool, rule, or [REDACTED:*]..."
            className="w-64 sm:w-76"
          />

          <div className="inline-flex items-center gap-1.5">
            <label htmlFor={serverSelectId} className="visually-hidden">
              Filter by MCP server
            </label>
            <select
              id={serverSelectId}
              value={serverFilter ?? ''}
              onChange={(e) => setServerFilter(e.target.value === '' ? null : e.target.value)}
              className="min-h-9 rounded-md border border-visor-border bg-visor-surface px-2.5 py-1 text-ui text-visor-fg focus-visible:outline-2 focus-visible:outline-visor-accent"
            >
              <option value="">All servers</option>
              {serverNames.map((name) => (
                <option key={name} value={name}>
                  {escapeVisualSpoofingText(name)}
                </option>
              ))}
            </select>
          </div>

          {sessionFilter && (
            <Button variant="secondary" size="sm" onClick={onClearSessionFilter}>
              {(() => {
                const sess = sessionMap.get(sessionFilter);
                return sess
                  ? `Session: ${escapeVisualSpoofingText(sess.serverName)} (PID ${sess.proxyPid}) ×`
                  : `Session: ${escapeVisualSpoofingText(sessionFilter.slice(0, 8))} ×`;
              })()}
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <span className="text-ui text-visor-muted tabular-nums">
            {formatTokensCompact(filteredTokensTotal)} tokens · {filteredEvents.length} messages
          </span>
          <Switch
            checked={secretsOnly}
            onCheckedChange={setSecretsOnly}
            label="Redacted only"
            showLabel
          />
          <Switch
            checked={blockedOnly}
            onCheckedChange={setBlockedOnly}
            label="Blocked only"
            showLabel
          />
          <Button
            variant={paused ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => onTogglePause(!paused)}
          >
            {paused ? <Play /> : <Pause />}
            {paused
              ? `Resume${pausedCount > 0 ? ` (+${pausedCount})` : ''}`
              : 'Pause stream'}
          </Button>
        </div>
      </div>

      <div
        tabIndex={0}
        role="region"
        aria-labelledby={captionId}
        className="max-h-[580px] overflow-auto rounded-lg border border-visor-border bg-visor-surface"
      >
        <table className="w-full min-w-[640px] table-fixed border-separate border-spacing-0 text-left">
          <caption id={captionId} className="visually-hidden">
            Live JSON-RPC telemetry events across wrapped MCP servers
          </caption>
          <colgroup>
            <col className="w-[122px]" />
            <col className="w-[118px]" />
            <col />
            <col className="w-[74px]" />
            <col className="w-[78px]" />
            <col className="w-[114px]" />
          </colgroup>
          <thead className="sticky top-0 z-10">
            <tr>
              <th scope="col" className={TH_BASE_CLASS}>
                Time
              </th>
              <th scope="col" className={TH_BASE_CLASS}>
                Direction
              </th>
              <th scope="col" className={TH_BASE_CLASS}>
                Server / call
              </th>
              <th scope="col" className={`${TH_BASE_CLASS} text-right`}>
                Tokens
              </th>
              <th scope="col" className={`${TH_BASE_CLASS} text-right`}>
                Latency
              </th>
              <th scope="col" className={`${TH_BASE_CLASS} text-right`}>
                Firewall
              </th>
            </tr>
          </thead>
          <tbody>
            {filteredEvents.map((evt) => {
              const isSelected = selectedEvent?.id === evt.id;
              const isOutbound = evt.direction === 'agent_to_server';
              const rawCallLabel = evt.toolName ?? evt.method ?? 'response';
              const safeServer = escapeVisualSpoofingText(evt.serverName);
              const safeCallLabel = escapeVisualSpoofingText(rawCallLabel);

              return (
                <tr
                  key={evt.id}
                  onClick={() => setSelectedEventId(evt.id)}
                  className={`cursor-pointer transition-colors ${
                    isSelected ? 'bg-visor-hover' : 'hover:bg-visor-elevated/50'
                  }`}
                >
                  <td
                    className={`overflow-hidden border-b border-visor-border/60 px-3 py-2 text-xs text-visor-muted tabular-nums whitespace-nowrap ${
                      isSelected ? 'border-l-2 border-l-visor-accent' : ''
                    }`}
                  >
                    {formatTimeHms(evt.createdAt)}
                  </td>
                  <td className="overflow-hidden border-b border-visor-border/60 px-3 py-2 text-xs whitespace-nowrap">
                    <span className={isOutbound ? 'text-visor-accent' : 'text-visor-ok'}>
                      {isOutbound ? 'Agent → MCP' : 'MCP → Agent'}
                    </span>
                  </td>
                  <th
                    scope="row"
                    className="overflow-hidden border-b border-visor-border/60 px-3 py-2 font-mono text-xs font-medium text-visor-fg"
                  >
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => setSelectedEventId(evt.id)}
                      className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-visor-accent"
                    >
                      <span className="shrink-0 text-visor-muted">{safeServer}</span>
                      <span className="shrink-0 text-visor-subtle">/</span>
                      <span className="min-w-0 truncate">{safeCallLabel}</span>
                    </button>
                  </th>
                  <td className="overflow-hidden border-b border-visor-border/60 px-3 py-2 text-right text-xs text-visor-fg tabular-nums whitespace-nowrap">
                    {formatInteger(evt.exactTokens)}
                  </td>
                  <td className="overflow-hidden border-b border-visor-border/60 px-3 py-2 text-right text-xs text-visor-muted tabular-nums whitespace-nowrap">
                    {evt.latencyMs !== null ? formatDurationShort(evt.latencyMs) : '—'}
                  </td>
                  <td className="overflow-hidden border-b border-visor-border/60 px-3 py-2 text-right whitespace-nowrap">
                    <div className="inline-flex items-center justify-end gap-1.5">
                      {evt.blocked && <Badge tone="danger">Blocked</Badge>}
                      {evt.redactionCount > 0 && (
                        <Badge tone="warn">
                          {evt.redactionCount} redacted
                        </Badge>
                      )}
                      {!evt.blocked && evt.redactionCount === 0 && (
                        <span className="text-xs text-visor-subtle">Clean</span>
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

  const secondaryInspector = selectedEvent ? (
    <div className="flex flex-col gap-3 rounded-lg border border-visor-border bg-visor-surface p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-ui text-visor-muted">
            {escapeVisualSpoofingText(selectedEvent.serverName)} · Event #{selectedEvent.id}
          </div>
          <h2 className="truncate font-mono text-sm font-semibold text-visor-fg">
            {escapeVisualSpoofingText(
              selectedEvent.toolName ?? selectedEvent.method ?? 'JSON-RPC Response',
            )}
          </h2>
        </div>
        <Badge tone={selectedEvent.blocked ? 'danger' : selectedEvent.redactionCount > 0 ? 'warn' : 'ok'}>
          {selectedEvent.blocked
            ? 'Blocked'
            : selectedEvent.redactionCount > 0
              ? 'Redacted'
              : 'Allowed'}
        </Badge>
      </div>

      <div className="grid grid-cols-3 gap-2 rounded border border-visor-border bg-visor-bg p-2.5 text-ui">
        <div>
          <span className="text-xs text-visor-muted">Tokens (o200k)</span>
          <div className="mt-0.5 font-semibold text-visor-fg tabular-nums">
            {formatInteger(selectedEvent.exactTokens)}
            {!selectedEvent.tokensExact ? ' (est)' : ''}
          </div>
        </div>
        <div>
          <span className="text-xs text-visor-muted">Latency</span>
          <div className="mt-0.5 font-semibold text-visor-fg tabular-nums">
            {selectedEvent.latencyMs !== null
              ? formatDurationShort(selectedEvent.latencyMs)
              : '—'}
          </div>
        </div>
        <div>
          <span className="text-xs text-visor-muted">Session / RPC</span>
          <div className="mt-0.5 truncate font-semibold text-visor-muted">
            {(() => {
              const sess = selectedEvent.sessionId ? sessionMap.get(selectedEvent.sessionId) : undefined;
              const sessPrefix = sess ? `PID ${sess.proxyPid} · ` : '';
              const rpcSuffix =
                selectedEvent.rpcId !== undefined
                  ? `#${escapeVisualSpoofingText(String(selectedEvent.rpcId))}`
                  : 'notif';
              return `${sessPrefix}${rpcSuffix}`;
            })()}
          </div>
        </div>
      </div>

      {selectedEvent.policyReason && (
        <div
          className={`rounded border p-2.5 text-ui ${
            selectedEvent.blocked
              ? 'border-visor-danger-fill/40 bg-visor-danger-fill/10 text-visor-danger'
              : 'border-visor-border bg-visor-bg text-visor-muted'
          }`}
        >
          <span className="font-semibold">
            Policy ({selectedEvent.policyAction ?? 'info'}):{' '}
          </span>
          {escapeVisualSpoofingText(selectedEvent.policyReason)}
        </div>
      )}

      {selectedEvent.redactionHits.length > 0 && (
        <div className="rounded border border-visor-warn-fill/40 bg-visor-warn-fill/10 p-2.5">
          <div className="text-ui font-semibold text-visor-warn">
            Secret Shield hits ({selectedEvent.redactionCount})
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {selectedEvent.redactionHits.map((hit) => (
              <Badge key={`${hit.ruleId}-${hit.placeholder}`} tone="warn" className="font-mono">
                {escapeVisualSpoofingText(hit.placeholder)} ×{hit.count}
              </Badge>
            ))}
          </div>
        </div>
      )}

      <JsonViewer
        title="Sanitized JSON-RPC Envelope"
        value={selectedEvent.payload}
        maxHeightClass="max-h-[380px]"
        highlightRegex={selectedEvent.redactionHits.length > 0 ? REDACTED_PLACEHOLDER_REGEX : undefined}
        renderHighlight={selectedEvent.redactionHits.length > 0 ? verifiedRedactionHighlighter : undefined}
      />
    </div>
  ) : undefined;

  return (
    <SplitPane
      primary={primaryTable}
      secondary={secondaryInspector}
      secondaryLabel="Selected JSON-RPC event inspector"
    />
  );
}
