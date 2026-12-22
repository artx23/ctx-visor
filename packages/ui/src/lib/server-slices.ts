export const MAX_CHART_SLOTS = 5;

export const OTHER_CHART_COLOR = 'var(--color-visor-chart-other)';

/** Color of the server at `index` in the list ordered by full weight (enabled + disabled tools). */
export function chartColorAt(index: number): string {
  return index < MAX_CHART_SLOTS ? `var(--color-visor-chart-${index + 1})` : OTHER_CHART_COLOR;
}

export interface ServerSlice {
  id: string;
  label: string;
  tokens: number;
  color: string;
}

/**
 * Slices of the active tool-definition budget. The caller passes servers ordered by full weight,
 * which does not change when tools are toggled, so a server keeps its color while it shrinks.
 * Servers past the last color slot fold into one gray slice.
 */
export function buildServerSlices(
  serversByWeight: ReadonlyArray<{ serverName: string; activeSchemaTokens: number }>,
): ServerSlice[] {
  const named = serversByWeight.slice(0, MAX_CHART_SLOTS).map((srv, index) => ({
    id: `server:${srv.serverName}`,
    label: srv.serverName,
    tokens: srv.activeSchemaTokens,
    color: chartColorAt(index),
  }));

  const rest = serversByWeight.slice(MAX_CHART_SLOTS).filter((srv) => srv.activeSchemaTokens > 0);
  const slices = named.filter((slice) => slice.tokens > 0);
  if (rest.length > 0) {
    slices.push({
      id: 'other',
      label: rest.length === 1 ? rest[0]!.serverName : `${rest.length} other servers`,
      tokens: rest.reduce((sum, srv) => sum + srv.activeSchemaTokens, 0),
      color: OTHER_CHART_COLOR,
    });
  }
  return slices;
}
