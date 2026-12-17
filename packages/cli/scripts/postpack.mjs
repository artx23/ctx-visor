import { rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(scriptDir, '..');

rmSync(resolve(cliRoot, 'README.md'), { force: true });
rmSync(resolve(cliRoot, 'LICENSE'), { force: true });
