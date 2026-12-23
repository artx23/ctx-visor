# Security Policy

`ctx-visor` enforces a local boundary between AI coding agents (cloud LLM context and automated MCP tool calls) and upstream Model Context Protocol (`stdio`) servers.

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `0.1.x` | Yes       |

## Threat Model & Local Trust Boundary

- **In scope:** Preventing credential leakage from MCP tool outputs/errors into cloud LLM context or `ctx-visor` telemetry storage; intercepting destructive or out-of-workspace MCP `tools/call` and `resources/read` requests; preventing browser-based cross-origin or DNS-rebinding attacks against the local daemon; keeping data from local agent session logs on the machine, masked and in memory only.
- **Out of scope:** Unproxied processes running under the same OS user account (`UID`). Any local binary executing outside an MCP `ctx-visor wrap` session retains normal OS user permissions. `ctx-visor` is a context firewall and human-in-the-loop safety layer for MCP agents, not a kernel or OS sandbox.

### Known limits

- Built-in agent tools (shell, file editing, web access) and remote HTTP/SSE MCP servers do not pass through `ctx-visor wrap`, so no policy or redaction applies to them.
- Redaction is pattern based. A secret in an unknown format, or one split across several fields or messages, can get through.
- Redaction covers what an MCP server returns and prints to stderr. Arguments the agent sends to a server are forwarded unchanged; they are masked only in telemetry and in Web Studio.
- Tool calls are allowed by default. Built-in checks recognize known risky SQL, shell and path patterns, and an explicit `allow` rule skips them. Paths inside a shell command are checked for credential folders, but not against the workspace.
- An agent that has its own shell runs as you. It can edit `policies.json`, or read the daemon token in `~/.ctx-visor/daemon.json` and approve its own calls. `wrap` blocks access to `~/.ctx-visor` only for MCP calls that pass through it.
- An agent sees masked results. If it writes such text back to a file, `[REDACTED:…]` replaces the real secret there.

## Security Controls

### Active in `ctx-visor wrap` & Local Daemon

1. **In-Stream Secret Redaction (`Secret Shield`):**
   - Masks API tokens, bearer headers, cookies, JWTs, PEM private keys, database connection URIs, and values of secret-looking keys in `.env` / YAML text in `stdio` responses and stderr diagnostics before forwarding bytes to the agent.
2. **Fail-Closed Policy Evaluation (`Policy Gate`):**
   - Blocks disabled tools, explicit `deny` rules, and `.ctx-visor` state/policy file tampering (`tools/call` and `resources/read`), returning structured MCP `isError: true` results on tool calls without dropping the JSON-RPC transport.
   - If `policies.json` is deleted or becomes corrupted while `wrap` is running, it keeps the earlier `deny` rules, disabled tools and custom redaction patterns, and every other call needs human approval (`ask`). If the file is already broken when `wrap` starts, there are no earlier settings to keep: every call needs approval, and custom redaction patterns are not applied.
3. **Loopback-Only Binding & Local Auth (`127.0.0.1:4820`):**
   - The local daemon binds strictly to `127.0.0.1` and validates `Host` headers against DNS rebinding.
   - All `/api/*` endpoints and WebSocket handshakes validate `Origin` headers and require a 256-bit random token. The daemon token for local processes is stored in `~/.ctx-visor/daemon.json` (`0600` on POSIX). Web Studio gets a separate token in exchange for a single-use code.
4. **Redaction Before Storage (`node:sqlite` WAL):**
   - Events sent to `~/.ctx-visor/state.db` are redacted in `wrap` prior to IPC transmission and scrubbed a second time inside the daemon storage layer before insertion; `redaction_hits` records the rule, placeholder, count, server, tool and time, but no secret value. A secret that no pattern matches is stored like any other text.

### Active in the Local Session Reader (off by default)

Web Studio can show token usage from the session logs that Claude Code, Claude Desktop, OpenAI Codex and Antigravity keep on disk. These logs contain full conversations, so the reader is limited as follows:

5. **Opt-in:**
   - Nothing is read until the user connects local sessions in Web Studio. Before that, the daemon only checks whether the agent folders exist. Connecting turns on all sources. Claude (Code and Desktop together), Codex and Antigravity can then be turned off separately under *Diagnostics*, which drops their data from memory. The choice is stored in `~/.ctx-visor/settings.json`.
6. **Read-only access to known locations:**
   - Claude Code: `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`).
   - Claude Desktop: `claude-code-sessions/`, `local-agent-mode-sessions/` and `config.json` in the app data folder. `config.json` is parsed only to find the active account ID, and nothing else from it is kept.
   - OpenAI Codex: `sessions/` and `session_index.jsonl` in `~/.codex` (or `$CODEX_HOME`).
   - Antigravity: `~/.gemini/antigravity/brain`. For project folders named in a log, the reader also checks whether files such as `.git` or `package.json` exist, without opening them.
   - The reader never writes to any of these folders.
7. **Only derived data is kept, in memory:**
   - Kept: session and task titles (which can be the first 120 characters of a prompt), project paths, account IDs, model names, reasoning effort, token counts, timestamps, tool names, up to 76 characters from the arguments of each tool call, and Codex plan limits.
   - Titles, paths and summaries go through the same redaction rules as MCP traffic. This text is pattern-redacted, not anonymized.
   - None of it is written to `state.db` or any other file. It is served only on the loopback interface, to requests with a Web Studio token or the daemon token.

### Active in Config Discovery & CLI Automation

8. **Atomic Configuration Backups & Path Containment:**
   - Before modifying agent config files (`~/.codex/config.toml`, Claude Code, Cursor, Claude Desktop), `ctx-visor init` verifies live file hashes, writes backups (`0600` on POSIX) and SHA-256 digests under `~/.ctx-visor/backups/<timestamp>/`, updates targets via atomic `fsync` + rename, and commits `manifest.json` last. Project-scoped config symlinks resolving outside the workspace are rejected, by `restore` too.
   - `ctx-visor restore` verifies the SHA-256 digest of each backup. It writes the whole file back only if the config did not change after `init`. In a changed config it edits only `command` and `args` of the servers that `init` wrapped. With `--force`, a config that cannot be edited this way is replaced with its backup.
   - Backups are exact copies. They contain any API keys from the `env` blocks of your configs, in plain text, and are not deleted automatically.

## Network Access

`ctx-visor` makes no outbound network requests: no accounts, analytics, crash reports or update checks. Model prices are a table inside the package. Wrapped MCP servers and `npx` itself use the network as they normally do.

## Reporting a Vulnerability

Do **not** open a public GitHub issue for security vulnerabilities (such as redaction bypasses, policy-gate escapes, or daemon CSRF/DNS-rebinding vectors).

Report vulnerabilities privately through **GitHub Private Vulnerability Reporting** on `artx23/ctx-visor` (`Security` -> `Report a vulnerability`). We aim to acknowledge reports within 48 hours.
