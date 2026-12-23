import { isValidWrapCommand, isValidWrapServerName } from '../shared/wrap-validation.js';
import {
  buildWrappedServerInvocation,
  isWrappedByCtxVisor,
  type WrapperInvocationSpec,
} from './shim-manager.js';
import type { ConfigPatchPlan, DiscoveredServerEntry, ServerValueSpans } from './types.js';

interface SpanEdit {
  start: number;
  end: number;
  replacement: string;
}

interface ParsedTomlString {
  value: string;
  end: number;
}

interface ParsedTomlStringArray {
  values: string[];
  end: number;
}

interface TomlSectionRange {
  segments: string[];
  bodyStart: number;
  bodyEnd: number;
  isArrayTable: boolean;
}

interface ParsedKeyValue {
  keySegments: string[];
  lineStart: number;
  lineIndent: string;
  lineEnd: number;
  valueStart: number;
  valueEnd: number;
  rawValue: string;
}

function detectLineEnding(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

export function formatTomlBasicString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    const code = value.charCodeAt(i);
    if (ch === '\\') {
      out += '\\\\';
    } else if (ch === '"') {
      out += '\\"';
    } else if (ch === '\b') {
      out += '\\b';
    } else if (ch === '\t') {
      out += '\\t';
    } else if (ch === '\n') {
      out += '\\n';
    } else if (ch === '\f') {
      out += '\\f';
    } else if (ch === '\r') {
      out += '\\r';
    } else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }
  return `${out}"`;
}

export function formatTomlStringArray(values: readonly string[]): string {
  return `[${values.map((v) => formatTomlBasicString(v)).join(', ')}]`;
}

function skipHorizontalWs(src: string, pos: number): number {
  let i = pos;
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) {
    i += 1;
  }
  return i;
}

function skipWsAndComments(src: string, pos: number): number {
  let i = pos;
  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') {
        i += 1;
      }
      continue;
    }
    break;
  }
  return i;
}

function findLineEnd(src: string, pos: number): number {
  let i = pos;
  while (i < src.length && src[i] !== '\n' && src[i] !== '\r') {
    i += 1;
  }
  return i;
}

function advancePastLineEnding(src: string, pos: number): number {
  if (src[pos] === '\r' && src[pos + 1] === '\n') {
    return pos + 2;
  }
  if (src[pos] === '\n' || src[pos] === '\r') {
    return pos + 1;
  }
  return pos;
}

function parseBasicStringEscape(src: string, pos: number): { char: string; nextPos: number } {
  const esc = src[pos];
  if (esc === undefined) {
    throw new Error('Unterminated escape sequence in TOML basic string.');
  }
  switch (esc) {
    case 'b':
      return { char: '\b', nextPos: pos + 1 };
    case 't':
      return { char: '\t', nextPos: pos + 1 };
    case 'n':
      return { char: '\n', nextPos: pos + 1 };
    case 'f':
      return { char: '\f', nextPos: pos + 1 };
    case 'r':
      return { char: '\r', nextPos: pos + 1 };
    case '"':
      return { char: '"', nextPos: pos + 1 };
    case '\\':
      return { char: '\\', nextPos: pos + 1 };
    case 'u': {
      const hex = src.slice(pos + 1, pos + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
        throw new Error('Invalid TOML \\u Unicode escape.');
      }
      const cp = parseInt(hex, 16);
      if (cp >= 0xd800 && cp <= 0xdfff) {
        throw new Error('Invalid surrogate code point in TOML \\u escape.');
      }
      return { char: String.fromCodePoint(cp), nextPos: pos + 5 };
    }
    case 'U': {
      const hex = src.slice(pos + 1, pos + 9);
      if (!/^[0-9a-fA-F]{8}$/.test(hex)) {
        throw new Error('Invalid TOML \\U Unicode escape.');
      }
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        throw new Error('Invalid code point in TOML \\U escape.');
      }
      return { char: String.fromCodePoint(cp), nextPos: pos + 9 };
    }
    default:
      throw new Error('Unsupported TOML escape sequence.');
  }
}

function parseTomlStringAt(src: string, start: number): ParsedTomlString {
  if (src.startsWith('"""', start)) {
    let i = start + 3;
    if (src[i] === '\r' && src[i + 1] === '\n') {
      i += 2;
    } else if (src[i] === '\n') {
      i += 1;
    }
    let out = '';
    while (i < src.length) {
      if (src.startsWith('"""', i)) {
        let quoteRun = 0;
        while (src[i + quoteRun] === '"') {
          quoteRun += 1;
        }
        if (quoteRun <= 5) {
          out += '"'.repeat(quoteRun - 3);
          return { value: out, end: i + quoteRun };
        }
        throw new Error('Invalid quote run in TOML multi-line basic string.');
      }
      if (src[i] === '\\') {
        const afterBackslash = skipHorizontalWs(src, i + 1);
        if (src[afterBackslash] === '\n' || src[afterBackslash] === '\r') {
          i = afterBackslash;
          while (
            i < src.length &&
            (src[i] === ' ' || src[i] === '\t' || src[i] === '\r' || src[i] === '\n')
          ) {
            i += 1;
          }
          continue;
        }
        const parsed = parseBasicStringEscape(src, i + 1);
        out += parsed.char;
        i = parsed.nextPos;
        continue;
      }
      out += src[i]!;
      i += 1;
    }
    throw new Error('Unterminated TOML multi-line basic string.');
  }

  if (src.startsWith("'''", start)) {
    let i = start + 3;
    if (src[i] === '\r' && src[i + 1] === '\n') {
      i += 2;
    } else if (src[i] === '\n') {
      i += 1;
    }
    const closeIdx = src.indexOf("'''", i);
    if (closeIdx < 0) {
      throw new Error('Unterminated TOML multi-line literal string.');
    }
    let quoteRun = 0;
    while (src[closeIdx + quoteRun] === "'") {
      quoteRun += 1;
    }
    if (quoteRun > 5) {
      throw new Error('Invalid quote run in TOML multi-line literal string.');
    }
    const value = src.slice(i, closeIdx) + "'".repeat(quoteRun - 3);
    return { value, end: closeIdx + quoteRun };
  }

  if (src[start] === '"') {
    let i = start + 1;
    let out = '';
    while (i < src.length) {
      const ch = src[i];
      if (ch === '\n' || ch === '\r') {
        throw new Error('Unterminated TOML basic string.');
      }
      if (ch === '"') {
        return { value: out, end: i + 1 };
      }
      if (ch === '\\') {
        const parsed = parseBasicStringEscape(src, i + 1);
        out += parsed.char;
        i = parsed.nextPos;
        continue;
      }
      out += ch!;
      i += 1;
    }
    throw new Error('Unterminated TOML basic string.');
  }

  if (src[start] === "'") {
    let i = start + 1;
    while (i < src.length && src[i] !== "'" && src[i] !== '\n' && src[i] !== '\r') {
      i += 1;
    }
    if (src[i] !== "'") {
      throw new Error('Unterminated TOML literal string.');
    }
    return { value: src.slice(start + 1, i), end: i + 1 };
  }

  throw new Error('Expected TOML string value.');
}

function parseDottedKey(src: string, start: number, stopChars: string): {
  segments: string[];
  end: number;
} {
  const segments: string[] = [];
  let i = start;

  while (i < src.length) {
    i = skipHorizontalWs(src, i);
    const ch = src[i];
    if (ch === undefined || stopChars.includes(ch)) {
      break;
    }

    if (ch === '"' || ch === "'") {
      const parsed = parseTomlStringAt(src, i);
      segments.push(parsed.value);
      i = parsed.end;
    } else {
      const bareStart = i;
      while (i < src.length && /[A-Za-z0-9_-]/.test(src[i]!)) {
        i += 1;
      }
      if (i === bareStart) {
        throw new Error(`Unexpected token in TOML key at offset ${i}.`);
      }
      segments.push(src.slice(bareStart, i));
    }

    i = skipHorizontalWs(src, i);
    if (src[i] === '.') {
      i += 1;
      continue;
    }
    break;
  }

  if (segments.length === 0) {
    throw new Error('Empty TOML key.');
  }
  return { segments, end: i };
}

function scanTomlValueEnd(src: string, start: number): number {
  const ch = src[start];
  if (ch === '"' || ch === "'") {
    return parseTomlStringAt(src, start).end;
  }

  if (ch === '[' || ch === '{') {
    const stack: string[] = [ch === '[' ? ']' : '}'];
    let i = start + 1;
    while (i < src.length && stack.length > 0) {
      const cur = src[i];
      if (cur === '#') {
        while (i < src.length && src[i] !== '\n' && src[i] !== '\r') {
          i += 1;
        }
        continue;
      }
      if (cur === '"' || cur === "'") {
        i = parseTomlStringAt(src, i).end;
        continue;
      }
      if (cur === '[') {
        stack.push(']');
      } else if (cur === '{') {
        stack.push('}');
      } else if (cur === ']' || cur === '}') {
        const expected = stack.pop();
        if (expected !== cur) {
          throw new Error(`Mismatched delimiter in TOML value at offset ${i}.`);
        }
      }
      i += 1;
    }
    if (stack.length > 0) {
      throw new Error('Unterminated TOML array or inline table.');
    }
    return i;
  }

  let i = start;
  while (i < src.length && src[i] !== '\n' && src[i] !== '\r' && src[i] !== '#') {
    i += 1;
  }
  while (i > start && (src[i - 1] === ' ' || src[i - 1] === '\t')) {
    i -= 1;
  }
  return i;
}

function parseTomlStringArrayAt(src: string, start: number): ParsedTomlStringArray {
  if (src[start] !== '[') {
    throw new Error('Expected TOML array.');
  }
  const values: string[] = [];
  let i = skipWsAndComments(src, start + 1);
  while (i < src.length) {
    if (src[i] === ']') {
      return { values, end: i + 1 };
    }
    const item = parseTomlStringAt(src, i);
    values.push(item.value);
    i = skipWsAndComments(src, item.end);
    if (src[i] === ',') {
      i = skipWsAndComments(src, i + 1);
      continue;
    }
    if (src[i] === ']') {
      return { values, end: i + 1 };
    }
    throw new Error(`Unexpected token inside TOML args array at offset ${i}.`);
  }
  throw new Error('Unterminated TOML array.');
}

function scanTomlDocument(src: string): {
  topLevelEntries: ParsedKeyValue[];
  sections: TomlSectionRange[];
} {
  const topLevelEntries: ParsedKeyValue[] = [];
  const sections: TomlSectionRange[] = [];
  let pos = src.startsWith('\uFEFF') ? 1 : 0;
  let currentSection: TomlSectionRange | undefined;

  while (pos < src.length) {
    const lineStart = pos;
    const trimmedPos = skipHorizontalWs(src, lineStart);
    const ch = src[trimmedPos];

    if (ch === undefined) {
      break;
    }
    if (ch === '\n' || ch === '\r' || ch === '#') {
      pos = advancePastLineEnding(src, findLineEnd(src, trimmedPos));
      continue;
    }

    if (ch === '[') {
      if (currentSection) {
        currentSection.bodyEnd = lineStart;
        sections.push(currentSection);
      }

      const isArrayTable = src[trimmedPos + 1] === '[';
      const keyStart = trimmedPos + (isArrayTable ? 2 : 1);
      const parsedHeader = parseDottedKey(src, keyStart, ']');
      let afterKey = skipHorizontalWs(src, parsedHeader.end);

      if (isArrayTable) {
        if (!src.startsWith(']]', afterKey)) {
          throw new Error('Expected "]]" to close TOML array-of-tables header.');
        }
        afterKey += 2;
      } else {
        if (src[afterKey] !== ']') {
          throw new Error('Expected "]" to close TOML table header.');
        }
        afterKey += 1;
      }

      const trailing = skipHorizontalWs(src, afterKey);
      if (
        src[trailing] !== undefined &&
        src[trailing] !== '\n' &&
        src[trailing] !== '\r' &&
        src[trailing] !== '#'
      ) {
        throw new Error('Unexpected trailing tokens after TOML table header.');
      }

      const bodyStart = advancePastLineEnding(src, findLineEnd(src, trailing));
      currentSection = {
        segments: parsedHeader.segments,
        bodyStart,
        bodyEnd: src.length,
        isArrayTable,
      };
      pos = bodyStart;
      continue;
    }

    const lineIndent = src.slice(lineStart, trimmedPos);
    const keyParsed = parseDottedKey(src, trimmedPos, '=');
    const eqPos = skipHorizontalWs(src, keyParsed.end);
    if (src[eqPos] !== '=') {
      throw new Error(`Expected "=" after TOML key at offset ${eqPos}.`);
    }
    const valStart = skipHorizontalWs(src, eqPos + 1);
    const valEnd = scanTomlValueEnd(src, valStart);
    const trailingAfterVal = skipHorizontalWs(src, valEnd);
    if (
      src[trailingAfterVal] !== undefined &&
      src[trailingAfterVal] !== '\n' &&
      src[trailingAfterVal] !== '\r' &&
      src[trailingAfterVal] !== '#'
    ) {
      throw new Error(`Unexpected trailing tokens after TOML value at offset ${trailingAfterVal}.`);
    }
    const lineEnd = findLineEnd(src, valEnd);

    if (!currentSection) {
      topLevelEntries.push({
        keySegments: keyParsed.segments,
        lineStart,
        lineIndent,
        lineEnd,
        valueStart: valStart,
        valueEnd: valEnd,
        rawValue: src.slice(valStart, valEnd),
      });
    }
    pos = advancePastLineEnding(src, lineEnd);
  }

  if (currentSection) {
    currentSection.bodyEnd = src.length;
    sections.push(currentSection);
  }

  return { topLevelEntries, sections };
}

function parseSectionEntries(src: string, section: TomlSectionRange): ParsedKeyValue[] {
  const entries: ParsedKeyValue[] = [];
  let pos = section.bodyStart;

  while (pos < section.bodyEnd) {
    const lineStart = pos;
    const trimmedPos = skipHorizontalWs(src, lineStart);
    if (trimmedPos >= section.bodyEnd) {
      break;
    }
    const ch = src[trimmedPos];
    if (ch === '\n' || ch === '\r' || ch === '#') {
      pos = advancePastLineEnding(src, findLineEnd(src, trimmedPos));
      continue;
    }

    const lineIndent = src.slice(lineStart, trimmedPos);
    const keyParsed = parseDottedKey(src, trimmedPos, '=');
    const eqPos = skipHorizontalWs(src, keyParsed.end);
    if (src[eqPos] !== '=') {
      throw new Error(`Expected "=" in TOML key-value entry at offset ${eqPos}.`);
    }

    const valueStart = skipHorizontalWs(src, eqPos + 1);
    const valueEnd = scanTomlValueEnd(src, valueStart);
    const lineEnd = findLineEnd(src, valueEnd);

    entries.push({
      keySegments: keyParsed.segments,
      lineStart,
      lineIndent,
      lineEnd,
      valueStart,
      valueEnd,
      rawValue: src.slice(valueStart, valueEnd),
    });

    pos = advancePastLineEnding(src, lineEnd);
  }

  return entries;
}

function getServerValueSpans(
  src: string,
  commandEntry: ParsedKeyValue,
  argsEntry: ParsedKeyValue | undefined,
): ServerValueSpans {
  const command = { start: commandEntry.valueStart, end: commandEntry.valueEnd };
  if (!argsEntry) {
    return { command };
  }
  const args = { start: argsEntry.valueStart, end: argsEntry.valueEnd };
  // Cut the line together with the line break before it: the inverse of how wrapping adds it.
  const lineBreak = /(?:\r\n|\n|\r)$/.exec(src.slice(0, argsEntry.lineStart));
  const hasComment = src.slice(argsEntry.valueEnd, argsEntry.lineEnd).trim() !== '';
  return {
    command,
    args,
    argsProperty:
      lineBreak && !hasComment ? { start: lineBreak.index, end: argsEntry.lineEnd } : undefined,
  };
}

function normalizeWrapperOption(
  options?: { shimPath?: string; wrapper?: WrapperInvocationSpec },
): WrapperInvocationSpec | undefined {
  if (options?.wrapper) {
    return options.wrapper;
  }
  if (options?.shimPath) {
    return { command: options.shimPath, prefixArgs: [], usesDirectNodeOnWin32: false };
  }
  return undefined;
}

function inspectAndPlanCodexToml(
  content: string,
  wrapper?: WrapperInvocationSpec,
  onlyServers?: ReadonlySet<string>,
): { servers: DiscoveredServerEntry[]; plan: ConfigPatchPlan } {
  const { topLevelEntries, sections } = scanTomlDocument(content);
  const eol = detectLineEnding(content);

  const servers: DiscoveredServerEntry[] = [];
  const edits: SpanEdit[] = [];
  const wrappedServers: string[] = [];
  const alreadyWrappedServers: string[] = [];
  const skippedServers: Array<{ serverName: string; reason: string }> = [];
  const expectedWrappedTargets = new Map<string, string>();
  const seenServerTables = new Set<string>();
  const unsupportedInlineOrDottedServers = new Set<string>();

  // Detect top-level dotted declarations like `mcp_servers.github.command = "node"`.
  for (const entry of topLevelEntries) {
    if (entry.keySegments[0] === 'mcp_servers' && entry.keySegments.length >= 2) {
      unsupportedInlineOrDottedServers.add(entry.keySegments[1]!);
    }
  }

  // Detect `[mcp_servers]` inline tables or dotted keys like `github = { command = ... }` / `github.command = ...`.
  for (const section of sections) {
    if (!section.isArrayTable && section.segments.length === 1 && section.segments[0] === 'mcp_servers') {
      const entries = parseSectionEntries(content, section);
      for (const entry of entries) {
        if (entry.keySegments.length >= 1) {
          unsupportedInlineOrDottedServers.add(entry.keySegments[0]!);
        }
      }
    }
  }

  for (const serverName of unsupportedInlineOrDottedServers) {
    const reason =
      'Unsupported inline or dotted TOML server layout; convert to a [mcp_servers.<name>] table for automatic wrapping.';
    servers.push({ serverName, status: 'invalid', reason });
    skippedServers.push({ serverName, reason });
  }

  for (const section of sections) {
    if (section.isArrayTable) {
      continue;
    }
    if (section.segments.length !== 2 || section.segments[0] !== 'mcp_servers') {
      continue;
    }

    const serverName = section.segments[1]!;
    if (seenServerTables.has(serverName)) {
      throw new Error(`Duplicate [mcp_servers.${serverName}] table definition.`);
    }
    seenServerTables.add(serverName);

    const entries = parseSectionEntries(content, section);

    // Reject duplicate keys within the same server section per TOML 1.0 specification.
    const seenKeys = new Set<string>();
    for (const entry of entries) {
      const canonicalKey = JSON.stringify(entry.keySegments);
      if (seenKeys.has(canonicalKey)) {
        throw new Error(`Duplicate key inside [mcp_servers.${serverName}] table.`);
      }
      seenKeys.add(canonicalKey);
    }

    const commandEntry = entries.find(
      (e) => e.keySegments.length === 1 && e.keySegments[0] === 'command',
    );
    const argsEntry = entries.find(
      (e) => e.keySegments.length === 1 && e.keySegments[0] === 'args',
    );
    const urlEntry = entries.find(
      (e) => e.keySegments.length === 1 && e.keySegments[0] === 'url',
    );

    if (!commandEntry) {
      if (urlEntry) {
        const reason = 'Remote HTTP/SSE MCP server (no stdio command).';
        servers.push({ serverName, status: 'skipped_remote', reason });
        skippedServers.push({ serverName, reason });
      } else {
        const reason = 'MCP server section has no "command" field.';
        servers.push({ serverName, status: 'invalid', reason });
        skippedServers.push({ serverName, reason });
      }
      continue;
    }

    let commandVal: string;
    try {
      commandVal = parseTomlStringAt(content, commandEntry.valueStart).value;
    } catch (err: unknown) {
      const reason = `Invalid TOML command string: ${err instanceof Error ? err.message : String(err)}`;
      servers.push({ serverName, status: 'invalid', reason });
      skippedServers.push({ serverName, reason });
      continue;
    }

    if (!isValidWrapCommand(commandVal)) {
      const reason = 'MCP server "command" must be a non-empty string without control characters.';
      servers.push({ serverName, status: 'invalid', reason });
      skippedServers.push({ serverName, reason });
      continue;
    }

    let argsVal: string[] = [];
    if (argsEntry) {
      try {
        argsVal = parseTomlStringArrayAt(content, argsEntry.valueStart).values;
      } catch (err: unknown) {
        const reason = `Invalid TOML args array: ${err instanceof Error ? err.message : String(err)}`;
        servers.push({ serverName, status: 'invalid', command: commandVal, reason });
        skippedServers.push({ serverName, reason });
        continue;
      }
    }

    const spans = getServerValueSpans(content, commandEntry, argsEntry);
    const wrappedCheck = isWrappedByCtxVisor(commandVal, argsVal);
    if (wrappedCheck.wrapped) {
      if (!wrappedCheck.valid) {
        const reason = 'Malformed existing ctx-visor wrap invocation.';
        servers.push({ serverName, status: 'invalid', command: commandVal, args: argsVal, reason });
        skippedServers.push({ serverName, reason });
      } else {
        servers.push({
          serverName,
          status: 'wrapped',
          command: commandVal,
          args: argsVal,
          wrappedTargetCommand: wrappedCheck.targetCommand,
          wrappedTargetArgs: wrappedCheck.targetArgs,
          spans,
        });
        alreadyWrappedServers.push(serverName);
      }
      continue;
    }

    if (!isValidWrapServerName(serverName)) {
      const reason =
        'Server name cannot be wrapped safely (must be non-empty, without leading "-" or surrounding whitespace).';
      servers.push({ serverName, status: 'invalid', command: commandVal, args: argsVal, reason });
      skippedServers.push({ serverName, reason });
      continue;
    }

    servers.push({
      serverName,
      status: 'unwrapped',
      command: commandVal,
      args: argsVal,
      spans,
    });

    if (!wrapper || (onlyServers && !onlyServers.has(serverName))) {
      continue;
    }

    const invocation = buildWrappedServerInvocation(wrapper, serverName, commandVal, argsVal);
    edits.push({
      start: commandEntry.valueStart,
      end: commandEntry.valueEnd,
      replacement: formatTomlBasicString(invocation.command),
    });

    if (argsEntry) {
      edits.push({
        start: argsEntry.valueStart,
        end: argsEntry.valueEnd,
        replacement: formatTomlStringArray(invocation.args),
      });
    } else {
      edits.push({
        start: commandEntry.lineEnd,
        end: commandEntry.lineEnd,
        replacement: `${eol}${commandEntry.lineIndent}args = ${formatTomlStringArray(invocation.args)}`,
      });
    }

    wrappedServers.push(serverName);
    expectedWrappedTargets.set(serverName, commandVal);
  }

  let patchedContent = content;
  if (edits.length > 0) {
    edits.sort((a, b) => b.start - a.start || b.end - a.end);
    for (const edit of edits) {
      patchedContent =
        patchedContent.slice(0, edit.start) + edit.replacement + patchedContent.slice(edit.end);
    }

    const postInspect = inspectAndPlanCodexToml(patchedContent);
    for (const [srvName, expectedTarget] of expectedWrappedTargets.entries()) {
      const verified = postInspect.servers.find((s) => s.serverName === srvName);
      if (!verified || verified.status !== 'wrapped' || verified.wrappedTargetCommand !== expectedTarget) {
        throw new Error(`Post-patch TOML semantic verification failed for server "${srvName}".`);
      }
    }
  }

  return {
    servers,
    plan: {
      changed: edits.length > 0,
      patchedContent,
      wrappedServers,
      alreadyWrappedServers,
      skippedServers,
    },
  };
}

export function inspectCodexToml(content: string): {
  servers: DiscoveredServerEntry[];
  parseError?: string;
} {
  try {
    const { servers } = inspectAndPlanCodexToml(content);
    return { servers };
  } catch (err: unknown) {
    return {
      servers: [],
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

export function patchCodexToml(
  content: string,
  options: { shimPath?: string; wrapper?: WrapperInvocationSpec; onlyServers?: ReadonlySet<string> },
): ConfigPatchPlan {
  const wrapper = normalizeWrapperOption(options);
  if (!wrapper) {
    throw new Error('Wrapper invocation or shimPath is required for patchCodexToml.');
  }
  const { plan } = inspectAndPlanCodexToml(content, wrapper, options.onlyServers);
  return plan;
}
