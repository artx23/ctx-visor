import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { getErrnoCode } from '../shared/errors.js';

const WIN32_RENAME_BACKOFF_MS = [5, 15, 30, 60] as const;
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const DEFAULT_MAX_READ_BYTES = 10 * 1024 * 1024;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms > 0) {
    Atomics.wait(sleepBuffer, 0, 0, ms);
  }
}

export function sha256Buffer(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export type FileReadOutcome =
  | { status: 'ok'; bytes: Buffer; mode: number; resolvedPath: string }
  | { status: 'missing' }
  | { status: 'error'; code: string; message: string };

export function readRegularFileOutcome(
  filePath: string,
  options: { maxBytes?: number; followSymlinks?: boolean; restrictWithinDir?: string } = {},
): FileReadOutcome {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_READ_BYTES;
  const followSymlinks = options.followSymlinks !== false;

  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() && !followSymlinks) {
      return {
        status: 'error',
        code: 'ELOOP',
        message: 'Refusing to read symbolic link in restricted location.',
      };
    }

    const resolvedPath = realpathSync(filePath);

    if (options.restrictWithinDir) {
      const canonicalRoot = realpathSync(options.restrictWithinDir);
      if (resolvedPath !== canonicalRoot && !resolvedPath.startsWith(`${canonicalRoot}${sep}`)) {
        return {
          status: 'error',
          code: 'EPERM',
          message: 'Project config resolves outside the workspace directory.',
        };
      }
    }

    const st = statSync(resolvedPath);
    if (!st.isFile()) {
      return {
        status: 'error',
        code: 'EINVAL',
        message: 'Target path is not a regular file.',
      };
    }
    if (st.size > maxBytes) {
      return {
        status: 'error',
        code: 'EFBIG',
        message: `File exceeds maximum supported size (${maxBytes} bytes).`,
      };
    }

    const bytes = readFileSync(resolvedPath);
    return {
      status: 'ok',
      bytes,
      mode: st.mode & 0o777,
      resolvedPath,
    };
  } catch (err: unknown) {
    const code = getErrnoCode(err) ?? 'EIO';
    if (code === 'ENOENT') {
      return { status: 'missing' };
    }
    return {
      status: 'error',
      code,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export function decodeStrictUtf8(bytes: Buffer): { ok: true; text: string } | { ok: false } {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    return { ok: false };
  }
  return { ok: true, text };
}

export function resolveWriteTargetPath(
  filePath: string,
  options: { followSymlinks?: boolean; restrictWithinDir?: string } = {},
): {
  targetPath: string;
  mode: number | undefined;
} {
  const followSymlinks = options.followSymlinks === true;

  try {
    const lst = lstatSync(filePath);
    const resolved = realpathSync(filePath);
    if (options.restrictWithinDir) {
      const canonicalRoot = realpathSync(options.restrictWithinDir);
      if (resolved !== canonicalRoot && !resolved.startsWith(`${canonicalRoot}${sep}`)) {
        throw new Error('Project config resolves outside the workspace directory.');
      }
    }

    if (lst.isSymbolicLink()) {
      if (!followSymlinks) {
        throw new Error(`Refusing to write through symbolic link: ${filePath}`);
      }
      const st = statSync(resolved);
      if (!st.isFile()) {
        throw new Error('Symbolic link target is not a regular file.');
      }
      return { targetPath: resolved, mode: st.mode & 0o777 };
    }

    if (!lst.isFile()) {
      throw new Error('Write destination exists and is not a regular file.');
    }
    return { targetPath: resolved, mode: lst.mode & 0o777 };
  } catch (err: unknown) {
    if (getErrnoCode(err) === 'ENOENT') {
      return { targetPath: resolve(filePath), mode: undefined };
    }
    throw err;
  }
}

function tryFsyncParentDir(dirPath: string): void {
  if (process.platform === 'win32') {
    return;
  }
  let dirFd: number | undefined;
  try {
    dirFd = openSync(dirPath, fsConstants.O_RDONLY);
    fsyncSync(dirFd);
  } catch {
    // Some virtual or sandboxed filesystems do not support fsync on directories.
  } finally {
    if (dirFd !== undefined) {
      try {
        closeSync(dirFd);
      } catch {
        // Descriptor already closed.
      }
    }
  }
}

export function writeFileAtomic(
  filePath: string,
  content: Buffer | string,
  options: {
    mode?: number;
    dirMode?: number;
    followSymlinks?: boolean;
    restrictWithinDir?: string;
  } = {},
): void {
  const { targetPath, mode: existingMode } = resolveWriteTargetPath(filePath, {
    followSymlinks: options.followSymlinks,
    restrictWithinDir: options.restrictWithinDir,
  });
  const effectiveMode = (options.mode ?? existingMode ?? 0o600) & 0o777;
  const parentDir = dirname(targetPath);

  mkdirSync(parentDir, { recursive: true, mode: options.dirMode ?? 0o700 });

  const tempPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(
      tempPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      effectiveMode,
    );
    writeFileSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    if (process.platform !== 'win32') {
      try {
        chmodSync(tempPath, effectiveMode);
      } catch {
        // Ignore chmod errors on restricted filesystems.
      }
    }

    const maxAttempts = process.platform === 'win32' ? WIN32_RENAME_BACKOFF_MS.length + 1 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        renameSync(tempPath, targetPath);
        tryFsyncParentDir(parentDir);
        return;
      } catch (err: unknown) {
        const code = getErrnoCode(err) ?? '';
        if (attempt < maxAttempts && TRANSIENT_FS_CODES.has(code)) {
          sleepSync(WIN32_RENAME_BACKOFF_MS[attempt - 1] ?? 25);
          continue;
        }
        throw err;
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Descriptor already closed.
      }
    }
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Best-effort temp file removal.
      }
    }
  }
}
