import { parseArgs } from 'node:util';
import { SecretRedactor } from './engines/secret-redactor.js';
import { formatErrorMessage } from './shared/errors.js';
import { getVisorPaths, resolveVisorHome } from './shared/paths.js';
import { CTX_VISOR_VERSION, DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from './shared/version.js';

const HELP_TEXT = `ctx-visor v${CTX_VISOR_VERSION} — Local Context Firewall, Secret Shield & Token X-Ray for MCP

Usage:
  ctx-visor <command> [options]

Commands:
  init                Discover and wrap local MCP configs (OpenAI Codex, Claude, Cursor)
  restore             Restore original MCP configs from atomic backups
  wrap -- <cmd...>    Run fast stdio JSON-RPC firewall shim around an MCP server
  ui [--demo]         Launch Web Studio on http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}
  status              Show local daemon status, saved tokens, and redacted secrets
  doctor              Verify Node runtime, daemon health, and wrapped agent configs

Options:
  --demo              Start Web Studio with simulated MCP traffic in an isolated environment
  --no-open           Print Web Studio URL without launching the system browser
  --port <port>       Override local daemon port for Web Studio
  -h, --help          Show help message
  -v, --version       Print version
`;

const PLANNED_COMMANDS = new Set(['init', 'restore', 'status', 'doctor']);

export interface CliExecutionOptions {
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
  io: { stdout: Pick<NodeJS.WriteStream, 'write'>; stderr: Pick<NodeJS.WriteStream, 'write'> } = {
    stdout: process.stdout,
    stderr: process.stderr,
  },
  env: NodeJS.ProcessEnv = process.env,
  execOptions: CliExecutionOptions = {},
): Promise<number> {
  let parsed: ReturnType<
    typeof parseArgs<{
      args: string[];
      allowPositionals: true;
      strict: true;
      options: {
        help: { type: 'boolean'; short: 'h'; default: false };
        version: { type: 'boolean'; short: 'v'; default: false };
        demo: { type: 'boolean'; default: false };
        'no-open': { type: 'boolean'; default: false };
        port: { type: 'string' };
      };
    }>
  >;

  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
        demo: { type: 'boolean', default: false },
        'no-open': { type: 'boolean', default: false },
        port: { type: 'string' },
      },
    });
  } catch (err: unknown) {
    const safeErr = new SecretRedactor().redactString(formatErrorMessage(err)).value;
    io.stderr.write(`[ctx-visor] ${safeErr}\nRun "ctx-visor --help" for usage.\n`);
    return 2;
  }

  if (parsed.values.version) {
    io.stdout.write(`${CTX_VISOR_VERSION}\n`);
    return 0;
  }

  const command = parsed.positionals[0];
  if (parsed.values.help || !command) {
    io.stdout.write(HELP_TEXT);
    return 0;
  }

  if (command === 'ui') {
    if (parsed.positionals.length > 1) {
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
      const safeMsg = new SecretRedactor().redactString(formatErrorMessage(error)).value;
      io.stderr.write(`[ctx-visor] Failed to start Web Studio: ${safeMsg}\n`);
      return 1;
    }
  }

  if (!PLANNED_COMMANDS.has(command)) {
    io.stderr.write(`[ctx-visor] Unknown command "${command}". Run "ctx-visor --help" for usage.\n`);
    return 1;
  }

  const paths = getVisorPaths(resolveVisorHome(env));
  io.stderr.write(
    `[ctx-visor] Command "${command}" is not available yet (state dir: ${paths.homeDir}).\n`,
  );
  return 1;
}
