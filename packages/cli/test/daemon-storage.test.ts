import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStorage } from '../src/daemon/storage-sqlite.js';
import { TokenProfiler } from '../src/daemon/token-profiler.js';
import { createDefaultPolicyConfig, setToolEnabled } from '../src/engines/policy-store.js';
import { SYNTHETIC_SECRETS } from './fixtures/synthetic-secrets.js';

describe('TokenProfiler (o200k_base)', () => {
  it('matches whole-input o200k_base counts identically within exact budget and handles special tokens', () => {
    const profiler = new TokenProfiler({
      maxSchemaCacheEntries: 32,
      maxExactProfileChars: 128 * 1024,
    });

    expect(profiler.profileText('')).toEqual({ tokens: 0, exact: true });

    const withSpecialLiterals =
      'Prompt literal <|endoftext|> and <|im_end|> and <|return|> inside MCP output';
    const expectedSpecial = countTokens(withSpecialLiterals, { disallowedSpecial: new Set() });
    expect(profiler.profileText(withSpecialLiterals)).toEqual({
      tokens: expectedSpecial,
      exact: true,
    });

    // Verify zero BPE boundary drift across 66,000-char text and 69,000-char digit inputs
    const repeatedEnglish = 'alpha '.repeat(11_000);
    const repeatedDigits = '123'.repeat(23_000);
    expect(profiler.profileText(repeatedEnglish)).toEqual({
      tokens: countTokens(repeatedEnglish),
      exact: true,
    });
    expect(profiler.profileText(repeatedDigits)).toEqual({
      tokens: countTokens(repeatedDigits),
      exact: true,
    });

    // Above maxExactProfileChars, reports exact: false explicitly
    const aboveBudget = `${'alpha beta '.repeat(10_000)}🚀${'gamma delta '.repeat(6_000)}`;
    const extrapolated = profiler.profilePayload({ dump: aboveBudget });
    expect(extrapolated.exact).toBe(false);
    expect(extrapolated.tokens).toBeGreaterThan(20_000);
  });

  it('caches tool schema counts in bounded LRU order', () => {
    const profiler = new TokenProfiler({ maxSchemaCacheEntries: 32 });
    const schemaA = JSON.stringify({
      name: 'query_analytics',
      description: 'Run analytical aggregation across partitioned event tables.',
      inputSchema: { type: 'object', properties: { window: { type: 'string' } } },
    });

    const first = profiler.profileToolSchema(schemaA);
    const second = profiler.profileToolSchema(schemaA);
    expect(first.exact).toBe(true);
    expect(first.tokens).toBeGreaterThan(15);
    expect(second).toEqual(first);
    expect(profiler.cachedSchemaCount).toBe(1);

    for (let i = 0; i < 40; i += 1) {
      profiler.profileToolSchema(JSON.stringify({ name: `tool_${i}`, pad: 'x'.repeat(300) }));
    }
    expect(profiler.cachedSchemaCount).toBe(32);
  });
});

describe('SqliteStorage (WAL, metadata sanitization, and ring buffer)', () => {
  const tempDirs: string[] = [];
  const openStorages: SqliteStorage[] = [];

  function createTempDbPath(): { dir: string; dbPath: string } {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-visor-sqlite-'));
    tempDirs.push(dir);
    return { dir, dbPath: join(dir, 'state.db') };
  }

  afterEach(() => {
    while (openStorages.length > 0) {
      openStorages.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('sanitizes argv, RPC metadata, and payloads in live WAL before checkpointing and reconciles sessions', () => {
    const { dbPath } = createTempDbPath();
    const storage = new SqliteStorage({
      dbPath,
      customRedactionPatterns: [
        { id: 'corp', label: 'CORP_TOKEN', pattern: 'corp_live_[A-Za-z0-9]{12}' },
      ],
    });
    openStorages.push(storage);

    const rawDb = new DatabaseSync(dbPath, { open: true });
    const modeRow = rawDb.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };
    rawDb.close();
    expect(modeRow.journal_mode.toLowerCase()).toBe('wal');

    // Even if proxyPid matches a running PID (such as process.pid), boot reconciliation marks lingering sessions disconnected
    storage.upsertSession({
      sessionId: `sess-${SYNTHETIC_SECRETS.githubPat}`,
      serverName: 'postgres',
      proxyPid: process.pid,
      command: 'node',
      commandArgs: [
        '--password',
        'PlainCliPassValue99',
        '--api-key=PlainInlineKey88',
        '--dsn',
        'postgresql://admin:RawBootPass99@db.local:5432/app',
      ],
      startedAt: new Date().toISOString(),
    });

    expect(storage.reconcileStaleSessionsOnBoot()).toBe(1);
    const sessions = storage.listSessions();
    expect(sessions[0]?.status).toBe('disconnected');
    expect(sessions[0]?.endedAt).not.toBeNull();
    expect(sessions[0]?.args).not.toContain('PlainCliPassValue99');
    expect(JSON.stringify(sessions[0]?.args)).not.toContain('PlainInlineKey88');

    // Re-activating the same session clears endedAt and records parentPid
    const reactivated = storage.upsertSession({
      sessionId: sessions[0]!.sessionId,
      serverName: 'postgres',
      proxyPid: process.pid,
      parentPid: 61200,
      command: 'node',
      commandArgs: [],
      status: 'active',
      startedAt: new Date().toISOString(),
    });
    expect(reactivated.status).toBe('active');
    expect(reactivated.endedAt).toBeNull();
    expect(reactivated.parentPid).toBe(61200);

    storage.recordRpcEvent({
      sessionId: reactivated.sessionId,
      serverName: 'postgres',
      direction: 'agent_to_server',
      rpcId: 0,
      method: 'initialize',
      estimatedTokens: 30,
      exactTokens: 28,
      blocked: false,
      redactionHits: [],
      payload: {
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          clientInfo: { name: 'claude-ai', version: '0.9.3' },
        },
      },
      timestamp: new Date().toISOString(),
    });

    // Pass unredacted secrets in rpcId, policyDecision, and payload
    const leakedCustom = 'corp_live_AbCdEf123456';
    const recorded = storage.recordRpcEvent({
      sessionId: reactivated.sessionId,
      serverName: 'postgres',
      direction: 'server_to_agent',
      rpcId: `req-${SYNTHETIC_SECRETS.githubPat}`,
      method: 'tools/call',
      toolName: 'read_config',
      latencyMs: 14,
      estimatedTokens: 60,
      exactTokens: 54,
      blocked: false,
      policyDecision: {
        action: 'deny',
        source: 'user_rule',
        ruleId: `rule-${SYNTHETIC_SECRETS.awsAccessKey}`,
        reason: `blocked ${SYNTHETIC_SECRETS.stripeLiveKey}`,
      },
      redactionHits: [],
      payload: {
        openai: SYNTHETIC_SECRETS.openaiProj,
        active_token: 'OpaqueActiveTokenSecret77',
        corp: leakedCustom,
        db: 'postgresql://dbuser:NeverPersistMe42!@db.internal:5432/prod',
      },
      timestamp: new Date().toISOString(),
    });

    expect(String(recorded.rpcId)).toContain('[REDACTED:GITHUB_TOKEN]');
    expect(recorded.policyRuleId).toContain('[REDACTED:AWS_KEY]');

    const updatedSession = storage.getSession(reactivated.sessionId);
    expect(updatedSession?.clientName).toBe('claude-ai');
    expect(updatedSession?.clientVersion).toBe('0.9.3');
    expect(updatedSession?.totalTokens).toBe(82);
    expect(updatedSession?.callTokens).toBe(54);
    expect(updatedSession?.rpcCount).toBe(2);
    expect(updatedSession?.totalLatencyMs).toBe(14);
    expect(updatedSession?.redactionCount).toBeGreaterThan(0);

    // Inspect live non-empty WAL and state.db BEFORE closing/checkpointing
    const walPath = `${dbPath}-wal`;
    expect(existsSync(walPath)).toBe(true);
    for (const file of [dbPath, walPath]) {
      const rawBytes = readFileSync(file).toString('utf8');
      expect(rawBytes).not.toContain(SYNTHETIC_SECRETS.openaiProj.slice(-14));
      expect(rawBytes).not.toContain(SYNTHETIC_SECRETS.githubPat.slice(-14));
      expect(rawBytes).not.toContain(SYNTHETIC_SECRETS.awsAccessKey.slice(-10));
      expect(rawBytes).not.toContain(SYNTHETIC_SECRETS.stripeLiveKey.slice(-12));
      expect(rawBytes).not.toContain('AbCdEf123456');
      expect(rawBytes).not.toContain('NeverPersistMe42!');
      expect(rawBytes).not.toContain('PlainCliPassValue99');
      expect(rawBytes).not.toContain('PlainInlineKey88');
      expect(rawBytes).not.toContain('OpaqueActiveTokenSecret77');
      expect(rawBytes).not.toContain('RawBootPass99');
    }

    // Repeat verification after WAL checkpoint & close
    storage.close();
    openStorages.pop();
    const postCloseDbBytes = readFileSync(dbPath).toString('utf8');
    expect(postCloseDbBytes).not.toContain('PlainCliPassValue99');
    expect(postCloseDbBytes).not.toContain('OpaqueActiveTokenSecret77');
  });

  it('preserves paginated tools/list pages, bounds multi-byte UTF-8 payloads, and prunes ring buffer', () => {
    const { dbPath } = createTempDbPath();
    const maxPayloadBytes = 4 * 1024;
    const storage = new SqliteStorage({
      dbPath,
      maxEvents: 15,
      maxBytes: 256 * 1024,
      maxPayloadBytes,
    });
    openStorages.push(storage);

    // Page 1 of paginated tools/list (`isPartialPage: true`)
    storage.upsertToolsCatalog(
      'github',
      [
        {
          name: 'search_issues',
          description: 'Search repository issues',
          schemaJson: '{"name":"search_issues"}',
          estimatedTokens: 120,
          exactTokens: 110,
          enabled: true,
        },
      ],
      { isPartialPage: true },
    );

    // Page 2 of paginated tools/list (`isPartialPage: true`) preserves Page 1
    storage.upsertToolsCatalog(
      'github',
      [
        {
          name: 'bloated_dump',
          description: 'Massive analytics dump',
          schemaJson: '{"name":"bloated_dump"}',
          estimatedTokens: 900,
          exactTokens: 840,
          enabled: true,
        },
      ],
      { isPartialPage: true },
    );

    expect(storage.listTools('github')).toHaveLength(2);
    expect(storage.getServer('github')?.activeSchemaTokens).toBe(950);

    const updatedPolicy = setToolEnabled(createDefaultPolicyConfig(), 'github', 'bloated_dump', false);
    storage.syncDisabledToolsFromPolicy(updatedPolicy);
    expect(storage.getServer('github')?.activeSchemaTokens).toBe(110);
    expect(storage.getServer('github')?.savedSchemaTokens).toBe(840);

    for (let i = 1; i <= 24; i += 1) {
      storage.recordRpcEvent({
        serverName: 'github',
        direction: 'server_to_agent',
        rpcId: i,
        method: 'tools/call',
        toolName: 'search_issues',
        estimatedTokens: 30,
        exactTokens: 28,
        blocked: false,
        redactionHits: [{ ruleId: 'openai_key', placeholder: '[REDACTED:OPENAI_KEY]', count: 1 }],
        payload: { index: i, note: 'event-body-'.repeat(40) },
        timestamp: new Date().toISOString(),
      });
    }

    expect(storage.getStoredEventCount()).toBeLessThanOrEqual(15);

    // Multi-byte Cyrillic + emoji payload strictly respects UTF-8 byte ceiling
    const multiByteText = 'Перевірка багатобайтового тексту 🚀 '.repeat(400);
    const hugeEvent = storage.recordRpcEvent({
      serverName: 'github',
      direction: 'server_to_agent',
      rpcId: 99,
      method: 'tools/call',
      toolName: 'search_issues',
      estimatedTokens: 8_000,
      exactTokens: 7_420,
      tokensExact: true,
      blocked: false,
      redactionHits: [],
      payload: { dump: multiByteText },
      timestamp: new Date().toISOString(),
    });

    const storedPayloadSerialized = JSON.stringify(hugeEvent.payload);
    expect(Buffer.byteLength(storedPayloadSerialized, 'utf8')).toBeLessThanOrEqual(maxPayloadBytes);
    expect((hugeEvent.payload as { _truncatedByCtxVisor?: boolean })._truncatedByCtxVisor).toBe(true);
    expect(hugeEvent.exactTokens).toBe(7_420);
  });
});
