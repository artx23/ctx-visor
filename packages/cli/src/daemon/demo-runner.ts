import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, win32 as pathWin32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getVisorPaths, resolveVisorHome } from '../shared/paths.js';
import { isProcessAlive } from '../shared/process-utils.js';
import type { DaemonMeta } from '../shared/protocol.js';
import { ensureDaemonRunning, stopRunningDaemon } from './autostart.js';
import { DemoSimulator, seedDemoLocalSessions } from './demo-simulator.js';
import { readDaemonMeta } from './lock-manager.js';

const HEX_BOOTSTRAP_CODE_REGEX = /^[0-9a-f]{32,128}$/i;
const MAX_BOOTSTRAP_RESPONSE_BYTES = 16 * 1024;
const STALE_DEMO_DIR_MAX_AGE_MS = 12 * 60 * 60 * 1_000;

export function isValidStudioBootstrapUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== 'http:' ||
      parsed.hostname !== '127.0.0.1' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== ''
    ) {
      return false;
    }
    if (!/^\d{1,5}$/.test(parsed.port)) {
      return false;
    }
    const numericPort = Number(parsed.port);
    if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65_535) {
      return false;
    }
    if (!parsed.hash.startsWith('#code=')) {
      return false;
    }
    const code = parsed.hash.slice('#code='.length);
    return HEX_BOOTSTRAP_CODE_REGEX.test(code);
  } catch {
    return false;
  }
}

export function resolveTrustedBrowserOpener(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (candidate: string) => boolean = existsSync,
): { command: string; prefixArgs: string[] } | undefined {
  if (platform === 'darwin') {
    return fileExists('/usr/bin/open')
      ? { command: '/usr/bin/open', prefixArgs: [] }
      : undefined;
  }

  if (platform === 'win32') {
    const sysRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
    const rundllPath = pathWin32.join(sysRoot, 'System32', 'rundll32.exe');
    return fileExists(rundllPath)
      ? { command: rundllPath, prefixArgs: ['url.dll,FileProtocolHandler'] }
      : undefined;
  }

  for (const candidate of ['/usr/bin/xdg-open', '/bin/xdg-open', '/usr/local/bin/xdg-open']) {
    if (fileExists(candidate)) {
      return { command: candidate, prefixArgs: [] };
    }
  }
  return undefined;
}

function createPrivateRedirectHtmlFile(studioUrl: string, targetDir: string): string | undefined {
  try {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const filePath = join(targetDir, `studio-launch-${randomBytes(8).toString('hex')}.html`);
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light dark"><meta http-equiv="refresh" content="0;url=${studioUrl}"><title>Opening ctx-visor Studio…</title></head><body style="font-family:system-ui,sans-serif;padding:24px">Opening ctx-visor Web Studio…</body></html>`;
    writeFileSync(filePath, html, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Ignore chmod limitation on Windows NTFS.
    }
    const cleanupTimer = setTimeout(() => {
      try {
        unlinkSync(filePath);
      } catch {
        // Already cleaned up.
      }
    }, 15_000);
    cleanupTimer.unref();
    return pathToFileURL(filePath).href;
  } catch {
    return undefined;
  }
}

export function tryOpenBrowserUrl(
  url: string,
  platform: NodeJS.Platform = process.platform,
  options: { env?: NodeJS.ProcessEnv; launcherDir?: string } = {},
): boolean {
  if (!isValidStudioBootstrapUrl(url)) {
    return false;
  }

  const opener = resolveTrustedBrowserOpener(platform, options.env ?? process.env);
  if (!opener) {
    return false;
  }

  const launchTarget =
    (options.launcherDir ? createPrivateRedirectHtmlFile(url, options.launcherDir) : undefined) ??
    url;

  try {
    const child = spawn(opener.command, [...opener.prefixArgs, launchTarget], {
      cwd: tmpdir(),
      stdio: 'ignore',
      detached: true,
      shell: false,
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function tryOpenBrowserUrlAsync(
  url: string,
  platform: NodeJS.Platform = process.platform,
  options: { env?: NodeJS.ProcessEnv; launcherDir?: string } = {},
): Promise<boolean> {
  if (!isValidStudioBootstrapUrl(url)) {
    return Promise.resolve(false);
  }

  const opener = resolveTrustedBrowserOpener(platform, options.env ?? process.env);
  if (!opener) {
    return Promise.resolve(false);
  }

  const launchTarget =
    (options.launcherDir ? createPrivateRedirectHtmlFile(url, options.launcherDir) : undefined) ??
    url;

  return new Promise<boolean>((resolveOpen) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (!settled) {
        settled = true;
        resolveOpen(ok);
      }
    };

    try {
      const child = spawn(opener.command, [...opener.prefixArgs, launchTarget], {
        cwd: tmpdir(),
        stdio: 'ignore',
        detached: true,
        shell: false,
        windowsHide: true,
      });

      child.once('error', () => {
        finish(false);
      });
      child.once('spawn', () => {
        child.unref();
        finish(true);
      });
    } catch {
      finish(false);
    }
  });
}

function sweepStaleDemoDirectories(): void {
  const baseTmp = tmpdir();
  const now = Date.now();
  try {
    for (const name of readdirSync(baseTmp)) {
      if (!name.startsWith('ctx-visor-demo-')) {
        continue;
      }
      const candidateDir = join(baseTmp, name);
      try {
        const st = statSync(candidateDir);
        if (!st.isDirectory() || now - st.mtimeMs < STALE_DEMO_DIR_MAX_AGE_MS) {
          continue;
        }
        const meta = readDaemonMeta(join(candidateDir, 'daemon.json'));
        if (meta && isProcessAlive(meta.pid)) {
          continue;
        }
        rmSync(candidateDir, { recursive: true, force: true });
      } catch {
        // Ignore concurrent removal or permission mismatch.
      }
    }
  } catch {
    // Ignore unreadable tmpdir.
  }
}

function requestOneTimeBootstrapCode(meta: DaemonMeta, timeoutMs = 1_500): Promise<string> {
  return new Promise((resolveCode, rejectCode) => {
    let settled = false;
    const finish = (err?: Error, code?: string) => {
      if (settled) {
        return;
      }
      settled = true;
      if (err || !code) {
        rejectCode(err ?? new Error('Missing bootstrap code from daemon.'));
      } else {
        resolveCode(code);
      }
    };

    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: meta.port,
        path: '/api/ui-session/bootstrap',
        method: 'POST',
        agent: false,
        timeout: timeoutMs,
        headers: {
          Host: `127.0.0.1:${meta.port}`,
          Authorization: `Bearer ${meta.token}`,
          'Content-Type': 'application/json',
          'Content-Length': '2',
          Connection: 'close',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (c: Buffer) => {
          totalBytes += c.length;
          if (totalBytes > MAX_BOOTSTRAP_RESPONSE_BYTES) {
            req.destroy();
            finish(new Error('Oversized bootstrap payload from daemon.'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          if (settled) {
            return;
          }
          if (res.statusCode !== 200) {
            finish(new Error(`Daemon bootstrap returned HTTP ${res.statusCode ?? 0}.`));
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              code?: string;
            };
            if (typeof parsed.code === 'string' && HEX_BOOTSTRAP_CODE_REGEX.test(parsed.code)) {
              finish(undefined, parsed.code);
            } else {
              finish(new Error('Invalid bootstrap payload from daemon.'));
            }
          } catch (err: unknown) {
            finish(err instanceof Error ? err : new Error(String(err)));
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish(new Error('Timed out requesting UI session bootstrap code.'));
    });
    req.on('error', (err) => {
      finish(err);
    });
    req.end('{}');
  });
}

export interface RunUiCommandOptions {
  demo: boolean;
  openBrowser: boolean;
  port?: number;
  dripIntervalMs?: number;
  env: NodeJS.ProcessEnv;
  stdout: Pick<NodeJS.WriteStream, 'write'>;
  stderr: Pick<NodeJS.WriteStream, 'write'>;
  stopSignal?: AbortSignal;
  onReady?: (info: {
    url: string;
    port: number;
    code: string;
    demo: boolean;
    demoHomeDir?: string;
  }) => void;
}

export async function runUiStudioCommand(options: RunUiCommandOptions): Promise<number> {
  if (!options.demo) {
    const homeDir = resolveVisorHome(options.env);
    const paths = getVisorPaths(homeDir);
    const meta = await ensureDaemonRunning({
      env: options.env,
      homeDir,
      port: options.port,
      unrefTimers: false,
    });
    const code = await requestOneTimeBootstrapCode(meta);
    const studioUrl = `http://127.0.0.1:${meta.port}/#code=${code}`;
    const baseOriginUrl = `http://127.0.0.1:${meta.port}/`;

    let opened = false;
    if (options.openBrowser) {
      opened = await tryOpenBrowserUrlAsync(studioUrl, process.platform, {
        env: options.env,
        launcherDir: paths.homeDir,
      });
    }

    if (opened) {
      options.stdout.write(`ctx-visor Web Studio opened at ${baseOriginUrl}\n`);
    } else {
      options.stdout.write(`ctx-visor Web Studio: ${studioUrl}\n`);
    }

    options.onReady?.({ url: studioUrl, port: meta.port, code, demo: false });
    return 0;
  }

  sweepStaleDemoDirectories();

  // Run `--demo` inside an isolated ephemeral directory and dedicated daemon subprocess.
  const demoHomeDir = mkdtempSync(join(tmpdir(), 'ctx-visor-demo-'));
  try {
    chmodSync(demoHomeDir, 0o700);
  } catch {
    // Ignore chmod limitation on Windows NTFS.
  }

  const demoSources = seedDemoLocalSessions(demoHomeDir);

  const demoEnv: NodeJS.ProcessEnv = {
    ...options.env,
    CTX_VISOR_HOME: demoHomeDir,
    CTX_VISOR_CLAUDE_PROJECTS_DIR: demoSources.claudeProjectsDir,
    CTX_VISOR_CLAUDE_DESKTOP_DIR: demoSources.claudeDesktopDir,
    CTX_VISOR_CODEX_HOME_DIR: demoSources.codexHomeDir,
    CTX_VISOR_ANTIGRAVITY_BRAIN_DIR: demoSources.antigravityBrainDir,
  };

  let simulator: DemoSimulator | undefined;
  let cleanupPromise: Promise<void> | undefined;
  let stopRequested = false;
  let wakeWaiter: (() => void) | undefined;

  const removeDemoDirSyncFallback = () => {
    try {
      rmSync(demoHomeDir, { recursive: true, force: true });
    } catch {
      // Best-effort process-exit fallback.
    }
  };

  const requestStop = () => {
    stopRequested = true;
    wakeWaiter?.();
  };

  process.on('SIGINT', requestStop);
  process.on('SIGTERM', requestStop);
  if (process.platform !== 'win32') {
    process.on('SIGHUP', requestStop);
  }
  process.once('exit', removeDemoDirSyncFallback);
  options.stopSignal?.addEventListener('abort', requestStop, { once: true });

  const cleanupDemo = (): Promise<void> => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        try {
          await simulator?.stop();
        } catch {
          // Proceed with daemon teardown.
        } finally {
          try {
            await stopRunningDaemon({ homeDir: demoHomeDir });
          } catch {
            // Proceed with directory removal.
          } finally {
            try {
              rmSync(demoHomeDir, {
                recursive: true,
                force: true,
                maxRetries: 5,
                retryDelay: 50,
              });
            } catch {
              // Ignore final removal failure.
            }
          }
        }
      })();
    }
    return cleanupPromise;
  };

  try {
    if (options.stopSignal?.aborted || stopRequested) {
      return 0;
    }

    const meta = await ensureDaemonRunning({
      homeDir: demoHomeDir,
      env: demoEnv,
      port: options.port ?? 0,
      idleExitMs: 0,
      exitWithOwner: true,
      unrefTimers: false,
    });

    if (options.stopSignal?.aborted || stopRequested) {
      return 0;
    }

    simulator = new DemoSimulator({
      daemonMeta: meta,
      dripIntervalMs: options.dripIntervalMs,
    });
    await simulator.start();

    const code = await requestOneTimeBootstrapCode(meta);
    const studioUrl = `http://127.0.0.1:${meta.port}/#code=${code}`;
    const baseOriginUrl = `http://127.0.0.1:${meta.port}/`;

    let opened = false;
    if (options.openBrowser) {
      opened = await tryOpenBrowserUrlAsync(studioUrl, process.platform, {
        env: options.env,
        launcherDir: demoHomeDir,
      });
    }

    if (opened) {
      options.stdout.write(
        `ctx-visor Web Studio (demo mode) opened at ${baseOriginUrl}\nSimulating live MCP traffic across github, postgres, supabase, and filesystem. Press Ctrl+C to stop.\n`,
      );
    } else {
      options.stdout.write(
        `ctx-visor Web Studio (demo mode): ${studioUrl}\nSimulating live MCP traffic across github, postgres, supabase, and filesystem. Press Ctrl+C to stop.\n`,
      );
    }

    options.onReady?.({
      url: studioUrl,
      port: meta.port,
      code,
      demo: true,
      demoHomeDir,
    });

    if (!stopRequested && !options.stopSignal?.aborted) {
      await new Promise<void>((resolveWait) => {
        wakeWaiter = resolveWait;
        if (stopRequested || options.stopSignal?.aborted) {
          resolveWait();
        }
      });
    }

    return 0;
  } finally {
    await cleanupDemo();
    process.off('SIGINT', requestStop);
    process.off('SIGTERM', requestStop);
    if (process.platform !== 'win32') {
      process.off('SIGHUP', requestStop);
    }
    process.off('exit', removeDemoDirSyncFallback);
    options.stopSignal?.removeEventListener('abort', requestStop);
  }
}
