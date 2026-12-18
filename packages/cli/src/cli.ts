import { parseArgs } from 'node:util';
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
  -h, --help          Show help message
  -v, --version       Print version
`;

const PLANNED_COMMANDS = new Set(['init', 'restore', 'ui', 'status', 'doctor']);

export async function runCli(
  argv: string[],
  io: { stdout: Pick<NodeJS.WriteStream, 'write'>; stderr: Pick<NodeJS.WriteStream, 'write'> } = {
    stdout: process.stdout,
    stderr: process.stderr,
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
      demo: { type: 'boolean', default: false },
    },
  });

  if (parsed.values.version) {
    io.stdout.write(`${CTX_VISOR_VERSION}\n`);
    return 0;
  }

  const command = parsed.positionals[0];
  if (parsed.values.help || !command) {
    io.stdout.write(HELP_TEXT);
    return 0;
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
