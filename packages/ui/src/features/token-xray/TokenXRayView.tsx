import { useId, useMemo, useState } from 'react';
import {
  Badge,
  Button,
  EmptyState,
  JsonViewer,
  ProgressBar,
  SearchInput,
  SplitPane,
  Switch,
} from '../../components/ui';
import {
  escapeVisualSpoofingText,
  formatInteger,
  formatTokensCompact,
  REDACTED_PLACEHOLDER_REGEX,
  renderRedactedHighlight,
} from '../../lib/format';
import type {
  ServerSummaryRecord,
  StoredToolCatalogRecord,
} from '../../types/studio';

type SortColumn = 'exactTokens' | 'payloadTokensTotal' | 'callCount' | 'toolName' | 'serverName';
type SortDirection = 'ascending' | 'descending';

const textCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function makeToolKey(serverName: string, toolName: string): string {
  return JSON.stringify([serverName, toolName]);
}

export interface TokenXRayViewProps {
  servers: ServerSummaryRecord[];
  tools: StoredToolCatalogRecord[];
  onToggleTools: (
    serverName: string,
    updates: Array<{ toolName: string; enabled: boolean }>,
  ) => Promise<boolean>;
  onMuteUnusedServer: (serverName: string) => Promise<boolean>;
}

export function TokenXRayView({
  servers,
  tools,
  onToggleTools,
  onMuteUnusedServer,
}: TokenXRayViewProps) {
  const captionId = useId();
  const [selectedServer, setSelectedServer] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [showDisabledOnly, setShowDisabledOnly] = useState(false);
  const [sortCol, setSortCol] = useState<SortColumn>('exactTokens');
  const [sortDir, setSortDir] = useState<SortDirection>('descending');
  const [sortAnnouncement, setSortAnnouncement] = useState('');
  const [selectedToolKey, setSelectedToolKey] = useState<string | null>(null);
  const [busyToolKeys, setBusyToolKeys] = useState<Set<string>>(() => new Set());
  const [busyServers, setBusyServers] = useState<Set<string>>(() => new Set());

  const maxToolSchemaTokens = useMemo(
    () => tools.reduce((max, item) => Math.max(max, item.exactTokens), 1),
    [tools],
  );

  const filteredAndSorted = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matching = tools.filter((tool) => {
      if (selectedServer !== null && tool.serverName !== selectedServer) {
        return false;
      }
      if (showDisabledOnly && tool.enabled) {
        return false;
      }
      if (!q) {
        return true;
      }
      return (
        tool.toolName.toLowerCase().includes(q) ||
        tool.serverName.toLowerCase().includes(q) ||
        (tool.description ?? '').toLowerCase().includes(q) ||
        tool.schemaJson.toLowerCase().includes(q)
      );
    });

    const factor = sortDir === 'ascending' ? 1 : -1;
    return [...matching].sort((a, b) => {
      let cmp = 0;
      if (sortCol === 'exactTokens') {
        cmp = a.exactTokens - b.exactTokens;
      } else if (sortCol === 'payloadTokensTotal') {
        cmp = a.payloadTokensTotal - b.payloadTokensTotal;
      } else if (sortCol === 'callCount') {
        cmp = a.callCount - b.callCount;
      } else if (sortCol === 'toolName') {
        cmp = textCollator.compare(a.toolName, b.toolName);
      } else if (sortCol === 'serverName') {
        cmp = textCollator.compare(a.serverName, b.serverName);
      }
      if (cmp !== 0) {
        return factor * cmp;
      }
      const serverCmp = textCollator.compare(a.serverName, b.serverName);
      return serverCmp !== 0 ? serverCmp : textCollator.compare(a.toolName, b.toolName);
    });
  }, [query, selectedServer, showDisabledOnly, sortCol, sortDir, tools]);

  const selectedTool = useMemo(() => {
    if (selectedToolKey) {
      const match = filteredAndSorted.find(
        (t) => makeToolKey(t.serverName, t.toolName) === selectedToolKey,
      );
      if (match) {
        return match;
      }
    }
    return filteredAndSorted[0] ?? null;
  }, [filteredAndSorted, selectedToolKey]);

  const handleSort = (col: SortColumn, label: string) => {
    const nextDir: SortDirection =
      sortCol === col
        ? sortDir === 'ascending'
          ? 'descending'
          : 'ascending'
        : col === 'toolName' || col === 'serverName'
          ? 'ascending'
          : 'descending';
    setSortCol(col);
    setSortDir(nextDir);
    setSortAnnouncement(`Sorted by ${label}, ${nextDir}`);
  };

  const handleSingleToggle = async (tool: StoredToolCatalogRecord, nextEnabled: boolean) => {
    const key = makeToolKey(tool.serverName, tool.toolName);
    setBusyToolKeys((prev) => new Set(prev).add(key));
    try {
      await onToggleTools(tool.serverName, [{ toolName: tool.toolName, enabled: nextEnabled }]);
    } finally {
      setBusyToolKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const handleBulkToggleUnused = async (serverName: string) => {
    setBusyServers((prev) => new Set(prev).add(serverName));
    try {
      await onMuteUnusedServer(serverName);
    } finally {
      setBusyServers((prev) => {
        const next = new Set(prev);
        next.delete(serverName);
        return next;
      });
    }
  };

  const handleBulkEnableServer = async (serverName: string) => {
    const targets = tools.filter((t) => t.serverName === serverName && !t.enabled);
    if (targets.length === 0) {
      return;
    }
    setBusyServers((prev) => new Set(prev).add(serverName));
    try {
      await onToggleTools(
        serverName,
        targets.map((t) => ({ toolName: t.toolName, enabled: true })),
      );
    } finally {
      setBusyServers((prev) => {
        const next = new Set(prev);
        next.delete(serverName);
        return next;
      });
    }
  };

  if (tools.length === 0 && servers.length === 0) {
    return (
      <EmptyState
        title="No MCP tool schemas profiled yet"
        description={
          <>
            Wrap an MCP server with <code className="font-mono text-visor-accent">ctx-visor wrap</code>{' '}
            or launch <code className="font-mono text-visor-accent">npx ctx-visor ui --demo</code> to
            inspect <code className="font-mono">o200k_base</code> schema footprint in real time.
          </>
        }
      />
    );
  }

  const renderSortHeader = (col: SortColumn, label: string, alignRight = false) => {
    const isActive = sortCol === col;
    return (
      <th
        scope="col"
        aria-sort={isActive ? sortDir : undefined}
        className="border-b border-visor-border bg-visor-elevated p-0"
      >
        <button
          type="button"
          aria-description="Sortable"
          onClick={() => handleSort(col, label)}
          className={`flex min-h-8 w-full cursor-pointer items-center gap-1.5 px-3 py-2 font-mono text-[11px] font-semibold tracking-wider text-visor-muted uppercase hover:text-visor-fg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-visor-accent ${
            alignRight ? 'justify-end' : 'justify-start'
          }`}
        >
          <span>{label}</span>
          <span aria-hidden="true" className="sort-indicator text-[10px]">
            {isActive ? (sortDir === 'ascending' ? '▲' : '▼') : '↕'}
          </span>
        </button>
      </th>
    );
  };

  const primaryContent = (
    <div className="flex flex-col gap-4">
      {servers.length > 0 && (
        <section aria-label="Server token footprint">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {servers.map((srv) => {
              const isSelected = selectedServer === srv.serverName;
              const isServerBusy = busyServers.has(srv.serverName);
              const totalSchema = srv.activeSchemaTokens + srv.savedSchemaTokens;
              const activePct = totalSchema > 0 ? (srv.activeSchemaTokens / totalSchema) * 100 : 0;
              const safeServerName = escapeVisualSpoofingText(srv.serverName);

              return (
                <div
                  key={srv.serverName}
                  className={`flex flex-col justify-between rounded-lg border bg-visor-surface p-3.5 transition-colors ${
                    isSelected
                      ? 'border-visor-accent/60 bg-visor-elevated/50'
                      : 'border-visor-border hover:border-visor-border-strong'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() =>
                        setSelectedServer(isSelected ? null : srv.serverName)
                      }
                      className="cursor-pointer text-left font-mono text-xs font-semibold text-visor-fg hover:text-visor-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-visor-accent"
                    >
                      {safeServerName}
                    </button>
                    <Badge tone={srv.savedSchemaTokens > 0 ? 'ok' : 'neutral'}>
                      {srv.activeToolsCount}/{srv.totalToolsCount} tools
                    </Badge>
                  </div>

                  <div className="mt-2.5 grid grid-cols-3 gap-2 font-mono text-xs">
                    <div>
                      <div className="text-[10px] text-visor-muted uppercase">Schema Tax</div>
                      <div className="font-semibold text-visor-fg tabular-nums">
                        {formatTokensCompact(srv.activeSchemaTokens)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-visor-muted uppercase">Saved</div>
                      <div className="font-semibold text-visor-ok tabular-nums">
                        {formatTokensCompact(srv.savedSchemaTokens)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-visor-muted uppercase">Call Burn</div>
                      <div className="font-semibold text-visor-accent tabular-nums">
                        {formatTokensCompact(srv.totalCallTokens)}
                      </div>
                    </div>
                  </div>

                  <div className="mt-2.5">
                    <ProgressBar
                      value={activePct}
                      max={100}
                      tone={srv.savedSchemaTokens > 0 ? 'ok' : 'accent'}
                      label={`${safeServerName} active schema share`}
                    />
                  </div>

                  <div className="mt-3 flex items-center justify-end gap-1.5">
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={isServerBusy}
                      onClick={() => void handleBulkToggleUnused(srv.serverName)}
                    >
                      Mute Unused
                    </Button>
                    {srv.savedSchemaTokens > 0 && (
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={isServerBusy}
                        onClick={() => void handleBulkEnableServer(srv.serverName)}
                      >
                        Enable All
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            value={query}
            onChange={setQuery}
            label="Filter tools"
            placeholder="Filter by tool, server, or schema text..."
            className="w-64 sm:w-80"
          />
          {selectedServer !== null && (
            <Button variant="secondary" size="sm" onClick={() => setSelectedServer(null)}>
              Server: {escapeVisualSpoofingText(selectedServer)} ×
            </Button>
          )}
        </div>

        <div className="flex items-center gap-3">
          <Switch
            checked={showDisabledOnly}
            onCheckedChange={setShowDisabledOnly}
            label="Muted tools only"
            showLabel
          />
          <span className="font-mono text-xs text-visor-muted tabular-nums">
            {filteredAndSorted.length} of {tools.length} tools
          </span>
        </div>
      </div>

      <div role="status" className="visually-hidden">
        {sortAnnouncement}
      </div>

      <div
        tabIndex={0}
        role="region"
        aria-labelledby={captionId}
        className="max-h-[560px] overflow-auto rounded-lg border border-visor-border bg-visor-surface"
      >
        <table className="w-full min-w-[640px] table-fixed border-separate border-spacing-0 text-left">
          <caption id={captionId} className="visually-hidden">
            MCP tools o200k_base context footprint and live toggle controls
          </caption>
          <colgroup>
            <col />
            <col className="w-[96px]" />
            <col className="w-[126px]" />
            <col className="w-[84px]" />
            <col className="w-[68px]" />
            <col className="w-[64px]" />
          </colgroup>
          <thead className="sticky top-0 z-10">
            <tr>
              {renderSortHeader('toolName', 'Tool')}
              {renderSortHeader('serverName', 'Server')}
              {renderSortHeader('exactTokens', 'Schema Tax (o200k)', true)}
              {renderSortHeader('payloadTokensTotal', 'Call Burn', true)}
              {renderSortHeader('callCount', 'Calls', true)}
              <th
                scope="col"
                className="border-b border-visor-border bg-visor-elevated px-3 py-2 text-right font-mono text-[11px] font-semibold tracking-wider text-visor-muted uppercase"
              >
                Live
              </th>
            </tr>
          </thead>
          <tbody>
            {filteredAndSorted.map((tool) => {
              const key = makeToolKey(tool.serverName, tool.toolName);
              const isSelected = Boolean(
                selectedTool &&
                  selectedTool.serverName === tool.serverName &&
                  selectedTool.toolName === tool.toolName,
              );
              const isBusy = busyToolKeys.has(key) || busyServers.has(tool.serverName);
              const relativeWeight = Math.round((tool.exactTokens / maxToolSchemaTokens) * 100);
              const safeToolName = escapeVisualSpoofingText(tool.toolName);
              const safeServerName = escapeVisualSpoofingText(tool.serverName);

              return (
                <tr
                  key={key}
                  onClick={() => setSelectedToolKey(key)}
                  className={`cursor-pointer transition-colors ${
                    isSelected ? 'bg-visor-hover' : 'hover:bg-visor-elevated/50'
                  }`}
                >
                  <th
                    scope="row"
                    className={`border-b border-visor-border/60 px-3 py-2.5 font-mono text-xs font-medium text-visor-fg ${
                      isSelected ? 'border-l-2 border-l-visor-accent' : ''
                    }`}
                  >
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => setSelectedToolKey(key)}
                      className="block w-full min-w-0 cursor-pointer text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-visor-accent"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span
                          className={`truncate ${!tool.enabled ? 'line-through text-visor-muted' : ''}`}
                        >
                          {safeToolName}
                        </span>
                        {!tool.enabled && <Badge tone="ok">SAVED</Badge>}
                      </span>
                      {tool.description && (
                        <span className="mt-0.5 block truncate font-sans text-[11px] font-normal text-visor-muted">
                          {escapeVisualSpoofingText(tool.description)}
                        </span>
                      )}
                    </button>
                  </th>
                  <td className="truncate border-b border-visor-border/60 px-3 py-2.5 font-mono text-xs text-visor-muted">
                    {safeServerName}
                  </td>
                  <td className="border-b border-visor-border/60 px-3 py-2.5 text-right font-mono text-xs tabular-nums">
                    <div className="flex flex-col items-end gap-1">
                      <span
                        className={
                          !tool.enabled
                            ? 'text-visor-muted'
                            : tool.exactTokens >= 600
                              ? 'font-semibold text-visor-warn'
                              : 'text-visor-fg'
                        }
                      >
                        {formatInteger(tool.exactTokens)} tok
                      </span>
                      <div className="w-20">
                        <ProgressBar
                          value={relativeWeight}
                          max={100}
                          tone={!tool.enabled ? 'ok' : tool.exactTokens >= 600 ? 'warn' : 'accent'}
                          label={`${safeToolName} relative schema weight`}
                        />
                      </div>
                    </div>
                  </td>
                  <td className="border-b border-visor-border/60 px-3 py-2.5 text-right font-mono text-xs text-visor-accent tabular-nums">
                    {formatTokensCompact(tool.payloadTokensTotal)}
                  </td>
                  <td className="border-b border-visor-border/60 px-3 py-2.5 text-right font-mono text-xs text-visor-muted tabular-nums">
                    {formatInteger(tool.callCount)}
                  </td>
                  <td
                    className="border-b border-visor-border/60 px-3 py-2.5 text-right"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Switch
                      checked={tool.enabled}
                      disabled={isBusy}
                      onCheckedChange={(next) => void handleSingleToggle(tool, next)}
                      label={`Toggle ${safeServerName} ${safeToolName}`}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );

  const selectedIsBusy = selectedTool
    ? busyToolKeys.has(makeToolKey(selectedTool.serverName, selectedTool.toolName)) ||
      busyServers.has(selectedTool.serverName)
    : false;

  const secondaryInspector = selectedTool ? (
    <div className="flex flex-col gap-3 rounded-lg border border-visor-border bg-visor-surface p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-mono text-[11px] text-visor-muted uppercase">
            {escapeVisualSpoofingText(selectedTool.serverName)}
          </div>
          <h2 className="truncate font-mono text-sm font-semibold text-visor-fg">
            {escapeVisualSpoofingText(selectedTool.toolName)}
          </h2>
        </div>
        <Switch
          checked={selectedTool.enabled}
          disabled={selectedIsBusy}
          onCheckedChange={(next) => void handleSingleToggle(selectedTool, next)}
          label={`Enable ${escapeVisualSpoofingText(selectedTool.toolName)}`}
          visibleLabel={selectedTool.enabled ? 'Enabled' : 'Muted'}
          showLabel
        />
      </div>

      {selectedTool.description && (
        <p className="text-xs leading-relaxed text-visor-muted">
          {escapeVisualSpoofingText(selectedTool.description)}
        </p>
      )}

      <div className="grid grid-cols-2 gap-2 rounded border border-visor-border bg-visor-bg p-2.5 font-mono text-xs">
        <div>
          <span className="text-[10px] text-visor-muted uppercase">Schema Tax (o200k)</span>
          <div className="mt-0.5 font-semibold text-visor-fg tabular-nums">
            {formatInteger(selectedTool.exactTokens)} tokens
          </div>
        </div>
        <div>
          <span className="text-[10px] text-visor-muted uppercase">Call Payload Burn</span>
          <div className="mt-0.5 font-semibold text-visor-accent tabular-nums">
            {formatInteger(selectedTool.payloadTokensTotal)} tokens ({selectedTool.callCount} calls)
          </div>
        </div>
      </div>

      <JsonViewer
        title="MCP Tool JSON Schema"
        value={selectedTool.schemaJson}
        maxHeightClass="max-h-[380px]"
        highlightRegex={REDACTED_PLACEHOLDER_REGEX}
        renderHighlight={renderRedactedHighlight}
      />
    </div>
  ) : undefined;

  return (
    <SplitPane
      primary={primaryContent}
      secondary={secondaryInspector}
      secondaryLabel="Selected tool schema inspector"
    />
  );
}
