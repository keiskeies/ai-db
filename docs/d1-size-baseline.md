# D1 · 安装包体积与冷启动基线

> 归属：docs/28 §D1「安装包体积与冷启动」（docs/28:839-861，P1）。
> 本文档是**基线事实**：每次 D1 相关改动都要对照这里的数字更新，而不是只改代码不改账。

## 1. 目标与预算

| 指标 | 当前基线 | D1 目标 | CI 预算（docs/d1-budget.json） |
| --- | --- | --- | --- |
| Windows 安装包（x64 setup.exe） | 152,077,645 字节（v0.0.11 实际产物，≈152MB；本机 v0.0.12 152,417,222） | < 100MiB（104,857,600） | ≤ 180,000,000 字节（安装器回归上限，覆盖最大 dmg 170MB） |
| 冷启动合计（spawn→bootstrap） | 3,522–3,583 ms（win32/x64，Node v24） | < 2.5s（2,500ms） | ≤ 5,000ms（回归上限） |

- 预算文件 `docs/d1-budget.json` 是 CI 与本地校验的唯一权威；`installerBytes.budgetBytes` / `coldStartMs.totalMs` 为回归上限，目标值另存 `targetBytes` / `targetMs`。
- **体积口径**：只对安装器（setup.exe / dmg / deb / rpm）计预算；便携版 `*-portable.zip`（0.0.11 实测 209MB）与 Linux `AppImage`（0.0.12 实测 205,222,659B）属单文件/解包压缩体，不纳入，与安装器体积不可比。
- 原 150MB 上限低于 0.0.11 实测且 CI 自 d44578f 因 lockfile 缺失从未真跑到该步，2026-11-30 按实测校正为 180MB（覆盖最大 x64.dmg 170,039,743B）。
- **预算不是目标**：上限只是「不许更差」的门，真实目标是文档第 846 行的 <100MB / <2.5s。体积与冷启动的每一项缩减落地后，应同步收紧预算向目标收敛。

## 2. 安装包体积构成（基线）

安装包几乎等于「gateway 运行时 + Electron 运行时 + 打包产物」三块之和；本仓库各平台安装包一直超 100MB，主要冗余集中在 gateway dist 与原生绑定。

| 构成 | 实测尺寸（本机 win32） | 说明 |
| --- | --- | --- |
| gateway `dist/index.js` | 18,499,882 B（esbuild bundle） | 体积大头之一 |
| gateway `dist/index.js.map` | 31,802,626 B | **sourcemap 未裁剪，接近 bundle 两倍**，打包时被 electron-builder 一并带进 asar |
| `du apps/gateway/dist` | 48MB | gateway dist 合计 |
| `du apps/desktop/dist` | 7.9MB | 桌面 renderer 产物（Vite build） |
| `@duckdb` 原生绑定 | 每架构约 60MB | 打包进 extraResources；afterPack 已按目标架构裁剪保留单架构 |
| `oracledb` 原生绑定 | 数百 KB–数 MB | 已按架构裁剪；macOS Intel / Windows arm64 无上游绑定 |

历史安装包尺寸（`apps/desktop/release/` 本机留存）：

| 版本 | 文件 | 字节 |
| --- | --- | --- |
| 0.0.1 | `AiDB Studio-0.0.1-setup.exe` | 141,330,012 |
| 0.0.2 | `AiDB Studio-0.0.2-setup.exe` | 142,248,911 |
| 0.0.9 | `AiDB-Studio-0.0.9-x64-setup.exe` | 143,086,167 |

### 已知可缩减项（按预估收益排序）

1. **gateway sourcemap 进包**：`apps/gateway/scripts/build.mjs` 里 `sourcemap: true`，dist 里 31MB map 会被 asar 带上。发布的构建关掉 map（或只作 `inline` 给日志 stack 映射，不发布独立 map 文件）即可砍掉约 20%+ 安装包。
2. **DuckDB 绑定跨架构冗余**：`afterPack.cjs` 已裁剪到单架构；若未来走「精简安装，首次使用再下载」路线，可把 DuckDB/Oracle 从基础包移出。
3. **完整 vs 精简安装选项**（docs/28:853）：精简不含大驱动，属后续方案实现项，不急在这一期。

## 3. 冷启动阶段（基线）

测量方法：`node scripts/measure-startup.mjs`——用干净的临时 `AIDB_HOME` spawn 打包好的 gateway dist（生产模式），依次等 `GET /api/health`（探活）、带 token 的 `/api/health/ready`（就绪）、带 token 的 `/api/bootstrap`（连接列表载荷），记录每阶段耗时，随后杀掉子进程并删除临时目录。只读测量，不触碰业务状态。

最近一次实测（自动写入 `docs/d1-startup-report-default.json`）：

```json
{
  "measuredAt": "2026-11-29T16:52:50.586Z",
  "platform": "win32",
  "arch": "x64",
  "node": "v24.14.0",
  "spawnToLivenessMs": 3519,
  "livenessToReadyMs": 54,
  "gatewayUptimeAtReadyMs": 91,
  "readyToBootstrapMs": 5,
  "totalMs": 3583
}
```

阶段解读（以「冷启动 < 2.5s」为目标逐个找差距）：

| 阶段 | 实测 | 解读 |
| --- | --- | --- |
| spawn → `/api/health` | ≈3.5s | **主瓶颈**：Node 进程冷加载 18MB ESM bundle + 原生依赖解析 + `ensureDemoDatabase`（demo-shop.sqlite 首次建库插入 2600+ 行）都在 listen 之前同步执行（server.ts:158）。 |
| liveness → ready | ≈55ms | 已很轻：就绪检查只是 sqlite 可写 + 备份目录可写两次探测。 |
| ready → bootstrap | ≈5ms | 连接列表是内存 store 直查，几乎无成本。 |

对目标的启示（与 docs/28:847-852 对齐）：

- **demo 库 seeding 挪到后台**（docs/28:850）：`ensureDemoDatabase` 同步阻塞 listen，是 spawn→liveness 的主要嫌疑；改成 listen 后异步 seed，首屏可提前 1s+。
- **懒启动 + 首屏 shell**（docs/28:849）：Electron `createWindow` 当前先 `await startEmbeddedGateway()`（main.cjs:888）再建窗；若把「建窗 + 骨架 + 缓存连接列表」提前到 gateway 就绪之前，用户感知的启动可显著缩短——即使 gateway 后段仍在加载。
- **gateway 预编译双发**（docs/28:849）：现在是单一 ESM bundle；拆「极薄监听壳」与「功能主体懒加载」可让 `/api/health` 先响应。
- 测量只覆盖 gateway 侧；Electron 主进程各阶段（`app ready` → `createWindow` → `dom-ready` → renderer `/bootstrap` 完成）尚未入账，下一步在 main.cjs 打阶段时间戳补全「用户感知冷启动」。

## 4. 进入 CI 预算

| 门 | 位置 | 校验 |
| --- | --- | --- |
| 冷启动基线 | quality job `verify:ci`（`npm run verify:ci` → `budget:d1`） | `scripts/check-d1-budget.mjs` 对照 `docs/d1-budget.json`，实测一个冷启动报告，超预算即失败 |
| 安装包体积 | release desktop job 每次打包后 | 在 CI 实测 Setup.exe 大小并写入 `d1-budget.json` 的实测值，超上限即失败 |
| 工作流静态断言 | `scripts/workflows.test.mjs` | 断言上述两个门存在、预算文件存在且阈值与文档一致 |

复跑方式：

```bash
npm --workspace apps/gateway run build
node scripts/measure-startup.mjs --out /tmp/d1-report.json
node scripts/check-d1-budget.mjs --report /tmp/d1-report.json
```

## 5. 更新纪律

- 每次改动体积或冷启动后：重测 → 更新 `docs/d1-startup-report-default.json` → 必要时收紧 `docs/d1-budget.json`（先目标值，再回归上限）→ 更新本文档表格。
- 不要在验收勾选后停止测量：基线数据要在后续每个版本持续刷新，否则「进入预算」会退化成「进了一次就再也不看」。
