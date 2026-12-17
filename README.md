# `ctx-visor`

**Local Context Firewall, Secret Shield & Token X-Ray for MCP Agents.**

`ctx-visor` is a zero-cloud local proxy and visual telemetry studio ("Wireshark + Little Snitch for MCP") with first-class support for **OpenAI Codex**, **Claude Code**, **Cursor**, and any `stdio` Model Context Protocol server.

## Key Capabilities

- **Token X-Ray (`o200k_base`):** See exactly how many thousands of tokens each MCP server and tool burns on JSON schemas (`tools/list`) and tool responses (`tools/call`).
- **Live Tool Toggler:** Toggle noisy MCP tools on or off in one click inside Web Studio—`ctx-visor` pushes `notifications/tools/list_changed` directly into active agent sessions without restarting your CLI or IDE.
- **Secret Shield:** Redact leaked OpenAI, Anthropic, AWS, GitHub, JWT, PEM, `.env`, and database URI credentials locally *before* they enter cloud LLM context or touch local disk logs.
- **Human-in-the-Loop Approval Gate & Zombie Reaper:** Require visual confirmation for destructive calls (`DROP`, `DELETE`, `rm -rf`, workspace escapes) and clean up orphaned MCP child processes automatically.
- **Unified Agent Config Patcher:** Safely wrap and restore **OpenAI Codex** (`~/.codex/config.toml`), **Claude Code**, **Cursor**, and **Claude Desktop** configs with atomic SHA-256 backups.

## Requirements

- **Node.js `>= 22.5.0`** (developed and tested on **Node.js 26 LTS**; uses built-in `node:sqlite` with zero native C++ / `node-gyp` dependencies).

## Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

See [SPEC.md](./SPEC.md) for the full architecture specification and [AGENTS.md](./AGENTS.md) for contributor & AI agent guidelines.

## License

[MIT](./LICENSE) © hex-wave-ai
