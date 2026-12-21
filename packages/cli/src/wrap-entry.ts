import { constants as osConstants } from 'node:os';
import { SecretRedactor } from './engines/secret-redactor.js';
import { DaemonIpcClient } from './proxy/daemon-ipc-client.js';
import { StdioProxySession } from './proxy/stdio-proxy.js';
import { formatErrorMessage } from './shared/errors.js';
import { isValidWrapCommand, isValidWrapServerName } from './shared/wrap-validation.js';

export interface ParsedWrapArgs {
  serverName: string;
  command: string;
  commandArgs: string[];
}

const WRAP_USAGE = 'Usage: ctx-visor wrap [--server <name>] -- <command> [args...]';

function normalizeServerName(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!isValidWrapServerName(trimmed)) {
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

  const command = targetSlice[0] ?? '';
  if (!isValidWrapCommand(command)) {
    throw new Error(WRAP_USAGE);
  }

  return {
    serverName,
    command: command.trim(),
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

  const env = process.env;
  const cwd = process.cwd();
  const daemonDisabled = env.CTX_VISOR_DISABLE_DAEMON === '1';
  const autoStartDaemon = env.CTX_VISOR_AUTOSTART_DAEMON !== '0';

  let sessionRef: StdioProxySession | undefined;
  const ipcClient = daemonDisabled
    ? undefined
    : new DaemonIpcClient({
        serverName: parsed.serverName,
        command: parsed.command,
        commandArgs: parsed.commandArgs,
        cwd,
        env,
        autoStartDaemon,
        getChildPid: () => sessionRef?.childPid,
        // Reload authoritatively from disk so daemon broadcasts never undo fail-closed state.
        onPolicyUpdated: () => {
          sessionRef?.reloadPoliciesFromDisk();
        },
        onKillRequested: () => {
          void sessionRef?.shutdown();
        },
      });

  try {
    const session = StdioProxySession.start({
      serverName: parsed.serverName,
      command: parsed.command,
      commandArgs: parsed.commandArgs,
      cwd,
      workspaceRoot: cwd,
      env,
      approvalGate: ipcClient
        ? (request, signal) => ipcClient.requestApproval(request, signal)
        : undefined,
      onTelemetry: ipcClient
        ? (event) => {
            ipcClient.sendTelemetry(event);
          }
        : undefined,
    });
    sessionRef = session;
    ipcClient?.start();

    const exitInfo = await session.done;
    const exitCode =
      exitInfo.code !== null ? exitInfo.code : signalExitCode(exitInfo.signal);
    process.exitCode = exitCode;

    if (ipcClient) {
      await ipcClient.close(exitInfo);
    }

    return exitCode;
  } catch (error: unknown) {
    if (ipcClient) {
      await ipcClient.close();
    }
    writeSanitizedStderr(
      `[ctx-visor:${parsed.serverName}] Failed to launch MCP server: ${formatErrorMessage(error)}`,
    );
    return 1;
  }
}
