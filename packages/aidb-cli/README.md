# @aidb-studio/cli

AiDB Studio 命令行工具：让数据库工作进入脚本与 CI。

```bash
npm i -g @aidb-studio/cli
aidb pair                                # 一次性配对，写入只读设备凭据
aidb connections --json                 # 列出连接（脱敏视图）
aidb schema --connection <id>           # 表结构 JSON
aidb query --connection <id> --sql "SELECT ..." --format table
aidb run --connection <id> --file report.sql
aidb export --connection <id> --table orders --format csv
```

## 安全

- 配对得到的 `cli:readonly` 凭据与服务端 `cli:readonly` scope 硬绑定：只读。
- 写 SQL 在网关联通前不执行——即使 `--allow-write` 也会被服务端拒绝。
- 连接列表只回脱敏视图，`host` / 密码 / SSH 配置永不离开网关。
- 吊销设备后下一次调用立即 401。

## 环境变量

- `AIDB_URL`：网关地址（默认 `http://127.0.0.1:8787`，也是 `AIDB_PUBLIC_URL` 客户端侧默认）。
- `AIDB_TOKEN`：主令牌（等价主令牌权限，服务端裁决；CI 里注入）。

## 零依赖

只依赖 Node ≥ 22.13 内建 `fetch`，无任何 npm 依赖，`npm i -g` 秒装。

在 GitHub Actions 中使用示例见仓库文档 `docs/31-aidb-cli.md`。
