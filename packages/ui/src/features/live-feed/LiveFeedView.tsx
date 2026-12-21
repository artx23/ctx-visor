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
  REDACTED_PLACEHOLDER_REGEX,
} from '../../lib/format';
import type { StoredRpcEventRecord } from '../../types/studio';

const TH_BASE_CLASS =
  'border-b border-visor-border bg-visor-elevated px-3 py-2 font-mono text-[11px] font-semibold tracking-wider text-visor-muted uppercase';

export interface LiveFeedViewProps {
  events: StoredRpcEventRecord[];
  serverNames: string[];
  paused: boolean;
  pausedCount: number;
  onTogglePause: (nextPaused: boolean) => void;
}

export function LiveFeedView({
  events,
  serverNames,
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

  const filteredEvents = useMemo(() => {
    const q = query.trim().toLowerCase();
    return events.filter((evt) => {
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
  }, [blockedOnly, events, query, secretsOnly, serverFilter]);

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
              className="min-h-8 rounded border border-visor-border bg-visor-bg px-2.5 py-1 font-mono text-xs text-visor-fg focus-visible:outline-2 focus-visible:outline-visor-accent"
            >
              <option value="">All servers</option>
              {serverNames.map((name) => (
                <option key={name} value={name}>
                  {escapeVisualSpoofingText(name)}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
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
            {paused
              ? `Resume${pausedCount > 0 ? ` (+${pausedCount})` : ''}`
              : 'Pause Stream'}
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
            <col className="w-[78px]" />
            <col className="w-[104px]" />
            <col />
            <col className="w-[66px]" />
            <col className="w-[74px]" />
            <col className="w-[108px]" />
          </colgroup>
          <thead className="sticky top-0 z-10">
            <tr>
              <th scope="col" className={TH_BASE_CLASS}>
                Time
              </th>
              <th scope="col" className={TH_BASE_CLASS}>
                Dir
              </th>
              <th scope="col" className={TH_BASE_CLASS}>
                Server / Call
              </th>
              <th scope="col" className={`${TH_BASE_CLASS} text-right`}>
                o200k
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
              const rawCallLabel = evt.toolName
                ? `${evt.method ?? 'tools/call'} · ${evt.toolName}`
                : (evt.method ?? 'response');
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
                    className={`border-b border-visor-border/60 px-3 py-2 font-mono text-[11px] text-visor-muted tabular-nums whitespace-nowrap ${
                      isSelected ? 'border-l-2 border-l-visor-accent' : ''
                    }`}
                  >
                    {formatTimeHms(evt.createdAt)}
                  </td>
                  <td className="border-b border-visor-border/60 px-3 py-2 font-mono text-xs whitespace-nowrap">
                    <span className={isOutbound ? 'text-visor-accent' : 'text-visor-ok'}>
                      {isOutbound ? 'Agent → MCP' : 'MCP → Agent'}
                    </span>
                  </td>
                  <th
                    scope="row"
                    className="border-b border-visor-border/60 px-3 py-2 font-mono text-xs font-medium text-visor-fg"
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
                  <td className="border-b border-visor-border/60 px-3 py-2 text-right font-mono text-xs text-visor-fg tabular-nums whitespace-nowrap">
                    {formatInteger(evt.exactTokens)}
                  </td>
                  <td className="border-b border-visor-border/60 px-3 py-2 text-right font-mono text-xs text-visor-muted tabular-nums whitespace-nowrap">
                    {evt.latencyMs !== null ? formatDurationShort(evt.latencyMs) : '—'}
                  </td>
                  <td className="border-b border-visor-border/60 px-3 py-2 text-right whitespace-nowrap">
                    <div className="inline-flex items-center justify-end gap-1.5">
                      {evt.blocked && <Badge tone="danger">BLOCKED</Badge>}
                      {evt.redactionCount > 0 && (
                        <Badge tone="warn">
                          {evt.redactionCount} REDACTED
                        </Badge>
                      )}
                      {!evt.blocked && evt.redactionCount === 0 && (
                        <Badge tone="neutral">CLEAN</Badge>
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
          <div className="font-mono text-[11px] text-visor-muted uppercase">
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
            ? 'DENIED'
            : selectedEvent.redactionCount > 0
              ? 'SCRUBBED'
              : 'ALLOWED'}
        </Badge>
      </div>

      <div className="grid grid-cols-3 gap-2 rounded border border-visor-border bg-visor-bg p-2.5 font-mono text-xs">
        <div>
          <span className="text-[10px] text-visor-muted uppercase">o200k Tokens</span>
          <div className="mt-0.5 font-semibold text-visor-fg tabular-nums">
            {formatInteger(selectedEvent.exactTokens)}
            {!selectedEvent.tokensExact ? ' (est)' : ''}
          </div>
        </div>
        <div>
          <span className="text-[10px] text-visor-muted uppercase">Latency</span>
          <div className="mt-0.5 font-semibold text-visor-fg tabular-nums">
            {selectedEvent.latencyMs !== null
              ? formatDurationShort(selectedEvent.latencyMs)
              : '—'}
          </div>
        </div>
        <div>
          <span className="text-[10px] text-visor-muted uppercase">RPC ID</span>
          <div className="mt-0.5 truncate font-semibold text-visor-muted">
            {selectedEvent.rpcId !== undefined
              ? escapeVisualSpoofingText(String(selectedEvent.rpcId))
              : 'notification'}
          </div>
        </div>
      </div>

      {selectedEvent.policyReason && (
        <div
          className={`rounded border p-2.5 text-xs ${
            selectedEvent.blocked
              ? 'border-visor-danger/40 bg-visor-danger/10 text-visor-danger'
              : 'border-visor-border bg-visor-bg text-visor-muted'
          }`}
        >
          <span className="font-mono font-semibold uppercase">
            Policy ({selectedEvent.policyAction ?? 'info'}):{' '}
          </span>
          {escapeVisualSpoofingText(selectedEvent.policyReason)}
        </div>
      )}

      {selectedEvent.redactionHits.length > 0 && (
        <div className="rounded border border-visor-warn/40 bg-visor-warn/10 p-2.5">
          <div className="font-mono text-[11px] font-semibold text-visor-warn uppercase">
            Secret Shield Hits ({selectedEvent.redactionCount})
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {selectedEvent.redactionHits.map((hit) => (
              <Badge key={`${hit.ruleId}-${hit.placeholder}`} tone="warn">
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
