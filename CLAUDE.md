# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repo is

AiDB Studio — an AI-native, cross-platform database client (Navicat-style) with an autonomous agent, shipped as a desktop app, a mobile app, a standalone Bridge, a CLI and an MCP server, from one npm-workspaces monorepo.

Two things make this repo behave differently from a normal app repo:

1. **The docs are contracts, not prose.** `docs/*.md` are checked by executable verifiers that fail the build when code and documentation drift. Several checks parse tables in `docs/` and compare them against exports of the actual TypeScript modules. Design docs and most code comments are written in Chinese; keep that language when editing them.
2. **`@aidb/core` is consumed as source, not as a build artifact.** Its `package.json` `exports` point at `src/index.ts`. Vite aliases it, `tsx` runs it, and `scripts/verify-docs.mjs` `import()`s it directly. Editing core takes effect everywhere immediately; `npm run build:core` (tsc → `dist/`) is a prerequisite of the `dev`/`build` scripts but nothing in-repo imports the emitted `dist` (docs/25 §A8).

## Commands

Requires **Node ≥ 22.13** (`node:sqlite`) and npm 10+. `.npmrc` points at Tencent/npmmirror registries for Electron binaries; CI overrides this with `--registry=https://registry.npmjs.org`.

```bash
npm install
npm run dev            # Bridge (tsx watch, :8787) + Vite UI (:5180) — browser form, the daily loop
npm run dev:desktop    # the same + Electron
npm run typecheck      # tsc --noEmit across core/gateway/desktop/mobile
npm test               # every workspace's tests + Electron CJS tests + the package-manager sync test
npm run verify         # full local gate: docs → terms → controls → i18n → typecheck → test → build → e2e
npm run verify:ci      # what CI runs (same, minus e2e, plus workflow guard and the D1 budget)
```

There is no ESLint/Prettier/Biome config. `tsc --noEmit` plus `verify:*` are the style gate.

### One test at a time

```bash
node --import tsx --test packages/core/test/classify.test.ts          # core unit
node --import tsx --test apps/gateway/test/dashboards.test.ts         # gateway integration
node --import tsx --test apps/desktop/test/approval-queue.test.ts     # desktop logic
node --test apps/desktop/electron/upgrade.test.cjs                    # Electron main (plain CJS)
node --test packages/aidb-cli/test/pair.test.mjs                      # CLI / MCP (zero-dependency ESM)
node --import tsx --test apps/mobile/test/bridge-config.test.ts         # mobile
```

Add `-t "test name"` to filter by name. Gateway tests run with `--test-concurrency=4 --test-timeout=60000`; tests needing a live engine skip silently unless an `AIDB_TEST_*_PORT` env var is set (see `scripts/e2e.mjs` and `.github/workflows/external-engines.yml` for the variable list).

`apps/desktop/package.json`'s `test` script is an explicit allowlist of test files, not a glob — a new desktop test only runs if you add it there. (`test/security.test.ts` is currently orphaned this way.) Every other workspace globs.

### Build / package / extras

```bash
npm run build          # core → gateway esbuild bundle → desktop Vite build → mobile web export
npm run build:desktop  # electron-builder installer for the current platform
npm run build:mobile   # expo export --platform web
npm run e2e            # playwright-core over the BUILT dist; run `npm run build` first
npm run seed           # create/validate the demo SQLite DB at ~/.aidb/demo
npm run bench          # agent accuracy benchmark (scripts/accuracy-bench.mjs)
npm --workspace apps/mobile run web        # Expo web preview; `run start` for Expo Go
```

`npm run e2e` writes screenshots into `docs/screenshots/` (override with `AIDB_E2E_SCREENSHOT_DIR`), so it dirties tracked files; CI deliberately never runs it. To run the built gateway by hand use `npm --workspace @aidb/gateway run start` — it passes `--openssl-legacy-provider`, which the `dmdb` driver needs.

## Architecture

```
packages/core      platform-agnostic kernel: types, SQL classify/dialect/DDL, agent runtime +
                   tools + policy + memory + providers, capability contracts, engines matrix.
                   No dependencies. Imported as TypeScript source by everything else.
packages/client    shared transport core (JSON request shell, SSE framing + idle watchdog).
                   Pure functions; all per-platform differences (error class, i18n, timeouts)
                   are injected — see docs/25 appendix B before adding platform state here.
packages/aidb-cli  `aidb` CLI, zero-dependency ESM, pairs for a server-enforced read-only token.
packages/aidb-mcp  `aidb-mcp` stdio MCP server, same pairing/credential model.
apps/gateway       "Bridge": DB drivers, node:sqlite metadata store, REST + SSE + WS, agent host,
                   scheduler, bots/webhooks, skill host, MCP client. The only place DB creds live.
apps/desktop       Electron 45 main (electron/*.cjs) + React 19/Vite 6 renderer; also runs in a browser.
apps/mobile        Expo RN app; talks to the Bridge only, never to databases.
```

The flow that explains most design decisions: **all clients speak one protocol** (REST + SSE for desktop/web, WebSocket for mobile and schema events) to the Bridge, and the Electron shell is only a window that spawns the Bridge as a child process and loads `http://127.0.0.1:<port>`. That is why the whole product is verifiable in a browser and why `dev`/`e2e` don't need Electron. Metadata (connections, sessions, memory, artifacts, dashboards, audit, skills, devices) lives only in the Bridge's SQLite (`~/.aidb/aidb.db`, overridable via `AIDB_HOME`/`AIDB_DB`), so every client is consistent. `node:sqlite` is **synchronous** — a big read blocks the event loop, which is why heavy paths are chunked/deferred rather than made async.

Agent execution and manual user actions go through the **same** `ConnectionManager` → `ToolExecutor` → policy path, so "what the AI can do" equals "what the user can do". Preserve that invariant: new capability goes into the executor + policy layer, never into a separate agent-only path.

Key seams, when looking for where code goes:

- Agent tools are declared in `packages/core/src/agent/tools.ts` (`TOOLS`, with `risk`) and implemented via `defineTool('name', …)` in `apps/gateway/src/executor/*.ts`, aggregated in `executor/registry.ts`.
- Toolbox ("工具箱") feature endpoints validate input through `capabilityBody('<id>', …)` in `apps/gateway/src/features/routes.ts` against `packages/core/src/capabilities/<id>.json`.
- Engine behaviour is decided only by capability flags and `transport` in `packages/core/src/engines.ts` — UI branches on those, not on engine name.
- Gateway routing: `apps/gateway/src/routes/*.ts` (product API) vs `features/routes.ts` (capability-contract endpoints).
- Electron resolves the Bridge port in `apps/desktop/electron/gateway-port.cjs` (default **28787**, deliberately outside Windows dynamic/Linux ephemeral ranges) and the bind address in `bridge-lan.cjs` (loopback unless the LAN toggle in userData is on); `AIDB_HOST`/`AIDB_PORT` from the environment win and make the UI read-only.

## Coupling you must update together

These pairs are enforced by `npm run verify:docs` (currently 411 checks). Changing one side without the other breaks CI.

| You change | Also update |
|---|---|
| An agent tool | `core/src/agent/tools.ts` **and** a `defineTool('…')` in `gateway/src/executor/*` **and** its row in `docs/04-ai-agent-design.md`'s numbered tool table. The checker demands exactly 56 tools, the exact name set, and that the documented risk column equals `ToolDefinition.risk`. |
| Engine capability flags or transports | `core/src/engines.ts` **and** the capability/transport tables in `docs/09-multi-engine.md` (compared as sorted sets). |
| A toolbox module | `ToolsHub.tsx`'s `TOOL_LIST` id **and** `core/src/capabilities/<id>.json` **and** a mention in `docs/16-capability-contract.md`; every `input.x` a migrated endpoint reads must appear in the contract's `fields`, and every declared field must be read. |
| API paths / SSE event names | `docs/05-data-and-api.md`; required headings in `docs/00`–`docs/16` are asserted by string match, and relative `./x.md` links must resolve. |
| Any user-visible Chinese string | run `npm run i18n:extract` (regenerates `apps/desktop/src/i18n/locales/*.json` and the mobile catalog); `verify:i18n` fails on unwrapped CJK literals or missing entries. |
| Terminology | `docs/29-glossary.md` is authoritative (AI 助手, 离线演示模型, 仪表板, 工具箱, 权限模式, 审批); `verify:terms` scans source, `scripts/e2e.mjs` and docs and fails on the banned synonyms. Add `<!-- verify-terms-allow -->` for a deliberate, greppable exception rather than disabling a rule. |
| UI styling/controls | `npm run verify:controls` — every `var(--token)` must be defined, no native `<select>`, no OS dialogs or bare file inputs. Desktop draws its own controls. |
| CI workflow wiring | `scripts/workflows.test.mjs` parses `.github/workflows/*.yml` and asserts job/service/action-pin contents. |
| Startup cost or installer size | `docs/d1-budget.json` ceilings, checked by `npm run budget:d1` in CI. |
| A release | `docs/CHANGELOG.md` needs a `## vX.Y.Z` section written as user-perceivable changes; the release pipeline fails without it. |

`npm run verify:docs` and `npm run verify:terms` are fast — run them right after touching any of the above rather than at the end.

## Conventions and gotchas

- Workspaces are addressed by path (`npm --workspace apps/gateway …`) or by name (`@aidb/core`, `@aidb/client`, `@aidb/gateway`, `@aidb/desktop`, `@aidb/mobile`, `@aidb-studio/cli`, `@aidb-studio/aidb-studio`). All versions move together.
- Translations are lazy-loaded per locale except `zh-CN` (the source language) and `en`; non-English catalogs are ~270 KB each and must stay dynamic imports, or first paint balloons.
- `scripts/verify-docs.mjs` runs TypeScript files through `--import tsx`, so it breaks if `@aidb/core` fails to load — a core type error shows up as a docs-verify failure.
- The gateway esbuild bundle keeps `ssh2`, `pg-native`, `cpu-features`, `bufferutil`, `utf-8-validate` and DuckDB bindings external and injects `__dirname`/`require` shims; adding a native driver means editing `apps/gateway/scripts/build.mjs`.
- Security boundaries are code, not prompt text: read-only enforcement, statement classification, auto-LIMIT, multi-statement denial, approval gating per permission mode (`readonly`/`ask`/`auto`/`full`), AES-256-GCM credential at-rest, egress allowlists, audit logging. New capabilities must pass through them, and the four permission modes stay documented in `docs/04`.
- Design boundaries (what the product deliberately does *not* do) are listed at the end of `README.md`; respect them instead of "finishing" a scoped feature.
- `docs/25-architecture-refactor-2026-11-20.md` records the current layering rules (core = contracts + pure logic, gateway = execution, UI over HTTP/WS) and which work packages own which files — read it before a cross-cutting refactor.
