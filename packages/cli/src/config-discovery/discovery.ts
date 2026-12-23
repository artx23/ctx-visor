import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodeStrictUtf8, readRegularFileOutcome } from './atomic-fs.js';
import { inspectCodexToml, patchCodexToml } from './codex-toml.js';
import { inspectJsonMcpConfig, patchJsonMcpConfig } from './json-configs.js';
import type { WrapperInvocationSpec } from './shim-manager.js';
import type {
  AgentConfigTarget,
  AgentKind,
  ConfigPatchPlan,
  DiscoveredServerEntry,
  InspectedConfigFile,
} from './types.js';

export interface DiscoveryContext {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  cwd?: string;
  platform?: NodeJS.Platform;
  agentFilter?: ReadonlySet<AgentKind>;
}

export const SUPPORTED_AGENTS: readonly AgentKind[] = [
  'codex',
  'claude-code',
  'cursor',
  'claude-desktop',
];

function canonicalDedupeKey(filePath: string, platform: NodeJS.Platform): string {
  const lex = resolve(filePath);
  if (existsSync(lex)) {
    try {
      const resolved = realpathSync(lex);
      if (platform !== 'win32') {
        const st = statSync(resolved);
        return `ino:${st.dev}:${st.ino}`;
      }
      return resolved.toLowerCase();
    } catch {
      // Fall back to lexical path.
    }
  }
  return platform === 'win32' ? lex.toLowerCase() : lex;
}

function resolveUserHomeDir(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  explicitHome?: string,
): string {
  if (explicitHome) {
    return resolve(explicitHome);
  }
  const envHome =
    platform === 'win32'
      ? env.USERPROFILE?.trim() || env.HOME?.trim()
      : env.HOME?.trim() || env.USERPROFILE?.trim();
  if (envHome) {
    return resolve(envHome);
  }
  return homedir();
}

function resolveClaudeDesktopConfigPath(
  userHome: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  if (platform === 'darwin') {
    return join(userHome, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || join(userHome, 'AppData', 'Roaming');
    return join(appData, 'Claude', 'claude_desktop_config.json');
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(userHome, '.config');
  return join(xdgConfig, 'Claude', 'claude_desktop_config.json');
}

export function discoverAgentConfigTargets(context: DiscoveryContext = {}): AgentConfigTarget[] {
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  const userHome = resolveUserHomeDir(env, platform, context.homeDir);
  const cwd = resolve(context.cwd ?? process.cwd());
  const codexHome = env.CODEX_HOME?.trim()
    ? resolve(env.CODEX_HOME.trim())
    : join(userHome, '.codex');
  const claudeConfigDir = env.CLAUDE_CONFIG_DIR?.trim()
    ? resolve(env.CLAUDE_CONFIG_DIR.trim())
    : undefined;

  const candidates: AgentConfigTarget[] = [
    {
      agent: 'codex',
      format: 'toml',
      scope: 'global',
      filePath: join(codexHome, 'config.toml'),
      label: 'OpenAI Codex (global)',
    },
    {
      agent: 'codex',
      format: 'toml',
      scope: 'project',
      filePath: join(cwd, '.codex', 'config.toml'),
      label: 'OpenAI Codex (project)',
    },
    {
      agent: 'claude-code',
      format: 'json',
      scope: 'global',
      filePath: claudeConfigDir ? join(claudeConfigDir, '.claude.json') : join(userHome, '.claude.json'),
      label: 'Claude Code (global)',
    },
    {
      agent: 'claude-code',
      format: 'json',
      scope: 'project',
      filePath: join(cwd, '.mcp.json'),
      label: 'Claude Code (project .mcp.json)',
    },
    {
      agent: 'cursor',
      format: 'json',
      scope: 'global',
      filePath: join(userHome, '.cursor', 'mcp.json'),
      label: 'Cursor (global)',
    },
    {
      agent: 'cursor',
      format: 'json',
      scope: 'project',
      filePath: join(cwd, '.cursor', 'mcp.json'),
      label: 'Cursor (project)',
    },
    {
      agent: 'claude-desktop',
      format: 'json',
      scope: 'global',
      filePath: resolveClaudeDesktopConfigPath(userHome, env, platform),
      label: 'Claude Desktop (global)',
    },
  ];

  const seen = new Set<string>();
  const filtered: AgentConfigTarget[] = [];

  for (const target of candidates) {
    if (context.agentFilter && !context.agentFilter.has(target.agent)) {
      continue;
    }
    const key = canonicalDedupeKey(target.filePath, platform);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    filtered.push(target);
  }

  return filtered;
}

/** Only `~/.claude.json` keeps servers of single projects next to the global ones. */
function hasClaudeProjects(target: Pick<AgentConfigTarget, 'agent' | 'scope'>): boolean {
  return target.agent === 'claude-code' && target.scope === 'global';
}

export function inspectConfigContent(
  target: Pick<AgentConfigTarget, 'agent' | 'format' | 'scope'>,
  content: string,
): { servers: DiscoveredServerEntry[]; parseError?: string } {
  return target.format === 'toml'
    ? inspectCodexToml(content)
    : inspectJsonMcpConfig(content, { includeClaudeProjects: hasClaudeProjects(target) });
}

export function inspectConfigTarget(
  target: AgentConfigTarget,
  options: { cwd?: string } = {},
): InspectedConfigFile {
  const readOutcome = readRegularFileOutcome(target.filePath, {
    followSymlinks: true,
    restrictWithinDir: target.scope === 'project' ? options.cwd : undefined,
  });

  if (readOutcome.status === 'missing') {
    return {
      target,
      exists: false,
      servers: [],
    };
  }

  if (readOutcome.status === 'error') {
    return {
      target,
      exists: true,
      parseError: readOutcome.message,
      servers: [],
    };
  }

  const decoded = decodeStrictUtf8(readOutcome.bytes);
  if (!decoded.ok) {
    return {
      target,
      exists: true,
      parseError: 'Config file contains invalid UTF-8 byte sequences.',
      servers: [],
    };
  }

  const inspected = inspectConfigContent(target, decoded.text);
  return {
    target,
    exists: true,
    parseError: inspected.parseError,
    servers: inspected.servers,
  };
}

export function inspectAllAgentConfigs(context: DiscoveryContext = {}): InspectedConfigFile[] {
  const cwd = resolve(context.cwd ?? process.cwd());
  return discoverAgentConfigTargets(context).map((target) => inspectConfigTarget(target, { cwd }));
}

export function computeConfigPatchForTarget(
  target: AgentConfigTarget,
  content: string,
  wrapper: WrapperInvocationSpec,
  onlyServers?: ReadonlySet<string>,
): ConfigPatchPlan {
  if (target.format === 'toml') {
    return patchCodexToml(content, { wrapper, onlyServers });
  }
  return patchJsonMcpConfig(content, {
    wrapper,
    includeClaudeProjects: hasClaudeProjects(target),
    onlyServers,
  });
}
