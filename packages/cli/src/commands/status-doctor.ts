import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { basename, isAbsolute } from 'node:path';
import { inspectAllAgentConfigs } from '../config-discovery/discovery.js';
import { inspectLocalShim } from '../config-discovery/shim-manager.js';
import type { InspectedConfigFile } from '../config-discovery/types.js';
import {
  isLockWithinActiveStartupWindow,
  probeDaemonHealth,
  readDaemonLock,
  readDaemonMeta,
} from '../daemon/lock-manager.js';
import { loadPolicyConfig } from '../engines/policy-store.js';
import { SecretRedactor } from '../engines/secret-redactor.js';
import type { StudioSnapshot } from '../shared/ipc-protocol.js';
import { getVisorPaths, resolveVisorHome } from '../shared/paths.js';
import type { DaemonMeta } from '../shared/protocol.js';
import { CTX_VISOR_VERSION } from '../shared/version.js';
import { sanitizeTerminalText } from '../shared/wrap-validation.js';

const MAX_SNAPSHOT_RESPONSE_BYTES = 4 * 1024 * 1024;
const WINDOWS_ABS_PATH_REGEX = /^[A-Za-z]:[\\/]/;

export interface StatusDoctorIo {
  stdout: Pick<NodeJS.WriteStream, 'write'>;
  stderr: Pick<NodeJS.WriteStream, 'write'>;
}

export interface StatusCommandOptions {
  json: boolean;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  io: StatusDoctorIo;
}

export interface DoctorCommandOptions {
  json: boolean;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  io: StatusDoctorIo;
}

export type DoctorCheckLevel = 'pass' | 'warn' | 'fail';

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: DoctorCheckLevel;
  message: string;
}

function sanitizeOutput(redactor: SecretRedactor, text: string): string {
  return sanitizeTerminalText(redactor.redactString(text).value);
}

function isValidSnapshotShape(value: unknown): value is StudioSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (!rec.stats || typeof rec.stats !== 'object' || Array.isArray(rec.stats)) {
    return false;
  }
  if (!Array.isArray(rec.servers)) {
    return false;
  }
  const stats = rec.stats as Record<string, unknown>;
  return (
    typeof stats.activeSchemaTokens === 'number' &&
    typeof stats.savedSchemaTokens === 'number' &&
    typeof stats.totalCallTokens === 'number' &&
    typeof stats.totalRpcEvents === 'number' &&
    typeof stats.redactedSecretsCount === 'number' &&
    typeof stats.blockedCallsCount === 'number' &&
    typeof stats.activeSessionsCount === 'number' &&
    typeof stats.pendingApprovalsCount === 'number' &&
    typeof stats.serversCount === 'number'
  );
}

function fetchDaemonSnapshot(meta: DaemonMeta, timeoutMs = 1_500): Promise<StudioSnapshot | undefined> {
  return new Promise((resolveSnap) => {
    let settled = false;
    const finish = (snap?: StudioSnapshot) => {
      if (!settled) {
        settled = true;
        resolveSnap(snap);
      }
    };

    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: meta.port,
        path: '/api/snapshot',
        method: 'GET',
        agent: false,
        timeout: timeoutMs,
        headers: {
          Host: `127.0.0.1:${meta.port}`,
          Authorization: `Bearer ${meta.token}`,
          Connection: 'close',
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish(undefined);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_SNAPSHOT_RESPONSE_BYTES) {
            req.destroy();
            finish(undefined);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) {
            return;
          }
          try {
            const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(isValidSnapshotShape(parsed) ? parsed : undefined);
          } catch {
            finish(undefined);
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish(undefined);
    });
    req.on('error', () => {
      finish(undefined);
    });
    req.end();
  });
}

function summarizeConfigs(configs: readonly InspectedConfigFile[]): {
  discoveredFiles: number;
  wrappedServers: number;
  unwrappedServers: number;
  skippedRemoteServers: number;
  invalidServers: number;
  parseErrors: number;
} {
  let discoveredFiles = 0;
  let wrappedServers = 0;
  let unwrappedServers = 0;
  let skippedRemoteServers = 0;
  let invalidServers = 0;
  let parseErrors = 0;

  for (const cfg of configs) {
    if (!cfg.exists) {
      continue;
    }
    discoveredFiles += 1;
    if (cfg.parseError) {
      parseErrors += 1;
      continue;
    }
    for (const srv of cfg.servers) {
      if (srv.status === 'wrapped') {
        wrappedServers += 1;
      } else if (srv.status === 'unwrapped') {
        unwrappedServers += 1;
      } else if (srv.status === 'skipped_remote') {
        skippedRemoteServers += 1;
      } else if (srv.status === 'invalid') {
        invalidServers += 1;
      }
    }
  }

  return {
    discoveredFiles,
    wrappedServers,
    unwrappedServers,
    skippedRemoteServers,
    invalidServers,
    parseErrors,
  };
}

function isAbsoluteAnyPlatform(filePath: string): boolean {
  return isAbsolute(filePath) || WINDOWS_ABS_PATH_REGEX.test(filePath);
}

function isBrokenWrappedCommand(command: string, args: readonly string[] = []): boolean {
  if (isAbsoluteAnyPlatform(command) && !existsSync(command)) {
    return true;
  }
  const base = basename(command.replace(/\\/g, '/')).toLowerCase();
  if ((base === 'node' || base === 'node.exe') && args[0] && isAbsoluteAnyPlatform(args[0])) {
    if (!existsSync(args[0])) {
      return true;
    }
  }
  return false;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return '0';
  }
  if (tokens < 1_000) {
    return String(Math.round(tokens));
  }
  if (tokens < 1_000_000) {
    return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
}

export async function runStatusCommand(options: StatusCommandOptions): Promise<number> {
  const redactor = new SecretRedactor();
  const safe = (value: string) => sanitizeOutput(redactor, value);

  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const visorHome = resolveVisorHome(options.env, options.homeDir);
  const paths = getVisorPaths(visorHome, platform);

  const meta = readDaemonMeta(paths.daemonMetaFile);
  const daemonOnline = meta ? await probeDaemonHealth(meta, 750) : false;
  const snapshot = daemonOnline && meta ? await fetchDaemonSnapshot(meta) : undefined;

  const loadedPolicies = loadPolicyConfig({
    policiesFile: paths.policiesFile,
    env: options.env,
  });
  const disabledToolsCount = Object.values(loadedPolicies.config.disabledTools).reduce(
    (sum, list) => sum + list.length,
    0,
  );

  const configs = inspectAllAgentConfigs({
    env: options.env,
    homeDir: options.homeDir,
    cwd,
    platform,
  });
  const configSummary = summarizeConfigs(configs);
  const shim = inspectLocalShim(paths, platform);

  const payload = {
    version: CTX_VISOR_VERSION,
    stateDir: safe(paths.homeDir),
    daemon: daemonOnline && meta
      ? {
          status: 'running',
          pid: meta.pid,
          host: meta.host,
          port: meta.port,
          startedAt: meta.startedAt,
          version: meta.version,
        }
      : {
          status: 'stopped',
        },
    shim: {
      installed: shim.exists,
      healthy: shim.exists && shim.executable && shim.targetsExist,
      path: safe(shim.shimPath),
      ephemeralWarning: shim.ephemeralWarning ? safe(shim.ephemeralWarning) : undefined,
    },
    policies: {
      exists: loadedPolicies.exists,
      corrupted: loadedPolicies.corrupted,
      disabledToolsCount,
      rulesCount: loadedPolicies.config.rules.length,
      customRedactionPatternsCount: loadedPolicies.config.customRedactionPatterns.length,
    },
    configs: configSummary,
    telemetry: snapshot?.stats ?? null,
    servers: snapshot?.servers ?? [],
  };

  if (options.json) {
    options.io.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }

  const lines: string[] = [
    `ctx-visor v${CTX_VISOR_VERSION} (${safe(paths.homeDir)})`,
    `Daemon:  ${
      daemonOnline && meta
        ? `running on http://${meta.host}:${meta.port} (pid ${meta.pid})`
        : 'stopped (run "ctx-visor ui" to launch Web Studio)'
    }`,
    `Shim:    ${
      shim.exists && shim.executable && shim.targetsExist
        ? `ready (${safe(shim.shimPath)})`
        : shim.exists
          ? `broken (${safe(shim.error ?? 're-run ctx-visor init')})`
          : 'not installed (run "ctx-visor init")'
    }`,
    `Configs: ${configSummary.wrappedServers} wrapped, ${configSummary.unwrappedServers} unwrapped, ${configSummary.skippedRemoteServers} remote skipped${configSummary.invalidServers > 0 ? `, ${configSummary.invalidServers} invalid` : ''} across ${configSummary.discoveredFiles} file(s)`,
    `Policy:  ${disabledToolsCount} muted tool(s), ${loadedPolicies.config.rules.length} custom rule(s), ${loadedPolicies.config.customRedactionPatterns.length} custom secret pattern(s)`,
  ];

  if (shim.ephemeralWarning) {
    lines.push(`Warning: ${safe(shim.ephemeralWarning)}`);
  }

  if (snapshot) {
    const s = snapshot.stats;
    lines.push(
      '',
      'Live Telemetry (o200k_base):',
      `  Active Schema Tax:  ${formatCompactTokens(s.activeSchemaTokens)} tokens (${s.serversCount} servers)`,
      `  Saved Schema Tax:   ${formatCompactTokens(s.savedSchemaTokens)} tokens`,
      `  MCP Call Tokens:    ${formatCompactTokens(s.totalCallTokens)} tokens${s.totalCallsCount === undefined ? '' : ` (${s.totalCallsCount} calls)`}`,
      `  Secrets Redacted:   ${s.redactedSecretsCount}`,
      `  Blocked Calls:      ${s.blockedCallsCount}`,
      `  Active Sessions:    ${s.activeSessionsCount} (${s.pendingApprovalsCount} pending approvals)`,
    );
    if (snapshot.servers.length > 0) {
      lines.push('', 'Servers:');
      for (const srv of snapshot.servers) {
        lines.push(
          `  - ${safe(srv.serverName)}: ${srv.activeToolsCount}/${srv.totalToolsCount} tools | schema ${formatCompactTokens(srv.activeSchemaTokens)} (saved ${formatCompactTokens(srv.savedSchemaTokens)}) | calls ${srv.totalCalls} | redacted ${srv.redactedSecretsCount}`,
        );
      }
    }
  }

  options.io.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

export function isSupportedNodeVersion(nodeVersion: string): {
  supported: boolean;
  needsExperimentalSqlite: boolean;
} {
  const [majorStr, minorStr] = nodeVersion.replace(/^v/, '').split('.');
  const major = Number(majorStr);
  const minor = Number(minorStr);
  if (!Number.isInteger(major) || !Number.isInteger(minor)) {
    return { supported: false, needsExperimentalSqlite: false };
  }
  const supported = major > 22 || (major === 22 && minor >= 5);
  const needsExperimentalSqlite =
    (major === 22 && minor < 13) || (major === 23 && minor < 4);
  return { supported, needsExperimentalSqlite };
}

export async function runDoctorCommand(options: DoctorCommandOptions): Promise<number> {
  const redactor = new SecretRedactor();
  const safe = (value: string) => sanitizeOutput(redactor, value);

  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const visorHome = resolveVisorHome(options.env, options.homeDir);
  const paths = getVisorPaths(visorHome, platform);

  const checks: DoctorCheckItem[] = [];

  const nodeCheck = isSupportedNodeVersion(nodeVersion);
  checks.push({
    id: 'node_runtime',
    label: 'Node.js Runtime',
    status: nodeCheck.supported ? 'pass' : 'fail',
    message: safe(
      nodeCheck.supported
        ? nodeCheck.needsExperimentalSqlite
          ? `Node v${nodeVersion} (>=22.5.0; daemon uses --experimental-sqlite automatically).`
          : `Node v${nodeVersion} (native node:sqlite supported).`
        : `Node v${nodeVersion} is unsupported; ctx-visor requires Node.js >= 22.5.0.`,
    ),
  });

  if (!existsSync(paths.homeDir)) {
    checks.push({
      id: 'state_home',
      label: 'State Directory',
      status: 'warn',
      message: safe(
        `${paths.homeDir} does not exist yet (created automatically on first init/wrap/ui).`,
      ),
    });
  } else {
    let writable = true;
    try {
      accessSync(paths.homeDir, fsConstants.R_OK | fsConstants.W_OK);
    } catch {
      writable = false;
    }

    if (!writable) {
      checks.push({
        id: 'state_home',
        label: 'State Directory',
        status: 'fail',
        message: safe(`${paths.homeDir} is not readable/writable by the current user.`),
      });
    } else if (platform !== 'win32') {
      const mode = statSync(paths.homeDir).mode & 0o777;
      const overlyOpen = (mode & 0o077) !== 0;
      checks.push({
        id: 'state_home',
        label: 'State Directory',
        status: overlyOpen ? 'warn' : 'pass',
        message: safe(
          overlyOpen
            ? `${paths.homeDir} has permissive mode 0o${mode.toString(8)} (recommended 0o700).`
            : `${paths.homeDir} is writable with mode 0o${mode.toString(8)}.`,
        ),
      });
    } else {
      checks.push({
        id: 'state_home',
        label: 'State Directory',
        status: 'pass',
        message: safe(`${paths.homeDir} is readable and writable.`),
      });
    }
  }

  const loadedPolicies = loadPolicyConfig({
    policiesFile: paths.policiesFile,
    env: options.env,
  });
  const sanitizedWarnings = loadedPolicies.warnings.map((w) => safe(w));
  if (loadedPolicies.corrupted) {
    checks.push({
      id: 'policies',
      label: 'Policy Configuration',
      status: 'fail',
      message: `Corrupted policies.json (${sanitizedWarnings.join('; ')}).`,
    });
  } else if (sanitizedWarnings.length > 0) {
    checks.push({
      id: 'policies',
      label: 'Policy Configuration',
      status: 'warn',
      message: sanitizedWarnings.join('; '),
    });
  } else {
    checks.push({
      id: 'policies',
      label: 'Policy Configuration',
      status: 'pass',
      message: loadedPolicies.exists
        ? `Valid policies.json (${loadedPolicies.config.rules.length} rules, ${loadedPolicies.config.customRedactionPatterns.length} custom patterns).`
        : 'Using safe default policies (policies.json not created yet).',
    });
  }

  const configs = inspectAllAgentConfigs({
    env: options.env,
    homeDir: options.homeDir,
    cwd,
    platform,
  });
  const configSummary = summarizeConfigs(configs);

  const shim = inspectLocalShim(paths, platform);
  if (shim.exists && shim.executable && shim.targetsExist) {
    checks.push({
      id: 'local_shim',
      label: 'Local Fast Shim',
      status: shim.ephemeralWarning ? 'warn' : 'pass',
      message: safe(
        shim.ephemeralWarning
          ? `Ready at ${shim.shimPath}, but ${shim.ephemeralWarning}`
          : `Ready at ${shim.shimPath}.`,
      ),
    });
  } else if (configSummary.wrappedServers > 0) {
    checks.push({
      id: 'local_shim',
      label: 'Local Fast Shim',
      status: 'fail',
      message: safe(
        `${shim.error ?? 'Missing local shim'} (${configSummary.wrappedServers} wrapped server(s) may depend on it).`,
      ),
    });
  } else {
    checks.push({
      id: 'local_shim',
      label: 'Local Fast Shim',
      status: 'warn',
      message: safe(shim.error ?? `Not installed yet (${shim.shimPath}). Run "ctx-visor init".`),
    });
  }

  const meta = readDaemonMeta(paths.daemonMetaFile);
  const daemonHealthy = meta ? await probeDaemonHealth(meta, 750) : false;
  const lock = readDaemonLock(paths.daemonLockFile);
  if (daemonHealthy && meta) {
    checks.push({
      id: 'daemon',
      label: 'Local Daemon',
      status: 'pass',
      message: `Healthy on http://${meta.host}:${meta.port} (pid ${meta.pid}).`,
    });
  } else if (lock && !isLockWithinActiveStartupWindow(lock)) {
    checks.push({
      id: 'daemon',
      label: 'Local Daemon',
      status: 'warn',
      message: `Stopped with stale daemon.lock (pid ${lock.pid}); will be evicted automatically on next start.`,
    });
  } else {
    checks.push({
      id: 'daemon',
      label: 'Local Daemon',
      status: 'warn',
      message:
        'Not running (starts automatically when wrapped MCP servers or "ctx-visor ui" launch).',
    });
  }

  const brokenWrappedShims: string[] = [];
  const invalidServerLabels: string[] = [];
  for (const cfg of configs) {
    if (!cfg.exists || cfg.parseError) {
      continue;
    }
    for (const srv of cfg.servers) {
      if (srv.status === 'invalid') {
        invalidServerLabels.push(`${cfg.target.agent}:${srv.serverName}`);
      } else if (srv.status === 'wrapped' && srv.command) {
        if (isBrokenWrappedCommand(srv.command, srv.args)) {
          brokenWrappedShims.push(`${cfg.target.agent}:${srv.serverName}`);
        }
      }
    }
  }

  if (configSummary.parseErrors > 0) {
    checks.push({
      id: 'agent_configs',
      label: 'Agent MCP Configs',
      status: 'fail',
      message: `${configSummary.parseErrors} config file(s) failed to parse (${configSummary.discoveredFiles} discovered).`,
    });
  } else if (configSummary.invalidServers > 0) {
    checks.push({
      id: 'agent_configs',
      label: 'Agent MCP Configs',
      status: 'fail',
      message: safe(
        `${configSummary.invalidServers} server entry(s) have invalid or unsupported MCP config (${invalidServerLabels.join(', ')}).`,
      ),
    });
  } else if (brokenWrappedShims.length > 0) {
    checks.push({
      id: 'agent_configs',
      label: 'Agent MCP Configs',
      status: 'fail',
      message: safe(
        `Wrapped servers point to a missing wrapper executable: ${brokenWrappedShims.join(', ')}. Run "ctx-visor init". If this check still fails, run "ctx-visor restore --all" and then "ctx-visor init".`,
      ),
    });
  } else if (configSummary.discoveredFiles === 0) {
    checks.push({
      id: 'agent_configs',
      label: 'Agent MCP Configs',
      status: 'warn',
      message: 'No local Codex, Claude Code, Cursor, or Claude Desktop MCP config files found.',
    });
  } else {
    checks.push({
      id: 'agent_configs',
      label: 'Agent MCP Configs',
      status: configSummary.unwrappedServers > 0 ? 'warn' : 'pass',
      message: `${configSummary.wrappedServers} wrapped, ${configSummary.unwrappedServers} unwrapped, ${configSummary.skippedRemoteServers} remote skipped across ${configSummary.discoveredFiles} file(s).`,
    });
  }

  const hasFailure = checks.some((c) => c.status === 'fail');

  if (options.json) {
    options.io.stdout.write(
      `${JSON.stringify({ ok: !hasFailure, version: CTX_VISOR_VERSION, checks }, null, 2)}\n`,
    );
    return hasFailure ? 1 : 0;
  }

  options.io.stdout.write(`ctx-visor doctor (v${CTX_VISOR_VERSION})\n`);
  for (const item of checks) {
    const badge = item.status === 'pass' ? '[PASS]' : item.status === 'warn' ? '[WARN]' : '[FAIL]';
    options.io.stdout.write(`  ${badge} ${item.label}: ${item.message}\n`);
  }

  return hasFailure ? 1 : 0;
}
