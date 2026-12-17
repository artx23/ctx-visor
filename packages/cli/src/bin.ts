#!/usr/bin/env node
import { CTX_VISOR_VERSION } from './shared/version.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const first = args[0];

  if (first === 'wrap') {
    const { runWrapCommand } = await import('./wrap-entry.js');
    const code = await runWrapCommand(args.slice(1));
    process.exitCode = code;
    return;
  }

  if (first === '--version' || first === '-v') {
    process.stdout.write(`${CTX_VISOR_VERSION}\n`);
    return;
  }

  const { runCli } = await import('./cli.js');
  const code = await runCli(args);
  process.exitCode = code;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[ctx-visor] Fatal error: ${message}\n`);
  process.exitCode = 1;
});
