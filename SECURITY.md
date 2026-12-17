# Security Policy

`ctx-visor` sits on the local trust boundary between AI coding agents and Model Context Protocol (MCP) servers. Security, local isolation, and secret hygiene are core design requirements.

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| `0.1.x` | :white_check_mark: |

## Local Security Architecture

1. **Loopback-Only Binding (`127.0.0.1`):**
   - The local daemon binds strictly to `127.0.0.1` (default port `4820`) and never exposes network listeners on `0.0.0.0` or LAN interfaces.
   - No telemetry, prompts, schemas, or tool payloads ever leave your machine through `ctx-visor`.

2. **DNS Rebinding & CSRF Protection:**
   - All HTTP and WebSocket requests to the local daemon validate the `Host` header (`127.0.0.1:<port>` or `localhost:<port>`).
   - Mutating REST endpoints and WebSocket upgrade handshakes validate `Origin` headers and require a cryptographically random per-session token stored in `~/.ctx-visor/daemon.json` with restrictive file permissions (`0600` on POSIX).

3. **Zero Plaintext Secret Persistence:**
   - `Secret Shield` masks API keys, bearer tokens, JWTs, database connection URIs, private keys, and `.env` secrets in stream *before* payloads reach the AI agent **and** *before* events are recorded in `~/.ctx-visor/state.db`.
   - `redaction_hits` stores only rule identifiers and masked summaries—never raw credentials.

4. **Atomic Configuration Backups:**
   - Before modifying any agent configuration (`~/.codex/config.toml`, Claude Code, Cursor, Claude Desktop), `ctx-visor init` writes full copies and SHA-256 digests to `~/.ctx-visor/backups/<timestamp>/` and performs atomic temporary-file renames.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (such as secret-redaction bypasses, DNS-rebinding vectors, or local privilege escalation).

Instead, please report vulnerabilities privately via **GitHub Private Vulnerability Reporting** on the `hex-wave-ai/ctx-visor` repository (`Security` tab -> `Report a vulnerability`). We aim to acknowledge reports within 48 hours and ship fixes promptly.
