# Security Policy

`ctx-visor` enforces a local boundary between AI coding agents (cloud LLM context and automated MCP tool calls) and upstream Model Context Protocol (`stdio`) servers.

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `0.1.x` | Yes       |

## Threat Model & Local Trust Boundary

- **In Scope:** Preventing credential leakage from MCP tool outputs/errors into cloud LLM context or `ctx-visor` telemetry storage; intercepting destructive or out-of-workspace MCP `tools/call` and `resources/read` requests; preventing browser-based cross-origin or DNS-rebinding attacks against the local telemetry daemon.
- **Out of Scope:** Unproxied processes running under the same OS user account (`UID`). Any local binary executing outside an MCP `ctx-visor wrap` session retains normal OS user permissions. `ctx-visor` is a context firewall and human-in-the-loop safety layer for MCP agents, not a kernel or OS sandbox.

## Security Controls

### Active in `ctx-visor wrap` & Local Daemon

1. **In-Stream Secret Redaction (`Secret Shield`):**
   - Masks API tokens, bearer headers, cookies, JWTs, PEM private keys, database connection URIs, and `.env` / YAML credentials in `stdio` responses and stderr diagnostics before forwarding bytes to the agent.
2. **Fail-Closed Policy Evaluation (`Policy Gate`):**
   - Blocks disabled tools, explicit `deny` rules, and `.ctx-visor` state/policy file tampering (`tools/call` and `resources/read`), returning structured MCP `isError: true` results on tool calls without dropping the JSON-RPC transport.
   - If `policies.json` becomes corrupted or unreadable, `wrap` preserves prior `deny` and disabled-tool constraints while escalating unknown mutations to human approval (`ask`).
3. **Loopback-Only Binding & Local Auth (`127.0.0.1:4820`):**
   - The local daemon binds strictly to `127.0.0.1` and validates `Host` headers against DNS rebinding.
   - Mutating REST endpoints and WebSocket handshakes validate `Origin` headers and require a per-session 256-bit random token stored in `~/.ctx-visor/daemon.json` (`0600` on POSIX).
4. **Zero Plaintext Secret Persistence (`node:sqlite` WAL):**
   - Events sent to `~/.ctx-visor/state.db` are redacted in `wrap` prior to IPC transmission and scrubbed a second time inside the daemon storage layer before insertion; `redaction_hits` records only rule identifiers and counts.

### Active in Config Discovery & CLI Automation

5. **Atomic Configuration Backups & Path Containment:**
   - Before modifying agent config files (`~/.codex/config.toml`, Claude Code, Cursor, Claude Desktop), `ctx-visor init` verifies live file hashes, writes `0600` backups and SHA-256 digests under `~/.ctx-visor/backups/<timestamp>/`, updates targets via atomic `fsync` + rename, and commits `manifest.json` last. Project-scoped config symlinks resolving outside the workspace are rejected.

## Reporting a Vulnerability

Do **not** open a public GitHub issue for security vulnerabilities (such as redaction bypasses, policy-gate escapes, or daemon CSRF/DNS-rebinding vectors).

Report vulnerabilities privately through **GitHub Private Vulnerability Reporting** on `hex-wave-ai/ctx-visor` (`Security` -> `Report a vulnerability`). We aim to acknowledge reports within 48 hours.
