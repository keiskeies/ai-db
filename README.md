<p align="center">
  <img src="docs/brand/logo-mark-256.png" width="92" alt="AiDB Studio" />
</p>

<h1 align="center">AiDB Studio</h1>

<p align="center"><strong>10 分钟完成一次数据库体检并生成修复计划。</strong></p>

<p align="center">
  <strong>English</strong> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./README.zh-TW.md">繁體中文</a> ·
  <a href="./README.ja.md">日本語</a> ·
  <a href="./README.ko.md">한국어</a> ·
  <a href="./README.de.md">Deutsch</a> ·
  <a href="./README.fr.md">Français</a> ·
  <a href="./README.es.md">Español</a> ·
  <a href="./README.pt-BR.md">Português (BR)</a> ·
  <a href="./README.it.md">Italiano</a> ·
  <a href="./README.ru.md">Русский</a> ·
  <a href="./README.ar.md">العربية</a> ·
  <a href="./README.hi.md">हिन्दी</a> ·
  <a href="./README.id.md">Bahasa Indonesia</a> ·
  <a href="./README.vi.md">Tiếng Việt</a> ·
  <a href="./README.th.md">ไทย</a> ·
  <a href="./README.tr.md">Türkçe</a> ·
  <a href="./README.nl.md">Nederlands</a> ·
  <a href="./README.pl.md">Polski</a> ·
  <a href="./README.uk.md">Українська</a>
</p>

<p align="center">
  <img alt="TypeScript 5.7" src="https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square&logo=typescript&logoColor=white" />
  <img alt="Node.js ≥ 22.13" src="https://img.shields.io/badge/Node.js-%E2%89%A522.13-339933?style=flat-square&logo=nodedotjs&logoColor=white" />
  <img alt="Electron 45" src="https://img.shields.io/badge/Electron-45-47848F?style=flat-square&logo=electron&logoColor=white" />
  <img alt="React 18" src="https://img.shields.io/badge/React-18-61DAFB?style=flat-square&logo=react&logoColor=0B0E0D" />
  <img alt="Expo 52" src="https://img.shields.io/badge/Expo-52-000020?style=flat-square&logo=expo&logoColor=white" />
</p>

<p align="center">
  <img alt="41 database engines" src="https://img.shields.io/badge/Engines-41-45C8C3?style=flat-square" />
  <img alt="56 agent tools" src="https://img.shields.io/badge/Agent%20Tools-56-45C8C3?style=flat-square" />
  <img alt="macOS, Windows, Linux" src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-0B0E0D?style=flat-square" />
  <img alt="MIT license" src="https://img.shields.io/badge/License-MIT-E0AF63?style=flat-square" />
  <a href="https://github.com/keiskeies/ai-db/releases/tag/v0.0.13"><img alt="Release v0.0.13" src="https://img.shields.io/badge/Release-v0.0.13-45C8C3?style=flat-square&logo=github" /></a>
  <a href="https://github.com/keiskeies/ai-db"><img alt="GitHub stars" src="https://img.shields.io/github/stars/keiskeies/ai-db?style=flat-square&logo=github&label=Stars&color=E0AF63" /></a>
</p>

AiDB is not a chat box bolted onto a database client. It treats the Agent as the primary entry point, unifying connections, schema, SQL, data, dashboards, reports, and audit into one executable context. You start with a business goal — a health check, a data-quality pass, a report — and the Agent investigates, executes, verifies, and delivers using the same tools a human would. The health check (主键/外键索引/重复索引/空表) ends with fix SQL you can apply, not a pile of raw timestamps.

From 41 database engines to 14 productivity modules, from 56 tools to 6 command workflows, every capability follows one principle: **what the Agent can do must be visible, controllable, and auditable; what it cannot do, it must never pretend to do.**

The desktop app is built with Electron + React and also runs in the browser. The mobile app uses Expo / React Native and shares connections, sessions, memory, and settings with the desktop through the Bridge. Windows, macOS, Linux, Android, iOS, and Web are supported.

<p align="center">
  <img src="docs/screenshots/showcase/agent-workflow.gif" width="420" alt="AiDB Agent planning, calling database tools, and writing an analysis" />
</p>

## Agent in action

The screenshots below are a real session, not a mockup. The Agent plans, calls real tools against the demo database, renders live charts, and writes the analysis in the same workbench where the user can inspect every step.

| Planning and tool calls | Answer with auditable numbers |
|---|---|
| ![Agent executing a plan with tool calls](docs/screenshots/showcase/10-agent-working.png) | ![Agent writing an analysis with tables and real numbers](docs/screenshots/showcase/11-agent-answer.png) |

| Live chart from the Agent | Full Agent panel |
|---|---|
| ![Agent rendering a live chart](docs/screenshots/showcase/21-agent-chart.png) | ![Agent panel with transcript, evidence, and token telemetry](docs/screenshots/showcase/22-agent-chart-panel.png) |

- **Approval is a hard gate**: schema changes pause for an explicit decision, with the exact tool, arguments, risk, and scope on screen.
- **Forecasts carry their method**: the Agent explains the model, fit quality, and interval instead of dropping a line on a chart.
- **Every step is auditable**: tool name, arguments, risk class, duration, token usage, and cache hit rate stay attached to the answer.

![Agent waiting for approval before creating a table](docs/screenshots/showcase/14-agent-approval.png)

## Agent first

The hard part of putting AI inside a database tool is not the model integration. It is giving the model the same working conditions as a senior engineer: see the real schema, get real data, execute real SQL, and own the outcome.

AiDB puts the Agent on the main path of the task, not in a sidebar. Here, the Agent is not the last item in a feature list — it is how every feature is organized.

- **One execution surface**: The Agent sees the same connections, schema, data, and executor as the user. There is no second, looser entry point.
- **One risk boundary**: Read-only mode, approvals, backups, and audit are hard executor constraints, not suggestions inside a prompt.
- **One context**: Schema, business glossary, Agent context, long-term memory, and the `AI_DB.md` handoff document together determine how the Agent understands your database.
- **Deliverable results**: Answers are not the endpoint. Charts, reports, repair plans, and reconciliation diffs can be saved, refreshed, and exported.
- **Compounding experience**: Session memory, long-term memory, and manually curated business semantics mean the next task does not start from zero.

| Layer | What the Agent gets |
|---|---|
| Intent | Natural language, `@table`, images, slash commands, and command workflows |
| Execution | 56 tools covering queries, writes, DDL, transactions, charts, health audits, comparison, migration, and data flows |
| Context | Real schema, business aliases, glossary, example SQL, long-term memory, and candidate-table retrieval for large databases |
| Control | Read-only / ask / auto / full-auto, approvals, backups, audit, and execution traces |
| Delivery | Charts, PDF, dashboard cards, reports, Excel / PPTX, and rerunnable artifacts |
| Extension | Skills, MCP, web search, bot notifications, and external systems |

## Capabilities at a glance

- **56 Agent tools**: queries, schema changes, data writes, charts, health audits, comparison, migration, data flows, Skills, and MCP.
- **6 command workflows**: `/report`, `/compare`, `/diff`, `/recon`, `/fix`, `/ask`, plus `/init` for a database handoff document.
- **Your own commands**: save a recurring question and deliverable as `/name` in Settings, with a tool-group whitelist and a stricter permission ceiling; export and import them as JSON so a team shares one playbook.
- **41 database engines**: relational, document, key-value, graph, vector, search, wide-column, and time-series.
- **14 toolbox modules**: reports, data flow, search, query builder, schema sync, data comparison, transfer, generation, monitoring, automation, users, dictionary, advanced objects, and Agent context.
- **7 chart types**: bar, stacked bar, line, pie, scatter, heatmap, and radar; line charts support forecast intervals and dual axes.
- **4 permission modes**: read-only, ask, auto, and full-auto; read-only connections are enforced server-side.

## Contents

- [Agent in action](#agent-in-action)
- [Agent first](#agent-first)
- [Capabilities at a glance](#capabilities-at-a-glance)
- [Quick start](#quick-start)
- [AI Agent](#ai-agent)
- [Reports and command workflows](#reports-and-command-workflows)
- [The workbench](#the-workbench)
- [Connections and engines](#connections-and-engines)
- [Object tree and database operations](#object-tree-and-database-operations)
- [Data grid](#data-grid)
- [SQL workbench](#sql-workbench)
- [Table designer and relationship diagram](#table-designer-and-relationship-diagram)
- [Dashboard](#dashboard)
- [Toolbox](#toolbox)
- [Mobile](#mobile)
- [Settings](#settings)
- [Integrations: notifications, Skills, MCP, web search](#integrations-notifications-skills-mcp-web-search)
- [Architecture](#architecture)
- [Commands](#commands)
- [Security model](#security-model)
- [Design boundaries](#design-boundaries)
- [Design documents](#design-documents)
- [Installers](#installers)
- [Release notes](#release-notes)

## Quick start

Requires **Node.js ≥ 22.13** (the Bridge uses the built-in `node:sqlite`, which needs the 22.13+/23.4+ runtime) and npm 10+.

```bash
npm install
npm run dev
# Web UI:  http://localhost:5180
# Bridge:  http://127.0.0.1:8787
```

On first launch, a sample e-commerce database is created and seeded at `~/.aidb/demo` (users / products / orders / order_items / events). Open **Demo · Shop DB** in the left sidebar to try SQL, charts, and AI questions immediately.

Desktop app:

```bash
npm run dev:desktop    # Bridge + Vite + Electron
npm run build:desktop  # Package an installer for the current platform
```

Mobile:

```bash
npm --workspace apps/mobile run start    # Expo Go / simulator
npm --workspace apps/mobile run web      # Browser preview
npm --workspace apps/mobile run android  # Local Android project
```

Mobile pairing: on desktop, go to **Settings → Bridge → Pair a mobile device** to generate a QR code and a 6-digit pairing code. Scan the code, enter the pairing code, or connect through the `aidb://pair` deep link / same-network discovery. Once paired, both ends share connections, sessions, memory, and model settings.

> The Bridge binds to `127.0.0.1` by default. To pair a phone on the same network, turn on **Settings → Bridge → LAN access**: the Bridge restarts on `0.0.0.0`, the panel lists this machine's LAN addresses and regenerates the QR code, and the phone can scan or auto-discover it. The toggle persists in app data; switching it back restores loopback-only. Opening the LAN only widens network reachability — requests still need a device token from pairing. For public or reverse-proxy deployments, set `AIDB_PUBLIC_URL=https://db.example.com` (or pin the bind address with `AIDB_HOST`, which makes the toggle read-only) and read the [security model](#security-model).

## AI Agent

The Agent's capability is not a claim of "natural language support." It is defined by six things: what it can see, what it can do, what constrains it, what it remembers, how it delivers, and how it extends. A task moves through six phases inside AiDB — understand, plan, execute, verify, deliver, retain — and every step leaves UI evidence.

![Agent panel: plan, tool trace, definitions, and traceable data](docs/screenshots/showcase/12-agent-panel.png)

### What it finishes end to end

- **Data Q&A**: Starts from a business question, confirms definitions, selects tables, writes SQL, validates results, and returns conclusions, charts, and baselines instead of a wall of SQL.
- **Health audit and repair**: Checks primary keys, foreign-key indexes, duplicate indexes, empty tables, and data quality; produces a graded repair plan; backs up before execution and verifies after.
- **Schema changes**: Creates tables, alters columns, manages indexes, collections, and document writes; schema changes refresh the object tree and data pages.
- **Comparison and migration**: Cross-database schema diff, row-level reconciliation, and cross-connection data transfer, with confirmable and reviewable difference lists.
- **Delivery**: Turns analysis into saved charts, dashboard cards, reports, Excel / PPTX, or PDF instead of leaving it in chat history.

### How it works

- **Claude Code–style conversation**: `❯` user messages, `⏺` tool cards, collapsible parameters / results / SQL, Todo plan, execution stats, collapsible reasoning, and a completion summary.
- **Activity strip**: Shows "understanding the question / breaking down the task / running tools / waiting for approval / assembling results" in real time, not just a spinner.
- **Plan**: `update_plan` drives the checklist with live ✓ / ◐ / ○ states; expandable at any time.
- **Tool trace**: Parameters, results, duration, SQL, and errors for every call; results can open in the editor.
- **Smart scrolling**: Follows new output only when you are at the bottom; when you scroll up, a "back to latest" button appears instead of yanking you down.
- **Follow-up suggestions**: After each turn, offers clickable next questions based on the tables involved, generated locally with no extra tokens; empty-chat recommendations support a **shuffle** refresh — already-seen prompts are excluded from the next batch, and the pool wraps around when exhausted.
- **Model and effort**: Capsules at the bottom of the composer switch model and reasoning effort; effort comes from the current model profile.
- **Permission capsule**: Read-only / ask / auto / full-auto can be switched at any time; the current mode is always visible.
- **@ references**: `@table` injects schema into context; multiple tables and databases are supported.
- **Image attachments**: Up to 4 images per message; picker and removal are supported.
- **Sessions**: Isolated by connection + database, auto-resume the latest session for that database, search, rename, delete, archive / restore.
- **Export**: Answers export to PDF with chart backgrounds preserved in print styles; copying is also supported.
- **Interrupt**: Stop the current turn; output already produced is kept, and the running tool is marked aborted after it finishes.
- **Honest stops**: a turn always states why it stopped — user stop, model limit, tool error, or nothing left to do — instead of pretending it is still running; "Continue" survives connection changes.

### Toolset: 56 executable actions

| Group | Tools |
|---|---|
| Connections and schema | `list_connections`, `probe_engine`, `create_connection`, `inspect_schema`, `search_objects`, `get_query_history` |
| SQL execution and transactions | `run_sql`, `explain_sql`, `sample_rows`, `profile_column`, `begin_transaction`, `commit_transaction`, `rollback_transaction` |
| Multi-dialect statements and retrieval | `run_mql`, `run_redis`, `run_cypher`, `run_cql`, `run_aql`, `search_index`, `vector_search` |
| Collections and documents | `create_collection`, `delete_collection`, `upsert_document`, `import_documents`, `delete_documents`, `write_line_protocol` |
| Schema and data changes | `create_table`, `alter_table`, `drop_object`, `manage_index`, `import_csv`, `export_result`, `generate_data` |
| Analysis, charts, and audits | `audit_database`, `check_data_quality`, `render_chart`, `analyze_chart`, `forecast_chart` |
| Comparison and migration | `schema_diff`, `recon_data`, `transfer_data` |
| Data flows | `manage_pipeline` |
| Operations | `backup_database` |
| Planning and memory | `update_plan`, `memory_write`, `memory_search`, `fetch_result` |
| Skills | `skill_list`, `skill_read`, `skill_write`, `skill_run`, `skill_list_files`, `skill_worker_run` |
| MCP | `mcp_list_servers`, `mcp_list_tools`, `mcp_call` |

Tool inputs use JSON Schema (`additionalProperties: false`), with risk levels ordered `read < write < ddl < destructive`. Command-private tools (such as `compose_report` and `submit_fix_plan`) are only available inside their command and are not counted among the 56 global tools.

### Capability catalog: making boundaries explicit

Beyond tools, the system prompt injects a **capability catalog** built from 14 contracts in `packages/core/src/capabilities/*.json`. Each contract declares what a feature is, which fields it requires, which states it has, and whether an Agent tool exists:

- Features with a tool: name the tool, parameters, and state; the model calls it directly.
- Features without a tool: compressed to "guide the user to Toolbox → X", with an explicit ban on inventing parameters or claiming completion.
- The same contract drives Agent prompts, REST parameter validation, and UI form rendering.

### Permissions: capabilities are gated

| Mode | Behavior |
|---|---|
| Read-only | All writes rejected; read-only connections are enforced server-side |
| Ask | Reads run directly; writes and DDL need approval; destructive operations always need approval |
| Auto | Reads, writes, and DDL pass automatically; destructive operations still need approval |
| Full-auto | Everything passes; destructive operations in production still require confirmation |

Approvals support "allow once / allow for this session / always allow." Destructive operations in production always go through approval; MCP write tools require approval by default, and approval signatures include the path / URL, so approving one file never authorizes another path.

### Context and memory

- **Session memory**: Sessions are persisted and automatically compacted into summaries when they grow too long; archived sessions can be restored at any time.
- **Long-term memory**: Seven types — facts, preferences, schema, episodes, procedures, glossary, and SQL examples. Hybrid lexical + scoped scoring retrieval; deduplication, decay, pinning, editing, and forgetting.
- **Agent context**: Per-database table / column enablement, business aliases, descriptions, value meanings, manual relationships, glossary, and example SQL. All of it is injected into prompts and directly improves answer accuracy.
- **Disabled-table guardrails**: Disabled tables are hidden from prompts, and object-level tools such as `run_sql`, `sample_rows`, `inspect_schema`, `profile_column`, and `manage_index` reject them at execution time; metadata enumeration is blocked too.
- **Large-schema retrieval**: Above 150 tables or 2,500 columns, candidate-table retrieval activates, selects tables for the question, and adds one hop of related tables instead of stuffing the entire database into the prompt.
- **SQL auto-repair**: On failure, the error, real column names, and edit-distance suggestions are fed back to the model for up to 2 automatic repairs; repaired SQL still goes through the full permission and approval path.
- **`/init` handoff document**: Scans the current database and generates `AI_DB.md`, which later conversations load automatically; generated sections refresh on every `/init`, while manually written sections are preserved.

### Models and reasoning

Model configuration is **provider-centric**, not model-centric:

- Configure an API endpoint and key once per provider, then attach multiple models to it;
- Each model can define context window, max output, image input, and reasoning effort;
- Switch the current model and effort from the bottom of the AI composer without leaving the workspace;
- Supports **Local (offline)**, **Anthropic Messages API**, and **OpenAI-compatible endpoints** (DeepSeek / Qwen / Ollama / vLLM, etc.);
- Keys are stored encrypted. Without a key, the built-in offline demo model still demonstrates queries, table creation, indexes, backups, exports, and memory.

### Execution guardrails

- The Bridge binds to `127.0.0.1` by default (LAN access can be enabled in Settings); mobile pairing issues revocable device tokens.
- Static SQL risk classification, automatic LIMIT, multi-statement statements disabled by default, and read-only enforcement.
- Automatic backup before destructive operations (configurable); every operation and approval is written to the audit log.
- Every write asks with a preview attached: a schema diff for DDL, and for UPDATE/DELETE the affected row count plus sample rows read under the same predicate. If the predicate cannot be isolated, the card states that and shows a whole-table upper bound instead of an invented number; large tables skip sampling rather than scanning.
- Skill scripts inherit only the variables they declare (`permissions.env`), plus what is needed to run — model API keys and connection secrets in the host environment never reach the child process; a declared-but-missing variable is reported as a warning instead of arriving empty.
- Read-only tool calls can run in parallel across connections when enabled in Settings; the same connection stays serial, and anything that writes, needs approval, or runs inside an open transaction falls back to the serial path.
- The Agent and manual operations share the same executor and policy layer; there is no bypass.
- Skills run in a declarative permission sandbox; external MCP processes require explicit configuration; the built-in filesystem / Git / Web servers enforce directory allowlists, domain restrictions, and size limits.

## Reports and command workflows

The Agent's main path is not only free-form chat. AiDB distills high-frequency business actions into commands: a command defines the goal and the deliverable, while the Agent gathers evidence from the real database, executes, and organizes the conclusion. Parameters are inferred from semantics, context, and the existing schema rather than stacked forms. Commands run inside the conversation on desktop; mobile provides equivalent command workflows.

A command is not a menu — it is a task contract that defines the risk ceiling, available tools, execution method, and final artifact. Every Agent run leaves steps, evidence, and a rerunnable result.

| Command | Purpose | Output |
|---|---|---|
| `/report` | Builds a conclusion-first business report for a topic, time range, and audience; numbers carry same-definition baselines | A report that can be saved, refreshed, and exported to Excel / PPT |
| `/compare` | Same-definition comparison across two periods, groups, queries, or data sources | Comparison conclusions, metrics, and charts |
| `/diff` | Schema differences between two databases and target-dialect DDL | A schema difference list that can be confirmed and synchronized |
| `/recon` | Row-level reconciliation between two sources, including SQL tables and Redis key spaces | Count / key-level / field-level differences with executable fixes |
| `/fix` | Database health audit, repair plan, and safe execution | Audit summary, risk grading, repair SQL, backup, and verification |
| `/ask` | Talk to the Agent directly without starting a command | Free-form Q&A |
| `/init` | Scans the current database and generates an `AI_DB.md` handoff document | Engines and scale, business map, core table handbook, join paths, metric definitions, performance pitfalls, and a full inventory |

![Agent forecast with method, fit quality, and interval](docs/screenshots/showcase/13-agent-forecast.png)

**Your own commands.** The same contract applies to commands defined in Settings → Agent: a name, an instruction written as a spec for the assistant, an optional default task for a bare `/name`, and two narrowing knobs — which tool groups may be used this turn, and a permission ceiling of `ask` or `read-only`. A user command can only tighten what the session already allows, never widen it, and it cannot take a built-in name. Machine-driven entries (paired devices, notification bots, scheduled benchmarks) do not resolve user templates at all: the template text is written by the local user, so an incoming message must not be able to schedule it. Definitions export and import as JSON for a team; an import validates every entry and skips invalid ones with a stated reason instead of rejecting the whole file.

Reports and artifacts are persisted:

- **Reports**: summary, 2–5 sections, per-section conclusions, metric baselines, charts, tables, and action items; save and rerun to refresh.
- **Artifacts**: reports, comparisons, schema diffs, reconciliations, and audits all have `artifact + run` history; every run's status and results are visible.
- **Export**: reports support XLSX / PPTX; installing the PPT Master Skill enables native AI-generated PPTX.
- **Scheduled runs**: artifacts can be bound to a fixed interval, rerun automatically, and push summaries to notification channels.
- **Audit loop**: every issue found by an audit or quality check comes with executable SQL that can open in the editor; repairs follow backup, dry-run, approval, and verification.

## The workbench

The workbench is not an accessory to the Agent — it is the reality the Agent reasons about. Connections, object tree, data, SQL, designer, dashboards, and reports form an execution surface the Agent can observe, operate, and verify; users start tasks, inspect the process, and take over results in the same interface.

### Welcome: home for the current database

![Welcome page: tables, audit summary, and AI suggestions for the current database](docs/screenshots/showcase/01-welcome.png)

The first screen is the workbench for the **current connection + current database**, not a global dashboard:

- **Current database header**: connection name, database name, engine, environment tag, read-only marker, table / view / estimated-row counts; multi-database connections can switch the current database in place.
- **What is in this database**: tables sorted by row count, with column counts, row counts, and no-primary-key markers; views are labeled separately.
- **Audit summary**: primary-key coverage / missing keys, empty tables, and row-estimate coverage, directly below the table list.
- **What you can do next**: clickable AI suggestions generated from the current schema (trends, grouped statistics, Top N, referential integrity, etc.) that open the Agent; a **shuffle** button refreshes them with candidates you have not seen yet.
- **AI shortcuts**: database audit, distill business definitions, new query, open dashboard; an empty database offers "let AI create tables."
- **Recently run**: recent queries filtered to the current database; click to load one into the SQL editor.
- **Scope separation**: the home page and the Agent each target their own database; when they differ, the UI says so and offers one-click alignment.

### Main workspace

The main workspace is a high-density, Navicat-style environment:

- **Ribbon**: connections, new query, tables, views, functions, users, other, query, backup, automation, models, and dashboards — 12 entry points.
- **Tabbed workspace**: data, query, designer, relationship diagram, and dashboard each get a tab; right-click to close, close others, or close all.
- **Command palette**: `⌘/Ctrl + K` to search or run commands, open connections, run backups, and switch themes.
- **Draggable layout**: the sidebar and AI panel can be resized and collapsed; the AI panel can expand to fullscreen and collapse back with the same button or `Esc`.
- **Status bar**: Bridge status, current connection and database, current tab, current model, and connection count.
- **Theme and language**: dark / light / follow system, Chinese / English switched instantly.
- **Auto-refresh**: the Bridge emits `schema_changed`; the object tree, data page, and designer invalidate and refresh after schema changes. When the designer detects a concurrent change, it offers to reload or keep local edits.

Common shortcuts:

| Shortcut | Action |
|---|---|
| `⌘/Ctrl + K` | Command palette |
| `⌘/Ctrl + T` | New query |
| `⌘/Ctrl + B` | Show / hide the connection sidebar |
| `⌘/Ctrl + Shift + A` | Show / hide the AI assistant |
| `⌘/Ctrl + Shift + L` | Focus the AI composer |
| `⌘/Ctrl + W` | Close the current tab |
| `⌘/Ctrl + ,` | Open settings |
| `F5` | Refresh the current connection schema |
| `⌘/Ctrl + Enter` | Run the current statement in the query page |

## Connections and engines

41 engines are not a support list — they are 41 places the Agent can enter. Connection definitions, protocol capabilities, read-only rules, and SSH boundaries are shared exactly between users and the Agent; the Agent gets no looser entry point.

The connection form switches default port, database field, SSL / SSH capability, and test method per engine.

- **Connection properties**: name, color, environment tag (DEV / STG / PROD), group, notes, read-only, SSL, and SSH tunnel (password or private key).
- **Credential security**: connection passwords, SSH private keys, model keys, notification webhooks, and MCP environment variables are encrypted with AES-256-GCM; list APIs return redacted information only.
- **Test connection**: validates driver, network, and authentication before saving.
- **Read-only connections**: writes are blocked by the Bridge server-side, for both the Agent and manual operations; the status bar and connection tree mark them.
- **Connection / database memory**: each connection remembers its last database and sidebar expansion state and restores them on switch; the app never expands or switches to a database the user did not choose.
- **No credential distribution**: mobile reads connection configuration only; database passwords and SSH private keys are never sent to the phone.

![New connection and engine catalog](docs/screenshots/showcase/02-engines.png)

### 41 supported engines

| Family | Engines |
|---|---|
| File / embedded | SQLite, DuckDB |
| MySQL protocol | MySQL, MariaDB, OceanBase, TiDB, PolarDB, TDSQL, GBase 8a, Apache Doris, StarRocks, GreatSQL, GoldenDB |
| PostgreSQL protocol | PostgreSQL, TimescaleDB, CockroachDB, KingbaseES, openGauss, GaussDB, HighGo, Vastbase, IvorySQL |
| Enterprise / columnar | SQL Server, Oracle (thin), ClickHouse, DM8 |
| Document | MongoDB |
| Key-value | Redis |
| Graph | Neo4j, Memgraph, FalkorDB, ArangoDB |
| Vector | Qdrant, Milvus, Weaviate |
| Search | Elasticsearch, OpenSearch |
| Wide-column | Cassandra, ScyllaDB |
| Time-series | TDengine, InfluxDB |

Protocol aliases reuse the same driver but keep their own default ports and capability boundaries: DM8 uses the official `dmdb`, DuckDB uses a file driver, and OceanBase currently connects in MySQL mode only. Object tree, query language, DDL, backup, user management, and transactions are trimmed per engine; unsupported features are explicitly disabled instead of offering a button that will fail.

> **The macOS Intel and Windows arm64 installers ship without the Oracle driver.** Upstream `node-oracledb` 26 publishes prebuilt bindings for `darwin-arm64` / `linux-arm64` / `linux-x64` / `win32-x64` only — there is no `darwin-x64` or `win32-arm64`. Thick mode loads the same binding, so installing Oracle Instant Client does not work around it. The Bridge reports engines that lack a binding for the current machine in `unavailableEngines` on `/health` and `/bootstrap`; the desktop app greys Oracle out in the new-connection dialog and states the reason instead of letting the connection fail later. The other 40 engines behave identically on those two builds.

### Non-relational workbenches

- **MongoDB**: collection browsing, sampled field inference, `collection / op / filter / pipeline` JSON queries, document writes, single-document editing, CSV import, collection and index creation/deletion, and TTL / unique / sparse indexes.
- **Redis**: DB index switching, SCAN key browsing, String / Hash / List / Set / ZSet viewing, command console, and key creation.
- **Cassandra / ScyllaDB**: keyspace / table browsing and a CQL console.
- **Neo4j / Memgraph / FalkorDB / ArangoDB**: node label and relationship type browsing, Cypher / AQL console, and a force-directed graph view.
- **Qdrant / Milvus / Weaviate**: collection and dimension browsing, vector search panels; collection lifecycle, payload indexes, and field expansion are exposed per engine capability.
- **Elasticsearch / OpenSearch**: index / mapping browsing, `_search` JSON DSL, document writes, and index management.
- **TDengine**: super-table / sub-table browsing and a SQL console.
- **InfluxDB**: InfluxDB 3 SQL queries and a line-protocol write panel.
- **PostgreSQL + pgvector**: vector search panel and embedding configuration.

## Object tree and database operations

The object tree is both the user's map and the Agent's directory. It organizes connections, databases, schemas, tables, views, functions, and backups into one navigable object model; whatever a user does through the context menu, the Agent does through the same objects and executor.

The tree is organized as **connection → database / schema → table / view**, with fixed entry points for functions / stored procedures, queries, and backups.

- **Fast location**: search connections or objects, collapse by group, and remember expansion state; tables and views are grouped separately, with estimated row counts shown directly in the tree. The **Tables** and **Views** folders have their own context menus (new table / new query, refresh) instead of falling back to a generic one.
- **Database context menu**: close, edit / create / drop database, new table, new query, command column, run SQL file, dump SQL, reverse engineer to model, open dashboard, find in database, refresh.
- **Table context menu**: open, new query, design, new table, rename, copy (structure only / structure + data), view DDL, create shortcut (Windows), print table, maintain, object information, set privileges, import / export wizard, truncate, drop, reverse engineer to model, AI explain, AI data quality.
- **View context menu**: data, new query, view DDL, print, drop view, AI explain this view.
- **Connection context menu**: edit, test, refresh, new database, new query, new table, design, relationship diagram, AI database audit, copy name, delete. Right-clicking the row and pressing its **…** button open the same menu.
- **Create / drop / rename database**: each entry appears only when the engine has a statement for it. MySQL / MariaDB have no rename; SQLite and DuckDB manage databases as files or `ATTACH`es and Oracle's `CREATE DATABASE` is instance-level, so none of them offer it; rename is available on the PostgreSQL family, SQL Server and ClickHouse. The statement generator in the bridge reads the same capability table, so the menu and the SQL cannot disagree.
- **Read-only connections**: database create / drop / rename entries are greyed out instead of opening a dialog that the server then rejects, and read-only databases carry a lock marker on their own node. The server-side block stays; only the misleading affordance is removed.
- **Entry points outside the tree**: new connection, relationship diagram, dashboard, and refresh at the bottom; the Ribbon items "Tables / Views / Functions / Users / Other / Automation" open the corresponding workspaces.

### Database and table operations

- **Table maintenance**: analyze, optimize, check, repair, and reclaim space, shown per engine capability.
- **DDL view and copy**: both tables and views expose their DDL.
- **Copy table**: structure only, or structure + data.
- **Truncate / drop**: dangerous operations require a second confirmation, and production forces approval.
- **Import / export wizard**: the data page supports import preview and column mapping; export supports CSV / JSON / SQL / XML / XLSX.
- **Backup and restore**: logical SQL dump; restore from Settings → Data & Backups; destructive operations can back up automatically (on by default). The dump script is parsed statement-by-statement (semantics-aware of quotes and comments) so restore survives multi-line JSON and embedded semicolons; views are dumped too; Oracle / DM / ClickHouse drop clauses and safe literals / no-argument functions are preserved as defaults.

## Data grid

![Data grid, filters, and row operations](docs/screenshots/showcase/03-data.png)

The data page is where users verify Agent results and where they edit data by hand. Both share the same pagination, filtering, sorting, and write semantics: when the Agent says "3 rows changed," the user can see those 3 rows in the same grid.

The data page is not a read-only table but a grid for everyday data maintenance:

- **Browsing**: row numbers, pagination, page size, record range and page number, double-click / form editing, text view, and form view (row-by-row editing).
- **Location**: WHERE filtering, a visual filter builder, a multi-column sort dialog, and safe single-row location by primary key.
- **Editing**: add row, delete row, multi-row selection, copy / paste (TSV), copy selected rows to the end of the table, batch delete, and find & replace (preview the match count before executing); batch insertion is chunked to stay inside engine parameter limits and capped per request.
- **Column management**: hide columns, restore all columns, and auto-fit column width and content.
- **Non-relational**: MongoDB document editing, Redis key-value panels, vector search, and line-protocol writes.
- **Import**: CSV / TSV / TXT / JSON / XML / XLSX, with delimiter, header row, preview, and column mapping; up to 5,000 rows per batch, inserted in bulk.
- **Export**: CSV / JSON / SQL / XML / XLSX; large tables export up to a configurable limit.
- **Print**: print preview, printable from the browser / Electron, or saved as PDF.
- **Error handling**: a failed write preserves the original error and the current edit state; data is never silently dropped; clearing a cell via the delete operation is the way to write empty, and typing an empty string does not silently drop the value.

## SQL workbench

![SQL query and chart](docs/screenshots/showcase/04-query.png)

![Chart rendered from the query result](docs/screenshots/showcase/05-chart.png)

SQL remains the hard currency of database work. AiDB does not hide SQL; it makes SQL a language the Agent and the user edit and verify together. Statements written by the Agent can return to the editor, and SQL selected by the user can be handed to the Agent for explanation or optimization at any time.

- **Editor**: CodeMirror 6 with dialect highlighting (SQLite / MySQL / PostgreSQL / SQL Server / Oracle / ClickHouse; standard SQL elsewhere) and autocomplete for the current connection's tables and columns.
- **Execution**: `⌘/Ctrl + Enter` runs the current statement, or only the selection when text is selected; full scripts, multiple result sets, and a messages panel; optional auto-LIMIT and multi-statement switches. Execution is cancellable, and closing the tab or switching away cancels the in-flight query on the server instead of leaving it running. Timeouts are enforced where the engine can do it server-side (`MAX_EXECUTION_TIME` on MySQL, `statement_timeout` on PostgreSQL, `maxTimeMS` on MongoDB) with a client-side watchdog as backstop.
- **Connection and database**: switch both inside the page, with completion based on the current database schema.
- **Transactions**: engines supporting `BEGIN / COMMIT / ROLLBACK` can start, commit, and roll back inside the page; the transaction stays on one Bridge-side connection.
- **Results**:
  - Table results with copy, multiple result sets, and export to CSV / JSON / SQL / XML / XLSX;
  - Chart results with bar / stacked bar / line / pie / scatter / heatmap / radar, X / Y switching, comparison columns, dual axes, CSV / PNG export, zoom, and the underlying SQL;
  - Graph database results automatically switch to a graph view;
  - Query results pin to the current database's dashboard in one click.
- **Assistance**: format SQL, execution plan, query history (search / favorite / reload), SQL snippet library, save / open `.sql` files, and a visual query builder.
- **AI Copilot**: with SQL selected, "AI explain" or "AI optimize" sends it to the Agent, which returns rewritten SQL, precise index DDL, and verification queries.
- **Multi-language modes**: MongoDB switches to MQL JSON, Redis to command mode, graph databases to Cypher / AQL, Cassandra to CQL, search to `_search` DSL, and vector databases to vector-search JSON; SQL-only tools are hidden.

## Table designer and relationship diagram

A schema change is not a single DDL statement; it is an engineering action that needs preview, confirmation, and pre-execution review. The designer turns columns, indexes, foreign keys, triggers, and options into a reviewable model, while the relationship diagram maps dependencies between tables.

- **Visual table design**: seven tabs — columns, indexes, foreign keys, triggers, options, comments, and SQL preview.
- **Live DDL preview**: changing a column, type, default, nullability, comment, or index generates target-dialect DDL in real time for review before execution.
- **Concurrent schema changes**: when an external change is detected, the designer offers to reload or keep local edits, preventing silent overwrites.
- **Relationship diagram**: a read-only ER view based on foreign keys, with schema cards and edges; click a table to open its data; export to SVG.
- **Model entry points**: reverse engineer to model from a connection / database / table context menu.

![Relationship diagram generated from foreign keys](docs/screenshots/showcase/06-relations.png)

## Dashboard

![A live dashboard for every database](docs/screenshots/showcase/07-dashboard.png)

The dashboard turns the Agent's analysis from a one-off answer into cards that stay observable. It stores SQL, not screenshots; opening it renders the last snapshot first, then reruns in the background so conclusions keep pace with the database.

The dashboard is a **frequently asked questions panel for this database**, not a BI canvas:

- **Per-database isolation**: scoped to `connectionId + database`, one board per database.
- **Live cards**: cards store SQL, not screenshots; opening renders the last result snapshot, then re-executes in the background.
- **AI drafts vs pinned cards**: AI-generated cards are drafts (`pinned = 0`) and can be discarded in bulk; user-pinned cards (`pinned = 1`) are never overwritten by AI.
- **Three sources**: ask AI for a batch, import from favorite queries, or write SQL manually; one sentence can generate a single card and a trial run.
- **Board controls**: all time / last 7 days / last 30 days / last 90 days / last year; scheduled refresh (5 minutes / 30 minutes / 2 hours / daily); per-card refresh, widen / narrow, pin, and delete.
- **Drag to reorder**: drag cards by their handle to rearrange; the layout persists, and ±1 buttons stay for keyboard access.
- **Export for reporting**: turn current card results into a paginated report (PPTX), or use `/report` for a fuller business report.
- **Read-only guardrails**: dashboard SQL must be read-only, auto-LIMIT applies, disabled tables are blocked at execution, and all card metadata is written only to `~/.aidb`, never to the target database.

## Toolbox

The toolbox lives under the Ribbon's "Other" tab; all 14 modules share the same Bridge and permission model. Each module has a capability contract declaring fields, types, constraints, and states, which simultaneously drives the Agent capability catalog, REST validation, and UI form rendering.

![Toolbox: 14 productivity modules behind one permission model](docs/screenshots/showcase/08-toolbox.png)

This means the Agent does not merely "see that these buttons exist"; it knows which parameters each module needs, which states it returns, and which actions the user must perform personally. Capability contracts separate "can the model use it" from "does the feature exist," preventing the model from inventing a nonexistent API.

| Module | Capability | Agent availability |
|---|---|---|
| Reports | Conclusion-first reports by topic, time range, and audience; save, refresh, export Excel / PPT | `/report` command + command-private tools |
| Database search | Full-text search across object names / comments and text data columns; open results directly | `search_objects` (object names only) |
| Query builder | Select tables, joins, columns, WHERE, sort, and row limit; generate SQL into the editor | No dedicated tool (`run_sql` equivalent) |
| Schema compare & sync | DDL diff between two connections, target-dialect SQL, execute after confirmation | `schema_diff` (comparison only) |
| Data comparison | Row-count + primary-key fingerprint differences; per-table replace sync | No dedicated tool (`recon_data` covers row-level reconciliation) |
| Data transfer | Copy table schema and data across connections, auto-create tables, append / clear-then-write; replace mode runs in a transaction and batch sizes adapt to the target columns | `transfer_data` |
| Data generation | Generate 1–5,000 test rows from column semantics, types, and foreign keys; preview then insert | `generate_data` |
| Data flow | Pull from an HTTP API or a SQL query, reshape with JSONPath / expressions, compute in embedded DuckDB or a JS / Python script, then write to a table or push to an API; preview a single step, keep an incremental bookmark | `manage_pipeline` |
| Server monitoring | Engine metrics and session list, refreshed every 10s; kill sessions | No |
| Automation | Scheduled SQL / backup / data-flow tasks, minimum 30s interval; run now, enable / disable, status | No |
| Users and privileges | Account / role lists, create, drop, grant | No |
| Data dictionary | Markdown / DDL / JSON export with column types, defaults, and comments | No |
| Advanced objects | Triggers / functions / stored procedures / sequences / events and their definitions | No |
| Agent context | Table / column enablement, business aliases, descriptions, manual relationships, and glossary | Read implicitly injected; writes intentionally not exposed |

Features without an Agent tool never let the model pretend to execute: the capability catalog requires it to guide the user to the corresponding toolbox module.

## Mobile

The Agent should not be pinned to the desktop. Mobile brings the same Agent to the phone through the Bridge: the same connections, sessions, memory, models, and permissions, so work can continue on a commute, in a meeting, or in the field.

Mobile is not a shrunken desktop — it is a complete pocket workspace.

<p align="center">
  <img src="docs/screenshots/showcase/17-mobile-chat.png" width="250" alt="Mobile AI conversation" />
  <img src="docs/screenshots/showcase/19-mobile-tools.png" width="250" alt="Mobile toolbox" />
  <img src="docs/screenshots/showcase/20-mobile-data.png" width="250" alt="Mobile data grid" />
</p>

- **Pairing**: QR code, 6-digit pairing code, `aidb://pair` deep link, native mDNS discovery / same-network scan; credentials live only in secure device storage.
- **Top-level navigation**: Chat / Data / Tools / Me.
- **Chat**: model and reasoning effort, permission mode, database switching, @ table references, image attachments, session search / rename / delete / archive, and memory CRUD.
- **Data**: connection + database selection, table / card views, horizontal scrolling for all columns, edit / delete by primary key, add rows, and pagination.
- **Tools (12 database tools)**: SQL query, table schema, import / export, backup, dashboards, database search, data dictionary, server monitoring, query history, audit log, reports and artifacts, and users and privileges.
- **SQL**: multi-statement switch, result table, export to CSV / JSON / XML / SQL / XLSX, and save as a dashboard card.
- **Table schema**: view columns / indexes, add columns, create / drop indexes, rename, truncate, drop table, and visual table creation.
- **Import / export**: CSV import; CSV / JSON / XML / SQL / XLSX export; web download and native sharing.
- **Backup**: backup list, back up now, and restore (with confirmation).
- **Dashboards**: card list, refresh, mini trends, and delete; card layout editing remains on desktop.
- **Reports and artifacts**: view spec / run results, export XLSX / PPTX, and delete.
- **Command workflows**: render data sources, parameters, enums / booleans from the command definition; start and poll for results.
- **Me**: connection list, memory, paired devices, theme (dark / light / follow system), language (Chinese / English), Skills / MCP switches, and unpair.
- **Charts**: bar / line / pie / scatter / heatmap / radar with the same palette and heatmap scale as desktop.
- **Read-only by default**: mobile starts in read-only mode and can switch explicitly; database credentials are never sent to the device.

> Browser QR scanning requires HTTPS (or localhost); for LAN HTTP pages, enter the Bridge address manually or put the Bridge behind a TLS reverse proxy.

## Settings

![Settings: model providers, model profiles, and embeddings](docs/screenshots/showcase/09b-settings-model.png)

Settings determine the Agent's field of view, force, and boundaries: which model thinks, how many steps it can take, whether it remembers automatically, whether it backs up before writes, which Skills and MCP servers are available, and where search results come from. This is not a preferences page — it is part of the Agent's behavior.

Settings has 11 sections:

| Section | Contents |
|---|---|
| Appearance | Dark / light / follow system, Chinese / English |
| Editor | Default row limit, query timeout, history retention count / days, multi-statement switch, auto-LIMIT |
| Models | Providers and multiple models, API endpoint / key, model profiles (context, output, images, reasoning effort), temperature, max steps, auto-memory, follow-up suggestions, backup before writes, large-schema retrieval, embeddings |
| Notifications and bots | Outbound Feishu, WeCom, DingTalk, Slack, Discord, Telegram, QQ (OneBot); inbound read-only Q&A for Feishu / OneBot |
| Agent Skills | Enable / disable, install, inspect files, run tasks, secrets, and output files |
| MCP and tools | stdio MCP servers, 3 built-in servers, and the Agent tool catalog |
| Capability contracts | Fields, states, and tool mappings for the 14 contracts |
| Web search | Enablement, keys, proxies, health telemetry, and probes for 12 search backends |
| Bridge | Mobile pairing QR code / code, paired devices, and revocation |
| Data and backups | Recent audit, export audit CSV, backup list, and restore |
| About | Version, license, and dependencies |

![Light theme](docs/screenshots/showcase/15-light.png)

## Integrations: notifications, Skills, MCP, web search

The Agent's value extends beyond the database. Notifications, Skills, MCP, and web search extend its reach into external systems while keeping permissions and audit inside the Bridge.

### Notifications and bots

- **7 outbound platforms**: Feishu, WeCom, DingTalk, Slack, Discord, Telegram, and QQ (OneBot HTTP).
- **Inbound read-only Q&A**: Feishu event callbacks and OneBot message events can trigger a read-only Agent and reply in place; WeCom inbound is not supported yet.
- **Scheduled reports**: after an artifact completes, a summary is sent to the bound channels; a failure in one channel does not affect the others.
- **Audit**: every send records `notification.send`.

### Agent Skills

- **Built-in skills**: report writing, SQL review, and data dictionary; installed automatically on first launch.
- **Import methods**: local directory, zip, Git repository, or npm package; each Skill contains a `SKILL.md`.
- **Execution**: the Skill Host provides a declarative sandbox for file I/O, processes, Python packages, and network permissions; Worker sub-agents, secret injection, and output files are supported.
- **PPT Master**: after installing the third-party Skill with one click, reports can generate native PPTX with brand templates and quality gates.
- **Switch**: Settings → Agent Skills master switch; when off, skills remain manageable but the Agent no longer receives Skill tools.

### MCP

- **External MCP servers**: stdio JSON-RPC, lazy start, process reuse; tool discovery and invocation are supported.
- **3 built-in servers**:
  - `builtin-filesystem`: directory allowlist, realpath validation, read/write limits; `grep_files` prefers ripgrep;
  - `builtin-git`: read-only `status / log / diff / show` with a fixed argument allowlist;
  - `builtin-web`: `fetch_url` / `web_search`, blocking loopback, private network, link-local, and cloud metadata addresses.
- **AiDB as an MCP server (local, outbound)**: no npm and no pairing code. Open **Settings → Local MCP client**, click **Enable local MCP**, and the UI mints a scoped device token (`mcp:readonly`, or controlled `mcp:write` if you tick *Allow writes*) and generates the client config — copy it into Claude Code / Claude Desktop / Cursor / Cline / Zed:

  ```json
  {
    "mcpServers": {
      "aidb": {
        "command": "C:\\Program Files\\AiDB Studio\\AiDB Studio.exe",
        "args": ["C:\\Program Files\\AiDB Studio\\resources\\electron\\mcp\\serve-entry.cjs"],
        "env": { "ELECTRON_RUN_AS_NODE": "1" }
      }
    }
  }
  ```

  Paths vary with the install dir — always use what **Copy config** produces. The packaged exe runs as a plain-Node stdio MCP server, so keep AiDB Studio running while the client reads data. Tools stay hard-scoped to a read-only allowlist (`run_sql` only passes SELECT) and the device can be revoked any time under Settings → Devices. Pairing codes remain only for the mobile app and the `aidb` CLI.
- **Tool catalog**: Settings → MCP and Tools lets you search and browse all 56 Agent tools by group, including their risk constraints.

### Web search

12 backends fan out concurrently:

- No key required: Exa, Parallel (MCP), Bing (RSS), DuckDuckGo (HTML, proxy required), SearXNG (self-hosted);
- Key required: Brave, Tavily, Serper, Mojeek, DeepSeek, Anthropic, OpenAI.

Result URLs are deduplicated and relevance-reranked; failures are isolated per backend; each backend has health telemetry and a one-click probe; failure reasons distinguish DNS, timeout, proxy, and other issues. Only Exa / Parallel / Bing are enabled by default after reachability testing; the rest can be enabled as needed.

## Installers

**当前是未签名构建**：签名需要每年购买的代码签名证书（Authenticode / Developer ID），本周期未购买，发布说明与下载页都如实写明而非假装签名。安装时系统会出一次「未知发布者」提示，属预期；放行步骤与校验和验证见下。每个安装器只带自己架构的原生绑定（DuckDB、node-oracledb），CI 逐包断言；两个例外见引擎章节。

Releases are published per operating system and architecture — six desktop combinations:

| System | Architecture | Files |
|---|---|---|
| Windows | x64 | `AiDB-Studio-<version>-x64-setup.exe` (NSIS) |
| Windows | arm64 | `AiDB-Studio-<version>-arm64-setup.exe` (NSIS) |
| macOS | Apple Silicon | `AiDB-Studio-<version>-arm64.dmg` |
| macOS | Intel | `AiDB-Studio-<version>-x64.dmg` |
| Linux | x64 | `AiDB-Studio-<version>-x86_64.AppImage` / `-amd64.deb` / `-x86_64.rpm` |
| Linux | arm64 | `AiDB-Studio-<version>-arm64.AppImage` / `-arm64.deb` / `-aarch64.rpm` |

- Windows on ARM can also run the x64 installer through the system emulator, and that build keeps the Oracle driver.
- Linux filenames follow distribution conventions (x64 shows up as `amd64` or `x86_64`, arm64 as `aarch64`). deb and rpm install through the package manager; the AppImage is portable but needs FUSE 2 — otherwise run it with `--appimage-extract-and-run`. A graphical session is required either way; WSL2 needs WSLg.
- Each installer carries only its own architecture's native bindings (DuckDB, node-oracledb), asserted per build in CI; the two exceptions are described in the engine section above.
- Desktop installers are currently **not code-signed**: the release environment holds no Authenticode or Developer ID certificate, and the workflow says so out loud instead of faking a signature. `WINDOWS_SIGNING.txt` / `MACOS_SIGNING.txt` state the SmartScreen ("More info" → "Run anyway") and Gatekeeper (right-click → Open, or `xattr -dr com.apple.quarantine`) steps, `signing-<platform>.json` records the policy, and every release ships `SHA256SUMS-<platform>` plus build-provenance attestations. Linux packages are never platform-code-signed; repository maintainers must re-sign deb/rpm packages. Injecting `WINDOWS_CSC_LINK_BASE64` / `APPLE_CSC_LINK_BASE64` (and the matching key, ID and notarization secrets) makes electron-builder sign again; flip `forceCodeSigning` back on at the same time.

**Verify a download** (the release page links each SHA256SUMS file; run the command in the folder where you saved the installer):

- Windows (PowerShell): `Get-FileHash AiDB-Studio-<version>-x64-setup.exe -Algorithm SHA256`, compare against the matching line in `SHA256SUMS-windows`.
- macOS (Terminal): `shasum -a 256 -c SHA256SUMS-macos`.
- Linux: `sha256sum -c SHA256SUMS-linux`.
- Any platform: `gh attestation verify <file> --repo keiskeies/ai-db`.

**First launch on macOS** (unsigned, Gatekeeper will block it once): right-click the app → **Open** → **Open**, or System Settings → Privacy & Security → **Open Anyway** (macOS 15+). Do NOT run `spctl --master-disable`. **First launch on Windows**: SmartScreen shows "Unknown publisher" → **More info** → **Run anyway**. The unsigned warning is expected, not a corrupt installer.

**macOS updates are manual** for unsigned builds: Settings → About → 版本更新, then download the new `.dmg` and re-open it; there is no in-place auto-update.

### Portable builds

Windows ships a **portable zip** (`AiDB-Studio-<version>-x64-portable.zip`) with the same NSIS installer content. Unzip to any folder and run `AiDB Studio.exe` — no administrator rights, no registry entries, and it never touches the Program Files install. User data still lives in `%APPDATA%\AiDB Studio`, so the uninstallable folder can be deleted freely without losing connections. For a fully self-contained run on a locked-down machine, extract it to a writable path and keep the whole folder together; there is no separate `data` directory inside because desktop apps keep their home in the user profile, unlike the CLI portable already described elsewhere. The Linux AppImage is similarly portable (needs FUSE 2, else run with `--appimage-extract-and-run`), and deb/rpm install through the distro's package manager.

### Package managers

Package-manager manifests are regenerated automatically on every release by the `package-managers` CI workflow from the published checksums, so the version and SHA-256 always match the latest GitHub Release. The manifests live in the `packaging/` branch and feed the official channels; until the corresponding PR is accepted upstream, use them directly:

| Channel | Install | Upgrade | Uninstall | Notes |
|---|---|---|---|---|
| macOS | `brew install --cask aidb-studio` | `brew upgrade --cask aidb-studio` | `brew uninstall --cask aidb-studio` | Cask always fetches the latest release; no in-app auto-update on macOS (unsigned builds are manual, see above) |
| Windows | `winget install keiskeies.AiDBStudio` | `winget upgrade keiskeies.AiDBStudio` | `winget uninstall keiskeies.AiDBStudio` | winget manifests are community-submitted; the CI bot updates `packaging/winget/` but publishing to the winget-pkgs profile is a separate manual step |
| Windows | `scoop install aidb-studio` | `scoop update aidb-studio` | `scoop uninstall aidb-studio` | Scoop is per-user; data persists in its own app data folder |
| Linux | `sudo apt install ./AiDB-Studio-<version>-amd64.deb` or `sudo dnf install ./AiDB-Studio-<version>-x86_64.rpm` | reinstall the newer package (dpkg/rpm handle it) | `sudo apt remove aidb-studio` / `sudo dnf remove aidb-studio` | deb/rpm are built in CI; AppImage needs no install |

Each channel's upgrade policy is the install form's default, not AiDB's own updater: NSIS and AppImage use electron-updater, package-manager installs follow the manager, and macOS is manual. The release workflow writes `SHA256SUMS-<platform>` next to every installer; verify before install with the `Get-FileHash` / `shasum -a 256 -c` / `sha256sum -c` commands above.

### Common install errors

| Symptom | Cause | Fix |
|---|---|---|
| macOS "…is damaged and can't be opened" | Gatekeeper quarantine on an unsigned build | right-click → Open → Open, or System Settings → Privacy & Security → Open Anyway; do **not** run `spctl --master-disable` |
| macOS "The application cannot be opened" on first run | same quarantine, older macOS wording | open from System Settings → Privacy & Security, then "Open Anyway" |
| Windows SmartScreen "Windows protected your PC" | unsigned installer | More info → Run anyway |
| Windows install "A file is missing" / 0x8007xxxx | download interrupted | re-download and `Get-FileHash` the file against `SHA256SUMS-windows`; check the exact file name |
| AppImage "cannot find 'libfuse.so.2'" | FUSE 2 missing | `sudo apt install libfuse2` (Debian/Ubuntu) or run `--appimage-extract-and-run` |
| deb install "dependency is not satisfiable: libgtk-3-0" | minimal container missing GUI deps | install the distro's GNOME/GTK3 runtime; a graphical session and WSLg for WSL2 are required |
| rpm install "wrong architecture" | downloaded the ARM64 `.rpm` on x86_64 | download the `x86_64` (note: x64 shows as `amd64`/`x86_64`), arm64 as `aarch64` |
| `winget`/`scoop`/`brew` report an old version | the channel manifest not yet updated for the newest release | re-run the sync workflow on the release tag, or install the direct installer and verify its checksum |
| macOS reports a newer version already installed after `brew upgrade` | Homebrew cask compares the bundled version | brew updates the cask to the latest release manifest; if it still lags, open Settings → About → 版本更新 |

## Release notes

每个版本的用户可见变化按「用户能感知的变化」组织在 [docs/CHANGELOG.md](./docs/CHANGELOG.md)，不是 commit 罗列：例如「现在 Agent 能帮你新建连接并探测引擎」「单手即可核对安装包校验和」。发布流水线会把对应版本的小节自动注入 GitHub Release Notes，缺该小节时发版直接失败。

- Android ships as a universal `AiDB-Studio-<version>-android.apk`, built in CI with Gradle from `apps/mobile/android`. Without the five `ANDROID_*` release secrets, CI signs it with the standard Android debug key tracked at `apps/mobile/android/app/debug.keystore` — sideload and tester updates only, not a Google Play upload, and existing installs must be reinstalled once a real upload key arrives. All five secrets are read together or not at all; with them, CI rejects the debug alias, requires a non-debuggable APK, and verifies the single signer certificate fingerprint.
- iOS is built through the EAS `preview` profile (internal distribution) and attached to the release only after CI verifies the bundle/version, the Apple certificate signature, the embedded provisioning profile, and the signed entitlements. The 2026-11-26 build showed the EAS-managed certificate is **`iPhone Distribution`** (the legacy Distribution name), so CI now accepts the old and new Distribution/Development names and reads the actual provisioning type (Ad Hoc device-limited vs. App Store) out of the embedded profile, recording it in `signing-ios.json` and `IOS_DISTRIBUTION.txt`. The IPA is built with `distribution: internal`, so it is **not notarized**; install it on registered devices (or submit it to App Store Connect with `eas submit -p ios`). EAS will not use an unvalidated Distribution certificate in non-interactive mode, so `--profile production` still needs an App Store Connect API key. Missing `EXPO_TOKEN` or invalid signing fails the release instead of silently skipping it.

### Mobile builds

- **Android** is built by CI (`./gradlew assembleRelease`) from the committed native project — no Expo account is needed for the Gradle job. The APK covers all four ABIs. Release signing comes from the five `ANDROID_*` release secrets; while they are absent, the release is signed with the tracked standard debug key (sideload only). Gradle's `validateReleaseSigning` still fails closed for any local build that tries to ship a release artifact without credentials. Google Play applies the configured app-signing key after upload. Versions come from `apps/mobile/app.json`: `versionName` is its `version`. For a local Play bundle with the same release signing configuration, run `npm --workspace apps/mobile run build:android:release` (Android SDK, JDK 17, and signing properties are required).
- **iOS** uses EAS remote credentials. The release workflow runs `eas build -p ios --profile preview` (`distribution: internal`): EAS refuses to use an unvalidated Distribution certificate in non-interactive mode, so `--profile production` cannot obtain credentials in CI. The IPA comes back signed by the EAS-managed `iPhone Distribution` certificate; CI then reads the embedded profile and reports whether it is Ad Hoc (device-limited) or an App Store profile, so the release notes, `signing-ios.json`, and `IOS_DISTRIBUTION.txt` describe the actual artifact instead of an assumption. To make the release directly installable outside registered devices, notarize through a Developer ID pipeline; to publish to the store, add an App Store Connect API key to the EAS project and switch the profile back to `production`, then restore the App Store assertions in the release notes and staging checks. Add the access token as the protected `EXPO_TOKEN` repository secret; CI independently inspects the IPA before publishing it. Submission to the store remains a separate `eas submit -p ios` step.
- Local runs: `npm --workspace apps/mobile run android` (and `run ios`, which needs macOS + Xcode).

### Checking for updates

Settings → About has a version card that asks GitHub for the newest release and then either installs it or points at the release page, depending on how the app was installed.

| Install form | Behaviour | Why |
|---|---|---|
| Windows (NSIS) | Downloads and installs silently, with differential download (`latest.yml` + blockmap — usually tens of KB instead of the full installer) | The installer supports `/S` and the install directory is writable |
| Linux (AppImage) | Same, using `latest-linux.yml` / `latest-linux-arm64.yml` | Only the AppImage can replace itself |
| Linux (deb / rpm) | Opens the release page | `/opt` belongs to the package manager |
| macOS | Opens the release page | macOS updates use the release page rather than in-place Squirrel replacement |
| Dev mode / web | Version check only | No `app-update.yml`, and no installed bundle to swap |

Auto-update relies on `latest*.yml` in the release (version, file name, sha512). Windows metadata carries no architecture suffix, so arm64 uses a separate `latest-arm64.yml` channel and the client picks the file matching `process.arch`; on Linux electron-updater appends `-linux-arm64` itself. Installer file names use hyphens throughout (`AiDB-Studio-...`): electron-builder rewrites spaces to `-` when writing the metadata, while GitHub rewrites them to `.` on upload, and the mismatch would 404 the download URL.

## Architecture

```
apps/desktop     Electron 45 + React 18 + Vite 6 (also runs in a plain browser)
apps/gateway     Bridge: drivers, metadata database, REST / SSE / WS, Agent host, scheduler
apps/mobile      Expo SDK 58 / React Native 0.88 / React 19 (Android / iOS / Web)
packages/core    Platform-agnostic core: SQL classification and dialects, DDL, Agent runtime, tools, permissions, memory, providers, capability contracts
docs/            Design documents, verification reports, screenshots
scripts/         Documentation contracts, seed data, E2E, QA, standalone MCP server
```

- **Bridge**: the local gateway managing connections, drivers, metadata, executor, and the Agent runtime; bundled with desktop and deployable independently.
- **Metadata**: `~/.aidb/aidb.db` by default (connections, sessions, memory, artifacts, dashboards, audit, Skills, MCP, notifications, devices); sample databases in `~/.aidb/demo`; exports and backups in `~/.aidb/exports` / `~/.aidb/backups`.
- **Transport**: REST + SSE (desktop / web) + WebSocket (mobile and schema-change events).
- **Execution**: manual operations, Agent tools, command workflows, dashboards, and reports share the same ConnectionManager / ToolExecutor / policy layer.
- **Mobile**: never connects to databases directly; it reaches the Bridge over REST / WS, and connection credentials stay in the Bridge.

Deploy the Bridge independently with Docker:

```bash
docker build -f apps/gateway/Dockerfile -t aidb-bridge .
docker run -p 8787:8787 -v aidb-data:/data \
  -e AIDB_TOKEN=change-me \
  -e AIDB_PUBLIC_URL=https://db.example.com \
  aidb-bridge
```

## Commands

| Command | Description |
|---|---|
| `npm run dev` | Bridge (tsx hot reload) + Vite UI |
| `npm run dev:desktop` | Bridge + Vite + Electron |
| `npm run seed` | Create / validate the built-in sample SQLite database |
| `npm run seed:business` | Generate a retail business database and mirror (with schema drift and row-level differences) |
| `npm run typecheck` | Typecheck all four workspaces |
| `npm test` | Core unit tests + Bridge integration tests |
| `npm run build` | Core / Bridge bundle / desktop UI / mobile web |
| `npm run build:desktop` | Electron installer (Windows NSIS / macOS dmg / Linux AppImage + deb + rpm, x64 and arm64 each) |
| `npm run build:mobile` | Expo web export |
| `npm run e2e` | Headless browser: desktop web + mobile web + Electron shell |
| `npm run verify:docs` | Design document contracts |
| `npm run verify:controls` | Form control audit |
| `npm run verify` | Docs contracts → controls → types → tests → build → E2E |
| `npm run bench` | Agent accuracy benchmark |

## Security model

AiDB builds security into the Agent rather than patching it afterward. Read-only mode, approvals, backups, and audit are hard executor boundaries, not prompt-level suggestions.

- **Network boundary**: the Bridge binds to `127.0.0.1` by default; mobile exchanges a 6-digit pairing code for a revocable device token; `/pair/claim` is rate-limited by source. The LAN access toggle in Settings only widens reachability (binding `0.0.0.0`) — unauthorized requests still get 401, and the CORS/WebSocket origin allowlist is not relaxed by it.
- **Credentials**: connection passwords, SSH private keys, model keys, webhooks, and MCP environment variables use AES-256-GCM; a standalone Bridge derives its key from `AIDB_SECRET`.
- **Database boundary**: read-only connections are enforced server-side; SQL is statically classified; auto-LIMIT applies; multi-statement requests are denied by default; destructive operations in production require approval.
- **Agent boundary**: no shell; filesystem restricted by directory allowlists; network limited to model APIs / search backends / web MCP; every tool call passes through the policy layer.
- **Skill / MCP boundary**: Skills run in a declarative permission sandbox; external MCP servers require explicit configuration; the built-in filesystem / git / web servers enforce path, command, domain, and size limits.
- **Traceability**: manual and Agent operations both write to the audit log; approvals, duration, risk level, and affected SQL are searchable and exportable to CSV.

Reverse proxy example (Nginx forwarding `https://db.example.com` to `127.0.0.1:8787`):

```nginx
location / {
  proxy_pass http://127.0.0.1:8787;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_read_timeout 900s;
  proxy_buffering off; # Agent SSE stream
}
```

When starting the Bridge, set `AIDB_PUBLIC_URL=https://db.example.com` so pairing QR codes and suggested addresses use the public URL directly.

## Design boundaries

- AiDB Studio is a Navicat-style database client, not a BI platform: dashboards are per-database question panels, without a free-form drag canvas, drill-down linking, or cross-source JOINs.
- Mobile is a pocket workspace: connection credentials are never distributed, and complex layout editing and some administration capabilities remain on desktop.
- Graph, vector, search, time-series, and wide-column engines work in their own query languages rather than forcing SQL semantics; unsupported DDL, backup, and user management are disabled.
- Data edits currently commit immediately; cross-request transactions use `BEGIN / COMMIT / ROLLBACK` on engines that support them.
- Desktop installers are produced per system and architecture (Windows / macOS / Linux × x64 / arm64); the macOS Intel and Windows arm64 builds ship without the Oracle driver, see the engine section above. The Android APK is built by CI and attached to every release; the iOS IPA goes through EAS and is attached when `EXPO_TOKEN` is configured.

## Design documents

- [Product overview](docs/00-product-overview.md)
- [Technical architecture](docs/01-tech-architecture.md)
- [Feature specification](docs/02-feature-spec.md)
- [UI/UX design](docs/03-ui-ux-design.md)
- [AI Agent design](docs/04-ai-agent-design.md)
- [Data model and protocol](docs/05-data-and-api.md)
- [Delivery and verification](docs/06-delivery-and-verification.md)
- [Verification report](docs/07-verification-report.md)
- [Agent accuracy plan](docs/08-agent-accuracy-plan.md)
- [Multi-engine architecture](docs/09-multi-engine.md)
- [Real MySQL read-only regression](docs/10-real-mysql-readonly-regression.md)
- [Command-driven Agent workflows](docs/11-command-workflows.md)
- [Bots and MCP plugins](docs/12-bots-and-mcp.md)
- [Skill Host design](docs/13-skill-host-plan.md)
- [Dashboard design](docs/14-dashboard-design.md)
- [Command scoping](docs/15-command-scoping.md)
- [Capability contracts](docs/16-capability-contract.md)
- [Welcome page design](docs/17-welcome-home-design.md)
- [Home / Agent decoupling](docs/18-agent-home-decoupling.md)
- [Schema change events](docs/19-schema-change-events.md)
- [Table detail tiers](docs/20-table-tier-detail-allocation.md)

## License

[MIT](./LICENSE) © 2026 AiDB
