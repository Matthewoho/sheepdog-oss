# sheepdog

[中文文档](./README.zh-CN.md)

`sheepdog` is a local-first **Personal Attention & Governance Runtime** for personal AI agents.

Instead of embedding another LLM reasoning loop, `sheepdog` sits between your messaging channels and your local agent hosts:

- **Items & Obligations**: tracks every incoming signal that requires action, who owes whom what, response/outcome clocks (automatically paused while waiting on sub-obligations or confirmation), escalation ladders, and evidence-backed completion (`verified`, `confirmed`, or `defaulted`).
- **Intent & Grant Governance**: evaluates structured outbound/tool intents against 9 fixed risk tags (`destructive`, `prod_write`, `prod_sensitive_read`, `spend`, `owner_credential`, `commit_for_owner`, `info_leaves_org`, `others_property`, `mass_reach`). Missing or self-claimed fields are judged under worst-case semantics so agents cannot loosen authorization by omitting or claiming values.
- **Single-Writer Event Log + Erasable Signal Bodies**: appends all state transitions to an immutable SQLite WAL event log (`log.db`) guarded by triggers and an OS-backed single-writer lock, while storing signal bodies separately in `bodies.db` (`journal_mode=DELETE`, `secure_delete=ON`) so recalled or expired messages can be physically erased from disk.
- **Profile Separation**: user-specific rules, lexicons, standing grants, and precedents live outside the open-source engine in a private profile directory.

## Requirements

- Node.js `>= 24.0.0` (uses built-in `node:sqlite`)
- pnpm `>= 11`

## Architecture & Packages

| Package | Description | Status |
| --- | --- | --- |
| `@sheepdog/kernel` | Pure `(state, command) -> events` state machine, Zod schemas, queries | Implemented |
| `@sheepdog/store` | Append-only SQLite event/command store with immutability triggers and snapshots | Implemented |
| `@sheepdog/client` | Unix socket NDJSON IPC protocol, client, and offline HMAC command queue | Implemented |
| `@sheepdog/daemon` | Single-writer `sd2d` daemon, token auth, `bodies.db` store, and read-only `verify` | Implemented |
| `@sheepdog/intake` | `SourceAdapter` contract, cursor follow loop, truncation, and reconciliation report | Implemented |
| `@sheepdog/profile` | Profile YAML/JSON schema, shell command risk classifier, triage/coalescing planner, starter profile | Planned (Spec 004) |
| `@sheepdog/mcp` & adapters | MCP server, PreToolUse snapshot hook, local web console, Lark/Telegram channels, Antigravity/Codex hosts | Planned (Spec 005–006) |

## Quick Verification

```bash
pnpm install
pnpm build
pnpm -r typecheck
pnpm -r lint
pnpm -r test
```

## License

[Apache-2.0](./LICENSE)
