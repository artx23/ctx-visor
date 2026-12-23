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

type JsoncNode =
  | {
      type: 'object';
      start: number;
      end: number;
      properties: JsoncProperty[];
    }
  | {
      type: 'array';
      start: number;
      end: number;
      elements: JsoncNode[];
    }
  | {
      type: 'string';
      start: number;
      end: number;
      value: string;
    }
  | {
      type: 'primitive';
      start: number;
      end: number;
      value: number | boolean | null;
    };

interface JsoncProperty {
  key: string;
  keyStart: number;
  keyEnd: number;
  value: JsoncNode;
}

function detectLineEnding(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function detectPropertyIndent(src: string, propStart: number): string {
  let lineStart = propStart;
  while (lineStart > 0 && src[lineStart - 1] !== '\n' && src[lineStart - 1] !== '\r') {
    lineStart -= 1;
  }
  const prefix = src.slice(lineStart, propStart);
  return /^[ \t]*$/.test(prefix) ? prefix : '  ';
}

class JsoncParser {
  private pos: number;

  public constructor(private readonly src: string) {
    this.pos = src.startsWith('\uFEFF') ? 1 : 0;
  }

  public parseRoot(): JsoncNode {
    this.skipTrivia();
    const node = this.parseValue();
    this.skipTrivia();
    if (this.pos < this.src.length) {
      throw new Error(`Unexpected trailing token at offset ${this.pos}.`);
    }
    return node;
  }

  private skipTrivia(): void {
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        this.pos += 1;
        continue;
      }
      if (ch === '/' && this.src[this.pos + 1] === '/') {
        this.pos += 2;
        // Terminate single-line comments on LF, CRLF, or standalone CR.
        while (
          this.pos < this.src.length &&
          this.src[this.pos] !== '\n' &&
          this.src[this.pos] !== '\r'
        ) {
          this.pos += 1;
        }
        continue;
      }
      if (ch === '/' && this.src[this.pos + 1] === '*') {
        const close = this.src.indexOf('*/', this.pos + 2);
        if (close < 0) {
          throw new Error('Unterminated block comment in JSON/JSONC file.');
        }
        this.pos = close + 2;
        continue;
      }
      break;
    }
  }

  private parseValue(): JsoncNode {
    this.skipTrivia();
    const ch = this.src[this.pos];
    if (ch === undefined) {
      throw new Error('Unexpected end of JSON/JSONC input.');
    }
    if (ch === '{') {
      return this.parseObject();
    }
    if (ch === '[') {
      return this.parseArray();
    }
    if (ch === '"') {
      return this.parseString();
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      return this.parseNumber();
    }
    if (this.src.startsWith('true', this.pos)) {
      const start = this.pos;
      this.pos += 4;
      return { type: 'primitive', start, end: this.pos, value: true };
    }
    if (this.src.startsWith('false', this.pos)) {
      const start = this.pos;
      this.pos += 5;
      return { type: 'primitive', start, end: this.pos, value: false };
    }
    if (this.src.startsWith('null', this.pos)) {
      const start = this.pos;
      this.pos += 4;
      return { type: 'primitive', start, end: this.pos, value: null };
    }
    throw new Error(`Unexpected JSON/JSONC token at offset ${this.pos}.`);
  }

  private parseString(): Extract<JsoncNode, { type: 'string' }> {
    const start = this.pos;
    if (this.src[this.pos] !== '"') {
      throw new Error(`Expected string literal at offset ${this.pos}.`);
    }
    this.pos += 1;
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos];
      if (ch === '\\') {
        this.pos += 2;
        continue;
      }
      if (ch === '"') {
        this.pos += 1;
        const raw = this.src.slice(start, this.pos);
        try {
          const value = JSON.parse(raw) as string;
          return { type: 'string', start, end: this.pos, value };
        } catch {
          throw new Error(`Invalid escaped string literal at offset ${start}.`);
        }
      }
      if (ch === '\n' || ch === '\r') {
        throw new Error(`Unterminated string literal at offset ${start}.`);
      }
      this.pos += 1;
    }
    throw new Error(`Unterminated string literal at offset ${start}.`);
  }

  private parseNumber(): Extract<JsoncNode, { type: 'primitive' }> {
    const start = this.pos;
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(this.src.slice(start));
    if (!match) {
      throw new Error(`Invalid JSON number at offset ${start}.`);
    }
    this.pos = start + match[0].length;
    return { type: 'primitive', start, end: this.pos, value: Number(match[0]) };
  }

  private parseArray(): Extract<JsoncNode, { type: 'array' }> {
    const start = this.pos;
    this.pos += 1;
    const elements: JsoncNode[] = [];
    this.skipTrivia();

    while (this.pos < this.src.length) {
      if (this.src[this.pos] === ']') {
        this.pos += 1;
        return { type: 'array', start, end: this.pos, elements };
      }
      elements.push(this.parseValue());
      this.skipTrivia();
      if (this.src[this.pos] === ',') {
        this.pos += 1;
        this.skipTrivia();
        continue;
      }
      if (this.src[this.pos] === ']') {
        this.pos += 1;
        return { type: 'array', start, end: this.pos, elements };
      }
      throw new Error(`Expected "," or "]" in array at offset ${this.pos}.`);
    }
    throw new Error(`Unterminated JSON array starting at offset ${start}.`);
  }

  private parseObject(): Extract<JsoncNode, { type: 'object' }> {
    const start = this.pos;
    this.pos += 1;
    const properties: JsoncProperty[] = [];
    this.skipTrivia();

    while (this.pos < this.src.length) {
      if (this.src[this.pos] === '}') {
        this.pos += 1;
        return { type: 'object', start, end: this.pos, properties };
      }

      const keyNode = this.parseString();
      this.skipTrivia();
      if (this.src[this.pos] !== ':') {
        throw new Error(`Expected ":" after object property key at offset ${this.pos}.`);
      }
      this.pos += 1;
      const valueNode = this.parseValue();
      properties.push({
        key: keyNode.value,
        keyStart: keyNode.start,
        keyEnd: keyNode.end,
        value: valueNode,
      });

      this.skipTrivia();
      if (this.src[this.pos] === ',') {
        this.pos += 1;
        this.skipTrivia();
        continue;
      }
      if (this.src[this.pos] === '}') {
        this.pos += 1;
        return { type: 'object', start, end: this.pos, properties };
      }
      throw new Error(`Expected "," or "}" in object at offset ${this.pos}.`);
    }

    throw new Error(`Unterminated JSON object starting at offset ${start}.`);
  }
}

function assertNoDuplicateObjectKeys(
  obj: Extract<JsoncNode, { type: 'object' }>,
  contextLabel: string,
): void {
  const seen = new Set<string>();
  for (const prop of obj.properties) {
    if (seen.has(prop.key)) {
      throw new Error(`Duplicate property key detected inside ${contextLabel} at offset ${prop.keyStart}.`);
    }
    seen.add(prop.key);
  }
}

function getUniqueObjectProp(
  obj: Extract<JsoncNode, { type: 'object' }>,
  key: string,
): JsoncProperty | undefined {
  return obj.properties.find((p) => p.key === key);
}

function getServerValueSpans(
  src: string,
  serverObj: Extract<JsoncNode, { type: 'object' }>,
  commandProp: JsoncProperty,
  argsProp: JsoncProperty | undefined,
): ServerValueSpans {
  const command = { start: commandProp.value.start, end: commandProp.value.end };
  if (!argsProp) {
    return { command };
  }
  const args = { start: argsProp.value.start, end: argsProp.value.end };
  const index = serverObj.properties.indexOf(argsProp);
  const previous = serverObj.properties[index - 1];
  const next = serverObj.properties[index + 1];
  // Only a plain comma may be cut together with the property; a comment there must survive.
  const isPlainComma = (start: number, end: number) => /^\s*,\s*$/.test(src.slice(start, end));
  let argsProperty: ServerValueSpans['argsProperty'];
  if (previous && isPlainComma(previous.value.end, argsProp.keyStart)) {
    argsProperty = { start: previous.value.end, end: args.end };
  } else if (!previous && next && isPlainComma(args.end, next.keyStart)) {
    argsProperty = { start: argsProp.keyStart, end: next.keyStart };
  }
  return { command, args, argsProperty };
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

function inspectMcpServersMap(
  src: string,
  mcpServersObj: Extract<JsoncNode, { type: 'object' }>,
  containerPath: string | undefined,
  wrapper: WrapperInvocationSpec | undefined,
  onlyServers: ReadonlySet<string> | undefined,
  eol: string,
  acc: {
    servers: DiscoveredServerEntry[];
    edits: SpanEdit[];
    wrappedServers: string[];
    alreadyWrappedServers: string[];
    skippedServers: Array<{ serverName: string; reason: string }>;
    expectedWrappedTargets: Array<{ serverName: string; containerPath?: string; targetCommand: string }>;
  },
): void {
  assertNoDuplicateObjectKeys(mcpServersObj, 'mcpServers');

  for (const prop of mcpServersObj.properties) {
    const serverName = prop.key;
    if (prop.value.type !== 'object') {
      const reason = 'MCP server entry is not a JSON object.';
      acc.servers.push({ serverName, containerPath, status: 'invalid', reason });
      acc.skippedServers.push({ serverName, reason });
      continue;
    }

    const serverObj = prop.value;
    assertNoDuplicateObjectKeys(serverObj, `mcpServers.${serverName}`);

    const commandProp = getUniqueObjectProp(serverObj, 'command');
    const argsProp = getUniqueObjectProp(serverObj, 'args');
    const urlProp = getUniqueObjectProp(serverObj, 'url');
    const typeProp = getUniqueObjectProp(serverObj, 'type');

    if (
      typeProp?.value.type === 'string' &&
      (typeProp.value.value === 'http' ||
        typeProp.value.value === 'sse' ||
        typeProp.value.value === 'streamable-http')
    ) {
      const reason = `Remote ${typeProp.value.value} MCP server (non-stdio).`;
      acc.servers.push({ serverName, containerPath, status: 'skipped_remote', reason });
      acc.skippedServers.push({ serverName, reason });
      continue;
    }

    if (!commandProp) {
      if (urlProp) {
        const reason = 'Remote URL MCP server (no stdio command).';
        acc.servers.push({ serverName, containerPath, status: 'skipped_remote', reason });
        acc.skippedServers.push({ serverName, reason });
      } else {
        const reason = 'MCP server entry has no "command" property.';
        acc.servers.push({ serverName, containerPath, status: 'invalid', reason });
        acc.skippedServers.push({ serverName, reason });
      }
      continue;
    }

    if (commandProp.value.type !== 'string' || !isValidWrapCommand(commandProp.value.value)) {
      const reason = 'MCP server "command" must be a non-empty string without control characters.';
      acc.servers.push({ serverName, containerPath, status: 'invalid', reason });
      acc.skippedServers.push({ serverName, reason });
      continue;
    }

    const commandVal = commandProp.value.value;
    let argsVal: string[] = [];

    if (argsProp) {
      if (argsProp.value.type !== 'array') {
        const reason = 'MCP server "args" must be an array of strings.';
        acc.servers.push({
          serverName,
          containerPath,
          status: 'invalid',
          command: commandVal,
          reason,
        });
        acc.skippedServers.push({ serverName, reason });
        continue;
      }
      const invalidElem = argsProp.value.elements.find((el) => el.type !== 'string');
      if (invalidElem) {
        const reason = 'MCP server "args" contains a non-string element.';
        acc.servers.push({
          serverName,
          containerPath,
          status: 'invalid',
          command: commandVal,
          reason,
        });
        acc.skippedServers.push({ serverName, reason });
        continue;
      }
      argsVal = argsProp.value.elements.map(
        (el) => (el as Extract<JsoncNode, { type: 'string' }>).value,
      );
    }

    const spans = getServerValueSpans(src, serverObj, commandProp, argsProp);
    const wrappedCheck = isWrappedByCtxVisor(commandVal, argsVal);
    if (wrappedCheck.wrapped) {
      if (!wrappedCheck.valid) {
        const reason = 'Malformed existing ctx-visor wrap invocation.';
        acc.servers.push({
          serverName,
          containerPath,
          status: 'invalid',
          command: commandVal,
          args: argsVal,
          reason,
        });
        acc.skippedServers.push({ serverName, reason });
      } else {
        acc.servers.push({
          serverName,
          containerPath,
          status: 'wrapped',
          command: commandVal,
          args: argsVal,
          wrappedTargetCommand: wrappedCheck.targetCommand,
          wrappedTargetArgs: wrappedCheck.targetArgs,
          spans,
        });
        acc.alreadyWrappedServers.push(serverName);
      }
      continue;
    }

    if (!isValidWrapServerName(serverName)) {
      const reason =
        'Server name cannot be wrapped safely (must be non-empty, without leading "-" or surrounding whitespace).';
      acc.servers.push({
        serverName,
        containerPath,
        status: 'invalid',
        command: commandVal,
        args: argsVal,
        reason,
      });
      acc.skippedServers.push({ serverName, reason });
      continue;
    }

    acc.servers.push({
      serverName,
      containerPath,
      status: 'unwrapped',
      command: commandVal,
      args: argsVal,
      spans,
    });

    if (!wrapper || (onlyServers && !onlyServers.has(serverName))) {
      continue;
    }

    const invocation = buildWrappedServerInvocation(wrapper, serverName, commandVal, argsVal);
    acc.edits.push({
      start: commandProp.value.start,
      end: commandProp.value.end,
      replacement: JSON.stringify(invocation.command),
    });

    if (argsProp) {
      acc.edits.push({
        start: argsProp.value.start,
        end: argsProp.value.end,
        replacement: JSON.stringify(invocation.args),
      });
    } else {
      const indent = detectPropertyIndent(src, commandProp.keyStart);
      const isSingleLineObject = !src.slice(serverObj.start, serverObj.end).includes('\n');
      const insertion = isSingleLineObject
        ? `, "args": ${JSON.stringify(invocation.args)}`
        : `,${eol}${indent}"args": ${JSON.stringify(invocation.args)}`;
      acc.edits.push({
        start: commandProp.value.end,
        end: commandProp.value.end,
        replacement: insertion,
      });
    }

    acc.wrappedServers.push(serverName);
    acc.expectedWrappedTargets.push({ serverName, containerPath, targetCommand: commandVal });
  }
}

function inspectAndPlanJsonMcpConfig(
  content: string,
  options: {
    includeClaudeProjects?: boolean;
    wrapper?: WrapperInvocationSpec;
    onlyServers?: ReadonlySet<string>;
  } = {},
): { servers: DiscoveredServerEntry[]; plan: ConfigPatchPlan } {
  const root = new JsoncParser(content).parseRoot();
  if (root.type !== 'object') {
    throw new Error('MCP config root must be a JSON object.');
  }

  assertNoDuplicateObjectKeys(root, 'root config');

  const eol = detectLineEnding(content);
  const acc = {
    servers: [] as DiscoveredServerEntry[],
    edits: [] as SpanEdit[],
    wrappedServers: [] as string[],
    alreadyWrappedServers: [] as string[],
    skippedServers: [] as Array<{ serverName: string; reason: string }>,
    expectedWrappedTargets: [] as Array<{
      serverName: string;
      containerPath?: string;
      targetCommand: string;
    }>,
  };

  const topMcpServers = getUniqueObjectProp(root, 'mcpServers');
  if (topMcpServers?.value.type === 'object') {
    inspectMcpServersMap(
      content,
      topMcpServers.value,
      undefined,
      options.wrapper,
      options.onlyServers,
      eol,
      acc,
    );
  }

  if (options.includeClaudeProjects) {
    const projectsProp = getUniqueObjectProp(root, 'projects');
    if (projectsProp?.value.type === 'object') {
      assertNoDuplicateObjectKeys(projectsProp.value, 'projects');
      for (const projectEntry of projectsProp.value.properties) {
        if (projectEntry.value.type !== 'object') {
          continue;
        }
        assertNoDuplicateObjectKeys(projectEntry.value, 'project entry');
        const projectMcp = getUniqueObjectProp(projectEntry.value, 'mcpServers');
        if (projectMcp?.value.type === 'object') {
          inspectMcpServersMap(
            content,
            projectMcp.value,
            projectEntry.key,
            options.wrapper,
            options.onlyServers,
            eol,
            acc,
          );
        }
      }
    }
  }

  let patchedContent = content;
  if (acc.edits.length > 0) {
    acc.edits.sort((a, b) => b.start - a.start || b.end - a.end);
    for (const edit of acc.edits) {
      patchedContent =
        patchedContent.slice(0, edit.start) + edit.replacement + patchedContent.slice(edit.end);
    }

    const postInspect = inspectAndPlanJsonMcpConfig(patchedContent, {
      includeClaudeProjects: options.includeClaudeProjects,
    });
    for (const expected of acc.expectedWrappedTargets) {
      const verified = postInspect.servers.find(
        (s) =>
          s.serverName === expected.serverName && s.containerPath === expected.containerPath,
      );
      if (
        !verified ||
        verified.status !== 'wrapped' ||
        verified.wrappedTargetCommand !== expected.targetCommand
      ) {
        throw new Error(
          `Post-patch JSON semantic verification failed for server "${expected.serverName}".`,
        );
      }
    }
  }

  return {
    servers: acc.servers,
    plan: {
      changed: acc.edits.length > 0,
      patchedContent,
      wrappedServers: acc.wrappedServers,
      alreadyWrappedServers: acc.alreadyWrappedServers,
      skippedServers: acc.skippedServers,
    },
  };
}

export function inspectJsonMcpConfig(
  content: string,
  options: { includeClaudeProjects?: boolean } = {},
): { servers: DiscoveredServerEntry[]; parseError?: string } {
  try {
    const { servers } = inspectAndPlanJsonMcpConfig(content, options);
    return { servers };
  } catch (err: unknown) {
    return {
      servers: [],
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

export function patchJsonMcpConfig(
  content: string,
  options: {
    shimPath?: string;
    wrapper?: WrapperInvocationSpec;
    includeClaudeProjects?: boolean;
    onlyServers?: ReadonlySet<string>;
  },
): ConfigPatchPlan {
  const wrapper = normalizeWrapperOption(options);
  if (!wrapper) {
    throw new Error('Wrapper invocation or shimPath is required for patchJsonMcpConfig.');
  }
  const { plan } = inspectAndPlanJsonMcpConfig(content, {
    includeClaudeProjects: options.includeClaudeProjects,
    wrapper,
    onlyServers: options.onlyServers,
  });
  return plan;
}
