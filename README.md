# sheepdog

[中文文档](./README.zh-CN.md)

`sheepdog` is a local-first **Personal Attention & Governance Runtime** for personal AI agents.

Instead of embedding another LLM reasoning loop, `sheepdog` sits between your messaging channels (Web, Slack, Telegram, Lark/Feishu) and your local agent hosts (Antigravity, Codex, MCP clients) to enforce two contracts:

1. **Attention & Obligation Ledger**: tracks every incoming signal that requires action, who owes whom what, response/outcome clocks (automatically paused while waiting on sub-obligations or confirmation), escalation ladders, and evidence-backed completion (`verified`, `confirmed`, or `defaulted`).
2. **Fail-Closed Action Governance**: evaluates structured outbound messages and shell/tool intents against 9 fixed risk tags (`destructive`, `prod_write`, `prod_sensitive_read`, `spend`, `owner_credential`, `commit_for_owner`, `info_leaves_org`, `others_property`, `mass_reach`) under worst-case authorization semantics—omitted or self-claimed fields never loosen permissions.

## Core Invariants

- **Single-Writer Event Log + Erasable Signal Bodies**: all state transitions flow through one daemon (`sd2d`) into an append-only SQLite WAL ledger (`log.db`) protected by immutability triggers and an OS write lock; message bodies live separately in `bodies.db` (`journal_mode=DELETE`, `secure_delete=ON`) so recalled or expired messages can be physically scrubbed from disk.
- **Two-Process Secret Isolation**: `sd2 up` supervises two isolated child processes—`sd2d` (single-writer core with all `SLACK_*`, `TELEGRAM_*`, `LARK_*`, and `FEISHU_*` env vars scrubbed) and `sd2-channels` (channel adapters + local Web server holding only a least-privilege `system:channel` token passed over `stdin`).
- **Content-Bound Outbox & JIT Approvals**: external sends require explicit owner approval bound to canonical payload hashes and audience snapshots. Payloads exceeding 500 characters disable one-click `Approve` on external chat cards and require full-text review inside the local Web workbench.
- **Loopback-Only, Zero-Cookie Web Workbench**: binds exclusively to `127.0.0.1`, validates `Host` headers against DNS rebinding, enforces strict CSP (`default-src 'none'`), and uses one-time `#code` redemption into `sessionStorage` Bearer auth.
- **Safe `--shadow` Dry-Run Mode**: `sd2 up --shadow` replaces external channel adapters with non-networked blocked plugins so outbound messages are recorded as `shadow_suppressed` previews without emitting a single external API request.
- **Profile Separation**: user-specific rules, lexicons, standing grants, and precedents live outside the open-source engine in your private profile directory.

## Requirements

- Node.js `>= 24.0.0` (uses built-in `node:sqlite`, `fetch`, and native `WebSocket`)
- pnpm `>= 11`

## 60-Second Interactive Shadow Demo

Launch a self-contained, isolated `--shadow` workbench in a temporary directory (zero external network calls, never touches `~/.config/sheepdog` or `~/.config/sheepdog2`):

```bash
pnpm install
pnpm build
pnpm demo:shadow
```

Open the printed `http://127.0.0.1:<port>/#code=...` URL in your browser to inspect:
- **Approvals**: approve or deny pending external messages (including a `>500`-character external report demonstrating truncation protection).
- **Outbox**: view `SHADOW`-suppressed Slack and Lark message previews updating live over SSE.
- **Items**: inspect active tracked items and toggle Light/Dark themes.

Press `Ctrl+C` to stop both child processes cleanly and delete the temporary demo directory.

## Architecture (21 Packages)

Strict workspace boundaries are enforced automatically by `eslint.config.js` (pure functional cores, zero `any`, zero type assertions in `src/`, zero `z.record`, and zero `ws` imports outside `@sheepdog/host-codex`).

| Layer | Package | Responsibility |
| --- | --- | --- |
| **Core & Storage** | `@sheepdog/kernel` | Pure `(state, command) -> events` state machine (`v0.4.0`), Zod schemas, deterministic queries |
| | `@sheepdog/store` | Append-only SQLite event/command store, immutability triggers, batch transactions, snapshots |
| | `@sheepdog/client` | Unix socket NDJSON IPC protocol, RPC client, and offline HMAC command queue |
| | `@sheepdog/daemon` | Single-writer `sd2d` daemon, principal capability choke-point, `bodies.db`, read-only `verify` |
| | `@sheepdog/intake` | `SourceAdapter` signal ingestion contract, cursor loop, truncation, reconciliation reports |
| **Governance & Profile** | `@sheepdog/shell` | Zero-dependency shell AST parser, pipeline/SQL analyzer, and risk tag extractor |
| | `@sheepdog/profile` | Profile schema & loader, starter profile, and ledger sync compiler |
| | `@sheepdog/policy` | Pure worst-case authorization evaluator, standing grant matcher, and path/resource gates |
| | `@sheepdog/triage` | Pure signal triage, coalescing planner, and obligation routing |
| **Delivery & Hosts** | `@sheepdog/delivery` | Delivery state machine, stop matrix, and host dispatch runner |
| | `@sheepdog/gate` | Daemon gate extension, Outbox v2, content-bound JIT approval store, and Stop loop cap |
| | `@sheepdog/hooks` | Ultra-fast hot-path `PreToolUse` / `Stop` hook binaries with zero static heavy imports |
| | `@sheepdog/mcp` | Standard MCP server exposing governance tools and read-only state queries to agent hosts |
| | `@sheepdog/host-antigravity` | Antigravity host adapter (`ACP`/HTTP control integration) |
| | `@sheepdog/host-codex` | Codex host adapter (`codex exec` + app-server JSON-RPC / `ws` transport) |
| **Channels & CLI** | `@sheepdog/channel` | Pure channel contracts, capability matrix, canonical IDs, inbound SQLite spool, outbox dispatcher, secret redactor |
| | `@sheepdog/channel-web` | Local `127.0.0.1` HTTP + SSE governance workbench (zero cookies, strict CSP, Light/Dark UI) |
| | `@sheepdog/channel-slack` | Slack Socket Mode (native `WebSocket`) + Block Kit cards + competing-consumer guard |
| | `@sheepdog/channel-telegram` | Telegram Bot long-polling (`getUpdates`) + inline callback buttons + `409` conflict guard |
| | `@sheepdog/channel-lark` | Lark/Feishu WebSocket long-connection + interactive cards + 50m `uuid` idempotency window |
| | `@sheepdog/cli` | Unified `sd2` CLI (`init`, `up`, `doctor`, `status`, `items`, `stop`) and two-process supervisor |

## CLI Usage

```bash
# Initialize isolated v2 directories (~/.config/sheepdog2 and ~/.local/share/sheepdog2)
pnpm --filter @sheepdog/cli exec sd2 init

# Run health, permission (0700/0600), v1-path isolation, and zero-raw-secret checks
pnpm --filter @sheepdog/cli exec sd2 doctor

# Start in safe shadow mode (local Web workbench enabled; external sends blocked)
pnpm --filter @sheepdog/cli exec sd2 up --shadow

# Start live mode (opt-in external inbound with --enable-external-inbound)
pnpm --filter @sheepdog/cli exec sd2 up --enable-external-inbound

# Inspect daemon health, outbox counts, items, or emergency-stop an item
pnpm --filter @sheepdog/cli exec sd2 status
pnpm --filter @sheepdog/cli exec sd2 items
pnpm --filter @sheepdog/cli exec sd2 stop <itemId>
```

> **Note:** `sd2 approve` is intentionally omitted. Because managed local agents can share your OS user account, approvals must be executed via the local Web workbench or signed platform card callbacks rather than a CLI command.

See [examples/config.yaml](./examples/config.yaml) for a full channel configuration template using `env:VAR_NAME` secret references, and [examples/slack-app-manifest.yaml](./examples/slack-app-manifest.yaml) + `pnpm smoke:slack` for a one-click Slack Socket Mode live test setup.

## Verification & Mutation Testing

```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm test

# Optional: run clean-archive T1 source mutation harnesses (verifies security gates fail red when mutated)
node scripts/spec005-t1-mutations.mjs
node scripts/spec006-t1-mutations.mjs
```

## Security & Contributing

- Security model and vulnerability disclosure: [SECURITY.md](./SECURITY.md)
- Development guidelines and architecture rules: [CONTRIBUTING.md](./CONTRIBUTING.md)

## License

[Apache-2.0](./LICENSE)
