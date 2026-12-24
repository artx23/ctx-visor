import type { CustomRedactionPattern, RedactionHit } from '../shared/protocol.js';
import { compileSafeUserRegex, DEFAULT_MAX_REGEX_LENGTH } from './regex-safety.js';
import {
  extendValueToLineEnd,
  OpenQuoteTracker,
  readQuotedArgumentValue,
  readShellValue,
  type QuoteToken,
  type ShellValue,
  type ValueSyntax,
} from './shell-word-scanner.js';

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
const MAX_KEY_LENGTH = 128;

const PEM_BEGIN_MARKER = '-----BEGIN ';
const PEM_HEADER_REGEX = /^-----BEGIN (PGP PRIVATE KEY BLOCK|(?:[A-Z0-9]+ )*PRIVATE KEY)-----/;
const PEM_END_REGEX = /-----END ([A-Z0-9 ]{1,96})(?=-----)/g;
const PEM_BASE64_LINE_REGEX = /^[A-Za-z0-9+/=]{16,128}$/;
const PEM_CONTINUATION_LINE_REGEX =
  /^(?:[A-Za-z0-9+/=]{16,128}|[A-Za-z0-9-]+:[ \t][^\r\n]+)$/;

// The rest of a URL whose credentials are masked. It ends before shell operators and a closing `)`, so
// that a following command or Markdown stays visible. Values can be megabytes long, so patterns here
// must not repeat a group per character: that exhausts the regex stack, while a lazy class does not.
const URL_TAIL = String.raw`[^\s"'\`<>\\]*?(?=$|[\s"'\`<>\\|]|(?<!&amp);|&&|\$\(|\)(?![A-Za-z0-9]))`;

// Match tokens at start of string, after non-identifier delimiters, or after literal \n/\r/\t escapes.
const BUILTIN_DIRECT_RULES: readonly PatternRule[] = [
  {
    ruleId: 'db_uri',
    placeholder: '[REDACTED:DB_URI]',
    regex: new RegExp(
      String.raw`(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_.-]))(?:postgres(?:ql)?(?:\+[a-z0-9_]+)?|mysql2?|mariadb|mongodb(?:\+srv)?|redis(?:s)?|amqp(?:s)?|mssql|sqlserver|cockroach(?:db)?|clickhouse|neo4j(?:\+s)?):\/\/(?:[^\s"'\`<>/:@\\?#]*:[^\s"'\`<>/\\@?#]+@(?=[^\s"'\`<>\\])${URL_TAIL}|[^\s"'\`<>/\\?#]{1,256}(?:\/[^\s"'\`<>\\?#]{0,512})?\?(?:[^\s"'\`<>\\#]{0,1024}&)?(?:password|passwd|pwd|secret|token|api_key|apikey|access_token)=(?=[^\s"'\`<>&#\\])${URL_TAIL})`,
      'gi',
    ),
  },
  {
    ruleId: 'url_credentials',
    placeholder: '[REDACTED:URL_CREDENTIALS]',
    regex: new RegExp(
      String.raw`(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_.-]))[a-z][a-z0-9+.-]{1,31}:\/\/[^\s"'\`<>/:@\\?#]+:[^\s"'\`<>/\\@?#]+@(?=[^\s"'\`<>\\])${URL_TAIL}`,
      'gi',
    ),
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
    // Often stored as `page_token`, which is also the name of a paging cursor. YouTube cursors start with
    // `EAAa`. After `+` or `/` it is the middle of base64 data.
    ruleId: 'facebook_token',
    placeholder: '[REDACTED:FACEBOOK_TOKEN]',
    regex: /(?:^|(?<=\\[nrt])|(?<=[^A-Za-z0-9_+/]))EAA(?!a)[A-Za-z0-9]{100,1024}\b/g,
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
  /((?:^|(?<=\\[nrt])|["'\s,;{])(?:Authorization|X-Auth-Token|Proxy-Authorization)\\?["']?\s*[:=]\s*\\?["'`]?(?:Bearer|Basic|Token|ApiKey)\s+)([A-Za-z0-9._~+/=-]{8}[A-Za-z0-9._~+/=-]*)/gi;

const AUTH_VALUE_ONLY_REGEX = /^((?:Bearer|Basic|Token|ApiKey)\s+)([A-Za-z0-9._~+/=-]{8}[A-Za-z0-9._~+/=-]*)$/i;

const COOKIE_HEADER_LINE_REGEX = /\b((?:Set-Cookie|Cookie)[ \t]*:[ \t]*)([^\r\n\\]+)/gi;
const COOKIE_PAIR_REGEX =
  /\b((?:session|session_id|sessionid|sid|jwt|auth_token|access_token|refresh_token|csrf_token)=)([^;\s"',\\]+)/gi;

const URL_QUERY_SECRET_REGEX =
  /([?&](?:api_key|apikey|access_token|auth_token|client_secret|password|passwd|pwd|secret|token|private_key)=)((?![|;)])[^\s"'`<>&#\\]+?)(?=$|[\s"'`<>&#\\|;]|\$\(|\)(?![A-Za-z0-9]))/gi;

const CLI_INLINE_OPT_REGEX = /^(-{1,2}([A-Za-z][A-Za-z0-9_.-]{1,127}))=(.*)$/s;
const CLI_SPLIT_OPT_REGEX = /^--([A-Za-z][A-Za-z0-9_.-]{2,127})$/;
const ENV_KV_ARG_REGEX = /^([A-Za-z_][A-Za-z0-9_]{1,127})=(.*)$/s;

const LINE_DELIMITER_SPLIT_REGEX = /(\r?\n|\\r\\n|\\n)/;
const ENV_PREFIX_REGEX = /^([ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]{1,127})[ \t]*=[ \t]*)/;
const YAML_PREFIX_REGEX = /^([ \t]*(?:-[ \t]+)?([A-Za-z_][A-Za-z0-9_-]{1,127})[ \t]*:[ \t]+)/;

// Added or removed line of a diff. A removed line needs an unambiguous key, since `-name=` is also a flag.
const DIFF_MARKER_REGEX =
  /^(?:\+{1,2}|-(?=[ \t]*(?:export[ \t]+)?(?:[A-Z][A-Z0-9_]*=|[A-Za-z_][A-Za-z0-9_]*[ \t]+=)|[A-Za-z_][A-Za-z0-9_-]*:[ \t]))/;

// `KEY=`, `--flag=` or `--flag ` at the start of a shell word: after whitespace, a shell separator
// (a single `&` is a URL parameter, `&amp;` an HTML entity), an opening quote, a literal
// \n/\r/\t escape, a diff marker, or another flag as in `--env=KEY=`.
const INLINE_ASSIGNMENT_REGEX =
  /(?<=^|[\s|("'`]|&&|(?<!&[A-Za-z0-9#]{2,8});|\\[nrt]|(?:^|\n|\\n)\+{1,2}|(?:^|\s)--[A-Za-z][A-Za-z0-9-]{0,63}=)(?:(-{0,2})([A-Za-z_][A-Za-z0-9_.-]{1,127})=|--([A-Za-z][A-Za-z0-9_.-]{2,127})[ \t]+)/g;

// `key = value` or `key: value` at the start of a line.
const LINE_ASSIGNMENT_REGEX =
  /(?:^|\n|\\n)(?:\+{1,2}|-)?[ \t]*(?:-[ \t]+)?(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_.-]{1,127})([ \t]*=[ \t]*|[ \t]*:[ \t]+)/g;

// `{ KEY = "value", "KEY" = "value" }`: a TOML inline table, such as `env` in a Codex config.
// A comma counts only after a finished value, unlike in `user, password = "a", "b"`.
const INLINE_TABLE_REGEX =
  /(?:\{|(?<=["'\]}\d]|true|false),)[ \t]*["']?([A-Za-z_][A-Za-z0-9_.-]{1,127})["']?[ \t]*=[ \t]*(?=["'])/g;

// `"--flag", ` before another quoted string: an argument array in TOML, JSON fragments or code.
const QUOTED_FLAG_REGEX =
  /(\\?["'])--([A-Za-z][A-Za-z0-9_.-]{2,127})\1(?:\s*,\s*|[ \t]+)(?=\\?["'])/g;

const SHORT_FLAG_DECLARATION_REGEX = /\(\s*["']-[A-Za-z0-9]["']\s*,$/;

// No literal value to mask: empty, `==`, `=>`, command substitution, `${VAR}`, template, `<placeholder>`,
// or already masked. Text glued to a template or to a mask is a literal value.
const INLINE_NO_VALUE_REGEX =
  /$|[\s=>`]|\$[({]|\{\{(?![^\s{}]{1,64}\}\}[A-Za-z0-9])|(?:<[A-Za-z][^<>\r\n]{0,64}>|(?:(?:[Bb]earer|[Bb]asic|[Tt]oken|[Aa]pi[Kk]ey)[ \t]+)?\[REDACTED:[A-Z0-9_]{1,64}\])(?=[,.]?(?:$|[\s;&|)\]}"'`\\]))/y;

const SHELL_VARIABLE_REGEX = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\d)$/;
const TEMPLATE_VARIABLE_REGEX =
  /^(?:\{[A-Za-z_][A-Za-z0-9_.]*\}|%\([A-Za-z_][A-Za-z0-9_]*\)s?|%[A-Za-z_][A-Za-z0-9_]*%|%[sdqrv])$/;

// `PASS=11` and `tokens=512` are test and usage counters.
const COUNTER_KEY_REGEX = /^(?:pass|tokens)$/i;
const COUNTER_VALUE_REGEX = /^[\d.,/%]+$/;
// "Pass" as a verb: `--pass-arg=x`, `--pass-through`.
const PASS_VERB_FLAG_REGEX = /^pass[-_](?!phrase|word|code|key)/i;

const METAVARIABLE_REGEX = /^[A-Z][A-Z0-9_]*$/;
const VALUELESS_FLAG_REGEX = /^(?:no|with|without|skip|show|hide|ask|prompt)[-_]|[-_](?:stdin|prompt|fd)$/i;
const FLAG_NON_VALUE_START_REGEX = /[-<>|&;()[\]{}#]/;
const PROSE_WORD_REGEX =
  /^(?:[^A-Za-z0-9]{1,2}|(?:[A-Z]?[a-z]+|[A-Z]+)(?:['’/-](?:[A-Z]?[a-z]+|[A-Z]+))*[.:?!]?)$/;
// What follows `--flag ` in documentation and help output rather than in a command.
const FLAG_DOC_WORD_REGEX =
  /^(?:[^A-Za-z0-9]{1,2}|(?:string|int|bool|file|path|text|value|name|key|token|secret|password|passphrase)(?:s|Array|Slice)?|options?|flags?|arguments?|parameters?|switch|settings?|and|or|is|are|was|to|for|if|when|in|instead|must|should|can|will|may|requires?|required|from|with|as|on|not|then|but|which|that|has|does|takes|used|unless|before|after|via|by|at|only|without|because|so|since|while)$/i;
const FLAG_DOC_LEAD_REGEX = /(?:^|[^A-Za-z-])(?:the|a|an|and|or|both|either|missing|this|that)\s+["'`]?$/i;

// `-e KEY=value` always sets a variable, whatever the key looks like.
const ENV_FLAG_BEFORE_KEY_REGEX = /(?:^|\s)(?:-e|--env)[ \t]+(?:\\?["'])?$/;
const CODE_DECLARATION_REGEX = /\b(?:const|let|var)\s+$/;
const INLINE_CODE_VALUE_REGEX =
  /^[{(]|^(?:await|new|return|function|import|require|process\.env|os\.getenv|os\.environ)(?![A-Za-z0-9_-])|^[A-Za-z_$][A-Za-z0-9_$.]*\[["'A-Za-z0-9_-]+\]|[A-Za-z0-9_.$]\(|=>/;
const CODE_REFERENCE_REGEX = /^[A-Za-z_$]+(?:\.[A-Za-z_$]+)*$/;
const SHORT_NUMBER_REGEX = /^\d{1,3}$/;
const CODE_RECEIVER_REGEX = /^(?:this|self)\./;
// Right-hand sides after `key = `: a list, a format string, `ENV["X"]`, or a Ruby `key?("x")` call.
const LINE_CODE_VALUE_REGEX =
  /^\[|^[bru]{0,2}f[bru]{0,2}["']|^[A-Za-z_$][A-Za-z0-9_$.]*\[["']|[A-Za-z0-9_][?!]\(/i;
const EMPTY_PREFIXED_STRING_REGEX = /^[bru]{1,2}(?:""|'')$/i;
const IDENTIFIER_PATH_REGEX = /^[@$]?[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;

// After an unmasked value, scanning resumes inside it to find nested assignments, unless the value is
// longer than this. The cap keeps the scan linear on adversarial nesting.
const MAX_INLINE_RESCAN_LENGTH = 256;
const MAX_CLASSIFIED_VALUE_LENGTH = 1024;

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
  /(?:_|^)(?:file|path|dir|directory|name|header|env|enabled|disabled|timeout|ttl|length|min|max|count|url|uri|host|port|user|username|type|mode|format|algorithm|alg|limit|budget|usage|quota|size|cost|price|per_token|(?:cost|price|time)_(?:per|to_first)_[a-z0-9_]+|ratelimit_(?:reset_tokens|(?:input_|output_)?tokens_reset))$/i;

const NON_SECRET_ID_KEY_REGEX =
  /(?:^|_)(?:user|account|org|project|session|request|trace|span|client|key|token)_id$/i;

// Strictly anchored plural LLM token-count metrics only, such as `cache_read_input_tokens`; singular
// `*_token` fields and lists such as `access_tokens` or `read_tokens` remain sensitive (a number in
// `read_tokens` is a count, see `isTokenCount`).
const NON_SECRET_PLURAL_TOKEN_METRIC_REGEX =
  /^(?:(?:max_new|min_new|max|min|num|total|count|input|output|prompt|completion|cached|cache_(?:read|write|creation)|ephemeral_\d+[mh]|reasoning|thinking|(?:accepted|rejected)_prediction|audio|image|text|tool_use|estimated|exact|schema|payload|payload_tokens|call|context|budget|active|saved)_)+tokens$/i;

// Protocol fields that link messages, pages or updates, such as MCP `progressToken`, Google
// `nextPageToken`, AWS `NextToken` and `LockToken`. The agent has to send them back unchanged.
const CURSOR_TOKEN_KEY_REGEX =
  /^(?:progress|work_done|partial_result|next(?:_forward|_backward)?|starting|lock|(?:next_|upload_)?sequence|\$?(?:skip|delta)|(?:(?:next|prev|previous|start|new_start)_)?(?:page|pagination|continuation|sync))_token$/;

const TOKENS_WORD_REGEX = /(?:^|_)tokens(?=_|$)/;
// Names of credentials that can consist of digits only.
const CREDENTIAL_TOKENS_REGEX =
  /(?:^|_)(?:(?:api|o?auth|access|refresh|session|bearer|client|login|reset|security)_tokens|recovery|backup|scratch|emergency|verification|confirmation|mfa|2fa|two_factor|[th]?otp|one_time|sms|pin|passcode)(?:_|$)/;
const TOKEN_COUNT_VALUE_REGEX =
  /^-?(?!0\d)(?:\d{1,12}|\d{1,3}(?:[,_]\d{3}){1,4})(?:\.\d{1,20})?(?:e[+-]?\d{1,3})?[kmb%]?$/i;
// A word of 8 or more characters that mixes letters and digits, unless it is an assignment.
const OPAQUE_WORD_REGEX =
  /(?:^|\s)(?![\w.-]{1,128}=[^=])(?=\S{8})(?=[^\s\d]*\d)(?=[^\sA-Za-z]*[A-Za-z])/;

const JSON_KEY_REGEX = /"([A-Za-z_][A-Za-z0-9_.-]{1,127})"\s*:\s*"/g;
const JSON_ESCAPED_KEY_REGEX = /\\"([A-Za-z_][A-Za-z0-9_.-]{1,127})\\"\s*:\s*\\"/g;

const JSON_UNESCAPED_NUMERIC_KV_REGEX =
  /("([A-Za-z_][A-Za-z0-9_.-]{1,127})"\s*:\s*)(-?\d+(?:\.\d+)?)(?=\s*[,}\]\r\n])/g;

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

/**
 * Not for upper-case names: an environment variable such as `PAGE_TOKEN` or `SYNC_TOKEN` is a credential.
 * Not for paths either: `facebook.page_token` is one too.
 */
function isCursorTokenKey(key: string): boolean {
  return (
    key.length <= MAX_KEY_LENGTH &&
    /[Tt]oken$/.test(key) &&
    CURSOR_TOKEN_KEY_REGEX.test(toSnakeCaseIdentifier(key))
  );
}

/**
 * Whether the pair counts LLM tokens, as `LLM_MAX_TOKENS=64000` and `tokens_used: 512` do. The value has
 * to be a number, since `BOT_TOKENS=...` lists credentials.
 */
function isTokenCount(key: string, value: string): boolean {
  if (!TOKEN_COUNT_VALUE_REGEX.test(value)) {
    return false;
  }
  const snake = toSnakeCaseIdentifier(key).replace(/\./g, '_');
  return (
    TOKENS_WORD_REGEX.test(snake) &&
    !CREDENTIAL_TOKENS_REGEX.test(snake) &&
    !SENSITIVE_KEY_CORE_REGEX.test(snake.replace(TOKENS_WORD_REGEX, ''))
  );
}

/**
 * `LLM_MAX_TOKENS=64000 npm start`, `Tokens: 1,234 in / 567 out`, `tokens_used: 512, cached: 64`. Later
 * rules check assignments in the rest of the line, but not a word that looks like a secret.
 */
function startsWithTokenCount(key: string, value: string): boolean {
  const first = /^\S*/.exec(value)![0];
  return (
    isTokenCount(key, first.replace(/[,;.]$/, '')) && !OPAQUE_WORD_REGEX.test(value.slice(first.length))
  );
}

/** Whether the last segment of `spring.datasource.password` or `auth.api.key` names a secret. */
function isSensitiveKeyPath(path: string): boolean {
  const lastDot = path.lastIndexOf('.');
  if (lastDot < 0) {
    return isSensitiveFieldName(path);
  }
  const last = path.slice(lastDot + 1);
  const parent = path.slice(path.lastIndexOf('.', lastDot - 1) + 1, lastDot);
  if (/^tokens$/i.test(last)) {
    // `usage.tokens` and `llm.input.tokens` are counters.
    return /^(?:api|auth|access|refresh|session|bearer|secret|client)$/i.test(parent);
  }
  return isTokenVariableName(/^keys?$/i.test(last) ? `${parent}_${last}` : last);
}

export function isSensitiveFieldName(key: string): boolean {
  const raw = key.trim();
  if (!raw || raw.length > MAX_KEY_LENGTH || isCursorTokenKey(raw)) {
    return false;
  }
  if (raw.includes('.')) {
    if (isSensitiveKeyPath(raw)) {
      return true;
    }
    if (/tokens$/i.test(raw)) {
      return false;
    }
    // Also keep fields such as `secret_key.prod`.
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

/** Also true for cursors, as in `list(token=next_token)`, where the value is a variable name. */
function isTokenVariableName(name: string): boolean {
  return isSensitiveFieldName(name) || isCursorTokenKey(name);
}

function isFullyRedactedPlaceholder(value: string): boolean {
  return FULLY_REDACTED_VALUE_REGEX.test(value.trim());
}

function isLikelyNonSecretValue(
  rawValue: string,
  options: { key: string; explicitSensitiveField?: boolean },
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
  if ((!options.explicitSensitiveField && /^\d+$/.test(trimmed)) || isTokenCount(options.key, trimmed)) {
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

/** Indexes the end markers in one pass, so that many headers do not each rescan the input. */
class PemEndIndex {
  private readonly byLabel = new Map<string, { ends: number[]; next: number }>();

  public constructor(input: string) {
    for (const match of input.matchAll(PEM_END_REGEX)) {
      const entry = this.byLabel.get(match[1]!);
      if (entry) {
        entry.ends.push(match.index);
      } else {
        this.byLabel.set(match[1]!, { ends: [match.index], next: 0 });
      }
    }
  }

  /** `from` must not decrease between calls. */
  public find(label: string, from: number): number {
    const entry = this.byLabel.get(label);
    if (!entry) {
      return -1;
    }
    while (entry.next < entry.ends.length && entry.ends[entry.next]! < from) {
      entry.next += 1;
    }
    return entry.ends[entry.next] ?? -1;
  }
}

function redactPemBlocksLinear(input: string, acc: HitAccumulator): string {
  let firstIdx = input.indexOf(PEM_BEGIN_MARKER);
  if (firstIdx < 0) {
    return input;
  }

  const endIndex = new PemEndIndex(input);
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
    const endIdx = endIndex.find(label, afterHeader);

    if (endIdx >= 0) {
      pieces.push(input.slice(cursor, searchFrom));
      pieces.push('[REDACTED:PRIVATE_KEY]');
      acc.record('private_key', '[REDACTED:PRIVATE_KEY]', 1);
      cursor = endIdx + endMarker.length;
      searchFrom = input.indexOf(PEM_BEGIN_MARKER, cursor);
      continue;
    }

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
      let sawBlankLine = false;
      while (lineCursor < input.length) {
        const nextNl = input.indexOf('\n', lineCursor);
        const lineEnd = nextNl >= 0 ? nextNl : input.length;
        const rawLine =
          lineEnd > lineCursor && input[lineEnd - 1] === '\r'
            ? input.slice(lineCursor, lineEnd - 1)
            : input.slice(lineCursor, lineEnd);

        // One blank line separates the armor headers from the key body.
        const isBlankLine = rawLine.trim() === '' && !sawBlankLine;
        const lineRegex = sawBlankLine ? PEM_BASE64_LINE_REGEX : PEM_CONTINUATION_LINE_REGEX;
        if (isBlankLine) {
          sawBlankLine = true;
        } else if (lineRegex.test(rawLine)) {
          matchedContinuationEnd = lineEnd;
        } else {
          break;
        }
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
  return input.replace(COOKIE_HEADER_LINE_REGEX, (fullLine, headerPrefix: string, cookieBody: string, start: number) => {
    let changed = false;
    // After the quote that ends `"Cookie: ..."`, the line may go on with code.
    const quote = /["'`]/.exec(input[start - 1] ?? '')?.[0];
    const quoteEnd = quote ? cookieBody.indexOf(quote) : -1;
    COOKIE_PAIR_REGEX.lastIndex = 0;
    const nextBody = cookieBody.replace(COOKIE_PAIR_REGEX, (pairFull, keyEq: string, val: string, pairStart: number) => {
      if (isFullyRedactedPlaceholder(val)) {
        return pairFull;
      }
      const isAfterHeader = quoteEnd >= 0 && pairStart > quoteEnd;
      const textBefore = cookieBody.slice(Math.max(0, pairStart - 12), pairStart);
      if (isAfterHeader && (INLINE_CODE_VALUE_REGEX.test(val) || CODE_DECLARATION_REGEX.test(textBefore))) {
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
      if (isLikelyNonSecretValue(parsedQuote.innerValue, { key: keyName, explicitSensitiveField: true })) {
        return line;
      }
      acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
      return `${assignPrefix}${firstChar}[REDACTED:ENV_SECRET]${firstChar}${parsedQuote.suffixAfterQuote}`;
    }

    const { value: rawUnquoted, trailing } = splitUnquotedValueAndComment(rhs);
    if (
      rawUnquoted.includes('"') ||
      rawUnquoted.includes("'") ||
      // Masked by an earlier pass, which chose to keep the rest of the line.
      rawUnquoted.startsWith('[REDACTED:ENV_SECRET]')
    ) {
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
    if (
      startsWithTokenCount(keyName, rawUnquoted) ||
      isLikelyNonSecretValue(rawUnquoted, { key: keyName, explicitSensitiveField: isEnvStyleUpperKey })
    ) {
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
      if (isLikelyNonSecretValue(parsedQuote.innerValue, { key: keyName, explicitSensitiveField: true })) {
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
      startsWithTokenCount(keyName, rawUnquoted) ||
      isLikelyNonSecretValue(rawUnquoted, { key: keyName, explicitSensitiveField: true })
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
    const marker = DIFF_MARKER_REGEX.exec(original)?.[0] ?? '';
    const redacted = marker + redactSingleEnvOrYamlLine(original.slice(marker.length), acc);
    if (redacted !== original) {
      parts[i] = redacted;
      changed = true;
    }
  }
  return changed ? parts.join('') : input;
}

function skipBlanksBackward(input: string, index: number): number {
  let i = index;
  while (i > 0 && (input[i - 1] === ' ' || input[i - 1] === '\t')) {
    i -= 1;
  }
  return i;
}

/**
 * Whether the key starts an indented line (also in a diff, but not in `set -x` output: `+ key=`).
 * Indented lowercase `key=value` lines are usually keyword arguments in code.
 */
function isIndentedLineStart(input: string, keyStart: number): boolean {
  const isLineStart = (index: number): boolean =>
    index === 0 || input[index - 1] === '\n' || input.endsWith('\\n', index);

  const indentStart = skipBlanksBackward(input, keyStart);
  if (indentStart === keyStart) {
    return false;
  }
  return (
    isLineStart(indentStart) ||
    (keyStart - indentStart > 1 && input[indentStart - 1] === '+' && isLineStart(indentStart - 1))
  );
}

/** `--password-stdin`, `--ask-pass`, `--pass-through`: what follows is not a secret. */
function isValuelessFlag(key: string): boolean {
  return VALUELESS_FLAG_REGEX.test(key) || PASS_VERB_FLAG_REGEX.test(key);
}

function isSecretValueFlag(key: string): boolean {
  return isSensitiveKeyPath(key) && !isValuelessFlag(key);
}

/** Whether the text consists only of `{{ }}` templates, such as `{{user}}-{{env}}`. */
function isTemplateSequence(text: string): boolean {
  let i = 0;
  while (text.startsWith('{{', i)) {
    const end = text.indexOf('}}', i + 2);
    if (end < 0) {
      return false;
    }
    i = text[end + 2] === '}' ? end + 3 : end + 2;
    if (/[-_.:/@]/.test(text[i] ?? '')) {
      i += 1;
    }
  }
  return i > 0 && i === text.length;
}

/** Whether a short value matches. Longer text is neither prose nor a code reference. */
function isShortMatch(regex: RegExp, text: string): boolean {
  return text.length <= MAX_CLASSIFIED_VALUE_LENGTH && regex.test(text);
}

function isVariableOrTemplate(text: string, openQuote: QuoteToken | '' = ''): boolean {
  // `$NAME` is literal text inside single quotes.
  const expandsVariables = openQuote !== "'" && openQuote !== "\\'";
  return (
    TEMPLATE_VARIABLE_REGEX.test(text) ||
    isTemplateSequence(text) ||
    (expandsVariables && SHELL_VARIABLE_REGEX.test(text))
  );
}

function isSensitiveMetavariable(text: string): boolean {
  return METAVARIABLE_REGEX.test(text) && isSensitiveFieldName(text);
}

/** The flag name when `value` is the argument of a secret flag, as in `["--password", "hunter2"]`. */
function getSecretFlagKey(flag: unknown, value: unknown): string | undefined {
  if (typeof flag !== 'string' || (typeof value !== 'string' && typeof value !== 'number')) {
    return undefined;
  }
  const key = CLI_SPLIT_OPT_REGEX.exec(flag)?.[1];
  if (!key || !isSecretValueFlag(key)) {
    return undefined;
  }
  return typeof value === 'string' && (value.startsWith('-') || isVariableOrTemplate(value))
    ? undefined
    : key;
}

/** Splits `--password=correct horse`, which is a single argument in an array. */
function splitSecretFlagArgument(arg: unknown): { prefix: string; key: string; value: string } | undefined {
  const match = typeof arg === 'string' ? CLI_INLINE_OPT_REGEX.exec(arg) : null;
  if (!match) {
    return undefined;
  }
  const [, flag, name, value] = match as unknown as [string, string, string, string];
  const key = flag.startsWith('--') ? name : stripDefinePrefix(name);
  return isSecretValueFlag(key) && !isVariableOrTemplate(value) && !isSensitiveMetavariable(value)
    ? { prefix: `${flag}=`, key, value }
    : undefined;
}

/** `-Dpassword=x` defines `password` for Java, CMake and similar tools. `-DBPASS=x` keeps its `D`. */
function stripDefinePrefix(key: string): string {
  const defined = key.slice(1);
  return key[0] === 'D' && (!isSensitiveKeyPath(key) || isTokenVariableName(defined)) ? defined : key;
}

/** Returns the part of the input to mask, or `undefined` to leave the value alone. */
type ValueSelector = (
  value: ShellValue,
  openQuotes: ReadonlySet<QuoteToken>,
) => ShellValue | undefined;

interface SelectedMatch {
  syntax: ValueSyntax;
  /** The value, when it was already read. Reading a longer one to pick a part of it is quadratic. */
  value?: ShellValue | undefined;
  selectValue: ValueSelector;
}

/**
 * Masks the values that follow matches of `prefixRegex`. `selectMatch` rejects a match by returning
 * `undefined`, before its value is read.
 */
function maskValuesLinear(
  input: string,
  prefixRegex: RegExp,
  acc: HitAccumulator,
  selectMatch: (match: RegExpExecArray, valueStart: number) => SelectedMatch | undefined,
): string {
  const pieces: string[] = [];
  let cursor = 0;
  let quotes: OpenQuoteTracker | undefined;
  let match: RegExpExecArray | null;

  prefixRegex.lastIndex = 0;
  while ((match = prefixRegex.exec(input)) !== null) {
    const valueStart = prefixRegex.lastIndex;
    const selected = selectMatch(match, valueStart);
    if (!selected) {
      continue;
    }
    INLINE_NO_VALUE_REGEX.lastIndex = valueStart;
    if (INLINE_NO_VALUE_REGEX.test(input)) {
      continue;
    }

    quotes ??= new OpenQuoteTracker(input);
    const openQuotes = quotes.openAt(valueStart);
    const value =
      selected.value ?? readShellValue(input, valueStart, openQuotes, selected.syntax);
    if (!value) {
      continue;
    }
    const secret = selected.selectValue(value, openQuotes);
    if (!secret) {
      if (value.end - valueStart > MAX_INLINE_RESCAN_LENGTH) {
        prefixRegex.lastIndex = value.end;
      }
      continue;
    }

    acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
    pieces.push(
      input.slice(cursor, valueStart),
      `${secret.openQuote}[REDACTED:ENV_SECRET]${secret.closeQuote}`,
    );
    cursor = secret.end;
    prefixRegex.lastIndex = secret.end;
  }

  if (cursor === 0) {
    return input;
  }
  pieces.push(input.slice(cursor));
  return pieces.join('');
}

type InlineAssignmentStyle = 'env-flag' | 'env' | 'loose' | 'flag' | 'split-flag';

function isInlineNonSecretValue(
  value: ShellValue,
  key: string,
  style: InlineAssignmentStyle,
  textBefore: string,
): boolean {
  const { text, openQuote, trailing } = value;
  if (
    isLikelyNonSecretValue(text, { key, explicitSensitiveField: openQuote !== '' || style !== 'loose' }) ||
    isVariableOrTemplate(text, openQuote)
  ) {
    return true;
  }
  if (openQuote) {
    // HTML keyboard shortcut: `<a accesskey="n">`.
    return key === 'accesskey' && text.length === 1;
  }
  if (style !== 'env-flag' && COUNTER_KEY_REGEX.test(key) && COUNTER_VALUE_REGEX.test(text)) {
    return true;
  }

  switch (style) {
    case 'env-flag':
    case 'env':
      return false;
    case 'flag':
      return isSensitiveMetavariable(text);
    case 'split-flag':
      return (
        /^[A-Z][A-Z_]*$/.test(text) ||
        FLAG_DOC_WORD_REGEX.test(text.replace(/[.:?!]$/, '')) ||
        (isShortMatch(PROSE_WORD_REGEX, text) && FLAG_DOC_LEAD_REGEX.test(textBefore))
      );
    case 'loose':
      // Lowercase keys are also keyword arguments, attributes, JSX attributes and SQL parameters.
      return (
        CODE_RECEIVER_REGEX.test(key) ||
        CODE_DECLARATION_REGEX.test(textBefore) ||
        INLINE_CODE_VALUE_REGEX.test(text) ||
        // `x=>y` and `user->token`.
        (/[=-]$/.test(text) && trailing.startsWith('>')) ||
        (/^[:@]/.test(text) && isTokenVariableName(text.slice(1))) ||
        (trailing !== '' &&
          isShortMatch(CODE_REFERENCE_REGEX, text) &&
          (text.includes('.') || isTokenVariableName(text)))
      );
  }
}

function redactInlineAssignmentsLinear(input: string, acc: HitAccumulator): string {
  if (!input.includes('=') && !input.includes('--')) {
    return input;
  }

  return maskValuesLinear(input, INLINE_ASSIGNMENT_REGEX, acc, (match, valueStart) => {
    const matchStart = match.index;
    const textBefore = input.slice(Math.max(0, matchStart - 12), matchStart);
    const [, dashes, assignedKey, splitFlagKey] = match;
    if (splitFlagKey !== undefined) {
      if (
        !isSecretValueFlag(splitFlagKey) ||
        FLAG_NON_VALUE_START_REGEX.test(input[valueStart] ?? '')
      ) {
        return undefined;
      }
      return {
        syntax: 'shell',
        selectValue: (value) =>
          isInlineNonSecretValue(value, splitFlagKey, 'split-flag', textBefore) ||
          // Aligned help output: `--passphrase      Encrypt with a passphrase`.
          (/[ \t]{2}$/.test(match[0]) && isShortMatch(PROSE_WORD_REGEX, value.text))
            ? undefined
            : value,
      };
    }

    const key = dashes === '-' ? stripDefinePrefix(assignedKey!) : assignedKey!;
    if (!isSensitiveKeyPath(key) || (dashes && PASS_VERB_FLAG_REGEX.test(key))) {
      return undefined;
    }

    let style: InlineAssignmentStyle = /^[A-Z][A-Z0-9_]+$/.test(key) ? 'env' : 'loose';
    if (dashes) {
      style = 'flag';
    } else if (ENV_FLAG_BEFORE_KEY_REGEX.test(textBefore)) {
      style = 'env-flag';
    }
    if (
      style === 'loose' &&
      input[valueStart] !== '"' &&
      input[valueStart] !== "'" &&
      isIndentedLineStart(input, matchStart)
    ) {
      return undefined;
    }
    return {
      syntax: style === 'loose' ? 'code' : 'shell',
      value:
        style === 'loose' ? undefined : readQuotedArgumentValue(input, matchStart, valueStart),
      selectValue: (value) =>
        isInlineNonSecretValue(value, key, style, textBefore) ? undefined : value,
    };
  });
}

/**
 * Covers what `redactSingleEnvOrYamlLine` leaves alone: unclosed quotes, quotes in the middle of a
 * value, and dotted or hyphenated keys. These lines are often code, so plain expressions are kept.
 */
function redactLineAssignmentsLinear(input: string, acc: HitAccumulator): string {
  if (!input.includes('=') && !input.includes(':')) {
    return input;
  }

  return maskValuesLinear(input, LINE_ASSIGNMENT_REGEX, acc, (match, valueStart) => {
    const key = match[1]!;
    const separator = match[2]!;
    if (!isSensitiveKeyPath(key)) {
      return undefined;
    }
    // Without spaces, only a property such as `db.password=x` is not a shell word (`-Ddb.password=x` is).
    const keyStart = valueStart - separator.length - key.length;
    if (separator === '=' && (!key.includes('.') || input[keyStart - 1] === '-')) {
      return undefined;
    }
    const isCoveredByLineRule = (
      separator.includes(':') ? /^[A-Za-z0-9_-]+$/ : /^[A-Za-z0-9_]+$/
    ).test(key);

    const selectValue: ValueSelector = (value, openQuotes) => {
      const { text, openQuote, trailing } = value;
      if (!openQuote && isTokenCount(key, text)) {
        const whole = extendValueToLineEnd(input, value, openQuotes);
        if (startsWithTokenCount(key, input.slice(valueStart, whole.end))) {
          return undefined;
        }
      } else if (
        isLikelyNonSecretValue(text, { key, explicitSensitiveField: true }) ||
        isVariableOrTemplate(text, openQuote)
      ) {
        return undefined;
      }
      if (openQuote) {
        return value;
      }
      if (isCoveredByLineRule && openQuotes.size > 0) {
        // In `"ok\npassword: x"` the line rule stops at the quote that ends the string, so apply it
        // to the text before that quote.
        const whole = extendValueToLineEnd(input, value, openQuotes);
        const line = match[0].replace(/^(?:\n|\\n)?[+-]*/, '') + input.slice(valueStart, whole.end);
        return redactSingleEnvOrYamlLine(line, new HitAccumulator()) === line ? undefined : whole;
      }
      if (
        LINE_CODE_VALUE_REGEX.test(text) ||
        EMPTY_PREFIXED_STRING_REGEX.test(text) ||
        INLINE_CODE_VALUE_REGEX.test(text) ||
        isShortMatch(PROSE_WORD_REGEX, text) ||
        SHORT_NUMBER_REGEX.test(text) ||
        (isCoveredByLineRule
          ? !/["']/.test(text)
          : CODE_RECEIVER_REGEX.test(key) ||
            (isShortMatch(IDENTIFIER_PATH_REGEX, text) && (trailing !== '' || !/\d/.test(text))))
      ) {
        return undefined;
      }
      return extendValueToLineEnd(input, value, openQuotes);
    };
    return { syntax: 'line', selectValue };
  });
}

function redactInlineTablesLinear(input: string, acc: HitAccumulator): string {
  if (!input.includes('=')) {
    return input;
  }
  return maskValuesLinear(input, INLINE_TABLE_REGEX, acc, (match) => {
    const key = match[1]!;
    return isSensitiveKeyPath(key)
      ? {
          syntax: 'code',
          selectValue: (value) => (isInlineNonSecretValue(value, key, 'loose', '') ? undefined : value),
        }
      : undefined;
  });
}

function redactQuotedFlagValuesLinear(input: string, acc: HitAccumulator): string {
  if (!input.includes('"--') && !input.includes("'--")) {
    return input;
  }

  return maskValuesLinear(input, QUOTED_FLAG_REGEX, acc, (match) => {
    // A call such as `.option("--token", "API token")` declares the flag.
    let before = match.index;
    while (before > 0 && /\s/.test(input[before - 1]!)) {
      before -= 1;
    }
    if (!isSecretValueFlag(match[2]!) || input[before - 1] === '(') {
      return undefined;
    }
    // `add_argument("-p", "--password", "Account password")`.
    const followsShortFlag = SHORT_FLAG_DECLARATION_REGEX.test(
      input.slice(Math.max(0, before - 24), before),
    );
    const selectValue: ValueSelector = (value) =>
      value.text.startsWith('-') ||
      (followsShortFlag && value.text.includes(' ')) ||
      isLikelyNonSecretValue(value.text, { key: match[2]!, explicitSensitiveField: true }) ||
      isVariableOrTemplate(value.text, value.openQuote) ||
      (/^[A-Za-z_-]+$/.test(value.text) && isTokenVariableName(value.text))
        ? undefined
        : value;
    return { syntax: 'line', selectValue };
  });
}

/** Finds the quote that closes a JSON string value, or -1 when the line ends first. */
function findJsonStringEnd(input: string, from: number): number {
  let i = from;
  while (i < input.length && input[i] !== '\n' && input[i] !== '\r') {
    if (input[i] === '"') {
      return i;
    }
    i += input[i] === '\\' ? 2 : 1;
  }
  return -1;
}

/**
 * The same for JSON inside a JSON string, where the closing quote has one backslash and an escaped
 * quote has three.
 */
function findEscapedJsonStringEnd(input: string, from: number): number {
  let i = from;
  while (i < input.length && input[i] !== '\n' && input[i] !== '\r' && input[i] !== '"') {
    if (input[i] !== '\\') {
      i += 1;
    } else if (input[i + 1] === '"') {
      return i;
    } else if (input[i + 1] === '\\') {
      i += input[i + 2] === '\\' ? 4 : 3;
    } else {
      return -1;
    }
  }
  return -1;
}

function redactJsonStringValuesLinear(
  input: string,
  keyRegex: RegExp,
  findEnd: (input: string, from: number) => number,
  acc: HitAccumulator,
): string {
  const pieces: string[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  keyRegex.lastIndex = 0;
  while ((match = keyRegex.exec(input)) !== null) {
    const key = match[1]!;
    if (!isSensitiveFieldName(key)) {
      continue;
    }
    const start = keyRegex.lastIndex;
    const end = findEnd(input, start);
    if (
      end < 0 ||
      isLikelyNonSecretValue(input.slice(start, end), { key, explicitSensitiveField: true })
    ) {
      continue;
    }
    acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
    pieces.push(input.slice(cursor, start), '[REDACTED:ENV_SECRET]');
    cursor = end;
    keyRegex.lastIndex = end;
  }
  if (cursor === 0) {
    return input;
  }
  pieces.push(input.slice(cursor));
  return pieces.join('');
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

      const nextArg = args[i + 1];

      if ((rawArg === '-e' || rawArg === '--env') && typeof nextArg === 'string') {
        const envKv = ENV_KV_ARG_REGEX.exec(nextArg);
        result.push(
          rawArg,
          envKv?.[1] && envKv[2] !== undefined && isSensitiveFieldName(envKv[1])
            ? `${envKv[1]}=${this.maskArgumentValue(envKv[1], envKv[2])}`
            : this.redactString(nextArg).value,
        );
        i += 1;
        continue;
      }

      const inlineOpt = CLI_INLINE_OPT_REGEX.exec(rawArg);
      if (inlineOpt?.[1] && inlineOpt[2] && inlineOpt[3] !== undefined) {
        const [, flag, name, value] = inlineOpt as unknown as [string, string, string, string];
        const key = flag.startsWith('--') ? name : stripDefinePrefix(name);
        if (isSensitiveFieldName(key)) {
          result.push(`${flag}=${this.maskArgumentValue(key, value)}`);
          continue;
        }
      }

      const splitOpt = CLI_SPLIT_OPT_REGEX.exec(rawArg);
      if (
        splitOpt?.[1] &&
        isSensitiveFieldName(splitOpt[1]) &&
        !isValuelessFlag(splitOpt[1]) &&
        typeof nextArg === 'string' &&
        !nextArg.startsWith('-')
      ) {
        result.push(rawArg, this.maskArgumentValue(splitOpt[1], nextArg));
        i += 1;
        continue;
      }

      result.push(this.redactString(rawArg).value);
    }

    return result;
  }

  /** Masks a whole secret argument, unless another rule already masked all of it. */
  private maskArgumentValue(key: string, value: string): string {
    const redacted = this.redactString(value).value;
    return isLikelyNonSecretValue(redacted, { key, explicitSensitiveField: true })
      ? redacted
      : '[REDACTED:ENV_SECRET]';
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

        if (!isLikelyNonSecretValue(afterPatterns, { key: parentKey, explicitSensitiveField: true })) {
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
      isSensitiveFieldName(parentKey) &&
      !isTokenCount(parentKey, String(current))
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
        const flag = splitSecretFlagArgument(originalItem);
        const redactedItem = this.walkValue(
          flag ? flag.value : originalItem,
          acc,
          seen,
          depth + 1,
          flag?.key ?? getSecretFlagKey(current[i - 1], originalItem) ?? parentKey,
          jsonUnwrapDepth,
        );
        const nextItem = flag ? `${flag.prefix}${String(redactedItem)}` : redactedItem;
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
    const nextCollisionIndex = new Map<string, number>();

    for (const key of Object.keys(record)) {
      let redactedKey = this.redactStringInternal(key, acc);
      if (redactedKey !== key && Object.hasOwn(nextRecord, redactedKey)) {
        let collisionIndex = nextCollisionIndex.get(redactedKey) ?? 2;
        while (Object.hasOwn(nextRecord, `${redactedKey}_${collisionIndex}`)) {
          collisionIndex += 1;
        }
        nextCollisionIndex.set(redactedKey, collisionIndex + 1);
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
        if (
          isLikelyNonSecretValue(val, { key: '', explicitSensitiveField: true }) ||
          isVariableOrTemplate(val)
        ) {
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

    current = redactEnvAndYamlLinesLinear(current, acc);
    current = redactLineAssignmentsLinear(current, acc);
    current = redactInlineAssignmentsLinear(current, acc);
    current = redactInlineTablesLinear(current, acc);
    current = redactQuotedFlagValuesLinear(current, acc);

    current = redactJsonStringValuesLinear(current, JSON_KEY_REGEX, findJsonStringEnd, acc);

    JSON_UNESCAPED_NUMERIC_KV_REGEX.lastIndex = 0;
    current = current.replace(
      JSON_UNESCAPED_NUMERIC_KV_REGEX,
      (full, prefix: string, keyName: string, value: string) => {
        if (!isSensitiveFieldName(keyName) || isTokenCount(keyName, value)) {
          return full;
        }
        acc.record('env_secret', '[REDACTED:ENV_SECRET]', 1);
        return `${prefix}"[REDACTED:ENV_SECRET]"`;
      },
    );

    return redactJsonStringValuesLinear(
      current,
      JSON_ESCAPED_KEY_REGEX,
      findEscapedJsonStringEnd,
      acc,
    );
  }
}
