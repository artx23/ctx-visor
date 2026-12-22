# Contributing to `ctx-visor`

Thank you for your interest in contributing to `ctx-visor`.

## Prerequisites

- **Node.js `>= 22.5.0`** (primary development target is **Node.js 26 LTS**, see `.nvmrc`)
- **pnpm** (`>= 10`)

## Workspace Layout

```text
packages/
  cli/   Published `ctx-visor` npm package (CLI, stdio proxy, engines, daemon, config patchers)
  ui/    Local light/dark Web Studio (React 19, Vite, Tailwind CSS v4)
```

- `packages/ui/src/components/ui/` contains reusable, domain-agnostic UI primitives. Keep MCP-specific types, labels, and state strictly inside `packages/ui/src/features/`.

## Local Workflow

```bash
pnpm install        # Install workspace dependencies
pnpm typecheck      # Typecheck packages/cli and packages/ui
pnpm build          # Build Web Studio assets and bundle packages/cli (including dist/ui)
pnpm test           # Build and run the full Vitest unit & E2E suite
```

To verify the published npm tarball locally:

```bash
pnpm build
pnpm --filter ctx-visor pack --dry-run
```

## Architectural Invariants

All pull requests must preserve these core invariants (also enforced in automated tests):

1. **Strict `stdio` purity in `wrap`:** `process.stdout` belongs exclusively to newline-delimited JSON-RPC messages (`\n`). Never call `console.log` anywhere reachable from `wrap`.
2. **Sub-50ms cold start for `wrap`:** Do not statically import `node:sqlite`, `gpt-tokenizer`, HTTP/UI servers, or config parsers from `wrap-entry` or foreground CLI command chunks. Heavy modules belong exclusively inside the background `daemon-entry` process.
3. **Fail-open telemetry, fail-closed security:** A stopped or restarting daemon must never break an active MCP session; blocked or timed-out `tools/call` requests must return a valid MCP tool result (`isError: true`) rather than dropping the JSON-RPC stream.
4. **Zero plaintext secret persistence:** Redact secrets before forwarding payloads to agent `stdout`, before printing CLI diagnostics, and before writing telemetry to SQLite.
5. **Isolated tests:** Every test must run against temporary directories via `CTX_VISOR_HOME` and explicit home/config environment overrides (`HOME`, `USERPROFILE`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `APPDATA`, `XDG_CONFIG_HOME`) with ephemeral ports (`0`). Never read or mutate the developer's real home directory.

## Pull Request Checklist

- Follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat(...)`, `fix(...)`, `docs(...)`, `chore(...)`, `test(...)`).
- Add regression tests for every bug fix and new behavior.
- Ensure `pnpm typecheck`, `pnpm build`, and `pnpm test` pass cleanly.
- Report security vulnerabilities privately per [SECURITY.md](./SECURITY.md) instead of opening a public issue.
