# Contributing to sheepdog

Thanks for contributing to `sheepdog`!

## Prerequisites

- Node.js `>= 24.0.0` (built-in `node:sqlite`, `fetch`, and native `WebSocket`)
- pnpm `>= 11`

## Getting Started

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm test
```

You can launch an isolated local shadow workbench at any time via:

```bash
pnpm demo:shadow
```

## Architectural Invariants

The monorepo enforces strict layered boundaries in `eslint.config.js`:

1. **Type Safety**:
   - Zero `any` (`@typescript-eslint/no-explicit-any: error`)
   - Zero `@ts-ignore` / `@ts-expect-error` (`@typescript-eslint/ban-ts-comment: error`)
   - Zero type assertions (`as`, `<T>`) inside `packages/*/src/**/*.ts` (`consistent-type-assertions: never`)
   - Zero `z.record(...)` in source packages (use explicit `idMapSchema` / `plainDictSchema`)

2. **Pure Deterministic Cores**:
   - `@sheepdog/kernel`, `@sheepdog/shell`, `@sheepdog/policy`, `@sheepdog/triage`, and the pure roots of `@sheepdog/profile`, `@sheepdog/delivery`, and `@sheepdog/channel` must remain deterministic and side-effect free (no `node:*`, `Date.now`, `new Date()`, `Math.random`, `fetch`, timers, or `process`).

3. **Dependency DAG & Transport Policy**:
   - Channel plugins (`@sheepdog/channel-*`) may only depend on `@sheepdog/channel` (and optional intake types), never `@sheepdog/kernel`, `@sheepdog/store`, `@sheepdog/daemon`, `@sheepdog/client`, `@sheepdog/gate`, `@sheepdog/cli`, or `ws`.
   - Use Node's built-in `WebSocket` and `fetch`. Only `@sheepdog/host-codex` is permitted to import `ws`.

## Verification Checklist Before Opening a PR

1. All workspace checks pass:
   ```bash
   pnpm build && pnpm typecheck && pnpm lint && pnpm test
   ```
2. If you touched delivery/gate/host/channel security boundaries, run the T1 mutation harnesses:
   ```bash
   node scripts/spec005-t1-mutations.mjs --working-tree
   node scripts/spec006-t1-mutations.mjs --working-tree
   ```
3. Privacy & secret hygiene:
   - Never commit real tokens, personal emails, local absolute user paths (e.g. `/Users/<name>/...`), or private profiles.
   - Use synthetic fixtures in tests and `env:VAR_NAME` references in config examples.

## License

By contributing, you agree that your contributions will be licensed under the [Apache-2.0](./LICENSE) license.
