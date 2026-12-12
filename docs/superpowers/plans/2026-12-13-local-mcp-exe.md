# 本机 MCP 直连（AiDB Studio.exe --mcp）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让装了桌面端的用户用一条 `"AiDB Studio.exe" --mcp` 就能接入任意 stdio MCP 客户端，设置页一键生成凭据与配置，彻底去掉 npm 包与 MCP 验证码。

**Architecture:** `--mcp` 是桌面 exe 里的瘦 stdio MCP Server 分支（纯 Node，读设备凭据，转 HTTP 到本地 Bridge）；本机接入由主进程用 admin 主令牌调网关新端点 `POST /api/devices/mcp` 直建设备并落盘凭据。旧的 `/pair/mcp/*` 码端点与 `@aidb-studio/aidb-studio` npm 包一起删除，验证码只保留给移动端与 CLI。

**Tech Stack:** Electron 45 (CJS main)、React 19 + Vite、Express 网关 (`apps/gateway`)、`node:sqlite` 存储、`node --test` 测试。

**Spec:** `docs/34-local-mcp-exe-2026-12-13.md`

## Global Constraints

- Node ≥ 22.13（`node:sqlite`）。
- 不改网关对 `mcp:readonly` / `mcp:write` 的鉴权白名单、scope 判定与审计（`apps/gateway/src/routes.ts:115-135` 原样保留，只删 `/pair/mcp/*` 两路由）。
- 设备令牌明文只返回一次，库里只存 `hashToken(token)`（`randomToken(32)` 生成）。
- `--mcp` 进程绝不退回 `AIDB_TOKEN` 主令牌作为凭据。
- 凭据文件权限 0600、目录 0700；原子写（先临时文件再 rename）。
- 所有新增中文界面文案走 `tr(...)`，完成后跑 `npm run i18n:extract`；术语遵守 `docs/29-glossary.md`。
- 每个 workspace 版本同步（当前 0.0.12；本计划不升版本，发布时统一处理）。
- 提交信息遵循仓库风格（`feat(mcp): …` / `refactor: …` / `docs: …`）。

---

### Task 1: 网关新增 `POST /devices/mcp`（admin-only 直建 MCP 设备）

**Files:**
- Modify: `apps/gateway/src/routes/pairing.ts`（在 `createPairingRouter` 内，`requireAdmin` 定义之后新增路由）
- Test: `apps/gateway/test/mcp-device-create.test.ts`（新建）

**Interfaces:**
- Consumes: `store.createDevice({ name, platform, tokenHash, scope })`（`apps/gateway/src/store/integrations.ts:249`）；`randomToken`/`hashToken`（`apps/gateway/src/crypto.ts`）；`requireAdmin` 中间件与 `mcpPairingEnabled`（本文件已定义）。
- Produces: `POST /api/devices/mcp`，body `{ allowWrite?: boolean, name?: string, platform?: string }` → `200 { token: string, device: DeviceInfo }`；非 admin 401/403；`features.mcp=false` 403 `FEATURE_DISABLED`。

- [ ] **Step 1: 写失败测试**

新建 `apps/gateway/test/mcp-device-create.test.ts`，复制 `pair-mcp-isolation.test.ts` 的 `startGateway()` 夹具（第 1-37 行）后追加：

```ts
test('POST /devices/mcp requires admin main token', async () => {
  const response = await fetch(g.base + '/api/devices/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 401);
});

test('POST /devices/mcp creates a read-only MCP device and returns token once', async () => {
  const created = await g.api('/devices/mcp', { method: 'POST', body: JSON.stringify({}) });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.device?.scope, 'mcp:readonly');
  assert.equal(typeof created.body.token, 'string');
  assert.ok(created.body.token.length >= 32);
  // 令牌可直接通过鉴权中间件访问只读 MCP 桥工具清单
  const tools = await g.api('/agent/tools?for=mcp', {}, created.body.token as string);
  assert.equal(tools.status, 200);
  // 该令牌不能访问 /settings（scope 受限）
  const settings = await g.api('/settings', {}, created.body.token as string);
  assert.equal(settings.status, 403);
  // 库中只存 hash：同 token 可再查到设备
  const devices = await g.api('/devices', {});
  assert.ok(devices.body.devices.some((d: any) => d.id === created.body.device.id && d.scope === 'mcp:readonly'));
});

test('POST /devices/mcp with allowWrite yields mcp:write', async () => {
  const created = await g.api('/devices/mcp', { method: 'POST', body: JSON.stringify({ allowWrite: true }) });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.device?.scope, 'mcp:write');
});

test('features.mcp=false disables POST /devices/mcp', async () => {
  const saved = g.gateway.store.getSettings();
  g.gateway.store.saveSettings({ ...saved, features: { ...saved.features, mcp: false } });
  try {
    const created = await g.api('/devices/mcp', { method: 'POST', body: '{}' });
    assert.equal(created.status, 403);
    assert.equal(created.body.error?.code, 'FEATURE_DISABLED');
  } finally {
    g.gateway.store.saveSettings(saved);
  }
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --import tsx --test apps/gateway/test/mcp-device-create.test.ts`
Expected: FAIL（`POST /devices/mcp` 不存在 → 404 / 断言失败）。

- [ ] **Step 3: 实现端点**

在 `apps/gateway/src/routes/pairing.ts` 的 `requireAdmin` 定义之后、`router.get('/devices'…)` 之前插入：

```ts
// 本机 MCP 一键接入：admin 主令牌直建受控 scope 设备，不发码、不走码池。
router.post('/devices/mcp', requireAdmin, (req, res) => {
  if (!mcpPairingEnabled(res)) return;
  const body = obj(req.body ?? {});
  const allowWrite = body.allowWrite === true;
  const token = randomToken(32);
  const device = store.createDevice({
    name: str(body.name) ?? 'AiDB Studio (MCP)',
    platform: str(body.platform) ?? 'mcp-client',
    tokenHash: hashToken(token),
    scope: allowWrite ? 'mcp:write' : 'mcp:readonly',
  });
  res.json({ token, device });
});
```

> 说明：`obj(...)` 是 `./shared` 已导出的入参校验；若无 body 传 `{}` 兼容。`mcpPairingEnabled` 已在本文件，复用其 `features.mcp` 门控。

- [ ] **Step 4: 运行确认通过**

Run: `node --import tsx --test apps/gateway/test/mcp-device-create.test.ts`
Expected: PASS（4 tests）。

- [ ] **Step 5: 提交**

```bash
git add apps/gateway/src/routes/pairing.ts apps/gateway/test/mcp-device-create.test.ts
git commit -m "feat(gateway): add POST /devices/mcp for one-click local MCP device"
```

---

### Task 2: 把 MCP server + 凭据迁到桌面端（CJS），删 npm 包与其发布链路

**Files:**
- Create: `apps/desktop/electron/mcp/server.cjs`（由 `packages/aidb-mcp/bin/server.mjs` 直译）
- Create: `apps/desktop/electron/mcp/credentials.cjs`（由 `packages/aidb-mcp/bin/credentials.mjs` 直译，改写路径与报错文案）
- Create: `apps/desktop/electron/mcp-credentials.test.cjs`（由 `packages/aidb-mcp/test/credentials.test.mjs` 移植）
- Modify: `apps/gateway/test/mcp-server.test.ts`（spawn 目标改为桌面 server.cjs；凭据改走 `/devices/mcp`）
- Delete: `packages/aidb-mcp/`（整目录）、`scripts/aidb-mcp-server.mjs`
- Modify: `packages/aidb-cli/bin/aidb.mjs`（删 `mcp` 分支与 USAGE 行）
- Modify: `package.json`（root `test` 去掉 `@aidb-studio/aidb-studio` 的 workspace run）
- Modify: `.github/workflows/publish-mcp.yml` → 删除
- Modify: `scripts/workflows.test.mjs`（删 `root, MCP and release metadata` 里对 `packages/aidb-mcp` 的断言）
- Modify: `apps/gateway/Dockerfile` + `apps/gateway/test/dockerfile.test.ts`（去掉 `packages/aidb-mcp/package.json` manifest）

**Interfaces:**
- Produces: `require('./mcp/server.cjs').run({ allowWrite?: boolean })`、`require('./mcp/credentials.cjs')` → `{ credentialsPath, readCredentials, writeCredentials, atomicWriteCredentials }`。`writeCredentials(value, dirOverride?)` 支持显式目录（主进程传 `app.getPath('userData')`）。`readCredentials()` 缺文件时报「请先在 设置 → MCP 客户端 启用本机 MCP」。
- Consumes: 无（纯 Node 内置 + 全局 `fetch`）。

- [ ] **Step 1: 写 credentials 失败测试**

新建 `apps/desktop/electron/mcp-credentials.test.cjs`（把 `packages/aidb-mcp/test/credentials.test.mjs` 改成 CJS；断言报错文案改为新提示）：

```js
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { credentialsPath, readCredentials, writeCredentials, atomicWriteCredentials } = require('./mcp/credentials.cjs');

const home = mkdtempSync(join(tmpdir(), 'aidb-mcp-creds-'));
test.after(() => rmSync(home, { recursive: true, force: true }));

test('writeCredentials/readCredentials round-trip with explicit dir', () => {
  const dir = join(home, 'userdata');
  const input = { url: 'http://127.0.0.1:28787', token: 'test-token', deviceId: 'dev-1', pairedAt: '2026-12-13T00:00:00.000Z' };
  writeCredentials(input, dir);
  process.env.AIDB_MCP_CREDENTIALS = join(dir, 'mcp-credentials.json');
  assert.equal(credentialsPath(), process.env.AIDB_MCP_CREDENTIALS);
  assert.deepEqual(readCredentials(), { ...input, scope: 'mcp:readonly' });
  delete process.env.AIDB_MCP_CREDENTIALS;
});

test('failed rename preserves the previous credential', () => {
  const file = join(home, 'atomic', 'mcp-credentials.json');
  mkdirSync(join(home, 'atomic'), { recursive: true });
  writeFileSync(file, JSON.stringify({ url: 'http://a', token: 'old-valid-token', deviceId: 'd1', pairedAt: 'p1' }));
  const failingIo = { writeFileSync, renameSync: () => { throw Object.assign(new Error('EPERM: simulated'), { code: 'EPERM' }); }, unlinkSync: () => {}, chmodSync: () => {} };
  assert.throws(() => atomicWriteCredentials(file, { url: 'http://b', token: 'new', deviceId: 'd2', pairedAt: 'p2' }, failingIo), /EPERM/);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, 'old-valid-token');
});

test('readCredentials throws a clear enable hint when missing', () => {
  process.env.AIDB_MCP_CREDENTIALS = join(home, 'missing.json');
  assert.throws(() => readCredentials(), /设置 → MCP 客户端/);
  delete process.env.AIDB_MCP_CREDENTIALS;
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test apps/desktop/electron/mcp-credentials.test.cjs`
Expected: FAIL（`Cannot find module './mcp/credentials.cjs'`）。

- [ ] **Step 3: 写 credentials.cjs**

新建 `apps/desktop/electron/mcp/credentials.cjs`（把 `credentials.mjs` 直译 CJS，改默认目录为桌面 userData 映射）：

```js
const { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, renameSync, unlinkSync } = require('node:fs');
const { homedir, platform } = require('node:os');
const { dirname, join, resolve } = require('node:path');

// 与 Electron app.getPath('userData') 对齐：linux/mac 用 app 数据目录的子目录。
function defaultUserDataDir() {
  if (platform() === 'win32') return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), '@aidb', 'desktop');
  if (platform() === 'darwin') return join(homedir(), 'Library', 'Application Support', '@aidb', 'desktop');
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), '@aidb', 'desktop');
}

function credentialsPath(dirOverride) {
  if (process.env.AIDB_MCP_CREDENTIALS) return resolve(process.env.AIDB_MCP_CREDENTIALS);
  return join(dirOverride || defaultUserDataDir(), 'mcp-credentials.json');
}

function readCredentials(dirOverride) {
  const file = credentialsPath(dirOverride);
  if (!existsSync(file)) throw new Error('未找到本机 MCP 凭据，请先在 AiDB Studio 设置 → MCP 客户端 点「启用本机 MCP」');
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error('本机 MCP 凭据已损坏，请在设置 → MCP 客户端 重新生成'); }
  for (const key of ['url', 'token', 'deviceId', 'pairedAt']) {
    if (typeof data[key] !== 'string' || !data[key]) throw new Error('本机 MCP 凭据字段不完整，请在设置 → MCP 客户端 重新生成');
  }
  return { url: data.url, token: data.token, deviceId: data.deviceId, pairedAt: data.pairedAt, scope: typeof data.scope === 'string' ? data.scope : 'mcp:readonly' };
}

const fsIo = { writeFileSync, renameSync, unlinkSync, chmodSync };
function atomicWriteCredentials(file, value, io = fsIo) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    io.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    io.renameSync(tmp, file);
  } catch (err) {
    try { io.unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
  io.chmodSync(file, 0o600);
  return file;
}

function writeCredentials(value, dirOverride) {
  const file = credentialsPath(dirOverride);
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWriteCredentials(file, value);
  if (platform() !== 'win32') { try { chmodSync(dir, 0o700); } catch { /* best effort */ } }
  return file;
}

module.exports = { credentialsPath, readCredentials, writeCredentials, atomicWriteCredentials, defaultUserDataDir };
```

- [ ] **Step 4: 写 server.cjs**

新建 `apps/desktop/electron/mcp/server.cjs`（由 `server.mjs` 直译；`pkg.version` 改用 `require('../../package.json').version`；把顶层执行包进 `run()`）：

```js
const { createInterface } = require('node:readline');
const { readCredentials } = require('./credentials.cjs');

function run(options = {}) {
  const pkg = require('../../package.json');
  let base, token;
  try {
    const credentials = readCredentials(options.dir);
    base = (credentials.url || 'http://127.0.0.1:28787').replace(/\/+$/, '');
    token = credentials.token;
  } catch (err) {
    process.stderr.write(`[aidb-mcp] ${err.message}\n`); // 绝不回退 AIDB_TOKEN
    process.exit(1);
  }
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  let tools;
  const wantWrite = options.allowWrite === true;
  async function loadTools() {
    if (tools) return tools;
    const response = await fetch(`${base}/api/agent/tools?for=mcp`, { headers });
    if (!response.ok) throw new Error(`GET /api/agent/tools failed: ${response.status}`);
    const body = await response.json();
    tools = (body.tools ?? []).filter((tool) => {
      const risk = tool.risk ?? 'read';
      if (risk === 'read' || risk === 'dynamic') return true;
      return wantWrite;
    });
    return tools;
  }
  const write = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
  const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
  async function callTool(name, args) {
    const response = await fetch(`${base}/api/agent/tools/${encodeURIComponent(name)}`, { method: 'POST', headers, body: JSON.stringify({ args: args ?? {}, sessionId: 'mcp' }) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) return { isError: true, content: [{ type: 'text', text: body?.error?.message ?? `HTTP ${response.status}` }] };
    return { content: [{ type: 'text', text: JSON.stringify(body.result ?? body, null, 2) }] };
  }
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let message;
    try { message = JSON.parse(text); } catch { process.stderr.write('[aidb-mcp] invalid JSON-RPC line\n'); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.id === undefined) return;
    void (async () => {
      try {
        if (message.method === 'initialize') { reply(message.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'aidb-studio', version: pkg.version } }); return; }
        if (message.method === 'ping') { reply(message.id, {}); return; }
        if (message.method === 'tools/list') { const list = await loadTools(); reply(message.id, { tools: list.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) }); return; }
        if (message.method === 'tools/call') { const name = message.params?.name; if (typeof name !== 'string') { fail(message.id, -32602, 'tools/call requires params.name'); return; } reply(message.id, await callTool(name, message.params?.arguments)); return; }
        fail(message.id, -32601, `Method not found: ${message.method}`);
      } catch (err) { fail(message.id, -32603, String(err?.message ?? err)); }
    })().catch((err) => process.stderr.write(`[aidb-mcp] request failed: ${String(err?.message ?? err)}\n`));
  });
  process.on('unhandledRejection', (err) => process.stderr.write(`[aidb-mcp] unhandled rejection: ${String(err?.message ?? err)}\n`));
  input.on('close', () => process.exit(0));
}

module.exports = { run };
```

- [ ] **Step 5: 运行 credentials 测试通过**

Run: `node --test apps/desktop/electron/mcp-credentials.test.cjs`
Expected: PASS（3 tests）。

- [ ] **Step 6: 迁移 gateway mcp-server 测试到桌面 server + 新端点**

在 `apps/gateway/test/mcp-server.test.ts`：
1. 把 spawn 目标从 `scripts/aidb-mcp-server.mjs` 改为桌面 server 的纯 Node 垫片路径。新建 `apps/desktop/electron/mcp/serve-entry.cjs`：

```js
// 纯 Node 进程入口（gateway 集成测试与手工调试用）：node serve-entry.cjs
require('./server.cjs').run({ allowWrite: process.argv.includes('--allow-write') });
```

2. 把测试里「写凭据」的 token 来源从 `/api/pair/mcp/start` + `/api/pair/mcp/claim` 改为 `POST /api/devices/mcp`（admin 主令牌）：

```ts
// 替换原来的 pair/mcp 取 token 段
const created = await fetch(`http://127.0.0.1:${port}/api/devices/mcp`, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: '{}',
}).then((r) => r.json());
const { token, device } = created;
assert.equal(device.scope, 'mcp:readonly');
```

写凭据那组同理，body `JSON.stringify({ allowWrite: true })`，期望 `scope === 'mcp:write'`。spawn 目标改为 `fileURLToPath(new URL('../../../apps/desktop/electron/mcp/serve-entry.cjs', import.meta.url))`。

- [ ] **Step 7: 运行 gateway mcp-server 测试通过**

Run: `node --import tsx --test apps/gateway/test/mcp-server.test.ts`
Expected: PASS。

- [ ] **Step 8: 删除 npm 包与发布链路**

```bash
git rm -r packages/aidb-mcp scripts/aidb-mcp-server.mjs .github/workflows/publish-mcp.yml
```

- 编辑 `packages/aidb-cli/bin/aidb.mjs`：删除 `} else if (sub === 'mcp') { fail(...) }` 分支（当前 177-178 行），并删除 USAGE 里 `aidb mcp` 那一行（第 20 行）。
- 编辑 `package.json` 的 `test` 脚本：删除 `npm --workspace @aidb-studio/aidb-studio run test && ` 片段。
- 编辑 `scripts/workflows.test.mjs`：删除 `test('root, MCP and release metadata agree...` 整段（第 114-133 行）里的 `const mcp = json(...)`、`mcpReadme` 及相关断言，保留 release/SUPPORT 断言；如该 test 只剩 release 断言，改名去掉 MCP 字样。
- 编辑 `apps/gateway/Dockerfile`：删除 `COPY packages/aidb-mcp/package.json packages/aidb-mcp/package.json` 行。
- 编辑 `apps/gateway/test/dockerfile.test.ts`：从 manifest 数组去掉 `'packages/aidb-mcp/package.json'`。

- [ ] **Step 8b: 重生成 lockfile（删 workspace 包必须重生成，手改无效）**

```bash
npm install --package-lock-only
```

Run: `npm ci --dry-run 2>&1 | tail -5`（或直接 `npm ci` 到一个临时判断）确认不再报 `Missing: @aidb-studio/aidb-studio`。把 `package-lock.json` 一起提交。npm 可能顺带清洗冗余字段，属正常。

- [ ] **Step 9: 门禁与单测**

Run: `node --test scripts/workflows.test.mjs && node --import tsx --test apps/gateway/test/dockerfile.test.ts && npm --workspace @aidb-studio/cli run test`
Expected: 全 PASS（workflows 不再引用 aidb-mcp；dockerfile 断言通过；CLI 测试不依赖 mcp 分支）。

- [ ] **Step 10: 提交**

```bash
git add -A
git commit -m "refactor(mcp): move MCP server into desktop, delete npm package and publish chain"
```

---

### Task 3: 删除旧 `/pair/mcp/*` 码端点与隔离测试

**Files:**
- Modify: `apps/gateway/src/routes/pairing.ts`（删 `pair/mcp/start`、`pair/mcp/claim` 路由及其 `forMcp`/`allowWrite`/`resolveMcpScope` 相关分支的 MCP 部分）
- Delete: `apps/gateway/test/pair-mcp-isolation.test.ts`
- Modify: `apps/gateway/test/pairing.test.ts`（删除任何对 `/pair/mcp/*` 的引用；保留移动端/CLI 配对测试）
- Modify: `docs/05-data-and-api.md`（删两行 API 表；新增 `POST /devices/mcp` 行）

**Interfaces:**
- Consumes: Task 1 的 `POST /devices/mcp`。
- Produces: 网关不再暴露 `/api/pair/mcp/start`、`/api/pair/mcp/claim`（请求 → 404）。

- [ ] **Step 1: 写失败测试（确认端点已消失）**

在 `apps/gateway/test/mcp-device-create.test.ts` 末尾追加：

```ts
test('legacy /pair/mcp endpoints are gone', async () => {
  const start = await g.api('/pair/mcp/start', { method: 'POST', body: '{}' });
  assert.equal(start.status, 404);
  const claim = await g.api('/pair/mcp/claim', { method: 'POST', body: '{}' });
  assert.equal(claim.status, 404);
});
```

Run: `node --import tsx --test apps/gateway/test/mcp-device-create.test.ts`
Expected: FAIL（当前仍返回 200/401，不是 404）。

- [ ] **Step 2: 删除端点**

在 `apps/gateway/src/routes/pairing.ts`：
- 删除两条路由：`router.post('/pair/mcp/start', …)` 与 `router.post('/pair/mcp/claim', …)`。
- `startPair` 的 `forMcp` 形参保留给 CLI 复用（CLI 仍用 `forMcp=true` 取 mcpBridgeAddress），**不要**删 `forMcp` 逻辑本身；仅移除 MCP 专属路由与 `resolveMcpScope` 仅供 MCP 的分支若已无引用。
- 删除 `mcpPairCodes` 若只在上面两路由使用（检查 `deps.mcpPairCodes` 其它引用；`routes.ts` 里如有初始化一并按需保留/清理，但 **`POST /devices/mcp` 复用 `mcpPairingEnabled`，不可删该函数**）。

> 若 `deps.mcpPairCodes` 定义在 `apps/gateway/src/server.ts`，删除两路由后它变无用，可保留定义（无害）或同步删除；优先最小改动：保留定义，仅删路由。

- [ ] **Step 3: 运行测试通过**

Run: `node --import tsx --test apps/gateway/test/mcp-device-create.test.ts`
Expected: PASS（含 legacy 404）。

- [ ] **Step 4: 删隔离测试 + 清理 pairing.test 引用**

```bash
git rm apps/gateway/test/pair-mcp-isolation.test.ts
```

编辑 `apps/gateway/test/pairing.test.ts`：删除任何 `pair/mcp` 断言（保留移动端 `/pair/start` /claim 与 `/pair/cli/*`）。Run: `node --import tsx --test apps/gateway/test/pairing.test.ts`，Expected: PASS。

- [ ] **Step 5: 更新 docs/05**

在 `docs/05-data-and-api.md`：
- 删除 `/pair/mcp/start`、`/pair/mcp/claim` 两行（当前 360-361 行）。
- 在 `/devices` 相关表格处新增一行：
  `| POST | /devices/mcp | 桌面端一键接入本机 MCP：body {allowWrite?,name?,platform?} → {token, device}；仅 admin 主令牌；scope = mcp:readonly/mcp:write；features.mcp=false 时 403 |`
- 更新第 377 行关于「旧包必须升级到走 /pair/mcp/claim」的描述为新端点说明。

- [ ] **Step 6: 提交**

```bash
git add -A
git commit -m "refactor(gateway): remove /pair/mcp code endpoints; document /devices/mcp"
```

---

### Task 4: `AiDB Studio.exe --mcp` 入口分派 + 打包烟测（关键门禁）

**Files:**
- Modify: `apps/desktop/electron/main.cjs`（文件**最顶部**、`require('electron')` 之前插入分派）
- Test（手工/脚本烟测）: `apps/desktop/electron/mcp-smoke.cjs`（新建，供本地/CI 手工跑）

**Interfaces:**
- Consumes: Task 2 的 `require('./mcp/server.cjs').run({ allowWrite })`。
- Produces: 打包态 `AiDB Studio.exe --mcp` 以 stdio 跑 server；`--mcp --allow-write` 开写模式；不初始化窗口/单实例锁。

- [ ] **Step 1: 插入分派**

在 `apps/desktop/electron/main.cjs` 第 1 行之前（成为文件第一条语句）：

```js
// --mcp：以纯 Node 方式跑 stdio MCP Server，不初始化窗口/单实例锁/菜单。
if (process.argv.includes('--mcp')) {
  require('./mcp/server.cjs').run({ allowWrite: process.argv.includes('--allow-write') });
  return; // CommonJS 模块顶层 return 终止本模块，后续 GUI 逻辑不执行
}
```

- [ ] **Step 2: 冒烟脚本**

新建 `apps/desktop/electron/mcp-smoke.cjs`（父进程用管道拉起 exe，喂 JSON-RPC，校验 stdout 纯 JSON-RPC）：

```js
// 用法：node apps/desktop/electron/mcp-smoke.cjs "<exe路径>" [--run-as-node]
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const exe = process.argv[2];
const runAsNode = process.argv.includes('--run-as-node');
if (!exe) { console.error('usage: node mcp-smoke.cjs <exe> [--run-as-node]'); process.exit(2); }
const args = runAsNode ? [require('node:path').join(__dirname, 'mcp', 'serve-entry.cjs')] : ['--mcp'];
const env = { ...process.env };
if (runAsNode) env.ELECTRON_RUN_AS_NODE = '1';
const child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
const rl = createInterface({ input: child.stdout });
const lines = [];
let stderr = '';
child.stderr.on('data', (c) => { stderr += c; });
const pending = new Map();
rl.on('line', (line) => {
  lines.push(line);
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
const call = (id, method, params) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error(`timeout ${method}`)), 10000);
  pending.set(id, (m) => { clearTimeout(t); res(m); });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
(async () => {
  try {
    const init = await call(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
    if (init.result?.serverInfo?.name !== 'aidb-studio') throw new Error('bad serverInfo');
    const listed = await call(2, 'tools/list', {});
    const names = (listed.result?.tools ?? []).map((t) => t.name);
    if (!names.includes('list_connections')) throw new Error('missing list_connections');
    for (const l of lines) JSON.parse(l); // 每行必须是 JSON-RPC
    console.log('SMOKE_OK', 'tools=', names.length, 'stderr_empty=', stderr.trim() === '');
    child.stdin.end();
  } catch (err) {
    console.error('SMOKE_FAIL', err.message, '\nSTDERR:', stderr.slice(0, 400));
    child.kill(); process.exit(1);
  }
})();
```

- [ ] **Step 3: 构建桌面端并跑 GUI-launch 烟测（关键判定）**

```bash
npm run build:desktop
node apps/desktop/electron/mcp-smoke.cjs "apps/desktop/release/win-unpacked/AiDB Studio.exe"
```

先决条件：本机已 `npm install` 并启动过桌面端（存在 `%APPDATA%\@aidb\desktop\mcp-credentials.json`）；否则先在设置页启用（Task 5 未完成时，可用临时脚本直调 `POST /api/devices/mcp` 造凭据写入 `%APPDATA%\@aidb\desktop\mcp-credentials.json`，或跑 serve-entry 路径 `--run-as-node` 验证 server 本身）。

Expected（GUI launch）: 打印 `SMOKE_OK … stderr_empty= true`，stdout 每行是 JSON-RPC，无 Chromium 噪声。
- 若 GUI launch stdout 被污染（`SMOKE_FAIL` 或出现非 JSON 行）：**采用回退机制**——MCP 客户端配置改用 `ELECTRON_RUN_AS_NODE` 方式：`command` = exe，`args` = [`<exe目录>/resources/app.asar/electron/mcp/serve-entry.cjs`]，`env` = `{"ELECTRON_RUN_AS_NODE":"1"}`；用 `node mcp-smoke.cjs "<exe>" --run-as-node` 复验 `SMOKE_OK`。在该情况下，Task 5 生成的「客户端配置」改产出此形态（`args` 与 `env`），并在 SettingsModal 注释说明原因。

- [ ] **Step 4: 提交**

```bash
git add apps/desktop/electron/main.cjs apps/desktop/electron/mcp-smoke.cjs apps/desktop/electron/mcp/serve-entry.cjs
git commit -m "feat(desktop): run stdio MCP server via 'AiDB Studio.exe --mcp'"
```

---

### Task 5: 设置页「本机 MCP」一键接入（IPC + 卡片）

**Files:**
- Modify: `apps/desktop/electron/main.cjs`（新增 IPC `mcp:enable-local`、`mcp:disable-local`）
- Modify: `apps/desktop/electron/preload.cjs`（暴露 `mcp` 通道）
- Modify: `apps/desktop/src/lib/api.ts`（删 `pairMcpStart`；不再新增 MCP API，走 IPC）
- Modify: `apps/desktop/src/store.ts`（删 `mcpPairing`/`startMcpPairing`；新增 `enableLocalMcp`/`disableLocalMcp` 或复用组件本地态）
- Modify: `apps/desktop/src/components/SettingsModal.tsx`（替换 MCP 配对卡片为「本机接入」卡片）
- Test: `apps/desktop/test/mcp-local-ui.test.ts`（新建，纯逻辑：构造客户端配置字符串）

**Interfaces:**
- Produces（IPC）: `window.aidbDesktop.mcp.enableLocal({ allowWrite })` → `Promise<{ ok: true, scope, command, args, env?, configJson, instruction } | { ok:false, code }>`；`mcp.disableLocal()` → `Promise<{ ok: boolean }>`。
- Consumes: 网关 `POST /api/devices/mcp`、`DELETE /api/devices/:id`；`credentials.cjs.writeCredentials(value, userDataDir)`。

- [ ] **Step 1: 写配置字符串单测（失败）**

新建 `apps/desktop/test/mcp-local-ui.test.ts`：

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMcpClientConfig } from '../src/lib/mcpLocal';

test('buildMcpClientConfig quotes exe path and adds --mcp', () => {
  const cfg = JSON.parse(buildMcpClientConfig({ exePath: 'C:\\Program Files\\AiDB Studio\\AiDB Studio.exe', allowWrite: false }));
  assert.deepEqual(cfg.mcpServers.aidb.command, 'C:\\Program Files\\AiDB Studio\\AiDB Studio.exe');
  assert.deepEqual(cfg.mcpServers.aidb.args, ['--mcp']);
});

test('buildMcpClientConfig appends --allow-write', () => {
  const cfg = JSON.parse(buildMcpClientConfig({ exePath: 'C:\\AiDB\\AiDB Studio.exe', allowWrite: true }));
  assert.deepEqual(cfg.mcpServers.aidb.args, ['--mcp', '--allow-write']);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --import tsx --test apps/desktop/test/mcp-local-ui.test.ts`
Expected: FAIL（`../src/lib/mcpLocal` 不存在）。

- [ ] **Step 3: 写 buildMcpClientConfig**

新建 `apps/desktop/src/lib/mcpLocal.ts`：

```ts
export function buildMcpClientConfig(input: { exePath: string; allowWrite: boolean }): string {
  const args = input.allowWrite ? ['--mcp', '--allow-write'] : ['--mcp'];
  return JSON.stringify({ mcpServers: { aidb: { command: input.exePath, args } } }, null, 2);
}
```

Run: `node --import tsx --test apps/desktop/test/mcp-local-ui.test.ts` → PASS。

- [ ] **Step 4: 主进程 IPC `mcp:enable-local`**

在 `apps/desktop/electron/main.cjs` 的 `ipcMain.handle('bridge:restart'…)` 附近新增（需 `require('../apps/...')` 方式加载桌面 mcp 凭据模块：`const mcpCredentials = require('./mcp/credentials.cjs');` 与 `const { buildMcpClientConfig } = await import(...)?`——主进程是 CJS，直接内联配置生成避免跨 src/ts 依赖，见下）：

```js
const mcpCredentials = require('./mcp/credentials.cjs');

function buildLocalMcpConfig(exePath, allowWrite) {
  const args = allowWrite ? ['--mcp', '--allow-write'] : ['--mcp'];
  return JSON.stringify({ mcpServers: { aidb: { command: exePath, args } } }, null, 2);
}

ipcMain.handle('mcp:enable-local', async (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event?.sender !== mainWindow.webContents) return { ok: false, code: 'MCP_UNAVAILABLE' };
  if (!gatewayInfo) return { ok: false, code: 'MCP_BRIDGE_NOT_READY' };
  const allowWrite = payload?.allowWrite === true;
  const userData = app.getPath('userData');
  // 重新生成：先吊销旧 MCP 设备（若存在），避免设备堆积。
  try {
    const old = mcpCredentials.readCredentials(userData);
    if (old.deviceId) await fetch(`http://127.0.0.1:${gatewayInfo.port}/api/devices/${encodeURIComponent(old.deviceId)}`, { method: 'DELETE', headers: { authorization: `Bearer ${gatewayInfo.token}` } }).catch(() => {});
  } catch { /* 无旧凭据，忽略 */ }
  const response = await fetch(`http://127.0.0.1:${gatewayInfo.port}/api/devices/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${gatewayInfo.token}` }, body: JSON.stringify({ allowWrite }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body?.token) return { ok: false, code: body?.error?.code ?? 'MCP_CREATE_FAILED' };
  const scope = body.device?.scope ?? 'mcp:readonly';
  mcpCredentials.writeCredentials({ url: `http://127.0.0.1:${gatewayInfo.port}`, token: body.token, deviceId: body.device?.id ?? '', pairedAt: new Date().toISOString(), scope }, userData);
  const configJson = buildLocalMcpConfig(process.execPath, allowWrite);
  return { ok: true, scope, deviceId: body.device?.id ?? '', configJson };
});

ipcMain.handle('mcp:disable-local', async () => {
  try {
    const old = mcpCredentials.readCredentials(app.getPath('userData'));
    if (old.deviceId && gatewayInfo) await fetch(`http://127.0.0.1:${gatewayInfo.port}/api/devices/${encodeURIComponent(old.deviceId)}`, { method: 'DELETE', headers: { authorization: `Bearer ${gatewayInfo.token}` } }).catch(() => {});
  } catch { /* ignore */ }
  return { ok: true };
});
```

- [ ] **Step 5: preload 暴露通道**

在 `apps/desktop/electron/preload.cjs` 的 `contextBridge.exposeInMainWorld({...})` 里加：

```js
  mcp: {
    enableLocal: (payload) => ipcRenderer.invoke('mcp:enable-local', payload),
    disableLocal: () => ipcRenderer.invoke('mcp:disable-local'),
  },
```

- [ ] **Step 6: 删旧配对链**

- `apps/desktop/src/lib/api.ts`：删除 `pairMcpStart`（第 1063 行）。
- `apps/desktop/src/store.ts`：删除 `mcpPairing?` 字段（第 345 行附近）、`startMcpPairing` 声明（第 437 行附近）与实现（第 2235-2242 行附近）。
- `apps/desktop/src/components/SettingsModal.tsx`：删除 `mcpPairing`、`startMcpPairing`、`mcpSecondsLeft`（第 92/99/102/104 行相关）、`useNow` 的 mcp 依赖；把 1262-1295 的 MCP 卡片替换为下面的新卡片。

- [ ] **Step 7: 新卡片 UI**

把 `SettingsModal.tsx` 中 MCP 配对卡片（1262-1295）替换为「本机接入」卡片（组件顶部新增局部状态 `const [mcpConfigJson, setMcpConfigJson] = useState('');` 与 `const [mcpAllowWrite, setMcpAllowWrite] = useState(false);` 若已存在则复用）：

```tsx
<div className="setting-card">
  <div className="row">
    <KeyRound size={14} />
    <strong style={{ fontSize: 12 }}>{tr("本机 MCP 客户端")}</strong>
    <div className="spacer" />
    <button className="btn small" data-testid="mcp-enable-local" onClick={async () => {
      const desktop = (window as any).aidbDesktop;
      const result = await desktop?.mcp?.enableLocal({ allowWrite: mcpAllowWrite });
      if (result?.ok) { setMcpConfigJson(result.configJson); await loadDevices(); }
      else notify('error', t('error'), result?.code ?? '失败');
    }}>
      <RefreshCw size={11} /> {tr("启用本机 MCP")}
    </button>
  </div>
  <label className="row" style={{ marginTop: 6, gap: 8, cursor: 'pointer' }} data-testid="mcp-allow-write-toggle">
    <input type="checkbox" checked={mcpAllowWrite} onChange={(e) => setMcpAllowWrite(e.target.checked)} />
    <span style={{ fontSize: 12 }}>{tr("允许写操作（受控：非破坏性且仅限开发/预发连接）")}</span>
  </label>
  {mcpConfigJson ? (
    <div className="pair-panel">
      <p className="hint">{tr("把下面这段加入 MCP 客户端的 mcpServers；客户端读取数据时 AiDB Studio 需保持运行。")}</p>
      <pre className="mono" style={{ whiteSpace: 'pre-wrap', fontSize: 12 }} data-testid="mcp-config-json">{mcpConfigJson}</pre>
      <div className="row" style={{ gap: 8, marginTop: 6 }}>
        <button className="btn small" onClick={() => void navigator.clipboard.writeText(mcpConfigJson)}>{tr("复制配置")}</button>
        <button className="btn small" onClick={() => void navigator.clipboard.writeText(tr("请把 AiDB 添加为本机的 MCP 服务器（名称 aidb，传输方式 stdio，命令与参数见上次复制的配置），写入当前 AI 客户端的 MCP 配置并说明如何重载生效。"))}>{tr("复制指令")}</button>
        <div className="spacer" />
        <button className="btn small" onClick={async () => { await (window as any).aidbDesktop?.mcp?.disableLocal(); setMcpConfigJson(''); await loadDevices(); }}>{tr("吊销")}</button>
      </div>
    </div>
  ) : (
    <p className="hint" style={{ marginTop: 8 }}>{tr("点「启用本机 MCP」生成本机凭据，再复制配置到 Claude Code / Cursor / Cline 等客户端。验证码只用于手机远程连接。")}</p>
  )}
</div>
```

> 注：`notify`/`loadDevices`/`t` 均为 `SettingsModal` 已有引用（对照同文件设备卡）。若 `notify` 不在作用域，用所在 store 的 `useApp((s) => s.notify)`。

- [ ] **Step 8: i18n 抽取**

Run: `npm run i18n:extract`
Expected: 生成新键到 `apps/desktop/src/i18n/locales/*.json`；`npm run verify:i18n` 无缺口（如仍有缺口按提示补 en/zh-CN 源）。

- [ ] **Step 9: 类型检查 + 单测**

先把新测试加入 `apps/desktop/package.json` 的 `test` 脚本 allowlist（该脚本是显式文件清单，不是 glob；不加则永不运行）：在 `test` 字符串中追加 ` test/mcp-local-ui.test.ts`（放在既有某个 `test/*.test.ts` 之后、保持同一 `node --import tsx --test` 调用体内）。

Run: `npm --workspace apps/desktop run typecheck && node --import tsx --test apps/desktop/test/mcp-local-ui.test.ts`
Expected: PASS。

- [ ] **Step 10: 提交**

```bash
git add -A
git commit -m "feat(desktop): one-click local MCP enable card, drop pairing-code MCP UI"
```

---

### Task 6: 文档 / README / 契约 / 术语同步

**Files:**
- Modify: `docs/12-bots-and-mcp.md`（§5 本机 MCP 段重写）
- Modify: `docs/31-aidb-cli.md`（删 `aidb mcp` 段落）
- Modify: `docs/25-architecture-refactor-2026-11-20.md`（删 `packages/aidb-mcp` / `/pair/mcp/*` 引用）
- Modify: `docs/28-product-ux-optimization-plan.md`（D4 注记指向 `--mcp`）
- Modify: `docs/CHANGELOG.md`（新增 v0.0.13 段，用户可感知变更）
- Modify: `README.md` + `README.zh-CN.md` + 其余 19 个 `README.*.md`（MCP 段落替换）
- Modify: `CLAUDE.md`（架构图删 `packages/aidb-mcp`；workspaces 名列表去掉）

**Interfaces:** 无（纯文档）。

- [ ] **Step 1: 全局定位引用**

Run: `Grep "aidb-studio/aidb-studio|npx -y @aidb|aidb mcp|packages/aidb-mcp"`
逐文件改。

- [ ] **Step 2: README MCP 段（中英主文件）**

把 `README.zh-CN.md:577-587` 的 MCP 段替换为：

```md
- **本机 MCP（出站）**：在 **设置 → MCP 客户端** 点「启用本机 MCP」，复制生成的客户端配置到 Claude Code / Claude Desktop / Cursor / Cline / Zed 等 stdio 客户端即可，无需 npm、无需验证码。配置形如：

  ```json
  { "mcpServers": { "aidb": { "command": "C:\\Program Files\\AiDB Studio\\AiDB Studio.exe", "args": ["--mcp"] } } }
  ```

  客户端读取数据时 AiDB Studio 需保持运行。凭据为受限 `mcp:readonly` 设备（勾选「允许写操作」则为受控 `mcp:write`），可随时在 设置 → 设备 吊销。验证码只用于手机远程连接与 `aidb` CLI。
```

`README.md:585-595` 同步英文版。其余 19 个语言 README 按同义本地化措辞替换（若无法逐语言精译，保持结构一致、复用英文正文并在中文与日韩等已有译文处替换为对应语言；至少确保不再出现 `npx -y @aidb-studio/aidb-studio`）。

- [ ] **Step 3: docs/12 §5 重写**

把「§5 MCP 客户端（出站）」整段替换为：本机 exe `--mcp` + 设置页一键接入；说明 `--mcp` 是瘦客户端、要求 Bridge 运行、`mcp:readonly`/`mcp:write` 边界不变；删除 npx 三步骤与 6 位码 MCP 说明；明确「验证码仅用于移动端远程连接与 CLI」。

- [ ] **Step 4: docs/31 / docs/25 / docs/28**

- `docs/31-aidb-cli.md`：删除「aidb mcp 复用 @aidb-studio/aidb-studio」类段落；补一句「CLI 只服务脚本/CI 的 REST 用法，MCP 走桌面端 `--mcp`」。
- `docs/25…md`：删所有 `packages/aidb-mcp`、`/pair/mcp/*` 行；如提到 MCP 出站，改为桌面 exe `--mcp`。
- `docs/28…md`：D4「MCP 写 scope」段落末补「（0.0.13 起 MCP 改本机 `--mcp` 一键接入，见 docs/34）」。

- [ ] **Step 5: CHANGELOG + CLAUDE.md**

- `docs/CHANGELOG.md` 顶部加 `## v0.0.13` 段，条目如：
  `- 本机 MCP 直连：设置页一键启用，MCP 客户端用 "AiDB Studio.exe" --mcp 接入，无需 npm、无需验证码。`
  `- 移除 @aidb-studio/aidb-studio npm 包与 MCP 配对码（验证码仅用于手机远程连接与 CLI）。`
- `CLAUDE.md`：架构代码块删 `packages/aidb-mcp` 行；第 109 行 workspace 名列表去掉 `@aidb-studio/aidb-studio`。

- [ ] **Step 6: 文档门禁**

Run: `npm run verify:docs && npm run verify:terms`
Expected: PASS（若无新增必填标题需求；`docs/34` 已含 Windows/macOS/Linux 等平台词，满足平台覆盖检查）。

- [ ] **Step 7: 提交**

```bash
git add -A
git commit -m "docs: switch MCP docs to local --mcp, add v0.0.13 changelog"
```

---

### Task 7: 全量门禁与真机收尾

**Files:** 无新增（验证）。

- [ ] **Step 1: 本地快/全量门禁**

```bash
npm run verify:docs
npm run verify:terms
npm run verify:controls
npm run verify:i18n
npm run typecheck
npm test
```

Expected: 全绿（`npm test` 里 desktop 的 `electron/*.test.cjs` glob 会带上 `mcp-credentials.test.cjs`；gateway 测试不再依赖已删的 npm 包）。

- [ ] **Step 2: 构建 + exe 烟测**

```bash
npm run build
npm run build:desktop
node apps/desktop/electron/mcp-smoke.cjs "apps/desktop/release/win-unpacked/AiDB Studio.exe"
```

Expected: `SMOKE_OK`（GUI launch；若失败按 Task 4 Step 3 的回退形态 `--run-as-node` 验证并在设置页改用 `ELECTRON_RUN_AS_NODE` 配置）。

- [ ] **Step 3: 真机 UI 路径（手动/截图）**

启动安装版 → 设置 → MCP 客户端 → 「启用本机 MCP」→ 断言：出现配置 JSON（含 `AiDB Studio.exe` 与 `--mcp`）、「复制配置」「复制指令」「吊销」可用；设备列表新增一条 scope=mcp 的设备；点「吊销」后设备消失；再「启用」不叠加重复设备（重新生成先吊销旧的）。把真实 Claude Code / Cursor 配一条 `--mcp`，跑 `list_connections` 验证能取到数据（Bridge 需运行）。

- [ ] **Step 4: 更新 docs/34 状态**

把 `docs/34-local-mcp-exe-2026-12-13.md` 顶部「状态：设计待审」改为「状态：已实现（0.0.13）」并在末尾追加实现备注（含 GUI-launch 或 ELECTRON_RUN_AS_NODE 的最终选择）。

- [ ] **Step 5: 提交**

```bash
git add -A
git commit -m "chore(mcp): verify full gate and exe smoke for local MCP"
```

---

## Self-Review

**Spec coverage：**
- exe `--mcp` 瘦客户端 → Task 4；要求 Bridge 运行（server 读凭据失败/连不上报错）→ Task 2 server.cjs + Task 7 真机。
- UI 一键接入（无验证码）→ Task 1 端点 + Task 5 IPC/卡片。
- 删 npm 包与发布链路 → Task 2 Step 8；删 `/pair/mcp/*` → Task 3。
- `aidb mcp` 删除 → Task 2 Step 8。
- 凭据路径改桌面 userData + 0600 原子写 → Task 2 credentials.cjs + 测试。
- 文档/契约/i18n/README/CHANGELOG/CLAUDE.md → Task 6。
- 测试计划（server/credentials/gateway 新端点/exe 烟测/UI/门禁）→ Task 1-7 各 Step。
- 风险：GUI-launch stdout 污染的回退 → Task 4 Step 3 明确回退到 `ELECTRON_RUN_AS_NODE`；旧 npm 用户迁移 → Task 6 文档；依赖维护者 `npm deprecate`（计划外，需人工一次）。

**Placeholder scan：** 无 TBD；每个 code step 给出可粘贴代码或精确文件/行删除指令。

**Type consistency：** `run({ allowWrite, dir })`、`writeCredentials(value, dirOverride)`、`POST /devices/mcp` 返回 `{ token, device }`、IPC `mcp.enableLocal({allowWrite})` 返回 `{ ok, scope, deviceId, configJson }` 在各任务中一致使用。

**已知缺口（实现时确认）：**
- `apps/gateway/src/routes/pairing.ts` 的 `str/obj` 从 `./shared` 导入已存在（本文件已 import `str, obj`）；Task 1 直接用，无需新增 import。
- `main.cjs` 里 `fetch` 在 Electron 主进程可用（Node 22 全局 fetch）；若打包 Node 版本受限，用 `http` 模块替代（Task 5 Step 4 处）。
- 若 GUI-launch `--mcp` stdout 被 Chromium 污染，Task 4 回退形态会改变 Task 5 的 `configJson` 产物，两处需一起改（已在 Task 4/5 标注）。
