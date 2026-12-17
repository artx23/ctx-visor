import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { getVisorPaths, resolveVisorHome } from '../src/shared/paths.js';
import { CTX_VISOR_VERSION } from '../src/shared/version.js';
import { parseWrapArgs } from '../src/wrap-entry.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(testDir, '..');
const distDir = resolve(cliRoot, 'dist');
const distBin = resolve(distDir, 'bin.js');
const distWrapEntry = resolve(distDir, 'wrap-entry.js');
const distUiIndex = resolve(distDir, 'ui/index.html');

const createdTempDirs: string[] = [];

function createIsolatedHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-visor-test-'));
  createdTempDirs.push(dir);
  return dir;
}

/**
 * Recursively collects source code of an ESM bundle entrypoint and all static relative chunks
 * (`./chunk-*.js`) reachable on the `wrap` fast path. Excludes dynamic `import('./cli.js')`.
 */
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

describe('Story 1.1: Monorepo Foundation & Architectural Guards', () => {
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

  it('injects isolated env into runCli without touching global process.env', async () => {
    const tempHome = createIsolatedHome();
    let stdout = '';
    let stderr = '';

    const exitCode = await runCli(
      ['status'],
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

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(stdout).toContain(resolve(tempHome));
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
    expect(() => parseWrapArgs(['--server', '--', 'node', 'server.js'])).toThrow(
      /Invalid --server name/,
    );
    expect(() => parseWrapArgs(['--server', '-x', '--', 'node', 'server.js'])).toThrow(
      /Invalid --server name/,
    );
    expect(() => parseWrapArgs(['--server=   ', '--', 'node', 'server.js'])).toThrow(
      /Invalid --server name/,
    );
    expect(() => parseWrapArgs(['--unknown', '--', 'node', 'server.js'])).toThrow(
      /Unknown wrap option/,
    );
  });

  it('bundles Web Studio static assets into packages/cli/dist/ui', () => {
    expect(existsSync(distUiIndex)).toBe(true);
    const html = readFileSync(distUiIndex, 'utf8');
    expect(html).toContain('ctx-visor Studio');
  });

  it('keeps wrap fast-path bundle and all shared chunks free of heavy daemon imports and console.log', () => {
    expect(existsSync(distBin)).toBe(true);
    expect(existsSync(distWrapEntry)).toBe(true);

    const reachable = collectReachableStaticBundleSources([distBin, distWrapEntry]);
    expect(reachable.size).toBeGreaterThanOrEqual(2);

    for (const [filePath, source] of reachable.entries()) {
      expect(source, `Forbidden node:sqlite in ${filePath}`).not.toContain('node:sqlite');
      expect(source, `Forbidden gpt-tokenizer in ${filePath}`).not.toContain('gpt-tokenizer');
      expect(source, `Forbidden console.log in ${filePath}`).not.toContain('console.log(');
    }
  });

  it('executes built CLI binary cleanly with strict stdout purity in wrap mode', () => {
    const tempHome = createIsolatedHome();
    const versionOut = execFileSync(process.execPath, [distBin, '--version'], {
      env: { ...process.env, CTX_VISOR_HOME: tempHome },
      encoding: 'utf8',
    });
    expect(versionOut.trim()).toBe(CTX_VISOR_VERSION);

    const okRun = spawnSync(
      process.execPath,
      [distBin, 'wrap', '--server', 'github', '--', 'node', 'server.js'],
      {
        env: { ...process.env, CTX_VISOR_HOME: tempHome },
        encoding: 'utf8',
      },
    );
    expect(okRun.status).toBe(0);
    expect(okRun.stdout).toBe('');

    const badRun = spawnSync(process.execPath, [distBin, 'wrap'], {
      env: { ...process.env, CTX_VISOR_HOME: tempHome },
      encoding: 'utf8',
    });
    expect(badRun.status).toBe(2);
    expect(badRun.stdout).toBe('');
    expect(badRun.stderr).toContain('Usage: ctx-visor wrap');
  });
});
