import { Check, Copy } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from './Button';

const DEFAULT_MAX_DISPLAY_CHARS = 65_536;
const SPOOFING_UNICODE_REGEX = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export interface JsonViewerProps {
  value: unknown;
  title?: string;
  maxHeightClass?: string;
  maxDisplayChars?: number;
  highlightRegex?: RegExp;
  renderHighlight?: (matchText: string, key: number) => ReactNode;
}

function escapeVisualSpoofingCharacters(text: string): string {
  return text.replace(SPOOFING_UNICODE_REGEX, (ch) => {
    const hex = ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
    return `\\u${hex}`;
  });
}

function formatJsonText(value: unknown): string {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return JSON.stringify(parsed, null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2) ?? 'null';
  } catch {
    return String(value);
  }
}

function splitWithHighlights(
  text: string,
  regex: RegExp | undefined,
  renderHighlight: ((matchText: string, key: number) => ReactNode) | undefined,
): ReactNode {
  if (!regex || !renderHighlight) {
    return text;
  }

  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  const scanner = new RegExp(regex.source, flags);
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let tokenKey = 0;

  for (const match of text.matchAll(scanner)) {
    const idx = match.index ?? 0;
    const hit = match[0] ?? '';
    if (!hit) {
      break;
    }
    if (idx > cursor) {
      nodes.push(text.slice(cursor, idx));
    }
    nodes.push(renderHighlight(hit, tokenKey));
    tokenKey += 1;
    cursor = idx + hit.length;
  }

  if (tokenKey === 0) {
    return text;
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

export function JsonViewer({
  value,
  title,
  maxHeightClass = 'max-h-[420px]',
  maxDisplayChars = DEFAULT_MAX_DISPLAY_CHARS,
  highlightRegex,
  renderHighlight,
}: JsonViewerProps) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const rawFormatted = useMemo(() => formatJsonText(value), [value]);

  const safeDisplayText = useMemo(() => {
    const sanitized = escapeVisualSpoofingCharacters(rawFormatted);
    if (sanitized.length <= maxDisplayChars) {
      return sanitized;
    }
    return `${sanitized.slice(0, maxDisplayChars)}\n… [truncated in viewer (${sanitized.length.toLocaleString('en-US')} chars total) — use Copy for full text]`;
  }, [maxDisplayChars, rawFormatted]);

  const renderedContent = useMemo(
    () => splitWithHighlights(safeDisplayText, highlightRegex, renderHighlight),
    [highlightRegex, renderHighlight, safeDisplayText],
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(rawFormatted);
      setCopied(true);
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = undefined;
      }, 1_500);
    } catch {
      // Clipboard unavailable in headless or restricted context.
    }
  };

  return (
    <div className="overflow-hidden rounded-lg border border-visor-border bg-visor-bg">
      <div className="flex items-center justify-between border-b border-visor-border bg-visor-elevated/60 px-3 py-1.5">
        <span className="text-ui font-medium text-visor-muted">
          {title ?? 'JSON Payload'}
        </span>
        <Button variant="ghost" size="xs" onClick={() => void handleCopy()}>
          {copied ? <Check /> : <Copy />}
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <pre
        tabIndex={0}
        className={`overflow-auto p-3 font-mono text-ui leading-relaxed text-visor-fg ${maxHeightClass}`}
      >
        <code>{renderedContent}</code>
      </pre>
    </div>
  );
}
