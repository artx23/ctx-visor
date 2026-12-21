import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { buildDaemonNodeExecArgs } from '../src/daemon/autostart.js';
import { resolveSpawnTarget } from '../src/proxy/win32-command.js';
import { getVisorPaths, resolveVisorHome } from '../src/shared/paths.js';
import { CTX_VISOR_VERSION } from '../src/shared/version.js';
import { parseWrapArgs } from '../src/wrap-entry.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(testDir, '..');
const distDir = resolve(cliRoot, 'dist');
const distBin = resolve(distDir, 'bin.js');
const distWrapEntry = resolve(distDir, 'wrap-entry.js');
const distDaemonEntry = resolve(distDir, 'daemon-entry.js');
const distUiIndex = resolve(distDir, 'ui/index.html');

const createdTempDirs: string[] = [];

function createIsolatedHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-visor-test-'));
  createdTempDirs.push(dir);
  return dir;
}

function collectReachableStaticBundleSources(entryFiles: string[]): Map<string, string> {
  const visited = new Map<string, string>();
  const queue = [...entryFiles];
  const staticImportRegex = /\bfrom\s+['"](\.[^'"]+\.js)['"]/g;

  while (queue.length > 0) {
    const currentFile = queue.shift()!;
    if (visited.has(currentFile)) {
      continue;
    }
    const content = readFileSync(currentFile, 'utf8');
    visited.set(currentFile, content);

    for (const match of content.matchAll(staticImportRegex)) {
      const relPath = match[1];
      if (relPath) {
        const nextFile = resolve(dirname(currentFile), relPath);
        if (!visited.has(nextFile) && existsSync(nextFile)) {
          queue.push(nextFile);
        }
      }
    }
  }

  return visited;
}

afterEach(() => {
  while (createdTempDirs.length > 0) {
    const dir = createdTempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('CLI packaging & fast-path bundle invariants', () => {
  it('isolates state paths via CTX_VISOR_HOME across POSIX and Windows', () => {
    const tempHome = createIsolatedHome();
    const resolved = resolveVisorHome({ CTX_VISOR_HOME: tempHome }, '/unused/home');
    expect(resolved).toBe(resolve(tempHome));

    const posixPaths = getVisorPaths(resolved, 'darwin');
    expect(posixPaths.policiesFile).toBe(join(resolved, 'policies.json'));
    expect(posixPaths.stateDbFile).toBe(join(resolved, 'state.db'));
    expect(posixPaths.shimExecutable).toBe(join(resolved, 'bin', 'ctx-visor'));

    const winPaths = getVisorPaths(resolved, 'win32');
    expect(winPaths.shimExecutable).toBe(join(resolved, 'bin', 'ctx-visor.cmd'));
  });

  it('unwraps Windows npm .cmd shims directly to node script execution', () => {
    const binDir = createIsolatedHome();
    const cliScriptDir = join(binDir, 'node_modules', 'npm', 'bin');
    mkdirSync(cliScriptDir, { recursive: true });
    const npxJs = join(cliScriptDir, 'npx-cli.js');
    writeFileSync(npxJs, '// mock npx cli\n', 'utf8');
    writeFileSync(
      join(binDir, 'npx.cmd'),
      '@ECHO off\r\n"%_PROG%" "%~dp0\\node_modules\\npm\\bin\\npx-cli.js" %*\r\n',
      'utf8',
    );

    const resolved = resolveSpawnTarget('npx', ['-y', '@modelcontextprotocol/server-memory'], {
      cwd: binDir,
      env: { PATH: `/nonexistent;${binDir}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      platform: 'win32',
    });

    expect(resolved.command).toBe(process.execPath);
    expect(resolved.args[0]).toContain('npx-cli.js');
    expect(resolved.args.slice(1)).toEqual(['-y', '@modelcontextprotocol/server-memory']);
    expect(resolved.shell).toBe(false);

    writeFileSync(
      join(binDir, 'CodexMcp.Cmd'),
      '@ECHO off\r\n"%_PROG%" "%~dp0\\node_modules\\npm\\bin\\npx-cli.js" %*\r\n',
      'utf8',
    );
    const mixedCaseResolved = resolveSpawnTarget('codexmcp', ['--stdio'], {
      cwd: createIsolatedHome(),
      env: { PATH: `/other;${binDir}`, PATHEXT: '.EXE;.CMD' },
      platform: 'win32',
    });
    expect(mixedCaseResolved.command).toBe(process.execPath);
    expect(mixedCaseResolved.args[0]).toContain('npx-cli.js');
  });

  it('returns non-zero for unknown top-level commands using isolated env', async () => {
    const tempHome = createIsolatedHome();
    let stdout = '';
    let stderr = '';

    const exitCode = await runCli(
      ['nonexistent-command'],
      {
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
      { CTX_VISOR_HOME: tempHome },
    );

    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('Unknown command "nonexistent-command"');
  });

  it('parses wrap arguments strictly and rejects malformed options', () => {
    const parsed = parseWrapArgs(['--server', 'github', '--', 'node', 'server.js', '--stdio']);
    expect(parsed).toEqual({
      serverName: 'github',
      command: 'node',
      commandArgs: ['server.js', '--stdio'],
    });

    expect(parseWrapArgs(['--server=postgres', '--', 'npx', 'pg-mcp']).serverName).toBe('postgres');
    expect(() => parseWrapArgs(['--server', 'github'])).toThrow(/Usage: ctx-visor wrap/);
    expect(() => parseWrapArgs(['--server', '--', 'node', 'server.js'])).toThrow(/Invalid --server name/);
    expect(() => parseWrapArgs(['--server', '-x', '--', 'node', 'server.js'])).toThrow(/Invalid --server name/);
    expect(() => parseWrapArgs(['--server=   ', '--', 'node', 'server.js'])).toThrow(/Invalid --server name/);
    expect(() => parseWrapArgs(['--unknown', '--', 'node', 'server.js'])).toThrow(/Unknown wrap option/);
  });

  it('bundles Web Studio static assets and preserves node: protocol imports without sqlite or console.log', () => {
    expect(existsSync(distUiIndex)).toBe(true);
    expect(readFileSync(distUiIndex, 'utf8')).toContain('ctx-visor Studio');

    expect(existsSync(distBin)).toBe(true);
    expect(existsSync(distWrapEntry)).toBe(true);
    expect(existsSync(distDaemonEntry)).toBe(true);

    const reachable = collectReachableStaticBundleSources([distBin, distWrapEntry]);
    const combinedSource = Array.from(reachable.values()).join('\n');
    expect(combinedSource).toContain('node:fs');

    for (const [filePath, source] of reachable.entries()) {
      expect(source, `Forbidden sqlite import in ${filePath}`).not.toMatch(/['"](?:node:)?sqlite['"]/);
      expect(source, `Forbidden node:http import in ${filePath}`).not.toMatch(/['"](?:node:)?http['"]/);
      expect(source, `Forbidden gpt-tokenizer in ${filePath}`).not.toContain('gpt-tokenizer');
      expect(source, `Forbidden console.log in ${filePath}`).not.toContain('console.log(');
    }

    const daemonReachable = collectReachableStaticBundleSources([distDaemonEntry]);
    const combinedDaemonSource = Array.from(daemonReachable.values()).join('\n');
    expect(combinedDaemonSource).toContain('node:sqlite');
    for (const [filePath, source] of daemonReachable.entries()) {
      expect(source, `Forbidden console.log in ${filePath}`).not.toContain('console.log(');
    }
  });

  it('executes built CLI binary with strict stdout purity and fast wrap module load', () => {
    const tempHome = createIsolatedHome();
    const versionOut = execFileSync(process.execPath, [distBin, '--version'], {
      env: { ...process.env, CTX_VISOR_HOME: tempHome },
      encoding: 'utf8',
    });
    expect(versionOut.trim()).toBe(CTX_VISOR_VERSION);

    const helpRun = spawnSync(process.execPath, [distBin, 'wrap', '--help'], {
      env: { ...process.env, CTX_VISOR_HOME: tempHome },
      encoding: 'utf8',
    });
    expect(helpRun.status).toBe(0);
    expect(helpRun.stdout).toBe('');
    expect(helpRun.stderr).toContain('Usage: ctx-visor wrap');

    const noopChildRun = spawnSync(
      process.execPath,
      [distBin, 'wrap', '--server', 'github', '--', process.execPath, '-e', 'process.exit(0)'],
      {
        env: { ...process.env, CTX_VISOR_HOME: tempHome, CTX_VISOR_AUTOSTART_DAEMON: '0' },
        encoding: 'utf8',
      },
    );
    expect(noopChildRun.status).toBe(0);
    expect(noopChildRun.stdout).toBe('');

    const wrapFileUrl = pathToFileURL(distWrapEntry).href;
    const benchOut = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const t0 = performance.now();
         const mod = await import(${JSON.stringify(wrapFileUrl)});
         mod.parseWrapArgs(['--server', 'codex', '--', 'node', 'srv.js']);
         process.stdout.write(String(performance.now() - t0));`,
      ],
      {
        env: { ...process.env, CTX_VISOR_HOME: tempHome },
        encoding: 'utf8',
      },
    );
    const maxColdImportMs = process.env.CI === 'true' ? 200 : 50;
    expect(Number(benchOut.trim())).toBeLessThan(maxColdImportMs);

    expect(buildDaemonNodeExecArgs('/dist/daemon-entry.js', '22.5.0')).toEqual([
      '--no-warnings',
      '--experimental-sqlite',
      '/dist/daemon-entry.js',
    ]);
    expect(buildDaemonNodeExecArgs('/dist/daemon-entry.js', '22.13.0')).toEqual([
      '--no-warnings',
      '/dist/daemon-entry.js',
    ]);
    expect(buildDaemonNodeExecArgs('/dist/daemon-entry.js', '23.2.0')).toEqual([
      '--no-warnings',
      '--experimental-sqlite',
      '/dist/daemon-entry.js',
    ]);
    expect(buildDaemonNodeExecArgs('/dist/daemon-entry.js', '23.4.0')).toEqual([
      '--no-warnings',
      '/dist/daemon-entry.js',
    ]);
    expect(buildDaemonNodeExecArgs('/dist/daemon-entry.js', '26.15.0')).toEqual([
      '--no-warnings',
      '/dist/daemon-entry.js',
    ]);
  });
});
