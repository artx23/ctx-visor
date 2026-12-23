import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import type { VisorPaths } from '../shared/paths.js';
import {
  decodeStrictUtf8,
  readRegularFileOutcome,
  resolveWriteTargetPath,
  sha256Buffer,
  writeFileAtomic,
} from './atomic-fs.js';
import type {
  AgentConfigTarget,
  AgentKind,
  BackupFileEntry,
  BackupManifest,
} from './types.js';
import {
  listWrappedServers,
  unwrapConfigServers,
  type ConfigUnwrapResult,
} from './unwrap-configs.js';

const SAFE_BACKUP_ID_REGEX = /^[A-Za-z0-9._-]{4,128}$/;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const VALID_AGENTS = new Set<string>(['codex', 'claude-code', 'cursor', 'claude-desktop']);

export interface PendingFilePatch {
  target: AgentConfigTarget;
  originalBytes: Buffer;
  patchedContent: string;
  wrappedServers: string[];
}

export interface RestoreEntryOutcome {
  originalPath: string;
  agent: BackupFileEntry['agent'];
  /**
   * `restored`: the backup was written back byte for byte. `unwrapped`: the config had changed
   * after `init`, so only the wrapped servers were put back.
   */
  status:
    | 'restored'
    | 'unwrapped'
    | 'already_original'
    | 'already_unwrapped'
    | 'skipped_missing'
    | 'skipped_drifted'
    | 'skipped_blocked'
    | 'would_restore'
    | 'would_unwrap'
    | 'failed';
  reason?: string;
  /** Servers that still run through ctx-visor after this step. Omitted if the step did not finish. */
  stillWrappedServers?: string[];
}

export interface RestoreSnapshotResult {
  backupId: string;
  dryRun: boolean;
  outcomes: RestoreEntryOutcome[];
  ok: boolean;
}

let lastBackupTimestampMs = 0;

function nextBackupTimestamp(): Date {
  const now = Date.now();
  const monotonicMs = now <= lastBackupTimestampMs ? lastBackupTimestampMs + 1 : now;
  lastBackupTimestampMs = monotonicMs;
  return new Date(monotonicMs);
}

function makeBackupId(timestamp: Date): string {
  const isoCompact = timestamp.toISOString().replace(/:/g, '-');
  const suffix = randomBytes(3).toString('hex');
  return `${isoCompact}-${suffix}`;
}

function makeSafeBackupFileName(index: number, target: AgentConfigTarget): string {
  const prefix = String(index).padStart(2, '0');
  const rawBase = basename(target.filePath).replace(/[^A-Za-z0-9._-]/g, '_');
  return `${prefix}-${target.agent}-${target.scope}-${rawBase}`;
}

function isSafeSingleSegment(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  );
}

function isCanonicalChildOf(parentDir: string, candidatePath: string): boolean {
  try {
    const canonicalParent = realpathSync(parentDir);
    const canonicalChild = realpathSync(candidatePath);
    return canonicalChild.startsWith(`${canonicalParent}${sep}`);
  } catch {
    return false;
  }
}

function parseBackupManifest(rawText: string, expectedDirName: string): BackupManifest | undefined {
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      rec.version !== 1 ||
      typeof rec.backupId !== 'string' ||
      rec.backupId !== expectedDirName ||
      !SAFE_BACKUP_ID_REGEX.test(rec.backupId) ||
      typeof rec.createdAt !== 'string' ||
      typeof rec.cwd !== 'string' ||
      !Array.isArray(rec.entries)
    ) {
      return undefined;
    }

    const entries: BackupFileEntry[] = [];
    const seenDestinations = new Set<string>();
    for (const item of rec.entries) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return undefined;
      }
      const entry = item as Record<string, unknown>;
      if (
        typeof entry.agent !== 'string' ||
        !VALID_AGENTS.has(entry.agent) ||
        (entry.format !== 'toml' && entry.format !== 'json') ||
        (entry.scope !== 'global' && entry.scope !== 'project') ||
        typeof entry.originalPath !== 'string' ||
        !isAbsolute(entry.originalPath) ||
        typeof entry.backupFileName !== 'string' ||
        !isSafeSingleSegment(entry.backupFileName) ||
        typeof entry.sha256Before !== 'string' ||
        !SHA256_HEX_REGEX.test(entry.sha256Before) ||
        typeof entry.sha256After !== 'string' ||
        !SHA256_HEX_REGEX.test(entry.sha256After) ||
        !Array.isArray(entry.wrappedServers)
      ) {
        return undefined;
      }

      const canonicalDest = resolve(entry.originalPath);
      if (seenDestinations.has(canonicalDest)) {
        return undefined;
      }
      seenDestinations.add(canonicalDest);

      entries.push({
        agent: entry.agent as AgentKind,
        format: entry.format,
        scope: entry.scope,
        originalPath: canonicalDest,
        backupFileName: entry.backupFileName,
        sha256Before: entry.sha256Before,
        sha256After: entry.sha256After,
        wrappedServers: entry.wrappedServers.filter((s): s is string => typeof s === 'string'),
        originalMode:
          typeof entry.originalMode === 'number' &&
          Number.isInteger(entry.originalMode) &&
          entry.originalMode >= 0
            ? entry.originalMode & 0o777
            : undefined,
      });
    }

    return {
      version: 1,
      backupId: rec.backupId,
      createdAt: rec.createdAt,
      cwd: rec.cwd,
      entries,
    };
  } catch {
    return undefined;
  }
}

/**
 * Revalidates every live config against its planned SHA-256, writes `0o600` backups first,
 * applies all patched files atomically, and publishes `manifest.json` only after every write
 * commits cleanly. If a write fails midway, already-written files are rolled back immediately.
 */
export function applyPatchesWithAtomicBackup(
  paths: VisorPaths,
  patches: readonly PendingFilePatch[],
  cwd: string = process.cwd(),
): BackupManifest {
  if (patches.length === 0) {
    throw new Error('Cannot create backup snapshot for empty patch list.');
  }

  // Verify live file hashes before modifying anything so concurrent edits are never lost.
  const prepared: Array<{
    patch: PendingFilePatch;
    targetPath: string;
    mode: number | undefined;
    shaBefore: string;
    shaAfter: string;
    backupFileName: string;
  }> = [];

  for (let i = 0; i < patches.length; i += 1) {
    const patch = patches[i]!;
    const restrictWithinDir = patch.target.scope === 'project' ? cwd : undefined;
    const liveRead = readRegularFileOutcome(patch.target.filePath, {
      followSymlinks: true,
      restrictWithinDir,
    });
    if (liveRead.status !== 'ok') {
      throw new Error(
        `Cannot apply patch to ${patch.target.filePath}: live file could not be read (${liveRead.status === 'error' ? liveRead.message : 'missing'}).`,
      );
    }

    const shaBefore = sha256Buffer(patch.originalBytes);
    const liveSha = sha256Buffer(liveRead.bytes);
    if (liveSha !== shaBefore) {
      throw new Error(
        `Configuration file ${patch.target.filePath} changed on disk while awaiting confirmation. Re-run "ctx-visor init" to avoid losing concurrent edits.`,
      );
    }

    const { targetPath, mode } = resolveWriteTargetPath(patch.target.filePath, {
      followSymlinks: true,
      restrictWithinDir,
    });
    const patchedBytes = Buffer.from(patch.patchedContent, 'utf8');
    prepared.push({
      patch,
      targetPath,
      mode,
      shaBefore,
      shaAfter: sha256Buffer(patchedBytes),
      backupFileName: makeSafeBackupFileName(i, patch.target),
    });
  }

  mkdirSync(paths.backupsDir, { recursive: true, mode: 0o700 });
  const backupTimestamp = nextBackupTimestamp();
  const backupId = makeBackupId(backupTimestamp);
  const backupDir = join(paths.backupsDir, backupId);
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  const entries: BackupFileEntry[] = [];
  for (const item of prepared) {
    const backupFilePath = join(backupDir, item.backupFileName);
    writeFileAtomic(backupFilePath, item.patch.originalBytes, {
      mode: 0o600,
      dirMode: 0o700,
      followSymlinks: false,
    });

    entries.push({
      agent: item.patch.target.agent,
      format: item.patch.target.format,
      scope: item.patch.target.scope,
      originalPath: item.targetPath,
      backupFileName: item.backupFileName,
      sha256Before: item.shaBefore,
      sha256After: item.shaAfter,
      wrappedServers: [...item.patch.wrappedServers],
      originalMode: item.mode,
    });
  }

  // Write patched configs first; roll back all written targets if any write fails.
  const writtenIndices: number[] = [];
  try {
    for (let i = 0; i < prepared.length; i += 1) {
      const item = prepared[i]!;
      const entry = entries[i]!;
      writeFileAtomic(entry.originalPath, item.patch.patchedContent, {
        mode: entry.originalMode,
        followSymlinks: false,
      });
      writtenIndices.push(i);
    }
  } catch (writeErr) {
    const rollbackErrors: string[] = [];
    for (const idx of writtenIndices.reverse()) {
      const item = prepared[idx]!;
      const entry = entries[idx]!;
      try {
        writeFileAtomic(entry.originalPath, item.patch.originalBytes, {
          mode: entry.originalMode,
          followSymlinks: false,
        });
      } catch (rbErr: unknown) {
        rollbackErrors.push(
          `${entry.originalPath}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
        );
      }
    }

    if (rollbackErrors.length === 0) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of uncommitted backup directory.
      }
      throw writeErr;
    }

    const baseMsg = writeErr instanceof Error ? writeErr.message : String(writeErr);
    throw new Error(
      `${baseMsg}; rollback failed for ${rollbackErrors.length} file(s) (${rollbackErrors.join('; ')}). Backup artifacts preserved in ${backupDir}.`,
    );
  }

  // Publish manifest.json last as the atomic snapshot commit marker.
  const manifest: BackupManifest = {
    version: 1,
    backupId,
    createdAt: backupTimestamp.toISOString(),
    cwd: resolve(cwd),
    entries,
  };

  writeFileAtomic(join(backupDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
    dirMode: 0o700,
    followSymlinks: false,
  });

  return manifest;
}

export function listBackupSnapshots(paths: VisorPaths): BackupManifest[] {
  if (!existsSync(paths.backupsDir)) {
    return [];
  }

  const manifests: BackupManifest[] = [];
  for (const name of readdirSync(paths.backupsDir)) {
    if (!SAFE_BACKUP_ID_REGEX.test(name)) {
      continue;
    }
    const dir = join(paths.backupsDir, name);
    try {
      if (!statSync(dir).isDirectory()) {
        continue;
      }
      const manifestPath = join(dir, 'manifest.json');
      if (!existsSync(manifestPath)) {
        continue;
      }
      const parsed = parseBackupManifest(readFileSync(manifestPath, 'utf8'), name);
      if (parsed) {
        manifests.push(parsed);
      }
    } catch {
      // Skip unreadable directory entries.
    }
  }

  // Sort newest first using ISO-8601 UTC createdAt (millisecond precision) and backupId tiebreaker.
  manifests.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.backupId.localeCompare(a.backupId));
  return manifests;
}

/** One file can be recorded under two paths if it was moved and linked between two `init` runs. */
export function resolveRealPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

/** File contents that earlier steps of a dry run would have left behind, by real path. */
type SimulatedFiles = Map<string, Buffer>;

interface PlannedRestoreOp {
  entry: BackupFileEntry;
  /** Same rule as in `init`: a project config must not lead out of its project. */
  access: { followSymlinks: true; restrictWithinDir?: string };
  plannedOutcome: RestoreEntryOutcome;
  write?: {
    bytes: Buffer;
    doneStatus: 'restored' | 'unwrapped';
    /** Omitted to keep the current mode of the file. */
    mode?: number;
    /** Refuse to write if the file no longer has this hash. */
    expectedLiveSha?: string;
  };
}

function unwrapChangedConfig(
  entry: BackupFileEntry,
  liveBytes: Buffer,
  backupBytes: Buffer,
): ConfigUnwrapResult {
  const live = decodeStrictUtf8(liveBytes);
  const backup = decodeStrictUtf8(backupBytes);
  if (!live.ok || !backup.ok) {
    return { ok: false, reason: 'The config is not valid UTF-8' };
  }
  return unwrapConfigServers(entry, live.text, backup.text, entry.wrappedServers);
}

function planRestoreEntry(
  backupDir: string,
  projectDir: string,
  entry: BackupFileEntry,
  options: { force?: boolean; simulated?: SimulatedFiles },
): PlannedRestoreOp {
  const access = {
    followSymlinks: true,
    restrictWithinDir: entry.scope === 'project' ? projectDir : undefined,
  } as const;
  const plan = (
    status: RestoreEntryOutcome['status'],
    reason?: string,
    write?: PlannedRestoreOp['write'],
    finalBytes: Buffer | undefined = write?.bytes,
  ): PlannedRestoreOp => ({
    entry,
    access,
    plannedOutcome: {
      originalPath: entry.originalPath,
      agent: entry.agent,
      status,
      reason,
      stillWrappedServers: finalBytes && listWrappedServers(entry, finalBytes.toString('utf8')),
    },
    write,
  });

  const backupFilePath = join(backupDir, entry.backupFileName);
  if (
    !isSafeSingleSegment(entry.backupFileName) ||
    !existsSync(backupFilePath) ||
    !isCanonicalChildOf(backupDir, backupFilePath)
  ) {
    return plan('failed', `Backup artifact "${entry.backupFileName}" is missing or invalid.`);
  }

  const backupRead = readRegularFileOutcome(backupFilePath, { followSymlinks: false });
  if (backupRead.status !== 'ok') {
    return plan('failed', `Unable to read backup artifact "${entry.backupFileName}".`);
  }
  if (sha256Buffer(backupRead.bytes) !== entry.sha256Before) {
    return plan(
      'failed',
      'Backup artifact SHA-256 mismatch (snapshot integrity verification failed).',
    );
  }

  const wholeFile = {
    bytes: backupRead.bytes,
    doneStatus: 'restored',
    mode: entry.originalMode,
  } as const;

  let liveBytes = options.simulated?.get(resolveRealPath(entry.originalPath));
  if (!liveBytes) {
    const liveRead = readRegularFileOutcome(entry.originalPath, access);
    if (liveRead.status === 'error') {
      return plan('failed', `Cannot verify live config file (${liveRead.code}: ${liveRead.message}).`);
    }
    if (liveRead.status === 'missing') {
      // A deleted file has nothing to unwrap, so it must not hold up the other configs.
      return options.force
        ? plan('would_restore', undefined, wholeFile)
        : plan(
            'skipped_missing',
            'Config file not found. If you moved it, its servers are still wrapped.',
          );
    }
    liveBytes = liveRead.bytes;
  }

  const liveSha = sha256Buffer(liveBytes);
  if (liveSha === entry.sha256Before) {
    return plan('already_original', undefined, undefined, liveBytes);
  }
  if (liveSha === entry.sha256After) {
    return plan('would_restore', undefined, { ...wholeFile, expectedLiveSha: liveSha });
  }

  const unwrap = unwrapChangedConfig(entry, liveBytes, backupRead.bytes);
  if (!unwrap.ok) {
    return options.force
      ? plan(
          'would_restore',
          `${unwrap.reason}, so the whole file is replaced with the backup.`,
          wholeFile,
        )
      : plan(
          'skipped_drifted',
          `${unwrap.reason}. Fix it by hand and run restore again, or use "--force" to replace this file with the backup and lose every change made to it after "ctx-visor init".`,
        );
  }
  if (unwrap.unwrappedServers.length === 0) {
    return plan('already_unwrapped', undefined, undefined, liveBytes);
  }
  return plan(
    'would_unwrap',
    `${unwrap.unwrappedServers.join(', ')}. Other changes made after "ctx-visor init" are kept.`,
    {
      bytes: Buffer.from(unwrap.content, 'utf8'),
      doneStatus: 'unwrapped',
      expectedLiveSha: liveSha,
    },
  );
}

function executeRestoreOp(op: PlannedRestoreOp): RestoreEntryOutcome {
  const { entry, access, plannedOutcome, write } = op;
  if (!write) {
    return plannedOutcome;
  }
  const fail = (reason: string): RestoreEntryOutcome => ({
    originalPath: entry.originalPath,
    agent: entry.agent,
    status: 'failed',
    reason,
  });

  try {
    if (write.expectedLiveSha !== undefined) {
      // Agents rewrite their configs while they run; never put back a stale copy.
      const current = readRegularFileOutcome(entry.originalPath, access);
      if (current.status !== 'ok' || sha256Buffer(current.bytes) !== write.expectedLiveSha) {
        return fail('Config changed while restore was running. Run restore again.');
      }
    }
    writeFileAtomic(entry.originalPath, write.bytes, { mode: write.mode, ...access });
    const written = readRegularFileOutcome(entry.originalPath, access);
    if (written.status !== 'ok' || !written.bytes.equals(write.bytes)) {
      return fail('Post-restore verification failed. Run restore again.');
    }
    return { ...plannedOutcome, status: write.doneStatus };
  } catch (err: unknown) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

function restoreSnapshot(
  paths: VisorPaths,
  snapshot: BackupManifest,
  options: { force?: boolean; dryRun?: boolean; simulated?: SimulatedFiles },
): RestoreSnapshotResult {
  const backupDir = join(paths.backupsDir, snapshot.backupId);

  // Validate every backup artifact and live target before writing any bytes.
  const ops = snapshot.entries.map((entry) =>
    planRestoreEntry(backupDir, snapshot.cwd, entry, options),
  );
  const canProceed = ops.every(
    ({ plannedOutcome: { status } }) => status !== 'failed' && status !== 'skipped_drifted',
  );

  if (!canProceed) {
    return {
      backupId: snapshot.backupId,
      dryRun: options.dryRun === true,
      outcomes: ops.map(({ entry, plannedOutcome, write }) =>
        write
          ? {
              originalPath: entry.originalPath,
              agent: entry.agent,
              status: 'skipped_blocked',
              reason: 'Not written, because another config from this backup has a problem.',
            }
          : plannedOutcome,
      ),
      ok: false,
    };
  }

  if (options.dryRun) {
    for (const { entry, write } of ops) {
      if (write) {
        options.simulated?.set(resolveRealPath(entry.originalPath), write.bytes);
      }
    }
    return {
      backupId: snapshot.backupId,
      dryRun: true,
      outcomes: ops.map((op) => op.plannedOutcome),
      ok: true,
    };
  }

  const outcomes = ops.map(executeRestoreOp);
  return {
    backupId: snapshot.backupId,
    dryRun: false,
    outcomes,
    ok: outcomes.every((outcome) => outcome.status !== 'failed'),
  };
}

/**
 * Puts the configs of one snapshot back. A config that did not change since `init` is replaced
 * byte for byte; in a changed one only the wrapper of the servers from this snapshot is removed.
 */
export function restoreBackupSnapshot(
  paths: VisorPaths,
  options: {
    backupId?: string;
    force?: boolean;
    dryRun?: boolean;
  } = {},
): RestoreSnapshotResult {
  const snapshots = listBackupSnapshots(paths);
  if (snapshots.length === 0) {
    throw new Error('No ctx-visor backup snapshots found.');
  }

  let selected = snapshots[0]!;
  if (options.backupId !== undefined) {
    const trimmedId = options.backupId.trim();
    if (!trimmedId || !SAFE_BACKUP_ID_REGEX.test(trimmedId)) {
      throw new Error(`Invalid backup snapshot ID "${options.backupId}".`);
    }
    const match = snapshots.find((s) => s.backupId === trimmedId);
    if (!match) {
      throw new Error(`Backup snapshot "${trimmedId}" was not found.`);
    }
    selected = match;
  }

  return restoreSnapshot(paths, selected, { force: options.force, dryRun: options.dryRun });
}

/**
 * Replays snapshots in reverse chronological order (newest to oldest) so sequential
 * `ctx-visor init` invocations roll back cleanly to the earliest pre-`ctx-visor` originals.
 */
export function restoreAllBackupSnapshots(
  paths: VisorPaths,
  options: { force?: boolean; dryRun?: boolean } = {},
): RestoreSnapshotResult[] {
  const snapshots = listBackupSnapshots(paths);
  if (snapshots.length === 0) {
    throw new Error('No ctx-visor backup snapshots found.');
  }

  const simulated: SimulatedFiles | undefined = options.dryRun ? new Map() : undefined;
  const results: RestoreSnapshotResult[] = [];
  for (const snapshot of snapshots) {
    const res = restoreSnapshot(paths, snapshot, { ...options, simulated });
    results.push(res);
    if (!res.ok) {
      break;
    }
  }
  return results;
}
