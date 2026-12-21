import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { discoverAgentConfigTargets } from '../src/config-discovery/discovery.js';
import { getVisorPaths } from '../src/shared/paths.js';
import { CTX_VISOR_VERSION } from '../src/shared/version.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const distBin = resolve(testDir, '..', 'dist', 'bin.js');

function createIoCapture() {
  let stdout = '';
  let stderr = '';
  return {
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    io: {
      stdout: {
        write(chunk: string | Uint8Array) {
          stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
          return true;
        },
      },
      stderr: {
        write(chunk: string | Uint8Array) {
          stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
          return true;
        },
      },
    },
  };
}

function createIsolatedEnv(sandbox: string, userHome: string, visorHome: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: userHome,
    USERPROFILE: userHome,
    CTX_VISOR_HOME: visorHome,
    CODEX_HOME: join(userHome, '.codex'),
    CLAUDE_CONFIG_DIR: userHome,
    APPDATA: join(sandbox, 'appdata'),
    LOCALAPPDATA: join(sandbox, 'localappdata'),
    XDG_CONFIG_HOME: join(sandbox, 'xdg-config'),
    CI: 'true',
  };
}

describe('CLI init, restore, status, and doctor E2E', () => {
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

  it('discovers Codex TOML + Claude + Cursor configs inside sandbox, backs up with SHA-256, installs working shim, passes doctor/status, and restores byte-for-byte', async () => {
    const sandbox = makeTempDir('ctx-visor-cli-e2e-');
    const userHome = join(sandbox, 'home');
    const projectDir = join(sandbox, 'workspace');
    const visorHome = join(sandbox, 'visor-state');

    mkdirSync(join(userHome, '.codex'), { recursive: true });
    mkdirSync(join(userHome, '.cursor'), { recursive: true });
    mkdirSync(join(projectDir, '.codex'), { recursive: true });

    const codexGlobalPath = join(userHome, '.codex', 'config.toml');
    const codexProjectPath = join(projectDir, '.codex', 'config.toml');
    const claudeGlobalPath = join(userHome, '.claude.json');
    const projectMcpPath = join(projectDir, '.mcp.json');
    const cursorGlobalPath = join(userHome, '.cursor', 'mcp.json');

    const codexGlobalOrig = [
      '# Codex Global',
      'model = "gpt-5-codex"',
      '',
      '[mcp_servers.github]',
      'command = "npx"',
      'args = ["-y", "@modelcontextprotocol/server-github"]',
      '',
      '[mcp_servers.github.env]',
      'GITHUB_TOKEN = "ghp_mock_keep_untouched_1234567890123456"',
      '',
    ].join('\n');

    const codexProjectOrig = [
      '[mcp_servers.postgres]',
      'command = "node"',
      'args = ["scripts/pg-mcp.js"]',
      '',
    ].join('\n');

    const claudeGlobalOrig = JSON.stringify(
      {
        projects: {
          [projectDir]: {
            mcpServers: {
              filesystem: {
                command: 'npx',
                args: ['-y', '@modelcontextprotocol/server-filesystem', projectDir],
              },
            },
          },
        },
      },
      null,
      2,
    );

    const projectMcpOrig = `{
  // Workspace MCP server
  "mcpServers": {
    "linear": {
      "command": "node",
      "args": ["linear.js"]
    }
  }
}
`;

    const cursorGlobalOrig = JSON.stringify(
      {
        mcpServers: {
          sentry: {
            command: 'npx',
            args: ['-y', '@sentry/mcp-server'],
          },
          remoteDocs: {
            url: 'https://docs.example.com/mcp',
          },
        },
      },
      null,
      2,
    );

    writeFileSync(codexGlobalPath, codexGlobalOrig, 'utf8');
    writeFileSync(codexProjectPath, codexProjectOrig, 'utf8');
    writeFileSync(claudeGlobalPath, claudeGlobalOrig, 'utf8');
    writeFileSync(projectMcpPath, projectMcpOrig, 'utf8');
    writeFileSync(cursorGlobalPath, cursorGlobalOrig, 'utf8');

    const env = createIsolatedEnv(sandbox, userHome, visorHome);
    const commonOpts = {
      cwd: projectDir,
      homeDir: userHome,
      binEntryPath: distBin,
    };

    // Confirm discovery stays strictly inside the isolated sandbox on all platforms.
    const discoveredTargets = discoverAgentConfigTargets({
      env,
      homeDir: userHome,
      cwd: projectDir,
    });
    for (const t of discoveredTargets) {
      expect(t.filePath.startsWith(sandbox)).toBe(true);
    }

    const dryCap = createIoCapture();
    expect(await runCli(['init', '--dry-run'], dryCap.io, env, commonOpts)).toBe(0);
    expect(dryCap.stdout).toContain('Dry run:');
    expect(readFileSync(codexGlobalPath, 'utf8')).toBe(codexGlobalOrig);
    expect(existsSync(getVisorPaths(visorHome).shimExecutable)).toBe(false);

    const noYesCap = createIoCapture();
    expect(await runCli(['init'], noYesCap.io, env, commonOpts)).toBe(2);
    expect(noYesCap.stderr).toContain('--yes');
    expect(readFileSync(codexGlobalPath, 'utf8')).toBe(codexGlobalOrig);

    const initCap = createIoCapture();
    expect(await runCli(['init', '--yes'], initCap.io, env, commonOpts)).toBe(0);
    expect(initCap.stdout).toContain('Wrapped 5 MCP server(s) across 5 config file(s)');
    expect(initCap.stdout).toContain('Backup snapshot:');
    expect(initCap.stdout).not.toContain('ghp_mock_keep_untouched');

    const paths = getVisorPaths(visorHome);
    expect(existsSync(paths.shimExecutable)).toBe(true);
    expect(existsSync(paths.policiesFile)).toBe(true);

    const shimVersionRun =
      process.platform === 'win32'
        ? spawnSync(
            env.ComSpec ?? env.COMSPEC ?? 'cmd.exe',
            ['/d', '/s', '/c', `""${paths.shimExecutable}" --version"`],
            {
              encoding: 'utf8',
              env,
              windowsVerbatimArguments: true,
            },
          )
        : spawnSync(paths.shimExecutable, ['--version'], {
            encoding: 'utf8',
            env,
          });
    expect(shimVersionRun.status, shimVersionRun.stderr).toBe(0);
    expect(shimVersionRun.stdout.trim()).toBe(CTX_VISOR_VERSION);

    const secondInitCap = createIoCapture();
    expect(await runCli(['init', '--yes'], secondInitCap.io, env, commonOpts)).toBe(0);
    expect(secondInitCap.stdout).toContain('already wrapped');
    expect(secondInitCap.stdout).toContain('is healthy');

    const statusCap = createIoCapture();
    expect(await runCli(['status', '--json'], statusCap.io, env, commonOpts)).toBe(0);
    const statusJson = JSON.parse(statusCap.stdout) as {
      shim: { healthy: boolean };
      configs: {
        wrappedServers: number;
        unwrappedServers: number;
        skippedRemoteServers: number;
        invalidServers: number;
      };
    };
    expect(statusJson.shim.healthy).toBe(true);
    expect(statusJson.configs.wrappedServers).toBe(5);
    expect(statusJson.configs.unwrappedServers).toBe(0);
    expect(statusJson.configs.skippedRemoteServers).toBe(1);
    expect(statusJson.configs.invalidServers).toBe(0);

    const doctorCap = createIoCapture();
    expect(await runCli(['doctor', '--json'], doctorCap.io, env, commonOpts)).toBe(0);
    const doctorJson = JSON.parse(doctorCap.stdout) as {
      ok: boolean;
      checks: Array<{ id: string; status: string }>;
    };
    expect(doctorJson.ok).toBe(true);
    expect(doctorJson.checks.find((c) => c.id === 'local_shim')?.status).toBe('pass');
    expect(doctorJson.checks.find((c) => c.id === 'agent_configs')?.status).toBe('pass');

    const listCap = createIoCapture();
    expect(await runCli(['restore', '--list'], listCap.io, env, commonOpts)).toBe(0);
    expect(listCap.stdout).toContain('5 file(s), 5 server(s)');

    const restoreCap = createIoCapture();
    expect(await runCli(['restore'], restoreCap.io, env, commonOpts)).toBe(0);
    expect(restoreCap.stdout).toContain('[restored]');

    expect(readFileSync(codexGlobalPath, 'utf8')).toBe(codexGlobalOrig);
    expect(readFileSync(codexProjectPath, 'utf8')).toBe(codexProjectOrig);
    expect(readFileSync(claudeGlobalPath, 'utf8')).toBe(claudeGlobalOrig);
    expect(readFileSync(projectMcpPath, 'utf8')).toBe(projectMcpOrig);
    expect(readFileSync(cursorGlobalPath, 'utf8')).toBe(cursorGlobalOrig);
  });

  it('rejects empty/unmatched filter options, aborts on concurrent edit during confirm, and rolls back sequential inits with restore --all', async () => {
    const sandbox = makeTempDir('ctx-visor-cli-edge-');
    const userHome = join(sandbox, 'home');
    const projectDir = join(sandbox, 'workspace');
    const visorHome = join(sandbox, 'visor-state');

    mkdirSync(join(userHome, '.codex'), { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const codexPath = join(userHome, '.codex', 'config.toml');
    const originalToml =
      '[mcp_servers.alpha]\ncommand = "node"\nargs = ["alpha.js"]\n\n' +
      '[mcp_servers.beta]\ncommand = "node"\nargs = ["beta.js"]\n';
    writeFileSync(codexPath, originalToml, 'utf8');

    const env = createIsolatedEnv(sandbox, userHome, visorHome);
    const commonOpts = {
      cwd: projectDir,
      homeDir: userHome,
      binEntryPath: distBin,
    };

    for (const badArgs of [
      ['init', '--agent='],
      ['init', '--agent=,'],
      ['init', '--server='],
      ['init', '--server', 'does-not-exist', '--yes'],
      ['restore', '--backup='],
      ['restore', '--all', '--list'],
    ]) {
      const cap = createIoCapture();
      expect(await runCli(badArgs, cap.io, env, commonOpts), badArgs.join(' ')).toBe(2);
      expect(cap.stderr.length).toBeGreaterThan(0);
    }

    // Concurrent edit during interactive confirmation aborts cleanly without overwriting the edit.
    const concurrentCap = createIoCapture();
    const concurrentCode = await runCli(['init'], concurrentCap.io, env, {
      ...commonOpts,
      confirm: async () => {
        writeFileSync(codexPath, `${originalToml}# edited during prompt\n`, 'utf8');
        return true;
      },
    });
    expect(concurrentCode).toBe(1);
    expect(concurrentCap.stderr).toContain('changed on disk');
    expect(readFileSync(codexPath, 'utf8')).toContain('# edited during prompt');

    // Reset file and apply two sequential --server init runs, then unwind both via restore --all.
    writeFileSync(codexPath, originalToml, 'utf8');
    expect(
      await runCli(['init', '--server', 'alpha', '--yes'], createIoCapture().io, env, commonOpts),
    ).toBe(0);
    expect(
      await runCli(['init', '--server', 'beta', '--yes'], createIoCapture().io, env, commonOpts),
    ).toBe(0);

    const restoreAllCap = createIoCapture();
    expect(await runCli(['restore', '--all'], restoreAllCap.io, env, commonOpts)).toBe(0);
    expect(readFileSync(codexPath, 'utf8')).toBe(originalToml);
  });

  it('flags broken Node runtime, invalid policies/configs, missing wrappers, and never leaks canary secrets in doctor output', async () => {
    const sandbox = makeTempDir('ctx-visor-doctor-fail-');
    const userHome = join(sandbox, 'home');
    const projectDir = join(sandbox, 'workspace');
    const visorHome = join(sandbox, 'visor-state');

    mkdirSync(join(userHome, '.codex'), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(visorHome, { recursive: true });

    const canaryToken = 'ghp_1234567890abcdef1234567890abcdef1234';
    const paths = getVisorPaths(visorHome);
    writeFileSync(
      paths.policiesFile,
      JSON.stringify({
        version: 1,
        defaultAction: 'allow',
        rules: [],
        disabledTools: {},
        customRedactionPatterns: [{ id: 'bad', label: 'bad', pattern: `(${canaryToken}` }],
      }),
      'utf8',
    );
    writeFileSync(
      join(userHome, '.codex', 'config.toml'),
      `[mcp_servers.github]\ncommand = "/nonexistent/custom/ctx-visor"\nargs = ["wrap", "--server", "github", "--", "npx"]\n`,
      'utf8',
    );

    const env = createIsolatedEnv(sandbox, userHome, visorHome);

    const docCap = createIoCapture();
    const exitCode = await runCli(['doctor', '--json'], docCap.io, env, {
      cwd: projectDir,
      homeDir: userHome,
      nodeVersion: '20.18.0',
    });

    expect(exitCode).toBe(1);
    expect(docCap.stdout).not.toContain(canaryToken);
    expect(docCap.stderr).not.toContain(canaryToken);
    const parsed = JSON.parse(docCap.stdout) as {
      ok: boolean;
      checks: Array<{ id: string; status: string }>;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.checks.find((c) => c.id === 'node_runtime')?.status).toBe('fail');
    expect(parsed.checks.find((c) => c.id === 'policies')?.status).toBe('fail');
    expect(parsed.checks.find((c) => c.id === 'local_shim')?.status).toBe('fail');
    expect(parsed.checks.find((c) => c.id === 'agent_configs')?.status).toBe('fail');
  });
});
