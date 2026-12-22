import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { Socket } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getVisorPaths, resolveVisorHome } from '../shared/paths.js';
import { isProcessAlive } from '../shared/process-utils.js';
import type { DaemonMeta } from '../shared/protocol.js';
import {
  isLockWithinActiveStartupWindow,
  probeDaemonHealth,
  readDaemonLock,
  readDaemonMeta,
  releaseDaemonLockIfOwned,
  tryAcquireDaemonLock,
} from './lock-manager.js';

const DEFAULT_STARTUP_TIMEOUT_MS = 5_000;

const ALLOWED_DAEMON_ENV_KEYS = [
  'PATH',
  'Path',
  'PATHEXT',
  'Pathext',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'NODE_ENV',
  'VITEST',
  'SystemRoot',
  'SYSTEMROOT',
  'COMSPEC',
  'ComSpec',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'NODE_EXTRA_CA_CERTS',
] as const;

function sleepDelay(ms: number, unref = false): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    if (unref) {
      timer.unref();
    }
  });
}

export function buildDaemonNodeExecArgs(
  daemonEntryPath: string,
  nodeVersion: string = process.versions.node,
): string[] {
  const [majorStr, minorStr] = nodeVersion.split('.');
  const major = Number(majorStr);
  const minor = Number(minorStr);
  // Node 22.5–22.12 and Node 23.0–23.3 required --experimental-sqlite.
  const needsExperimentalSqlite =
    (major === 22 && Number.isFinite(minor) && minor < 13) ||
    (major === 23 && Number.isFinite(minor) && minor < 4);

  return needsExperimentalSqlite
    ? ['--no-warnings', '--experimental-sqlite', daemonEntryPath]
    : ['--no-warnings', daemonEntryPath];
}

export function buildSanitizedDaemonEnv(
  sourceEnv: NodeJS.ProcessEnv,
  overrides: Record<string, string>,
): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_DAEMON_ENV_KEYS) {
    if (sourceEnv[key] !== undefined) {
      cleanEnv[key] = sourceEnv[key];
    }
  }
  for (const [key, val] of Object.entries(sourceEnv)) {
    if (key.startsWith('CTX_VISOR_') && val !== undefined) {
      cleanEnv[key] = val;
    }
  }
  for (const [key, val] of Object.entries(overrides)) {
    cleanEnv[key] = val;
  }
  return cleanEnv;
}

export function resolveDaemonEntryScript(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(currentDir, 'daemon-entry.js'),
    resolve(currentDir, '../daemon-entry.js'),
    resolve(currentDir, '../../dist/daemon-entry.js'),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error('Built daemon-entry.js was not found. Run "pnpm build" first.');
}

export interface EnsureDaemonOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  port?: number;
  idleExitMs?: number;
  /** Stop the spawned daemon as soon as this process is gone, even if it was killed. */
  exitWithOwner?: boolean;
  daemonEntryPath?: string;
  startupTimeoutMs?: number;
  unrefTimers?: boolean;
}

export async function ensureDaemonRunning(options: EnsureDaemonOptions = {}): Promise<DaemonMeta> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? resolveVisorHome(env);
  const paths = getVisorPaths(homeDir);
  const timeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const deadline = Date.now() + Math.max(500, timeoutMs);

  const existing = readDaemonMeta(paths.daemonMetaFile);
  if (existing && (await probeDaemonHealth(existing))) {
    return existing;
  }

  mkdirSync(homeDir, { recursive: true, mode: 0o700 });

  let spawnedBySelf = false;
  let ownedSpawnerNonce: string | undefined;
  let pollDelayMs = 25;

  try {
    while (Date.now() < deadline) {
      const meta = readDaemonMeta(paths.daemonMetaFile);
      if (meta && (await probeDaemonHealth(meta))) {
        ownedSpawnerNonce = undefined;
        return meta;
      }

      if (!spawnedBySelf) {
        const currentLock = readDaemonLock(paths.daemonLockFile);
        const lockActivelyBooting = isLockWithinActiveStartupWindow(currentLock);

        if (!lockActivelyBooting) {
          const claim = tryAcquireDaemonLock(paths.daemonLockFile, 'spawner');
          if (claim.acquired) {
            spawnedBySelf = true;
            ownedSpawnerNonce = claim.nonce;
            try {
              const entryScript = options.daemonEntryPath ?? resolveDaemonEntryScript();
              const envOverrides: Record<string, string> = {
                CTX_VISOR_HOME: homeDir,
                CTX_VISOR_LOCK_NONCE: claim.nonce,
              };
              if (options.port !== undefined) {
                envOverrides.CTX_VISOR_DAEMON_PORT = String(options.port);
              }
              if (options.idleExitMs !== undefined) {
                envOverrides.CTX_VISOR_DAEMON_IDLE_EXIT_MS = String(options.idleExitMs);
              }
              if (options.exitWithOwner) {
                envOverrides.CTX_VISOR_DAEMON_EXIT_WITH_OWNER = '1';
              }

              const child = spawn(
                process.execPath,
                buildDaemonNodeExecArgs(entryScript),
                {
                  cwd: homeDir,
                  env: buildSanitizedDaemonEnv(env, envOverrides),
                  // Nothing is written to this pipe. The OS closes it when this process ends,
                  // however it ends, and that tells the daemon to stop.
                  stdio: [options.exitWithOwner ? 'pipe' : 'ignore', 'ignore', 'ignore'],
                  detached: true,
                  windowsHide: true,
                },
              );

              child.on('error', () => {
                releaseDaemonLockIfOwned(paths.daemonLockFile, ownedSpawnerNonce);
                ownedSpawnerNonce = undefined;
                spawnedBySelf = false;
              });

              child.on('exit', (code) => {
                if (code !== 0) {
                  releaseDaemonLockIfOwned(paths.daemonLockFile, ownedSpawnerNonce);
                  ownedSpawnerNonce = undefined;
                  spawnedBySelf = false;
                }
              });

              child.unref();
              (child.stdin as Socket | null)?.unref();
            } catch (spawnErr) {
              releaseDaemonLockIfOwned(paths.daemonLockFile, ownedSpawnerNonce);
              ownedSpawnerNonce = undefined;
              throw spawnErr;
            }
          }
        }
      }

      await sleepDelay(pollDelayMs, options.unrefTimers === true);
      pollDelayMs = Math.min(120, Math.round(pollDelayMs * 1.35));
    }

    const finalMeta = readDaemonMeta(paths.daemonMetaFile);
    if (finalMeta && (await probeDaemonHealth(finalMeta))) {
      ownedSpawnerNonce = undefined;
      return finalMeta;
    }

    throw new Error(`Timed out waiting for local ctx-visor daemon in ${homeDir}.`);
  } finally {
    if (ownedSpawnerNonce) {
      releaseDaemonLockIfOwned(paths.daemonLockFile, ownedSpawnerNonce);
    }
  }
}

function sendShutdownRequest(meta: DaemonMeta, timeoutMs = 1_000): Promise<boolean> {
  return new Promise<boolean>((resolveReq) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (!settled) {
        settled = true;
        resolveReq(ok);
      }
    };

    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: meta.port,
        path: '/api/shutdown',
        method: 'POST',
        agent: false,
        timeout: timeoutMs,
        headers: {
          Host: `127.0.0.1:${meta.port}`,
          Authorization: `Bearer ${meta.token}`,
          'Content-Type': 'application/json',
          'Content-Length': '2',
          Connection: 'close',
        },
      },
      (res) => {
        res.resume();
        finish(res.statusCode === 200);
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish(false);
    });
    req.on('error', () => {
      finish(false);
    });
    req.end('{}');
  });
}

export async function stopRunningDaemon(
  options: { env?: NodeJS.ProcessEnv; homeDir?: string; timeoutMs?: number } = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? resolveVisorHome(env);
  const paths = getVisorPaths(homeDir);
  const meta = readDaemonMeta(paths.daemonMetaFile);

  if (!meta) {
    return false;
  }

  // Cryptographically verify daemon identity before sending shutdown or signals so
  // stale metadata pointing at a recycled OS PID can never signal an unrelated process.
  const verifiedOwnedDaemon = await probeDaemonHealth(meta, 600);
  if (!verifiedOwnedDaemon) {
    if (!isProcessAlive(meta.pid)) {
      try {
        unlinkSync(paths.daemonMetaFile);
      } catch {
        // Already removed.
      }
    }
    return false;
  }

  const shutdownAccepted = await sendShutdownRequest(meta);

  const deadline = Date.now() + (options.timeoutMs ?? 3_000);
  while (Date.now() < deadline) {
    if (!isProcessAlive(meta.pid)) {
      return true;
    }
    await sleepDelay(25, false);
  }

  if (!shutdownAccepted) {
    return false;
  }

  try {
    process.kill(meta.pid, 'SIGTERM');
  } catch {
    return true;
  }

  const hardDeadline = Date.now() + 1_000;
  while (Date.now() < hardDeadline) {
    if (!isProcessAlive(meta.pid)) {
      return true;
    }
    await sleepDelay(25, false);
  }

  return !isProcessAlive(meta.pid);
}
