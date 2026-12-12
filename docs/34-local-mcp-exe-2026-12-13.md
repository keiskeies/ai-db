# 本机 MCP 直连（`AiDB Studio.exe --mcp`）设计

> 版本基线：对应应用 0.0.13（未发布）
> 状态：设计待审
> 关联：docs/12 §5、docs/31、docs/28 D4

## 0. 背景与动机

现状是「AiDB 作为出站 MCP Server」必须经 npm 安装一个独立的 Node 包
`@aidb-studio/aidb-studio`，用户要开终端跑 `npx -y ... pair` 输入 6 位码，再在
MCP 客户端配置里写 `command: npx / args: [...@aidb-studio/aidb-studio]`。

用户反馈的直觉：

- 已经装了桌面软件，本机用 MCP 还要再拉一个 npm 包，是绕路；
- 竞品 Argus 的做法是 **GUI 程序自带 `--mcp` 开关**，MCP 客户端直接
  `"C:\Program Files\Argus\argus.exe" --mcp` 拉起，用户零终端、零 node 路径、零 npm。

结论：MCP 是**本地软件的能力**，不需要远程分发。改为「本机 exe 直连」这一条主路径，
下线 npm 包。远程/CI 场景走已有的 `aidb` CLI（纯 REST，不需要 MCP 协议）。

### 已实测的技术前提（2026-12-13 本机）

用**已安装的正式版** `C:\Program Files\AiDB Studio\AiDB Studio.exe` 配
`ELECTRON_RUN_AS_NODE=1` 跑一段 stdio JSON-RPC server 脚本，父进程经管道拉起：
stdout 只收到两条干净的 JSON-RPC 行，无任何 Chromium/Electron 噪声，stderr 只有
脚本自己的日志，进程正常退出（exit 0）。→ **Electron 打包的 GUI 子系统 exe 作为
stdio MCP server 输出干净**，`--mcp` 模式成立。

## 1. 目标与非目标

**目标**

1. `AiDB Studio.exe --mcp [--allow-write]`：以 stdio 运行只读 MCP Server，复用现有
   21 工具白名单 / `mcp:readonly` `mcp:write` scope 语义，**网关侧零改动**。
2. 桌面端 **设置 → MCP 与工具 → MCP 客户端** 增加「本机接入」卡片：一键生成本地凭据 +
   展示可复制的客户端配置（含完整 exe 路径与 `--mcp` 参数）+ 复制指令（喂给 AI 客户端
   让它自己写配置，对齐 Argus）。
3. 删除 npm 包 `@aidb-studio/aidb-studio` 的发布与文档，server/pair/credentials 代码
   并入桌面端。
4. `aidb mcp` 子命令删除（`aidb` CLI 保留，只服务脚本/CI 的 REST 用法）。

**非目标**

- 不改网关协议、scope、白名单、审计（这些是安全边界，验证过就不动）。
- 不做远程 Bridge 的 MCP（远程用户继续用 `aidb` CLI）。
- `--mcp` 不自动拉起桌面端 GUI（对齐 Argus：「客户端读取数据时 APP 需保持运行」）。
- 不改 6 位码配对在移动端/CLI 两条链路的既有行为。

## 2. 运行时形态

`--mcp` 是一个**瘦 stdio 客户端**，不监听端口、不起 Bridge、不需要 GUI 窗口：

```
MCP 客户端 ──stdio JSON-RPC──▶ AiDB Studio.exe --mcp ──HTTP(Bearer 设备令牌)──▶ Bridge(:28787)
                                     │ 读 %APPDATA%\@aidb\desktop\mcp-credentials.json
                                     └ Bridge 不在运行 → stderr 明确提示「请先启动 AiDB Studio」并退出 1
```

- 与 Argus 对齐：MCP 客户端拉起的是**软件本尊**，不是另装的第三方包。
- 读取的数据以 Bridge 为准（Bridge 才是唯一存连接/凭据/数据的地方），所以要求 Bridge
  在运行；这正是 `--mcp` 能用现有鉴权白名单的前提。
- `--mcp` 进程与 GUI 主进程是两个独立进程（互不干扰）。单实例锁只在 GUI 主进程生效，
  `--mcp` 走 `ELECTRON_RUN_AS_NODE` 分支，不参与 GUI 单实例锁、不弹窗。

### Electron 入口分派（`electron/main.cjs` 顶部）

```
if (process.argv includes '--mcp') {
  // 必须在 app.whenReady / 单实例锁之前；以纯 Node 方式跑 server
  require('./mcp/server.cjs').run({ allowWrite: argv.includes('--allow-write') });
  return; // 不初始化 BrowserWindow / 单实例锁 / 菜单
}
```

`--mcp` 下的 `process.execPath` 已是本 exe；server 不发任何 Chromium 输出（已实测）。
凭据路径、Bridge 地址解析复用并入桌面端的 `mcp/credentials.cjs`（见 §4）。

## 3. 首次配对：UI 一键接入（默认路径）

现有 6 位码 + 终端输入码的方式只在「外部客户端在同机但软件没开设置面板」时有用；
主路径改为一键：

1. 设置 → MCP 客户端 卡片点「启用本机 MCP」（可选勾选「允许受控写」）。
2. 桌面端渲染层 → 主进程 IPC `mcp:enable-local`：
   - 主进程用**自身主令牌**向本机 Bridge 调 `POST /api/pair/mcp/start`（拿码）→
     立刻 `POST /api/pair/mcp/claim` 兑换 `mcp:readonly`（或 `mcp:write`）设备令牌；
   - 用返回的 token + deviceId 写 `mcp-credentials.json`（0600，用户级）；
   - 读回设备列表，卡片显示「已接入 · 设备名 · 21 个只读工具 · 吊销」。
3. 卡片同时显示：
   - **客户端配置**（可复制）：
     ```json
     { "mcpServers": { "aidb": { "command": "C:\\Program Files\\AiDB Studio\\AiDB Studio.exe", "args": ["--mcp"] } } }
     ```
     exe 路径取 `process.execPath`（打包态即真实安装路径），写模式追加 `"--allow-write"`。
   - **复制指令**（对齐 Argus）：一段中英文可本地化的说明，粘给 AI 客户端让其自行写入
     MCP 配置并重载。
4. 保留「6 位码」入口作为「其他机器/手动」折叠项（同一 `/pair/mcp/*` 端点，行为不变），
   供不在这台机器上配、或客户端不支持一键的场景。

一键配对不新增端点：复用 `pair/mcp/start` + `pair/mcp/claim`，`allowWrite` 仍由
码里绑定（`resolveMcpScope` 不变）。主进程调用时用自身 admin 主令牌（与移动端配对同源）。

## 4. 代码落位与包处置

| 现状 | 改为 |
|---|---|
| `packages/aidb-mcp/bin/{server,pair,credentials,aidb-mcp}.mjs` | 迁入 `apps/desktop/electron/mcp/{server.cjs,pair.cjs,credentials.cjs}`（ESM→CJS 直译，零依赖） |
| `packages/aidb-mcp/test/*.test.mjs` | 迁入 `apps/desktop/electron/mcp/*.test.cjs`，并入 `apps/desktop` 的 CJS 测试（显式 allowlist） |
| `packages/aidb-mcp/` 整目录 | **删除**（含 package.json / README） |
| `scripts/aidb-mcp-server.mjs`（仓库内等价入口，被 gateway 测试引用） | 改为转发布局：`require('../../apps/desktop/electron/mcp/server.cjs')` 的 Node 启动垫片；或直接把 `mcp-server.test.ts` 指向桌面端 server.cjs 并在纯 Node（非 Electron）下跑（server 只依赖 `node:readline`/`node:fs`/`fetch`，纯 Node 可跑） |
| `packages/aidb-cli/bin/aidb.mjs` 的 `mcp` 分支 | 删除；USAGE 去掉 `aidb mcp` 行 |
| `package.json` workspaces / root `test` / `test:package-managers` | 去掉 `@aidb-studio/aidb-studio` 相关（workspace 由 `packages/*` glob 覆盖，删目录即消失；root test 去掉该 workspace run） |
| `.github/workflows/publish-mcp.yml` | 删除 |
| `scripts/workflows.test.mjs` 的 MCP 包断言（version/engines/README 一致性） | 删除该 test 段 |
| `apps/gateway/Dockerfile` + `apps/gateway/test/dockerfile.test.ts` 对 `packages/aidb-mcp/package.json` 的 COPY 断言 | 去掉该 manifest 行 |
| npm 已发布包 `@aidb-studio/aidb-studio` | `npm deprecate` 标弃用并指引到桌面端（**不 unpublish**，避免毁坏旧配置；由维护者手动执行一次） |

> 为什么把代码搬到桌面端而不是留成 workspace 内部包：`--mcp` 必须由 exe 本尊拉起，
> server 代码要被 electron-builder 打进 `resources` 并随 GUI 版本走；留一个不发布的
> workspace 包只是多一层间接。凭据路径、Bridge 地址解析和 GUI 侧一键配对天然同源，
> 放一起更内聚。

### 打包（electron-builder.yml）

- server/pair/credentials 是 `electron/*.cjs` 会 `require` 的本地文件，落在 `electron/**/*`
  已被 `files` 包含 → **随 asar 打包，无需额外 extraResources**。
- `main.cjs` 顶部 `--mcp` 分派在 `app.whenReady` 之前；asar 内 `require('./mcp/server.cjs')`
  正常。
- 校验：打包后 `AiDB Studio.exe --mcp` 用真实 JSON-RPC 喂 `initialize`/`tools/list`/
  `tools/call`，断言 stdout 干净、工具白名单与 npm 版一致。

## 5. 凭据与安全（保持不变的安全边界）

- 设备令牌 `scope = mcp:readonly`（或 `mcp:write`），网关鉴权中间件只放行
  `GET /health`、`GET /agent/tools?for=mcp`、`POST /agent/tools/:name`。**不改。**
- **凭据路径**：改为桌面端 userData 下 `mcp-credentials.json`（打包态即
  `%APPDATA%\@aidb\desktop\mcp-credentials.json`），与 GUI 数据同目录，随卸载/升级保留。
  旧的 `%APPDATA%\aidb-mcp\credentials.json`（npm 版）不再读取——由 §3 一键接入重写一份；
  旧 npm 用户的旧凭据文件留着无害，不影响新 `--mcp`。
- 凭据文件权限 0600，Windows 目录 0700；`--mcp` 拒绝退回 `AIDB_TOKEN` 主令牌。
- 一键配对调用走主进程内部、用 admin 主令牌；不把主令牌写入任何客户端可见文件。
- 设置 → 设备可吊销，立即生效（沿用现有）。
- `--allow-write` 仅在凭据 scope 为 `mcp:write` 时放行写工具；prod/破坏性仍由网关拒。
- 一键配对生成的是**新设备**，可在设备列表单独吊销；与移动端/CLI 设备互不影响。

## 6. 文档与契约同步（verify:docs / terms / i18n 门禁）

- `docs/12-bots-and-mcp.md` §5：把「npm 包三步接入」改为「本机 exe `--mcp` + 设置页一键接入」，
  保留 6 位码作为折叠的「手动/其他机器」方式；删除 npx 段落。
- `docs/31-aidb-cli.md`：删除/改写提及 `aidb mcp` 的段落，明确 CLI 只服务 REST（脚本/CI）。
- `docs/28` D4、`docs/CHANGELOG.md`：补一条 0.0.13 用户可感知变更「本机 MCP 直连，无需 npm」。
- `README.md` + 20 个语言 README + `README.zh-CN.md`：MCP 段落改为 `"AiDB Studio.exe" --mcp`
  一键接入说明（含设置页「复制配置/复制指令」）。删所有 `npx -y @aidb-studio/aidb-studio`。
- `CLAUDE.md`：架构图里 `packages/aidb-mcp` 行删除/改写；workspaces 名字列表去掉该包。
- i18n：`mcpPairHint` 等含 npx 的文案改成本机 exe 说法；新增「一键接入 / 复制配置 / 复制指令 /
  受控写」键，跑 `npm run i18n:extract` 同步 20 语言目录。
- 术语：新增/改写的界面文案遵守 `docs/29`（「AI 助手 / 权限模式 / 审批」等），MCP 相关不引入被封禁同义词。

## 7. 测试计划

| 层 | 用例 |
|---|---|
| server（纯 Node） | 迁入 `stdio.test.mjs`：spawn server.cjs 喂 `initialize`/`tools/list`/`tools/call`，断言白名单 21 工具、`run_sql` 仅 SELECT、`AIDB_TOKEN` 不可回退 |
| pair/credentials | 迁入 `pair.test.mjs`/`credentials.test.mjs`：码兑换、0600 权限、损坏凭据报错、原子写 |
| gateway 兼容 | `mcp-server.test.ts` 改为调用桌面端 server.cjs（纯 Node 可跑）或保留 `scripts/aidb-mcp-server.mjs` 垫片；断言只读白名单不变 |
| exe 打包烟测 | 打包后 `AiDB Studio.exe --mcp` 管道喂 JSON-RPC，断言 stdout 干净 + 工具集一致（关键：验证 GUI 子系统 exe 的 stdio 无污染） |
| UI 一键接入 | e2e：设置 → MCP →「启用本机 MCP」→ 断言显示「已接入」、配置 JSON 含 `--mcp`、复制指令可见、设备列表新增一条、吊销后消失 |
| 门禁 | `verify:docs` / `verify:terms` / `verify:i18n` / `workflows.test.mjs`（删 MCP 包断言后全绿）/ `dockerfile.test.ts`（去 manifest 后全绿） |

## 8. 分阶段落地

1. **代码迁移**：mjs→cjs 搬入 `electron/mcp/`，迁测试，网关 `mcp-server.test.ts` 改指向；
   删 `packages/aidb-mcp`、`scripts/aidb-mcp-server.mjs` 旧转发、`aidb mcp` 分支。
2. **exe `--mcp` 分派** + 打包烟测（先本地 `build:desktop` 实测 exe --mcp）。
3. **UI 一键接入**：IPC `mcp:enable-local` + 卡片（配置/指令/受控写/吊销）+ i18n。
4. **文档/契约/README**：docs/12、31、28、CHANGELOG、CLAUDE.md、21 个 README、i18n 补齐。
5. **删除发布链路**：`publish-mcp.yml`、workflows.test 段、root test 脚本、Dockerfile manifest 行；
   维护者 `npm deprecate` 旧包。
6. **收尾**：`npm run verify:ci` 全绿；本地 `build:desktop` + exe --mcp 真机烟测。

## 9. 风险与取舍

- **删除 npm 包影响旧用户**：已配对旧 npm 包的用户升级后旧配置仍能用（包还挂在 npm），
  只是不再更新；用 `deprecate` 引导迁移，不 unpublish。文档写清迁移路径。
- **exe 路径含空格**：MCP 客户端配置里 `command` 是整串带引号路径，JSON 转义由界面
  复制时生成（已处理，避免手写漏引号）。
- **`--mcp` 与 GUI 并发**：两进程读同一 Bridge，MCP 只读、GUI 主令牌管理，互不争锁。
- **打包后 server 依赖**：server 只依赖 Node 内置模块，asar 内可跑；`--mcp` 不进 GUI 单实例锁。
- **远程 MCP**：明确不支持（非目标），远程用 `aidb` CLI；若将来要，另立设计。
