import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    bin: 'src/bin.ts',
    cli: 'src/cli.ts',
    'wrap-entry': 'src/wrap-entry.ts',
    'daemon-entry': 'src/daemon-entry.ts',
  },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  splitting: true,
  removeNodeProtocol: false,
  sourcemap: false,
  clean: true,
  dts: false,
  shims: false,
});
