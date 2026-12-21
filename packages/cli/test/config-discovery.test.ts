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

    // Missing live file requires --force to recreate.
    unlinkSync(cursorPath);
    const missingRes = restoreBackupSnapshot(paths, { backupId: manifest1.backupId });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.outcomes[1]?.status).toBe('skipped_drifted');
    // Two-phase preflight must NOT touch file 1 when file 2 fails preflight.
    expect(readFileSync(codexConfigPath, 'utf8')).toBe(planCodex.patchedContent);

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
