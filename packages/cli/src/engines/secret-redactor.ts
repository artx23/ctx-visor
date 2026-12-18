import type { CustomRedactionPattern, RedactionHit } from '../shared/protocol.js';
import { compileSafeUserRegex, DEFAULT_MAX_REGEX_LENGTH } from './regex-safety.js';

export interface RedactionResult<T> {
  value: T;
  hits: RedactionHit[];
  totalRedactions: number;
}

export interface PatternRule {
  ruleId: string;
  placeholder: string;
  regex: RegExp;
}

export interface SecretRedactorOptions {
  customPatterns?: CustomRedactionPattern[];
  onPatternWarning?: (warning: string) => void;
}

const MAX_OBJECT_DEPTH = 128;
const MAX_JSON_STRING_UNWRAP_DEPTH = 4;

const PEM_BEGIN_MARKER = '-----BEGIN ';
const PEM_HEADER_REGEX = /^-----BEGIN (PGP PRIVATE KEY BLOCK|(?:[A-Z0-9]+ )*PRIVATE KEY)-----/;
const PEM_CONTINUATION_LINE_REGEX =
  /^(?:[A-Za-z0-9+/=]{16,128}|[A-Za-z0-9-]+:[ \t][^\r\n]+)$/;

// Match tokens at start of string, after non-identifier delimiters, or after literal \n/\r/\t escapes.
const BUILTIN_DIRECT_RULES: readonly PatternRule[] = [
  {
    ruleId: 'db_uri',
    placeholder: '[REDACTED:DB_URI]',
    regex:
      /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_.-]))(?:postgres(?:ql)?(?:\+[a-z0-9_]+)?|mysql2?|mariadb|mongodb(?:\+srv)?|redis(?:s)?|amqp(?:s)?|mssql|sqlserver|cockroach(?:db)?|clickhouse|neo4j(?:\+s)?):\/\/(?:[^\s"'`<>/:@\\?#]*:[^\s"'`<>/\\@?#]+@[^\s"'`<>\\]+|[^\s"'`<>/\\?#]{1,256}(?:\/[^\s"'`<>\\?#]{0,512})?\?(?:[^\s"'`<>\\#]{0,1024}&)?(?:password|passwd|pwd|secret|token|api_key|apikey|access_token)=[^\s"'`<>&#\\]+[^\s"'`<>\\]{0,512})/gi,
  },
  {
    ruleId: 'url_credentials',
    placeholder: '[REDACTED:URL_CREDENTIALS]',
    regex:
      /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_.-]))[a-z][a-z0-9+.-]{1,31}:\/\/[^\s"'`<>/:@\\?#]+:[^\s"'`<>/\\@?#]+@[^\s"'`<>\\]+/gi,
  },
  {
    ruleId: 'anthropic_key',
    placeholder: '[REDACTED:ANTHROPIC_KEY]',
    regex: /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_]))sk-ant-[A-Za-z0-9_-]{20,256}\b/g,
  },
  {
    ruleId: 'stripe_key',
    placeholder: '[REDACTED:STRIPE_KEY]',
    regex:
      /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_]))(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,256}|whsec_[A-Za-z0-9]{24,256})\b/g,
  },
  {
    ruleId: 'openai_key',
    placeholder: '[REDACTED:OPENAI_KEY]',
    regex:
      /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_]))(?:sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,256}|sk-[A-Za-z0-9]{12,64}T3BlbkFJ[A-Za-z0-9]{12,64}|(?<!sk-ant-)sk-(?!ant-)[A-Za-z0-9]{32,256})\b/g,
  },
  {
    ruleId: 'github_token',
    placeholder: '[REDACTED:GITHUB_TOKEN]',
    regex:
      /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_]))(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,255}|github_pat_[A-Za-z0-9]{16,64}_[A-Za-z0-9]{30,255})\b/g,
  },
  {
    ruleId: 'gitlab_token',
    placeholder: '[REDACTED:GITLAB_TOKEN]',
    regex: /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_]))glpat-[A-Za-z0-9_-]{20,128}\b/g,
  },
  {
    ruleId: 'npm_token',
    placeholder: '[REDACTED:NPM_TOKEN]',
    regex: /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_]))npm_[A-Za-z0-9]{36}\b/g,
  },
  {
    ruleId: 'hf_token',
    placeholder: '[REDACTED:HF_TOKEN]',
    regex: /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_]))hf_[A-Za-z0-9]{30,128}\b/g,
  },
  {
    ruleId: 'aws_key',
    placeholder: '[REDACTED:AWS_KEY]',
    regex: /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_]))(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
  },
  {
    ruleId: 'google_api_key',
    placeholder: '[REDACTED:GOOGLE_API_KEY]',
    regex: /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_]))AIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    ruleId: 'slack_token',
    placeholder: '[REDACTED:SLACK_TOKEN]',
    regex:
      /(?:(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_]))xox(?:b|p|a|r|s|e)-(?:[0-9]+-)+[0-9A-Za-z-]{16,256}\b|https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{16,})/g,
  },
  {
    ruleId: 'jwt',
    placeholder: '[REDACTED:JWT]',
    regex:
      /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_]))eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
];

const AUTH_SCHEME_HEADER_REGEX =
  /((?:^|(?<=\\[nrt])|["'\s,;])(?:Authorization|X-Auth-Token|Proxy-Authorization)\\?"?\s*[:=]\s*\\?"?(?:Bearer|Basic|Token|ApiKey)\s+)([A-Za-z0-9._~+/=-]{8,})/gi;

const AUTH_VALUE_ONLY_REGEX = /^((?:Bearer|Basic|Token|ApiKey)\s+)([A-Za-z0-9._~+/=-]{8,})$/i;

const COOKIE_HEADER_LINE_REGEX = /\b((?:Set-Cookie|Cookie)[ \t]*:[ \t]*)([^\r\n\\]+)/gi;
const COOKIE_PAIR_REGEX =
  /\b((?:session|session_id|sessionid|sid|jwt|auth_token|access_token|refresh_token|csrf_token)=)([^;\s"',\\]+)/gi;

const URL_QUERY_SECRET_REGEX =
  /([?&](?:api_key|apikey|access_token|auth_token|client_secret|password|passwd|pwd|secret|token|private_key)=)([^\s"'`<>&#\\]+)/gi;

const CLI_ENV_FLAG_REGEX =
  /((?:^|[\s])(?:-e|--env)[ \t]+([A-Za-z_][A-Za-z0-9_]{1,127})=)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'\r\n]+))/g;

const CLI_INLINE_OPT_REGEX = /^(-{1,2}([A-Za-z][A-Za-z0-9_-]{1,127}))=(.*)$/s;
const CLI_SPLIT_OPT_REGEX = /^--([A-Za-z][A-Za-z0-9_-]{2,127})$/;
const ENV_KV_ARG_REGEX = /^([A-Za-z_][A-Za-z0-9_]{1,127})=(.*)$/s;

const LINE_DELIMITER_SPLIT_REGEX = /(\r?\n|\\r\\n|\\n)/;
const ENV_PREFIX_REGEX = /^([ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]{1,127})[ \t]*=[ \t]*)/;
const YAML_PREFIX_REGEX = /^([ \t]*(?:-[ \t]+)?([A-Za-z_][A-Za-z0-9_-]{1,127})[ \t]*:[ \t]+)/;

const AUTH_HEADER_FIELD_NAMES = new Set([
  'authorization',
  'proxy_authorization',
  'x_auth_token',
  'x_api_key',
]);

const GLUED_SENSITIVE_NAMES = new Set([
  'pgpassword',
  'mysqlpwd',
  'rediscliauth',
  'dbpass',
  'userpass',
  'adminpass',
  'rootpass',
  'apikey',
  'apisecret',
  'apitoken',
  'authtoken',
  'accesstoken',
  'refreshtoken',
  'sessiontoken',
  'clientsecret',
  'privatekey',
  'secretkey',
  'signingkey',
  'masterkey',
  'webhooksecret',
  'secretid',
]);

const SENSITIVE_KEY_CORE_REGEX =
  /(?:^|_)(?:secrets?|passwords?|passwd|pwd|passphrases?|tokens?|pass|private_?keys?|api_?keys?|api_?tokens?|access_?keys?|auth_?tokens?|access_?tokens?|refresh_?tokens?|session_?tokens?|client_?secrets?|signing_?keys?|encryption_?keys?|master_?keys?|webhook_?secrets?|session_?secrets?|bearer_?tokens?|secret_?id)(?:$|_)/i;

const NON_SECRET_KEY_SUFFIX_REGEX =
  /(?:_|^)(?:file|path|dir|directory|name|header|env|enabled|disabled|timeout|ttl|length|min|max|count|url|uri|host|port|user|username|type|mode|format|algorithm|alg)$/i;

const NON_SECRET_ID_KEY_REGEX =
  /(?:^|_)(?:user|account|org|project|session|request|trace|span|client|key|token)_id$/i;

// Strictly anchored plural LLM token-count metrics only; singular `*_token` fields remain sensitive.
const NON_SECRET_PLURAL_TOKEN_METRIC_REGEX =
  /^(?:max|min|num|total|count|input|output|prompt|completion|cached|reasoning|estimated|exact|schema|payload|call|context|budget|saved|active_schema|saved_schema|total_call|payload_tokens)_tokens$/i;

const JSON_UNESCAPED_KV_REGEX =
  /("([A-Za-z_][A-Za-z0-9_-]{1,127})"\s*:\s*")([^"\\\r\n]*(?:\\[^"\r\n][^"\\\r\n]*)*)(")/g;

const JSON_UNESCAPED_NUMERIC_KV_REGEX =
  /("([A-Za-z_][A-Za-z0-9_-]{1,127})"\s*:\s*)(-?\d+(?:\.\d+)?)(?=\s*[,}\]\r\n])/g;

const JSON_ESCAPED_KV_REGEX =
  /(\\"([A-Za-z_][A-Za-z0-9_-]{1,127})\\"\s*:\s*\\")([^"\\\r\n]+)(\\")/g;

const CODE_EXPRESSION_RHS_REGEX =
  /(?:[A-Za-z0-9_.$][ \t]*\(|;[ \t]*$|=>|\b(?:await|new|return|function|process\.env|os\.getenv|os\.environ|import|require)\b)/;

const FULLY_REDACTED_VALUE_REGEX =
  /^(?:(?:Bearer|Basic|Token|ApiKey)\s+)?(?:\[REDACTED:[A-Z0-9_]+\])+$/i;

const SAFE_PLACEHOLDER_VALUES = new Set([
  '',
  'true',
  'false',
  'null',
  'undefined',
  'none',
  'nil',
  'changeme',
  'replace_me',
  'replaceme',
  'todo',
  'tbd',
  'example',
  'redacted',
  '***',
  '****',
  '|',
  '>',
  '|-',
  '>-',
]);

export function toSnakeCaseIdentifier(key: string): string {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();
}

export function isSensitiveFieldName(key: string): boolean {
  const raw = key.trim();
  if (!raw || raw.length > 128) {
    return false;
  }
  const snake = toSnakeCaseIdentifier(raw);
  const compact = snake.replace(/_/g, '');
  if (AUTH_HEADER_FIELD_NAMES.has(snake) || GLUED_SENSITIVE_NAMES.has(compact)) {
    return true;
  }
  if (
    NON_SECRET_KEY_SUFFIX_REGEX.test(snake) ||
    NON_SECRET_ID_KEY_REGEX.test(snake) ||
    NON_SECRET_PLURAL_TOKEN_METRIC_REGEX.test(snake)
  ) {
    return false;
  }
  if (snake === 'id') {
    return false;
  }
  return SENSITIVE_KEY_CORE_REGEX.test(snake);
}

function isFullyRedactedPlaceholder(value: string): boolean {
  return FULLY_REDACTED_VALUE_REGEX.test(value.trim());
}

function isLikelyNonSecretValue(
  rawValue: string,
  options: { explicitSensitiveField?: boolean } = {},
): boolean {
  const trimmed = rawValue.trim();
  const minLength = options.explicitSensitiveField ? 1 : 6;
  if (trimmed.length < minLength) {
    return true;
  }
  if (isFullyRedactedPlaceholder(trimmed)) {
    return true;
  }
  const lower = trimmed.toLowerCase();
  if (SAFE_PLACEHOLDER_VALUES.has(lower)) {
    return true;
  }
  if (!options.explicitSensitiveField && /^\d+$/.test(trimmed)) {
    return true;
  }
  if (
    trimmed.startsWith('${') ||
    trimmed.startsWith('$(') ||
    (trimmed.startsWith('<') && trimmed.endsWith('>'))
  ) {
    return true;
  }
  return false;
}

function sanitizeCustomLabel(label: string, fallbackId: string): string {
  const source = label.trim() || fallbackId.trim() || 'CUSTOM';
  const normalized = source
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized || 'CUSTOM';
}

export function compileCustomRedactionPatterns(
  patterns: CustomRedactionPattern[] | undefined,
  onWarning?: (warning: string) => void,
): PatternRule[] {
  if (!Array.isArray(patterns) || patterns.length === 0) {
    return [];
  }

  const compiled: PatternRule[] = [];

  for (const item of patterns) {
    if (!item || typeof item.pattern !== 'string') {
      onWarning?.(`Skipped empty custom redaction pattern "${item?.id ?? 'unknown'}".`);
      continue;
    }

    const compiledRegex = compileSafeUserRegex(item.pattern, 'g', {
      maxLength: DEFAULT_MAX_REGEX_LENGTH,
      rejectEmptyMatch: true,
    });

    if (!compiledRegex.regex) {
      onWarning?.(
        `Skipped unsafe/invalid custom redaction pattern "${item.id}": ${compiledRegex.error}`,
      );
      continue;
    }

    const label = sanitizeCustomLabel(item.label ?? '', item.id ?? 'CUSTOM');
    compiled.push({
      ruleId: `custom:${item.id || label.toLowerCase()}`,
      placeholder: `[REDACTED:${label}]`,
      regex: compiledRegex.regex,
    });
  }

  return compiled;
}

class HitAccumulator {
  private readonly map = new Map<string, RedactionHit>();
  public total = 0;

  public record(ruleId: string, placeholder: string, count = 1): void {
    if (count <= 0) {
      return;
    }
    this.total += count;
    const existing = this.map.get(ruleId);
    if (existing) {
      existing.count += count;
    } else {
      this.map.set(ruleId, { ruleId, placeholder, count });
    }
  }

  public toArray(): RedactionHit[] {
    return Array.from(this.map.values());
  }
}

export function defineOwnPropertySafe<T>(target: Record<string, T>, key: string, value: T): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } else {
    target[key] = value;
  }
}

function classifyAuthScheme(prefix: string): { ruleId: string; placeholder: string } {
  if (/\bBasic\s+$/i.test(prefix)) {
    return { ruleId: 'basic_auth', placeholder: '[REDACTED:BASIC_AUTH]' };
  }
  return { ruleId: 'bearer_token', placeholder: '[REDACTED:BEARER_TOKEN]' };
}

function redactPemBlocksLinear(input: string, acc: HitAccumulator): string {
  let firstIdx = input.indexOf(PEM_BEGIN_MARKER);
  if (firstIdx < 0) {
    return input;
  }

  const missingEndLabels = new Set<string>();
  const pieces: string[] = [];
  let cursor = 0;
  let searchFrom = firstIdx;

  while (searchFrom >= 0 && searchFrom < input.length) {
    const headerSlice = input.slice(searchFrom, searchFrom + 96);
    const headerMatch = PEM_HEADER_REGEX.exec(headerSlice);
    if (!headerMatch?.[1]) {
      searchFrom = input.indexOf(PEM_BEGIN_MARKER, searchFrom + PEM_BEGIN_MARKER.length);
      continue;
    }

    const headerFull = headerMatch[0];
    const label = headerMatch[1];
    const afterHeader = searchFrom + headerFull.length;
    const endMarker = `-----END ${label}-----`;
    const endIdx = missingEndLabels.has(label) ? -1 : input.indexOf(endMarker, afterHeader);

    if (endIdx >= 0) {
      pieces.push(input.slice(cursor, searchFrom));
      pieces.push('[REDACTED:PRIVATE_KEY]');
      acc.record('private_key', '[REDACTED:PRIVATE_KEY]', 1);
      cursor = endIdx + endMarker.length;
      searchFrom = input.indexOf(PEM_BEGIN_MARKER, cursor);
      continue;
    }

    missingEndLabels.add(label);

    // Check for unclosed multi-line PEM armor continuation lines immediately following the header.
    let lineCursor = afterHeader;
    while (lineCursor < input.length && (input[lineCursor] === ' ' || input[lineCursor] === '\t')) {
      lineCursor += 1;
    }
    if (input[lineCursor] === '\r') {
      lineCursor += 1;
    }
    if (input[lineCursor] === '\n') {
      lineCursor += 1;
      let matchedContinuationEnd = -1;
      while (lineCursor < input.length) {
        const nextNl = input.indexOf('\n', lineCursor);
        const lineEnd = nextNl >= 0 ? nextNl : input.length;
        const rawLine =
          lineEnd > lineCursor && input[lineEnd - 1] === '\r'
            ? input.slice(lineCursor, lineEnd - 1)
            : input.slice(lineCursor, lineEnd);

        if (!PEM_CONTINUATION_LINE_REGEX.test(rawLine)) {
          break;
        }
        matchedContinuationEnd = lineEnd;
        if (nextNl < 0) {
          break;
        }
        lineCursor = nextNl + 1;
      }

      if (matchedContinuationEnd > afterHeader) {
        pieces.push(input.slice(cursor, searchFrom));
        pieces.push('[REDACTED:PRIVATE_KEY]');
        acc.record('private_key', '[REDACTED:PRIVATE_KEY]', 1);
        cursor = matchedContinuationEnd;
        searchFrom = input.indexOf(PEM_BEGIN_MARKER, cursor);
        continue;
      }
    }

    searchFrom = input.indexOf(PEM_BEGIN_MARKER, afterHeader);
  }

  if (cursor === 0) {
    return input;
  }
  pieces.push(input.slice(cursor));
  return pieces.join('');
}

function redactCookieHeadersLinear(input: string, acc: HitAccumulator): string {
  if (!/cookie/i.test(input)) {
    return input;
  }
  COOKIE_HEADER_LINE_REGEX.lastIndex = 0;
  return input.replace(COOKIE_HEADER_LINE_REGEX, (fullLine, headerPrefix: string, cookieBody: string) => {
    let changed = false;
    COOKIE_PAIR_REGEX.lastIndex = 0;
    const nextBody = cookieBody.replace(COOKIE_PAIR_REGEX, (pairFull, keyEq: string, val: string) => {
      if (isFullyRedactedPlaceholder(val)) {
        return pairFull;
      }
      changed = true;
      acc.record('cookie_secret', '[REDACTED:COOKIE_SECRET]', 1);
      return `${keyEq}[REDACTED:COOKIE_SECRET]`;
    });
    return changed ? `${headerPrefix}${nextBody}` : fullLine;
  });
}

function parseQuotedSegment(
  rhs: string,
  quoteChar: '"' | "'",
): { innerValue: string; suffixAfterQuote: string } | undefined {
  let i = 1;
  while (i < rhs.length) {
    const ch = rhs[i]!;
    if (quoteChar === '"' && ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quoteChar) {
      return {
        innerValue: rhs.slice(1, i),
        suffixAfterQuote: rhs.slice(i + 1),
      };
    }
    i += 1;
  }
  return undefined;
}

function splitUnquotedValueAndComment(rhs: string): { value: string; trailing: string } {
  let commentStart = -1;
  for (let i = 1; i < rhs.length; i += 1) {
    if (rhs[i] === '#' && (rhs[i - 1] === ' ' || rhs[i - 1] === '\t')) {
      let wsStart = i - 1;
      while (wsStart > 0 && (rhs[wsStart - 1] === ' ' || rhs[wsStart - 1] === '\t')) {
        wsStart -= 1;
      }
      commentStart = wsStart;
      break;
    }
  }

  const rawHead = commentStart >= 0 ? rhs.slice(0, commentStart) : rhs;
  const commentPart = commentStart >= 0 ? rhs.slice(commentStart) : '';
  const trimmedVal = rawHead.trimEnd();
  const extraWs = rawHead.slice(trimmedVal.length);
  return {
    value: trimmedVal,
    trailing: `${extraWs}${commentPart}`,
  };
}

function redactSingleEnvOrYamlLine(line: string, acc: HitAccumulator): string {
  if (line.length < 4) {
    return line;
  }

  const envMatch = ENV_PREFIX_REGEX.exec(line);
  if (envMatch?.[1] && envMatch[2]) {
    const assignPrefix = envMatch[1];
    const keyName = envMatch[2];
    if (!isSensitiveFieldName(keyName)) {
      return line;
    }

    const rhs = line.slice(assignPrefix.length);
    if (!rhs) {
      return line;
    }

    const firstChar = rhs[0];
    if (firstChar === '"' || firstChar === "'") {
      const parsedQuote = parseQuotedSegment(rhs, firstChar);
      if (!parsedQuote) {
        return line;
      }
      if (isLikelyNonSecretValue(parsedQuote.innerValue, { explicitSensitiveField: true })) {
        return line;
      }
      acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
      return `${assignPrefix}${firstChar}[REDACTED:ENV_SECRET]${firstChar}${parsedQuote.suffixAfterQuote}`;
    }

    const { value: rawUnquoted, trailing } = splitUnquotedValueAndComment(rhs);
    if (rawUnquoted.includes('"') || rawUnquoted.includes("'")) {
      return line;
    }
    const isEnvStyleUpperKey = /^[A-Z][A-Z0-9_]+$/.test(keyName);
    const hasLeadingIndentWithoutExport =
      /^[ \t]+/.test(assignPrefix) && !/^[ \t]*export[ \t]+/.test(assignPrefix);

    if (
      !isEnvStyleUpperKey &&
      (hasLeadingIndentWithoutExport || CODE_EXPRESSION_RHS_REGEX.test(rawUnquoted))
    ) {
      return line;
    }
    if (isLikelyNonSecretValue(rawUnquoted, { explicitSensitiveField: isEnvStyleUpperKey })) {
      return line;
    }

    acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
    return `${assignPrefix}[REDACTED:ENV_SECRET]${trailing}`;
  }

  const yamlMatch = YAML_PREFIX_REGEX.exec(line);
  if (yamlMatch?.[1] && yamlMatch[2]) {
    const keyPrefix = yamlMatch[1];
    const keyName = yamlMatch[2];
    if (!isSensitiveFieldName(keyName)) {
      return line;
    }

    const rhs = line.slice(keyPrefix.length);
    if (!rhs) {
      return line;
    }

    const firstChar = rhs[0];
    if (firstChar === '"' || firstChar === "'") {
      const parsedQuote = parseQuotedSegment(rhs, firstChar);
      if (!parsedQuote) {
        return line;
      }
      if (isLikelyNonSecretValue(parsedQuote.innerValue, { explicitSensitiveField: true })) {
        return line;
      }
      acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
      return `${keyPrefix}${firstChar}[REDACTED:ENV_SECRET]${firstChar}${parsedQuote.suffixAfterQuote}`;
    }

    if (firstChar === '{' || firstChar === '[') {
      return line;
    }

    const { value: rawUnquoted, trailing } = splitUnquotedValueAndComment(rhs);
    if (
      rawUnquoted.includes('"') ||
      rawUnquoted.includes("'") ||
      CODE_EXPRESSION_RHS_REGEX.test(rawUnquoted) ||
      isLikelyNonSecretValue(rawUnquoted, { explicitSensitiveField: true })
    ) {
      return line;
    }

    acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
    return `${keyPrefix}[REDACTED:ENV_SECRET]${trailing}`;
  }

  return line;
}

function redactEnvAndYamlLinesLinear(input: string, acc: HitAccumulator): string {
  if (!input.includes('=') && !input.includes(':')) {
    return input;
  }
  const parts = input.split(LINE_DELIMITER_SPLIT_REGEX);
  let changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    const original = parts[i]!;
    const redacted = redactSingleEnvOrYamlLine(original, acc);
    if (redacted !== original) {
      parts[i] = redacted;
      changed = true;
    }
  }
  return changed ? parts.join('') : input;
}

export class SecretRedactor {
  private readonly customRules: readonly PatternRule[];

  public constructor(options: SecretRedactorOptions = {}) {
    this.customRules = compileCustomRedactionPatterns(
      options.customPatterns,
      options.onPatternWarning,
    );
  }

  public redactString(input: string): RedactionResult<string> {
    if (typeof input !== 'string') {
      return { value: '', hits: [], totalRedactions: 0 };
    }
    const acc = new HitAccumulator();
    const value = this.redactStringWithJsonUnwrap(input, acc, 0);
    return {
      value,
      hits: acc.toArray(),
      totalRedactions: acc.total,
    };
  }

  public redactCommandArgs(args: readonly string[]): string[] {
    if (!Array.isArray(args) || args.length === 0) {
      return [];
    }

    const result: string[] = [];

    for (let i = 0; i < args.length; i += 1) {
      const rawArg = typeof args[i] === 'string' ? args[i]! : String(args[i] ?? '');

      if ((rawArg === '-e' || rawArg === '--env') && typeof args[i + 1] === 'string') {
        result.push(rawArg);
        const nextArg = args[i + 1]!;
        const envKv = ENV_KV_ARG_REGEX.exec(nextArg);
        if (envKv?.[1] && envKv[2] !== undefined && isSensitiveFieldName(envKv[1])) {
          const direct = this.redactString(envKv[2]);
          const maskedVal =
            direct.totalRedactions > 0
              ? direct.value
              : isLikelyNonSecretValue(envKv[2], { explicitSensitiveField: true })
                ? envKv[2]
                : '[REDACTED:ENV_SECRET]';
          result.push(`${envKv[1]}=${maskedVal}`);
        } else {
          result.push(this.redactString(nextArg).value);
        }
        i += 1;
        continue;
      }

      const inlineOpt = CLI_INLINE_OPT_REGEX.exec(rawArg);
      if (inlineOpt?.[1] && inlineOpt[2] && inlineOpt[3] !== undefined) {
        const flagWithDashes = inlineOpt[1];
        const flagKey = inlineOpt[2];
        const rawVal = inlineOpt[3];
        if (isSensitiveFieldName(flagKey)) {
          const direct = this.redactString(rawVal);
          const maskedVal =
            direct.totalRedactions > 0
              ? direct.value
              : isLikelyNonSecretValue(rawVal, { explicitSensitiveField: true })
                ? rawVal
                : '[REDACTED:ENV_SECRET]';
          result.push(`${flagWithDashes}=${maskedVal}`);
          continue;
        }
      }

      const splitOpt = CLI_SPLIT_OPT_REGEX.exec(rawArg);
      if (
        splitOpt?.[1] &&
        isSensitiveFieldName(splitOpt[1]) &&
        typeof args[i + 1] === 'string' &&
        !args[i + 1]!.startsWith('-')
      ) {
        result.push(rawArg);
        const nextVal = args[i + 1]!;
        const direct = this.redactString(nextVal);
        const maskedVal =
          direct.totalRedactions > 0
            ? direct.value
            : isLikelyNonSecretValue(nextVal, { explicitSensitiveField: true })
              ? nextVal
              : '[REDACTED:ENV_SECRET]';
        result.push(maskedVal);
        i += 1;
        continue;
      }

      result.push(this.redactString(rawArg).value);
    }

    return result;
  }

  public redactValue<T>(input: T): RedactionResult<T> {
    const acc = new HitAccumulator();
    const seen = new WeakSet<object>();
    const value = this.walkValue(input, acc, seen, 0, undefined, 0) as T;
    return {
      value,
      hits: acc.toArray(),
      totalRedactions: acc.total,
    };
  }

  private redactStringWithJsonUnwrap(
    input: string,
    acc: HitAccumulator,
    jsonUnwrapDepth: number,
  ): string {
    if (jsonUnwrapDepth < MAX_JSON_STRING_UNWRAP_DEPTH && input.length >= 10) {
      const trimmed = input.trim();
      const looksJsonContainer =
        (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']'));

      if (looksJsonContainer) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed !== null && typeof parsed === 'object') {
            const seen = new WeakSet<object>();
            const redactedParsed = this.walkValue(
              parsed,
              acc,
              seen,
              0,
              undefined,
              jsonUnwrapDepth + 1,
            );
            return redactedParsed !== parsed ? JSON.stringify(redactedParsed) : input;
          }
        } catch {
          // Fall through to direct string scanning
        }
      }
    }

    return this.redactStringInternal(input, acc);
  }

  private walkValue(
    current: unknown,
    acc: HitAccumulator,
    seen: WeakSet<object>,
    depth: number,
    parentKey: string | undefined,
    jsonUnwrapDepth: number,
  ): unknown {
    if (typeof current === 'string') {
      const afterPatterns = this.redactStringWithJsonUnwrap(current, acc, jsonUnwrapDepth);

      if (parentKey && isSensitiveFieldName(parentKey)) {
        const snakeParent = toSnakeCaseIdentifier(parentKey);
        if (AUTH_HEADER_FIELD_NAMES.has(snakeParent)) {
          const schemeMatch = AUTH_VALUE_ONLY_REGEX.exec(afterPatterns.trim());
          if (schemeMatch) {
            const prefix = schemeMatch[1]!;
            const cred = schemeMatch[2]!;
            if (!isFullyRedactedPlaceholder(cred)) {
              const { ruleId, placeholder } = classifyAuthScheme(prefix);
              acc.record(ruleId, placeholder, 1);
              return `${prefix}${placeholder}`;
            }
            return afterPatterns;
          }
        }

        if (!isLikelyNonSecretValue(afterPatterns, { explicitSensitiveField: true })) {
          acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
          return '[REDACTED:ENV_SECRET]';
        }
      }

      return afterPatterns;
    }

    if (
      (typeof current === 'number' || typeof current === 'bigint') &&
      Number.isFinite(Number(current)) &&
      parentKey &&
      isSensitiveFieldName(parentKey)
    ) {
      acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
      return '[REDACTED:ENV_SECRET]';
    }

    if (current === null || typeof current !== 'object') {
      return current;
    }

    if (seen.has(current)) {
      return current;
    }

    if (depth >= MAX_OBJECT_DEPTH) {
      try {
        const serialized = JSON.stringify(current);
        const redactedSerialized = this.redactStringInternal(serialized, acc);
        return redactedSerialized === serialized ? current : JSON.parse(redactedSerialized);
      } catch {
        return '[REDACTED:DEEP_OBJECT]';
      }
    }

    seen.add(current);

    if (Array.isArray(current)) {
      let mutated = false;
      const copy = new Array<unknown>(current.length);
      for (let i = 0; i < current.length; i += 1) {
        const originalItem = current[i];
        const nextItem = this.walkValue(
          originalItem,
          acc,
          seen,
          depth + 1,
          parentKey,
          jsonUnwrapDepth,
        );
        copy[i] = nextItem;
        if (nextItem !== originalItem) {
          mutated = true;
        }
      }
      seen.delete(current);
      return mutated ? copy : current;
    }

    const record = current as Record<string, unknown>;
    let mutated = false;
    const nextRecord: Record<string, unknown> = {};

    for (const key of Object.keys(record)) {
      let redactedKey = this.redactStringInternal(key, acc);
      if (redactedKey !== key && Object.hasOwn(nextRecord, redactedKey)) {
        let collisionIndex = 2;
        while (Object.hasOwn(nextRecord, `${redactedKey}_${collisionIndex}`)) {
          collisionIndex += 1;
        }
        redactedKey = `${redactedKey}_${collisionIndex}`;
      }
      const originalVal = record[key];
      const nextVal = this.walkValue(originalVal, acc, seen, depth + 1, key, jsonUnwrapDepth);
      defineOwnPropertySafe(nextRecord, redactedKey, nextVal);
      if (nextVal !== originalVal || redactedKey !== key) {
        mutated = true;
      }
    }

    seen.delete(current);
    return mutated ? nextRecord : current;
  }

  private redactStringInternal(input: string, acc: HitAccumulator): string {
    if (!input) {
      return input;
    }

    let current = input;

    if (current.length >= 8) {
      current = redactPemBlocksLinear(current, acc);

      for (const rule of BUILTIN_DIRECT_RULES) {
        rule.regex.lastIndex = 0;
        current = current.replace(rule.regex, (matched) => {
          if (isFullyRedactedPlaceholder(matched)) {
            return matched;
          }
          acc.record(rule.ruleId, rule.placeholder, 1);
          return rule.placeholder;
        });
      }

      AUTH_SCHEME_HEADER_REGEX.lastIndex = 0;
      current = current.replace(AUTH_SCHEME_HEADER_REGEX, (full, prefix: string, token: string) => {
        if (isFullyRedactedPlaceholder(token)) {
          return full;
        }
        const { ruleId, placeholder } = classifyAuthScheme(prefix);
        acc.record(ruleId, placeholder, 1);
        return `${prefix}${placeholder}`;
      });

      current = redactCookieHeadersLinear(current, acc);

      URL_QUERY_SECRET_REGEX.lastIndex = 0;
      current = current.replace(URL_QUERY_SECRET_REGEX, (full, prefix: string, val: string) => {
        if (isLikelyNonSecretValue(val, { explicitSensitiveField: true })) {
          return full;
        }
        acc.record('query_secret', '[REDACTED:QUERY_SECRET]', 1);
        return `${prefix}[REDACTED:QUERY_SECRET]`;
      });
    }

    for (const custom of this.customRules) {
      custom.regex.lastIndex = 0;
      current = current.replace(custom.regex, (matched) => {
        if (!matched || isFullyRedactedPlaceholder(matched)) {
          return matched;
        }
        acc.record(custom.ruleId, custom.placeholder, 1);
        return custom.placeholder;
      });
    }

    CLI_ENV_FLAG_REGEX.lastIndex = 0;
    current = current.replace(
      CLI_ENV_FLAG_REGEX,
      (
        full,
        prefix: string,
        keyName: string,
        dqVal: string | undefined,
        sqVal: string | undefined,
        uqVal: string | undefined,
      ) => {
        if (!isSensitiveFieldName(keyName)) {
          return full;
        }
        const raw = dqVal ?? sqVal ?? uqVal ?? '';
        if (isLikelyNonSecretValue(raw, { explicitSensitiveField: true })) {
          return full;
        }
        acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
        const quote = dqVal !== undefined ? '"' : sqVal !== undefined ? "'" : '';
        return `${prefix}${quote}[REDACTED:ENV_SECRET]${quote}`;
      },
    );

    current = redactEnvAndYamlLinesLinear(current, acc);

    JSON_UNESCAPED_KV_REGEX.lastIndex = 0;
    current = current.replace(
      JSON_UNESCAPED_KV_REGEX,
      (full, prefix: string, keyName: string, rawVal: string, suffix: string) => {
        if (
          !isSensitiveFieldName(keyName) ||
          isLikelyNonSecretValue(rawVal, { explicitSensitiveField: true })
        ) {
          return full;
        }
        acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
        return `${prefix}[REDACTED:ENV_SECRET]${suffix}`;
      },
    );

    JSON_UNESCAPED_NUMERIC_KV_REGEX.lastIndex = 0;
    current = current.replace(
      JSON_UNESCAPED_NUMERIC_KV_REGEX,
      (full, prefix: string, keyName: string) => {
        if (!isSensitiveFieldName(keyName)) {
          return full;
        }
        acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
        return `${prefix}"[REDACTED:ENV_SECRET]"`;
      },
    );

    JSON_ESCAPED_KV_REGEX.lastIndex = 0;
    current = current.replace(
      JSON_ESCAPED_KV_REGEX,
      (full, prefix: string, keyName: string, rawVal: string, suffix: string) => {
        if (
          !isSensitiveFieldName(keyName) ||
          isLikelyNonSecretValue(rawVal, { explicitSensitiveField: true })
        ) {
          return full;
        }
        acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
        return `${prefix}[REDACTED:ENV_SECRET]${suffix}`;
      },
    );

    return current;
  }
}
