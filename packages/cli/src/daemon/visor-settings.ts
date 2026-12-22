import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { getErrnoCode } from '../shared/errors.js';

export interface LocalSessionReaderSettings {
  enabled: boolean;
  claude: boolean;
  codex: boolean;
  antigravity: boolean;
}

export interface VisorSettings {
  version: 1;
  localSessionReader: LocalSessionReaderSettings;
}

export function createDefaultVisorSettings(): VisorSettings {
  return {
    version: 1,
    localSessionReader: {
      enabled: false,
      claude: true,
      codex: true,
      antigravity: true,
    },
  };
}

export function normalizeVisorSettings(raw: unknown): VisorSettings {
  const defaults = createDefaultVisorSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  const readerRaw =
    obj.localSessionReader &&
    typeof obj.localSessionReader === 'object' &&
    !Array.isArray(obj.localSessionReader)
      ? (obj.localSessionReader as Record<string, unknown>)
      : {};

  return {
    version: 1,
    localSessionReader: {
      enabled: readerRaw.enabled === true,
      claude: readerRaw.claude !== false,
      codex: readerRaw.codex !== false,
      antigravity: readerRaw.antigravity !== false,
    },
  };
}

export function loadVisorSettings(settingsFile: string): VisorSettings {
  try {
    const raw = readFileSync(settingsFile, 'utf8');
    const withoutBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return normalizeVisorSettings(JSON.parse(withoutBom));
  } catch (err: unknown) {
    if (getErrnoCode(err) === 'ENOENT') {
      return createDefaultVisorSettings();
    }
    return createDefaultVisorSettings();
  }
}

export function saveVisorSettingsAtomic(
  settingsFile: string,
  settings: VisorSettings,
): VisorSettings {
  const normalized = normalizeVisorSettings(settings);
  const parentDir = dirname(settingsFile);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });

  const tempFile = `${settingsFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const serialized = `${JSON.stringify(normalized, null, 2)}\n`;

  let fd: number | undefined;
  try {
    fd = openSync(tempFile, 'wx', 0o600);
    writeFileSync(fd, serialized, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempFile, settingsFile);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore already closed descriptor.
      }
    }
    rmSync(tempFile, { force: true });
    throw err;
  }

  return normalized;
}
