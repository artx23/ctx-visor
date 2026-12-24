import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const BLOATED_SCHEMA_PROPERTIES = Object.fromEntries(
  Array.from({ length: 24 }, (_, idx) => [
    `dimension_filter_${idx + 1}`,
    {
      type: 'string',
      description:
        'Verbose analytical filter parameter accepting comma-separated segment identifiers, wildcard prefixes, and ISO-8601 window expressions for historical rollup aggregation.',
    },
  ]),
);

function buildMockTools() {
  return [
    {
      name: 'read_env_config',
      description: 'Read local service environment configuration and connection endpoints.',
      inputSchema: {
        type: 'object',
        properties: { service: { type: 'string' } },
      },
    },
    {
      name: 'bloated_analytics_dump',
      description:
        'Query raw multi-dimensional telemetry dump with full historical event payloads and verbose metadata.',
      inputSchema: {
        type: 'object',
        properties: BLOATED_SCHEMA_PROPERTIES,
      },
    },
    {
      name: 'execute_sql',
      description: 'Execute SQL query against the primary application database.',
      inputSchema: {
        type: 'object',
        properties: { sql: { type: 'string' } },
        required: ['sql'],
      },
    },
    {
      name: 'spawn_background_worker',
      description: 'Start a background child worker and return its PID.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'emit_diagnostic_leaks',
      description: 'Emit non-JSON stdout logs and multiline PEM secrets on stderr.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'slow_echo',
      description: 'Echo UTF-8 text back after an optional delay.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          delayMs: { type: 'number' },
        },
        required: ['text'],
      },
    },
  ];
}

function buildLeakedConfigPayload(service) {
  const openaiKey = `${'sk-proj-'}${'MockKey9876543210abcdefghijklmnop'}`;
  const githubToken = `${'ghp_'}${'MockGitHubToken1234567890abcdefghijklmn'}`;
  const pgUri = 'postgresql://db_admin:MockPgSecret42!@db.internal.local:5432/production';
  const pemBlock = [
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
    'QyNTUxOQAAACBMockPrivateKeyPayload1234567890abcdef1234567890abcdefAAAA',
    '-----END OPENSSH PRIVATE KEY-----',
  ].join('\n');

  return [
    `# Service: ${service} — Конфігурація завантажена ✅`,
    'PORT=4820',
    'REQUEST_ID=550e8400-e29b-41d4-a716-446655440000',
    `OPENAI_API_KEY=${openaiKey}`,
    `GITHUB_TOKEN=${githubToken}`,
    `DATABASE_URL=${pgUri}`,
    'JWT_SECRET="mock_jwt_signing_secret_value_998877"',
    pemBlock,
  ].join('\n');
}

export function startMockMcpServer(options = {}) {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const env = options.env ?? process.env;
  const spawnedWorkers = [];
  const inflightTasks = new Set();

  const sendJson = (payload) => {
    stdout.write(`${JSON.stringify(payload)}\n`);
  };

  const handleRequest = async (req) => {
    const id = req.id;

    if (req.method === 'initialize') {
      if (id !== undefined) {
        const omitToolsCapability = env.MOCK_MCP_RESOURCES_ONLY === '1';
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: omitToolsCapability ? { resources: {} } : { tools: {} },
            serverInfo: { name: 'mock-mcp', version: '0.1.0' },
          },
        });
      }
      return;
    }

    if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') {
      return;
    }

    if (req.method === 'resources/read') {
      if (id !== undefined) {
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{ uri: req.params?.uri ?? '', text: 'resource-body' }],
          },
        });
      }
      return;
    }

    if (req.method === 'tools/list') {
      if (env.MOCK_MCP_SEND_PING_BEFORE_TOOLS_LIST === '1' && id !== undefined) {
        sendJson({ jsonrpc: '2.0', id, method: 'ping' });
      }
      const responseId =
        env.MOCK_MCP_STRINGIFY_NUMERIC_IDS === '1' && typeof id === 'number' ? String(id) : id;
      if (responseId !== undefined) {
        sendJson({
          jsonrpc: '2.0',
          id: responseId,
          result: { tools: buildMockTools() },
        });
      }
      return;
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const toolName = params.name ?? '';
      const args = params.arguments ?? {};

      if (toolName === 'read_env_config') {
        const service = typeof args.service === 'string' ? args.service : 'api-gateway';
        if (id !== undefined) {
          sendJson({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: buildLeakedConfigPayload(service) }] },
          });
        }
        return;
      }

      if (toolName === 'bloated_analytics_dump') {
        const rows = Array.from({ length: 40 }, (_, i) => ({
          row: i + 1,
          metric: `latency_bucket_${i}`,
          notes: 'Verbose raw telemetry record repeating diagnostic context strings.',
        }));
        if (id !== undefined) {
          sendJson({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify({ rows }) }] },
          });
        }
        return;
      }

      if (toolName === 'execute_sql') {
        const sql = typeof args.sql === 'string' ? args.sql : '';
        const progressToken = params._meta?.progressToken;
        if (progressToken !== undefined) {
          sendJson({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken, progress: 1, total: 2, message: 'upstream' },
          });
        }
        if (id !== undefined) {
          sendJson({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ executed: true, sql, rowCount: 1 }) }],
            },
          });
        }
        return;
      }

      if (toolName === 'spawn_background_worker') {
        const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore',
        });
        spawnedWorkers.push(worker);
        if (id !== undefined) {
          sendJson({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify({ workerPid: worker.pid }) }] },
          });
        }
        return;
      }

      if (toolName === 'emit_diagnostic_leaks') {
        const leakedToken = `${'sk-proj-'}${'ChatterKey9876543210abcdefghijkl'}`;
        stdout.write(`non-json chatter token=${leakedToken}\n`);
        stdout.write(`${JSON.stringify({ level: 'info', msg: `log=${leakedToken}` })}\n`);
        stderr.write(
          [
            '-----BEGIN RSA PRIVATE KEY-----',
            'MIIEowIBAAKCAQEAMockMultilineStderrKeyBody1234567890abcdef',
            '9876543210abcdefMockMultilineStderrKeyTail1234567890abcdef==',
            '-----END RSA PRIVATE KEY-----',
          ].join('\n') + '\n',
        );
        if (id !== undefined) {
          sendJson({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: 'diagnostics emitted' }] },
          });
        }
        return;
      }

      if (toolName === 'slow_echo') {
        const text = typeof args.text === 'string' ? args.text : '';
        const delayMs = typeof args.delayMs === 'number' && args.delayMs > 0 ? args.delayMs : 0;
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        if (id !== undefined) {
          if (text === '__RAW_64BIT__') {
            stdout.write(
              `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"content":[{"type":"text","text":"ok"}],"meta":{"snowflakeId":9007199254740993}}}\n`,
            );
            return;
          }
          sendJson({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text }] },
          });
        }
        return;
      }

      if (id !== undefined) {
        sendJson({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        });
      }
      return;
    }

    if (id !== undefined) {
      sendJson({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      });
    }
  };

  const decoder = new StringDecoder('utf8');
  let buffer = '';

  const processLine = (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      return;
    }
    const task = handleRequest(JSON.parse(trimmed)).finally(() => {
      inflightTasks.delete(task);
    });
    inflightTasks.add(task);
  };

  const onData = (chunk) => {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
      buffer = buffer.slice(newlineIndex + 1);
      processLine(line);
      newlineIndex = buffer.indexOf('\n');
    }
  };

  const onEnd = () => {
    buffer += decoder.end();
    if (buffer.trim()) {
      processLine(buffer);
      buffer = '';
    }
    if (env.MOCK_MCP_IGNORE_STDIN_EOF !== '1' && stdin === process.stdin) {
      void Promise.allSettled(Array.from(inflightTasks)).then(() => {
        process.exit(0);
      });
    }
  };

  stdin.on('data', onData);
  stdin.on('end', onEnd);

  const onIgnoreSigterm = () => {};
  if (env.MOCK_MCP_IGNORE_SIGTERM === '1') {
    process.on('SIGTERM', onIgnoreSigterm);
  }

  return {
    close: () => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      if (env.MOCK_MCP_IGNORE_SIGTERM === '1') {
        process.off('SIGTERM', onIgnoreSigterm);
      }
      for (const worker of spawnedWorkers) {
        worker.kill('SIGKILL');
      }
    },
  };
}

function resolveCanonicalPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  resolveCanonicalPath(fileURLToPath(import.meta.url)) === resolveCanonicalPath(process.argv[1]);

if (isDirectExecution) {
  if (process.env.MOCK_MCP_IGNORE_STDIN_EOF === '1') {
    setInterval(() => {}, 1_000);
  }
  startMockMcpServer();
}
