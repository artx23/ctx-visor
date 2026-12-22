import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { SecretRedactor } from '../../engines/secret-redactor.js';
import {
  clampEpochMs,
  sanitizeIdentifierOrPath,
  sanitizeSessionTitle,
} from './title-sanitizer.js';

export interface ClaudeDesktopSessionMeta {
  desktopSessionId: string;
  cliSessionId: string | null;
  accountUuid: string;
  orgUuid: string;
  isActiveAccount: boolean;
  cwd: string | null;
  gitRoot: string | null;
  title: string;
  createdAtMs: number;
  lastActivityAtMs: number;
  model: string | null;
  isArchived: boolean;
  completedTurns: number;
  transcriptUnavailable: boolean;
}

interface CachedLocalJsonEntry {
  mtimeMs: number;
  size: number;
  meta: ClaudeDesktopSessionMeta | null;
}

const MAX_META_JSON_BYTES = 4 * 1024 * 1024;
const MAX_DESKTOP_META_FILES = 300;
const MAX_SCANNED_DIR_ENTRIES = 2_500;

export class ClaudeDesktopMetaCache {
  private readonly fileCache = new Map<string, CachedLocalJsonEntry>();
  private cachedConfigMtimeMs = -1;
  private cachedActiveAccountUuid: string | null = null;

  public clear(): void {
    this.fileCache.clear();
    this.cachedConfigMtimeMs = -1;
    this.cachedActiveAccountUuid = null;
  }

  public *scanSteps(
    claudeDesktopDir: string | undefined,
    redactor: SecretRedactor,
  ): Generator<
    void,
    {
      detected: boolean;
      activeAccountUuid: string | null;
      byCliSessionId: Map<string, ClaudeDesktopSessionMeta>;
      allSessions: ClaudeDesktopSessionMeta[];
      deletedSessionIds: Set<string>;
    }
  > {
    const byCliSessionId = new Map<string, ClaudeDesktopSessionMeta>();
    const allSessions: ClaudeDesktopSessionMeta[] = [];
    const deletedSessionIds = new Set<string>();

    if (!claudeDesktopDir || !existsSync(claudeDesktopDir)) {
      this.clear();
      return {
        detected: false,
        activeAccountUuid: null,
        byCliSessionId,
        allSessions,
        deletedSessionIds,
      };
    }

    const activeAccountUuid = this.readActiveAccountUuid(claudeDesktopDir, redactor);
    let detected = false;
    let scannedEntries = 0;

    const candidates: Array<{
      fullPath: string;
      accountUuid: string;
      orgUuid: string;
      mtimeMs: number;
      size: number;
    }> = [];

    for (const rootFolder of ['claude-code-sessions', 'local-agent-mode-sessions']) {
      const rootPath = join(claudeDesktopDir, rootFolder);
      if (!existsSync(rootPath)) {
        continue;
      }
      detected = true;

      let accountDirs;
      try {
        accountDirs = readdirSync(rootPath, { withFileTypes: true }).filter(
          (d) => d.isDirectory() && !d.isSymbolicLink(),
        );
      } catch {
        continue;
      }

      for (const accEntry of accountDirs) {
        if (accEntry.name === 'skills-plugin') {
          continue;
        }
        const safeAccountUuid =
          sanitizeIdentifierOrPath(accEntry.name, redactor, 128) ?? 'account';
        const accountPath = join(rootPath, accEntry.name);

        let orgDirs;
        try {
          orgDirs = readdirSync(accountPath, { withFileTypes: true }).filter(
            (d) => d.isDirectory() && !d.isSymbolicLink(),
          );
        } catch {
          continue;
        }

        for (const orgEntry of orgDirs) {
          const safeOrgUuid = sanitizeIdentifierOrPath(orgEntry.name, redactor, 128) ?? 'org';
          const orgPath = join(accountPath, orgEntry.name);

          let entries;
          try {
            entries = readdirSync(orgPath, { withFileTypes: true });
          } catch {
            continue;
          }

          for (const item of entries) {
            if (!item.isFile() || item.isSymbolicLink()) {
              continue;
            }
            if (item.name.startsWith('deleted_')) {
              const rawUuid = item.name.slice('deleted_'.length).trim();
              if (rawUuid) {
                deletedSessionIds.add(rawUuid);
                deletedSessionIds.add(`local_${rawUuid}`);
              }
              continue;
            }

            if (!item.name.startsWith('local_') || !item.name.endsWith('.json')) {
              continue;
            }

            // Deletion markers above are free to read and must never be cut off by this budget.
            scannedEntries += 1;
            if (scannedEntries > MAX_SCANNED_DIR_ENTRIES) {
              continue;
            }

            const fullPath = join(orgPath, item.name);
            try {
              const lst = lstatSync(fullPath);
              if (
                !lst.isSymbolicLink() &&
                lst.isFile() &&
                lst.size > 2 &&
                lst.size <= MAX_META_JSON_BYTES
              ) {
                candidates.push({
                  fullPath,
                  accountUuid: safeAccountUuid,
                  orgUuid: safeOrgUuid,
                  mtimeMs: lst.mtimeMs,
                  size: lst.size,
                });
              }
            } catch {
              // Skip unreadable file.
            }
            yield;
          }
        }
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const activeCandidates = candidates.slice(0, MAX_DESKTOP_META_FILES);
    const seenFiles = new Set(activeCandidates.map((c) => c.fullPath));

    for (const cachedPath of Array.from(this.fileCache.keys())) {
      if (!seenFiles.has(cachedPath)) {
        this.fileCache.delete(cachedPath);
      }
    }

    for (const cand of activeCandidates) {
      yield;
      const meta = this.readOrReuseLocalJson(cand, activeAccountUuid, redactor);
      if (meta) {
        allSessions.push(meta);
      }
    }

    const filteredSessions: ClaudeDesktopSessionMeta[] = [];
    for (const meta of allSessions) {
      const strippedDesktopUuid = meta.desktopSessionId.startsWith('local_')
        ? meta.desktopSessionId.slice('local_'.length)
        : meta.desktopSessionId;
      if (
        deletedSessionIds.has(meta.desktopSessionId) ||
        deletedSessionIds.has(strippedDesktopUuid) ||
        (meta.cliSessionId !== null && deletedSessionIds.has(meta.cliSessionId))
      ) {
        continue;
      }

      const nextMeta: ClaudeDesktopSessionMeta = {
        ...meta,
        isActiveAccount:
          activeAccountUuid === null ? true : meta.accountUuid === activeAccountUuid,
      };
      filteredSessions.push(nextMeta);
      if (nextMeta.cliSessionId) {
        const existing = byCliSessionId.get(nextMeta.cliSessionId);
        if (!existing || nextMeta.lastActivityAtMs >= existing.lastActivityAtMs) {
          byCliSessionId.set(nextMeta.cliSessionId, nextMeta);
        }
      }
    }

    return {
      detected: detected || existsSync(join(claudeDesktopDir, 'config.json')),
      activeAccountUuid,
      byCliSessionId,
      allSessions: filteredSessions,
      deletedSessionIds,
    };
  }

  private readActiveAccountUuid(
    claudeDesktopDir: string,
    redactor: SecretRedactor,
  ): string | null {
    const configFile = join(claudeDesktopDir, 'config.json');
    try {
      const lst = lstatSync(configFile);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 1024 * 1024) {
        return null;
      }
      if (lst.mtimeMs === this.cachedConfigMtimeMs) {
        return this.cachedActiveAccountUuid;
      }
      const parsed = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
      const bootSide =
        parsed.bootSideSessions && typeof parsed.bootSideSessions === 'object'
          ? (parsed.bootSideSessions as Record<string, unknown>).accountUuid
          : undefined;
      const uuid =
        sanitizeIdentifierOrPath(parsed.lastKnownAccountUuid, redactor, 128) ??
        sanitizeIdentifierOrPath(bootSide, redactor, 128) ??
        null;
      this.cachedConfigMtimeMs = lst.mtimeMs;
      this.cachedActiveAccountUuid = uuid;
      return uuid;
    } catch {
      return null;
    }
  }

  private readOrReuseLocalJson(
    cand: {
      fullPath: string;
      accountUuid: string;
      orgUuid: string;
      mtimeMs: number;
      size: number;
    },
    activeAccountUuid: string | null,
    redactor: SecretRedactor,
  ): ClaudeDesktopSessionMeta | null {
    const cached = this.fileCache.get(cand.fullPath);
    if (cached && cached.mtimeMs === cand.mtimeMs && cached.size === cand.size) {
      return cached.meta;
    }

    try {
      const raw = readFileSync(cand.fullPath, 'utf8');
      const obj = JSON.parse(raw) as Record<string, unknown>;
      const fallbackId =
        sanitizeIdentifierOrPath(basename(cand.fullPath, '.json'), redactor, 128) ??
        'local_session';
      const desktopSessionId =
        sanitizeIdentifierOrPath(obj.sessionId, redactor, 128) ?? fallbackId;
      const cliSessionId =
        sanitizeIdentifierOrPath(obj.cliSessionId, redactor, 128) ??
        sanitizeIdentifierOrPath(obj.lastAssistantCliSessionId, redactor, 128);

      const folderPlace =
        obj.folderPlace && typeof obj.folderPlace === 'object' && !Array.isArray(obj.folderPlace)
          ? (obj.folderPlace as Record<string, unknown>)
          : undefined;
      const gitAnchorFirst =
        Array.isArray(obj.gitAnchors) &&
        obj.gitAnchors.length > 0 &&
        obj.gitAnchors[0] &&
        typeof obj.gitAnchors[0] === 'object'
          ? (obj.gitAnchors[0] as Record<string, unknown>)
          : undefined;

      const safeCwd =
        sanitizeIdentifierOrPath(folderPlace?.realPath, redactor, 2_048) ??
        sanitizeIdentifierOrPath(folderPlace?.cwd, redactor, 2_048) ??
        sanitizeIdentifierOrPath(obj.cwd, redactor, 2_048) ??
        sanitizeIdentifierOrPath(obj.originCwd, redactor, 2_048);

      const safeGitRoot = sanitizeIdentifierOrPath(gitAnchorFirst?.gitRoot, redactor, 2_048);

      const fallbackTs = clampEpochMs(cand.mtimeMs, Date.now());
      const createdAtMs = clampEpochMs(obj.createdAt, fallbackTs);
      const lastActivityAtMs = Math.max(
        createdAtMs,
        clampEpochMs(obj.lastActivityAt ?? obj.lastTurnEdgeAt, fallbackTs),
      );
      const title = sanitizeSessionTitle(
        typeof obj.title === 'string' ? obj.title : '',
        redactor,
      );
      const safeModel = sanitizeIdentifierOrPath(obj.model, redactor, 128);

      const meta: ClaudeDesktopSessionMeta = {
        desktopSessionId,
        cliSessionId,
        accountUuid: cand.accountUuid,
        orgUuid: cand.orgUuid,
        isActiveAccount:
          activeAccountUuid === null ? true : cand.accountUuid === activeAccountUuid,
        cwd: safeCwd,
        gitRoot: safeGitRoot,
        title,
        createdAtMs,
        lastActivityAtMs,
        model: safeModel,
        isArchived: obj.isArchived === true,
        completedTurns:
          typeof obj.completedTurns === 'number' && Number.isFinite(obj.completedTurns)
            ? Math.max(0, Math.round(obj.completedTurns))
            : 0,
        transcriptUnavailable: obj.transcriptUnavailable === true,
      };

      this.fileCache.set(cand.fullPath, {
        mtimeMs: cand.mtimeMs,
        size: cand.size,
        meta,
      });
      return meta;
    } catch {
      this.fileCache.set(cand.fullPath, {
        mtimeMs: cand.mtimeMs,
        size: cand.size,
        meta: null,
      });
      return null;
    }
  }
}
