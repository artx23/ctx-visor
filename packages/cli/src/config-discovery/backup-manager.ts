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
  status: 'restored' | 'already_original' | 'skipped_drifted' | 'would_restore' | 'failed';
  reason?: string;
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

  let selected: BackupManifest | undefined;
  if (options.backupId !== undefined) {
    const trimmedId = options.backupId.trim();
    if (!trimmedId || !SAFE_BACKUP_ID_REGEX.test(trimmedId)) {
      throw new Error(`Invalid backup snapshot ID "${options.backupId}".`);
    }
    selected = snapshots.find((s) => s.backupId === trimmedId);
    if (!selected) {
      throw new Error(`Backup snapshot "${trimmedId}" was not found.`);
    }
  } else {
    selected = snapshots[0];
  }

  const backupDir = join(paths.backupsDir, selected!.backupId);

  // Validate every backup artifact and live target before writing any bytes.
  interface ValidatedRestoreOp {
    entry: BackupFileEntry;
    backupBytes: Buffer;
    action: 'write' | 'already_original';
  }

  const preflightOutcomes: RestoreEntryOutcome[] = [];
  const validatedOps: ValidatedRestoreOp[] = [];
  let preflightOk = true;

  for (const entry of selected!.entries) {
    const backupFilePath = join(backupDir, entry.backupFileName);
    if (
      !isSafeSingleSegment(entry.backupFileName) ||
      !existsSync(backupFilePath) ||
      !isCanonicalChildOf(backupDir, backupFilePath)
    ) {
      preflightOutcomes.push({
        originalPath: entry.originalPath,
        agent: entry.agent,
        status: 'failed',
        reason: `Backup artifact "${entry.backupFileName}" is missing or invalid.`,
      });
      preflightOk = false;
      continue;
    }

    const backupRead = readRegularFileOutcome(backupFilePath, { followSymlinks: false });
    if (backupRead.status !== 'ok') {
      preflightOutcomes.push({
        originalPath: entry.originalPath,
        agent: entry.agent,
        status: 'failed',
        reason: `Unable to read backup artifact "${entry.backupFileName}".`,
      });
      preflightOk = false;
      continue;
    }

    const actualBackupSha = sha256Buffer(backupRead.bytes);
    if (actualBackupSha !== entry.sha256Before) {
      preflightOutcomes.push({
        originalPath: entry.originalPath,
        agent: entry.agent,
        status: 'failed',
        reason: 'Backup artifact SHA-256 mismatch (snapshot integrity verification failed).',
      });
      preflightOk = false;
      continue;
    }

    const liveRead = readRegularFileOutcome(entry.originalPath, { followSymlinks: true });
    if (liveRead.status === 'error') {
      preflightOutcomes.push({
        originalPath: entry.originalPath,
        agent: entry.agent,
        status: 'failed',
        reason: `Cannot verify live config file (${liveRead.code}: ${liveRead.message}).`,
      });
      preflightOk = false;
      continue;
    }

    if (liveRead.status === 'missing') {
      if (!options.force) {
        preflightOutcomes.push({
          originalPath: entry.originalPath,
          agent: entry.agent,
          status: 'skipped_drifted',
          reason:
            'Target config file no longer exists. Re-run with "--force" to recreate it from backup.',
        });
        preflightOk = false;
        continue;
      }
    } else {
      const liveSha = sha256Buffer(liveRead.bytes);
      if (liveSha === entry.sha256Before) {
        validatedOps.push({
          entry,
          backupBytes: backupRead.bytes,
          action: 'already_original',
        });
        preflightOutcomes.push({
          originalPath: entry.originalPath,
          agent: entry.agent,
          status: 'already_original',
        });
        continue;
      }

      if (liveSha !== entry.sha256After && !options.force) {
        preflightOutcomes.push({
          originalPath: entry.originalPath,
          agent: entry.agent,
          status: 'skipped_drifted',
          reason:
            'Config was modified after "ctx-visor init". Re-run with "--force" to overwrite manual edits.',
        });
        preflightOk = false;
        continue;
      }
    }

    validatedOps.push({
      entry,
      backupBytes: backupRead.bytes,
      action: 'write',
    });
    preflightOutcomes.push({
      originalPath: entry.originalPath,
      agent: entry.agent,
      status: 'would_restore',
    });
  }

  if (!preflightOk || options.dryRun) {
    return {
      backupId: selected!.backupId,
      dryRun: options.dryRun === true,
      outcomes: preflightOutcomes,
      ok: preflightOk,
    };
  }

  const finalOutcomes: RestoreEntryOutcome[] = [];
  let allRestored = true;

  for (const op of validatedOps) {
    if (op.action === 'already_original') {
      finalOutcomes.push({
        originalPath: op.entry.originalPath,
        agent: op.entry.agent,
        status: 'already_original',
      });
      continue;
    }

    try {
      writeFileAtomic(op.entry.originalPath, op.backupBytes, {
        mode: op.entry.originalMode,
        followSymlinks: true,
      });
      const postRead = readRegularFileOutcome(op.entry.originalPath, { followSymlinks: true });
      if (postRead.status !== 'ok' || sha256Buffer(postRead.bytes) !== op.entry.sha256Before) {
        finalOutcomes.push({
          originalPath: op.entry.originalPath,
          agent: op.entry.agent,
          status: 'failed',
          reason: 'Post-restore SHA-256 verification failed.',
        });
        allRestored = false;
        continue;
      }
      finalOutcomes.push({
        originalPath: op.entry.originalPath,
        agent: op.entry.agent,
        status: 'restored',
      });
    } catch (err: unknown) {
      finalOutcomes.push({
        originalPath: op.entry.originalPath,
        agent: op.entry.agent,
        status: 'failed',
        reason: err instanceof Error ? err.message : String(err),
      });
      allRestored = false;
    }
  }

  return {
    backupId: selected!.backupId,
    dryRun: false,
    outcomes: finalOutcomes,
    ok: allRestored,
  };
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

  const results: RestoreSnapshotResult[] = [];
  for (const snap of snapshots) {
    const res = restoreBackupSnapshot(paths, {
      backupId: snap.backupId,
      force: options.force,
      dryRun: options.dryRun,
    });
    results.push(res);
    if (!res.ok) {
      break;
    }
  }
  return results;
}
