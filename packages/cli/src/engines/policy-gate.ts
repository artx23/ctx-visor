import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveVisorHome } from '../shared/paths.js';
import type {
  McpToolCallResult,
  PolicyConfig,
  PolicyDecision,
  PolicyRule,
} from '../shared/protocol.js';
import { isToolDisabled } from './policy-store.js';
import {
  compileSafeUserRegex,
  DEFAULT_MAX_REGEX_LENGTH,
  type SafeRegexCompileResult,
} from './regex-safety.js';
import { toSnakeCaseIdentifier } from './secret-redactor.js';

export interface ToolCallEvaluationInput {
  serverName: string;
  toolName: string;
  arguments?: unknown;
  workspaceRoot?: string;
  visorHomeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ResourceReadEvaluationInput {
  serverName: string;
  uri: string;
  workspaceRoot?: string;
  visorHomeDir?: string;
  env?: NodeJS.ProcessEnv;
}

const MAX_ARG_TRAVERSAL_DEPTH = 64;
const MAX_FS_STAT_PROBES = 32;
const REGEX_CACHE_LIMIT = 256;

const compiledProtectiveRegexCache = new Map<string, SafeRegexCompileResult>();
const compiledAllowRegexCache = new Map<string, SafeRegexCompileResult>();
const compiledGlobRegexCache = new Map<string, RegExp>();

const DOT_CTX_VISOR_SEGMENT_REGEX =
  /(?:^|[\s"'=:/\\~])\.ctx-v(?:isor|[*?][^\s"'/\\]*)(?:[/\\]|$|[\s"';|&),])/i;

const VISOR_CONTROL_GLOB_REGEX =
  /[*?][^/\s"']*[/\\](?:daemon\.json|daemon\.lock|policies\.json|state\.db)\b/i;

const DESTRUCTIVE_SQL_REGEX =
  /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX|VIEW|ROLE|USER)\b|TRUNCATE\s+(?:TABLE\s+)?[A-Za-z0-9_."'`[\]]+|ALTER\s+TABLE\s+[A-Za-z0-9_."'`[\]]+\s+DROP\b)/i;

const UNBOUNDED_SQL_DELETE_REGEX =
  /\bDELETE\s+FROM\s+(?:ONLY\s+)?[A-Za-z0-9_."'`[\]]+(?:\s+(?:AS\s+)?(?!WHERE\b|USING\b|RETURNING\b)[A-Za-z_][A-Za-z0-9_]*)?(?:\s+WHERE\s+(?:true\b|([0-9]+)\s*=\s*\1\b|('(?:[^']|'')*')\s*=\s*\2|("(?:[^"]|"")*")\s*=\s*\3)|\s*(?:;|RETURNING\b|$))/i;

const DESTRUCTIVE_SHELL_PATTERNS: readonly RegExp[] = [
  /\brm\s+(?:[^;\r\n|&]{0,160}\s)?(?:-[A-Za-z]*r[A-Za-z]*|--recursive)(?:\s|$)/i,
  /\bfind\s+[^;\r\n|&]{1,200}\s(?:-delete\b|-exec\s+rm\b)/i,
  /\bmkfs(?:\.[A-Za-z0-9]+)?\b/i,
  /\bdd\s+[^;\r\n|&]{0,160}\bif=/i,
  /\bchmod\s+(?:-R\s+)?0?777\b/i,
  /\bgit\s+(?:-[Cc]\s+\S+\s+)*(?:reset\s+--hard|clean\s+-[A-Za-z]*f)/i,
  /\bgit\s+(?:-[Cc]\s+\S+\s+)*push\b[^;\r\n|&]{0,160}\s(?:--force(?!-with-lease)|-f)(?:\s|$|[;|&])/i,
  /\b(?:Remove-Item\b[^;\r\n|&]{0,160}-Recurse|rmdir\s+\/s\b|rd\s+\/s\b)/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
];

const SENSITIVE_SYSTEM_PATHS_REGEX =
  /(?:(?:~|\/Users\/[^/\s"']+|\/home\/[^/\s"']+|\/root|\$HOME|\$\{HOME\}|%USERPROFILE%|[A-Za-z]:\\Users\\[^\\\s"']+)[/\\]\.(?:ssh|aws|gnupg|kube|docker|npmrc|pypirc|netrc)(?:[/\\]|$|[\s"';|&])|\/etc\/(?:shadow|sudoers|gshadow|master\.passwd)\b)/i;

const EXPLICIT_PARENT_TRAVERSAL_REGEX =
  /(?:^|[\s"'=:/\\])\.\.(?:[/\\]\.\.)+(?:[/\\]|$|[\s"'])/;

const PATH_LIKE_ARG_KEYS = new Set([
  'path',
  'paths',
  'file',
  'files',
  'file_path',
  'file_paths',
  'file_name',
  'target',
  'target_path',
  'target_file',
  'source_file',
  'input_path',
  'output_path',
  'repo_path',
  'project_path',
  'base_path',
  'destination',
  'dest',
  'dest_path',
  'source',
  'src',
  'src_path',
  'cwd',
  'dir',
  'directory',
  'working_directory',
  'work_dir',
  'folder',
  'root',
  'root_path',
  'uri',
  'location',
]);

const HTTP_METHOD_NAMES = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);

const CONTENT_AUTHORING_TOOLS_REGEX =
  /(?:^|[_-])(?:write|edit|create|update|patch|append|replace)_(?:files?|texts?|notes?|docs?|issues?|prs?|pull_requests?|comments?)$|^(?:add_comment)$/i;

const PROSE_BODY_KEYS = new Set([
  'content',
  'contents',
  'text',
  'body',
  'markdown',
  'replacement',
  'new_text',
  'old_text',
  'diff',
  'patch',
  'description',
  'comment',
  'message',
]);

interface ExtractedLeaf {
  key: string | undefined;
  value: string;
}

interface FsProbeBudget {
  remaining: number;
  exhausted: boolean;
}

function serializeArguments(args: unknown): string {
  if (args === undefined || args === null) {
    return '';
  }
  if (typeof args === 'string') {
    return args;
  }
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

function stripInlineShellQuotes(text: string): string {
  return text.replace(/["']+/g, '');
}

// Strip SQL comments outside single/double/dollar-quoted literals, while unwrapping
// MySQL executable `/*!50000 ... */` conditional blocks so inner statements remain visible.
function stripSqlComments(sql: string): string {
  let out = '';
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const qch = sql[i]!;
        out += qch;
        if (qch === quote) {
          if (sql[i + 1] === quote) {
            out += quote;
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (qch === '\\' && i + 1 < len) {
          out += sql[i + 1]!;
          i += 2;
          continue;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '$') {
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0]!;
        const endTagIdx = sql.indexOf(tag, i + tag.length);
        if (endTagIdx >= 0) {
          out += sql.slice(i, endTagIdx + tag.length);
          i = endTagIdx + tag.length;
          continue;
        }
      }
    }

    if (ch === '/' && next === '*') {
      if (sql[i + 2] === '!') {
        out += ' ';
        i += 3;
        while (i < len && sql[i]! >= '0' && sql[i]! <= '9') {
          i += 1;
        }
        while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) {
          out += sql[i]!;
          i += 1;
        }
        out += ' ';
        i += 2;
        continue;
      }

      out += ' ';
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    if (ch === '-' && next === '-') {
      out += ' ';
      i += 2;
      while (i < len && sql[i] !== '\n' && sql[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function isHttpEndpointObject(record: Record<string, unknown>): boolean {
  const method = record.method;
  return typeof method === 'string' && HTTP_METHOD_NAMES.has(method.trim().toUpperCase());
}

function looksLikePathKeyEntry(rawKey: string): boolean {
  return (
    rawKey.startsWith('/') ||
    rawKey.startsWith('./') ||
    rawKey.startsWith('../') ||
    rawKey.startsWith('~/') ||
    rawKey.startsWith('~\\') ||
    /^[A-Za-z]:[/\\]/.test(rawKey) ||
    /^file:\/\//i.test(rawKey) ||
    rawKey.includes('/.ctx-visor') ||
    rawKey.includes('\\.ctx-visor')
  );
}

interface TraversalState {
  depthExceeded: boolean;
}

function extractArgumentLeaves(
  args: unknown,
  out: ExtractedLeaf[] = [],
  depth = 0,
  parentKey?: string,
  state: TraversalState = { depthExceeded: false },
): { leaves: ExtractedLeaf[]; depthExceeded: boolean } {
  if (args === null || args === undefined) {
    return { leaves: out, depthExceeded: state.depthExceeded };
  }
  if (depth > MAX_ARG_TRAVERSAL_DEPTH) {
    state.depthExceeded = true;
    return { leaves: out, depthExceeded: true };
  }
  if (typeof args === 'string') {
    out.push({ key: parentKey, value: args });
    return { leaves: out, depthExceeded: state.depthExceeded };
  }
  if (Array.isArray(args)) {
    if (args.length > 0 && args.every((item) => typeof item === 'string')) {
      const parentSnake = parentKey ? toSnakeCaseIdentifier(parentKey) : '';
      if (parentSnake === 'argv' || parentSnake === 'args' || parentSnake === 'command') {
        out.push({ key: 'command', value: (args as string[]).join(' ') });
      }
    }
    for (const item of args) {
      extractArgumentLeaves(item, out, depth + 1, parentKey, state);
    }
    return { leaves: out, depthExceeded: state.depthExceeded };
  }
  if (typeof args === 'object') {
    const obj = args as Record<string, unknown>;
    const cmdField =
      typeof obj.command === 'string'
        ? obj.command
        : typeof obj.cmd === 'string'
          ? obj.cmd
          : undefined;
    const argvField = Array.isArray(obj.args)
      ? obj.args
      : Array.isArray(obj.argv)
        ? obj.argv
        : undefined;
    if (cmdField && argvField && argvField.every((x) => typeof x === 'string')) {
      out.push({ key: 'command', value: `${cmdField} ${(argvField as string[]).join(' ')}` });
    }

    for (const key of Object.keys(obj)) {
      if (looksLikePathKeyEntry(key)) {
        out.push({ key: 'path', value: key });
      }
      extractArgumentLeaves(obj[key], out, depth + 1, key, state);
    }
  }
  return { leaves: out, depthExceeded: state.depthExceeded };
}

function collectCandidatePaths(
  args: unknown,
  out: string[] = [],
  depth = 0,
  isTopLevel = true,
): string[] {
  if (depth > MAX_ARG_TRAVERSAL_DEPTH || args === null || args === undefined) {
    return out;
  }
  if (Array.isArray(args)) {
    for (const item of args) {
      if (isTopLevel && typeof item === 'string' && item.trim()) {
        out.push(item.trim());
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        collectCandidatePaths(item, out, depth + 1, false);
      }
    }
    return out;
  }
  if (typeof args === 'object') {
    const record = args as Record<string, unknown>;
    const isHttpObject = isHttpEndpointObject(record);

    for (const [key, val] of Object.entries(record)) {
      if (looksLikePathKeyEntry(key)) {
        out.push(key.trim());
      }

      const snakeKey = toSnakeCaseIdentifier(key);
      if (isHttpObject && (snakeKey === 'path' || snakeKey === 'uri')) {
        continue;
      }

      if (PATH_LIKE_ARG_KEYS.has(snakeKey) || snakeKey.endsWith('_path') || snakeKey.endsWith('_dir') || snakeKey.endsWith('_file')) {
        if (typeof val === 'string' && val.trim()) {
          out.push(val.trim());
        } else if (Array.isArray(val)) {
          for (const item of val) {
            if (typeof item === 'string' && item.trim()) {
              out.push(item.trim());
            } else if (item && typeof item === 'object') {
              collectCandidatePaths(item, out, depth + 1, false);
            }
          }
        }
      } else if (
        (snakeKey === 'url' || snakeKey === 'href') &&
        typeof val === 'string' &&
        /^file:\/\//i.test(val.trim())
      ) {
        out.push(val.trim());
      } else if (Array.isArray(val)) {
        for (const item of val) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            collectCandidatePaths(item, out, depth + 1, false);
          }
        }
      } else if (val && typeof val === 'object') {
        collectCandidatePaths(val, out, depth + 1, false);
      }
    }
  }
  return out;
}

function matchesWildcardPattern(pattern: string | undefined, value: string): boolean {
  if (!pattern || pattern === '*') {
    return true;
  }
  if (!pattern.includes('*')) {
    return pattern === value;
  }
  let cached = compiledGlobRegexCache.get(pattern);
  if (!cached) {
    const escaped = pattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*');
    cached = new RegExp(`^${escaped}$`);
    if (compiledGlobRegexCache.size >= REGEX_CACHE_LIMIT) {
      compiledGlobRegexCache.clear();
    }
    compiledGlobRegexCache.set(pattern, cached);
  }
  return cached.test(value);
}

function getCompiledRuleRegex(pattern: string, isAllowRule: boolean): SafeRegexCompileResult {
  const cache = isAllowRule ? compiledAllowRegexCache : compiledProtectiveRegexCache;
  const cached = cache.get(pattern);
  if (cached) {
    return cached;
  }
  const flags = isAllowRule ? 'i' : 'im';
  const compiled = compileSafeUserRegex(pattern, flags, {
    maxLength: DEFAULT_MAX_REGEX_LENGTH,
    rejectEmptyMatch: false,
  });
  if (cache.size >= REGEX_CACHE_LIMIT) {
    cache.clear();
  }
  cache.set(pattern, compiled);
  return compiled;
}

function normalizeSlashPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase();
}

function expandUserHomePrefix(rawPath: string, userHome: string): string {
  if (rawPath === '~' || rawPath === '$HOME' || rawPath === '${HOME}') {
    return userHome;
  }
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return resolve(userHome, rawPath.slice(2));
  }
  if (rawPath.startsWith('$HOME/') || rawPath.startsWith('${HOME}/')) {
    const rest = rawPath.startsWith('$HOME/') ? rawPath.slice(6) : rawPath.slice(8);
    return resolve(userHome, rest);
  }
  if (/^%USERPROFILE%[/\\]/i.test(rawPath)) {
    return resolve(userHome, rawPath.slice('%USERPROFILE%/'.length));
  }
  return rawPath;
}

function unwrapFileUriIfNeeded(rawCandidate: string): string {
  if (/^file:\/\//i.test(rawCandidate)) {
    try {
      return fileURLToPath(rawCandidate);
    } catch {
      return rawCandidate.replace(/^file:\/\//i, '');
    }
  }
  return rawCandidate;
}

function isNetworkUncPath(p: string): boolean {
  return p.startsWith('\\\\') || p.startsWith('//');
}

function resolveRealOrLexicalPath(targetPath: string, budget: FsProbeBudget): string {
  if (isNetworkUncPath(targetPath)) {
    return targetPath;
  }
  if (budget.remaining <= 0) {
    budget.exhausted = true;
    return targetPath;
  }
  budget.remaining -= 1;

  try {
    if (existsSync(targetPath)) {
      return realpathSync(targetPath);
    }
    let current = targetPath;
    const tailSegments: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const parent = dirname(current);
      if (parent === current) {
        break;
      }
      tailSegments.unshift(current.slice(parent.length).replace(/^[/\\]+/, ''));
      current = parent;
      if (existsSync(current)) {
        return resolve(realpathSync(current), ...tailSegments);
      }
    }
  } catch {
    return targetPath;
  }
  return targetPath;
}

function containsExactPathPrefixBoundary(haystackNormalized: string, targetNormalized: string): boolean {
  let startIndex = 0;
  while (startIndex < haystackNormalized.length) {
    const idx = haystackNormalized.indexOf(targetNormalized, startIndex);
    if (idx < 0) {
      return false;
    }
    const afterChar = haystackNormalized[idx + targetNormalized.length];
    if (
      afterChar === undefined ||
      afterChar === '/' ||
      afterChar === '"' ||
      afterChar === "'" ||
      afterChar === ' ' ||
      afterChar === '\t' ||
      afterChar === '\n' ||
      afterChar === '\r' ||
      afterChar === ';' ||
      afterChar === '|' ||
      afterChar === '&'
    ) {
      return true;
    }
    startIndex = idx + 1;
  }
  return false;
}

function looksLikeShellPathToken(token: string): boolean {
  return (
    token.startsWith('/') ||
    token.startsWith('./') ||
    token.startsWith('../') ||
    token.startsWith('~') ||
    token.startsWith('$HOME') ||
    token.startsWith('${HOME}') ||
    /^%USERPROFILE%/i.test(token) ||
    /^[A-Za-z]:[/\\]/.test(token) ||
    /^file:\/\//i.test(token)
  );
}

function touchesVisorHome(
  executableLeaves: readonly ExtractedLeaf[],
  candidates: readonly string[],
  visorHomeDir: string,
  workspaceRoot: string | undefined,
  userHome: string,
  budget: FsProbeBudget,
): boolean {
  const resolvedVisor = resolve(visorHomeDir);
  const lexicalVisorHome = normalizeSlashPath(resolvedVisor);
  const realVisorHome = normalizeSlashPath(resolveRealOrLexicalPath(resolvedVisor, budget));
  const baseDirs = [process.cwd()];
  if (workspaceRoot) {
    baseDirs.push(resolve(workspaceRoot));
  }

  for (const leaf of executableLeaves) {
    const dequoted = stripInlineShellQuotes(leaf.value);
    if (DOT_CTX_VISOR_SEGMENT_REGEX.test(dequoted) || VISOR_CONTROL_GLOB_REGEX.test(dequoted)) {
      return true;
    }
    const expanded = expandUserHomePrefix(dequoted.trim(), userHome);
    const normalizedLeaf = normalizeSlashPath(expanded);
    if (
      (lexicalVisorHome && containsExactPathPrefixBoundary(normalizedLeaf, lexicalVisorHome)) ||
      (realVisorHome && containsExactPathPrefixBoundary(normalizedLeaf, realVisorHome))
    ) {
      return true;
    }
  }

  const allPathTokens = [...candidates];
  for (const leaf of executableLeaves) {
    const dequoted = stripInlineShellQuotes(leaf.value);
    for (const rawTok of dequoted.split(/[\s`;|&()<>]+/)) {
      const cleanedTok = rawTok.replace(/^[A-Za-z0-9_.-]+=/, '');
      if (cleanedTok && looksLikeShellPathToken(cleanedTok)) {
        allPathTokens.push(cleanedTok);
      }
    }
  }

  for (const rawToken of allPathTokens) {
    const dequotedToken = stripInlineShellQuotes(rawToken);
    if (
      DOT_CTX_VISOR_SEGMENT_REGEX.test(dequotedToken) ||
      VISOR_CONTROL_GLOB_REGEX.test(dequotedToken)
    ) {
      return true;
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(dequotedToken) && !/^file:\/\//i.test(dequotedToken)) {
      continue;
    }
    const unwrapped = unwrapFileUriIfNeeded(dequotedToken);
    const expanded = expandUserHomePrefix(unwrapped, userHome);
    for (const base of baseDirs) {
      const resolvedLex = normalizeSlashPath(resolve(base, expanded));
      if (
        resolvedLex === lexicalVisorHome ||
        resolvedLex.startsWith(`${lexicalVisorHome}/`) ||
        resolvedLex === realVisorHome ||
        resolvedLex.startsWith(`${realVisorHome}/`)
      ) {
        return true;
      }
      const resolvedReal = normalizeSlashPath(
        resolveRealOrLexicalPath(resolve(base, expanded), budget),
      );
      if (
        resolvedReal === realVisorHome ||
        resolvedReal.startsWith(`${realVisorHome}/`) ||
        resolvedReal === lexicalVisorHome ||
        resolvedReal.startsWith(`${lexicalVisorHome}/`)
      ) {
        return true;
      }
    }
  }

  return false;
}

function isWindowsDriveAbsolute(candidate: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(candidate);
}

function detectWorkspaceEscape(
  candidates: readonly string[],
  workspaceRoot: string,
  userHome: string,
  budget: FsProbeBudget,
): string | undefined {
  if (isNetworkUncPath(workspaceRoot)) {
    return workspaceRoot;
  }
  const useWin32 = isWindowsDriveAbsolute(workspaceRoot);
  const useNativeFsResolution = !useWin32 || process.platform === 'win32';
  const resolvedRoot = useNativeFsResolution
    ? resolveRealOrLexicalPath(
        useWin32 ? win32.resolve(workspaceRoot) : resolve(workspaceRoot),
        budget,
      )
    : win32.resolve(workspaceRoot);

  for (const rawCandidate of candidates) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawCandidate) && !/^file:\/\//i.test(rawCandidate)) {
      continue;
    }
    if (isNetworkUncPath(rawCandidate)) {
      return rawCandidate;
    }

    const unwrapped = unwrapFileUriIfNeeded(stripInlineShellQuotes(rawCandidate));
    const candidatePath = expandUserHomePrefix(unwrapped, userHome);

    if (
      candidatePath.startsWith('~') ||
      /^%USERPROFILE%/i.test(candidatePath) ||
      candidatePath.startsWith('$HOME')
    ) {
      return rawCandidate;
    }

    if (!useWin32 && isWindowsDriveAbsolute(candidatePath)) {
      return rawCandidate;
    }

    const lexicalTarget = useWin32
      ? win32.resolve(resolvedRoot, candidatePath)
      : resolve(resolvedRoot, candidatePath);
    const resolvedTarget = useNativeFsResolution
      ? resolveRealOrLexicalPath(lexicalTarget, budget)
      : lexicalTarget;

    const rel = useWin32
      ? win32.relative(resolvedRoot, resolvedTarget)
      : relative(resolvedRoot, resolvedTarget);

    if (
      rel === '..' ||
      rel.startsWith('../') ||
      rel.startsWith('..\\') ||
      (useWin32 ? win32.isAbsolute(rel) : isAbsolute(rel))
    ) {
      return rawCandidate;
    }
  }

  return undefined;
}

function evaluateUserRule(
  rule: PolicyRule,
  serverName: string,
  toolName: string,
  serializedArgs: string,
  leaves: readonly ExtractedLeaf[],
): PolicyDecision | undefined {
  if (!matchesWildcardPattern(rule.server, serverName)) {
    return undefined;
  }
  if (!matchesWildcardPattern(rule.tool, toolName)) {
    return undefined;
  }

  if (rule.argumentPattern !== undefined) {
    const isAllow = rule.action === 'allow';
    const compiled = getCompiledRuleRegex(rule.argumentPattern, isAllow);
    if (!compiled.regex) {
      if (isAllow) {
        return undefined;
      }
      return {
        action: rule.action,
        source: 'user_rule',
        ruleId: rule.id,
        reason:
          rule.reason ??
          `Policy rule "${rule.id}" matched conservatively due to invalid pattern (${compiled.error ?? 'syntax error'}).`,
      };
    }

    if (isAllow) {
      const nonEmptyLeaves = leaves.filter((leaf) => leaf.value.trim().length > 0);
      const allLeavesMatch =
        nonEmptyLeaves.length > 0 &&
        nonEmptyLeaves.every((leaf) => compiled.regex!.test(leaf.value));
      if (!allLeavesMatch && !compiled.regex.test(serializedArgs)) {
        return undefined;
      }
    } else {
      const matchedLeaf = leaves.some((leaf) => compiled.regex!.test(leaf.value));
      const matchedSerialized = !matchedLeaf && compiled.regex.test(serializedArgs);
      if (!matchedLeaf && !matchedSerialized) {
        return undefined;
      }
    }
  }

  return {
    action: rule.action,
    source: 'user_rule',
    ruleId: rule.id,
    reason:
      rule.reason ??
      `Matched user policy rule "${rule.id}" (${rule.action}) for ${serverName}/${toolName}.`,
  };
}

function hasDestructiveShellCommand(text: string): boolean {
  for (const pattern of DESTRUCTIVE_SHELL_PATTERNS) {
    if (pattern.test(text)) {
      return true;
    }
  }
  return false;
}

export function evaluateToolCallPolicy(
  config: PolicyConfig,
  input: ToolCallEvaluationInput,
): PolicyDecision {
  const serverName = input.serverName.trim();
  const toolName = input.toolName.trim();
  const serializedArgs = serializeArguments(input.arguments);
  const { leaves, depthExceeded } = extractArgumentLeaves(input.arguments);
  const candidatePaths = collectCandidatePaths(input.arguments);
  const visorHome = input.visorHomeDir ?? resolveVisorHome(input.env);
  const userHome = input.env?.HOME ?? input.env?.USERPROFILE ?? homedir();
  const probeBudget: FsProbeBudget = { remaining: MAX_FS_STAT_PROBES, exhausted: false };

  const isContentAuthoringTool = CONTENT_AUTHORING_TOOLS_REGEX.test(toolName);
  const executableLeaves = isContentAuthoringTool
    ? leaves.filter((leaf) => !leaf.key || !PROSE_BODY_KEYS.has(leaf.key.toLowerCase()))
    : leaves;

  if (
    touchesVisorHome(
      executableLeaves,
      candidatePaths,
      visorHome,
      input.workspaceRoot,
      userHome,
      probeBudget,
    )
  ) {
    return {
      action: 'deny',
      source: 'builtin_self_protection',
      ruleId: 'builtin:visor-self-protection',
      reason: 'Access to ctx-visor local control directory (.ctx-visor) is blocked.',
    };
  }

  if (isToolDisabled(config, serverName, toolName)) {
    return {
      action: 'deny',
      source: 'disabled_tool',
      ruleId: 'disabled_tool',
      reason: `Tool "${toolName}" on server "${serverName}" is disabled.`,
    };
  }

  for (const rule of config.rules) {
    const decision = evaluateUserRule(rule, serverName, toolName, serializedArgs, leaves);
    if (decision) {
      if (depthExceeded && decision.action === 'allow') {
        continue;
      }
      return decision;
    }
  }

  if (depthExceeded) {
    return {
      action: 'ask',
      source: 'builtin_heuristic',
      ruleId: 'builtin:argument-depth-exceeded',
      reason: `Tool arguments exceed maximum inspection depth (${MAX_ARG_TRAVERSAL_DEPTH}); manual approval required.`,
    };
  }

  if (probeBudget.exhausted) {
    return {
      action: 'ask',
      source: 'builtin_heuristic',
      ruleId: 'builtin:path-probe-limit',
      reason: 'Tool arguments contain an excessive number of path references; manual approval required.',
    };
  }

  for (const leaf of executableLeaves) {
    const sqlNormalized = stripSqlComments(leaf.value);
    if (
      DESTRUCTIVE_SQL_REGEX.test(sqlNormalized) ||
      UNBOUNDED_SQL_DELETE_REGEX.test(sqlNormalized)
    ) {
      return {
        action: 'ask',
        source: 'builtin_heuristic',
        ruleId: 'builtin:destructive-sql',
        reason: `Destructive SQL statement detected in ${serverName}/${toolName}.`,
      };
    }

    if (hasDestructiveShellCommand(leaf.value)) {
      return {
        action: 'ask',
        source: 'builtin_heuristic',
        ruleId: 'builtin:destructive-shell',
        reason: `Potentially destructive shell or filesystem command detected in ${serverName}/${toolName}.`,
      };
    }

    if (SENSITIVE_SYSTEM_PATHS_REGEX.test(stripInlineShellQuotes(leaf.value))) {
      return {
        action: 'ask',
        source: 'builtin_heuristic',
        ruleId: 'builtin:sensitive-host-path',
        reason: `Access to sensitive host credentials path detected in ${serverName}/${toolName}.`,
      };
    }
  }

  for (const cand of candidatePaths) {
    if (SENSITIVE_SYSTEM_PATHS_REGEX.test(stripInlineShellQuotes(cand))) {
      return {
        action: 'ask',
        source: 'builtin_heuristic',
        ruleId: 'builtin:sensitive-host-path',
        reason: `Access to sensitive host credentials path detected in ${serverName}/${toolName}.`,
      };
    }
  }

  if (input.workspaceRoot) {
    const escaped = detectWorkspaceEscape(
      candidatePaths,
      input.workspaceRoot,
      userHome,
      probeBudget,
    );
    if (escaped) {
      return {
        action: 'ask',
        source: 'builtin_heuristic',
        ruleId: 'builtin:workspace-escape',
        reason: `Path "${escaped}" resolves outside workspace root.`,
      };
    }
  }

  for (const leaf of executableLeaves) {
    if (EXPLICIT_PARENT_TRAVERSAL_REGEX.test(leaf.value)) {
      return {
        action: 'ask',
        source: 'builtin_heuristic',
        ruleId: 'builtin:path-traversal',
        reason: `Parent directory traversal sequence detected in ${serverName}/${toolName}.`,
      };
    }
  }

  return {
    action: 'allow',
    source: 'default_allow',
    reason: 'Allowed by default policy.',
  };
}

export function evaluateResourceReadPolicy(
  config: PolicyConfig,
  input: ResourceReadEvaluationInput,
): PolicyDecision {
  return evaluateToolCallPolicy(config, {
    serverName: input.serverName,
    toolName: 'resources/read',
    arguments: { uri: input.uri },
    workspaceRoot: input.workspaceRoot,
    visorHomeDir: input.visorHomeDir,
    env: input.env,
  });
}

export function createPolicyDeniedToolResult(
  toolName: string,
  decision: Pick<PolicyDecision, 'reason'>,
): McpToolCallResult {
  return {
    content: [
      {
        type: 'text',
        text: `[ctx-visor] Tool execution denied by user policy (${toolName}): ${decision.reason}`,
      },
    ],
    isError: true,
  };
}
