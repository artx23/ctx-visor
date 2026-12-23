import {
  ArrowLeftRight,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Layers,
  Leaf,
  Plug,
  PowerOff,
  Undo2,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  Badge,
  Button,
  DonutChart,
  Drawer,
  EmptyState,
  IconChip,
  JsonViewer,
  MetricCard,
  ProgressBar,
  SearchInput,
  Switch,
} from '../../components/ui';
import { serverIcon } from '../../lib/domain-icons';
import {
  escapeVisualSpoofingText,
  formatInteger,
  formatTokensCompact,
  REDACTED_PLACEHOLDER_REGEX,
  renderRedactedHighlight,
} from '../../lib/format';
import { buildServerSlices, chartColorAt } from '../../lib/server-slices';
import type {
  GlobalTelemetryStats,
  PolicyConfig,
  ServerSummaryRecord,
  StoredToolCatalogRecord,
} from '../../types/studio';

const textCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const MIN_CALLS_FOR_UNUSED_SUGGESTION = 3;

function makeToolKey(serverName: string, toolName: string): string {
  return JSON.stringify([serverName, toolName]);
}

function isServerWildcardOff(policies: PolicyConfig, serverName: string): boolean {
  return hasOwnWildcard(policies, serverName) || hasOwnWildcard(policies, '*');
}

function hasOwnWildcard(policies: PolicyConfig, key: string): boolean {
  return Object.hasOwn(policies.disabledTools, key)
    ? (policies.disabledTools[key]?.includes('*') ?? false)
    : false;
}

interface UndoEntry {
  label: string;
  /** Resolves to false when the change could not be reverted. */
  undo: () => Promise<boolean>;
}

export interface TokenXRayViewProps {
  stats: GlobalTelemetryStats;
  servers: ServerSummaryRecord[];
  tools: StoredToolCatalogRecord[];
  policies: PolicyConfig;
  onToggleTools: (
    serverName: string,
    updates: Array<{ toolName: string; enabled: boolean }>,
  ) => Promise<boolean>;
  onToggleServer: (
    serverName: string,
    enabled: boolean,
    enableAllTools?: boolean,
  ) => Promise<boolean>;
  onMuteUnusedServer: (serverName: string) => Promise<boolean>;
}

export function TokenXRayView({
  stats,
  servers,
  tools,
  policies,
  onToggleTools,
  onToggleServer,
  onMuteUnusedServer,
}: TokenXRayViewProps) {
  const [query, setQuery] = useState('');
  const [showOffOnly, setShowOffOnly] = useState(false);
  const [expandedServers, setExpandedServers] = useState<Set<string>>(() => new Set());
  const [drawerToolKey, setDrawerToolKey] = useState<string | null>(null);
  const [expandedDescKey, setExpandedDescKey] = useState<string | null>(null);
  const [busyToolKeys, setBusyToolKeys] = useState<Set<string>>(() => new Set());
  const [busyServers, setBusyServers] = useState<Set<string>>(() => new Set());
  const [lastUndo, setLastUndo] = useState<UndoEntry | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);

  const enabledToolsCount = useMemo(
    () => tools.reduce((acc, t) => acc + (t.enabled ? 1 : 0), 0),
    [tools],
  );
  const disabledToolsCount = tools.length - enabledToolsCount;

  const totalDefinitionBudget = Math.max(
    1,
    stats.activeSchemaTokens + stats.savedSchemaTokens,
  );

  const maxToolTokens = useMemo(
    () => tools.reduce((max, t) => Math.max(max, t.exactTokens), 1),
    [tools],
  );

  const sortedServers = useMemo(() => {
    return [...servers].sort((a, b) => {
      const aWeight = a.activeSchemaTokens + a.savedSchemaTokens;
      const bWeight = b.activeSchemaTokens + b.savedSchemaTokens;
      if (bWeight !== aWeight) {
        return bWeight - aWeight;
      }
      return textCollator.compare(a.serverName, b.serverName);
    });
  }, [servers]);

  // Depends on connected servers, not on slices, so the layout stays put while toggling.
  const showServerSplit = servers.length > 1;
  const slices = useMemo(() => buildServerSlices(sortedServers), [sortedServers]);
  const serverColors = useMemo(
    () => new Map(sortedServers.map((s, index) => [s.serverName, chartColorAt(index)])),
    [sortedServers],
  );

  const toolsByServer = useMemo(() => {
    const q = query.trim().toLowerCase();
    const map = new Map<string, StoredToolCatalogRecord[]>();

    for (const tool of tools) {
      if (showOffOnly && tool.enabled) {
        continue;
      }
      if (q) {
        const matches =
          tool.toolName.toLowerCase().includes(q) ||
          tool.serverName.toLowerCase().includes(q) ||
          (tool.description ?? '').toLowerCase().includes(q);
        if (!matches) {
          continue;
        }
      }
      const list = map.get(tool.serverName) ?? [];
      list.push(tool);
      map.set(tool.serverName, list);
    }

    for (const list of map.values()) {
      list.sort(
        (a, b) => b.exactTokens - a.exactTokens || textCollator.compare(a.toolName, b.toolName),
      );
    }
    return map;
  }, [query, showOffOnly, tools]);

  const visibleServers = useMemo(() => {
    const hasFilter = query.trim().length > 0 || showOffOnly;
    if (!hasFilter) {
      return sortedServers;
    }
    return sortedServers.filter((s) => (toolsByServer.get(s.serverName)?.length ?? 0) > 0);
  }, [query, showOffOnly, sortedServers, toolsByServer]);

  const drawerTool = useMemo(() => {
    if (!drawerToolKey) {
      return null;
    }
    return tools.find((t) => makeToolKey(t.serverName, t.toolName) === drawerToolKey) ?? null;
  }, [drawerToolKey, tools]);

  const hasSearchFilter = query.trim().length > 0;
  const allExpanded =
    visibleServers.length > 0 &&
    visibleServers.every((s) => expandedServers.has(s.serverName));

  const toggleExpandServer = (serverName: string) => {
    setExpandedServers((prev) => {
      const next = new Set(prev);
      if (next.has(serverName)) {
        next.delete(serverName);
      } else {
        next.add(serverName);
      }
      return next;
    });
  };

  const toggleExpandAll = () => {
    if (allExpanded) {
      setExpandedServers(new Set());
    } else {
      setExpandedServers(new Set(visibleServers.map((s) => s.serverName)));
    }
  };

  const handleUndo = async () => {
    if (!lastUndo || undoBusy) {
      return;
    }
    setUndoBusy(true);
    try {
      if (await lastUndo.undo()) {
        setLastUndo(null);
      }
    } finally {
      setUndoBusy(false);
    }
  };

  const handleToolSwitch = async (tool: StoredToolCatalogRecord, nextEnabled: boolean) => {
    const key = makeToolKey(tool.serverName, tool.toolName);
    // Only the server's own `*`: turning a server on does not lift a global one.
    const serverWasWildcardOff = hasOwnWildcard(policies, tool.serverName);
    const locksServer = nextEnabled && serverWasWildcardOff;

    setBusyToolKeys((prev) => new Set(prev).add(key));
    if (locksServer) {
      setBusyServers((prev) => new Set(prev).add(tool.serverName));
    }
    try {
      if (locksServer) {
        const previouslyMuted = new Set(
          Object.hasOwn(policies.disabledTools, tool.serverName)
            ? (policies.disabledTools[tool.serverName] ?? []).filter((n) => n !== '*')
            : [],
        );
        const otherToolsUpdates = tools
          .filter((t) => t.serverName === tool.serverName && t.toolName !== tool.toolName)
          .map((t) => ({ toolName: t.toolName, enabled: false }));
        const toolsOk = await onToggleTools(tool.serverName, [
          ...otherToolsUpdates,
          { toolName: tool.toolName, enabled: true },
        ]);
        if (!toolsOk) {
          return;
        }
        const ok = await onToggleServer(tool.serverName, true, false);
        if (ok) {
          setLastUndo({
            label: `Turned on ${tool.toolName}`,
            undo: async () => {
              const restoreIndividual = tools
                .filter((t) => t.serverName === tool.serverName)
                .map((t) => ({
                  toolName: t.toolName,
                  enabled: !previouslyMuted.has(t.toolName),
                }));
              // Block the whole server first: re-enabling single tools before that would let
              // them through for a moment, or for good if the second request fails.
              return (
                (await onToggleServer(tool.serverName, false, false)) &&
                (await onToggleTools(tool.serverName, restoreIndividual))
              );
            },
          });
        }
        return;
      }

      const ok = await onToggleTools(tool.serverName, [
        { toolName: tool.toolName, enabled: nextEnabled },
      ]);
      if (ok) {
        setLastUndo({
          label: `${nextEnabled ? 'Turned on' : 'Turned off'} ${tool.toolName}`,
          undo: () =>
            onToggleTools(tool.serverName, [{ toolName: tool.toolName, enabled: !nextEnabled }]),
        });
      }
    } finally {
      setBusyToolKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      if (locksServer) {
        setBusyServers((prev) => {
          const next = new Set(prev);
          next.delete(tool.serverName);
          return next;
        });
      }
    }
  };

  const handleServerSwitch = async (srv: ServerSummaryRecord, nextEnabled: boolean) => {
    const wildcardOff = isServerWildcardOff(policies, srv.serverName);
    const enableAll = nextEnabled && !wildcardOff && srv.activeToolsCount === 0;

    const priorIndividualOff = tools
      .filter((t) => t.serverName === srv.serverName && !t.enabled)
      .map((t) => t.toolName);

    setBusyServers((prev) => new Set(prev).add(srv.serverName));
    try {
      const ok = await onToggleServer(srv.serverName, nextEnabled, enableAll);
      if (ok) {
        setLastUndo({
          label: `${nextEnabled ? 'Turned on' : 'Turned off'} ${srv.serverName}`,
          undo: () =>
            enableAll && priorIndividualOff.length > 0
              ? onToggleTools(
                  srv.serverName,
                  priorIndividualOff.map((name) => ({ toolName: name, enabled: false })),
                )
              : onToggleServer(srv.serverName, !nextEnabled, false),
        });
      }
    } finally {
      setBusyServers((prev) => {
        const next = new Set(prev);
        next.delete(srv.serverName);
        return next;
      });
    }
  };

  const handleTurnAllServerToolsOn = async (srv: ServerSummaryRecord) => {
    const previouslyOff = tools
      .filter((t) => t.serverName === srv.serverName && !t.enabled)
      .map((t) => t.toolName);
    const hadWildcard = isServerWildcardOff(policies, srv.serverName);

    setBusyServers((prev) => new Set(prev).add(srv.serverName));
    try {
      const ok = await onToggleServer(srv.serverName, true, true);
      if (ok) {
        setLastUndo({
          label: `Turned on all tools in ${srv.serverName}`,
          undo: async () => {
            if (hadWildcard) {
              return onToggleServer(srv.serverName, false, false);
            }
            return (
              previouslyOff.length === 0 ||
              onToggleTools(
                srv.serverName,
                previouslyOff.map((name) => ({ toolName: name, enabled: false })),
              )
            );
          },
        });
      }
    } finally {
      setBusyServers((prev) => {
        const next = new Set(prev);
        next.delete(srv.serverName);
        return next;
      });
    }
  };

  const handleTurnOffUnused = async (srv: ServerSummaryRecord) => {
    const unusedEnabled = tools
      .filter((t) => t.serverName === srv.serverName && t.enabled && t.callCount === 0)
      .map((t) => t.toolName);
    if (unusedEnabled.length === 0) {
      return;
    }

    setBusyServers((prev) => new Set(prev).add(srv.serverName));
    try {
      const ok = await onMuteUnusedServer(srv.serverName);
      if (ok) {
        setLastUndo({
          label: `Turned off ${unusedEnabled.length} unused tools in ${srv.serverName}`,
          undo: () =>
            onToggleTools(
              srv.serverName,
              unusedEnabled.map((name) => ({ toolName: name, enabled: true })),
            ),
        });
      }
    } finally {
      setBusyServers((prev) => {
        const next = new Set(prev);
        next.delete(srv.serverName);
        return next;
      });
    }
  };

  if (tools.length === 0 && servers.length === 0) {
    return (
      <EmptyState
        icon={<Plug />}
        title="No MCP servers connected yet"
        description={
          <>
            Run <code className="font-mono text-visor-accent">ctx-visor init</code>, then start or
            restart Claude Desktop, Claude Code, OpenAI Codex, or Cursor to see how much context your
            MCP tools use.
          </>
        }
      />
    );
  }

  const totalCalls =
    stats.totalCallsCount ??
    servers.reduce((acc, s) => acc + s.totalCalls, 0);

  return (
    <div className="flex flex-col gap-5">
      <section aria-label="Context footprint overview" className="flex flex-col gap-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div
            title="Counted with the o200k_base tokenizer. Some agents send all enabled tool definitions with every request. Others load them only when needed and use fewer tokens."
            className={showServerSplit ? 'sm:col-span-2 lg:row-span-2' : 'sm:col-span-2 lg:col-span-1'}
          >
            {showServerSplit ? (
              <div className="flex h-full flex-col gap-4 rounded-lg border border-visor-border bg-visor-surface px-4 py-3.5">
                <div>
                  <h2 className="text-base font-semibold text-visor-fg">
                    What your tool definitions cost
                  </h2>
                  <p className="text-ui text-visor-muted">
                    {formatInteger(enabledToolsCount)} enabled tool
                    {enabledToolsCount === 1 ? '' : 's'} across{' '}
                    {formatInteger(servers.length)} servers · costs less if your agent loads tools
                    on demand
                  </p>
                </div>
                <DonutChart
                  label="Tool definition tokens by server"
                  centerValue={formatTokensCompact(stats.activeSchemaTokens)}
                  centerLabel="tokens"
                  segments={slices.map((slice) => ({
                    id: slice.id,
                    label: escapeVisualSpoofingText(slice.label),
                    value: slice.tokens,
                    color: slice.color,
                    valueText: `${formatTokensCompact(slice.tokens)} tokens`,
                  }))}
                />
              </div>
            ) : (
              <MetricCard
                label="Tool definitions"
                value={`${formatTokensCompact(stats.activeSchemaTokens)} tokens`}
                sublabel={`${formatInteger(enabledToolsCount)} enabled tool${enabledToolsCount === 1 ? '' : 's'} · costs less if your agent loads tools on demand`}
                tone="accent"
                icon={<Layers />}
              />
            )}
          </div>
          <MetricCard
            icon={<Leaf />}
            label={stats.savedSchemaTokens > 0 ? 'Context saved (up to)' : 'Context saved'}
            value={`${formatTokensCompact(stats.savedSchemaTokens)} tokens`}
            sublabel={
              disabledToolsCount > 0
                ? `${formatInteger(disabledToolsCount)} tool${disabledToolsCount === 1 ? '' : 's'} turned off`
                : 'Turn off heavy tools you rarely use'
            }
            tone={stats.savedSchemaTokens > 0 ? 'ok' : 'neutral'}
          />
          <MetricCard
            icon={<ArrowLeftRight />}
            label="MCP call tokens"
            value={`${formatTokensCompact(stats.totalCallTokens)} tokens`}
            sublabel={`${formatInteger(totalCalls)} call${totalCalls === 1 ? '' : 's'}, including blocked ones`}
            tone="neutral"
          />
        </div>

        {lastUndo && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-visor-ok-fill/40 bg-visor-ok-fill/10 px-3.5 py-2 text-sm"
          >
            <span className="text-visor-fg">
              {escapeVisualSpoofingText(lastUndo.label)}. Calls are blocked or allowed at once, but
              some agents show the new tool list only after a restart.
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="xs"
                disabled={undoBusy}
                onClick={() => void handleUndo()}
              >
                <Undo2 />
                {undoBusy ? 'Undoing...' : 'Undo'}
              </Button>
              <Button variant="ghost" size="xs" onClick={() => setLastUndo(null)}>
                Dismiss
              </Button>
            </div>
          </div>
        )}
      </section>

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <SearchInput
          value={query}
          onChange={setQuery}
          label="Search servers or tools"
          placeholder="Search servers or tools..."
          className="w-64 sm:w-80"
        />

        <div className="flex flex-wrap items-center gap-3">
          <Switch
            checked={showOffOnly}
            onCheckedChange={setShowOffOnly}
            label="Turned off only"
            showLabel
          />
          {visibleServers.length > 1 && !hasSearchFilter && (
            <Button
              variant="secondary"
              size="xs"
              aria-expanded={allExpanded}
              onClick={toggleExpandAll}
            >
              {allExpanded ? <ChevronsDownUp /> : <ChevronsUpDown />}
              {allExpanded ? 'Collapse all' : 'Expand all'}
            </Button>
          )}
        </div>
      </div>

      {visibleServers.length === 0 ? (
        <div className="rounded-lg border border-visor-border bg-visor-surface p-6 text-center text-sm text-visor-muted">
          No tools match your current filter.
        </div>
      ) : (
        <section aria-label="MCP servers ranked by context size" className="flex flex-col gap-2.5">
          {visibleServers.map((srv) => {
            const safeServerName = escapeVisualSpoofingText(srv.serverName);
            const ServerIcon = serverIcon(srv.serverName);
            const serverTools = toolsByServer.get(srv.serverName) ?? [];
            const isExpanded = hasSearchFilter || showOffOnly || expandedServers.has(srv.serverName);
            const isServerBusy = busyServers.has(srv.serverName);
            const wildcardOff = isServerWildcardOff(policies, srv.serverName);
            const serverIsOn = !wildcardOff && srv.activeToolsCount > 0;
            const totalSrvTokens = srv.activeSchemaTokens + srv.savedSchemaTokens;
            // Match the share to the token count next to it: active tokens while on, full weight while off.
            const budgetSharePct = Math.round(
              serverIsOn
                ? (srv.activeSchemaTokens / Math.max(1, stats.activeSchemaTokens)) * 100
                : (totalSrvTokens / totalDefinitionBudget) * 100,
            );

            const unusedEnabledCount = tools.filter(
              (t) => t.serverName === srv.serverName && t.enabled && t.callCount === 0,
            ).length;
            const canSuggestDisableUnused =
              serverIsOn &&
              srv.totalCalls >= MIN_CALLS_FOR_UNUSED_SUGGESTION &&
              unusedEnabledCount > 0;
            const hasIndividuallyOffTools =
              !wildcardOff && srv.activeToolsCount < srv.totalToolsCount && srv.activeToolsCount > 0;

            return (
              <div
                key={srv.serverName}
                className="overflow-hidden rounded-lg border border-visor-border bg-visor-surface transition-colors hover:border-visor-border-strong"
              >
                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    onClick={() => toggleExpandServer(srv.serverName)}
                    className="flex min-w-0 grow basis-full cursor-pointer items-center gap-2.5 text-left md:basis-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-visor-accent"
                  >
                    <ChevronRight
                      className={`size-4 shrink-0 text-visor-muted transition-transform ${
                        isExpanded ? 'rotate-90' : ''
                      }`}
                    />
                    <IconChip>
                      <ServerIcon />
                    </IconChip>
                    <div className="min-w-0 flex-1">
                      <div
                        className={`truncate text-base font-semibold ${
                          serverIsOn ? 'text-visor-fg' : 'text-visor-muted'
                        }`}
                      >
                        {safeServerName}
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                        <div className="w-28 sm:w-40">
                          <ProgressBar
                            value={budgetSharePct}
                            max={100}
                            tone="ok"
                            color={serverIsOn ? serverColors.get(srv.serverName) : undefined}
                            label={`${safeServerName} share of tool definitions`}
                          />
                        </div>
                        <span className="text-sm text-visor-muted tabular-nums">
                          {serverIsOn ? (
                            <>
                              <span className="font-medium text-visor-fg">
                                {formatTokensCompact(srv.activeSchemaTokens)} tokens
                              </span>{' '}
                              ({budgetSharePct}%) · {srv.activeToolsCount} of {srv.totalToolsCount}{' '}
                              tools on
                            </>
                          ) : (
                            'Turned off'
                          )}
                          {srv.totalCalls > 0
                            ? ` · ${formatInteger(srv.totalCalls)} call${srv.totalCalls === 1 ? '' : 's'}`
                            : ''}
                          {srv.savedSchemaTokens > 0 && (
                            <span className="font-medium text-visor-ok">
                              {' '}
                              · {formatTokensCompact(srv.savedSchemaTokens)} saved
                            </span>
                          )}
                        </span>
                      </div>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-2.5">
                    {canSuggestDisableUnused && (
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={isServerBusy}
                        onClick={() => void handleTurnOffUnused(srv)}
                      >
                        <PowerOff />
                        Turn off {unusedEnabledCount} unused
                      </Button>
                    )}
                    {hasIndividuallyOffTools && (
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={isServerBusy}
                        onClick={() => void handleTurnAllServerToolsOn(srv)}
                      >
                        Turn all on
                      </Button>
                    )}
                    {srv.totalToolsCount > 0 && (
                      <Switch
                        checked={serverIsOn}
                        disabled={isServerBusy}
                        onCheckedChange={(next) => void handleServerSwitch(srv, next)}
                        label={`${safeServerName} server`}
                        visibleLabel={serverIsOn ? 'On' : 'Off'}
                        showLabel
                      />
                    )}
                  </div>
                </div>

                {isExpanded && (
                  <div className="border-t border-visor-border bg-visor-bg/40">
                    {serverTools.length === 0 ? (
                      <div className="px-4 py-3 text-sm text-visor-muted">
                        No tools recorded for this server yet.
                      </div>
                    ) : (
                      <ul className="divide-y divide-visor-border/60">
                        {serverTools.map((tool) => {
                          const key = makeToolKey(tool.serverName, tool.toolName);
                          const safeToolName = escapeVisualSpoofingText(tool.toolName);
                          const isBusy = busyToolKeys.has(key) || isServerBusy;
                          const relWeight = Math.round((tool.exactTokens / maxToolTokens) * 100);

                          return (
                            <li
                              key={key}
                              className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 hover:bg-visor-elevated/40 sm:flex-nowrap"
                            >
                              <button
                                type="button"
                                onClick={() => setDrawerToolKey(key)}
                                className="min-w-0 flex-1 cursor-pointer text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-visor-accent"
                              >
                                <div className="flex flex-wrap items-center gap-2">
                                  <span
                                    className={`truncate font-mono text-sm font-medium ${
                                      tool.enabled ? 'text-visor-fg' : 'text-visor-muted'
                                    }`}
                                  >
                                    {safeToolName}
                                  </span>
                                  {!tool.enabled && <Badge tone="neutral">Off</Badge>}
                                  {tool.callCount > 0 && (
                                    <span className="text-xs text-visor-muted tabular-nums">
                                      {formatInteger(tool.callCount)} call
                                      {tool.callCount === 1 ? '' : 's'} ·{' '}
                                      {formatTokensCompact(tool.payloadTokensTotal)} tokens used
                                    </span>
                                  )}
                                </div>
                                {tool.description && (
                                  <p className="mt-0.5 truncate text-sm text-visor-muted">
                                    {escapeVisualSpoofingText(tool.description)}
                                  </p>
                                )}
                              </button>

                              <div className="flex shrink-0 items-center gap-3">
                                <div className="flex flex-col items-end gap-1">
                                  <span
                                    className={`text-ui tabular-nums ${
                                      !tool.enabled
                                        ? 'text-visor-muted'
                                       : tool.exactTokens >= 800
                                          ? 'font-semibold text-visor-warn'
                                          : 'text-visor-fg'
                                    }`}
                                  >
                                    {formatInteger(tool.exactTokens)} tokens
                                  </span>
                                  <div className="w-20">
                                    <ProgressBar
                                      value={relWeight}
                                      max={100}
                                      tone={
                                        !tool.enabled
                                          ? 'ok'
                                          : tool.exactTokens >= 800
                                            ? 'warn'
                                            : 'accent'
                                      }
                                      label={`${safeToolName} definition size`}
                                    />
                                  </div>
                                </div>

                                <Button
                                  variant="ghost"
                                  size="xs"
                                  aria-label={`Details for ${safeServerName} ${safeToolName}`}
                                  onClick={() => setDrawerToolKey(key)}
                                >
                                  Details
                                </Button>

                                <Switch
                                  checked={tool.enabled}
                                  disabled={isBusy}
                                  onCheckedChange={(next) => void handleToolSwitch(tool, next)}
                                  label={`${safeServerName} ${safeToolName}`}
                                />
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
        </section>
      )}

      <Drawer
        open={drawerTool !== null}
        onClose={() => setDrawerToolKey(null)}
        title={
          drawerTool
            ? `${escapeVisualSpoofingText(drawerTool.serverName)} / ${escapeVisualSpoofingText(drawerTool.toolName)}`
            : 'Tool details'
        }
        subtitle={
          drawerTool
            ? `${formatInteger(drawerTool.exactTokens)} tokens of definition · ${formatInteger(drawerTool.callCount)} calls`
            : undefined
        }
      >
        {drawerTool && (
          <div className="flex flex-col gap-4">
            <div className="flex items-center justify-between rounded-lg border border-visor-border bg-visor-bg p-3">
              <div>
                <div className="text-sm font-medium text-visor-fg">Tool availability</div>
                <div className="text-ui text-visor-muted">
                  {drawerTool.enabled
                    ? 'Available to your AI agent'
                    : 'Calls are blocked. It uses no context once your agent reloads its tool list'}
                </div>
              </div>
              <Switch
                checked={drawerTool.enabled}
                disabled={
                  busyToolKeys.has(makeToolKey(drawerTool.serverName, drawerTool.toolName)) ||
                  busyServers.has(drawerTool.serverName)
                }
                onCheckedChange={(next) => void handleToolSwitch(drawerTool, next)}
                label={escapeVisualSpoofingText(drawerTool.toolName)}
                visibleLabel={drawerTool.enabled ? 'On' : 'Off'}
                showLabel
              />
            </div>

            <div className="grid grid-cols-2 gap-2.5 rounded-lg border border-visor-border bg-visor-bg p-3 text-sm">
              <div>
                <div className="text-xs text-visor-muted">Definition size</div>
                <div className="mt-0.5 font-semibold text-visor-fg tabular-nums">
                  {formatInteger(drawerTool.exactTokens)} tokens
                </div>
              </div>
              <div>
                <div className="text-xs text-visor-muted">MCP call tokens</div>
                <div className="mt-0.5 font-semibold text-visor-fg tabular-nums">
                  {formatInteger(drawerTool.payloadTokensTotal)} tokens ({drawerTool.callCount}{' '}
                  calls)
                </div>
              </div>
            </div>

            {drawerTool.description &&
              (() => {
                const safeDesc = escapeVisualSpoofingText(drawerTool.description);
                const tKey = makeToolKey(drawerTool.serverName, drawerTool.toolName);
                const isLong = safeDesc.length > 360;
                const isExpanded = expandedDescKey === tKey;
                return (
                  <div className="flex flex-col gap-1.5">
                    <div className="text-sm font-medium text-visor-fg">Description</div>
                    <div
                      className={`overflow-y-auto rounded-lg border border-visor-border bg-visor-bg/70 p-3 text-sm leading-relaxed break-words text-visor-muted ${
                        isExpanded ? 'max-h-80' : 'max-h-36'
                      }`}
                    >
                      {safeDesc}
                    </div>
                    {isLong && (
                      <div className="flex justify-end">
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => setExpandedDescKey(isExpanded ? null : tKey)}
                        >
                          {isExpanded ? 'Show less' : 'Show full description'}
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })()}

            <JsonViewer
              title="Tool JSON Schema"
              value={drawerTool.schemaJson}
              maxHeightClass="max-h-[420px]"
              highlightRegex={REDACTED_PLACEHOLDER_REGEX}
              renderHighlight={renderRedactedHighlight}
            />
          </div>
        )}
      </Drawer>
    </div>
  );
}
