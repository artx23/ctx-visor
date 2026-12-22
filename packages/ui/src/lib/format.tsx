import type { ReactNode } from 'react';

export {
  escapeVisualSpoofingText,
  formatClockTime,
  formatDurationShort,
  formatInteger,
  formatRelativeAgo,
  formatTimeHms,
  formatTokensCompact,
  REDACTED_PLACEHOLDER_REGEX,
} from './text-format';

export function renderRedactedHighlight(matchText: string, key: number): ReactNode {
  return (
    <mark
      key={key}
      className="mx-0.5 inline-block rounded border border-visor-warn-fill/50 bg-visor-warn-fill/15 px-1 py-0 font-mono text-xs font-semibold text-visor-warn"
    >
      {matchText}
    </mark>
  );
}

export function createVerifiedRedactionHighlighter(
  verifiedPlaceholders: ReadonlySet<string>,
): (matchText: string, key: number) => ReactNode {
  return (matchText: string, key: number): ReactNode => {
    if (!verifiedPlaceholders.has(matchText)) {
      return matchText;
    }
    return renderRedactedHighlight(matchText, key);
  };
}
