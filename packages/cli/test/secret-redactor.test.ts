import { describe, expect, it } from 'vitest';
import { compileSafeUserRegex } from '../src/engines/regex-safety.js';
import { SecretRedactor } from '../src/engines/secret-redactor.js';
import { SYNTHETIC_SECRETS } from './fixtures/synthetic-secrets.js';

describe('SecretRedactor', () => {
  const redactor = new SecretRedactor();

  it.each([
    ['OpenAI project key', SYNTHETIC_SECRETS.openaiProj, '[REDACTED:OPENAI_KEY]'],
    ['Anthropic API key', SYNTHETIC_SECRETS.anthropicKey, '[REDACTED:ANTHROPIC_KEY]'],
    ['Stripe live key', SYNTHETIC_SECRETS.stripeLiveKey, '[REDACTED:STRIPE_KEY]'],
    ['GitHub classic PAT', SYNTHETIC_SECRETS.githubPat, '[REDACTED:GITHUB_TOKEN]'],
    ['GitHub fine-grained PAT', SYNTHETIC_SECRETS.githubFinePat, '[REDACTED:GITHUB_TOKEN]'],
    ['GitLab PAT', SYNTHETIC_SECRETS.gitlabPat, '[REDACTED:GITLAB_TOKEN]'],
    ['npm access token', SYNTHETIC_SECRETS.npmToken, '[REDACTED:NPM_TOKEN]'],
    ['HuggingFace token', SYNTHETIC_SECRETS.hfToken, '[REDACTED:HF_TOKEN]'],
    ['AWS access key ID', SYNTHETIC_SECRETS.awsAccessKey, '[REDACTED:AWS_KEY]'],
    ['Google API key', SYNTHETIC_SECRETS.googleApiKey, '[REDACTED:GOOGLE_API_KEY]'],
    ['Slack bot token', SYNTHETIC_SECRETS.slackBotToken, '[REDACTED:SLACK_TOKEN]'],
    ['JSON Web Token', SYNTHETIC_SECRETS.jwt, '[REDACTED:JWT]'],
  ])('classifies %s without prefix collisions or raw secret retention', (_label, token, expected) => {
    const res = redactor.redactString(`cred=${token}`);
    expect(res.value).toBe(`cred=${expected}`);
    expect(res.totalRedactions).toBe(1);
    expect(JSON.stringify(res.hits)).not.toContain(token.slice(-10));
  });

  it.each([
    [
      'unquoted .env password containing #',
      'DB_PASSWORD=Pa55#w0rdTail',
      'DB_PASSWORD=[REDACTED:ENV_SECRET]',
    ],
    [
      '.env value containing JS keyword new',
      'DB_PASSWORD=new-prod-2024!',
      'DB_PASSWORD=[REDACTED:ENV_SECRET]',
    ],
    [
      'UPPER_CASE env key with parentheses',
      'API_KEY=abc(def)',
      'API_KEY=[REDACTED:ENV_SECRET]',
    ],
    ['glued PGPASSWORD env var', 'PGPASSWORD=supersecretpg', 'PGPASSWORD=[REDACTED:ENV_SECRET]'],
    ['short DB_PASS env var', 'DB_PASS=s3cr3t', 'DB_PASS=[REDACTED:ENV_SECRET]'],
    [
      'quoted .env with inline hash and apostrophe',
      'JWT_SECRET="MyS3cr3t#It\'s99"',
      'JWT_SECRET="[REDACTED:ENV_SECRET]"',
    ],
    [
      'literal escaped-newline .env stream',
      'DB_PASSWORD=SecretBeforeNewline\\nPORT=4820',
      'DB_PASSWORD=[REDACTED:ENV_SECRET]\\nPORT=4820',
    ],
    ['YAML password entry', 'password: hunter2', 'password: [REDACTED:ENV_SECRET]'],
    [
      'Docker CLI -e flag',
      'docker run -e DB_PASSWORD=my_container_secret postgres:17',
      'docker run -e DB_PASSWORD=[REDACTED:ENV_SECRET] postgres:17',
    ],
    [
      'SQLAlchemy driver DB URI',
      'DATABASE_URL=postgresql+psycopg2://app:S3cret@db.internal:5432/app',
      'DATABASE_URL=[REDACTED:DB_URI]',
    ],
    [
      'mysql2 driver DB URI',
      'mysql2://root:MyPass99@127.0.0.1:3306/core',
      '[REDACTED:DB_URI]',
    ],
    [
      'Redis empty-username URI',
      'redis://:my_redis_secret@10.0.0.15:6379/0',
      '[REDACTED:DB_URI]',
    ],
    [
      'DB query-param password',
      'mysql://db.internal:3306/app?user=root&password=QueryPass88&ssl=true',
      '[REDACTED:DB_URI]',
    ],
    [
      'short password in HTTPS URL',
      'https://user:abc@example.com/hook',
      '[REDACTED:URL_CREDENTIALS]',
    ],
    [
      'URL query api_key parameter',
      'https://api.example.com/v1/items?api_key=secret_q_12345&limit=10',
      'https://api.example.com/v1/items?api_key=[REDACTED:QUERY_SECRET]&limit=10',
    ],
    [
      'Authorization Token header',
      'Authorization: Token 9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b',
      'Authorization: Token [REDACTED:BEARER_TOKEN]',
    ],
    [
      'Authorization Basic header',
      'Authorization: Basic dXNlcjpzdXBlcl9zZWNyZXRfcGFzcw==',
      'Authorization: Basic [REDACTED:BASIC_AUTH]',
    ],
    [
      '2 KiB OAuth Bearer token',
      `Authorization: Bearer ${'B'.repeat(2_048)}`,
      'Authorization: Bearer [REDACTED:BEARER_TOKEN]',
    ],
    [
      'Session Cookie header',
      'Cookie: theme=dark; session_id=s%3A9f8e7d6c5b4a3210; lang=uk',
      'Cookie: theme=dark; session_id=[REDACTED:COOKIE_SECRET]; lang=uk',
    ],
  ])('redacts everyday credential format: %s', (_label, input, expected) => {
    expect(redactor.redactString(input).value).toBe(expected);
  });

  it('redacts structured JSON objects including bare token, Vault secret_id, numeric PINs, and secret keys', () => {
    const payload = JSON.parse(
      JSON.stringify({
        token: 'daemon_auth_secret_token_value',
        secret_id: 'vault-approle-secret-id-9988',
        user_id: 'usr_12345',
        password: '12345678',
        numericPinPassword: 987654,
        port: 4820,
        prompt_tokens: 512,
        completion_tokens: 128,
        max_tokens: 4096,
        estimatedTokens: 64,
        active_token: 'opaque_live_active_credential_99',
        outputToken: 'opaque_output_credential_88',
        access_tokens: ['opaque_plural_cred_77'],
        dbPassword: 'CamelCasePassword!',
        clientSecret: ['array_secret_val'],
        headers: {
          Authorization: 'Bearer live_header_bearer_token_987654321',
        },
        [SYNTHETIC_SECRETS.openaiProj]: 'first-key',
        [SYNTHETIC_SECRETS.openaiProjAlt]: 'second-key',
      }),
    ) as Record<string, unknown>;

    Object.defineProperty(payload, '__proto__', {
      value: { password: 'ProtoSecretValue!' },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const res = redactor.redactValue(payload);
    expect(res.value.token).toBe('[REDACTED:ENV_SECRET]');
    expect(res.value.secret_id).toBe('[REDACTED:ENV_SECRET]');
    expect(res.value.user_id).toBe('usr_12345');
    expect(res.value.password).toBe('[REDACTED:ENV_SECRET]');
    expect(res.value.numericPinPassword).toBe('[REDACTED:ENV_SECRET]');
    expect(res.value.port).toBe(4820);
    expect(res.value.prompt_tokens).toBe(512);
    expect(res.value.completion_tokens).toBe(128);
    expect(res.value.max_tokens).toBe(4096);
    expect(res.value.estimatedTokens).toBe(64);
    expect(res.value.active_token).toBe('[REDACTED:ENV_SECRET]');
    expect(res.value.outputToken).toBe('[REDACTED:ENV_SECRET]');
    expect(res.value.access_tokens).toEqual(['[REDACTED:ENV_SECRET]']);
    expect(res.value.dbPassword).toBe('[REDACTED:ENV_SECRET]');
    expect(res.value.clientSecret).toEqual(['[REDACTED:ENV_SECRET]']);
    expect((res.value.headers as Record<string, string>).Authorization).toBe(
      'Bearer [REDACTED:BEARER_TOKEN]',
    );
    expect(res.value['[REDACTED:OPENAI_KEY]']).toBe('first-key');
    expect(res.value['[REDACTED:OPENAI_KEY]_2']).toBe('second-key');
    expect((res.value['__proto__'] as Record<string, string>).password).toBe(
      '[REDACTED:ENV_SECRET]',
    );
  });

  it('redacts multiline JSON-serialized MCP tool payloads without breaking inner quotes', () => {
    const mcpToolResponse = {
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              stdout: [
                'Found credentials:',
                SYNTHETIC_SECRETS.openaiProj,
                SYNTHETIC_SECRETS.awsAccessKey,
                'postgres://admin:Sup3rS3cret!@db.internal:5432/prod',
                'DB_PASSWORD=UltraConfidentialPassword42!',
              ].join('\n'),
              quotedMsg: 'Connected to "postgres://admin:secret@db.internal:5432/prod" ok',
            }),
          },
        ],
      },
    };

    const redacted = redactor.redactValue(mcpToolResponse);
    const parsedInner = JSON.parse(redacted.value.result.content[0]!.text) as {
      stdout: string;
      quotedMsg: string;
    };
    expect(parsedInner.stdout).toContain('[REDACTED:OPENAI_KEY]');
    expect(parsedInner.stdout).toContain('[REDACTED:AWS_KEY]');
    expect(parsedInner.stdout).toContain('[REDACTED:DB_URI]');
    expect(parsedInner.stdout).toContain('DB_PASSWORD=[REDACTED:ENV_SECRET]');
    expect(parsedInner.quotedMsg).toBe('Connected to "[REDACTED:DB_URI]" ok');
  });

  it('redacts complete and oversized PEM keys without deleting prose following an inline BEGIN mention', () => {
    const oversizedPem = `-----BEGIN RSA PRIVATE KEY-----\n${'M'.repeat(40_000)}\n-----END RSA PRIVATE KEY-----`;
    expect(redactor.redactString(oversizedPem).value).toBe('[REDACTED:PRIVATE_KEY]');

    const docMention =
      'PEM files start with -----BEGIN PRIVATE KEY----- on line 1.\nKeep reading important docs below.';
    expect(redactor.redactString(docMention).value).toBe(docMention);
  });

  it('preserves Python and JavaScript code, UUIDs, git SHAs, and unauthenticated DB URLs', () => {
    const benign = [
      'def authenticate(req, user):',
      '    password = verify_hash(req.body)',
      '    api_key = os.getenv("API_KEY")',
      'const access_token = await fetchToken(client);',
      'const id = "550e8400-e29b-41d4-a716-446655440000";',
      'const sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";',
      'const db = "postgres://localhost:5432/mydb?contact=alice@acme.com";',
      `const repeated = "${'postgres://'.repeat(5_000)}";`,
    ].join('\n');

    const res = redactor.redactString(benign);
    expect(res.totalRedactions).toBe(0);
    expect(res.value).toBe(benign);
  });

  it('allows non-capturing groups in custom patterns while rejecting backtracking traps', () => {
    expect(compileSafeUserRegex('(?:Bearer\\s)?tok_[a-z0-9]{24}', 'g').regex).toBeInstanceOf(
      RegExp,
    );
    expect(compileSafeUserRegex('(?<prefix>ACME)-[0-9]{8}', 'g').regex).toBeInstanceOf(RegExp);

    for (const unsafe of [
      '(a+)+$',
      '(a+){2}$',
      '(a|aa)+$',
      '((a|aa))+$',
      '(a?a?)+$',
      '(a+)\\1$',
      `${'a?'.repeat(25)}${'a'.repeat(25)}`,
    ]) {
      expect(compileSafeUserRegex(unsafe, 'g').regex).toBeUndefined();
    }
  });

  it('redacts split and inline CLI credential arguments while preserving benign flags', () => {
    const sanitized = redactor.redactCommandArgs([
      'server.js',
      '--password',
      'PlainCliPasswordValue99',
      '--api-key=PlainInlineToken88',
      '-e',
      'DB_PASS=ContainerSecret77',
      '-p',
      '5432',
      '--host',
      '127.0.0.1',
    ]);

    expect(sanitized).toEqual([
      'server.js',
      '--password',
      '[REDACTED:ENV_SECRET]',
      '--api-key=[REDACTED:ENV_SECRET]',
      '-e',
      'DB_PASS=[REDACTED:ENV_SECRET]',
      '-p',
      '5432',
      '--host',
      '127.0.0.1',
    ]);
  });

  it('processes pathological whitespace, repeated PEM headers, and repeated Cookie strings in linear time', () => {
    const t0 = performance.now();
    const wsOut = redactor.redactString(`ab=x${' '.repeat(200_000)}y\nDB_PASSWORD=secretVal${' '.repeat(80_000)}# tail`);
    const pemOut = redactor.redactString('-----BEGIN PRIVATE KEY-----\n'.repeat(40_000));
    const cookieOut = redactor.redactString('Cookie: '.repeat(120_000));
    const elapsedMs = performance.now() - t0;

    expect(wsOut.value).toContain('DB_PASSWORD=[REDACTED:ENV_SECRET]');
    expect(wsOut.value).not.toContain('secretVal');
    expect(pemOut.totalRedactions).toBe(0);
    expect(cookieOut.totalRedactions).toBe(0);
    expect(elapsedMs).toBeLessThan(1_500);
  });
});
