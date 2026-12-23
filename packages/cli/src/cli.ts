import { parseArgs } from 'node:util';
import { SecretRedactor } from './engines/secret-redactor.js';
import { formatErrorMessage } from './shared/errors.js';
import { CTX_VISOR_VERSION, DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from './shared/version.js';
import { sanitizeTerminalText } from './shared/wrap-validation.js';

function sanitizeErrorText(error: unknown): string {
  return sanitizeTerminalText(new SecretRedactor().redactString(formatErrorMessage(error)).value);
}

const HELP_TEXT = `ctx-visor v${CTX_VISOR_VERSION} — Local Context Firewall, Secret Shield & Token X-Ray for MCP

Usage:
  ctx-visor <command> [options]

Commands:
  init                Discover and wrap local MCP configs (OpenAI Codex, Claude, Cursor)
  restore             Unwrap MCP servers and restore the original configs from backups
  wrap -- <cmd...>    Run fast stdio JSON-RPC firewall shim around an MCP server
  ui [--demo]         Launch Web Studio on http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}
  status              Show local daemon status, saved tokens, and redacted secrets
  doctor              Verify Node runtime, daemon health, shim, and wrapped agent configs

Options:
  --yes, -y           Apply config changes without interactive prompt (init)
  --dry-run           Preview config changes or restore actions without writing files
  --agent <name>      Filter agent config (codex, claude-code, cursor, claude-desktop)
  --server <name>     Filter specific MCP server name to wrap (init)
  --list              List available backup snapshots (restore)
  --all               Roll back all backup snapshots from newest to oldest (restore)
  --backup <id>       Restore a specific backup snapshot ID (restore)
  --force             Use the whole backup for configs that cannot be unwrapped (restore)
  --demo              Start Web Studio with simulated MCP traffic in an isolated environment
  --no-open           Print Web Studio URL without launching the system browser
  --port <port>       Override local daemon port for Web Studio
  --json              Emit machine-readable JSON output (status, doctor)
  -h, --help          Show help message
  -v, --version       Print version
`;

export interface CliExecutionOptions {
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  nodeExecPath?: string;
  binEntryPath?: string;
  confirm?: (question: string) => Promise<boolean>;
  stopSignal?: AbortSignal;
  onUiReady?: (info: {
    url: string;
    port: number;
    code: string;
    demo: boolean;
    demoHomeDir?: string;
  }) => void;
}

export async function runCli(
  argv: string[],
  io: {
    stdout: Pick<NodeJS.WriteStream, 'write'>;
    stderr: Pick<NodeJS.WriteStream, 'write'>;
    stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  } = {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
  },
  env: NodeJS.ProcessEnv = process.env,
  execOptions: CliExecutionOptions = {},
): Promise<number> {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    io.stdout.write(HELP_TEXT);
    return 0;
  }
  if (argv[0] === '-v' || argv[0] === '--version') {
    io.stdout.write(`${CTX_VISOR_VERSION}\n`);
    return 0;
  }

  const command = argv[0]!;
  const subArgs = argv.slice(1);

  if (subArgs.includes('-h') || subArgs.includes('--help')) {
    io.stdout.write(HELP_TEXT);
    return 0;
  }

  if (command === 'ui') {
    let parsed: ReturnType<
      typeof parseArgs<{
        args: string[];
        allowPositionals: true;
        strict: true;
        options: {
          demo: { type: 'boolean'; default: false };
          'no-open': { type: 'boolean'; default: false };
          port: { type: 'string' };
        };
      }>
    >;
    try {
      parsed = parseArgs({
        args: subArgs,
        allowPositionals: true,
        strict: true,
        options: {
          demo: { type: 'boolean', default: false },
          'no-open': { type: 'boolean', default: false },
          port: { type: 'string' },
        },
      });
    } catch (err: unknown) {
      io.stderr.write(`[ctx-visor] ${sanitizeErrorText(err)}\nRun "ctx-visor --help" for usage.\n`);
      return 2;
    }

    if (parsed.positionals.length > 0) {
      io.stderr.write('[ctx-visor] Unexpected positional argument for "ui".\n');
      return 2;
    }

    let portOverride: number | undefined;
    if (parsed.values.port !== undefined) {
      const rawPort = parsed.values.port.trim();
      if (!/^\d+$/.test(rawPort)) {
        io.stderr.write('[ctx-visor] Invalid --port value (expected integer 0-65535).\n');
        return 2;
      }
      const num = Number(rawPort);
      if (!Number.isInteger(num) || num < 0 || num > 65_535) {
        io.stderr.write('[ctx-visor] Invalid --port value (expected integer 0-65535).\n');
        return 2;
      }
      portOverride = num;
    }

    const shouldOpenBrowser =
      parsed.values['no-open'] !== true &&
      env.CI !== 'true' &&
      env.CTX_VISOR_NO_BROWSER !== '1';

    try {
      const { runUiStudioCommand } = await import('./daemon/demo-runner.js');
      return await runUiStudioCommand({
        demo: parsed.values.demo === true,
        openBrowser: shouldOpenBrowser,
        port: portOverride,
        env,
        stdout: io.stdout,
        stderr: io.stderr,
        stopSignal: execOptions.stopSignal,
        onReady: execOptions.onUiReady,
      });
    } catch (error: unknown) {
      io.stderr.write(`[ctx-visor] Failed to start Web Studio: ${sanitizeErrorText(error)}\n`);
      return 1;
    }
  }

  if (command === 'init') {
    let parsed: ReturnType<
      typeof parseArgs<{
        args: string[];
        allowPositionals: true;
        strict: true;
        options: {
          yes: { type: 'boolean'; short: 'y'; default: false };
          'dry-run': { type: 'boolean'; default: false };
          agent: { type: 'string'; multiple: true };
          server: { type: 'string'; multiple: true };
        };
      }>
    >;
    try {
      parsed = parseArgs({
        args: subArgs,
        allowPositionals: true,
        strict: true,
        options: {
          yes: { type: 'boolean', short: 'y', default: false },
          'dry-run': { type: 'boolean', default: false },
          agent: { type: 'string', multiple: true },
          server: { type: 'string', multiple: true },
        },
      });
    } catch (err: unknown) {
      io.stderr.write(`[ctx-visor] ${sanitizeErrorText(err)}\nRun "ctx-visor --help" for usage.\n`);
      return 2;
    }

    if (parsed.positionals.length > 0) {
      io.stderr.write('[ctx-visor] Unexpected positional argument for "init".\n');
      return 2;
    }

    try {
      const { runInitCommand } = await import('./commands/init-restore.js');
      return await runInitCommand({
        yes: parsed.values.yes === true,
        dryRun: parsed.values['dry-run'] === true,
        agents: parsed.values.agent,
        servers: parsed.values.server,
        env,
        cwd: execOptions.cwd,
        homeDir: execOptions.homeDir,
        platform: execOptions.platform,
        nodeExecPath: execOptions.nodeExecPath,
        binEntryPath: execOptions.binEntryPath,
        confirm: execOptions.confirm,
        io,
      });
    } catch (error: unknown) {
      io.stderr.write(`[ctx-visor] Init failed: ${sanitizeErrorText(error)}\n`);
      return 1;
    }
  }

  if (command === 'restore') {
    let parsed: ReturnType<
      typeof parseArgs<{
        args: string[];
        allowPositionals: true;
        strict: true;
        options: {
          list: { type: 'boolean'; default: false };
          all: { type: 'boolean'; default: false };
          backup: { type: 'string' };
          force: { type: 'boolean'; default: false };
          'dry-run': { type: 'boolean'; default: false };
        };
      }>
    >;
    try {
      parsed = parseArgs({
        args: subArgs,
        allowPositionals: true,
        strict: true,
        options: {
          list: { type: 'boolean', default: false },
          all: { type: 'boolean', default: false },
          backup: { type: 'string' },
          force: { type: 'boolean', default: false },
          'dry-run': { type: 'boolean', default: false },
        },
      });
    } catch (err: unknown) {
      io.stderr.write(`[ctx-visor] ${sanitizeErrorText(err)}\nRun "ctx-visor --help" for usage.\n`);
      return 2;
    }

    if (parsed.positionals.length > 0) {
      io.stderr.write('[ctx-visor] Unexpected positional argument for "restore".\n');
      return 2;
    }

    try {
      const { runRestoreCommand } = await import('./commands/init-restore.js');
      return await runRestoreCommand({
        list: parsed.values.list === true,
        all: parsed.values.all === true,
        backupId: parsed.values.backup,
        force: parsed.values.force === true,
        dryRun: parsed.values['dry-run'] === true,
        env,
        homeDir: execOptions.homeDir,
        platform: execOptions.platform,
        io,
      });
    } catch (error: unknown) {
      io.stderr.write(`[ctx-visor] Restore failed: ${sanitizeErrorText(error)}\n`);
      return 1;
    }
  }

  if (command === 'status') {
    let parsed: ReturnType<
      typeof parseArgs<{
        args: string[];
        allowPositionals: true;
        strict: true;
        options: {
          json: { type: 'boolean'; default: false };
        };
      }>
    >;
    try {
      parsed = parseArgs({
        args: subArgs,
        allowPositionals: true,
        strict: true,
        options: {
          json: { type: 'boolean', default: false },
        },
      });
    } catch (err: unknown) {
      io.stderr.write(`[ctx-visor] ${sanitizeErrorText(err)}\nRun "ctx-visor --help" for usage.\n`);
      return 2;
    }

    if (parsed.positionals.length > 0) {
      io.stderr.write('[ctx-visor] Unexpected positional argument for "status".\n');
      return 2;
    }

    try {
      const { runStatusCommand } = await import('./commands/status-doctor.js');
      return await runStatusCommand({
        json: parsed.values.json === true,
        env,
        cwd: execOptions.cwd,
        homeDir: execOptions.homeDir,
        platform: execOptions.platform,
        io,
      });
    } catch (error: unknown) {
      io.stderr.write(`[ctx-visor] Status failed: ${sanitizeErrorText(error)}\n`);
      return 1;
    }
  }

  if (command === 'doctor') {
    let parsed: ReturnType<
      typeof parseArgs<{
        args: string[];
        allowPositionals: true;
        strict: true;
        options: {
          json: { type: 'boolean'; default: false };
        };
      }>
    >;
    try {
      parsed = parseArgs({
        args: subArgs,
        allowPositionals: true,
        strict: true,
        options: {
          json: { type: 'boolean', default: false },
        },
      });
    } catch (err: unknown) {
      io.stderr.write(`[ctx-visor] ${sanitizeErrorText(err)}\nRun "ctx-visor --help" for usage.\n`);
      return 2;
    }

    if (parsed.positionals.length > 0) {
      io.stderr.write('[ctx-visor] Unexpected positional argument for "doctor".\n');
      return 2;
    }

    try {
      const { runDoctorCommand } = await import('./commands/status-doctor.js');
      return await runDoctorCommand({
        json: parsed.values.json === true,
        env,
        cwd: execOptions.cwd,
        homeDir: execOptions.homeDir,
        platform: execOptions.platform,
        nodeVersion: execOptions.nodeVersion,
        io,
      });
    } catch (error: unknown) {
      io.stderr.write(`[ctx-visor] Doctor failed: ${sanitizeErrorText(error)}\n`);
      return 1;
    }
  }

  io.stderr.write(
    `[ctx-visor] Unknown command "${sanitizeErrorText(command)}". Run "ctx-visor --help" for usage.\n`,
  );
  return 1;
}
