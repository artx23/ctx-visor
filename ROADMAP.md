# `ctx-visor` Roadmap

## `v0.1.0` — Local MCP Context Firewall & Studio (Current)

- Fast `<50ms` `stdio` JSON-RPC proxy (`ctx-visor wrap`) with `list_changed` capability injection and cross-platform process tree reaper.
- In-stream **Secret Shield** redactor covering common provider keys, JWTs, PEM blocks, `.env`/YAML assignments, database URIs, and custom regex patterns with catastrophic-backtracking protection.
- Fail-closed **Policy Gate** (`~/.ctx-visor/policies.json`) with live tool muting and a 35-second Human-in-the-Loop approval queue.
- Local loopback daemon (`127.0.0.1:4820`) backed by built-in `node:sqlite` (WAL ring buffer) and exact OpenAI `o200k_base` token profiling.
- Light/dark **Web Studio** (`ctx-visor ui`) with Token X-Ray, Live JSON-RPC Feed, Approval Gate modal, Process Health monitor, and zero-config `ctx-visor ui --demo` mode.
- Safe, comment-preserving config discovery and patching (`ctx-visor init`, `restore`, `status`, `doctor`) for OpenAI Codex (`TOML`) and Claude Code / Cursor / Claude Desktop (`JSON`/`JSONC`) with atomic `0600` SHA-256 backups.

## `v0.2.x` — Remote MCP & Multi-Model Profiling

- Transparent local proxy support for remote **Streamable HTTP** and **SSE** MCP servers in addition to `stdio`.
- Per-project policy overlays (`.ctx-visor.json` in git repositories merged safely under global deny rules).
- Multi-tokenizer profiles alongside `o200k_base` for side-by-side Claude and Gemini context cost estimates.
- Prebuilt standalone binaries and Homebrew formula for instant installation without Node.js version constraints.

## `v0.3.x` — Audit Exports & Team Guardrails

- Redacted JSONL / SARIF session audit export for security reviews and compliance workflows.
- Shareable, signed read-only policy bundles for engineering teams.
- Pluggable local secret-scanner hooks (e.g., custom entropy checks or organization-specific token formats).
