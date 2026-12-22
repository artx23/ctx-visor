import { SecretRedactor } from './engines/secret-redactor.js';
import { DaemonContentionError, DaemonServer } from './daemon/server.js';
import { formatErrorMessage } from './shared/errors.js';

function writeSanitizedDaemonStderr(message: string): void {
  const safe = new SecretRedactor().redactString(message).value;
  process.stderr.write(`${safe}\n`);
}

/** The process that started this daemon holds the other end of stdin, so it closes with that process. */
function onOwnerGone(stop: () => void): void {
  process.stdin.once('close', stop);
  process.stdin.on('error', () => {
    // 'close' follows.
  });
  process.stdin.resume();
  process.stdin.unref();
}

async function runDaemonMain(): Promise<void> {
  const server = new DaemonServer({ env: process.env });

  let shuttingDown = false;
  const handleSignal = () => {
    if (shuttingDown) {
      process.exit(1);
    }
    shuttingDown = true;
    void server.close().finally(() => {
      process.exitCode = 0;
    });
  };

  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
  if (process.platform !== 'win32') {
    process.on('SIGHUP', handleSignal);
  }

  process.on('uncaughtException', (error: unknown) => {
    writeSanitizedDaemonStderr(
      `[ctx-visor:daemon] Uncaught exception: ${formatErrorMessage(error)}`,
    );
    void server.close().finally(() => {
      process.exit(1);
    });
  });

  try {
    await server.start();
    if (process.env.CTX_VISOR_DAEMON_EXIT_WITH_OWNER === '1') {
      onOwnerGone(() => void server.close());
    }
  } catch (error: unknown) {
    if (error instanceof DaemonContentionError) {
      process.exitCode = 0;
      return;
    }
    writeSanitizedDaemonStderr(
      `[ctx-visor:daemon] Startup failed: ${formatErrorMessage(error)}`,
    );
    process.exitCode = 1;
  }
}

void runDaemonMain();
