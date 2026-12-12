# 31 · AiDB CLI：让数据库工作进入脚本与 CI

> 对应 [docs/28](./28-product-ux-optimization-plan.md) D3「CLI：让 AiDB 进入脚本与 CI」。
> 桌面端 UI 里发起 CLI 配对（CLI 侧只负责展示码、兑换码、读数据）。CLI 只服务脚本/CI 的 REST 用法；MCP 走桌面端本机一键接入（run-as-node 形态，见 docs/34 与 docs/12 §4.5），`aidb mcp` 子命令已移除。

## 为什么需要 CLI

- DBX / Chat2DB / DBeaver 都有 CLI + MCP；CLI 是最低成本的分发与集成渠道。
- Agent / SQLBot 的价值在「问数据」，但 Cron、GitHub Actions、管道脚本需要**可编程**的查询入口。
- CLI 只服务脚本/CI 的 REST 用法：`aidb query --sql "..."` 即可拿到 JSON。MCP 不走 CLI（`aidb mcp` 已移除），改由桌面端本机一键接入（run-as-node 形态，docs/12 §4.5）。

## 安装

```bash
npm i -g @aidb-studio/cli      # 全局装 bin: aidb
npx -y @aidb-studio/cli        # 不落盘，直接跑
```

`packages/aidb-cli` 零依赖，只依赖 Node ≥ 22.13 内建 `fetch`。

## 配对

CLI 走独立的 `cli:readonly` scope：

1. 桌面端 设置 → Bridge → CLI 配对，显示 6 位码。
2. `aidb pair` → 输入码与 Bridge 地址（默认 `http://127.0.0.1:8787`）。
3. 凭据写入 `%APPDATA%\aidb-cli\credentials.json`（非 Win 为 `$XDG_CONFIG_HOME/aidb-cli/`），0600 权限，原子替换。

吊销：桌面端 设置 → 设备 → 吊销，下一次调用立即 401。

## 命令

```bash
aidb pair                                    # 一次性配对
aidb connections [--json]                    # 列出连接（脱敏视图：无 host/凭据/SSH）
aidb schema --connection <id> [--json]       # 表结构 JSON
aidb query --connection <id> --sql "SELECT ..." [--limit N] [--format json|table]
aidb run --connection <id> --file report.sql [--format json|table]
aidb export --connection <id> --table orders --format csv [--output path]
```

- 输出默认 JSON（便于脚本）；`--format table` 给人看；TTY 下自动切 table。
- 环境变量 `AIDB_URL` / `AIDB_TOKEN` 替代凭据文件（等价主令牌权限，服务端裁决）。

## 安全模型

- 凭据 scope 硬编码 `cli:readonly`：**写操作在服务端逐条拒绝**（`403 READONLY`）。
  即使传 `--allow-write` 也会被服务端拒绝——CLI 凭据永久只读，写能力留给 D4 受控写 scope。
- 连接列表只回脱敏视图；`host`/`password`/SSH 永远不出网关。
- 写 SQL 检测在中间件做（`splitStatements` + `readonlyViolation`），不依赖客户端自报。
- 配套内容：网关测试 `apps/gateway/test/cli-readonly-scope.test.ts`、CLI e2e `packages/aidb-cli/test/pair-e2e.test.mjs`。

## 在 GitHub Actions 里用

```yaml
name: nightly data check
on:
  schedule:
    - cron: '17 2 * * *'
jobs:
  query:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install CLI (含零依赖网关客户端)
        run: npm i -g @aidb-studio/cli
      - name: 只读查询并断言
        run: |
          aidb query --connection "${{ secrets.AIDB_CONNECTION_ID }}" \
            --sql "SELECT COUNT(*) AS n FROM orders WHERE updated_at > now() - interval '1 day'" \
            --format json > /tmp/out.json
          jq -e '.batch.sets[0].rows[0][0] > 0' /tmp/out.json
        env:
          AIDB_URL: ${{ secrets.AIDB_URL }}      # 桌面网关上暴露的 Bridge 地址
          AIDB_TOKEN: ${{ secrets.AIDB_TOKEN }}  # 只读设备令牌（scope=cli:readonly）
```

> 用 `--format json` + `jq` 断言；不要用交互式 `aidb pair`（CI 无 stdin）。令牌放在仓库 Secret，设置里随时可吊销。

## 验收（docs/28 D3）

- [x] CI 中对 SQLite/PostgreSQL 跑只读查询，退出码正确（sqlite e2e + 写拒绝；PostgreSQL 由 `external-engines.yml` 注入 PG 服务后跑同一 e2e，本地无 PG 时自动跳过）。
- [x] 写操作默认拒绝，`--allow-write` 后仍受策略约束（服务端强制）。
- [x] `npm i -g @aidb-studio/cli` 可用；`npx` 可用（package 已发布即生效，bin `aidb`）。
- [x] 文档提供 GitHub Actions 示例（本文件上文）。
