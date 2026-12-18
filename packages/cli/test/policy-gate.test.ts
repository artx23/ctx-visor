import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createPolicyDeniedToolResult,
  evaluateResourceReadPolicy,
  evaluateToolCallPolicy,
} from '../src/engines/policy-gate.js';
import {
  createDefaultPolicyConfig,
  isToolDisabled,
  loadPolicyConfig,
  savePolicyConfigAtomic,
  setToolEnabled,
  updatePolicyConfigAtomic,
} from '../src/engines/policy-store.js';

const tempDirs: string[] = [];

function createTempDir(prefix = 'ctx-visor-policy-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('PolicyStore', () => {
  it('loads defaults on ENOENT, accepts UTF-8 BOM files, and serializes atomic updates', () => {
    const homeDir = createTempDir();
    const policiesFile = join(homeDir, 'policies.json');
    const env = { CTX_VISOR_HOME: homeDir };

    expect(loadPolicyConfig({ env }).exists).toBe(false);

    let updated = setToolEnabled(createDefaultPolicyConfig(), 'constructor', 'ping', false);
    expect(isToolDisabled(updated, 'constructor', 'ping')).toBe(true);
    updated = setToolEnabled(updated, 'constructor', 'ping', true);
    updated = setToolEnabled(updated, 'github', 'delete_repository', false);
    savePolicyConfigAtomic(updated, { env });

    updatePolicyConfigAtomic(
      (current) => setToolEnabled(current, 'postgres', 'drop_schema', false),
      { env },
    );

    expect(readdirSync(homeDir)).toEqual(['policies.json']);

    // Verify UTF-8 BOM compatibility
    const withBom = `\uFEFF${JSON.stringify(loadPolicyConfig({ env }).config)}`;
    writeFileSync(policiesFile, withBom, 'utf8');
    const bomLoaded = loadPolicyConfig({ env });
    expect(bomLoaded.corrupted).toBe(false);
    expect(isToolDisabled(bomLoaded.config, 'github', 'delete_repository')).toBe(true);
    expect(isToolDisabled(bomLoaded.config, 'postgres', 'drop_schema')).toBe(true);
  });

  it('fails closed on corrupted JSON, unknown rule keys, or bad schema while preserving prior disabledTools and deny rules', () => {
    const homeDir = createTempDir();
    const policiesFile = join(homeDir, 'policies.json');

    let previous = setToolEnabled(createDefaultPolicyConfig(), 'github', 'delete_repo', false);
    previous.rules.push({
      id: 'hard-deny-shell',
      server: 'bash',
      tool: 'exec',
      action: 'deny',
    });

    writeFileSync(policiesFile, '{ broken json...', 'utf8');
    const corruptedLoad = loadPolicyConfig({ policiesFile, previousConfig: previous });
    expect(corruptedLoad.corrupted).toBe(true);
    expect(isToolDisabled(corruptedLoad.config, 'github', 'delete_repo')).toBe(true);

    expect(
      evaluateToolCallPolicy(corruptedLoad.config, {
        serverName: 'bash',
        toolName: 'exec',
        visorHomeDir: homeDir,
      }).action,
    ).toBe('deny');

    expect(
      evaluateToolCallPolicy(corruptedLoad.config, {
        serverName: 'github',
        toolName: 'list_issues',
        visorHomeDir: homeDir,
      }).action,
    ).toBe('ask');

    // Unknown rule field (e.g. typo `tool_name` instead of `tool`) must fail closed
    writeFileSync(
      policiesFile,
      JSON.stringify({
        version: 1,
        rules: [{ id: 'typo-allow', action: 'allow', tool_name: 'safe_only' }],
      }),
      'utf8',
    );
    expect(loadPolicyConfig({ policiesFile }).corrupted).toBe(true);
  });
});

describe('PolicyGate', () => {
  it('blocks .ctx-visor control access across tools, object keys, globs, symlinks, and resources/read', () => {
    const visorHomeDir = createTempDir('ctx-visor-home-');
    const userProjectDir = createTempDir('user-project-');
    const aliasDir = createTempDir('visor-alias-');
    const aliasLink = join(aliasDir, 'v');
    symlinkSync(visorHomeDir, aliasLink);

    const permissive = createDefaultPolicyConfig();
    permissive.rules.push({ id: 'allow-all', server: '*', tool: '*', action: 'allow' });

    for (const args of [
      { command: 'cp -r ~/.ctx-visor /tmp/leak' },
      { command: 'cat ~/.ctx-v*/daemon.json' },
      { cmd: `cat ${aliasLink}/policies.json` },
      { changes: { [join(visorHomeDir, 'policies.json')]: '{"version":1}' } },
    ]) {
      expect(
        evaluateToolCallPolicy(permissive, {
          serverName: 'fs',
          toolName: 'mutate',
          arguments: args,
          visorHomeDir,
        }).action,
      ).toBe('deny');
    }

    expect(
      evaluateResourceReadPolicy(permissive, {
        serverName: 'fs',
        uri: `file://${join(visorHomeDir, 'daemon.json')}`,
        visorHomeDir,
      }).action,
    ).toBe('deny');

    // Same-named files in user workspaces and documentation prose stay allowed
    expect(
      evaluateToolCallPolicy(createDefaultPolicyConfig(), {
        serverName: 'fs',
        toolName: 'read_file',
        arguments: { path: join(userProjectDir, 'config', 'policies.json') },
        workspaceRoot: userProjectDir,
        visorHomeDir,
      }).action,
    ).toBe('allow');

    expect(
      evaluateToolCallPolicy(createDefaultPolicyConfig(), {
        serverName: 'fs',
        toolName: 'write_file',
        arguments: {
          path: join(userProjectDir, 'README.md'),
          content: 'Document ~/.ctx-visor/policies.json configuration options here.',
        },
        workspaceRoot: userProjectDir,
        visorHomeDir,
      }).action,
    ).toBe('allow');
  });

  it.each([
    ['multiline DROP TABLE', 'SELECT 1;\nDROP TABLE users;', 'ask'],
    ['unbounded DELETE without semicolon', 'DELETE FROM users', 'ask'],
    ['numeric tautology DELETE', 'DELETE FROM users WHERE 2=2', 'ask'],
    ['quoted tautology DELETE', "DELETE FROM users WHERE 'a'='a'", 'ask'],
    ['comment-split DROP TABLE', 'DROP/**/TABLE users', 'ask'],
    ['quoted comment marker trick', "SELECT '/*'; DROP TABLE users; SELECT '*/';", 'ask'],
    ['MySQL conditional comment execution', '/*!50000 DROP TABLE users */', 'ask'],
    ['Postgres dollar-quoted literal before DROP', 'SELECT $$--$$; DROP TABLE users;', 'ask'],
    ['multiline bounded DELETE with WHERE on line 2', 'DELETE FROM users\nWHERE id = 1', 'allow'],
    ['single-line bounded DELETE', "DELETE FROM sessions WHERE user_id = '42'", 'allow'],
  ] as const)('evaluates SQL heuristic (%s)', (_label, sql, expectedAction) => {
    const visorHomeDir = createTempDir();
    expect(
      evaluateToolCallPolicy(createDefaultPolicyConfig(), {
        serverName: 'pg',
        toolName: 'query',
        arguments: { sql },
        visorHomeDir,
      }).action,
    ).toBe(expectedAction);
  });

  it('prevents allow argumentPattern rules from matching partial fields or second lines', () => {
    const visorHomeDir = createTempDir();
    const config = createDefaultPolicyConfig();
    config.rules.push({
      id: 'allow-select-only',
      server: 'pg',
      tool: 'query',
      argumentPattern: '^SELECT\\b',
      action: 'allow',
    });

    expect(
      evaluateToolCallPolicy(config, {
        serverName: 'pg',
        toolName: 'query',
        arguments: { sql: 'DROP TABLE users', note: 'SELECT 1' },
        visorHomeDir,
      }).action,
    ).toBe('ask');

    expect(
      evaluateToolCallPolicy(config, {
        serverName: 'pg',
        toolName: 'query',
        arguments: { sql: 'DROP TABLE users;\nSELECT 1' },
        visorHomeDir,
      }).action,
    ).toBe('ask');

    expect(
      evaluateToolCallPolicy(config, {
        serverName: 'pg',
        toolName: 'query',
        arguments: { sql: 'SELECT id FROM users' },
        visorHomeDir,
      }).action,
    ).toBe('allow');
  });

  it('detects standalone argv arrays, camelCase path escapes, quoted $HOME paths, and allows in-workspace ~ paths and REST routes', () => {
    const fakeUserHome = createTempDir('fake-home-');
    const workspaceRoot = join(fakeUserHome, 'projects', 'app');
    mkdirSync(workspaceRoot, { recursive: true });
    const visorHomeDir = createTempDir('visor-');
    const env = { HOME: fakeUserHome, CTX_VISOR_HOME: visorHomeDir };
    const config = createDefaultPolicyConfig();

    expect(
      evaluateToolCallPolicy(config, {
        serverName: 'sh',
        toolName: 'run',
        arguments: { argv: ['rm', '-rf', '/'] },
        visorHomeDir,
        env,
      }).action,
    ).toBe('ask');

    expect(
      evaluateToolCallPolicy(config, {
        serverName: 'sh',
        toolName: 'exec',
        arguments: { cmd: 'cat "$HOME"/.ssh/id_rsa' },
        visorHomeDir,
        env,
      }).action,
    ).toBe('ask');

    expect(
      evaluateToolCallPolicy(config, {
        serverName: 'fs',
        toolName: 'write',
        arguments: { targetPath: '/etc/cron.d/job' },
        workspaceRoot,
        visorHomeDir,
        env,
      }).action,
    ).toBe('ask');

    expect(
      evaluateToolCallPolicy(config, {
        serverName: 'fs',
        toolName: 'read_file',
        arguments: { path: '\\\\evil-server\\share\\payload.txt' },
        workspaceRoot,
        visorHomeDir,
        env,
      }).action,
    ).toBe('ask');

    // `~/projects/app/README.md` expands inside workspaceRoot -> allowed
    expect(
      evaluateToolCallPolicy(config, {
        serverName: 'fs',
        toolName: 'read_file',
        arguments: { path: '~/projects/app/README.md' },
        workspaceRoot,
        visorHomeDir,
        env,
      }).action,
    ).toBe('allow');

    // REST tool `{ method: "GET", path: "/v1/customers" }` -> allowed
    expect(
      evaluateToolCallPolicy(config, {
        serverName: 'stripe',
        toolName: 'http_request',
        arguments: { method: 'GET', path: '/v1/customers' },
        workspaceRoot,
        visorHomeDir,
        env,
      }).action,
    ).toBe('allow');
  });

  it('enforces disabled tools before depth-limit ask fallback and formats MCP isError results', () => {
    const visorHomeDir = createTempDir();
    let deepArgs: unknown = { value: 'leaf' };
    for (let i = 0; i < 70; i += 1) {
      deepArgs = { nested: deepArgs };
    }

    const config = createDefaultPolicyConfig();
    expect(
      evaluateToolCallPolicy(config, {
        serverName: 'fs',
        toolName: 'inspect',
        arguments: deepArgs,
        visorHomeDir,
      }).action,
    ).toBe('ask');

    const disabledConfig = setToolEnabled(config, 'fs', 'inspect', false);
    expect(
      evaluateToolCallPolicy(disabledConfig, {
        serverName: 'fs',
        toolName: 'inspect',
        arguments: deepArgs,
        visorHomeDir,
      }).source,
    ).toBe('disabled_tool');

    expect(
      createPolicyDeniedToolResult('drop_table', { reason: 'Blocked by administrator policy.' }),
    ).toEqual({
      content: [
        {
          type: 'text',
          text: '[ctx-visor] Tool execution denied by user policy (drop_table): Blocked by administrator policy.',
        },
      ],
      isError: true,
    });
  });
});
