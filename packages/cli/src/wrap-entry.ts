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

export async function runWrapCommand(argv: string[]): Promise<number> {
  try {
    parseWrapArgs(argv);
    process.stderr.write('[ctx-visor] wrap proxy runtime will be connected in Story 1.3.\n');
    return 0;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[ctx-visor] ${message}\n`);
    return 2;
  }
}
