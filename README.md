# `ctx-visor`

**Local context firewall, secret shield, and `o200k_base` token profiler for MCP servers.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >=22.5.0](https://img.shields.io/badge/node-%3E%3D22.5.0-brightgreen.svg)](https://nodejs.org)

`ctx-visor` sits transparently between AI coding agents (**OpenAI Codex CLI**, **Claude Code**, **Cursor**, **Claude Desktop**) and upstream Model Context Protocol (`stdio`) servers. Everything runs locally on your machine—zero cloud accounts, zero telemetry egress, zero native C++ build dependencies.

## Why `ctx-visor`?

- **Cut hidden MCP schema bloat (`Token X-Ray`):** Measure exact OpenAI `o200k_base` token cost for every `tools/list` schema and `tools/call` payload, and mute unused tools in one click—pushing live `notifications/tools/list_changed` updates directly to active sessions.
- **Stop credential leaks before they hit the LLM (`Secret Shield`):** Masks OpenAI, Anthropic, GitHub, AWS, Slack, Stripe, JWT, PEM private keys, `.env`/YAML secrets, and database URIs in stream before responses reach the agent or touch local SQLite telemetry.
- **Guard destructive tool calls (`Policy Gate` + 35s Approval Queue):** Enforce local `allow | ask | deny` policies in `~/.ctx-visor/policies.json` against destructive SQL, dangerous shell mutations, and out-of-workspace reads.
- **Patch agent configs safely (`init` / `restore`):** Auto-discover and wrap OpenAI Codex (`TOML`) and Claude/Cursor (`JSON`/`JSONC`) MCP entries while preserving comments, formatting, and `env` blocks—backed by atomic `0600` SHA-256 snapshots for exact byte-for-byte rollback.
- **Clean up orphaned MCP processes (`Process Tree Reaper`):** Supervises wrapped child process trees on macOS, Linux, and Windows so disconnected agent sessions do not leave zombie MCP servers behind.

## Quickstart

Requires **Node.js `>= 22.5.0`** (uses built-in `node:sqlite`).

### 1. Try Web Studio immediately (zero config)

```bash
npx ctx-visor ui --demo
```

Launches the local Web Studio (light or dark, following your system theme) with simulated GitHub, Postgres, and Supabase MCP traffic in an isolated temporary directory—nothing in your home directory is modified.

### 2. Discover and wrap your local MCP servers

Preview changes first without writing any files:

```bash
npx ctx-visor init --dry-run
```

Apply with interactive confirmation and automatic SHA-256 backup:

```bash
npx ctx-visor init
```

Open Web Studio at `http://127.0.0.1:4820`:

```bash
npx ctx-visor ui
```

### 3. Roll back anytime (byte-for-byte)

```bash
npx ctx-visor restore --list
npx ctx-visor restore          # restores the latest snapshot
npx ctx-visor restore --all    # unwinds multiple sequential init runs
```

Manual edits made after `ctx-visor init` are protected by SHA-256 drift detection unless `--force` is explicitly passed.

## Architecture

```text
AI Coding Agent (Codex CLI / Claude Code / Cursor / Claude Desktop)
        │  newline-delimited JSON-RPC over stdio
        ▼
┌──────────────────────────────────────────────────────────┐
│  ctx-visor wrap (<50ms cold start, zero sqlite/tokenizer)│
│   • Secret Shield (in-stream redaction)                  │
│   • Policy Gate (allow / ask / deny, fail-closed)        │
│   • Dynamic tools/list filter + list_changed push        │
│   • Process Tree Reaper                                  │
└──────────┬───────────────────────────────┬───────────────┘
           │ stdio                         │ loopback WS (fail-open)
           ▼                               ▼
  Upstream MCP Server           Local Daemon (127.0.0.1:4820)
                                 • node:sqlite WAL ring buffer
                                 • o200k_base token profiler
                                 • 35s Human-in-the-Loop approvals
                                 • Light/dark Web Studio UI
```

If the local daemon is stopped or restarting, `ctx-visor wrap` never drops the agent's MCP connection—it continues enforcing `policies.json` and redacting secrets locally while reconnecting in the background.

## CLI Commands

| Command | Description |
| --- | --- |
| `ctx-visor init [options]` | Discover and wrap local `stdio` MCP server entries (`--dry-run`, `--yes`, `--agent <name>`, `--server <name>`). |
| `ctx-visor restore [options]` | Restore original agent configs from SHA-256 backups (`--list`, `--backup <id>`, `--all`, `--dry-run`, `--force`). |
| `ctx-visor wrap [--server <name>] -- <cmd...>` | Run the fast `stdio` JSON-RPC firewall proxy directly around any MCP server command. |
| `ctx-visor ui [--demo] [--no-open] [--port <port>]` | Start the local daemon and open Web Studio (`--demo` runs isolated simulated traffic). |
| `ctx-visor status [--json]` | Print daemon state, shim health, wrapped config counts, and live `o200k_base` token savings. |
| `ctx-visor doctor [--json]` | Verify Node.js compatibility, `~/.ctx-visor` permissions, `policies.json` integrity, local shim, daemon health, and wrapped configs. |

### Supported Agent Configs

| Agent | Scope | Config Path | Format |
| --- | --- | --- | --- |
| **OpenAI Codex** | Global | `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`) | TOML (comment-preserving) |
| **OpenAI Codex** | Project | `./.codex/config.toml` | TOML (comment-preserving) |
| **Claude Code** | Global | `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`) | JSON / JSONC |
| **Claude Code** | Project | `./.mcp.json` | JSON / JSONC |
| **Cursor** | Global | `~/.cursor/mcp.json` | JSON / JSONC |
| **Cursor** | Project | `./.cursor/mcp.json` | JSON / JSONC |
| **Claude Desktop** | Global | OS application config (`claude_desktop_config.json`) | JSON / JSONC |

> [!NOTE]
> Remote HTTP/SSE MCP server entries (`url` without `command`) are detected and skipped automatically without modification.

### Manual Wrapping Example

You can also wrap a single server manually in `~/.codex/config.toml`:

```toml
[mcp_servers.github]
command = "npx"
args = ["-y", "ctx-visor", "wrap", "--server", "github", "--", "npx", "-y", "@modelcontextprotocol/server-github"]
```

For faster cold starts (`<50ms` per server), `ctx-visor init` installs a lightweight local shim at `~/.ctx-visor/bin/ctx-visor` on macOS/Linux (and uses direct `node.exe` + `dist/bin.js` invocation on Windows) instead of nested `npx`.

## Policy Configuration (`~/.ctx-visor/policies.json`)

You can toggle tools live in Web Studio or edit `~/.ctx-visor/policies.json` directly:

```json
{
  "version": 1,
  "disabledTools": {
    "github": ["create_or_update_file", "delete_branch"]
  },
  "rules": [
    {
      "id": "confirm-sql-writes",
      "server": "postgres",
      "tool": "query",
      "argumentPattern": "\\b(DROP|TRUNCATE|DELETE|ALTER)\\b",
      "action": "ask",
      "reason": "Require confirmation for destructive SQL statements."
    },
    {
      "id": "block-prod-env",
      "server": "*",
      "tool": "*read*",
      "argumentPattern": "\\.env\\.production",
      "action": "deny",
      "reason": "Prevent reading production secret files."
    }
  ],
  "customRedactionPatterns": [
    {
      "id": "internal-token",
      "label": "INTERNAL_TOKEN",
      "pattern": "acme_live_[A-Za-z0-9]{24,}"
    }
  ],
  "approvalTimeoutMs": 35000
}
```

## Security Model

- Loopback-only HTTP/WebSocket daemon (`127.0.0.1:4820`) with `Host` DNS-rebinding checks, `Origin` validation, single-use UI bootstrap codes, and `0600` session tokens.
- Zero plaintext secret storage: payloads are scrubbed before leaving `wrap` and scrubbed again before SQLite insertion.
- Full threat model and vulnerability reporting details are documented in [SECURITY.md](./SECURITY.md).

## Development

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

See [CONTRIBUTING.md](./CONTRIBUTING.md), [ROADMAP.md](./ROADMAP.md), [SPEC.md](./SPEC.md), and [AGENTS.md](./AGENTS.md) for architecture details and contributor guidelines.

## License

[MIT](./LICENSE) © hex-wave-ai
