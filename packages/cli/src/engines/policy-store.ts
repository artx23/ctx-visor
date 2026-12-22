import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { formatErrorMessage, getErrnoCode } from '../shared/errors.js';
import { getVisorPaths, resolveVisorHome } from '../shared/paths.js';
import type {
  CustomRedactionPattern,
  PolicyAction,
  PolicyConfig,
  PolicyRule,
} from '../shared/protocol.js';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from '../shared/version.js';
import { isProcessAlive } from '../shared/process-utils.js';
import { compileSafeUserRegex, DEFAULT_MAX_REGEX_LENGTH } from './regex-safety.js';
import { defineOwnPropertySafe } from './secret-redactor.js';

export const MIN_APPROVAL_TIMEOUT_MS = 1_000;
export const MAX_APPROVAL_TIMEOUT_MS = 300_000;

export interface PolicyLoadResult {
  config: PolicyConfig;
  exists: boolean;
  corrupted: boolean;
  warnings: string[];
}

export interface PolicyStoreOptions {
  policiesFile?: string;
  env?: NodeJS.ProcessEnv;
  previousConfig?: PolicyConfig;
}

const VALID_ACTIONS = new Set<PolicyAction>(['allow', 'ask', 'deny']);
const ALLOWED_RULE_KEYS = new Set([
  'id',
  'server',
  'tool',
  'argumentPattern',
  'action',
  'reason',
]);
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const FS_RETRY_BACKOFF_MS = [5, 15, 30, 50] as const;
const LOCK_ACQUIRE_BACKOFF_MS = [5, 10, 20, 40, 80, 120] as const;
const STALE_LOCK_AGE_MS = 60_000;
const EMPTY_LOCK_GRACE_MS = 2_000;

const sharedSleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms > 0) {
    Atomics.wait(sharedSleepBuffer, 0, 0, ms);
  }
}

function cloneDisabledTools(source: Record<string, string[]>): Record<string, string[]> {
  const copy: Record<string, string[]> = {};
  for (const srv of Object.keys(source)) {
    const tools = source[srv];
    if (tools) {
      defineOwnPropertySafe(copy, srv, [...tools]);
    }
  }
  return copy;
}

export function createDefaultPolicyConfig(): PolicyConfig {
  return {
    version: 1,
    disabledTools: {},
    rules: [],
    customRedactionPatterns: [],
    approvalTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
  };
}

export function createFailClosedPolicyConfig(
  reason: string,
  previous?: PolicyConfig,
): PolicyConfig {
  const preservedDenyRules = previous
    ? previous.rules.filter((rule) => rule.action === 'deny')
    : [];

  return {
    version: 1,
    disabledTools: previous ? cloneDisabledTools(previous.disabledTools) : {},
    rules: [
      ...preservedDenyRules,
      {
        id: 'builtin:corrupted-policies-guard',
        server: '*',
        tool: '*',
        action: 'ask',
        reason,
      },
    ],
    customRedactionPatterns: previous ? [...previous.customRedactionPatterns] : [],
    approvalTimeoutMs: previous?.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
  };
}

function resolveTargetPoliciesFile(options?: PolicyStoreOptions): string {
  if (options?.policiesFile) {
    return options.policiesFile;
  }
  const homeDir = resolveVisorHome(options?.env);
  return getVisorPaths(homeDir).policiesFile;
}

export function normalizePolicyConfig(
  raw: unknown,
  previous?: PolicyConfig,
): {
  config: PolicyConfig;
  corrupted: boolean;
  warnings: string[];
} {
  const warnings: string[] = [];

  const failClosed = (msg: string) => {
    warnings.push(msg);
    return { config: createFailClosedPolicyConfig(msg, previous), corrupted: true, warnings };
  };

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return failClosed('Policy configuration root must be a JSON object.');
  }

  const obj = raw as Record<string, unknown>;

  if (obj.version !== undefined && obj.version !== 1) {
    return failClosed(`Unsupported policies.json schema version "${String(obj.version)}".`);
  }

  const disabledTools: Record<string, string[]> = {};
  if (obj.disabledTools !== undefined) {
    if (!obj.disabledTools || typeof obj.disabledTools !== 'object' || Array.isArray(obj.disabledTools)) {
      return failClosed('Invalid disabledTools field in policies.json; expected an object map.');
    }

    for (const [serverKey, listVal] of Object.entries(obj.disabledTools as Record<string, unknown>)) {
      const cleanServer = serverKey.trim();
      if (!cleanServer || !Array.isArray(listVal) || !listVal.every((x) => typeof x === 'string')) {
        return failClosed(`Malformed disabledTools entry for server "${serverKey}".`);
      }
      const uniqueTools = Array.from(
        new Set(listVal.map((item) => item.trim()).filter(Boolean)),
      );
      if (uniqueTools.length > 0) {
        defineOwnPropertySafe(disabledTools, cleanServer, uniqueTools);
      }
    }
  }

  const rules: PolicyRule[] = [];
  if (obj.rules !== undefined) {
    if (!Array.isArray(obj.rules)) {
      return failClosed('Invalid rules field in policies.json; expected an array.');
    }

    for (let index = 0; index < obj.rules.length; index += 1) {
      const entry = obj.rules[index];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return failClosed(`Malformed non-object policy rule at index ${index}.`);
      }
      const candidate = entry as Record<string, unknown>;

      for (const key of Object.keys(candidate)) {
        if (!ALLOWED_RULE_KEYS.has(key)) {
          return failClosed(`Unknown field "${key}" in policy rule at index ${index}.`);
        }
      }

      const action = candidate.action as PolicyAction;
      if (!VALID_ACTIONS.has(action)) {
        return failClosed(
          `Invalid policy rule action "${String(candidate.action)}" at index ${index}.`,
        );
      }
      if (
        (candidate.id !== undefined && typeof candidate.id !== 'string') ||
        (candidate.server !== undefined && typeof candidate.server !== 'string') ||
        (candidate.tool !== undefined && typeof candidate.tool !== 'string') ||
        (candidate.argumentPattern !== undefined && typeof candidate.argumentPattern !== 'string') ||
        (candidate.reason !== undefined && typeof candidate.reason !== 'string')
      ) {
        return failClosed(`Invalid field types on policy rule at index ${index}.`);
      }

      const id =
        typeof candidate.id === 'string' && candidate.id.trim()
          ? candidate.id.trim()
          : `rule-${index + 1}`;
      const rule: PolicyRule = { id, action };
      if (typeof candidate.server === 'string' && candidate.server.trim()) {
        rule.server = candidate.server.trim();
      }
      if (typeof candidate.tool === 'string' && candidate.tool.trim()) {
        rule.tool = candidate.tool.trim();
      }
      if (typeof candidate.argumentPattern === 'string' && candidate.argumentPattern.length > 0) {
        rule.argumentPattern = candidate.argumentPattern;
      }
      if (typeof candidate.reason === 'string' && candidate.reason.trim()) {
        rule.reason = candidate.reason.trim();
      }
      rules.push(rule);
    }
  }

  const customRedactionPatterns: CustomRedactionPattern[] = [];
  if (obj.customRedactionPatterns !== undefined) {
    if (!Array.isArray(obj.customRedactionPatterns)) {
      return failClosed('Invalid customRedactionPatterns field in policies.json; expected an array.');
    }

    for (let index = 0; index < obj.customRedactionPatterns.length; index += 1) {
      const entry = obj.customRedactionPatterns[index];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return failClosed(`Malformed customRedactionPattern at index ${index}.`);
      }
      const candidate = entry as Record<string, unknown>;
      if (typeof candidate.pattern !== 'string' || !candidate.pattern.trim()) {
        return failClosed(`Empty pattern in customRedactionPattern at index ${index}.`);
      }
      const id =
        typeof candidate.id === 'string' && candidate.id.trim()
          ? candidate.id.trim()
          : `custom-${index + 1}`;
      const compiledPattern = compileSafeUserRegex(candidate.pattern, 'g', {
        maxLength: DEFAULT_MAX_REGEX_LENGTH,
        rejectEmptyMatch: true,
      });
      if (!compiledPattern.regex) {
        return failClosed(
          `Invalid customRedactionPattern "${id}" at index ${index}: ${compiledPattern.error ?? 'compilation failed'}`,
        );
      }
      const label =
        typeof candidate.label === 'string' && candidate.label.trim()
          ? candidate.label.trim()
          : id.toUpperCase();
      customRedactionPatterns.push({
        id,
        label,
        pattern: candidate.pattern,
      });
    }
  }

  let approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS;
  if (obj.approvalTimeoutMs !== undefined) {
    if (typeof obj.approvalTimeoutMs === 'number' && Number.isFinite(obj.approvalTimeoutMs)) {
      approvalTimeoutMs = Math.min(
        MAX_APPROVAL_TIMEOUT_MS,
        Math.max(MIN_APPROVAL_TIMEOUT_MS, Math.round(obj.approvalTimeoutMs)),
      );
    } else {
      warnings.push('Invalid approvalTimeoutMs in policies.json; using 35000ms default.');
    }
  }

  return {
    config: {
      version: 1,
      disabledTools,
      rules,
      customRedactionPatterns,
      approvalTimeoutMs,
    },
    corrupted: false,
    warnings,
  };
}

export function validatePolicyConfigInput(
  raw: unknown,
): { ok: true; config: PolicyConfig; warnings: string[] } | { ok: false; error: string } {
  const normalized = normalizePolicyConfig(raw);
  if (normalized.corrupted) {
    return {
      ok: false,
      error: normalized.warnings[0] ?? 'Invalid policy configuration.',
    };
  }
  return {
    ok: true,
    config: normalized.config,
    warnings: normalized.warnings,
  };
}

function readPolicyFileWithRetry(targetFile: string): string {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return readFileSync(targetFile, 'utf8');
    } catch (error: unknown) {
      const code = getErrnoCode(error);
      if (code && TRANSIENT_FS_CODES.has(code) && attempt < maxAttempts) {
        sleepSync(10 * attempt);
        continue;
      }
      throw error;
    }
  }
  return readFileSync(targetFile, 'utf8');
}

export function loadPolicyConfig(options?: PolicyStoreOptions): PolicyLoadResult {
  const targetFile = resolveTargetPoliciesFile(options);

  let rawText: string;
  try {
    rawText = readPolicyFileWithRetry(targetFile);
  } catch (error: unknown) {
    if (getErrnoCode(error) === 'ENOENT') {
      return {
        config: createDefaultPolicyConfig(),
        exists: false,
        corrupted: false,
        warnings: [],
      };
    }
    const reason = `Unable to read policies.json (${formatErrorMessage(error)}); requiring manual approval.`;
    return {
      config: createFailClosedPolicyConfig(reason, options?.previousConfig),
      exists: true,
      corrupted: true,
      warnings: [reason],
    };
  }

  try {
    const withoutBom = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
    const parsed: unknown = JSON.parse(withoutBom);
    const normalized = normalizePolicyConfig(parsed, options?.previousConfig);
    return {
      config: normalized.config,
      exists: true,
      corrupted: normalized.corrupted,
      warnings: normalized.warnings,
    };
  } catch (error: unknown) {
    const reason = `Invalid JSON in policies.json (${formatErrorMessage(error)}); requiring manual approval.`;
    return {
      config: createFailClosedPolicyConfig(reason, options?.previousConfig),
      exists: true,
      corrupted: true,
      warnings: [reason],
    };
  }
}

function renameWithWin32Retry(tempFile: string, targetFile: string): void {
  const maxAttempts = process.platform === 'win32' ? FS_RETRY_BACKOFF_MS.length + 1 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      renameSync(tempFile, targetFile);
      return;
    } catch (error: unknown) {
      const code = getErrnoCode(error) ?? '';
      if (attempt < maxAttempts && TRANSIENT_FS_CODES.has(code)) {
        sleepSync(FS_RETRY_BACKOFF_MS[attempt - 1] ?? 25);
        continue;
      }
      throw error;
    }
  }
}

export function savePolicyConfigAtomic(
  config: PolicyConfig,
  options?: PolicyStoreOptions,
): PolicyConfig {
  if ((config as { version?: unknown })?.version !== 1) {
    throw new Error(
      `Refusing to overwrite policies.json with unsupported schema version "${String((config as { version?: unknown })?.version)}".`,
    );
  }

  const normalizedResult = normalizePolicyConfig(config);
  if (normalizedResult.corrupted) {
    throw new Error(
      `Refusing to write invalid policy configuration: ${normalizedResult.warnings.join('; ')}`,
    );
  }

  const targetFile = resolveTargetPoliciesFile(options);
  const normalized = normalizedResult.config;
  const parentDir = dirname(targetFile);

  mkdirSync(parentDir, { recursive: true, mode: 0o700 });

  const suffix = `${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tempFile = `${targetFile}.${suffix}`;
  const serialized = `${JSON.stringify(normalized, null, 2)}\n`;

  let fd: number | undefined;
  try {
    fd = openSync(tempFile, 'wx', 0o600);
    writeFileSync(fd, serialized, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameWithWin32Retry(tempFile, targetFile);
  } catch (error: unknown) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Descriptor already closed
      }
    }
    rmSync(tempFile, { force: true });
    throw error;
  }

  return normalized;
}

function tryEvictStaleLockAtomically(lockFile: string): boolean {
  const claimPath = `${lockFile}.evict.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    renameSync(lockFile, claimPath);
    rmSync(claimPath, { force: true });
    return true;
  } catch {
    rmSync(claimPath, { force: true });
    return false;
  }
}

function withPolicyFileLock<T>(targetFile: string, fn: () => T): T {
  const parentDir = dirname(targetFile);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const lockFile = `${targetFile}.lock`;
  const ownerToken = `${process.pid}:${randomBytes(6).toString('hex')}`;

  let acquired = false;
  for (let attempt = 0; attempt <= LOCK_ACQUIRE_BACKOFF_MS.length; attempt += 1) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600);
      writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, token: ownerToken, timestamp: Date.now() }),
        'utf8',
      );
      fsyncSync(fd);
      closeSync(fd);
      acquired = true;
      break;
    } catch (error: unknown) {
      if (getErrnoCode(error) !== 'EEXIST') {
        throw error;
      }

      try {
        const stat = statSync(lockFile);
        const fileAgeMs = Math.max(0, Date.now() - stat.mtimeMs);
        const rawText = readFileSync(lockFile, 'utf8');

        if (!rawText.trim()) {
          if (fileAgeMs > EMPTY_LOCK_GRACE_MS && tryEvictStaleLockAtomically(lockFile)) {
            continue;
          }
        } else {
          const rawLock = JSON.parse(rawText) as { pid?: number };
          const deadOwner = typeof rawLock.pid === 'number' && !isProcessAlive(rawLock.pid);
          if ((deadOwner || fileAgeMs > STALE_LOCK_AGE_MS) && tryEvictStaleLockAtomically(lockFile)) {
            continue;
          }
        }
      } catch {
        // Lock was concurrently released or replaced
      }

      const waitMs = LOCK_ACQUIRE_BACKOFF_MS[attempt];
      if (waitMs !== undefined) {
        sleepSync(waitMs);
      }
    }
  }

  if (!acquired) {
    throw new Error(`Timed out acquiring policy lock at ${lockFile}.`);
  }

  try {
    return fn();
  } finally {
    try {
      const currentLock = JSON.parse(readFileSync(lockFile, 'utf8')) as { token?: string };
      if (currentLock.token === ownerToken) {
        rmSync(lockFile, { force: true });
      }
    } catch {
      // Lock already removed
    }
  }
}

export class PolicyDegradedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'PolicyDegradedError';
  }
}

export interface UpdatePolicyStoreOptions extends PolicyStoreOptions {
  requireExistingValidFile?: boolean;
}

export function updatePolicyConfigAtomic(
  mutator: (current: PolicyConfig) => PolicyConfig,
  options?: UpdatePolicyStoreOptions,
): PolicyConfig {
  const targetFile = resolveTargetPoliciesFile(options);
  return withPolicyFileLock(targetFile, () => {
    const loaded = loadPolicyConfig(options);
    if (loaded.corrupted) {
      throw new PolicyDegradedError(
        `Refusing to mutate corrupted policies.json: ${loaded.warnings.join('; ')}`,
      );
    }
    if (options?.requireExistingValidFile && !loaded.exists) {
      throw new PolicyDegradedError(
        'Refusing to mutate policies because previously active policies.json was removed from disk.',
      );
    }
    const nextConfig = mutator(loaded.config);
    return savePolicyConfigAtomic(nextConfig, options);
  });
}

export function isToolDisabled(
  config: PolicyConfig,
  serverName: string,
  toolName: string,
): boolean {
  const cleanServer = serverName.trim();
  const cleanTool = toolName.trim();

  if (Object.hasOwn(config.disabledTools, cleanServer)) {
    const serverList = config.disabledTools[cleanServer];
    if (serverList && (serverList.includes(cleanTool) || serverList.includes('*'))) {
      return true;
    }
  }

  if (Object.hasOwn(config.disabledTools, '*')) {
    const wildcardList = config.disabledTools['*'];
    if (wildcardList && (wildcardList.includes(cleanTool) || wildcardList.includes('*'))) {
      return true;
    }
  }

  return false;
}

export function isServerWildcardDisabled(
  config: PolicyConfig,
  serverName: string,
): boolean {
  const cleanServer = serverName.trim();
  if (Object.hasOwn(config.disabledTools, cleanServer)) {
    const serverList = config.disabledTools[cleanServer];
    if (serverList && serverList.includes('*')) {
      return true;
    }
  }
  if (Object.hasOwn(config.disabledTools, '*')) {
    const wildcardList = config.disabledTools['*'];
    if (wildcardList && wildcardList.includes('*')) {
      return true;
    }
  }
  return false;
}

export function setServerEnabled(
  config: PolicyConfig,
  serverName: string,
  enabled: boolean,
  options?: { clearIndividualTools?: boolean },
): PolicyConfig {
  const cleanServer = serverName.trim();
  if (!cleanServer || cleanServer === '*') {
    return config;
  }
  const nextDisabled = cloneDisabledTools(config.disabledTools);
  const existing = Object.hasOwn(nextDisabled, cleanServer) ? nextDisabled[cleanServer] : undefined;
  const current = new Set(existing ?? []);

  if (enabled) {
    if (options?.clearIndividualTools) {
      current.clear();
    } else {
      current.delete('*');
    }
  } else {
    current.add('*');
  }

  if (current.size > 0) {
    const ordered = current.has('*')
      ? ['*', ...Array.from(current).filter((item) => item !== '*')]
      : Array.from(current);
    defineOwnPropertySafe(nextDisabled, cleanServer, ordered);
  } else if (Object.hasOwn(nextDisabled, cleanServer)) {
    delete nextDisabled[cleanServer];
  }

  return {
    ...config,
    disabledTools: nextDisabled,
  };
}

export function setToolEnabled(
  config: PolicyConfig,
  serverName: string,
  toolName: string,
  enabled: boolean,
): PolicyConfig {
  const cleanServer = serverName.trim();
  const cleanTool = toolName.trim();
  const nextDisabled = cloneDisabledTools(config.disabledTools);

  const existing = Object.hasOwn(nextDisabled, cleanServer) ? nextDisabled[cleanServer] : undefined;
  const current = new Set(existing ?? []);

  if (enabled) {
    current.delete(cleanTool);
  } else {
    current.add(cleanTool);
  }

  if (current.size > 0) {
    defineOwnPropertySafe(nextDisabled, cleanServer, Array.from(current));
  } else if (Object.hasOwn(nextDisabled, cleanServer)) {
    delete nextDisabled[cleanServer];
  }

  return {
    ...config,
    disabledTools: nextDisabled,
  };
}
