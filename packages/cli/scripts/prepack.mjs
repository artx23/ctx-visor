import { copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(scriptDir, '..');
const repoRoot = resolve(cliRoot, '../..');
const distDir = resolve(cliRoot, 'dist');

const entryArtifacts = [
  resolve(distDir, 'bin.js'),
  resolve(distDir, 'cli.js'),
  resolve(distDir, 'wrap-entry.js'),
  resolve(distDir, 'daemon-entry.js'),
];

for (const entry of entryArtifacts) {
  if (!existsSync(entry)) {
    throw new Error(
      `Cannot pack ctx-visor: missing entrypoint ${entry}. Run "pnpm build" from root first.`,
    );
  }
}

// Recursively verify all relative ESM chunks imported by entrypoints exist in dist/
const visited = new Set();
const queue = [...entryArtifacts];
const importRegex = /\b(?:from|import)\s*\(?['"](\.[^'"]+\.js)['"]\)?/g;

while (queue.length > 0) {
  const file = queue.shift();
  if (!file || visited.has(file)) {
    continue;
  }
  visited.add(file);
  const content = readFileSync(file, 'utf8');
  for (const match of content.matchAll(importRegex)) {
    const rel = match[1];
    if (rel) {
      const depPath = resolve(dirname(file), rel);
      if (!existsSync(depPath)) {
        throw new Error(`Cannot pack ctx-visor: missing referenced bundle chunk ${depPath}.`);
      }
      queue.push(depPath);
    }
  }
}

const uiIndex = resolve(distDir, 'ui/index.html');
const uiAssetsDir = resolve(distDir, 'ui/assets');
if (!existsSync(uiIndex) || !existsSync(uiAssetsDir) || readdirSync(uiAssetsDir).length === 0) {
  throw new Error(
    `Cannot pack ctx-visor: incomplete Web Studio assets in ${resolve(distDir, 'ui')}.`,
  );
}

copyFileSync(resolve(repoRoot, 'README.md'), resolve(cliRoot, 'README.md'));
copyFileSync(resolve(repoRoot, 'LICENSE'), resolve(cliRoot, 'LICENSE'));
