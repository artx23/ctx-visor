import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname } from 'node:path';
import { getErrnoCode } from '../shared/errors.js';
import { isProcessAlive } from '../shared/process-utils.js';
import type { DaemonMeta } from '../shared/protocol.js';

export interface DaemonLockPayload {
  pid: number;
  nonce: string;
  timestamp: number;
  role: 'spawner' | 'daemon';
}

export const STARTUP_LOCK_TTL_MS = 10_000;
const WIN32_RENAME_BACKOFF_MS = [5, 15, 30, 60] as const;
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const sharedSleep = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms > 0) {
    Atomics.wait(sharedSleep, 0, 0, ms);
  }
}

function renameWithWin32Retry(tempFile: string, targetFile: string): void {
  const maxAttempts = process.platform === 'win32' ? WIN32_RENAME_BACKOFF_MS.length + 1 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      renameSync(tempFile, targetFile);
      return;
    } catch (error: unknown) {
      const code = getErrnoCode(error) ?? '';
      if (attempt < maxAttempts && TRANSIENT_FS_CODES.has(code)) {
        sleepSync(WIN32_RENAME_BACKOFF_MS[attempt - 1] ?? 25);
        continue;
      }
      throw error;
    }
  }
}

function writeAtomicJsonFile(targetFile: string, data: unknown): void {
  mkdirSync(dirname(targetFile), { recursive: true, mode: 0o700 });
  const tempFile = `${targetFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tempFile, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      try {
        chmodSync(tempFile, 0o600);
      } catch {
        // Ignore chmod error.
      }
    }
    renameWithWin32Retry(tempFile, targetFile);
  } finally {
    if (existsSync(tempFile)) {
      try {
        unlinkSync(tempFile);
      } catch {
        // Ignore cleanup failure.
      }
    }
  }
}

// Publishes a pre-written lock file atomically via hard-link (`EEXIST` on collision),
// ensuring no contender ever observes an empty or partially written `daemon.lock`.
function tryPublishCompleteLock(lockFile: string, payload: DaemonLockPayload): boolean {
  mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
  const tempFile = `${lockFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tempFile, `${JSON.stringify(payload)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    linkSync(tempFile, lockFile);
    return true;
  } catch (error: unknown) {
    if (getErrnoCode(error) === 'EEXIST') {
      return false;
    }
    throw error;
  } finally {
    try {
      unlinkSync(tempFile);
    } catch {
      // Temp file cleanup.
    }
  }
}

export function readDaemonLock(lockFile: string): DaemonLockPayload | undefined {
  try {
    const raw = readFileSync(lockFile, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as Record<string, unknown>).pid === 'number' &&
      typeof (parsed as Record<string, unknown>).nonce === 'string' &&
      typeof (parsed as Record<string, unknown>).timestamp === 'number'
    ) {
      const rec = parsed as Record<string, unknown>;
      return {
        pid: rec.pid as number,
        nonce: rec.nonce as string,
        timestamp: rec.timestamp as number,
        role: rec.role === 'daemon' ? 'daemon' : 'spawner',
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function isLockWithinActiveStartupWindow(
  lock: DaemonLockPayload | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!lock) {
    return false;
  }
  // Never treat PID 1 (`init` / `launchd`) as an owned daemon lock unless this process is PID 1 in a container.
  if (lock.pid === 1 && process.pid !== 1) {
    return false;
  }
  if (!isProcessAlive(lock.pid)) {
    return false;
  }
  return nowMs - lock.timestamp < STARTUP_LOCK_TTL_MS;
}

export function tryAcquireDaemonLock(
  lockFile: string,
  role: 'spawner' | 'daemon',
  options: { handoffNonce?: string; forceEvictStale?: boolean } = {},
): { acquired: boolean; nonce: string } {
  const nonce = randomUUID();
  const payload: DaemonLockPayload = {
    pid: process.pid,
    nonce,
    timestamp: Date.now(),
    role,
  };

  if (tryPublishCompleteLock(lockFile, payload)) {
    return { acquired: true, nonce };
  }

  const existing = readDaemonLock(lockFile);
  if (existing && role === 'daemon' && options.handoffNonce && existing.nonce === options.handoffNonce) {
    writeAtomicJsonFile(lockFile, payload);
    return { acquired: true, nonce };
  }

  if (!options.forceEvictStale && isLockWithinActiveStartupWindow(existing)) {
    return { acquired: false, nonce: '' };
  }

  const evictGuardDir = `${lockFile}.evict`;
  let holdsEvictGuard = false;

  try {
    mkdirSync(evictGuardDir, { mode: 0o700 });
    holdsEvictGuard = true;
  } catch (error: unknown) {
    if (getErrnoCode(error) === 'EEXIST') {
      try {
        const st = statSync(evictGuardDir);
        if (Date.now() - st.mtimeMs > 5_000) {
          rmdirSync(evictGuardDir);
          mkdirSync(evictGuardDir, { mode: 0o700 });
          holdsEvictGuard = true;
        }
      } catch {
        // Another contender holds the eviction guard.
      }
    }
  }

  if (!holdsEvictGuard) {
    return { acquired: false, nonce: '' };
  }

  try {
    const rechecked = readDaemonLock(lockFile);
    if (!options.forceEvictStale && isLockWithinActiveStartupWindow(rechecked)) {
      return { acquired: false, nonce: '' };
    }

    if (existsSync(lockFile)) {
      try {
        unlinkSync(lockFile);
      } catch {
        return { acquired: false, nonce: '' };
      }
    }

    if (tryPublishCompleteLock(lockFile, payload)) {
      return { acquired: true, nonce };
    }

    return { acquired: false, nonce: '' };
  } finally {
    try {
      rmdirSync(evictGuardDir);
    } catch {
      // Ignore cleanup race.
    }
  }
}

export function releaseDaemonLockIfOwned(lockFile: string, expectedNonce: string | undefined): void {
  if (!expectedNonce) {
    return;
  }
  try {
    const current = readDaemonLock(lockFile);
    if (current && current.nonce === expectedNonce) {
      unlinkSync(lockFile);
    }
  } catch {
    // Already cleaned up.
  }
}

export function writeDaemonMetaAtomic(metaFile: string, meta: DaemonMeta): void {
  writeAtomicJsonFile(metaFile, meta);
}

export function readDaemonMeta(metaFile: string): DaemonMeta | undefined {
  try {
    const raw = readFileSync(metaFile, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return undefined;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.pid !== 'number' ||
      rec.host !== '127.0.0.1' ||
      typeof rec.port !== 'number' ||
      rec.port <= 0 ||
      rec.port > 65_535 ||
      typeof rec.token !== 'string' ||
      rec.token.length < 16 ||
      typeof rec.startedAt !== 'string' ||
      typeof rec.version !== 'string'
    ) {
      return undefined;
    }
    return {
      pid: rec.pid,
      host: '127.0.0.1',
      port: rec.port,
      token: rec.token,
      startedAt: rec.startedAt,
      version: rec.version,
    };
  } catch {
    return undefined;
  }
}

export function removeDaemonMetaIfOwned(metaFile: string, expectedPid: number = process.pid): void {
  try {
    const current = readDaemonMeta(metaFile);
    if (current && current.pid === expectedPid) {
      unlinkSync(metaFile);
    }
  } catch {
    // Already removed.
  }
}

export function probeDaemonHealth(meta: DaemonMeta, timeoutMs = 450): Promise<boolean> {
  if (!isProcessAlive(meta.pid)) {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };

    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: meta.port,
        path: '/api/health',
        method: 'GET',
        // Bypass global env proxy (`NODE_USE_ENV_PROXY` / `HTTP_PROXY`) so Bearer tokens never leave loopback.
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
          finish(false);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total <= 16_384) {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              ok?: boolean;
              pid?: number;
            };
            finish(body.ok === true && body.pid === meta.pid);
          } catch {
            finish(false);
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish(false);
    });
    req.on('error', () => {
      finish(false);
    });
    req.end();
  });
}
