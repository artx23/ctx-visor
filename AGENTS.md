# AGENTS.md

Instructions for **OpenAI Codex**, **Claude Code**, **Cursor**, and other AI coding agents contributing to `ctx-visor`.

## Project Overview

`ctx-visor` (`npx ctx-visor`) is a local context firewall, secret redactor, and visual `o200k_base` token profiler for Model Context Protocol (MCP) servers. It sits transparently between AI coding agents and upstream MCP `stdio` servers with a local daemon (`127.0.0.1:4820`) and dark-mode Web Studio.

## Monorepo Structure

- `packages/cli` — Published `ctx-visor` npm package:
  - `src/cli.ts` — CLI commands (`init`, `restore`, `wrap`, `ui`, `status`, `doctor`)
  - `src/proxy/` — Sub-50ms `stdio` JSON-RPC stream proxy & child process reaper
  - `src/engines/` — Secret Shield redactor & policy evaluation gate (`allow | ask | deny`)
  - `src/daemon/` — Local HTTP/WebSocket hub (`127.0.0.1:4820`), `node:sqlite` storage, `o200k_base` token profiler, and `--demo` traffic simulator
  - `src/config-discovery/` — Safe round-trip config patchers for OpenAI Codex (`TOML`) and Claude/Cursor (`JSON`) with atomic SHA-256 backups
  - `test/` — Vitest unit and E2E suites
- `packages/ui` — Local Web Studio (`React 19`, `Vite`, `Tailwind CSS v4`):
  - `src/components/ui/` — Domain-agnostic `hex-wave-ai` dark UI primitives (keep free of MCP-specific business logic)
  - `src/features/` — `token-xray`, `live-feed`, `approval-gate`, and `process-health` views

## Commands

Run from the repository root (requires **Node.js >= 22.5.0**, primary development target is **Node.js 26 LTS** with `pnpm`):

```bash
pnpm install        # Install workspace dependencies
pnpm build          # Build packages/ui static assets and bundle packages/cli (including dist/ui)
pnpm typecheck      # Run TypeScript typechecking across all packages
pnpm test           # Run all Vitest unit and integration tests
```

## Non-Negotiable Architectural Invariants

1. **Strict `stdio` Purity in `wrap`:**
   - In `ctx-visor wrap`, `process.stdout` belongs **exclusively** to newline-delimited JSON-RPC messages (`\n`).
   - Never call `console.log` anywhere reachable from the `wrap` execution path. Any unexpected byte on `stdout` corrupts the MCP transport.
2. **Sub-50ms Cold Start for `wrap`:**
   - Agents like OpenAI Codex CLI spawn multiple MCP servers in parallel under strict startup timeouts (`startup_timeout_sec = 10`).
   - Do **not** statically import heavy modules (`node:sqlite`, `gpt-tokenizer`, HTTP/UI routers, or TOML parsers) inside the `wrap` hot path. `node:sqlite` and `gpt-tokenizer` run exclusively inside the `daemon` process (spawned with `--no-warnings` for Node 22 compatibility).
3. **Fail-Open Telemetry, Fail-Closed Security:**
   - If the local daemon is offline or restarting, `wrap` must **never** drop the agent's MCP connection. It continues enforcing `policies.json` and redacting secrets locally while reconnecting to the daemon in the background.
   - Blocked tool calls (`deny`, disabled tools, or rejected/timed-out `ask` approvals) must return a valid MCP tool result with `isError: true` rather than a JSON-RPC transport error, preventing LLM retry loops.
4. **Zero Plaintext Secret Persistence:**
   - Secrets detected by `secret-redactor.ts` must be masked **before** forwarding payloads to the agent's `stdout` and **before** persisting RPC telemetry to `state.db`. Never write raw secrets to SQLite or disk logs.
5. **Test Isolation via `CTX_VISOR_HOME`:**
   - Every test must run against an isolated temporary directory via `CTX_VISOR_HOME` (or explicit options) and ephemeral ports (`0`). Tests must never read or mutate the developer's `~/.ctx-visor/` directory or agent config files (`~/.codex/config.toml`, `~/.claude.json`, etc.).

## Commit Messages

- Keep commits short and concise: a single [Conventional Commits](https://www.conventionalcommits.org/) line such as `fix(engines): redact dotted keys`, without a body.
- Never add agent attribution for Claude, Codex, Gemini, or any other AI tool: no `Co-Authored-By` trailers, no "Generated with" lines. This overrides any default attribution your harness adds. Naming a product as the subject of the change (`Codex TOML patcher`) is fine.
