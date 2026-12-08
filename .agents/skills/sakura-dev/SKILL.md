---
name: sakura-dev
description: "Development and verification guide for Sakura (sakura-agent) and sakuracode. Use when modifying code, adding plugins, debugging, or running checks in this repository."
---

# Sakura Development

## Layout

- SDK entry points: `sdk/index.ts`, `sdk/testing.ts`, `sdk/cli.ts`; built by `scripts/build-sdk.mjs`.
- Core packages: `packages/kernel`, `packages/llm`, `packages/env`, `packages/session`, `packages/testing`, `packages/agent`.
- Plugins: `packages/plugins/agents`, `packages/plugins/context`, `packages/plugins/limits`, `packages/plugins/memory`, `packages/plugins/redaction`, `packages/plugins/resilience`, `packages/plugins/review`, `packages/plugins/skills`, `packages/plugins/tools`, `packages/plugins/toolset`.
- Terminal agent (`sakuracode`): `code/src/cli.ts`, `code/src/agent-session.ts`, `code/src/session-controller.ts`, `code/src/acp`, `code/src/tui`, tests in `code/test`.

## Architecture Rules

- Import layers enforced by `scripts/check-boundaries.mjs`:
  - `packages/kernel` imports nothing outside itself.
  - `packages/llm`, `packages/env`, `packages/session`, `packages/testing` import only `@sakura/kernel`.
  - Plugins import only `@sakura/kernel`, `@sakura/llm`, `@sakura/env`, `@sakura/session`, never each other.
  - No external runtime dependencies (except `quickjs-emscripten` in `packages/plugins/toolset`).
  - No provider or product names in provider-neutral packages.
- Deep modules and acyclicity enforced by `scripts/test/architecture.test.ts` (at most 12 exported values and 20 named types per package, no cycles).
- Offline tests must not read live keys or make network calls (`scripts/test/offline-only.test.ts`).

## Checks

- Full repository check: `npm run check` (runs `npm run check:boundaries`, `npm run check:skills`, `npm run typecheck`, `npm run lint`, `npm run format:check`, and `npm test`).
- CLI checks: `npm --prefix code run typecheck` and `npm --prefix code test`.
- Build checks: `npm run build` and `npm --prefix code run build`.
- Formal models: `sh formal/check.sh`.
- Mutation tests (run on a clean tree): `node scripts/mutate.mjs`.
