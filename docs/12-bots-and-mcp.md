# AiDB Studio — 机器人通知、Inbound 问答与 MCP 插件

> 版本：v1.1 · 日期：2026-10-30 · 状态：**7 平台出站完成；飞书/OneBot inbound 已实现**
> 关联：[命令化 Agent 工作流](./11-command-workflows.md) · [AI Agent 设计](./04-ai-agent-design.md) · [数据模型与协议](./05-data-and-api.md)

## 0. 范围

出站覆盖 7 个平台：飞书、企业微信、钉钉、Slack、Discord、Telegram、QQ（OneBot）。

三步一起落地：

1. **Outbound**：定时报告 / 产物完成后推送到飞书、企业微信、QQ（OneBot HTTP）、钉钉、Slack、Discord、Telegram。
2. **Inbound**：飞书事件回调与 OneBot 消息事件触发只读 Agent 问答，原路回复。
3. **MCP 插件**：用户配置 stdio MCP Server，Agent 通过 `mcp_list_tools` / `mcp_call` 使用外部工具（如飞书 OpenAPI MCP）。

企业微信群机器人只支持 outbound；inbound 需要企业应用回调，暂未开放。个人微信没有官方机器人 API，不做支持。

## 1. 数据模型

新增两张表（`user_version = 6`）：

```sql
CREATE TABLE notification_channels (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  type TEXT NOT NULL,
  config_secret TEXT NOT NULL, summary TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE mcp_servers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, command TEXT NOT NULL,
  args_json TEXT, env_secret TEXT, enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
```

- 渠道配置（webhook、签名密钥、appSecret、OneBot token、inbound 白名单与绑定连接）整体用 `SecretBox` AES-256-GCM 加密，列表 API 只返回脱敏 `summary`。
- `artifact_schedules.notify_channels` 保存渠道 id 数组；定时运行完成后发送通知。
- MCP 的环境变量单独加密，进程启动时与 `process.env` 合并，不返回给前端。

## 2. Outbound

### 2.1 渠道配置

| 类型 | 配置 | 发送 |
|---|---|---|
| `feishu` | `webhookUrl`、可选 `secret` | 文本消息；有 secret 时按 `timestamp + "\n" + secret` 做 HmacSHA256 + Base64 签名 |
| `wecom` | `webhookUrl` | `msgtype=markdown` |
| `qq-onebot` | `endpoint`、`token?`、`targetType=group/private`、`targetId` | `POST /send_group_msg` 或 `/send_private_msg` |
| `dingtalk` | `webhookUrl`、可选 `secret` | `markdown` 消息；secret 时按钉钉规则追加 `timestamp` + `sign` |
| `slack` | `webhookUrl` | `{ text }` |
| `discord` | `webhookUrl` | `{ content }`，按 1900 字符截断 |
| `telegram` | `botToken`、`chatId`、可选 `apiBase` | `sendMessage`；支持自托管 Bot API |

发送超时 10 秒；返回非 0 `code` / `errcode` / OneBot `failed` 视为失败。每次发送写 `audit_log`（`notification.send`）。

### 2.2 定时报告

`artifact_schedules.notify_channels` 绑定多个渠道。调度器执行完产物后：

1. 根据产物类型生成摘要：报告/对比提取章节指标，diff/recon/fix 提取汇总；
2. 逐渠道发送；
3. 单个渠道失败不影响其他渠道，也不改变定时任务本身的执行状态；
4. 失败原因写入审计，UI 可重新测试。

报告标题优先使用 ReportSpec 的 `title`（用户主题），而不是产物默认标题。

### 2.3 UI

设置 → 通知：

- 选平台（飞书 / 企微 / 钉钉 / Slack / Discord / Telegram / QQ OneBot）→ 填 Webhook（QQ 填 HTTP endpoint、目标群号）→「保存并发送测试」；
- 飞书签名密钥直接显示；飞书应用凭据与 inbound 白名单收在“高级”折叠项里；
- 已配置列表每个渠道有 `ON/OFF` 和启用/停用、测试、删除；
- 产物命令面板的定时设置中勾选通知渠道。

> 飞书 / 企微 / 钉钉 / Slack / Discord / Telegram / QQ 是 AiDB 的原生通知渠道，**不需要安装 MCP**；MCP 用于接入任意外部工具，把它们包成 MCP 只会多一层进程与凭据。
>
> 仍需一次性 Webhook 的原因：Webhook / 机器人身份由用户所在飞书、企微、QQ 群生成。AiDB 是本地/自托管工具，不能代替用户在平台上注册机器人；其他“打开开关就能用”的软件通常自带官方机器人或托管 OAuth 应用。保存后日常使用就只剩开关。

## 3. Inbound

### 3.1 入口

`POST /api/bots/:channelId/events`，公开路由但按渠道配置校验：

| 平台 | 校验 | 事件 |
|---|---|---|
| 飞书 | `verificationToken` 匹配 | `url_verification` challenge；`im.message.receive_v1` 文本消息 |
| OneBot | `Authorization: Bearer <token>`（配置了 token 时） | `post_type=message`，群/私聊 |
| 企业微信 | 暂不支持 inbound | — |

白名单 `allowedChats` 为空表示允许所有会话；建议配置具体 chat_id / `group:123`。飞书忽略 `sender_type=app/bot`，OneBot 忽略 `self_id`，避免机器人互相回复。

### 3.2 只读 Agent

- 每条消息创建独立 Agent 会话，`permissionMode=readonly`，绑定渠道配置的 `connectionId` / `database`。
- 复用 `AgentHost.startTurn`，收集 `text_delta` 作为回复；写操作在 readonly 模式被拒绝。
- 同一渠道+会话有并发锁，重复消息回复“上一条还在处理中”。
- 回复截断 1800 字符；审计记录 `bot.message`（成功/失败、耗时、sessionId）。
- 飞书使用 `tenant_access_token` + `im/v1/messages` 回复；OneBot 使用 `send_group_msg` / `send_private_msg`。

### 3.3 飞书应用要求

- 创建企业自建应用，开启机器人能力；
- 事件订阅地址填 `https://<bridge>/api/bots/<channelId>/events`；
- 订阅 `im.message.receive_v1`；
- 申请 `im:message`（发送消息）与接收消息权限；
- 将 App ID / App Secret / Verification Token 填入渠道配置。

## 4. MCP 插件

### 4.1 客户端

- stdio JSON-RPC（换行分隔），流程：`initialize` → `notifications/initialized` → `tools/list` → `tools/call`。
- 每台 Server 懒启动、进程复用；配置签名（命令+参数）变化时重启；Gateway 关闭时统一 `kill`。
- 初始化超时 30 秒，工具调用超时 20 秒；stderr 保留最后 4KB 用于错误提示。
- Windows 下通过 shell 启动 `npx`/`npx.cmd`；命令由用户显式配置，属于本机可信执行。

### 4.2 Agent 工具

新增全局工具（总数 55）：

| 工具 | 风险 | 作用 |
|---|---|---|
| `mcp_list_servers` | read | 列出已配置 MCP Server 的 id、启停状态、目录/域名与内置工具名；调用前先看这里 |
| `mcp_list_tools` | read | 列出一个 MCP Server 的工具与 JSON Schema |
| `mcp_call` | 动态* | 调用指定工具，参数透传；内置只读工具直接执行，写工具与外部 Server 默认需要审批 |

Agent 的调用路径：先 `mcp_list_servers` 拿到真实 id，再 `mcp_list_tools` 发现工具，最后 `mcp_call`；系统提示注入已配置服务器目录，禁止猜名字。`server` 可省略：内置工具由唯一工具名反推出所属内置 Server；外部 Server 不反推。`mcp_call` 在 `ask` 模式对写工具触发审批，`readonly` 模式拒绝；内置只读工具（如 `read_file`、`git_status`、`fetch_url`）按 read 风险直接执行。结果文本作为工具摘要返回，完整结果保留在 `data`。

`*` 仅当调用的是内置 Server 的固定 id（`builtin-filesystem` 等）或保留名称（`filesystem` / `git` / `web`）且工具声明为 `read` 时按 read 处理；其他情况一律按 write 审批，避免用户自建的服务器继承免审批。**「本会话允许」跨回合保留到会话删除；「始终允许」在本次 AiDB 运行内有效，重启后重新询问；MCP 写审批的签名包含路径/URL，不会因批准一个文件而放行同工具的其他路径。**

### 4.3 内置 MCP Server

第一方内置 3 个 Server，进程内运行，不需要 npx、不下载第三方包，在设置 → MCP 与工具 中启停与配置：

| Server | 默认 | 配置项 | 工具 | 安全边界 |
|---|---|---|---|---|
| `builtin-filesystem` | 启用 | 允许目录（绝对路径） | `list_directory` / `read_file` / `read_multiple_files` / `search_files` / `grep_files` / `file_info` / `write_file` / `edit_file` / `move_file` / `delete_file` | 目录白名单 + realpath 校验；拒绝 `..` 与符号链接逃逸；读/写上限 2 MB；`list_directory` 支持 `recursive`（等价 depth=8）并跳过依赖/构建目录；`grep_files` 支持 `context` / `outputMode`，优先调用 ripgrep（可用 `AIDB_RG_PATH` 指定二进制，缺失或正则不兼容时回退 JS）；其 `pattern` 是 JavaScript 正则而非 glob，编译失败且形如文件名通配符时改按文件名列出，其余情况报错并提示改用 `include`；`delete_file` 仅限单文件、需 confirm、destructive 审批；写/移动需审批 |
| `builtin-git` | 启用 | 仓库目录 | `git_status` / `git_log` / `git_diff` / `git_show` | 只读子命令；固定参数白名单；ref 与路径校验 |
| `builtin-web` | 关闭 | 域名限制（可选；留空=所有公网） | `fetch_url` / `web_search` | 仅 HTTP(S)；拦截 loopback/内网/链路本地/云元数据地址；重定向逐跳复检；正文上限 1 MB；`web_search` 聚合 Exa / Parallel / Bing + 可选 DuckDuckGo（需代理）/ SearXNG（需自建）+ Brave / Tavily / Serper / Mojeek / DeepSeek / Anthropic / OpenAI，并发、去重、单后端失败隔离 |

未配置目录时 filesystem 不暴露任何文件；web 默认关闭。内置 Server 不可删除、不可改名或改命令，只能启停与修改目录/域名。**不内置 shell**：任意命令执行不在 MCP 层开放，统一走 Skill Host 的声明式入口与命令白名单。

### 4.4 飞书 MCP 示例

在设置 → MCP 添加：

```text
名称：feishu
命令：npx
参数：-y @larksuiteoapi/lark-mcp ...
环境变量：{"APP_ID":"...","APP_SECRET":"..."}
```

具体参数以所用 MCP Server 的 README 为准；AiDB 不预置第三方包（内置 Server 是第一方实现）。配置后点击“发现工具”，Agent 即可在 `/ask` 中通过 `mcp_list_servers` / `mcp_list_tools` / `mcp_call` 使用。

### 4.5 AiDB 作为 MCP Server（出站）：一次性配对

`@aidb-studio/aidb-studio` 是 stdio MCP Server，把 AiDB 的**只读**工具暴露给 Claude Code / Claude Desktop / Cursor
等外部客户端。与早期直接把 `AIDB_TOKEN` 写进配置的用法不同，现在通过**一次性配对**换取受限凭据：

1. 启动网关；在 **设置 → Bridge → MCP 客户端配对** 生成 6 位配对码（**60 秒**有效、单次消费、桌面端显示倒计时）。
   这是与「为移动端配对」**完全独立**的入口，两者码池不通用。适用于任意 MCP 客户端
   （Claude Code / Claude Desktop / Cursor / Cline / Windsurf / Zed / Continue 等）。
2. 运行 `npx -y @aidb-studio/aidb-studio pair`，输入配对码与 Bridge 地址。CLI 调用 `POST /api/pair/mcp/claim`
   （不带任何 `scope` 参数），服务端硬编码发放 `mcp:readonly` 凭据，写入本地 `0600` 文件
   （Windows `%APPDATA%\aidb-mcp\credentials.json`；其他平台 `~/.config/aidb-mcp/credentials.json`，
   可用 `AIDB_MCP_CREDENTIALS` 覆盖）。
3. 客户端配置里不再出现任何密钥：

   ```json
   {
     "mcpServers": {
       "aidb": { "command": "npx", "args": ["-y", "@aidb-studio/aidb-studio"] }
     }
   }
   ```

`scope` 在网关鉴权中间件（`apps/gateway/src/routes.ts`）强制：`mcp:readonly` 凭据只能访问
`GET /health`、`GET /agent/tools?for=mcp`、`POST /agent/tools/:name`；其余接口（包括没有
Agent 审批闸的 `POST /query`、`/connections`、`/settings`，以及 `GET /capabilities`）一律
`403 SCOPE_DENIED`。WebSocket / Agent 会话通道同样拒绝该凭据（`server.ts` 的 `authorized()`）。

- `/agent/tools/:name` 桥对受限凭据使用**显式工具白名单** `MCP_READONLY_TOOLS`，而不是只靠
  `tool.risk`：`memory_write` / `update_plan` / `backup_database` 等被错标成 `risk='read'`
  但会写持久状态或落盘，必须挡在白名单之外；白名单内的 `run_sql` 等仍由 `resolveRisk`
  二次判定为 `read` 才放行。`GET /agent/tools` 对受限凭据也只返回白名单工具，避免枚举全部目录。
- 两条链路彻底隔离：`/pair/start`+`/pair/claim` 是移动端（硬编码受限 `device` scope、逐连接授权，带二维码），
  `/pair/mcp/start`+`/pair/mcp/claim` 是 MCP（硬编码 `mcp:readonly`，无二维码）；
  各自独立码池与限流桶（`start`/`claim`/`mcp-start`/`mcp-claim`），跨池兑换返回 `PAIR_INVALID`。
  `features.mcp=false` 时两个 MCP 端点 `403 FEATURE_DISABLED`。
- 配对码有效期统一为 **60 秒**（`PAIR_CODE_TTL_MS`），`expiresIn=60`，桌面端每秒刷新倒计时；
  移动端二维码与 MCP 卡片共用该窗口。MCP start 返回网关自身监听地址
  （`req.socket.localPort`，兼容 `AIDB_PORT=0`），不会被 Vite 代理的前端 Host 干扰。
- 配对限流按 `req.socket.remoteAddress` 计数（不采用受 `trust proxy` 影响、可被
  `X-Forwarded-For` 伪造的 `req.ip`），配对码由 `crypto.randomInt` 生成；两个 start 端点
  均需主令牌，只有桌面端能生成配对码。
- **破坏性变更**：早期未发布的版本（包名当时为 `@aidb/mcp`）曾向 `/pair/claim` 传 `scope:'mcp:readonly'`；
  现在该端点硬编码 `device`，旧包必须升级；该 scope 默认无连接访问权。包名此后又由
  `@aidb-studio/mcp`（曾发布 0.0.8）改为 `@aidb-studio/aidb-studio`，装过旧包名的需改配置。桌面端设备列表用
  「只读 MCP」徽标区分两类设备，可分别吊销。
- `tools/list` 排除 `mcp_list_servers` / `mcp_list_tools` / `mcp_call`，本地 MCP
  （文件系统、Git、网页抓取）只能在 AiDB 内使用。
- `devices` 表新增 `scope` 列，默认 `'full'`（旧移动端配对不受影响）；桌面端
  **设置 → 设备** 会显示「只读 MCP」徽标，可随时吊销，吊销后 token 立即失效。
- 出站桥仍要求网关已启动；外部 Agent 可让 AiDB 查结构、跑只读 SQL、做统计，
  写库必须回到 AiDB 内走审批。
- Server 只接受 `pair` 写入的 `mcp:readonly` 设备凭据，不再回退到 `AIDB_TOKEN` 网关主令牌；
  `AIDB_URL` 仅用于 `pair` 时填写 Bridge 地址。
- token 只从凭据文件读取，不写日志、不进 stdout；server 的诊断信息只走 stderr。

### 4.5b 受控写（`mcp:write` scope）的威胁模型

默认保持只读；写权限必须由用户在桌面端**显式授予**（docs/28 D4）。授予与强制模型：

- 桌面端 **设置 → Bridge → MCP 客户端配对** 勾选「允许写操作（受控：非破坏性且仅限开发/预发连接）」后
  生成的配对码，被 `/pair/mcp/claim` 兑换为 `mcp:write` 设备凭据。`allowWrite` **绑定在配对码里**，
  客户端无法在 claim 时自行要求——`scope` 由服务端按「码里存了什么」决定，调用方传 `scope` 一律忽略。
- CLI 侧 `npx -y @aidb-studio/aidb-studio pair --allow-write` 只是「声明意图 + 提示桌面端勾选」；
  桌面端未勾选时 claim 仍返回 `mcp:readonly`，写调用照旧被拒。server 启动 `--allow-write` 也只在
  `tools/list` 列出受控写工具，**每次调用仍由网关逐条裁决**，本地参数不能绕过。
- **威胁：远程 MCP 客户端泄露**。写凭据比只读凭据更难吊销，因此：
  - 写白名单 = 只读白名单 ∪ `MCP_WRITE_TOOLS`（建表/加列/建索引/导入 CSV/生成数据/记忆写入/文档导入/时序写入）；
  - **持久副作用类**（`backup_database`、`transfer_data`、`render_chart` / `analyze_chart` / `forecast_chart`、
    技能落盘、`check_data_quality` / `recon_data`）即使被标 `read` 也不进入任何出站 scope；
  - 本地 MCP 代理（`mcp_call` / `mcp_list_servers` / `mcp_list_tools`）在任何出站 scope 都不暴露；
  - **prod 连接**：写工具一律 `TOOL_PROD_WRITE_DENIED`（非交互客户端无法弹审批）；
  - **破坏性工具**（`drop_object` 等）：任何环境一律 `TOOL_DESTRUCTIVE_DENIED`；
  - 只读工具的 SQL 仍强制只读——`run_sql` 在写 scope 下也不接受非 SELECT。
- **威胁：令牌吊销**。`mcp:write` 与只读凭据共用设备表与吊销路径：`DELETE /api/devices/:id` 后下一次
  调用立即 `401`。审计 `actor` 区分 `mcp` / `mcp-write` 并带 `deviceId`，可按客户端过滤定位泄露面。
- **威胁：提示注入**。写 scope 让模型更快产生副作用，因此每一条出站调用（含被拒的）都落审计；
  存储与报告的取值在写 scope 下同样进入只读 SQL 强制，注入 payload 无法借 `run_sql` 写库，
  只能触发 `TOOL_READ_ONLY` 拒绝并留审计。

### 4.6 Agent 工具目录（只读）

MCP 工具与第一方 Agent 工具是两套东西：`run_sql`、`inspect_schema` 这类 55 个第一方工具不来自任何 MCP Server，也不受 MCP 开关影响。为了让它们可见，设置 → MCP 与工具 页底部提供**只读**的「Agent 工具目录」：按能力分组列出全部 55 个工具，每行给出工具名、风险徽标、工具说明与「可用条件」（由风险等级 + 功能总开关推导）。

目录不提供任何启停控件——单个工具不可配置开关，可用性只由权限模式、连接只读标记与功能总开关决定。分组数据在 `packages/core/src/agent/toolGroups.ts`，core 测试断言分组与 `TOOL_NAMES` 一一对应（不遗漏、不重复），新增工具忘记归组即测试失败，避免页面清单与真实能力漂移。

## 5. API

| 方法 | 路径 | 作用 |
|---|---|---|
| GET/POST | `/notifications/channels` | 渠道列表 / 新增 |
| PUT/DELETE | `/notifications/channels/:id` | 更新 / 删除 |
| POST | `/notifications/channels/:id/test` | 发送测试消息 |
| POST | `/bots/:id/events` | 平台回调（公开，按渠道配置校验） |
| GET/POST | `/mcp/servers` | MCP Server 列表 / 新增 |
| PUT/DELETE | `/mcp/servers/:id` | 更新 / 删除 |
| GET | `/mcp/servers/:id/tools` | 启动并列出工具 |
| POST | `/agent/tools/:name` | 只读工具执行桥（MCP Server 出站使用） |

## 6. 安全边界

- 通知配置 / MCP 环境变量加密存储，列表不返回秘密。
- Inbound 默认关闭，必须显式 `inbound: true`；建议配置白名单。
- 机器人只读：即使群成员要求写库，readonly 模式也会拒绝。
- 机器人 / 移动端等远程回合不注入 MCP 工具（文件系统 / Git / 网页抓取）：远程设备不能借 Agent 读取本机文件或访问网页；出站 MCP 桥同样不暴露 `mcp_*`。
- Skill Worker 即使被授权 filesystem，也不执行破坏性 MCP 工具（如 `delete_file`）；删除必须回到主会话由用户审批。
- MCP 命令是本机执行；只允许用户手动配置，不提供远程下发配置。
- `mcp_call` 默认审批；不要给不受信任的 MCP Server 配置高权限环境变量。
- 出站 MCP Server 只执行只读工具；写操作在服务端按风险拒绝，不依赖客户端自律。
- 发送/接收均写审计；失败不会静默。

## 7. 验证

- `notifications.test.ts`：飞书/企微/OneBot/钉钉/Slack/Discord/Telegram payload、签名、定时报告投递、飞书 challenge、飞书 inbound、OneBot inbound（4 个测试）。
- `notification-migration.test.ts`：旧版 `CHECK(type IN ...)` 表结构迁移后可写入新平台类型（1 个测试）。
- `mcp.test.ts`：stdio MCP Server 配置、工具发现、`mcp_list_tools` / `mcp_call` 执行（1 个测试）。
- `builtin-mcp.test.ts`：内置 filesystem/git/web 的目录白名单、递归列举、server 省略时按工具名反推、ripgrep、SSRF 拦截与工具发现。
- `tool-catalog.test.ts`（core）：Agent 工具目录分组与 55 个工具一一对应（不遗漏、不重复），且每项都有风险与可用条件说明。
- `multi-statement.test.ts` / `multi-statement-cap.test.ts`：上限内（200 条）的多语句脚本缺省即一次执行；超过上限才以 `SCRIPT_TOO_LARGE` + 分批提示拒绝。
- `search.test.ts`：12 个后端目录与默认启用 3 个免密钥后端、Key 加密保存且不回显、聚合去重与单后端失败隔离、本地 SearXNG 兼容端点跑通 JSON 路径、Exa/DuckDuckGo/Bing RSS 解析（含中文 pubDate）、旧默认后端列表迁移、`web_search` 复用同一套设置。
- `mcp-server.test.ts`：AiDB 作为 stdio MCP Server 的 initialize / tools/list / 只读 tools/call（1 个测试）。
- `npm run verify` 全绿：docs 335/335、core 153/153、gateway 188/253、E2E 201/201。
- E2E 覆盖：设置内通知渠道/MCP/Skills 面板、数据库工具箱不含 Agent 能力、工具数 55、报告命令、AI PPT 面板、移动端命令。

## 8. 暂不支持

- 企业微信 inbound（需要企业应用回调 AES 解密）。
- 钉钉 / Slack / Discord inbound（需要各自的事件订阅/网关；当前仅 outbound）。
- Telegram inbound（可用 webhook 方案，后续接入）。
- 飞书加密事件（`encrypt` 字段）。
- MCP SSE / Streamable HTTP transport（当前仅 stdio）。
- 出站 MCP Server 暂只暴露只读工具；审批式写工具出站尚未设计。
- 机器人多轮会话映射（当前每条消息独立会话）。
- 个人微信。
