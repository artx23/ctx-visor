import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { buildServerSlices, MAX_CHART_SLOTS } from '../../ui/src/lib/server-slices.js';
import { escapeVisualSpoofingText } from '../../ui/src/lib/text-format.js';
import { runCli } from '../src/cli.js';
import {
  isValidStudioBootstrapUrl,
  resolveTrustedBrowserOpener,
  tryOpenBrowserUrl,
} from '../src/daemon/demo-runner.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, '..', '..', '..');
const uiRoot = resolve(repoRoot, 'packages', 'ui');
const uiKitDir = resolve(uiRoot, 'src', 'components', 'ui');
const cliDistDir = resolve(testDir, '..', 'dist');
const bundledUiDir = resolve(cliDistDir, 'ui');

const FORBIDDEN_UI_KIT_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'studio types import', pattern: /types\/studio/i },
  { label: 'feature module import', pattern: /\/features\//i },
  { label: 'studio store import', pattern: /use-studio-store/i },
  { label: 'CLI package import', pattern: /@ctx-visor\/cli/i },
  { label: 'parent directory relative import', pattern: /from\s+['"]\.\.\// },
  { label: 'JSON-RPC domain term', pattern: /\bjsonrpc\b/i },
  { label: 'MCP domain term', pattern: /\bmcp\b/i },
  { label: 'ctx-visor product coupling', pattern: /ctx-visor/i },
  { label: 'redactionHits domain field', pattern: /\bredactionHits\b/ },
  { label: 'schemaTokens domain field', pattern: /\bschemaTokens\b/ },
  { label: 'approvalId domain field', pattern: /\bapprovalId\b/ },
];

function collectForegroundImportGraph(entryFile: string): string[] {
  const visited = new Set<string>();
  const queue = [resolve(entryFile)];
  const staticImportRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+\.js)['"]/g;
  const dynamicImportRe = /import\(\s*['"](\.[^'"]+\.js)['"]\s*\)/g;

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current) || !existsSync(current)) {
      continue;
    }
    visited.add(current);
    const source = readFileSync(current, 'utf8');
    for (const re of [staticImportRe, dynamicImportRe]) {
      for (const match of source.matchAll(re)) {
        const rel = match[1];
        if (!rel || rel.includes('daemon-entry')) {
          continue;
        }
        queue.push(resolve(dirname(current), rel));
      }
    }
  }

  return Array.from(visited);
}

function runThemeInit(options: { stored: string | null; systemDark: boolean; blocked?: boolean }) {
  const root = { dataset: {} as Record<string, string> };
  runInNewContext(readFileSync(join(uiRoot, 'public', 'theme-init.js'), 'utf8'), {
    localStorage: {
      getItem: () => {
        if (options.blocked) {
          throw new Error('Storage is restricted');
        }
        return options.stored;
      },
    },
    matchMedia: () => ({ matches: options.systemDark }),
    document: { documentElement: root, querySelector: () => null },
  });
  return root.dataset.theme;
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const channel = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x) as [
    number,
    number,
  ];
  return (hi + 0.05) / (lo + 0.05);
}

describe('hex-wave-ai portable UI kit & CLI foreground isolation', () => {
  it('keeps packages/ui/src/components/ui self-contained with kit.css and free of MCP domain logic', () => {
    expect(existsSync(join(uiKitDir, 'kit.css'))).toBe(true);

    const entries = readdirSync(uiKitDir).filter(
      (name) => name.endsWith('.ts') || name.endsWith('.tsx'),
    );
    expect(entries.length).toBeGreaterThanOrEqual(12);

    for (const fileName of entries) {
      const source = readFileSync(join(uiKitDir, fileName), 'utf8');
      for (const rule of FORBIDDEN_UI_KIT_PATTERNS) {
        expect(
          rule.pattern.test(source),
          `Found forbidden ${rule.label} inside portable primitive ${fileName}`,
        ).toBe(false);
      }
    }

    const barrelSource = readFileSync(join(uiKitDir, 'index.ts'), 'utf8');
    expect(barrelSource).toContain("import './kit.css'");
    for (const primitive of [
      'Badge',
      'Button',
      'DonutChart',
      'EmptyState',
      'ErrorBoundary',
      'IconChip',
      'JsonViewer',
      'MetricCard',
      'ModalDialog',
      'ProgressBar',
      'SearchInput',
      'SplitPane',
      'Switch',
      'Tabs',
    ]) {
      expect(barrelSource).toContain(primitive);
    }
  });

  it('keeps node:sqlite and gpt-tokenizer completely out of foreground cli.js and lazy command chunks', () => {
    const cliEntry = join(cliDistDir, 'cli.js');
    expect(existsSync(cliEntry)).toBe(true);

    const distFiles = readdirSync(cliDistDir);
    const lazyForegroundChunks = distFiles.filter(
      (f) =>
        f.endsWith('.js') &&
        (f.startsWith('demo-runner-') ||
          f.startsWith('init-restore-') ||
          f.startsWith('status-doctor-')),
    );
    expect(lazyForegroundChunks.length).toBeGreaterThanOrEqual(3);

    const foregroundFiles = new Set(collectForegroundImportGraph(cliEntry));
    for (const chunk of lazyForegroundChunks) {
      for (const dep of collectForegroundImportGraph(join(cliDistDir, chunk))) {
        foregroundFiles.add(dep);
      }
    }

    const sqliteImportRe = /(?:from|import|require)\s*\(?\s*['"]node:sqlite['"]/;
    const tokenizerImportRe = /(?:from|import|require)\s*\(?\s*['"]gpt-tokenizer(?:\/[^'"]*)?['"]/;

    for (const file of foregroundFiles) {
      const content = readFileSync(file, 'utf8');
      expect(sqliteImportRe.test(content), `${file} must not import node:sqlite`).toBe(false);
      expect(tokenizerImportRe.test(content), `${file} must not import gpt-tokenizer`).toBe(false);
    }
  });

  it('bundles light/dark Web Studio static assets into packages/cli/dist/ui without sourcemaps', () => {
    const indexPath = join(bundledUiDir, 'index.html');
    expect(existsSync(indexPath)).toBe(true);

    const html = readFileSync(indexPath, 'utf8');
    expect(html).toContain('<meta name="color-scheme" content="light dark"');
    expect(html).toContain('<div id="root"></div>');

    const assetsDir = join(bundledUiDir, 'assets');
    expect(existsSync(assetsDir)).toBe(true);
    const assetFiles = readdirSync(assetsDir);
    expect(assetFiles.some((f) => f.endsWith('.js'))).toBe(true);
    expect(assetFiles.some((f) => f.endsWith('.css'))).toBe(true);
    expect(assetFiles.some((f) => f.endsWith('.map'))).toBe(false);
  });

  it('follows the OS color scheme until the user picks one explicitly', () => {
    expect(runThemeInit({ stored: null, systemDark: false })).toBe('light');
    expect(runThemeInit({ stored: null, systemDark: true })).toBe('dark');
    expect(runThemeInit({ stored: 'dark', systemDark: false })).toBe('dark');
    expect(runThemeInit({ stored: 'light', systemDark: true })).toBe('light');
    expect(runThemeInit({ stored: null, systemDark: false, blocked: true })).toBe('light');
  });

  it('keeps Web Studio text readable: WCAG AA contrast in both themes and nothing below 12px', () => {
    const themeCss = readFileSync(join(uiRoot, 'src', 'styles', 'theme.css'), 'utf8');
    const token = (name: string, theme: string): string => {
      const hex = new RegExp(`--visor-${name}-${theme}: (#[0-9a-f]{6});`).exec(themeCss)?.[1];
      expect(hex, `Missing --visor-${name}-${theme}`).toBeDefined();
      return hex!;
    };
    for (const theme of ['light', 'dark']) {
      for (const text of ['fg', 'muted', 'subtle', 'accent', 'ok', 'warn', 'danger']) {
        for (const background of ['bg', 'surface', 'elevated', 'hover']) {
          expect(
            contrastRatio(token(text, theme), token(background, theme)),
            `${theme}: ${text} on ${background}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }

    const srcDir = join(uiRoot, 'src');
    const components = readdirSync(srcDir, { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.tsx'),
    );
    expect(components.length).toBeGreaterThan(0);
    for (const file of components) {
      expect(readFileSync(join(srcDir, file), 'utf8'), file).not.toMatch(
        /text-\[(?:\d|1[01])(?:\.\d+)?px\]/,
      );
    }
  });

  it('defines every chart color for both themes and keeps the slices visible on cards', () => {
    const themeCss = readFileSync(join(uiRoot, 'src', 'styles', 'theme.css'), 'utf8');
    const assetsDir = join(bundledUiDir, 'assets');
    const bundledCss = readdirSync(assetsDir)
      .filter((f) => f.endsWith('.css'))
      .map((f) => readFileSync(join(assetsDir, f), 'utf8'))
      .join('');
    const slots = [...Array.from({ length: MAX_CHART_SLOTS }, (_, i) => String(i + 1)), 'other'];
    for (const theme of ['light', 'dark']) {
      const surface = new RegExp(`--visor-surface-${theme}: (#[0-9a-f]{6});`).exec(themeCss)?.[1];
      expect(surface).toBeDefined();
      const colors = slots.map((slot) => {
        const hex = new RegExp(`--visor-chart-${slot}-${theme}: (#[0-9a-f]{6});`).exec(
          themeCss,
        )?.[1];
        expect(hex, `Missing --visor-chart-${slot}-${theme}`).toBeDefined();
        // Slots are picked at runtime, so check the build did not drop them as unused.
        expect(bundledCss).toContain(`--color-visor-chart-${slot}:`);
        // Every slice also has its name and value in the legend, so slightly under 3:1 is allowed.
        expect(contrastRatio(hex!, surface!), `${theme}: chart ${slot}`).toBeGreaterThan(2.8);
        return hex;
      });
      expect(new Set(colors).size).toBe(slots.length);
    }
  });

  it('keeps a server chart color when other servers are switched off and folds the tail', () => {
    const servers = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((serverName, i) => ({
      serverName,
      activeSchemaTokens: 700 - i * 100,
    }));
    const all = buildServerSlices(servers);
    expect(all).toHaveLength(MAX_CHART_SLOTS + 1);
    expect(all.at(-1)).toMatchObject({ id: 'other', label: '2 other servers', tokens: 300 });
    expect(new Set(all.map((s) => s.color)).size).toBe(all.length);
    expect(all.reduce((sum, s) => sum + s.tokens, 0)).toBe(2800);

    const withoutFirst = buildServerSlices(
      servers.map((s) => (s.serverName === 'a' ? { ...s, activeSchemaTokens: 0 } : s)),
    );
    expect(withoutFirst.map((s) => s.label)).not.toContain('a');
    for (const slice of withoutFirst) {
      expect(slice.color).toBe(all.find((s) => s.id === slice.id)?.color);
    }

    expect(buildServerSlices(servers.slice(0, 6)).at(-1)).toMatchObject({ label: 'f' });
    expect(buildServerSlices([])).toEqual([]);
  });

  it('resolves trusted absolute browser executables across macOS, Windows, and Linux and validates URLs', () => {
    const validUrl = `http://127.0.0.1:4820/#code=${'a1b2'.repeat(16)}`;
    expect(isValidStudioBootstrapUrl(validUrl)).toBe(true);
    expect(isValidStudioBootstrapUrl(`http://127.0.0.1:0/#code=${'a1b2'.repeat(16)}`)).toBe(false);
    expect(isValidStudioBootstrapUrl(`http://127.0.0.1:70000/#code=${'a1b2'.repeat(16)}`)).toBe(
      false,
    );
    expect(
      isValidStudioBootstrapUrl(`http://127.0.0.1:4820/?x=1#code=${'a1b2'.repeat(16)}`),
    ).toBe(false);
    expect(
      isValidStudioBootstrapUrl(`http://user@127.0.0.1:4820/#code=${'a1b2'.repeat(16)}`),
    ).toBe(false);

    expect(tryOpenBrowserUrl('https://evil.example/#code=' + 'a'.repeat(48))).toBe(false);
    expect(tryOpenBrowserUrl('javascript:alert(1)')).toBe(false);
    expect(tryOpenBrowserUrl('file:///etc/passwd')).toBe(false);
    expect(tryOpenBrowserUrl('http://127.0.0.1:4820/#code=short')).toBe(false);
    expect(
      tryOpenBrowserUrl('http://127.0.0.1:4820/#code=' + 'a'.repeat(48) + ';touch /tmp/pwn'),
    ).toBe(false);

    const winOpener = resolveTrustedBrowserOpener(
      'win32',
      { SystemRoot: 'C:\\Windows' },
      (p) => p === 'C:\\Windows\\System32\\rundll32.exe',
    );
    expect(winOpener).toEqual({
      command: 'C:\\Windows\\System32\\rundll32.exe',
      prefixArgs: ['url.dll,FileProtocolHandler'],
    });
    expect(resolveTrustedBrowserOpener('win32', { SystemRoot: 'C:\\Windows' }, () => false)).toBe(
      undefined,
    );

    const macOpener = resolveTrustedBrowserOpener('darwin', {}, (p) => p === '/usr/bin/open');
    expect(macOpener).toEqual({ command: '/usr/bin/open', prefixArgs: [] });

    const linuxOpener = resolveTrustedBrowserOpener(
      'linux',
      {},
      (p) => p === '/usr/bin/xdg-open',
    );
    expect(linuxOpener).toEqual({ command: '/usr/bin/xdg-open', prefixArgs: [] });
  });

  it('escapes Unicode bidi spoofing and zero-width characters in display text', () => {
    const spoofed = 'DROP TABLE \u202Estaging\u202C;\u200B\uFEFF';
    expect(escapeVisualSpoofingText(spoofed)).toBe(
      'DROP TABLE \\u202Estaging\\u202C;\\u200B\\uFEFF',
    );
  });

  it('enforces strict CLI option parsing so typos never silently launch the real daemon', async () => {
    let helpOut = '';
    let errOut = '';
    const io = {
      stdout: {
        write: (chunk: string | Uint8Array) => {
          helpOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
          return true;
        },
      },
      stderr: {
        write: (chunk: string | Uint8Array) => {
          errOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
          return true;
        },
      },
    };

    expect(await runCli(['--help'], io, { CI: 'true' })).toBe(0);
    expect(helpOut).toContain('ui [--demo]');

    for (const invalidArgs of [
      ['ui', '--dmeo'],
      ['ui', '--demo=true'],
      ['ui', '--port'],
      ['ui', '--port='],
      ['ui', '--no-open', '--port', '70000'],
      ['ui', '--no-open', '--port', 'abc'],
      ['ui', 'unexpected-arg'],
    ]) {
      errOut = '';
      const code = await runCli(invalidArgs, io, { CI: 'true' });
      expect(code, `Expected exit 2 for args ${invalidArgs.join(' ')}`).toBe(2);
      expect(errOut.length).toBeGreaterThan(0);
    }
  });
});
