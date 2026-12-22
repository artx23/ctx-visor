import type { SecretRedactor } from '../../engines/secret-redactor.js';
import { estimateTokensFast } from '../../shared/token-estimate.js';

const IMAGE_BLOCK_TOKEN_ESTIMATE = 1_600;
const DATA_IMAGE_URI_RE = /^data:image\/[a-z0-9.+-]+;base64,/i;

const MAX_UNWRAP_SCAN_BYTES = 65_536;
const DEFAULT_MAX_TITLE_CHARS = 120;
/** `key: value` inside a sentence. The redactor masks it only at the start of a line. */
const INLINE_FIELD_RE =
  /(?<![\w-])[A-Za-z_][\w-]* ?: (?![\w-]+:)(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|\S+)/g;
const MIN_SAFE_DATE_MS = 0;
const MAX_SAFE_DATE_MS = 8_640_000_000_000_000;

const LEADING_PAIRED_WRAPPER_RE =
  /^\s*<(ide_opened_file|ide_selection|system-reminder|environment_context|permissions instructions|user_instructions|local-command-caveat|command-message|command-name|command-args)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*/i;

const LEADING_UNCLOSED_WRAPPER_RE =
  /^\s*<(?:ide_opened_file|ide_selection|system-reminder|environment_context|permissions instructions|user_instructions|local-command-caveat|command-message|command-name|command-args)(?:\s[^>]*)?>[\s\S]*$/i;

const INLINE_COMMAND_TAG_RE =
  /<\/?(?:command-name|command-message|command-args|local-command-stdout)[^>]*>/gi;
const REDACTED_TOKEN_SPAN_RE = /\[REDACTED:[A-Z0-9_-]{1,64}\]/g;

function boundUtf8Bytes(raw: string, maxBytes: number): string {
  if (Buffer.byteLength(raw, 'utf8') <= maxBytes) {
    return raw;
  }
  return Buffer.from(raw, 'utf8')
    .subarray(0, maxBytes)
    .toString('utf8')
    .replace(/\uFFFD+$/, '');
}

function stripLeadingWrapperBlocks(input: string): string {
  let current = input;
  let iterations = 0;
  while (iterations < 12) {
    const next = current.replace(LEADING_PAIRED_WRAPPER_RE, '');
    if (next === current) {
      break;
    }
    current = next;
    iterations += 1;
  }
  if (LEADING_UNCLOSED_WRAPPER_RE.test(current)) {
    return '';
  }
  return current;
}

export function truncatePreservingRedactedPlaceholders(
  redacted: string,
  maxChars: number,
  appendEllipsis = true,
): string {
  if (redacted.length <= maxChars) {
    return redacted;
  }

  const suffix = appendEllipsis ? '…' : '';
  REDACTED_TOKEN_SPAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null = REDACTED_TOKEN_SPAN_RE.exec(redacted);
  while (match !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (start < maxChars && end > maxChars) {
      if (end <= maxChars + 24) {
        return end < redacted.length ? `${redacted.slice(0, end)}${suffix}` : redacted.slice(0, end);
      }
      const prefix = redacted.slice(0, start).trimEnd();
      return prefix ? `${prefix}${suffix}` : match[0];
    }
    match = REDACTED_TOKEN_SPAN_RE.exec(redacted);
  }

  const sliceLen = appendEllipsis ? Math.max(1, maxChars - 1) : Math.max(1, maxChars);
  return `${redacted.slice(0, sliceLen).trimEnd()}${suffix}`;
}

export function sanitizeIdentifierOrPath(
  raw: unknown,
  redactor: SecretRedactor,
  maxChars = 2_048,
): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const boundedForRedaction = boundUtf8Bytes(trimmed, Math.max(4_096, maxChars * 4 + 512));
  const redacted = redactor.redactString(boundedForRedaction).value;
  return truncatePreservingRedactedPlaceholders(redacted, maxChars, false);
}

export function clampEpochMs(raw: unknown, fallbackMs: number): number {
  const safeFallback =
    Number.isFinite(fallbackMs) && fallbackMs >= MIN_SAFE_DATE_MS && fallbackMs <= MAX_SAFE_DATE_MS
      ? Math.round(fallbackMs)
      : Date.now();

  return parseEpochMs(raw) ?? safeFallback;
}

/** The timestamp in milliseconds, or null when it is missing or out of range. */
export function parseEpochMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    let normalized = raw;
    if (normalized > 1e17) {
      normalized = normalized / 1_000_000;
    } else if (normalized > 1e14) {
      normalized = normalized / 1_000;
    } else if (normalized < 10_000_000_000) {
      normalized = normalized * 1_000;
    }
    const rounded = Math.round(normalized);
    if (rounded >= MIN_SAFE_DATE_MS && rounded <= MAX_SAFE_DATE_MS) {
      return rounded;
    }
    return null;
  }

  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed >= MIN_SAFE_DATE_MS && parsed <= MAX_SAFE_DATE_MS) {
      return parsed;
    }
  }

  return null;
}

export function toSafeIsoString(epochMs: number): string {
  const clamped =
    Number.isFinite(epochMs) && epochMs >= MIN_SAFE_DATE_MS && epochMs <= MAX_SAFE_DATE_MS
      ? Math.round(epochMs)
      : Date.now();
  return new Date(clamped).toISOString();
}

export function isBoilerplateContextMessage(raw: string): boolean {
  const trimmed = raw.trimStart();
  if (!trimmed) {
    return true;
  }
  return (
    trimmed.startsWith('<environment_context>') ||
    trimmed.startsWith('<permissions instructions>') ||
    trimmed.startsWith('<user_instructions>') ||
    trimmed.startsWith('# AGENTS.md instructions') ||
    trimmed.startsWith('<local-command-caveat>') ||
    trimmed.startsWith('<local-command-stdout>') ||
    trimmed.startsWith('This session is being continued from a previous conversation')
  );
}

/**
 * A secret cut in half by the scan window no longer matches any rule, so drop the unfinished last
 * word. Secrets are plain ASCII, so text in a script without spaces keeps everything before them.
 */
function dropCutWord(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1]! > ' ' && text[end - 1]! <= '~') {
    end -= 1;
  }
  return text.slice(0, end);
}

export function sanitizeSessionTitle(
  rawText: string | null | undefined,
  redactor: SecretRedactor,
  maxChars: number = DEFAULT_MAX_TITLE_CHARS,
): string {
  if (typeof rawText !== 'string') {
    return '';
  }
  // Line breaks stay until the first redaction pass is done, because some rules need them. Other
  // blank space goes first, or it could push a secret to the edge of the window and still be hidden.
  const scanned = boundUtf8Bytes(rawText, MAX_UNWRAP_SCAN_BYTES);
  const compact = stripLeadingWrapperBlocks(
    scanned.length < rawText.length ? dropCutWord(scanned) : scanned,
  )
    .replace(INLINE_COMMAND_TAG_RE, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\n\s*\n/g, '\n')
    .trim();
  if (!compact) {
    return '';
  }

  const boundedWindow = boundUtf8Bytes(compact, Math.max(4_096, maxChars * 8 + 1_024));
  const redactedLines = redactor.redactString(
    boundedWindow.length < compact.length ? dropCutWord(boundedWindow) : boundedWindow,
  ).value;
  const singleLine = redactedLines
    .replace(/\s+/g, ' ')
    .replace(INLINE_FIELD_RE, (field) => redactor.redactString(field).value);
  // Once more as the single line that is shown.
  return truncatePreservingRedactedPlaceholders(
    redactor.redactString(singleLine).value,
    maxChars,
    true,
  );
}

export function deriveProjectName(
  cwd: string | null | undefined,
  fallback = 'General',
): string {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    return fallback;
  }
  const normalized = cwd.trim().replace(/[\\/]+$/, '');
  if (!normalized) {
    return fallback;
  }
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? fallback;
}

export function unwrapJsonStringLiteral(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        return parsed;
      }
    } catch {
      // Keep original string if it is not a valid JSON string literal.
    }
  }
  return raw;
}

export function parseMcpToolIdentifier(
  rawName: string | null | undefined,
  knownServers?: ReadonlySet<string>,
): { serverName: string; toolName: string } | null {
  if (typeof rawName !== 'string') {
    return null;
  }

  if (rawName.startsWith('mcp__')) {
    const rest = rawName.slice(5);
    if (!rest) {
      return null;
    }

    if (knownServers && knownServers.size > 0) {
      const sortedServers = Array.from(knownServers).sort((a, b) => b.length - a.length);
      for (const srv of sortedServers) {
        const prefix = `${srv}__`;
        if (rest.startsWith(prefix) && rest.length > prefix.length) {
          return {
            serverName: srv,
            toolName: rest.slice(prefix.length),
          };
        }
      }
    }

    const sepIdx = rest.indexOf('__');
    if (sepIdx <= 0 || sepIdx + 2 >= rest.length) {
      return null;
    }

    return {
      serverName: rest.slice(0, sepIdx),
      toolName: rest.slice(sepIdx + 2),
    };
  }

  if (rawName.startsWith('mcp_')) {
    const rest = rawName.slice(4);
    if (!rest) {
      return null;
    }

    if (knownServers && knownServers.size > 0) {
      const sortedServers = Array.from(knownServers).sort((a, b) => b.length - a.length);
      for (const srv of sortedServers) {
        const directPrefix = `${srv}_`;
        if (rest.startsWith(directPrefix) && rest.length > directPrefix.length) {
          return {
            serverName: srv,
            toolName: rest.slice(directPrefix.length),
          };
        }
        const normalizedSrv = srv.replace(/[^a-zA-Z0-9]/g, '_');
        const normalizedPrefix = `${normalizedSrv}_`;
        if (rest.startsWith(normalizedPrefix) && rest.length > normalizedPrefix.length) {
          return {
            serverName: srv,
            toolName: rest.slice(normalizedPrefix.length),
          };
        }
      }
    }

    const sepIdx = rest.indexOf('_');
    if (sepIdx <= 0 || sepIdx + 1 >= rest.length) {
      return null;
    }

    return {
      serverName: rest.slice(0, sepIdx),
      toolName: rest.slice(sepIdx + 1),
    };
  }

  return null;
}

export function estimateToolPayloadTokens(payload: unknown, depth = 0): number {
  if (payload === null || payload === undefined || depth > 6) {
    return 0;
  }
  if (typeof payload === 'string') {
    if (DATA_IMAGE_URI_RE.test(payload)) {
      return IMAGE_BLOCK_TOKEN_ESTIMATE;
    }
    return estimateTokensFast(payload);
  }
  if (typeof payload === 'number' || typeof payload === 'boolean') {
    return 1;
  }
  if (Array.isArray(payload)) {
    let sum = 0;
    for (const item of payload) {
      sum += estimateToolPayloadTokens(item, depth + 1);
    }
    return sum;
  }
  if (typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    if (
      rec.type === 'image' ||
      rec.type === 'input_image' ||
      (typeof rec.media_type === 'string' && rec.media_type.startsWith('image/'))
    ) {
      return IMAGE_BLOCK_TOKEN_ESTIMATE;
    }
    if (rec.type === 'text' && typeof rec.text === 'string') {
      return estimateTokensFast(rec.text);
    }
    try {
      const serialized = JSON.stringify(rec);
      return serialized ? estimateTokensFast(serialized) : 0;
    } catch {
      return 0;
    }
  }
  return 0;
}

export function extractRedactedStepSummary(
  rawInput: unknown,
  redactor: SecretRedactor,
  maxChars = 76,
): string | null {
  let obj: Record<string, unknown> | null = null;

  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      return null;
    }
    if (trimmed.startsWith('{') && trimmed.length <= 16_384) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        // Treat as raw string fallback below.
      }
    }
    if (!obj) {
      // Escaped `\n` in unparsed JSON would hide line starts from the redactor, so show nothing.
      // `[ -f x ]` is a shell test, `["x"` is JSON.
      return /^(?:\{|\[\s*["{[])/.test(trimmed)
        ? null
        : sanitizeSessionTitle(trimmed, redactor, maxChars) || null;
    }
  } else if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    obj = rawInput as Record<string, unknown>;
  }

  if (!obj) {
    return null;
  }

  const preferredKeys = [
    'description',
    'toolSummary',
    'command',
    'CommandLine',
    'cmd',
    'file_path',
    'Path',
    'path',
    'Cwd',
    'Role',
    'focus',
    'pattern',
    'query',
    'Query',
    'sql',
    'url',
    'Url',
    'prompt',
    'Prompt',
    'name',
  ];

  for (const key of preferredKeys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      const unwrappedVal = unwrapJsonStringLiteral(val);
      const clean = sanitizeSessionTitle(unwrappedVal, redactor, maxChars);
      if (clean) {
        return clean;
      }
    }
  }

  if (Array.isArray(obj.cmd) && obj.cmd.every((item) => typeof item === 'string')) {
    const joined = redactor.redactCommandArgs(obj.cmd as string[]).join('\n');
    const clean = sanitizeSessionTitle(joined, redactor, maxChars);
    if (clean) {
      return clean;
    }
  }

  return null;
}
