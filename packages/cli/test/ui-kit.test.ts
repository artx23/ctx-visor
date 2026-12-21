import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { escapeVisualSpoofingText } from '../../ui/src/lib/text-format.js';
import { runCli } from '../src/cli.js';
import {
  isValidStudioBootstrapUrl,
  resolveTrustedBrowserOpener,
  tryOpenBrowserUrl,
} from '../src/daemon/demo-runner.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, '..', '..', '..');
const uiKitDir = resolve(repoRoot, 'packages', 'ui', 'src', 'components', 'ui');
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
      'EmptyState',
      'ErrorBoundary',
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

  it('bundles dark-mode Web Studio static assets into packages/cli/dist/ui without sourcemaps', () => {
    const indexPath = join(bundledUiDir, 'index.html');
    expect(existsSync(indexPath)).toBe(true);

    const html = readFileSync(indexPath, 'utf8');
    expect(html).toContain('<meta name="color-scheme" content="dark"');
    expect(html).toContain('<div id="root"></div>');

    const assetsDir = join(bundledUiDir, 'assets');
    expect(existsSync(assetsDir)).toBe(true);
    const assetFiles = readdirSync(assetsDir);
    expect(assetFiles.some((f) => f.endsWith('.js'))).toBe(true);
    expect(assetFiles.some((f) => f.endsWith('.css'))).toBe(true);
    expect(assetFiles.some((f) => f.endsWith('.map'))).toBe(false);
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
