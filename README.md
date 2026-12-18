# `ctx-visor`

**Local context firewall, secret redactor, and token profiler for MCP servers.**

> [!NOTE]
> **Status (`v0.1.0-dev`):** The `stdio` JSON-RPC firewall proxy (`ctx-visor wrap`), `Secret Shield`, `Policy Gate`, and `Zombie Reaper` are implemented. The local `node:sqlite` telemetry daemon, Web Studio UI, and automated agent config patchers are in progress.

`ctx-visor` sits transparently between AI coding agents (**OpenAI Codex**, **Claude Code**, **Cursor**) and upstream Model Context Protocol `stdio` servers without sending telemetry off your machine.

## Capabilities

- **Secret Shield:** Redacts leaked OpenAI, Anthropic, AWS, GitHub, JWT, PEM, `.env`, YAML, and database URI credentials in stream before they enter LLM context or touch local disk logs.
- **Fail-Closed Policy Gate & Approval Flow:** Evaluates `tools/call` and `resources/read` requests against local `allow | ask | deny` policies, catching destructive SQL, shell mutations, and workspace path escapes.
- **Process Tree Reaper:** Supervises wrapped MCP server process groups across POSIX and Windows so orphaned child processes do not accumulate after agent disconnects.
- **Token X-Ray (`o200k_base`) *(in progress)*:** Profiles per-server and per-tool token footprint across `tools/list` schemas and `tools/call` payloads, with live tool toggling via `notifications/tools/list_changed`.
- **Safe Agent Config Patching *(in progress)*:** Wraps and restores `~/.codex/config.toml`, Claude Code, Cursor, and Claude Desktop MCP entries backed by SHA-256 snapshots.

## Requirements

- **Node.js `>= 22.5.0`** (developed on **Node.js 26 LTS**; relies on built-in `node:sqlite` with zero native C++ addons).

## Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

See [SPEC.md](./SPEC.md) for the architecture specification and [AGENTS.md](./AGENTS.md) for contributor guidelines.

## License

[MIT](./LICENSE) © hex-wave-ai
