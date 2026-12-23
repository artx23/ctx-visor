import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyPatchesWithAtomicBackup,
  listBackupSnapshots,
  restoreAllBackupSnapshots,
  restoreBackupSnapshot,
} from '../src/config-discovery/backup-manager.js';
import { inspectCodexToml, patchCodexToml } from '../src/config-discovery/codex-toml.js';
import { computeConfigPatchForTarget } from '../src/config-discovery/discovery.js';
import { inspectJsonMcpConfig, patchJsonMcpConfig } from '../src/config-discovery/json-configs.js';
import {
  buildPosixShimContent,
  buildWin32ShimContent,
  detectEphemeralEntrypointWarning,
  inspectLocalShim,
  installLocalShim,
  isWrappedByCtxVisor,
  parseShimTargets,
  resolveWrapperInvocationSpec,
} from '../src/config-discovery/shim-manager.js';
import type { AgentConfigTarget } from '../src/config-discovery/types.js';
import { runRestoreCommand } from '../src/commands/init-restore.js';
import { getVisorPaths } from '../src/shared/paths.js';
import { parseWrapArgs } from '../src/wrap-entry.js';

describe('OpenAI Codex TOML round-trip patcher', () => {
  it('wraps stdio servers while preserving comments, env subtables, quoted keys, multi-line args, and CRLF', () => {
    const original = [
      '# OpenAI Codex global configuration',
      'model = "gpt-5-codex"',
      'approval_policy = "on-request"',
      '',
      '[mcp_servers.github]',
      '# GitHub MCP server',
      'command = "npx" # npm launcher',
      'args = [',
      '  "-y",',
      '  "@modelcontextprotocol/server-github", # pinned',
      ']',
      'startup_timeout_sec = 10',
      '',
      '[mcp_servers.github.env]',
      'GITHUB_TOKEN = "ghp_synthetic_keep_in_place_0000000000000"',
      '',
      '[mcp_servers."my.local-bin"]',
      'command = "/usr/local/bin/my-mcp" # no args originally',
      '',
      '[mcp_servers.remote_sse]',
      'url = "https://mcp.example.com/sse"',
      '',
    ].join('\r\n');

    const shimPath = '/Users/dev/.ctx-visor/bin/ctx-visor';
    const plan = patchCodexToml(original, { shimPath });

    expect(plan.changed).toBe(true);
    expect(plan.wrappedServers).toEqual(['github', 'my.local-bin']);
    expect(plan.alreadyWrappedServers).toEqual([]);
    expect(plan.skippedServers).toHaveLength(1);
    expect(plan.skippedServers[0]?.serverName).toBe('remote_sse');

    // Comments, unrelated settings, env subtable, and CRLF endings remain intact.
    expect(plan.patchedContent).toContain('# OpenAI Codex global configuration\r\n');
    expect(plan.patchedContent).toContain('model = "gpt-5-codex"\r\n');
    expect(plan.patchedContent).toContain(
      'command = "/Users/dev/.ctx-visor/bin/ctx-visor" # npm launcher\r\n',
    );
    expect(plan.patchedContent).toContain(
      'args = ["wrap", "--server", "github", "--", "npx", "-y", "@modelcontextprotocol/server-github"]',
    );
    expect(plan.patchedContent).toContain('startup_timeout_sec = 10\r\n');
    expect(plan.patchedContent).toContain(
      '[mcp_servers.github.env]\r\nGITHUB_TOKEN = "ghp_synthetic_keep_in_place_0000000000000"',
    );
    expect(plan.patchedContent).toContain(
      'command = "/Users/dev/.ctx-visor/bin/ctx-visor" # no args originally\r\nargs = ["wrap", "--server", "my.local-bin", "--", "/usr/local/bin/my-mcp"]',
    );
    expect(plan.patchedContent).toContain('url = "https://mcp.example.com/sse"');

    // Every generated args array must parse cleanly with the live wrap CLI parser.
    const inspected = inspectCodexToml(plan.patchedContent);
    for (const srv of inspected.servers) {
      if (srv.status === 'wrapped' && srv.args) {
        const parsedWrap = parseWrapArgs(srv.args.slice(1));
        expect(parsedWrap.serverName).toBe(srv.serverName);
        expect(parsedWrap.command).toBe(srv.wrappedTargetCommand);
      }
    }

    // Second pass is strictly idempotent (zero double wrapping).
    const secondPass = patchCodexToml(plan.patchedContent, { shimPath });
    expect(secondPass.changed).toBe(false);
    expect(secondPass.patchedContent).toBe(plan.patchedContent);
    expect(secondPass.alreadyWrappedServers).toEqual(['github', 'my.local-bin']);
  });

  it('supports direct Windows Node wrapper invocation and escapes paths cleanly in TOML', () => {
    const winToml = '[mcp_servers.pg]\ncommand = "node"\nargs = ["C:\\\\mcp\\\\pg.js"]\n';
    const winWrapper = {
      command: 'C:\\Program Files\\nodejs\\node.exe',
      prefixArgs: ['C:\\Users\\dev\\AppData\\Roaming\\npm\\ctx-visor\\dist\\bin.js'],
      usesDirectNodeOnWin32: true,
    };
    const plan = patchCodexToml(winToml, { wrapper: winWrapper });

    expect(plan.changed).toBe(true);
    expect(plan.patchedContent).toContain('command = "C:\\\\Program Files\\\\nodejs\\\\node.exe"');

    const inspected = inspectCodexToml(plan.patchedContent);
    expect(inspected.parseError).toBeUndefined();
    expect(inspected.servers).toHaveLength(1);
    expect(inspected.servers[0]?.status).toBe('wrapped');
    expect(inspected.servers[0]?.command).toBe(winWrapper.command);
    expect(inspected.servers[0]?.wrappedTargetCommand).toBe('node');

    const broken = inspectCodexToml('[mcp_servers.broken\ncommand = "node"\n');
    expect(broken.parseError).toBeTruthy();
  });

  it('rejects duplicate keys/sections, invalid server names, empty commands, and flags unsupported inline/dotted TOML forms', () => {
    const dupKey = inspectCodexToml('[mcp_servers.github]\ncommand = "npx"\ncommand = "node"\n');
    expect(dupKey.parseError).toContain('Duplicate');

    const dupSection = inspectCodexToml(
      '[mcp_servers.github]\ncommand = "npx"\n\n[mcp_servers.github]\ncommand = "node"\n',
    );
    expect(dupSection.parseError).toContain('Duplicate');

    const inlineAndDotted = [
      'mcp_servers.dotted_srv.command = "node"',
      '',
      '[mcp_servers]',
      'inline_srv = { command = "npx", args = ["-y", "foo"] }',
      '',
      '[mcp_servers."-dash"]',
      'command = "node"',
      '',
      '[mcp_servers.empty_cmd]',
      'command = "   "',
      '',
    ].join('\n');

    const inspected = inspectCodexToml(inlineAndDotted);
    expect(inspected.parseError).toBeUndefined();
    const byName = new Map(inspected.servers.map((s) => [s.serverName, s]));
    expect(byName.get('dotted_srv')?.status).toBe('invalid');
    expect(byName.get('inline_srv')?.status).toBe('invalid');
    expect(byName.get('-dash')?.status).toBe('invalid');
    expect(byName.get('empty_cmd')?.status).toBe('invalid');

    const plan = patchCodexToml(inlineAndDotted, { shimPath: '/tmp/ctx-visor' });
    expect(plan.changed).toBe(false);
    expect(plan.wrappedServers).toEqual([]);
  });
});

describe('JSON and JSONC MCP config patcher', () => {
  it('preserves comments, trailing commas, standalone CR comments, and env blocks in Cursor / Claude Desktop JSONC', () => {
    const original =
      '{\r\n' +
      '  // Cursor global MCP settings\r' +
      '  "mcpServers": {\r\n' +
      '    "supabase": {\r\n' +
      '      /* Database & Edge Functions */\r\n' +
      '      "command": "npx",\r\n' +
      '      "args": ["-y", "@supabase/mcp-server-supabase"],\r\n' +
      '      "env": {\r\n' +
      '        "SUPABASE_ACCESS_TOKEN": "sbp_keep_secret_in_place"\r\n' +
      '      },\r\n' +
      '    },\r\n' +
      '    "local-tool": {\r\n' +
      '      "command": "/opt/bin/local-mcp", // single binary\r\n' +
      '    },\r\n' +
      '    "remote-http": {\r\n' +
      '      "type": "http",\r\n' +
      '      "url": "https://api.example.com/mcp"\r\n' +
      '    }\r\n' +
      '  }\r\n' +
      '}\r\n';

    const shimPath = '/Users/dev/.ctx-visor/bin/ctx-visor';
    const plan = patchJsonMcpConfig(original, { shimPath });

    expect(plan.changed).toBe(true);
    expect(plan.wrappedServers).toEqual(['supabase', 'local-tool']);
    expect(plan.skippedServers).toHaveLength(1);
    expect(plan.skippedServers[0]?.serverName).toBe('remote-http');

    expect(plan.patchedContent).toContain('// Cursor global MCP settings');
    expect(plan.patchedContent).toContain('/* Database & Edge Functions */');
    expect(plan.patchedContent).toContain('"SUPABASE_ACCESS_TOKEN": "sbp_keep_secret_in_place"');
    expect(plan.patchedContent).toContain(
      '"args": ["wrap","--server","supabase","--","npx","-y","@supabase/mcp-server-supabase"]',
    );
    expect(plan.patchedContent).toContain(
      '"args": ["wrap","--server","local-tool","--","/opt/bin/local-mcp"]',
    );

    const secondPass = patchJsonMcpConfig(plan.patchedContent, { shimPath });
    expect(secondPass.changed).toBe(false);
    expect(secondPass.patchedContent).toBe(plan.patchedContent);
    expect(secondPass.alreadyWrappedServers).toEqual(['supabase', 'local-tool']);
  });

  it('rejects duplicate JSON keys and flags leading-dash server names or empty commands as invalid', () => {
    const dupJson = '{"mcpServers": {"a": {"command": "node"}, "a": {"command": "npx"}}}';
    const dupInspected = inspectJsonMcpConfig(dupJson);
    expect(dupInspected.parseError).toContain('Duplicate');

    const badEntries = JSON.stringify({
      mcpServers: {
        '--bad': { command: 'node', args: ['a.js'] },
        blankCmd: { command: '  ' },
      },
    });
    const inspected = inspectJsonMcpConfig(badEntries);
    expect(inspected.parseError).toBeUndefined();
    expect(inspected.servers.every((s) => s.status === 'invalid')).toBe(true);

    const plan = patchJsonMcpConfig(badEntries, { shimPath: '/tmp/ctx-visor' });
    expect(plan.changed).toBe(false);
  });

  it('patches both top-level and per-project mcpServers inside Claude Code ~/.claude.json', () => {
    const claudeJson = JSON.stringify(
      {
        numStartups: 42,
        mcpServers: {
          memory: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-memory'],
          },
        },
        projects: {
          '/workspace/repo-a': {
            allowedTools: ['Read'],
            mcpServers: {
              postgres: {
                command: 'node',
                args: ['pg-mcp.js'],
              },
            },
          },
        },
      },
      null,
      2,
    );

    const shimPath = '/home/dev/.ctx-visor/bin/ctx-visor';
    const plan = patchJsonMcpConfig(claudeJson, {
      shimPath,
      includeClaudeProjects: true,
    });

    expect(plan.changed).toBe(true);
    expect(plan.wrappedServers).toEqual(['memory', 'postgres']);

    const parsed = JSON.parse(plan.patchedContent) as {
      numStartups: number;
      mcpServers: { memory: { command: string; args: string[] } };
      projects: Record<
        string,
        { allowedTools: string[]; mcpServers: { postgres: { command: string; args: string[] } } }
      >;
    };
    expect(parsed.numStartups).toBe(42);
    expect(parsed.mcpServers.memory.command).toBe(shimPath);
    expect(parsed.mcpServers.memory.args).toEqual([
      'wrap',
      '--server',
      'memory',
      '--',
      'npx',
      '-y',
      '@modelcontextprotocol/server-memory',
    ]);
    expect(parsed.projects['/workspace/repo-a']?.allowedTools).toEqual(['Read']);
    expect(parsed.projects['/workspace/repo-a']?.mcpServers.postgres.command).toBe(shimPath);
    expect(parsed.projects['/workspace/repo-a']?.mcpServers.postgres.args).toEqual([
      'wrap',
      '--server',
      'postgres',
      '--',
      'node',
      'pg-mcp.js',
    ]);

    const broken = inspectJsonMcpConfig('{ "mcpServers": { "a": } }');
    expect(broken.parseError).toBeTruthy();
  });
});

describe('Shim manager and atomic SHA-256 backup/restore', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('escapes POSIX and Windows shims safely, pins CTX_VISOR_HOME, and accurately classifies wrapper commands', () => {
    const posixScript = buildPosixShimContent(
      "/opt/dev's node/bin/node",
      '/tmp/my dir/bin.js',
      "/tmp/custom's visor",
    );
    expect(posixScript).toContain("'/opt/dev'\\''s node/bin/node'");
    expect(parseShimTargets(posixScript, 'darwin')).toEqual({
      nodePath: "/opt/dev's node/bin/node",
      binEntryPath: '/tmp/my dir/bin.js',
      pinnedVisorHome: "/tmp/custom's visor",
    });

    const winScript = buildWin32ShimContent(
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\ctx\\bin.js',
      'C:\\Users\\dev\\.ctx-visor',
    );
    expect(parseShimTargets(winScript, 'win32')).toEqual({
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      binEntryPath: 'C:\\ctx\\bin.js',
      pinnedVisorHome: 'C:\\Users\\dev\\.ctx-visor',
    });
    expect(() => buildWin32ShimContent('C:\\bad&cmd\\node.exe', 'C:\\bin.js')).toThrow();
    expect(() => buildWin32ShimContent('C:\\bad!dir\\node.exe', 'C:\\bin.js')).toThrow();

    expect(
      detectEphemeralEntrypointWarning('/Users/dev/.npm/_npx/1234/node_modules/ctx-visor/dist/bin.js'),
    ).toContain('npx cache');
    expect(detectEphemeralEntrypointWarning('/usr/local/lib/node_modules/ctx-visor/dist/bin.js')).toBeUndefined();

    expect(
      isWrappedByCtxVisor('/Users/dev/.ctx-visor/bin/ctx-visor', [
        'wrap',
        '--server',
        'github',
        '--',
        'npx',
        '-y',
        '@mcp/github',
      ]),
    ).toEqual({
      wrapped: true,
      valid: true,
      targetCommand: 'npx',
      targetArgs: ['-y', '@mcp/github'],
      serverName: 'github',
    });

    expect(
      isWrappedByCtxVisor('npx', ['-y', 'ctx-visor@latest', 'wrap', '--server', 'pg', '--', 'node', 'pg.js']),
    ).toEqual({
      wrapped: true,
      valid: true,
      targetCommand: 'node',
      targetArgs: ['pg.js'],
      serverName: 'pg',
    });

    expect(
      isWrappedByCtxVisor('node', ['/opt/other-tool/bin.js', 'wrap', '--', 'echo']),
    ).toEqual({
      wrapped: false,
      valid: false,
    });

    const home = makeTempDir('ctx-visor-shim-');
    const paths = getVisorPaths(home);
    const fakeBin = join(home, 'fake-bin.js');
    writeFileSync(fakeBin, 'process.exit(0);\n', 'utf8');

    const winSpec = resolveWrapperInvocationSpec(paths, {
      platform: 'win32',
      nodeExecPath: process.execPath,
      binEntryPath: fakeBin,
    });
    expect(winSpec.usesDirectNodeOnWin32).toBe(true);
    expect(winSpec.prefixArgs).toEqual([fakeBin]);

    installLocalShim(paths, {
      nodeExecPath: process.execPath,
      binEntryPath: fakeBin,
      pinnedVisorHome: home,
    });
    const healthy = inspectLocalShim(paths);
    expect(healthy.exists).toBe(true);
    expect(healthy.executable).toBe(true);
    expect(healthy.targetsExist).toBe(true);
    expect(healthy.pinnedVisorHome).toBe(home);

    rmSync(fakeBin);
    const broken = inspectLocalShim(paths);
    expect(broken.targetsExist).toBe(false);
    expect(broken.error).toContain('missing');
  });

  it('creates 0600 SHA-256 backups, blocks concurrent edits, enforces two-phase atomic restore, and supports restore --all', () => {
    const root = makeTempDir('ctx-visor-backup-');
    const visorHome = join(root, '.ctx-visor');
    const paths = getVisorPaths(visorHome);

    const realConfigDir = join(root, 'dotfiles');
    mkdirSync(realConfigDir, { recursive: true });
    const realConfigPath = join(realConfigDir, 'config.toml');
    const originalToml =
      '[mcp_servers.github]\ncommand = "npx"\nargs = ["-y", "@mcp/github"]\n\n' +
      '[mcp_servers.pg]\ncommand = "node"\nargs = ["pg.js"]\n';
    writeFileSync(realConfigPath, originalToml, { encoding: 'utf8', mode: 0o600 });

    const codexDir = join(root, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const codexConfigPath = join(codexDir, 'config.toml');
    if (process.platform !== 'win32') {
      symlinkSync(realConfigPath, codexConfigPath);
    } else {
      writeFileSync(codexConfigPath, originalToml, 'utf8');
    }

    const cursorPath = join(root, 'cursor.json');
    const originalCursor = JSON.stringify(
      { mcpServers: { linear: { command: 'node', args: ['linear.js'] } } },
      null,
      2,
    );
    writeFileSync(cursorPath, originalCursor, 'utf8');

    // Concurrent edit detection before commit prevents losing edits made during prompt.
    const stalePlan = patchCodexToml(originalToml, { shimPath: paths.shimExecutable });
    writeFileSync(codexConfigPath, `${originalToml}# concurrent edit\n`, 'utf8');
    expect(() =>
      applyPatchesWithAtomicBackup(
        paths,
        [
          {
            target: {
              agent: 'codex',
              format: 'toml',
              scope: 'global',
              filePath: codexConfigPath,
              label: 'OpenAI Codex (global)',
            },
            originalBytes: Buffer.from(originalToml, 'utf8'),
            patchedContent: stalePlan.patchedContent,
            wrappedServers: stalePlan.wrappedServers,
          },
        ],
        root,
      ),
    ).toThrow(/changed on disk/i);
    expect(listBackupSnapshots(paths)).toHaveLength(0);

    // Reset and run a clean 2-file atomic backup + patch.
    writeFileSync(codexConfigPath, originalToml, 'utf8');
    const planCodex = patchCodexToml(originalToml, {
      shimPath: paths.shimExecutable,
      onlyServers: new Set(['github']),
    });
    const planCursor = patchJsonMcpConfig(originalCursor, { shimPath: paths.shimExecutable });
    const manifest1 = applyPatchesWithAtomicBackup(
      paths,
      [
        {
          target: {
            agent: 'codex',
            format: 'toml',
            scope: 'global',
            filePath: codexConfigPath,
            label: 'OpenAI Codex (global)',
          },
          originalBytes: Buffer.from(originalToml, 'utf8'),
          patchedContent: planCodex.patchedContent,
          wrappedServers: planCodex.wrappedServers,
        },
        {
          target: {
            agent: 'cursor',
            format: 'json',
            scope: 'global',
            filePath: cursorPath,
            label: 'Cursor (global)',
          },
          originalBytes: Buffer.from(originalCursor, 'utf8'),
          patchedContent: planCursor.patchedContent,
          wrappedServers: planCursor.wrappedServers,
        },
      ],
      root,
    );

    if (process.platform !== 'win32') {
      const backupDir = join(paths.backupsDir, manifest1.backupId);
      const manifestMode = statSync(join(backupDir, 'manifest.json')).mode & 0o777;
      const backupFileMode = statSync(join(backupDir, manifest1.entries[0]!.backupFileName)).mode & 0o777;
      expect(manifestMode).toBe(0o600);
      expect(backupFileMode).toBe(0o600);
    }

    // Sequential second init wraps the second server in Codex.
    const afterFirstCodex = readFileSync(codexConfigPath, 'utf8');
    const planCodex2 = patchCodexToml(afterFirstCodex, {
      shimPath: paths.shimExecutable,
      onlyServers: new Set(['pg']),
    });
    applyPatchesWithAtomicBackup(
      paths,
      [
        {
          target: {
            agent: 'codex',
            format: 'toml',
            scope: 'global',
            filePath: codexConfigPath,
            label: 'OpenAI Codex (global)',
          },
          originalBytes: Buffer.from(afterFirstCodex, 'utf8'),
          patchedContent: planCodex2.patchedContent,
          wrappedServers: planCodex2.wrappedServers,
        },
      ],
      root,
    );
    expect(listBackupSnapshots(paths)).toHaveLength(2);

    // restoreAllBackupSnapshots unwinds both snapshots cleanly back to pre-init originals.
    const allRes = restoreAllBackupSnapshots(paths);
    expect(allRes).toHaveLength(2);
    expect(allRes.every((r) => r.ok)).toBe(true);
    expect(readFileSync(codexConfigPath, 'utf8')).toBe(originalToml);
    expect(readFileSync(cursorPath, 'utf8')).toBe(originalCursor);

    // Re-apply snapshot 1 patched bytes to test drift, missing file, and two-phase abort.
    writeFileSync(codexConfigPath, planCodex.patchedContent, 'utf8');
    writeFileSync(cursorPath, planCursor.patchedContent, 'utf8');

    // A deleted config must not hold up the others; only --force recreates it.
    unlinkSync(cursorPath);
    const missingRes = restoreBackupSnapshot(paths, { backupId: manifest1.backupId });
    expect(missingRes.ok).toBe(true);
    expect(missingRes.outcomes.map((o) => o.status)).toEqual(['restored', 'skipped_missing']);
    expect(readFileSync(codexConfigPath, 'utf8')).toBe(originalToml);
    expect(existsSync(cursorPath)).toBe(false);

    const recreateForced = restoreBackupSnapshot(paths, {
      backupId: manifest1.backupId,
      force: true,
    });
    expect(recreateForced.ok).toBe(true);
    expect(readFileSync(cursorPath, 'utf8')).toBe(originalCursor);
    expect(readFileSync(codexConfigPath, 'utf8')).toBe(originalToml);

    // Two-phase tamper protection: corrupt entry 2's backup file -> entry 1 remains untouched.
    writeFileSync(codexConfigPath, planCodex.patchedContent, 'utf8');
    writeFileSync(cursorPath, planCursor.patchedContent, 'utf8');
    const secondBackupFile = join(
      paths.backupsDir,
      manifest1.backupId,
      manifest1.entries[1]!.backupFileName,
    );
    if (process.platform !== 'win32') {
      chmodSync(secondBackupFile, 0o600);
    }
    writeFileSync(secondBackupFile, 'tampered', 'utf8');
    const tampered = restoreBackupSnapshot(paths, { backupId: manifest1.backupId, force: true });
    expect(tampered.ok).toBe(false);
    expect(tampered.outcomes[1]?.status).toBe('failed');
    expect(tampered.outcomes[1]?.reason).toContain('SHA-256');
    expect(readFileSync(codexConfigPath, 'utf8')).toBe(planCodex.patchedContent);
    expect(existsSync(codexConfigPath)).toBe(true);
  });
});

describe('Restore of configs that changed after init', () => {
  const tempDirs: string[] = [];

  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'ctx-visor-restore-'));
    tempDirs.push(root);
    const paths = getVisorPaths(join(root, '.ctx-visor'));

    function makeTarget(
      agent: AgentConfigTarget['agent'],
      fileName: string,
      content: string,
    ): AgentConfigTarget {
      const filePath = join(root, fileName);
      writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
      return {
        agent,
        format: agent === 'codex' ? 'toml' : 'json',
        scope: 'global',
        filePath,
        label: agent,
      };
    }

    function init(targets: AgentConfigTarget[], onlyServers?: string[], cwd = root) {
      const patches = targets.map((target) => {
        const originalBytes = readFileSync(target.filePath);
        const plan = computeConfigPatchForTarget(
          target,
          originalBytes.toString('utf8'),
          { command: paths.shimExecutable, prefixArgs: [], usesDirectNodeOnWin32: false },
          onlyServers && new Set(onlyServers),
        );
        expect(plan.changed).toBe(true);
        return {
          target,
          originalBytes,
          patchedContent: plan.patchedContent,
          wrappedServers: plan.wrappedServers,
        };
      });
      return applyPatchesWithAtomicBackup(paths, patches, cwd);
    }

    const read = (target: AgentConfigTarget) => readFileSync(target.filePath, 'utf8');
    const edit = (target: AgentConfigTarget, from: string, to: string) => {
      const before = read(target);
      expect(before).toContain(from);
      writeFileSync(target.filePath, before.replace(from, () => to), 'utf8');
    };
    const runRestore = async (options: { all?: boolean; force?: boolean } = {}) => {
      let stdout = '';
      const exitCode = await runRestoreCommand({
        list: false,
        all: options.all,
        force: options.force === true,
        dryRun: false,
        env: { CTX_VISOR_HOME: paths.homeDir },
        homeDir: root,
        io: {
          stdout: { write: (text: string) => ((stdout += text), true) },
          stderr: { write: () => true },
        } as unknown as Parameters<typeof runRestoreCommand>[0]['io'],
      });
      return { exitCode, stdout };
    };
    return { root, paths, makeTarget, init, read, edit, runRestore };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('unwraps only the servers in ~/.claude.json and keeps what the agent wrote since', () => {
    const { paths, makeTarget, init, read, edit } = setup();
    const original = JSON.stringify(
      {
        numStartups: 1,
        mcpServers: {
          memory: { command: 'npx', args: ['-y', '@mcp/memory'], env: { KEY: 'value' } },
          bare: { command: 'my-server', env: {} },
          remote: { type: 'http', url: 'https://example.com/mcp' },
        },
        projects: {
          '/work/a': { mcpServers: { memory: { command: 'node', args: ['a.js'] } }, history: [] },
        },
      },
      null,
      2,
    );
    const target = makeTarget('claude-code', '.claude.json', original);
    init([target]);
    edit(target, '"numStartups": 1', '"numStartups": 2');
    if (process.platform !== 'win32') {
      chmodSync(target.filePath, 0o640);
    }

    const dryRun = restoreBackupSnapshot(paths, { dryRun: true });
    expect(dryRun.ok).toBe(true);
    expect(dryRun.outcomes[0]?.status).toBe('would_unwrap');
    expect(read(target)).toContain('"wrap"');

    const res = restoreBackupSnapshot(paths);
    expect(res.ok).toBe(true);
    expect(res.outcomes[0]?.status).toBe('unwrapped');
    expect(res.outcomes[0]?.reason).toContain('memory, bare, memory (/work/a)');
    expect(res.outcomes[0]?.stillWrappedServers).toEqual([]);
    expect(read(target)).toBe(original.replace('"numStartups": 1', '"numStartups": 2'));
    if (process.platform !== 'win32') {
      expect(statSync(target.filePath).mode & 0o777).toBe(0o640);
    }

    // A second run finds nothing left to do.
    const again = restoreBackupSnapshot(paths);
    expect(again.ok).toBe(true);
    expect(again.outcomes[0]?.status).toBe('already_unwrapped');
  });

  it('unwraps a config that the agent wrote again in its own formatting', () => {
    const { paths, makeTarget, init, read } = setup();
    const target = makeTarget(
      'claude-desktop',
      'claude_desktop_config.json',
      '{"mcpServers":{"a":{"command":"node","args":["a.js"]},"b":{"command":"b-server"}}}',
    );
    init([target]);
    const live = JSON.parse(read(target)) as Record<string, unknown>;
    writeFileSync(target.filePath, JSON.stringify({ ...live, theme: 'dark' }, null, 4), 'utf8');

    expect(restoreBackupSnapshot(paths).ok).toBe(true);
    expect(JSON.parse(read(target))).toEqual({
      mcpServers: { a: { command: 'node', args: ['a.js'] }, b: { command: 'b-server' } },
      theme: 'dark',
    });
  });

  it.each(['\n', '\r\n'])('gives Codex TOML back its own formatting (line break %j)', (eol) => {
    const { paths, makeTarget, init, read } = setup();
    const original = [
      '# my servers',
      '[mcp_servers.github]',
      "command = 'npx' # keep",
      'args = [',
      '  "-y", # yes',
      '  "@mcp/github",',
      ']',
      '',
      '[mcp_servers.github.env]',
      'TOKEN = "x"',
      '',
      '[mcp_servers.bare]',
      'command = "my-server"',
      'startup_timeout_sec = 20',
      '',
    ].join(eol);
    const target = makeTarget('codex', 'config.toml', original);
    init([target]);
    const added = ['', '[projects."/work/a"]', 'trust_level = "trusted"', ''].join(eol);
    writeFileSync(target.filePath, read(target) + added, 'utf8');

    expect(restoreBackupSnapshot(paths).outcomes[0]?.status).toBe('unwrapped');
    expect(read(target)).toBe(original + added);
  });

  it('keeps edits to a wrapped server and does not bring deleted servers back', () => {
    const { paths, makeTarget, init, read, edit } = setup();
    const server = (name: string) => `[mcp_servers.${name}]\ncommand = "node"\nargs = ["${name}.js"]\n`;
    const target = makeTarget(
      'codex',
      'config.toml',
      ['edited', 'deleted', 'reverted', 'renamed'].map(server).join('\n'),
    );
    init([target]);
    edit(target, '"edited.js"]', '"edited.js", "--verbose"]');
    edit(target, read(target).split('\n\n')[1]!, '');
    edit(target, read(target).split('\n\n').find((s) => s.includes('reverted'))!, server('reverted').trim());
    edit(target, '[mcp_servers.renamed]', '[mcp_servers.new_name]');

    const res = restoreBackupSnapshot(paths);
    expect(res.ok).toBe(true);
    expect(res.outcomes[0]?.reason).toMatch(/^edited\. /);
    expect(res.outcomes[0]?.stillWrappedServers).toEqual(['new_name']);
    const servers = inspectCodexToml(read(target)).servers;
    expect(servers.map((s) => [s.serverName, s.status, s.args])).toEqual([
      ['edited', 'unwrapped', ['edited.js', '--verbose']],
      ['reverted', 'unwrapped', ['reverted.js']],
      ['new_name', 'wrapped', expect.arrayContaining(['renamed', 'renamed.js'])],
    ]);
  });

  it('replays several snapshots with --all, and the dry run predicts it', async () => {
    const { paths, makeTarget, init, read, edit, runRestore } = setup();
    const original = JSON.stringify({
      n: 1,
      mcpServers: { a: { command: 'a' }, b: { command: 'b' } },
    });
    const target = makeTarget('claude-code', '.claude.json', original);
    init([target], ['a']);
    init([target], ['b']);

    const statuses = (dryRun: boolean) =>
      restoreAllBackupSnapshots(paths, { dryRun }).map((r) => [r.ok, r.outcomes[0]?.status]);
    // Not changed since init: both snapshots go back byte for byte.
    expect(statuses(true)).toEqual([
      [true, 'would_restore'],
      [true, 'would_restore'],
    ]);

    const wrapped = read(target);
    const single = await runRestore();
    expect(single.exitCode).toBe(0);
    expect(single.stdout).toContain('[restored]');
    expect(single.stdout).toMatch(/Still wrapped in .*: a\..* run "ctx-visor restore --all"/);

    writeFileSync(target.filePath, wrapped, 'utf8');
    edit(target, '"n":1', '"n":2');
    const changed = read(target);
    expect(
      restoreAllBackupSnapshots(paths, { dryRun: true }).map(({ ok, outcomes }) => [
        ok,
        outcomes[0]?.status,
        outcomes[0]?.stillWrappedServers,
      ]),
    ).toEqual([
      [true, 'would_unwrap', ['a']],
      [true, 'would_unwrap', []],
    ]);
    expect(read(target)).toBe(changed);

    const singleChanged = await runRestore();
    expect(singleChanged.stdout).toContain('[unwrapped]');
    expect(singleChanged.stdout).toMatch(/Still wrapped in .*: a\./);
    writeFileSync(target.filePath, changed, 'utf8');
    const all = await runRestore({ all: true });
    expect(all.exitCode).toBe(0);
    expect(all.stdout).not.toContain('Still wrapped');
    expect(read(target)).toBe(original.replace('"n":1', '"n":2'));
  });

  it('keeps the still-wrapped note when an older snapshot is blocked', async () => {
    const { makeTarget, init, edit, runRestore } = setup();
    const claude = makeTarget(
      'claude-code',
      '.claude.json',
      JSON.stringify({ n: 1, mcpServers: { a: { command: 'a' }, b: { command: 'b' } } }),
    );
    const cursor = makeTarget('cursor', 'mcp.json', '{"mcpServers":{"c":{"command":"c"}}}');
    init([claude, cursor], ['a', 'c']);
    init([claude], ['b']);
    edit(claude, '"n":1', '"n":2');
    writeFileSync(cursor.filePath, '{', 'utf8');

    const res = await runRestore({ all: true });
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toMatch(/\[unwrapped\] claude-code: .* b\./);
    expect(res.stdout).toMatch(/\[skipped_blocked\] claude-code: /);
    expect(res.stdout).toMatch(/Still wrapped in .*\.claude\.json: a\./);
  });

  it('keeps comments when line breaks changed, and cuts an added "args" wherever it stands', () => {
    const { paths, makeTarget, init, read } = setup();
    const toml = '[mcp_servers.a]\ncommand = "a"\nargs = [\n  # pinned\n  "pkg@1",\n]\n';
    const codex = makeTarget('codex', 'config.toml', toml);
    const cursor = makeTarget('cursor', 'mcp.json', '{"mcpServers":{"b":{"command":"b"}}}');
    init([codex, cursor]);
    writeFileSync(codex.filePath, read(codex).replace(/\n/g, '\r\n'), 'utf8');
    const { b } = (JSON.parse(read(cursor)) as { mcpServers: { b: Record<string, unknown> } })
      .mcpServers;
    writeFileSync(
      cursor.filePath,
      JSON.stringify({ mcpServers: { b: { args: b.args, command: b.command } } }),
      'utf8',
    );

    expect(restoreBackupSnapshot(paths).ok).toBe(true);
    expect(read(codex)).toBe(toml.replace(/\n/g, '\r\n'));
    expect(read(cursor)).toBe('{"mcpServers":{"b":{"command":"b"}}}');
  });

  it.skipIf(process.platform === 'win32')(
    'does not follow a project config that now links out of the project',
    () => {
      const { root, paths, makeTarget, init, read } = setup();
      const project = join(root, 'project');
      mkdirSync(project);
      const target: AgentConfigTarget = {
        ...makeTarget('cursor', 'project/mcp.json', '{"mcpServers":{"a":{"command":"a"}}}'),
        scope: 'project',
      };
      init([target], undefined, project);
      const outside = join(root, 'outside.json');
      writeFileSync(outside, `${read(target)}\n`, 'utf8');
      const before = readFileSync(outside, 'utf8');
      unlinkSync(target.filePath);
      symlinkSync(outside, target.filePath);

      for (const force of [false, true]) {
        const res = restoreBackupSnapshot(paths, { force });
        expect(res.outcomes[0]?.status).toBe('failed');
        expect(res.outcomes[0]?.reason).toContain('outside the workspace');
      }
      expect(readFileSync(outside, 'utf8')).toBe(before);

      // Without the project folder there is nothing to check against, and nothing to undo.
      rmSync(project, { recursive: true });
      expect(restoreBackupSnapshot(paths).outcomes[0]?.status).toBe('skipped_missing');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not overwrite a config that changed after it was read',
    () => {
      const { paths, makeTarget, init, read, edit } = setup();
      const json = '{"mcpServers":{"a":{"command":"a"}}}';
      const claude = makeTarget('claude-desktop', 'claude.json', json);
      const cursor = makeTarget('cursor', 'mcp.json', json);
      init([claude, cursor]);
      // Both entries now plan a write to one file, so the first write makes the second plan stale.
      unlinkSync(cursor.filePath);
      symlinkSync(claude.filePath, cursor.filePath);
      edit(claude, '{"mcpServers"', '{"n":1,"mcpServers"');

      const res = restoreBackupSnapshot(paths);
      expect(res.ok).toBe(false);
      expect(res.outcomes.map((o) => o.status)).toEqual(['unwrapped', 'failed']);
      expect(res.outcomes[1]?.reason).toContain('changed while restore was running');
      expect(read(claude)).toBe('{"n":1,"mcpServers":{"a":{"command":"a"}}}');
    },
  );

  it('writes nothing when one changed config cannot be unwrapped safely', () => {
    const { paths, makeTarget, init, read, edit } = setup();
    const toml = '[mcp_servers.a]\ncommand = "a"\nargs = ["1"]\n';
    const json = JSON.stringify({ mcpServers: { b: { command: 'b' } } });
    const codex = makeTarget('codex', 'config.toml', toml);
    const cursor = makeTarget('cursor', 'mcp.json', json);
    init([codex, cursor]);
    const wrappedToml = read(codex);
    const wrappedJson = read(cursor);

    for (const [broken, reason] of [
      [wrappedJson.slice(0, -1), /cannot be parsed/],
      [wrappedJson.replace('"--",', ''), /entry of b is not valid/],
    ] as const) {
      writeFileSync(cursor.filePath, broken, 'utf8');
      const res = restoreBackupSnapshot(paths);
      expect(res.ok).toBe(false);
      expect(res.outcomes.map((o) => o.status)).toEqual(['skipped_blocked', 'skipped_drifted']);
      expect(res.outcomes[1]?.reason).toMatch(reason);
      expect(read(codex)).toBe(wrappedToml);
      expect(read(cursor)).toBe(broken);
    }

    // --force uses the whole backup only where unwrapping is impossible.
    writeFileSync(codex.filePath, `model = "x"\n${wrappedToml}`, 'utf8');
    const forced = restoreBackupSnapshot(paths, { force: true });
    expect(forced.outcomes.map((o) => o.status)).toEqual(['unwrapped', 'restored']);
    expect(read(codex)).toBe(`model = "x"\n${toml}`);
    expect(read(cursor)).toBe(json);
  });
});
