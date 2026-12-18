import { constants as osConstants } from 'node:os';
import { SecretRedactor } from './engines/secret-redactor.js';
import { StdioProxySession } from './proxy/stdio-proxy.js';
import { formatErrorMessage } from './shared/errors.js';

export interface ParsedWrapArgs {
  serverName: string;
  command: string;
  commandArgs: string[];
}

const WRAP_USAGE = 'Usage: ctx-visor wrap [--server <name>] -- <command> [args...]';

function normalizeServerName(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed.startsWith('-')) {
    throw new Error(`Invalid --server name. ${WRAP_USAGE}`);
  }
  return trimmed;
}

export function parseWrapArgs(argv: string[]): ParsedWrapArgs {
  let serverName = 'default';
  const separatorIndex = argv.indexOf('--');

  if (separatorIndex < 0) {
    throw new Error(WRAP_USAGE);
  }

  const optionSlice = argv.slice(0, separatorIndex);
  const targetSlice = argv.slice(separatorIndex + 1);

  for (let i = 0; i < optionSlice.length; i += 1) {
    const token = optionSlice[i];
    if (token === '--server' || token === '-s') {
      serverName = normalizeServerName(optionSlice[i + 1]);
      i += 1;
    } else if (token?.startsWith('--server=')) {
      serverName = normalizeServerName(token.slice('--server='.length));
    } else {
      throw new Error(`Unknown wrap option "${token ?? ''}". ${WRAP_USAGE}`);
    }
  }

  const command = targetSlice[0]?.trim();
  if (!command) {
    throw new Error(WRAP_USAGE);
  }

  return {
    serverName,
    command,
    commandArgs: targetSlice.slice(1),
  };
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) {
    return 0;
  }
  const sigNum = osConstants.signals[signal];
  return typeof sigNum === 'number' ? 128 + sigNum : 1;
}

function writeSanitizedStderr(message: string): void {
  const safe = new SecretRedactor().redactString(message).value;
  process.stderr.write(`${safe}\n`);
}

export async function runWrapCommand(argv: string[]): Promise<number> {
  if (argv.indexOf('--') < 0 && (argv.includes('--help') || argv.includes('-h'))) {
    process.stderr.write(`${WRAP_USAGE}\n`);
    return 0;
  }

  let parsed: ParsedWrapArgs;
  try {
    parsed = parseWrapArgs(argv);
  } catch (error: unknown) {
    writeSanitizedStderr(`[ctx-visor] ${formatErrorMessage(error)}`);
    return 2;
  }

  try {
    const session = StdioProxySession.start({
      serverName: parsed.serverName,
      command: parsed.command,
      commandArgs: parsed.commandArgs,
      cwd: process.cwd(),
      workspaceRoot: process.cwd(),
      env: process.env,
    });

    const exitInfo = await session.done;
    if (exitInfo.code !== null) {
      return exitInfo.code;
    }
    return signalExitCode(exitInfo.signal);
  } catch (error: unknown) {
    writeSanitizedStderr(
      `[ctx-visor:${parsed.serverName}] Failed to launch MCP server: ${formatErrorMessage(error)}`,
    );
    return 1;
  }
}
