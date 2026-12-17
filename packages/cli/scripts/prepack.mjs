import { copyFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(scriptDir, '..');
const repoRoot = resolve(cliRoot, '../..');

const requiredArtifacts = [
  resolve(cliRoot, 'dist/bin.js'),
  resolve(cliRoot, 'dist/wrap-entry.js'),
  resolve(cliRoot, 'dist/ui/index.html'),
];

for (const artifact of requiredArtifacts) {
  if (!existsSync(artifact)) {
    throw new Error(
      `Cannot pack ctx-visor: missing build artifact ${artifact}. Run "pnpm build" from root first.`,
    );
  }
}

copyFileSync(resolve(repoRoot, 'README.md'), resolve(cliRoot, 'README.md'));
copyFileSync(resolve(repoRoot, 'LICENSE'), resolve(cliRoot, 'LICENSE'));
