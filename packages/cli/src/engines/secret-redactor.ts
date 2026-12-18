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

// Match tokens at start of string, after non-identifier delimiters, or after literal \n/\r/\t escapes.
const BUILTIN_DIRECT_RULES: readonly PatternRule[] = [
  {
    ruleId: 'private_key',
    placeholder: '[REDACTED:PRIVATE_KEY]',
    regex:
      /-----BEGIN (?:PGP PRIVATE KEY BLOCK|(?:[A-Z0-9]+ )*PRIVATE KEY)-----(?:[\s\S]{1,131072}?-----END (?:PGP PRIVATE KEY BLOCK|(?:[A-Z0-9]+ )*PRIVATE KEY)-----|(?:[ \t]*\r?\n(?:[A-Za-z0-9+/=]{16,128}|[A-Za-z-]+:[ \t][^\r\n]+))+)/g,
  },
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
    regex: /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_-]))sk-ant-[A-Za-z0-9_-]{20,256}\b/g,
  },
  {
    ruleId: 'stripe_key',
    placeholder: '[REDACTED:STRIPE_KEY]',
    regex:
      /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_-]))(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,256}|whsec_[A-Za-z0-9]{24,256})\b/g,
  },
  {
    ruleId: 'openai_key',
    placeholder: '[REDACTED:OPENAI_KEY]',
    regex:
      /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_-]))(?:sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,256}|sk-[A-Za-z0-9]{12,64}T3BlbkFJ[A-Za-z0-9]{12,64}|sk-(?!ant-)[A-Za-z0-9]{32,256})\b/g,
  },
  {
    ruleId: 'github_token',
    placeholder: '[REDACTED:GITHUB_TOKEN]',
    regex:
      /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_-]))(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,255}|github_pat_[A-Za-z0-9]{16,64}_[A-Za-z0-9]{30,255})\b/g,
  },
  {
    ruleId: 'gitlab_token',
    placeholder: '[REDACTED:GITLAB_TOKEN]',
    regex: /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_-]))glpat-[A-Za-z0-9_-]{20,128}\b/g,
  },
  {
    ruleId: 'npm_token',
    placeholder: '[REDACTED:NPM_TOKEN]',
    regex: /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_-]))npm_[A-Za-z0-9]{36}\b/g,
  },
  {
    ruleId: 'hf_token',
    placeholder: '[REDACTED:HF_TOKEN]',
    regex: /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_-]))hf_[A-Za-z0-9]{30,128}\b/g,
  },
  {
    ruleId: 'aws_key',
    placeholder: '[REDACTED:AWS_KEY]',
    regex: /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_-]))(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
  },
  {
    ruleId: 'google_api_key',
    placeholder: '[REDACTED:GOOGLE_API_KEY]',
    regex: /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_-]))AIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    ruleId: 'slack_token',
    placeholder: '[REDACTED:SLACK_TOKEN]',
    regex:
      /(?:(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_-]))xox(?:b|p|a|r|s|e)-(?:[0-9]+-)+[0-9A-Za-z-]{16,256}\b|https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{16,})/g,
  },
  {
    ruleId: 'jwt',
    placeholder: '[REDACTED:JWT]',
    regex:
      /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_-]))eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
];

const AUTH_SCHEME_HEADER_REGEX =
  /((?:^|(?<=\\[nrt])|["'\s,;])(?:Authorization|X-Auth-Token|Proxy-Authorization)\\?"?\s*[:=]\s*\\?"?(?:Bearer|Basic|Token|ApiKey)\s+)([A-Za-z0-9._~+/=-]{8,})/gi;

const AUTH_VALUE_ONLY_REGEX = /^((?:Bearer|Basic|Token|ApiKey)\s+)([A-Za-z0-9._~+/=-]{8,})$/i;

const COOKIE_SECRET_REGEX =
  /(\b(?:Set-Cookie|Cookie)\s*:\s*[^\r\n]*?\b(?:session|session_id|sessionid|sid|jwt|auth_token|access_token|refresh_token|csrf_token)=)([^;\s"',\\]+)/gi;

const URL_QUERY_SECRET_REGEX =
  /([?&](?:api_key|apikey|access_token|auth_token|client_secret|password|passwd|pwd|secret|token|private_key)=)([^\s"'`<>&#\\]+)/gi;

const CLI_ENV_FLAG_REGEX =
  /((?:^|[\s])(?:-e|--env)[ \t]+([A-Za-z_][A-Za-z0-9_]{1,127})=)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'\r\n]+))/g;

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

const NON_SECRET_ID_KEY_REGEX = /(?:^|_)(?:user|account|org|project|session|request|trace|span|client|key|token)_id$/i;

const ENV_LINE_REGEX =
  /(^|\r?\n|\\r\\n|\\n)([ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]{1,127})[ \t]*=[ \t]*)(?:"((?:(?!\\r\\n|\\n)[^"\\\r\n]|\\[^rn])*)"|'((?:(?!\\r\\n|\\n)[^'\r\n])*)'|((?:(?!\\r\\n|\\n|[ \t]+#)[^\r\n"'])+))/g;

const YAML_LINE_REGEX =
  /(^|\r?\n|\\r\\n|\\n)([ \t]*(?:-[ \t]+)?([A-Za-z_][A-Za-z0-9_-]{1,127})[ \t]*:[ \t]+)(?:"((?:(?!\\r\\n|\\n)[^"\\\r\n]|\\[^rn])*)"|'((?:(?!\\r\\n|\\n)[^'\r\n])*)'|((?:(?!\\r\\n|\\n|[ \t]+#)[^\r\n"'{\[\s])(?:(?!\\r\\n|\\n|[ \t]+#)[^\r\n"'])*))/g;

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
  if (NON_SECRET_KEY_SUFFIX_REGEX.test(snake) || NON_SECRET_ID_KEY_REGEX.test(snake)) {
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
  if (/^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/.test(trimmed)) {
    return true;
  }
  if (/^<[^<>]+>$/.test(trimmed) || /^your[_-].*[_-]here$/i.test(trimmed)) {
    return true;
  }
  return false;
}

function sanitizeCustomLabel(label: string, fallbackId: string): string {
  const raw = (label.trim() || fallbackId.trim() || 'CUSTOM')
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return raw || 'CUSTOM';
}

export function compileCustomRedactionPatterns(
  patterns: readonly CustomRedactionPattern[] | undefined,
  onWarning?: (warning: string) => void,
): PatternRule[] {
  if (!patterns || patterns.length === 0) {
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

export class SecretRedactor {
  private readonly customRules: readonly PatternRule[];

  public constructor(options: SecretRedactorOptions = {}) {
    this.customRules = compileCustomRedactionPatterns(
      options.customPatterns,
      options.onPatternWarning,
    );
  }

  public redactString(input: string): RedactionResult<string> {
    const acc = new HitAccumulator();
    const value = this.redactStringWithJsonUnwrap(input, acc, 0);
    return {
      value,
      hits: acc.toArray(),
      totalRedactions: acc.total,
    };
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

      COOKIE_SECRET_REGEX.lastIndex = 0;
      current = current.replace(COOKIE_SECRET_REGEX, (full, prefix: string, val: string) => {
        if (isFullyRedactedPlaceholder(val)) {
          return full;
        }
        acc.record('cookie_secret', '[REDACTED:COOKIE_SECRET]', 1);
        return `${prefix}[REDACTED:COOKIE_SECRET]`;
      });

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

    ENV_LINE_REGEX.lastIndex = 0;
    current = current.replace(
      ENV_LINE_REGEX,
      (
        full,
        lineBreak: string,
        assignPrefix: string,
        keyName: string,
        doubleQuotedVal: string | undefined,
        singleQuotedVal: string | undefined,
        unquotedVal: string | undefined,
      ) => {
        if (!isSensitiveFieldName(keyName)) {
          return full;
        }

        if (doubleQuotedVal !== undefined) {
          if (isLikelyNonSecretValue(doubleQuotedVal, { explicitSensitiveField: true })) {
            return full;
          }
          acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
          return `${lineBreak}${assignPrefix}"[REDACTED:ENV_SECRET]"`;
        }

        if (singleQuotedVal !== undefined) {
          if (isLikelyNonSecretValue(singleQuotedVal, { explicitSensitiveField: true })) {
            return full;
          }
          acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
          return `${lineBreak}${assignPrefix}'[REDACTED:ENV_SECRET]'`;
        }

        const rawUnquoted = (unquotedVal ?? '').trimEnd();
        const trailingWs = (unquotedVal ?? '').slice(rawUnquoted.length);
        const isEnvStyleUpperKey = /^[A-Z][A-Z0-9_]+$/.test(keyName);
        const hasLeadingIndentWithoutExport =
          /^[ \t]+/.test(assignPrefix) && !/^[ \t]*export[ \t]+/.test(assignPrefix);

        if (
          !isEnvStyleUpperKey &&
          (hasLeadingIndentWithoutExport || CODE_EXPRESSION_RHS_REGEX.test(rawUnquoted))
        ) {
          return full;
        }

        if (isLikelyNonSecretValue(rawUnquoted, { explicitSensitiveField: isEnvStyleUpperKey })) {
          return full;
        }

        acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
        return `${lineBreak}${assignPrefix}[REDACTED:ENV_SECRET]${trailingWs}`;
      },
    );

    YAML_LINE_REGEX.lastIndex = 0;
    current = current.replace(
      YAML_LINE_REGEX,
      (
        full,
        lineBreak: string,
        keyPrefix: string,
        keyName: string,
        dqVal: string | undefined,
        sqVal: string | undefined,
        uqVal: string | undefined,
      ) => {
        if (!isSensitiveFieldName(keyName)) {
          return full;
        }
        if (dqVal !== undefined) {
          if (isLikelyNonSecretValue(dqVal, { explicitSensitiveField: true })) {
            return full;
          }
          acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
          return `${lineBreak}${keyPrefix}"[REDACTED:ENV_SECRET]"`;
        }
        if (sqVal !== undefined) {
          if (isLikelyNonSecretValue(sqVal, { explicitSensitiveField: true })) {
            return full;
          }
          acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
          return `${lineBreak}${keyPrefix}'[REDACTED:ENV_SECRET]'`;
        }
        const rawUnquoted = (uqVal ?? '').trimEnd();
        const trailingWs = (uqVal ?? '').slice(rawUnquoted.length);
        if (
          CODE_EXPRESSION_RHS_REGEX.test(rawUnquoted) ||
          isLikelyNonSecretValue(rawUnquoted, { explicitSensitiveField: true })
        ) {
          return full;
        }
        acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
        return `${lineBreak}${keyPrefix}[REDACTED:ENV_SECRET]${trailingWs}`;
      },
    );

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
