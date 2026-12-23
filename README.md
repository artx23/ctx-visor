# `ctx-visor`

See what your AI coding agents spend tokens on, and check what their MCP servers send and do.

`ctx-visor` runs on your machine between a coding agent (Codex CLI, Claude Code, Cursor, Claude Desktop) and its local MCP servers. A web page on `127.0.0.1` shows the results.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >=22.5.0](https://img.shields.io/badge/node-%3E%3D22.5.0-brightgreen.svg)](https://nodejs.org)

![Usage tab: two warnings, a chart of the last seven days and the share of each subscription](./docs/images/usage.png)

*All screenshots show the built-in demo data.*

## Try it

You need Node.js 22.5 or newer.

```bash
npx ctx-visor ui --demo
```

This opens the web page with simulated traffic. It uses a temporary directory and does not touch your agent configs.

## What it shows

### Context: what your MCP tools cost

Tool definitions take up context before you type anything. This tab counts their tokens per server and per tool. You can turn off tools you do not use, and running sessions get the new tool list without a restart if the agent supports `tools/list_changed`.

![Context tab: a chart of tool definition tokens for four MCP servers, each with an on/off switch](./docs/images/context.png)

### Sessions and Usage: where the tokens went

These tabs read the session logs that Claude Code, Claude Desktop, Codex and Antigravity already keep on your disk. **Reading is off until you turn it on.** See [What it reads and stores](#what-it-reads-and-stores).

- **One session:** new context, output and cached history, which models were called, how often, at which reasoning effort, and how much of it was subagents.
- **The last seven days:** the share of each subscription by day, and of each model for the week.
- **Codex plan limits**, as Codex last reported them. There are none for Claude and Antigravity.
- **Warnings** when a Codex limit is at least 60% used and ahead of time, when one session took 30% or more of the week's cost, or when a subscription costs three times its daily average today.

Cost is an estimate from public API prices. It is not your bill and not your subscription quota. Models without a known price are left out of it. Only sessions on this computer are counted, not chats on the web or in the Claude Desktop chat tab.

![A session: token breakdown by type, and a table of models with calls, reasoning effort and cost share](./docs/images/session.png)

### Protection: what was hidden or stopped

- **Secrets in MCP results are masked** before the agent sees them: common provider keys, JWTs, private keys, database URLs, values of keys such as `PASSWORD` or `API_KEY` in `.env` and YAML text, and your own patterns.
- **Risky tool calls wait for you.** `DROP TABLE`, `rm -rf`, credential folders such as `~/.ssh`, and path arguments outside the workspace need your approval. Requests appear only on the web page, so keep it open. After 35 seconds without an answer the call is blocked.
- **Your own rules** can allow, ask or deny by server, tool and arguments.

![Approval dialog for a DROP TABLE statement, with the database URL masked](./docs/images/approval.png)

## Set it up

Install it globally. Your agent configs will depend on the installed files, and files that `npx` downloads can disappear when its cache is cleared.

```bash
npm install -g ctx-visor
```

Preview the changes. This writes nothing:

```bash
ctx-visor init --dry-run
```

Wrap your MCP servers. It asks before writing and saves a backup of each config:

```bash
ctx-visor init
```

Restart your agent, then open the web page:

```bash
ctx-visor ui
```

The command signs you in, so use it instead of a bookmark.

To put your agent configs back, run this before you uninstall the package or delete `~/.ctx-visor`:

```bash
ctx-visor restore --all
```

A config that did not change since `init` is restored byte for byte. In a config that did change, `restore` only removes the wrapper from your servers and keeps everything else. This is common, because some agents keep other data in the same file: Claude Code does this in `~/.claude.json`.

If a changed config is no longer valid, `restore` says why and stops. Fix it and run the command again. You can also pass `--force`: it replaces such a config with its backup, so everything written there since `init` is lost. It also creates deleted configs again.

## Limits

Please read these before you rely on it:

- **It can only filter MCP traffic of wrapped `stdio` servers.** The built-in tools of an agent, such as its own shell or file editing, do not go through it. Remote HTTP/SSE servers are skipped.
- **It is not a sandbox.** An MCP server still runs with your user permissions. An agent with its own shell can also edit `policies.json` or approve its own calls through the local API.
- **Secret masking works by patterns.** It can miss a secret in an unknown format. Only results and error output are masked for the agent; the arguments it sends to a server are passed on unchanged.
- **Masked text can end up in your files.** If an agent reads a file through MCP and writes it back, the real secret is replaced with `[REDACTED:…]`.
- **Tool calls are allowed by default.** The built-in checks look for known risky patterns and do not understand intent. For example, a project `.env` can be read (its secrets are masked), and a path inside a shell command is not compared with the workspace.
- **MCP token counts use `o200k_base`.** Models with another tokenizer will differ. Agents that load tool definitions on demand send fewer tokens than the Context tab shows.
- **Session logs are not a public format.** An update of an agent can change them and break the numbers until `ctx-visor` catches up.

## What it reads and stores

`ctx-visor` itself sends nothing anywhere: there is no account, no analytics and no update check. The web page and its API listen on `127.0.0.1` only.

**MCP traffic of wrapped servers** is saved to `~/.ctx-visor/state.db` after masking. The oldest events are deleted above 10,000 events or about 50 MB.

**Config backups** are saved to `~/.ctx-visor/backups` when you run `init`. They are full, unmasked copies, so they contain any API keys from your configs. They are not deleted automatically.

**Session logs** are read only after you connect them on the Sessions tab or under *Diagnostics*. The choice is remembered until you disconnect.

| Agent | Read from |
| --- | --- |
| Claude Code | `~/.claude/projects` |
| Claude Desktop | session lists and `config.json` (for the active account ID) in the app's data folder |
| Codex | `~/.codex/sessions`, `~/.codex/session_index.jsonl` |
| Antigravity | `~/.gemini/antigravity/brain` |

These files contain your full conversations, so `ctx-visor` has to go through them to count tokens. It keeps session and task titles (often the first 120 characters of a prompt), project paths, account IDs, times, model names, reasoning effort, token counts, plan limits, tool names and up to 76 characters from the arguments of each tool call. Secrets are masked in this text too. All of it stays in memory and is never written to disk. The log files are never changed.

To turn reading off, open *Diagnostics* and press *Disconnect*. You can also switch off Claude (Code and Desktop together), Codex or Antigravity there.

More details are in [SECURITY.md](./SECURITY.md).

## Commands

| Command | Description |
| --- | --- |
| `ctx-visor init` | Find and wrap local `stdio` MCP servers (`--dry-run`, `--yes`, `--agent <name>`, `--server <name>`). |
| `ctx-visor restore` | Unwrap your servers and put the original configs back (`--list`, `--backup <id>`, `--all`, `--dry-run`, `--force`). |
| `ctx-visor ui` | Open the web page (`--demo`, `--no-open`, `--port <port>`). |
| `ctx-visor status` | Show the daemon state, wrapped configs and saved tokens (`--json`). |
| `ctx-visor doctor` | Check Node.js, permissions, policies, the daemon and wrapped configs (`--json`). |
| `ctx-visor wrap [--server <name>] -- <cmd...>` | Run one MCP server through the proxy. `init` sets this up for you. |

### Supported configs

| Agent | Global | Project |
| --- | --- | --- |
| Codex | `~/.codex/config.toml` | `./.codex/config.toml` |
| Claude Code | `~/.claude.json` | `./.mcp.json` |
| Cursor | `~/.cursor/mcp.json` | `./.cursor/mcp.json` |
| Claude Desktop | `claude_desktop_config.json` in the app's data folder | |

Only `command` and `args` of a server change. The rest of the file, with its comments and `env` blocks, stays as it was. In the Codex config, each server needs its own `[mcp_servers.<name>]` table; inline tables are skipped. `CODEX_HOME` and `CLAUDE_CONFIG_DIR` are respected.

### Wrapping one server by hand

For example in `~/.codex/config.toml`:

```toml
[mcp_servers.github]
command = "npx"
args = ["-y", "ctx-visor", "wrap", "--server", "github", "--", "npx", "-y", "@modelcontextprotocol/server-github"]
```

`init` does not use `npx` for this. On macOS and Linux it points to a small script in `~/.ctx-visor/bin`, on Windows to `node.exe` and the installed files. If you move Node.js or the package later, run `ctx-visor restore --all` and `ctx-visor init` again.

## Rules

Turn tools off on the Context tab, or edit `~/.ctx-visor/policies.json`:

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

Access to the `~/.ctx-visor` folder is always blocked, and no rule can allow it. Disabled tools are blocked next. Then the first matching rule decides, and an `allow` rule also skips the built-in checks. If no rule matches, the built-in checks run, and everything else is allowed.

A blocked tool call returns a normal MCP result with `isError: true`, so the agent can read the reason and continue.

## How it works

```text
Coding agent
     │  JSON-RPC over stdio
     ▼
ctx-visor wrap ── masks secrets, applies rules, filters the tool list
     │                    │
     │ stdio              │ local WebSocket
     ▼                    ▼
MCP server          ctx-visor daemon (127.0.0.1:4820)
                    counts tokens, stores events, serves the web page
```

There is one `wrap` process per MCP server and one daemon for all of them. `wrap` starts the daemon when needed. If it cannot reach the daemon, it keeps masking secrets and applying rules, and refuses calls that need your approval. If port 4820 is taken, the daemon uses another free port.

On an M2 Pro with Node.js 26, the wrapper added about 37 ms to the first response of an MCP server (62 ms instead of 25 ms, median of 25 runs).

When an agent disconnects, `wrap` stops the MCP server. On macOS and Linux it also stops the processes the server started. On Windows, some of them can stay if the server exits by itself first.

## Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

The tests run on macOS, Linux and Windows. See [CONTRIBUTING.md](./CONTRIBUTING.md) and [ROADMAP.md](./ROADMAP.md). The original design document, [SPEC.md](./SPEC.md), is in Ukrainian.

## License

[MIT](./LICENSE) © hex-wave-ai
