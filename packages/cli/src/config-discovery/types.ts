export type AgentKind = 'codex' | 'claude-code' | 'cursor' | 'claude-desktop';
export type ConfigFormat = 'toml' | 'json';
export type ConfigScope = 'global' | 'project';

export interface AgentConfigTarget {
  agent: AgentKind;
  format: ConfigFormat;
  scope: ConfigScope;
  filePath: string;
  label: string;
}

export type ServerEntryStatus = 'unwrapped' | 'wrapped' | 'skipped_remote' | 'invalid';

export interface DiscoveredServerEntry {
  serverName: string;
  /** Optional container context (e.g., project path inside `~/.claude.json`). */
  containerPath?: string;
  status: ServerEntryStatus;
  command?: string;
  args?: string[];
  /** Original wrapped target command when `status === 'wrapped'`. */
  wrappedTargetCommand?: string;
  reason?: string;
}

export interface InspectedConfigFile {
  target: AgentConfigTarget;
  exists: boolean;
  parseError?: string;
  servers: DiscoveredServerEntry[];
}

export interface ConfigPatchPlan {
  changed: boolean;
  patchedContent: string;
  wrappedServers: string[];
  alreadyWrappedServers: string[];
  skippedServers: Array<{ serverName: string; reason: string }>;
}

export interface BackupFileEntry {
  agent: AgentKind;
  format: ConfigFormat;
  scope: ConfigScope;
  originalPath: string;
  backupFileName: string;
  sha256Before: string;
  sha256After: string;
  wrappedServers: string[];
  originalMode?: number;
}

export interface BackupManifest {
  version: 1;
  backupId: string;
  createdAt: string;
  cwd: string;
  entries: BackupFileEntry[];
}
