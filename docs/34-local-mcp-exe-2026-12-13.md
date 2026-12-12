# 本机 MCP 直连（`AiDB Studio.exe --mcp`）设计

> 版本基线：对应应用 0.0.13（未发布）
> 状态：已实现（0.0.13）
> 关联：docs/05、docs/12 §5、docs/31、docs/28 D4

## 0. 背景与动机

现状是「AiDB 作为出站 MCP Server」必须经 npm 安装一个独立的 Node 包
`@aidb-studio/aidb-studio`，用户要开终端跑 `npx -y ... pair` 输入 6 位码，再在
MCP 客户端配置里写 `command: npx / args: [...@aidb-studio/aidb-studio]`。

结论：MCP 是**本地软件的能力**，不需要远程分发。改为「本机 exe 直连 + 设置页一键接入」
这一条主路径，下线 npm 包与 MCP 验证码。远程/CI 场景走已有的 `aidb` CLI（纯 REST，
不需要 MCP 协议）。

### 已实测的技术前提（2026-12-13 本机）

用**已安装的正式版** `C:\Program Files\AiDB Studio\AiDB Studio.exe` 配
`ELECTRON_RUN_AS_NODE=1` 跑一段 stdio JSON-RPC server 脚本，父进程经管道拉起：
stdout 只收到两条干净的 JSON-RPC 行，无任何 Chromium/Electron 噪声，stderr 只有
脚本自己的日志，进程正常退出（exit 0）。→ **Electron 打包的 GUI 子系统 exe 作为
stdio MCP server 输出干净**，`--mcp` 模式成立。

## 1. 目标与非目标

**目标**

1. `AiDB Studio.exe --mcp [--allow-write]`：以 stdio 运行只读 MCP Server，复用现有
   只读工具白名单（18 项，其中 `recon_data` 因持久副作用对 MCP 隐藏，实见 17）/ `mcp:readonly` `mcp:write`
   scope 语义，网关鉴权白名单不变。
2. 桌面端 **设置 → MCP 与工具 → MCP 客户端** 增加「本机接入」卡片：**一键**生成本机 MCP
   设备凭据并落盘，展示可复制的客户端配置（含完整 exe 路径与 `--mcp`）+ 复制指令
   （喂给 AI 客户端让它自己写配置，对齐 Argus）。
3. **MCP 不使用验证码**：验证码只保留给移动端远程连接（`/pair/*`）与 CLI（`/pair/cli/*`）；
   删除 `/pair/mcp/start`、`/pair/mcp/claim`。
4. 删除 npm 包 `@aidb-studio/aidb-studio` 的发布与文档，server/pair/credentials 代码
   并入桌面端。
5. `aidb mcp` 子命令删除（`aidb` CLI 保留，只服务脚本/CI 的 REST 用法）。

**非目标**

- 不改网关鉴权对 `mcp:readonly`/`mcp:write` 的工具白名单与 scope 判定（安全边界不动）。
- 不做远程 Bridge 的 MCP（远程用户继续用 `aidb` CLI）。
- `--mcp` 不自动拉起桌面端 GUI（对齐 Argus：「客户端读取数据时 APP 需保持运行」）。
- 不改移动端 `/pair/start` + `/pair/claim`、CLI `/pair/cli/*` 的既有行为。

## 2. 运行时形态

`--mcp` 是一个**瘦 stdio 客户端**，不监听端口、不起 Bridge、不需要 GUI 窗口：

```
MCP 客户端 ──stdio JSON-RPC──▶ AiDB Studio.exe --mcp ──HTTP(Bearer 设备令牌)──▶ Bridge(:28787)
                                     │ 读 %APPDATA%\@aidb\desktop\mcp-credentials.json
                                     └ Bridge 不在运行 → stderr 明确提示「请先启动 AiDB Studio」并退出 1
```

- 与 Argus 对齐：MCP 客户端拉起的是**软件本尊**，不是另装的第三方包。
- 读取的数据以 Bridge 为准（Bridge 才是唯一存连接/凭据/数据的地方），所以要求 Bridge
  在运行；这正是 `--mcp` 复用现有鉴权白名单的前提。启动时先探 `GET /api/health`，
  失败即报错退出（带可读提示），不自行拉起 GUI。
- `--mcp` 进程与 GUI 主进程是两个独立进程（互不干扰）。单实例锁只在 GUI 主进程生效，
  `--mcp` 走 `ELECTRON_RUN_AS_NODE` 分支，不参与 GUI 单实例锁、不弹窗。

### Electron 入口分派（`electron/main.cjs` 顶部，`app.whenReady` 之前）

```
if (process.argv includes '--mcp') {
  // 纯 Node 方式跑 server；不初始化 BrowserWindow / 单实例锁 / 菜单
  require('./mcp/server.cjs').run({ allowWrite: process.argv.includes('--allow-write') });
  return;
}
```

`--mcp` 下 `process.execPath` 即本 exe；server 只依赖 `node:readline`/`node:fs`/`fetch`，
不发生 Chromium 输出（已实测）。凭据路径与 Bridge 地址解析在 `mcp/credentials.cjs`（§4）。

## 3. 首次接入：本机一键（**无验证码**）

MCP 验证码取消。本机接入完全在设置页一键完成，用户不碰终端、不输码。

1. 设置 → MCP 与工具 → **MCP 客户端** 卡片点「启用本机 MCP」（可选「允许受控写」）。
2. 渲染层 → 主进程 IPC `mcp:enable-local({ allowWrite })`。主进程**用自身 admin 主令牌**
   直接调网关新端点 `POST /api/devices/mcp`（见下），由网关在 devices 表**直接创建**一条
   `scope = mcp:readonly`（勾选写则 `mcp:write`）的设备，一次性返回 `{ token, device }`。
   —— 不经过任何配对码/码池。
3. 主进程把 `{ url, token, deviceId, pairedAt, scope }` 写入 `mcp-credentials.json`
   （0600，桌面端 userData 目录），返回给渲染层：
   - **客户端配置**（可复制）：
     ```json
     { "mcpServers": { "aidb": { "command": "C:\\Program Files\\AiDB Studio\\AiDB Studio.exe", "args": ["C:\\Program Files\\AiDB Studio\\resources\\electron\\mcp\\serve-entry.cjs"], "env": { "ELECTRON_RUN_AS_NODE": "1" } } } }
     ```
     exe 路径取 `process.execPath`（打包态即真实安装路径），`args[0]` 是 asar 外的
     `resources\electron\mcp\serve-entry.cjs` 绝对路径（见文末实现备注），写模式追加 `"--allow-write"`。
   - **复制指令**（对齐 Argus，中英可本地化）：一段说明，粘给 AI 客户端让其自行写入
     MCP 配置并重载。
4. 卡片显示「已接入 · 设备名 · N 个工具 · 吊销」；再次点击可「重新生成」（先吊销旧 MCP 设备
   再建新的，避免设备列表堆积）。吊销走现有 `DELETE /api/devices/:id`，立即生效。

### 网关新端点 `POST /api/devices/mcp`（admin-only）

- 鉴权：仅 `res.locals.device.scope === 'admin'`（主令牌）。`features.mcp=false` 时 403。
- 入参：`{ allowWrite?: boolean, name?: string, platform?: string }`。
- 动作：`store.createDevice({ name, platform, tokenHash: hashToken(token), scope:
  allowWrite ? 'mcp:write' : 'mcp:readonly' })`，`token` 用 `randomToken(32)` 生成，
  **明文 token 只在响应里返回一次**，库里只存 SHA-256 hash（与现有设备一致）。
- 响应：`{ token, device }`。
- 审计/记录：与设备创建同源，可在 设置 → 设备 列出、吊销。
- **删除**：`POST /pair/mcp/start`、`POST /pair/mcp/claim` 及其码池与隔离测试。

> 为什么不用「主进程直写 SQLite」：device 表由网关进程持有（`node:sqlite`），桌面主进程
> 不直接写库；走受 admin 令牌保护的 HTTP 端点，权限与审计都复用现有边界。

## 4. 代码落位与包处置

| 现状 | 改为 |
|---|---|
| `packages/aidb-mcp/bin/{server,pair,credentials,aidb-mcp}.mjs` | 迁入 `apps/desktop/electron/mcp/{server.cjs,credentials.cjs}`（ESM→CJS 直译，零依赖）。`pair.mjs` 不需要迁（无验证码）；一键落盘用 `credentials.cjs` 的写函数。 |
| `packages/aidb-mcp/test/*.test.mjs` | `stdio`/`credentials` 迁入 `apps/desktop/electron/mcp/*.test.cjs` 并入桌面端 CJS 测试 allowlist；`pair.test.mjs`/`pair-e2e.test.mjs` 删除（无码） |
| `packages/aidb-mcp/` 整目录 | **删除**（含 package.json / README） |
| `scripts/aidb-mcp-server.mjs`（gateway 测试引用的等价入口） | 改为转发布局：`require('../../apps/desktop/electron/mcp/server.cjs')` 的纯 Node 垫片（server 纯 Node 可跑） |
| `packages/aidb-cli/bin/aidb.mjs` 的 `mcp` 分支 | 删除；USAGE 去掉 `aidb mcp` 行 |
| `apps/gateway/src/routes/pairing.ts` | 删 `startPair(...forMcp)` 的 MCP 调用与两条 `/pair/mcp/*` 路由；保留移动端/CLI 配对 |
| `apps/gateway/src/routes.ts`（或 devices 路由处） | 新增 `POST /devices/mcp`（admin-only，§3） |
| `apps/desktop/src/lib/api.ts` | 删 `pairMcpStart`；新增 `mcpEnableLocal`/`mcpRevoke`（或经 IPC） |
| `apps/desktop/src/store.ts` + `SettingsModal.tsx` | 删 `mcpPairing` 状态与倒计时码 UI；改为「本机接入」卡片 + 一键/重新生成/吊销/复制 |
| `apps/desktop/electron/preload.cjs` + `main.cjs` | 新 IPC `mcp:enable-local`（主进程调 `/devices/mcp` + 写凭据文件） |
| `package.json` workspaces / root `test` | 删目录即从 workspace 消失；root `test` 去掉该 workspace run |
| `.github/workflows/publish-mcp.yml` | 删除 |
| `scripts/workflows.test.mjs` 的 MCP 包断言 | 删除该 test 段 |
| `apps/gateway/Dockerfile` + `dockerfile.test.ts` 的 `packages/aidb-mcp/package.json` COPY 断言 | 去掉该 manifest 行 |
| npm 已发布包 `@aidb-studio/aidb-studio` | `npm deprecate` 标弃用并指引到桌面端（**不 unpublish**；维护者手动一次） |

### 打包（electron-builder.yml）

- `mcp/*.cjs` 由 `electron/**/*`（`files` 已包含）打进 asar，无需额外 extraResources。
- `main.cjs` 的 `--mcp` 分派在 `app.whenReady` 之前；asar 内 `require('./mcp/server.cjs')` 正常。
- 校验：打包后 `AiDB Studio.exe --mcp` 用真实 JSON-RPC 喂 `initialize`/`tools/list`/
  `tools/call`，断言 stdout 干净、工具白名单与旧 npm 版一致。

## 5. 凭据与安全

- 设备令牌 `scope = mcp:readonly`（或 `mcp:write`），网关鉴权中间件只放行
  `GET /health`、`GET /agent/tools?for=mcp`、`POST /agent/tools/:name`。**不改**（仅删除码端点）。
- 新端点 `POST /devices/mcp` 仅 admin 主令牌可调，且受 `features.mcp` 门控；明文 token 只
  返回一次，库里只存 hash。
- **凭据路径**：改到桌面端 userData 下 `mcp-credentials.json`（打包态
  `%APPDATA%\@aidb\desktop\mcp-credentials.json`），与 GUI 数据同目录，随升级保留。旧 npm 版
  `%APPDATA%\aidb-mcp\credentials.json` 不再读取（留着无害）。
- 文件权限 0600、目录 0700；`--mcp` 拒绝退回 `AIDB_TOKEN` 主令牌。
- 一键接入用主进程内部、admin 主令牌；主令牌不写入任何客户端可见文件。
- 设备可吊销，立即生效；一键接入建的是**独立设备**，与移动端/CLI 设备互不影响；
  「重新生成」先吊销旧的再建新的，避免堆积。

## 6. 文档与契约同步（verify:docs / terms / i18n 门禁）

- `docs/05-data-and-api.md`：删除 `/pair/mcp/start`、`/pair/mcp/claim` 两行；新增
  `POST /devices/mcp` 行（admin、scope、响应）。
- `docs/12-bots-and-mcp.md` §5：整段改为「本机 exe `--mcp` + 设置页一键接入」；删除 npx 与
  6 位码 MCP 说明；写明「验证码仅用于移动端远程连接与 CLI」。
- `docs/31-aidb-cli.md`：删除 `aidb mcp` 相关段落，明确 CLI 只服务 REST。
- `docs/25-architecture-refactor-2026-11-20.md`：删除/改写提及 `packages/aidb-mcp` 与
  `/pair/mcp/*` 的地方。
- `docs/28` D4、`docs/CHANGELOG.md`：补 0.0.13 用户可感知变更「本机 MCP 直连，无需 npm / 无需验证码」。
- `README.md` + 20 个语言 README + `README.zh-CN.md`：MCP 段落改为 `"AiDB Studio.exe" --mcp`
  一键接入（含设置页「复制配置/复制指令」）；删所有 `npx -y @aidb-studio/aidb-studio`。
- `CLAUDE.md`：架构图 `packages/aidb-mcp` 行删除/改写；workspaces 名字列表去掉该包。
- i18n：删除含 npx 的 `mcpPairHint`/`mcpPairing` 码相关键，新增「本机接入 / 一键启用 /
  复制配置 / 复制指令 / 重新生成 / 已接入」，跑 `npm run i18n:extract` 同步 20 语言。
- 术语遵守 `docs/29`。

## 7. 测试计划

| 层 | 用例 |
|---|---|
| server（纯 Node） | 迁入 `stdio.test.mjs`：spawn server.cjs 喂 `initialize`/`tools/list`/`tools/call`，断言只读白名单成员（实见 17 工具：18 项白名单减去持久副作用的 `recon_data`）、`run_sql` 仅 SELECT、`AIDB_TOKEN` 不可回退、Bridge 不在时报错退出 |
| credentials | `credentials.test.mjs`：0600、损坏报错、原子写 |
| gateway 新端点 | 新增用例：`POST /devices/mcp` 仅 admin 可调、`features.mcp=false` 403、只读/写 scope 正确、token 只回一次且库中为 hash、设备可列可吊销 |
| gateway 删除 | 删 `pair-mcp-isolation.test.ts`；`mcp-readonly-scope`/`mcp-server`/`pairing` 测试里去掉对 `/pair/mcp/*` 的依赖（后端到端改走新端点直建设备） |
| exe 打包烟测 | 打包后 `AiDB Studio.exe --mcp` 管道喂 JSON-RPC，断言 stdout 干净 + 工具集一致 |
| UI 一键接入 | e2e：设置 → MCP →「启用本机 MCP」→ 断言「已接入」、配置 JSON 含 `--mcp`、复制指令可见、设备列表新增、吊销后消失、「重新生成」不叠加设备 |
| 门禁 | `verify:docs`/`verify:terms`/`verify:i18n`/`workflows.test.mjs`（删 MCP 包断言）/`dockerfile.test.ts` |

## 8. 分阶段落地

1. **网关**：新增 `POST /devices/mcp`（admin）、删 `/pair/mcp/*` 两路由与隔离测试；补用例。
2. **代码迁移**：mjs→cjs 搬入 `electron/mcp/`，迁 server/credentials 测试，gateway `mcp-server.test.ts`
   改指向；删 `packages/aidb-mcp`、旧转发脚本、`aidb mcp` 分支。
3. **exe `--mcp` 分派** + 本地 `build:desktop` 打包烟测（先实测 exe --mcp stdout 干净）。
4. **UI 一键接入**：IPC `mcp:enable-local` + 卡片（配置/指令/受控写/重新生成/吊销）+ i18n。
5. **文档/契约/README**：docs/05、12、31、25、28、CHANGELOG、CLAUDE.md、21 个 README、i18n。
6. **删发布链路**：`publish-mcp.yml`、workflows.test 段、root test、Dockerfile manifest；
   维护者 `npm deprecate` 旧包。
7. **收尾**：`npm run verify:ci` 全绿；本地 `build:desktop` + exe --mcp 真机烟测 + e2e。

## 9. 风险与取舍

- **删 MCP 验证码端点**：旧 npm 包若仍想重新配对将失败——与「MCP 只做本地、远程用 CLI」
  一致；已配对的旧凭据仍有效直到吊销。文档写清迁移。
- **exe 路径含空格**：配置里 `command` 是整串路径，JSON 转义由界面复制生成，避免手写漏引号。
- **`--mcp` 与 GUI 并发**：两进程读同一 Bridge，MCP 只读、GUI 主令牌管理，互不争锁。
- **打包后 server 依赖**：仅 Node 内置模块，asar 内可跑；不进 GUI 单实例锁。
- **远程 MCP**：明确不支持（非目标），远程用 `aidb` CLI；将来要则另立设计。

## 10. 实现备注（0.0.13 落地时）

- **最终形态 = run-as-node，GUI `--mcp` 已证伪（R5）**：不带 `ELECTRON_RUN_AS_NODE` 的
  GUI 子系统 exe 经管道拉起时，stdin 的异步事件不送达主进程，`--mcp` 分派收不到
  JSON-RPC 请求（打包烟测实证 SMOKE_FAIL/超时）。因此 shipped 配置一律是 run-as-node：
  MCP 客户端以 `ELECTRON_RUN_AS_NODE=1` 让 exe 以纯 Node 方式运行入口脚本，stdout 天然干净。
  `main.cjs` 顶部的 `--mcp` guard 保留（静默 GUI 拉起是更坏失败模式，guard 让它显式报错）。
- **extraFiles 落位**：`electron-builder.yml` 的 `extraFiles` 把 `electron/mcp/` 整目录拷到
  asar **外**的 `resources/electron/mcp/`（`serve-entry.cjs`、`server.cjs`、`credentials.cjs`）。
  纯 Node 读不了 asar，入口必须在 asar 外；`resolveMcpEntryPath()` 打包态指向
  `<exeDir>\resources\electron\mcp\serve-entry.cjs`，dev 态回落仓库内 `electron/mcp/`。
- **配置形态**（设置页「复制配置」与 docs/12 §4.5 同构）：
  `command=<exe>`，`args=[<exeDir>\resources\electron\mcp\serve-entry.cjs(, --allow-write)]`，
  `env={"ELECTRON_RUN_AS_NODE":"1"}`。§0–§9 正文中的 `--mcp` 字样是设计期表述，以本节为准。

