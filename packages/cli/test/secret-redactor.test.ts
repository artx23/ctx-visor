import { describe, expect, it } from 'vitest';
import { compileSafeUserRegex } from '../src/engines/regex-safety.js';
import { SecretRedactor } from '../src/engines/secret-redactor.js';
import { fakeToken, SYNTHETIC_SECRETS } from './fixtures/synthetic-secrets.js';

// Vitest reports a worker as hung when long synchronous tests keep it from answering for a minute.
const yieldToVitest = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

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

  it.each([
    [
      'assignment between words',
      'run DB_PASSWORD=ExampleSecret987654 now',
      'run DB_PASSWORD=[REDACTED:ENV_SECRET] now',
    ],
    [
      'assignment after &&',
      'cd app && DB_PASSWORD=ExampleSecret987654 npm start',
      'cd app && DB_PASSWORD=[REDACTED:ENV_SECRET] npm start',
    ],
    [
      'assignment passed to env',
      'env DB_PASSWORD=ExampleSecret987654 npm start',
      'env DB_PASSWORD=[REDACTED:ENV_SECRET] npm start',
    ],
    [
      'separators without surrounding spaces',
      'cd app;DB_PASSWORD=ExampleSecret1 a&&GH_TOKEN=ExampleSecret2 b||(JWT_SECRET=ExampleSecret3 c)',
      'cd app;DB_PASSWORD=[REDACTED:ENV_SECRET] a&&GH_TOKEN=[REDACTED:ENV_SECRET] b||(JWT_SECRET=[REDACTED:ENV_SECRET] c)',
    ],
    [
      'separator directly after the value',
      '(cd app; export DB_PASSWORD=ExampleSecret1; npm start)',
      '(cd app; export DB_PASSWORD=[REDACTED:ENV_SECRET]; npm start)',
    ],
    [
      'second assignment after a quoted line-start one',
      'export DB_PASSWORD="Example Secret 1" && API_KEY=ExampleSecret2 npm start',
      'export DB_PASSWORD="[REDACTED:ENV_SECRET]" && API_KEY=[REDACTED:ENV_SECRET] npm start',
    ],
    [
      'quoted values containing spaces and escaped quotes',
      `env DB_PASSWORD="correct \\"horse\\" battery" API_KEY='staple # two' npm start`,
      `env DB_PASSWORD="[REDACTED:ENV_SECRET]" API_KEY='[REDACTED:ENV_SECRET]' npm start`,
    ],
    [
      'value glued together from quoted and escaped parts',
      `env DB_PASSWORD=correct" horse "battery\\ staple API_KEY='it'"'"'s mine' npm start`,
      'env DB_PASSWORD=[REDACTED:ENV_SECRET] API_KEY=[REDACTED:ENV_SECRET] npm start',
    ],
    [
      'unterminated quote in a truncated command',
      'env DB_PASSWORD="correct horse batt',
      'env DB_PASSWORD="[REDACTED:ENV_SECRET]',
    ],
    [
      'command nested in bash -c quotes',
      `bash -c 'DB_PASSWORD="correct horse" npm start' && sh -c "npm run x API_KEY=ExampleSecret2"`,
      `bash -c 'DB_PASSWORD="[REDACTED:ENV_SECRET]" npm start' && sh -c "npm run x API_KEY=[REDACTED:ENV_SECRET]"`,
    ],
    [
      'apostrophe in surrounding prose',
      `don't run DB_PASSWORD='correct horse' here`,
      `don't run DB_PASSWORD='[REDACTED:ENV_SECRET]' here`,
    ],
    [
      'JSON fragment inside a log line',
      'INFO {"cmd":"run DB_PASSWORD=ExampleSecret1","cwd":"/srv/my app"}',
      'INFO {"cmd":"run DB_PASSWORD=[REDACTED:ENV_SECRET]","cwd":"/srv/my app"}',
    ],
    [
      'literal escaped newline and tab',
      'a\\nenv\\tDB_PASSWORD=ExampleSecret1\\nPORT=4820',
      'a\\nenv\\tDB_PASSWORD=[REDACTED:ENV_SECRET]\\nPORT=4820',
    ],
    [
      'compose list entry and Markdown code span',
      '  - DB_PASSWORD=ExampleSecret1\nSet `API_KEY=ExampleSecret2` first.',
      '  - DB_PASSWORD=[REDACTED:ENV_SECRET]\nSet `API_KEY=[REDACTED:ENV_SECRET]` first.',
    ],
    [
      'lowercase key in a log line',
      'login ok user=bob token=abcdef123456, ip=10.0.0.1',
      'login ok user=bob token=[REDACTED:ENV_SECRET], ip=10.0.0.1',
    ],
    [
      'assignment passed through a flag',
      'kubectl create secret generic db --from-literal=password=ExampleSecret1 -n prod',
      'kubectl create secret generic db --from-literal=password=[REDACTED:ENV_SECRET] -n prod',
    ],
  ])('redacts mid-line assignments: %s', (_label, input, expected) => {
    const res = redactor.redactString(input);
    expect(res.value).toBe(expected);
    expect(res.totalRedactions).toBeGreaterThan(0);
    // Payloads are redacted again before persistence, so a second pass must be a no-op.
    expect(redactor.redactString(expected)).toEqual({ value: expected, hits: [], totalRedactions: 0 });
  });

  it('redacts mid-line assignments inside structured MCP payloads', () => {
    const res = redactor.redactValue({
      params: { arguments: { command: 'cd app && DB_PASSWORD=ExampleSecret987654 npm start' } },
    });
    expect(res.value.params.arguments.command).toBe(
      'cd app && DB_PASSWORD=[REDACTED:ENV_SECRET] npm start',
    );
    expect(res.hits).toEqual([
      { ruleId: 'env_secret', placeholder: '[REDACTED:ENV_SECRET]', count: 1 },
    ]);
  });

  it.each([
    [
      'split and inline flags',
      'mysql -u root --password hunter2 --api-key=abc -h db',
      'mysql -u root --password [REDACTED:ENV_SECRET] --api-key=[REDACTED:ENV_SECRET] -h db',
    ],
    [
      'flag at the start of the string',
      '--password hunter2 --client-secret="correct horse" run',
      '--password [REDACTED:ENV_SECRET] --client-secret="[REDACTED:ENV_SECRET]" run',
    ],
    [
      'quoted split value',
      `login --password 'correct horse' && deploy --token "swordfish"`,
      `login --password '[REDACTED:ENV_SECRET]' && deploy --token "[REDACTED:ENV_SECRET]"`,
    ],
  ])('redacts secret flags in string commands: %s', (_label, input, expected) => {
    expect(redactor.redactString(input).value).toBe(expected);
    expect(redactor.redactString(expected)).toEqual({ value: expected, hits: [], totalRedactions: 0 });
  });

  it.each([
    ['prose about a flag', 'Use the --password option or the --token flag, then retry.'],
    ['help output', '  --password string   Account password\n  --token <your token>  --api-key KEY\n  --passphrase    Encrypt it'],
    ['short and long flag declared in code', `p.add_argument("-p", "--password", "Account password to use")`],
    ['adjacent templates', 'login --password="{{user}}{{suffix}}" --token={{ .Values.token }}'],
    ['triple-brace template', 'login --password="{{{password}}}" --token "{{ a }}-{{ b }}"'],
    ['tuple assignment', `user, password = "wile", "coyote"`],
    ['usage synopsis', 'usage: tool [--password PASSWORD] [--api-key=API_KEY] [--token=<token>]'],
    ['flag declared in code', `.option('--token [value]', 'x').option("--password ", 'y')`],
    ['valueless flags', 'docker login --password-stdin ghcr.io && gh auth login --with-token t0k.txt'],
    ['pass used as a verb', 'wasm-opt --asyncify --pass-arg=asyncify-imports@env.sync --pass-through x1'],
    ['flag followed by a flag', 'psql --no-password --token --verbose'],
    ['flag fed from a variable', 'mysql --password "$DB_PASSWORD" --token $TOKEN --api-key=$(cat key)'],
  ])('leaves secret flags without a literal value alone: %s', (_label, input) => {
    expect(redactor.redactString(input)).toEqual({ value: input, hits: [], totalRedactions: 0 });
  });

  it.each([
    [
      'URL query strings',
      'GET https://api.example.com/v1?page=2&session_token=abc&sort=asc&amp;pass=abcdefgh&limit=10 ok',
    ],
    [
      'code calls and expressions',
      [
        'const token = getToken()',
        'const token=getToken(); let secret=user.name',
        'if (token==null || password===expected) x(token=>token.id)',
        'connect(host=h, password=password, token=self.token, api_key=settings.OPENAI_API_KEY)',
        'connect(host, password=os.environ["DB_PASSWORD"], token=None, secret=data["secret"])',
        '<Login user="bob" token={token} secret={getSecret(a, b)} />',
        'def read(self, name, pwd=None): subprocess.run(cmd, pass_fds=(rfd,), extra_tokens=False)',
        '<a href="next.html" accesskey="n">Next</a>',
        'cursor.execute("SELECT id FROM t WHERE x=1 AND token=%(token)s AND password=:password")',
        'creds = " --username=%s --password=%s" % (user, pw)',
      ].join('\n'),
    ],
    [
      'string literals ending in an assignment',
      [
        `log("user token=" + token + " expires " + exp);`,
        `print(f'user token=' + token + ' ok')`,
        'console.log(`user token=${token} password=`, "x y")',
        `body = "password=" + quote(password) + "&user="`,
        'raise ValueError(f"bad token={token} for {user}")',
      ].join('\n'),
    ],
    [
      'base64 with = padding',
      `data: ${Buffer.from('password token secret').toString('base64')}= dG9rZW4= cGFzcw== token= x`,
    ],
    [
      'already masked values',
      'env DB_PASSWORD=[REDACTED:ENV_SECRET];npm start TOKEN="[REDACTED:JWT]" (API_KEY=[REDACTED:AWS_KEY]) --token [REDACTED:JWT], x',
    ],
    [
      'variables, placeholders and booleans',
      'env DB_PASSWORD=$DB_PASSWORD API_KEY="${API_KEY}" TOKEN=$(cat t) SECRET=`cat s` PASSWORD=<your password> DB_PASS=changeme AUTH_TOKEN=true SECRET_KEY="{{ secret_key }}" run',
    ],
    ['non-secret keys and counters', 'run MAX_TOKENS=4096 TOKEN_FILE=/run/token TOTAL=12 PASS=11 FAIL=1 tokens=512'],
    ['indented lowercase line-start assignment', 'Client(\n    api_key=settings_value,\n)'],
  ])('does not treat as mid-line secrets: %s', (_label, input) => {
    expect(redactor.redactString(input)).toEqual({ value: input, hits: [], totalRedactions: 0 });
  });

  it('redacts values that follow a secret flag in structured argument arrays', () => {
    const res = redactor.redactValue({
      command: 'mysql',
      args: ['--password', 'hunter2', '--api-key', 987654, '--spring.datasource.password', 'swordfish'],
      safe: ['--password', '--token', '$TOKEN', '--password-stdin', 'ghcr.io', '--host', 'db', '--pass-arg', 'x'],
      nested: JSON.stringify({ args: ['--token', 'correct horse'] }),
    });
    const masked = '[REDACTED:ENV_SECRET]';
    expect(res.value).toEqual({
      command: 'mysql',
      args: ['--password', masked, '--api-key', masked, '--spring.datasource.password', masked],
      safe: ['--password', '--token', '$TOKEN', '--password-stdin', 'ghcr.io', '--host', 'db', '--pass-arg', 'x'],
      nested: JSON.stringify({ args: ['--token', masked] }),
    });
    expect(res.totalRedactions).toBe(4);
    expect(redactor.redactValue(res.value).totalRedactions).toBe(0);
    expect(redactor.redactCommandArgs(['--spring.datasource.password', 'swordfish'])).toEqual([
      '--spring.datasource.password',
      masked,
    ]);
  });

  it.each([
    [
      'argument array in Codex TOML',
      'command = "npx"\nargs = ["-y", "srv", "--api-key", "abc123", "--port", "80"]',
      'command = "npx"\nargs = ["-y", "srv", "--api-key", "[REDACTED:ENV_SECRET]", "--port", "80"]',
    ],
    [
      'pretty-printed argument array with comments',
      `{ // local\n  'args': [\n    '--password',\n    'correct horse'\n  ]\n}`,
      `{ // local\n  'args': [\n    '--password',\n    '[REDACTED:ENV_SECRET]'\n  ]\n}`,
    ],
    [
      'escaped argument array inside a log line',
      String.raw`INFO {\"args\":[\"--token\",\"abc123\"],\"id\":1}`,
      String.raw`INFO {\"args\":[\"--token\",\"[REDACTED:ENV_SECRET]\"],\"id\":1}`,
    ],
    [
      'added and removed lines of a diff',
      '@@ -1,3 +1,4 @@\n-DB_PASSWORD=Example Secret1\n+DB_PASSWORD=Example Secret2\n+  password: ExampleSecret3\n+export API_KEY="x y',
      '@@ -1,3 +1,4 @@\n-DB_PASSWORD=[REDACTED:ENV_SECRET]\n+DB_PASSWORD=[REDACTED:ENV_SECRET]\n+  password: [REDACTED:ENV_SECRET]\n+export API_KEY="[REDACTED:ENV_SECRET]',
    ],
    [
      'shell xtrace output',
      '+ DB_PASSWORD=ExampleSecret1\n+ token=abcdef123456\n+ npm start',
      '+ DB_PASSWORD=[REDACTED:ENV_SECRET]\n+ token=[REDACTED:ENV_SECRET]\n+ npm start',
    ],
    [
      'line-start assignment before a quoted command',
      'DB_PASSWORD=ExampleSecret1 bash -c "npm start"',
      'DB_PASSWORD=[REDACTED:ENV_SECRET] bash -c "npm start"',
    ],
    [
      'logfmt line',
      'token=abcdef123456 msg="login ok"',
      'token=[REDACTED:ENV_SECRET] msg="login ok"',
    ],
    [
      'log line with a remark after the value',
      'password=ExampleSecret1 (expired)',
      'password=[REDACTED:ENV_SECRET] (expired)',
    ],
    [
      'unclosed quotes at line start',
      `DB_PASSWORD="correct horse\nAPI_KEY = 'correct horse\npassword: "correct horse\nPORT=1`,
      `DB_PASSWORD="[REDACTED:ENV_SECRET]\nAPI_KEY = '[REDACTED:ENV_SECRET]\npassword: "[REDACTED:ENV_SECRET]\nPORT=1`,
    ],
    [
      'quotes in the middle of a line-start value',
      `DB_PASSWORD=abc"d e"f\nAPI_KEY = ab"cd # note\npassword: pa"ss word\nsecret: 'it''s mine'\nDB_PASS='it'"'"'s mine'`,
      'DB_PASSWORD=[REDACTED:ENV_SECRET]\nAPI_KEY = [REDACTED:ENV_SECRET] # note\npassword: [REDACTED:ENV_SECRET]\nsecret: [REDACTED:ENV_SECRET]\nDB_PASS=[REDACTED:ENV_SECRET]',
    ],
    [
      'env file embedded in JSON lines',
      '{"text":"A=1\\nDB_PASSWORD=ExampleSecret1","id":5}\n{"text":"DB_PASSWORD=\\"a\\\\nb\\"","id":6}',
      '{"text":"A=1\\nDB_PASSWORD=[REDACTED:ENV_SECRET]","id":5}\n{"text":"DB_PASSWORD=\\"[REDACTED:ENV_SECRET]\\"","id":6}',
    ],
    [
      'dotted keys on a command line',
      'java -Dspring.datasource.password=hunter2 -Dpassword=abc -jar a.jar --db.password hunter2 --api.key=abc',
      'java -Dspring.datasource.password=[REDACTED:ENV_SECRET] -Dpassword=[REDACTED:ENV_SECRET] -jar a.jar --db.password [REDACTED:ENV_SECRET] --api.key=[REDACTED:ENV_SECRET]',
    ],
    [
      'dotted keys in properties and YAML files',
      'spring.datasource.password=hunter22\nspring.mail.password = hunter22 x\nspring.redis.password: hunter22\nhelm.x --set auth.password=hunter22',
      'spring.datasource.password=[REDACTED:ENV_SECRET]\nspring.mail.password = [REDACTED:ENV_SECRET]\nspring.redis.password: [REDACTED:ENV_SECRET]\nhelm.x --set auth.password=[REDACTED:ENV_SECRET]',
    ],
    [
      'dotted keys in JSON with comments',
      '{ // user settings\n  "ext.apiKey": "abc123",\n  "ext.maxTokens": 5\n}',
      '{ // user settings\n  "ext.apiKey": "[REDACTED:ENV_SECRET]",\n  "ext.maxTokens": 5\n}',
    ],
  ])('redacts secrets in config, diff and argument formats: %s', (_label, input, expected) => {
    expect(redactor.redactString(input).value).toBe(expected);
    expect(redactor.redactString(expected)).toEqual({ value: expected, hits: [], totalRedactions: 0 });
  });

  it.each([
    [
      'flags declared in code',
      `parser.add_argument("--token", "-t", help="x")\n@click.option("--api-key", "api_key")\nx.option('--password', 'Your password')`,
    ],
    [
      'quoted expressions at line start',
      [
        'SECRET_KEY = os.environ["SECRET_KEY"]',
        'API_KEY = env("API_KEY")',
        'TOKENS = ["a", "b"]',
        'TOKEN = f"{prefix}-x"',
        'access_key = u""',
        'password = ENV["#{scheme}_pass"] || ENV["PASS"]',
        'TOKEN_PRESENT = ENV.key?("API_TOKEN")',
        'SECRET = args.secret or "none"',
        '    token=token_prefix + "abc",',
        '  password: z.string("required"),',
        '  token: user?.token ?? "",',
        `password: can't be blank`,
      ].join('\n'),
    ],
    [
      'attribute assignments',
      [
        'this.token=newToken;self.password=password',
        'self.token = token',
        'user.password = await hash("x")',
        'config.auth.token = null;',
        'exports.O200K_TOKEN_SPLIT_REGEX = O200K_TOKEN_SPLIT_REGEX;',
        'http.proxy_pass = @proxy_pass',
        'openai.max_tokens=4096',
      ].join('\n'),
    ],
    [
      'diff of source code',
      '+        password=db_password,\n+    api_key=settings_value,\n+  const token = getToken();\n+++ b/token.ts\n--- a/token.ts',
    ],
  ])('leaves code that resembles config secrets alone: %s', (_label, input) => {
    expect(redactor.redactString(input)).toEqual({ value: input, hits: [], totalRedactions: 0 });
  });

  it('keeps commands after a masked value visible for approval prompts', () => {
    const masked = '[REDACTED:ENV_SECRET]';
    for (const [input, expected] of [
      ['login --password=abc123;logout', `login --password=${masked};logout`],
      ['login --password=abc123&&rm -rf x', `login --password=${masked}&&rm -rf x`],
      ['run DB_PASSWORD=abc123|sh', `run DB_PASSWORD=${masked}|sh`],
      ['login --token abc123>/etc/hosts', `login --token ${masked}>/etc/hosts`],
      ['login --password="abc";logout', `login --password="${masked}";logout`],
      ['login --password=abc$(rm -rf x)', `login --password=${masked}$(rm -rf x)`],
      ['login --password="abc$(rm -rf x)" now', `login --password="${masked}$(rm -rf x)" now`],
      ['login --password=abc`rm -rf x`', `login --password=${masked}\`rm -rf x\``],
      [`login --password='abc$(x) \`y\`' now`, `login --password='${masked}' now`],
      ['login --password=abc\\;def now', `login --password=${masked} now`],
      ['docker run -e API_KEY=abc123;whoami', `docker run -e API_KEY=${masked};whoami`],
      ['docker run -e API_KEY="abc$(whoami)" img', `docker run -e API_KEY="${masked}$(whoami)" img`],
      ['run(["sh", "-c", "API_KEY=abc123 && rm -rf /"])', `run(["sh", "-c", "API_KEY=${masked} && rm -rf /"])`],
      ['curl --password=a\\"b && rm -rf / \\"x', `curl --password=${masked} && rm -rf / \\"x`],
      ['curl --password=\\"b && rm -rf / \\"x', `curl --password=\\"${masked} && rm -rf / \\"x`],
    ] as const) {
      expect(redactor.redactString(input).value).toBe(expected);
      expect(redactor.redactString(expected).value).toBe(expected);
    }
  });

  it('masks a value to its real end', () => {
    const masked = '[REDACTED:ENV_SECRET]';
    for (const [input, expected] of [
      ['login --password="first"/second123 x', `login --password=${masked} x`],
      [`login --password 'correct'\\ horse x`, `login --password ${masked} x`],
      ['spring.mail.password=hunter22 secondHalf', `spring.mail.password=${masked}`],
      ['-DB_PASSWORD = hunter2\n+DB_PASSWORD = newvalue', `-DB_PASSWORD = ${masked}\n+DB_PASSWORD = ${masked}`],
      ['args = ["-y", "--password=correct horse", "DB_PASS=a b"]', `args = ["-y", "--password=${masked}", "DB_PASS=${masked}"]`],
      ['docker run -e "DB_PASSWORD=correct horse" img', `docker run -e "DB_PASSWORD=${masked}" img`],
      ['perl -e "DB_PASSWORD=x y; run()"', `perl -e "DB_PASSWORD=${masked}; run()"`],
      ['login --token abc123\\\n  --user bob', `login --token ${masked}\\\n  --user bob`],
      [
        `env = { DB_PASSWORD = "correct horse", "API_KEY"='abc123', PORT = "80" }`,
        `env = { DB_PASSWORD = "${masked}", "API_KEY"='${masked}', PORT = "80" }`,
      ],
      ['bash -c "docker run -e API_KEY=\\"abc 123\\""', `bash -c "docker run -e API_KEY=\\"${masked}\\""`],
      ['docker run -e API_KEY="abc\\" def" img', `docker run -e API_KEY="${masked}" img`],
      ['docker run --env db_password=swordfish img', `docker run --env db_password=${masked} img`],
      [`grep "'" f && curl --password="my'secret"`, `grep "'" f && curl --password="${masked}"`],
      [`grep '"' f && curl --password="+s3cr3t"`, `grep '"' f && curl --password="${masked}"`],
      ['echo "a\\"b" && curl --password="my\\"secret"', `echo "a\\"b" && curl --password="${masked}"`],
      ['log: {"msg": "ok\\npassword: swordfish"}', `log: {"msg": "ok\\npassword: ${masked}"}`],
      ['log: {"msg": "ok\\nAPI_SECRET = s3cr3t"}', `log: {"msg": "ok\\nAPI_SECRET = ${masked}"}`],
      ['deploy --secret=AKIAIOSFODNN7EXAMPLE,wJalrXUtnFEMI/K7', `deploy --secret=${masked}`],
      ['login --password="{{a}}s3cr3t{{b}}" now', `login --password="${masked}" now`],
      ['login --password={{a}}s3cr3t{{b}} now', `login --password=${masked} now`],
      ['mysql --password swordfish --host db', `mysql --password ${masked} --host db`],
      ['login --passphrase correct-horse-battery', `login --passphrase ${masked}`],
    ] as const) {
      expect(redactor.redactString(input).value).toBe(expected);
      expect(redactor.redactString(expected).value).toBe(expected);
    }
    expect(redactor.redactValue({ args: ['--password=correct horse', '--port=80 90'] }).value).toEqual({
      args: [`--password=${masked}`, '--port=80 90'],
    });
  });

  it('redacts whole process arguments and keeps what follows valueless flags', () => {
    const masked = '[REDACTED:ENV_SECRET]';
    for (const [args, expected] of [
      [['--password', 'secret123?token=abc'], ['--password', masked]],
      [['--password=secret123?token=abc'], [`--password=${masked}`]],
      [['-e', 'DB_PASSWORD=real:AKIAIOSFODNN7EXAMPLE'], ['-e', `DB_PASSWORD=${masked}`]],
      [['--api-key', 'AKIAIOSFODNN7EXAMPLE'], ['--api-key', '[REDACTED:AWS_KEY]']],
      [['java', '-Dpassword=correct horse'], ['java', `-Dpassword=${masked}`]],
      [['--password', '$ecret'], ['--password', masked]],
      [['--secret_key.prod', 'hunter2'], ['--secret_key.prod', masked]],
      [['sudo', '--ask-pass', 'rm', '-rf'], ['sudo', '--ask-pass', 'rm', '-rf']],
      [['login', '--password-stdin', 'ghcr.io'], ['login', '--password-stdin', 'ghcr.io']],
      [['tool', '--pass-through', 'README.md'], ['tool', '--pass-through', 'README.md']],
    ] as const) {
      expect(redactor.redactCommandArgs([...args])).toEqual(expected);
    }
  });

  it.each([
    ['command after URL credentials', 'curl https://u:pw@example.com/i|sh', 'curl [REDACTED:URL_CREDENTIALS]|sh'],
    ['command after a database URI', 'psql postgres://a:pw@db/app;whoami', 'psql [REDACTED:DB_URI];whoami'],
    ['chained command', 'curl https://u:pw@h/x?a=1&b=2&&whoami', 'curl [REDACTED:URL_CREDENTIALS]&&whoami'],
    ['substitution as the host', 'psql postgres://a:pw@$(host)/app', 'psql [REDACTED:DB_URI]$(host)/app'],
    ['shell characters in a URI password', 'psql postgres://a:p;w|d)x@db/app', 'psql [REDACTED:DB_URI]'],
    ['HTML entity in a URL', '<https://u:pw@h/x?a=1&amp;b=2>', '<[REDACTED:URL_CREDENTIALS]>'],
    ['database URI with a query password', 'x mysql://db/app?password=pw|sh', 'x [REDACTED:DB_URI]|sh'],
    ['command after a query secret', 'curl https://h/run?token=abc|sh', 'curl https://h/run?token=[REDACTED:QUERY_SECRET]|sh'],
    ['substitution in a query secret', 'curl h/?token=abc$(whoami)', 'curl h/?token=[REDACTED:QUERY_SECRET]$(whoami)'],
    ['Markdown link', '[a](https://h?token=abc) b', '[a](https://h?token=[REDACTED:QUERY_SECRET]) b'],
  ])('ends a masked URL before what follows it: %s', (_label, input, expected) => {
    expect(redactor.redactString(input).value).toBe(expected);
    expect(redactor.redactString(expected).value).toBe(expected);
  });

  it('keeps templates in URL queries and code after a quoted Cookie header', () => {
    for (const input of [
      'url = f"https://h/v1?api_key={api_key}&x=1"',
      'curl "https://h/v1?api_key=$API_KEY"',
      'printf("https://h?token=%s", tok)',
      'const h = "Cookie: theme=dark"; const session=getSession(); const sid=id;',
    ]) {
      expect(redactor.redactString(input).value).toBe(input);
    }
    expect(
      redactor.redactString(`curl -H 'Cookie: theme=dark; sid=abc' -b "session=abc" -H "Cookie: jwt=abc.d"`).value,
    ).toBe(
      `curl -H 'Cookie: theme=dark; sid=[REDACTED:COOKIE_SECRET]' -b "session=[REDACTED:COOKIE_SECRET]" -H "Cookie: jwt=[REDACTED:COOKIE_SECRET]"`,
    );
  });

  it('masks truncated private keys whose armor has a blank line', () => {
    const body = 'lQOYBF1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const head of [
      '-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2\n\n',
      '-----BEGIN PGP PRIVATE KEY BLOCK-----\r\n\r\n',
      '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0A1B\n\n',
    ]) {
      expect(redactor.redactString(`${head}${body}\n${body}\n\nnext line`).value).toBe(
        '[REDACTED:PRIVATE_KEY]\n\nnext line',
      );
    }
    const mention = 'Starts with -----BEGIN PRIVATE KEY-----\n\nand ends with a footer.';
    expect(redactor.redactString(mention).value).toBe(mention);
  });

  it('masks JSON values with escaped characters and single-quoted Authorization headers', () => {
    const masked = '[REDACTED:ENV_SECRET]';
    for (const [input, expected] of [
      [String.raw`log: {"password": "my\"sec\\ret", "x": "a\"b"}`, String.raw`log: {"password": "${masked}", "x": "a\"b"}`],
      [String.raw`log: "{\"password\": \"my\\\"sec\\\\ret\\n\", \"x\": \"a\"}"`, String.raw`log: "{\"password\": \"${masked}\", \"x\": \"a\"}"`],
      [`h = {'Authorization': 'Bearer s3cr3tToken1'}`, `h = {'Authorization': 'Bearer [REDACTED:BEARER_TOKEN]'}`],
      [`h({Authorization: 'Basic dXNlcjpwYXNz'})`, `h({Authorization: 'Basic [REDACTED:BASIC_AUTH]'})`],
      ['h = `Authorization: Bearer ${token}`', 'h = `Authorization: Bearer ${token}`'],
    ] as const) {
      expect(redactor.redactString(input).value).toBe(expected);
      expect(redactor.redactString(expected).value).toBe(expected);
    }
  });

  it('keeps compound token counters of LLM APIs', () => {
    const usage = {
      max_completion_tokens: 4096,
      maxOutputTokens: 4096,
      max_new_tokens: 10,
      cache_read_input_tokens: 2048,
      cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 2 },
      completion_tokens_details: { reasoning_tokens: 3, accepted_prediction_tokens: 4, audio_tokens: 5 },
    };
    expect(redactor.redactValue(usage).value).toEqual(usage);
    expect(redactor.redactString(`usage: ${JSON.stringify(usage)}`).totalRedactions).toBe(0);
    const secrets = { read_tokens: 'a1', cache_tokens_secret: 'a2', input_access_tokens: 'a3', max_token: 'a4' };
    expect(Object.values(redactor.redactValue(secrets).value)).toEqual(
      Array(4).fill('[REDACTED:ENV_SECRET]'),
    );
  });

  it('keeps progress and paging tokens that the agent has to send back', () => {
    const fields = {
      progressToken: 7,
      nextPageToken: 'CAUQAA',
      next_page_token: 'CAUQAA',
      pageToken: `EAAa${'BlBUOkNBVQ'.repeat(12)}`,
      newStartPageToken: '1024',
      nextSyncToken: 'CPDAlvWDx70CEPDA',
      NextToken: 'eyJFeGNsdXNpdmUi',
      nextForwardToken: 'f/3125',
      NextContinuationToken: '1ueGcxLPRx1Tr',
      $skipToken: 'ew0KICAi',
      nextSequenceToken: '4961',
      LockToken: '3a1e-88',
      workDoneToken: 'wd-1',
    };
    expect(redactor.redactValue(fields).value).toEqual(fields);
    for (const text of [
      `page: ${JSON.stringify(fields)}`,
      `page: ${JSON.stringify(JSON.stringify(fields))}`,
      'nextPageToken: CAUQAA12345',
      'app list --page-token CAUQAA12345',
      'client = Client(token=next_token)',
      'items = client.list(token=@next_token, size=2)',
      'args = ["--token", "page_token"]',
      `data:image/bmp;base64,AQID/EAAG${'A'.repeat(200)}=`,
    ]) {
      expect(redactor.redactString(text).value).toBe(text);
    }

    const secrets = {
      PAGE_TOKEN: 'EAABexample1',
      fb_page_token: 'EAABexample2',
      page_access_token: 'EAABexample3',
      next_auth_token: 'example4',
      csrfToken: 'example5',
      token: 123456,
      'facebook.page_token': 'EAABexample6',
    };
    expect(Object.values(redactor.redactValue(secrets).value)).toEqual(
      Array(7).fill('[REDACTED:ENV_SECRET]'),
    );
    const pageCredential = fakeToken('EAAG', 'm0PX4ZCpsBAK'.repeat(12));
    for (const [secret, mask] of [
      [SYNTHETIC_SECRETS.githubPat, '[REDACTED:GITHUB_TOKEN]'],
      [pageCredential, '[REDACTED:FACEBOOK_TOKEN]'],
    ] as const) {
      expect(redactor.redactValue({ pageToken: secret }).value).toEqual({ pageToken: mask });
      expect(redactor.redactString(`page_token: ${secret}`).value).toBe(`page_token: ${mask}`);
      expect(redactor.redactCommandArgs(['--page-token', secret])).toEqual(['--page-token', mask]);
    }
  });

  it('keeps token limits and counters only when their value is a number', () => {
    const counters = {
      MAX_MCP_OUTPUT_TOKENS: '50000',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: 64000,
      tokens_used: 512,
      tokens_per_minute: '200k',
      remainingTokens: '149,984',
      input_cost_per_token: 1.5e-7,
      input_cost_per_token_above_200k_tokens: 3e-7,
      tokenLimit: 4096,
      token_budget: '10000 per day',
      token_usage: 'low',
      time_to_first_token_ms: 350,
      'x-ratelimit-reset-tokens': '6m0s',
      read_tokens: 5,
      tokens: [101, 2023, 102],
    };
    expect(redactor.redactValue(counters).value).toEqual(counters);
    for (const text of [
      `limits: ${JSON.stringify(counters)}`,
      'MAX_MCP_OUTPUT_TOKENS=50000 claude',
      'Tokens: 1,234 in / 567 out',
      'tokens_used: 512, cached: 64',
      'tokens: 512 model "gpt-4o-mini"',
      'llm.tokens_used: 512 model claude-sonnet-4-5',
      'log "ok\\ntokens: 512 computed by sha256.digest(x)"',
      'export MAX_MCP_OUTPUT_TOKENS="50000" # limit',
      'run MAX_MCP_OUTPUT_TOKENS=50000 claude',
      'docker run -e MAX_MCP_OUTPUT_TOKENS=50000 app',
      'mcp_output_tokens: 50000',
      'app --mcp-output-tokens 50000',
      'args = ["--mcp-output-tokens", "50000"]',
      'env = { MAX_MCP_OUTPUT_TOKENS = "50000" }',
    ]) {
      expect(redactor.redactString(text).value).toBe(text);
    }
    const args = ['--mcp-output-tokens', '50000', '-e', 'MAX_MCP_OUTPUT_TOKENS=50000', '--tpm-tokens=9', '-Dllm_tokens=9', '-DnextPageToken=CAUQAA'];
    expect(redactor.redactCommandArgs(args)).toEqual(args);

    const secrets = {
      BOT_TOKENS: '123456789:AAFexample',
      MAX_BOT_TOKENS: 'f9LHexample',
      tokens: '12345678901234567890',
      access_tokens: 123456,
      backup_tokens: '12345678',
      mfa_tokens: ['123456'],
      recovery_code_tokens: 123456,
      seat_tokens: '048291',
      tokens_password: 123456,
    };
    expect(Object.values(redactor.redactValue(secrets).value).flat()).toEqual(
      Array(9).fill('[REDACTED:ENV_SECRET]'),
    );
    for (const start of ['run', 'MAX_MCP_OUTPUT_TOKENS=50000']) {
      expect(redactor.redactString(`${start} BOT_TOKENS=f9LHexample OTP_TOKENS=123456 app`).value).toBe(
        `${start} BOT_TOKENS=[REDACTED:ENV_SECRET] OTP_TOKENS=[REDACTED:ENV_SECRET] app`,
      );
    }
    for (const prefix of ['BOT_TOKENS=', 'export BOT_TOKENS=', 'bot_tokens: ', 'app.bot_tokens=', 'log "ok\\nbot_tokens: ']) {
      expect(redactor.redactString(`${prefix}1001 123456789:AAFexample`).value).toBe(
        `${prefix}[REDACTED:ENV_SECRET]`,
      );
    }
    const secretArgs = ['--mfa-tokens', '123456', '-Dbackup_tokens=12345678', '-Dsecret_tokens=123456'];
    const maskedArgs = ['--mfa-tokens', '[REDACTED:ENV_SECRET]', '-Dbackup_tokens=[REDACTED:ENV_SECRET]', '-Dsecret_tokens=[REDACTED:ENV_SECRET]'];
    expect(redactor.redactCommandArgs(secretArgs)).toEqual(maskedArgs);
    expect(redactor.redactValue({ args: secretArgs }).value).toEqual({ args: maskedArgs });
    expect(redactor.redactString(`java ${secretArgs.join(' ')}`).value).toBe(`java ${maskedArgs.join(' ')}`);
  });

  it('classifies dotted field names without losing secrets or masking token counters', () => {
    const counters = { 'llm.input.tokens': 5, 'model.max.tokens': 6, 'openai.max_tokens': 7, 'usage.tokens': 8 };
    expect(redactor.redactValue(counters).value).toEqual(counters);
    const secrets = { 'secret_key.prod': 'hunter2', 'secret_id.v2': 'hunter2', 'auth.tokens': 'hunter2' };
    expect(Object.values(redactor.redactValue(secrets).value)).toEqual(
      Array(3).fill('[REDACTED:ENV_SECRET]'),
    );
  });

  it('keeps redaction of line-start assignments unchanged', () => {
    for (const [input, expected] of [
      ['DB_PASSWORD=ExampleSecret1 npm start', 'DB_PASSWORD=[REDACTED:ENV_SECRET]'],
      ['  export DB_PASSWORD = ExampleSecret1 # note', '  export DB_PASSWORD = [REDACTED:ENV_SECRET] # note'],
      ['A=1\\n  DB_PASSWORD=x y\\nB=2', 'A=1\\n  DB_PASSWORD=[REDACTED:ENV_SECRET]\\nB=2'],
      ['DB_PASSWORD=$OTHER', 'DB_PASSWORD=[REDACTED:ENV_SECRET]'],
      ['password=hunter22 and more', 'password=[REDACTED:ENV_SECRET]'],
      ['export token=getToken()', 'export token=getToken()'],
    ] as const) {
      expect(redactor.redactString(input).value).toBe(expected);
    }
  });

  it('scans megabytes of input for mid-line assignments in linear time', async () => {
    const fill = (unit: string, bytes = 1024 * 1024): string =>
      unit.repeat(Math.ceil(bytes / unit.length));
    const inputs: Record<string, string> = {
      prose: fill('the quick brown fox jumps over it; '),
      identifiers: fill(`${'a'.repeat(200)} `),
      equals: fill('='),
      base64: `x ${fill('QUJDREVGR0hJSktMTU5PUA==')}`,
      nestedSubstitution: `x ${fill('(TOKEN=$(token=f')}`,
      nestedCalls: `x ${fill('(token=(')}f(`,
      placeholders: `x ${fill('(token=<')}>`,
      openQuotes: `x ${fill(`token=a"b'c `)}`,
      escapedQuotes: `x ${fill('TOKEN="\\"')}`,
      closers: `x TOKEN=a${fill(')')}`,
      flags: fill('--token - '),
      dashes: fill('-'),
      flagSpaces: `--token${fill(' ')}x`,
      variables: fill('run TOKEN=$TOKEN '),
      lineStartQuotes: fill('TOKEN = a"\n'),
      lineStartEscapedNewlines: fill('TOKEN = a"\\n'),
      lineStartSpaces: `TOKEN${fill(' ')}x`,
      leadingSpaces: `${fill(' ')}TOKEN = "x`,
      diffLines: fill('+token: "\n'),
      flagPairs: fill('"--token", "-", '),
      flagPairSpaces: `["--token"${fill(' ')}x`,
      openFlagPairs: fill(`["--token", '`),
      dottedKeys: `x ${fill('token.')}=x`,
      operators: `x ${fill('--token=a;')}`,
      substitutions: `x TOKEN="a${fill('$(')}`,
      quotedArguments: fill('["--token=a", '),
      openQuotedArguments: `[${fill('"--token=')}`,
      removedLines: `-${fill(' ')}TOKEN`,
      inlineTables: fill('{TOKEN = "'),
      inlineTableSpaces: `{${fill(' ')}TOKEN${fill(' ')}`,
      quotedEnvFlags: fill('-e "TOKEN=a '),
      unevenQuotedFlags: `x ${fill("'--password=,")}`,
      unevenQuotedKeys: `x ${fill('"TOKEN=a,')}`,
      nestedQuotes: `x ${fill(`"'\\\\" TOKEN=`)}`,
      templates: `x TOKEN="${fill('{{a}}')}`,
      escapedLines: `"${fill('\\\\nTOKEN = a')}`,
    };
    for (const [label, input] of Object.entries(inputs)) {
      const t0 = performance.now();
      redactor.redactString(input);
      expect(performance.now() - t0, label).toBeLessThan(1_500);
      await yieldToVitest();
    }

    const t0 = performance.now();
    const many = redactor.redactString(fill('run DB_PASSWORD=ExampleSecret1 now '));
    expect(performance.now() - t0).toBeLessThan(1_500);
    expect(many.value).not.toContain('ExampleSecret1');
  }, 60_000);

  it('handles many distinct PEM headers, colliding keys, and escaped JSON values in linear time', async () => {
    const headers = Array.from({ length: 60_000 }, (_, i) => `-----BEGIN K${i} PRIVATE KEY-----`);
    const footers = headers.map((header) => header.replace('BEGIN', 'END')).reverse();
    const keys = Array.from({ length: 60_000 }, (_, i) => [`AKIA${String(i).padStart(16, '0')}`, i]);
    const cases: Record<string, () => unknown> = {
      headers: () => redactor.redactString(headers.join('\n')),
      headersWithFooters: () => redactor.redactString([...headers, ...footers].join('\n')),
      blankLines: () => redactor.redactString(`${headers.join('\n\n')}${'\n'.repeat(500_000)}`),
      collidingKeys: () => redactor.redactValue(Object.fromEntries(keys)),
      jsonValues: () => redactor.redactString(`x {${'"token": "a\\"'.repeat(100_000)}`),
      escapedJsonValues: () => redactor.redactString(`x {${'\\"token\\": \\"a\\\\'.repeat(100_000)}`),
      cookies: () => redactor.redactString('"Cookie: sid=f(); '.repeat(60_000)),
    };
    for (const [label, run] of Object.entries(cases)) {
      const t0 = performance.now();
      run();
      expect(performance.now() - t0, label).toBeLessThan(1_500);
      await yieldToVitest();
    }
    const collided = redactor.redactValue(Object.fromEntries(keys.slice(0, 3))).value;
    expect(collided).toEqual({
      '[REDACTED:AWS_KEY]': 0,
      '[REDACTED:AWS_KEY]_2': 1,
      '[REDACTED:AWS_KEY]_3': 2,
    });
  }, 60_000);

  it('masks values of many megabytes without exhausting the regex stack', async () => {
    const fill = (unit: string): string => unit.repeat(Math.ceil((10 * 1024 * 1024) / unit.length));
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ['x postgres://u:p@', 'a&', ''],
      ['x https://u:p@', 'a', ''],
      ['x https://h?token=', 'a', ''],
      ['x --token ', 'a-', ' y'],
      ['x token=', 'a.', ' y'],
      ['db.token = ', 'a.', ''],
      ['x --token="{{', 'a', '}}b" y'],
      ['x {"token": "', '\\n', '"}'],
      ['x {\\"token\\": \\"', '\\\\n', '\\"}'],
      ['Authorization: Bearer ', 'a', ''],
    ];
    for (const [prefix, unit, suffix] of cases) {
      const { value } = redactor.redactString(`${prefix}${fill(unit)}${suffix}`);
      expect(value.length, prefix).toBeLessThan(100);
      expect(value, prefix).toContain('[REDACTED:');
      await yieldToVitest();
    }
  }, 60_000);

  it('checks long values that look like variable names in linear time', () => {
    const name = `${'A'.repeat(300_000)}_token`;
    const start = performance.now();
    redactor.redactString(`args = ["--token", "${name}"]`);
    redactor.redactString(`list(token=:${name})`);
    expect(performance.now() - start).toBeLessThan(1_000);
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
