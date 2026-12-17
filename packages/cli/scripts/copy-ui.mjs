import { chmodSync, cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(scriptDir, '..');
const uiDistDir = resolve(cliRoot, '../ui/dist');
const targetUiDir = resolve(cliRoot, 'dist/ui');
const binFile = resolve(cliRoot, 'dist/bin.js');

if (!existsSync(resolve(uiDistDir, 'index.html'))) {
  throw new Error(
    `Missing built UI assets at ${uiDistDir}. Run "pnpm --filter @ctx-visor/ui build" before building ctx-visor.`,
  );
}

rmSync(targetUiDir, { recursive: true, force: true });
mkdirSync(targetUiDir, { recursive: true });
cpSync(uiDistDir, targetUiDir, { recursive: true });

if (process.platform !== 'win32' && existsSync(binFile)) {
  chmodSync(binFile, 0o755);
}
