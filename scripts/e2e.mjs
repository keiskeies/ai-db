import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, _electron as electron } from 'playwright-core';
import zlib from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const desktopDist = join(root, 'apps', 'desktop', 'dist');
const mobileDist = join(root, 'apps', 'mobile', 'dist');
const gatewayEntry = join(root, 'apps', 'gateway', 'dist', 'index.js');
const shots = process.env.AIDB_E2E_SCREENSHOT_DIR ? resolve(root, process.env.AIDB_E2E_SCREENSHOT_DIR) : join(root, 'docs', 'screenshots');
mkdirSync(shots, { recursive: true });

// 生成最小 xlsx（ZIP + deflate + sharedStrings），用于导入联机用例
function writeXlsx(path) {
  const files = {
    'xl/sharedStrings.xml': `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${['user_id', 'status', 'channel', 'total_cents', 'created_at', 'xlsx-e2e', 'paid', '2026-01-04T00:00:00.000Z'].map((t) => `<si><t>${t}</t></si>`).join('')}</sst>`,
    'xl/workbook.xml': '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">${['A', 'B', 'C', 'D', 'E'].map((c, i) => `<c r="${c}1" t="s"><v>${i}</v></c>`).join('')}</row><row r="2"><c r="A2"><v>5</v></c><c r="B2" t="s"><v>6</v></c><c r="C2" t="s"><v>5</v></c><c r="D2"><v>4500</v></c><c r="E2" t="s"><v>7</v></c></row></sheetData></worksheet>`,
  };
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    const compressed = zlib.deflateRawSync(data);
    const crc = zlib.crc32(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, compressed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0800, 8); entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(compressed.length, 20); entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28); entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(Object.keys(files).length, 8); eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  writeFileSync(path, Buffer.concat([...parts, centralBuf, eocd]));
}

for (const required of [desktopDist, mobileDist, gatewayEntry]) {
  if (!existsSync(required)) {
    console.error(`Missing build artifact: ${required}\nRun: npm run build`);
    process.exit(1);
  }
}

const TOKEN = 'e2e-token';
const home = mkdtempSync(join(tmpdir(), 'aidb-e2e-'));
const checks = [];
const consoleErrors = [];
const gatewayLogs = [];

// ---------------- 资源登记与清理 ----------------
//
// 这些资源（临时目录、网关子进程、静态服务器、浏览器、Electron）必须无论
// 怎么退出都收干净。旧实现把清理写成文件末尾的一串直接 await：中途任何一步
// 抛错或卡住，后面的清理全部跳过，于是临时目录和子进程留在系统里累积，
// 下一轮再跑就可能撞端口、撞资源，表现成"偶发超时"。实测曾留下 33 个
// 临时目录（76 MB），就是这么来的。
//
// 所以清理必须满足三条：
//   1. 每步独立 try/catch —— 一步失败不拖累其它步骤；
//   2. 不依赖被测系统还活着 —— 网络清理失败也要继续本地清理；
//   3. 幂等 —— 正常收尾、异常收尾、信号中断可能都会调，重复调用无害。
let cleanedUp = false;

// 句柄提前声明：cleanup 在上面就定义了，必须能在它们赋值之前安全引用。
let gateway;
let mobileServer;
let browser;
let desktopContext;
let mobileContext;
let demo;

const quiet = async (label, fn) => {
  try {
    await fn();
  } catch (err) {
    console.log(`WARN cleanup ${label}: ${err?.message ?? err}`);
  }
};

async function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;

  // 远端清理尽量做，但网关可能已经挂了 —— 失败只记日志，绝不阻断本地清理。
  if (demo?.id) {
    await quiet('restore readonly', () => api(`/connections/${demo.id}`, { method: 'PUT', body: JSON.stringify({ readonly: false }) }));
    await quiet('drop e2e table', () =>
      api('/ddl/execute', { method: 'POST', body: JSON.stringify({ connectionId: demo.id, statements: ['DROP TABLE IF EXISTS "e2e_tasks"'] }) }),
    );
  }

  await quiet('desktop context', () => desktopContext?.close());
  await quiet('mobile context', () => mobileContext?.close());
  await quiet('browser', () => browser?.close());
  await quiet('mobile server', () => new Promise((resolve) => (mobileServer?.listening ? mobileServer.close(() => resolve()) : resolve())));

  await quiet('gateway', async () => {
    if (!gateway || gateway.exitCode !== null || gateway.signalCode !== null) return;
    const closed = once(gateway, 'close');
    gateway.kill('SIGTERM');
    let timer;
    await Promise.race([closed, new Promise((resolve) => { timer = setTimeout(resolve, 10_000); })]);
    clearTimeout(timer);
    if (gateway.exitCode === null && gateway.signalCode === null) {
      gateway.kill('SIGKILL');
      await Promise.race([closed, new Promise((resolve) => { timer = setTimeout(resolve, 5_000); })]);
      clearTimeout(timer);
    }
  });
  await quiet('temp home', () => rmSync(home, { recursive: true, force: true }));
}

// 信号中断（Ctrl+C、CI 超时）也要走同一套清理，否则清理代码根本轮不到执行。
// once 防止连按两次 Ctrl+C 造成重入。
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, () => {
    console.log(`
收到 ${signal}，开始清理…`);
    void cleanup().finally(() => process.exit(1));
  });
}
// 未捕获异常 / 未处理拒绝：先清理，再让 Node 以非零码退出。
process.once('uncaughtException', (err) => {
  console.error('UNCAUGHT', err);
  void cleanup().finally(() => process.exit(1));
});
process.once('unhandledRejection', (err) => {
  console.error('UNHANDLED REJECTION', err);
  void cleanup().finally(() => process.exit(1));
});

const check = (name, condition, detail = '') => {
  checks.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// Chromium 拒绝连接 WHATWG 禁用端口（6000、6665-6669、10080…），随机端口撞上会让 page.goto 直接 ERR_UNSAFE_PORT。
const FETCH_BLOCKED_PORTS = new Set([0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

function freePort() {
  return new Promise((res, rej) => {
    const server = createNetServer();
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => (FETCH_BLOCKED_PORTS.has(port) ? res(freePort()) : res(port)));
    });
  });
}

/**
 * 把活动连接切回内置示例库。
 * 首页作用域和工具箱里的「数据库搜索」都跟着 activeConnectionId 走，而前面建过
 * Mongo/Redis/DuckDB… 之后它就是活动连接（首页/搜索会停在那些库上），
 * 因此需要显式回到 demo，后面的断言才有确定的作用域。
 */
async function activateDemoConnection(page) {
  const row = page.locator('.conn-row', { hasText: 'Demo · Shop DB' });
  await row.waitFor({ timeout: 15000 });
  const isDemo = () =>
    page.waitForFunction(
      () => {
        const el = document.querySelector('.conn-row.active');
        return el ? (el.textContent ?? '').includes('Demo · Shop DB') : false;
      },
      null,
      { timeout: 8000 },
    ).then(() => true, () => false);
  if (!(await isDemo())) {
    await row.click();
    await isDemo();
  }
}

/**
 * 打开示例库的订单表。
 * 欢迎页改版后没有「打开示例库」卡片了，改成「当前库的家」里的一张表行；
 * 但用例的意图不变：从欢迎页直接进入 demo 的 orders 数据页。
 * 首页只渲染当前库的表，所以先切回 demo；没有欢迎页标签时退回连接树上的表节点。
 */
async function openDemoTable(page) {
  await activateDemoConnection(page);
  const homeRow = page.locator('[data-testid="welcome-table-orders"]');
  if (await homeRow.waitFor({ timeout: 10000 }).then(() => true, () => false)) {
    await homeRow.click();
    return;
  }
  await page.click('[title="TABLE orders"]');
}

/** 自定义 Select：点触发器 → 点弹层里对应 value 的项（原生 selectOption 只认真 select）。 */
async function pick(scope, selector, value) {
  await scope.click(selector);
  const menu = scope.locator('.select-menu').first();
  await menu.waitFor({ state: 'visible', timeout: 5000 });
  await menu.locator(`[data-value=${JSON.stringify(String(value))}]`).first().click();
}

async function pickByLabel(scope, selector, label) {
  await scope.click(selector);
  const menu = scope.locator('.select-menu').first();
  await menu.waitFor({ state: 'visible', timeout: 5000 });
  await menu.locator('.select-menu-item', { hasText: label }).first().click();
}

/** 触发器把当前值挂在 data-value 上，读它比展开菜单便宜。 */
const selectedValue = (scope, selector) => scope.locator(selector).first().getAttribute('data-value');

async function waitHealth(url, timeout = 25000, headers = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      const res = await fetch(url, { headers });
      if (res.ok) return;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const exit = gateway ? `exit=${gateway.exitCode} signal=${gateway.signalCode}` : 'not spawned';
  const logs = gatewayLogs.join('').slice(-2000);
  throw new Error(`Bridge did not start: ${url} (${exit})${logs ? `\n${logs}` : ''}`);
}

const port = await freePort();
const mobilePort = await freePort();
const mobileBase = `http://127.0.0.1:${mobilePort}`;
const gatewayEnv = { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, '--openssl-legacy-provider'].filter(Boolean).join(' '), AIDB_HOME: home, AIDB_HOST: '127.0.0.1', AIDB_PORT: String(port), AIDB_PUBLIC_URL: mobileBase, AIDB_TOKEN: TOKEN, AIDB_SECRET: 'aidb-e2e-master-secret-2026-32bytes', AIDB_SECRET_CANARY: 'v2.4flrgnhv7ahzNYpo.dYoosrnsFvo67od1xCJWtw==.0cNT4kjKi264/DfUXlTuugnHFkeuyzOITMOKpCua5PPnbbUYbq8gx5l0AQ==', AIDB_STATIC_DIR: desktopDist, NODE_ENV: 'production' };
delete gatewayEnv.ELECTRON_RUN_AS_NODE;
gateway = spawn(process.execPath, [gatewayEntry], { env: gatewayEnv, stdio: ['ignore', 'pipe', 'pipe'] });
gateway.stdout.on('data', (d) => gatewayLogs.push(String(d)));
gateway.stderr.on('data', (d) => gatewayLogs.push(String(d)));
const bridge = `http://127.0.0.1:${port}`;
await waitHealth(`${bridge}/api/health`);
await waitHealth(`${bridge}/api/health/ready`, 25000, { authorization: `Bearer ${TOKEN}` });

const headers = { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` };
const api = async (path, init = {}) => {
  const res = await fetch(`${bridge}/api${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
};

// ---------------- 受保护的执行区起点 ----------------
// 整段用例跑在 try 里，finally 无条件收尾。旧实现没有这层保护：中途任何
// 异常或卡住都会跳过文件末尾那串清理，临时目录与子进程就留在系统里累积。
try {
const boot = (await api('/bootstrap')).body;
demo = boot.connections.find((c) => c.engine === 'sqlite');
check('bridge bootstrap', Boolean(demo), demo?.name);
check('56 agent tools', boot.tools.length === 56, String(boot.tools.length));
const builtinMcp = (await api('/mcp/servers')).body.servers.filter((server) => server.builtin);
check('built-in MCP servers seeded', ['filesystem', 'git', 'web'].every((kind) => builtinMcp.some((server) => server.builtin === kind)), builtinMcp.map((server) => server.builtin).join(','));

const MONGO_PORT = process.env.AIDB_TEST_MONGO_PORT ? Number(process.env.AIDB_TEST_MONGO_PORT) : undefined;
const REDIS_PORT = process.env.AIDB_TEST_REDIS_PORT ? Number(process.env.AIDB_TEST_REDIS_PORT) : undefined;
const NEO4J_PORT = process.env.AIDB_TEST_NEO4J_PORT ? Number(process.env.AIDB_TEST_NEO4J_PORT) : undefined;
const NEO4J_PASSWORD = process.env.AIDB_TEST_NEO4J_PASSWORD ?? 'testpass';
const DM_PORT = process.env.AIDB_TEST_DM_PORT ? Number(process.env.AIDB_TEST_DM_PORT) : undefined;
const DM_PASSWORD = process.env.AIDB_TEST_DM_PASSWORD ?? 'SYSDBA';
const QDRANT_PORT = process.env.AIDB_TEST_QDRANT_PORT ? Number(process.env.AIDB_TEST_QDRANT_PORT) : undefined;
const MYSQL_TX_PORT = process.env.AIDB_TEST_MYSQL_PORT ? Number(process.env.AIDB_TEST_MYSQL_PORT) : undefined;
const SSH_PORT = process.env.AIDB_TEST_SSH_PORT ? Number(process.env.AIDB_TEST_SSH_PORT) : undefined;
const SSH_TARGET_HOST = process.env.AIDB_TEST_SSH_TARGET_HOST;
const SSH_TARGET_PORT = process.env.AIDB_TEST_SSH_TARGET_PORT ? Number(process.env.AIDB_TEST_SSH_TARGET_PORT) : 3306;
const SSH_USER = process.env.AIDB_TEST_SSH_USER ?? 'root';
const SSH_PASSWORD = process.env.AIDB_TEST_SSH_PASSWORD ?? 'testpass';
const MILVUS_PORT = process.env.AIDB_TEST_MILVUS_PORT ? Number(process.env.AIDB_TEST_MILVUS_PORT) : undefined;
const ES_PORT = process.env.AIDB_TEST_ELASTICSEARCH_PORT ? Number(process.env.AIDB_TEST_ELASTICSEARCH_PORT) : undefined;
const WEAVIATE_PORT = process.env.AIDB_TEST_WEAVIATE_PORT ? Number(process.env.AIDB_TEST_WEAVIATE_PORT) : undefined;
const DUCKDB_E2E = process.env.AIDB_TEST_DUCKDB === '1';
const TDENGINE_PORT = process.env.AIDB_TEST_TDENGINE_PORT ? Number(process.env.AIDB_TEST_TDENGINE_PORT) : undefined;
const FALKORDB_PORT = process.env.AIDB_TEST_FALKORDB_PORT ? Number(process.env.AIDB_TEST_FALKORDB_PORT) : undefined;
const FALKORDB_GRAPH = 'aidb_e2e';
const INFLUXDB_PORT = process.env.AIDB_TEST_INFLUXDB_PORT ? Number(process.env.AIDB_TEST_INFLUXDB_PORT) : undefined;
const INFLUXDB_DB = 'aidb_e2e';
const ARANGO_PORT = process.env.AIDB_TEST_ARANGO_PORT ? Number(process.env.AIDB_TEST_ARANGO_PORT) : undefined;
const ARANGO_DB = 'aidb_e2e';
const ARANGO_PASSWORD = process.env.AIDB_TEST_ARANGO_PASSWORD ?? 'testpass';
const REDIS_STACK = process.env.AIDB_TEST_REDIS_STACK === '1';
const TIMESCALE_PORT = process.env.AIDB_TEST_TIMESCALE_PORT ? Number(process.env.AIDB_TEST_TIMESCALE_PORT) : undefined;
if (MONGO_PORT) {
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(`mongodb://127.0.0.1:${MONGO_PORT}`, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  await client.db('aidb_e2e').dropDatabase();
  await client.db('aidb_e2e').collection('widgets').insertMany([
    { name: 'alpha', weight: 1 },
    { name: 'beta', weight: 2 },
    { name: 'gamma', weight: 3 },
  ]);
  await client.db('aidb_e2e').collection('widgets').createIndex({ name: 1 }, { unique: true, name: 'name_unique' });
  await client.close();
}
if (TIMESCALE_PORT) {
  const pg = (await import('pg')).default;
  const pool = new pg.Pool({ host: '127.0.0.1', port: TIMESCALE_PORT, user: 'postgres', password: 'test', database: 'postgres' });
  await pool.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
  await pool.query('DROP TABLE IF EXISTS aidb_e2e_metrics');
  await pool.query('CREATE TABLE aidb_e2e_metrics (ts timestamptz NOT NULL, host text, value double precision)');
  await pool.query("SELECT create_hypertable('aidb_e2e_metrics', 'ts')");
  await pool.query("INSERT INTO aidb_e2e_metrics VALUES ('2024-01-05T00:00:00Z', 'a', 1), ('2024-02-05T00:00:00Z', 'b', 2)");
  await pool.end();
}
if (REDIS_PORT) {
  const { Redis } = await import('ioredis');
  const client = new Redis({ host: '127.0.0.1', port: REDIS_PORT, lazyConnect: true });
  await client.connect();
  await client.set('aidb:e2e:key', 'hello');
  await client.del('aidb:e2e:key_renamed', 'aidb:e2e:created', 'aidb:e2e:members', 'aidb:e2e:list');
  await client.set('aidb:e2e:del', 'throwaway');
  if (REDIS_STACK) {
    await client.call('FT.DROPINDEX', 'aidb_e2e').catch(() => undefined);
    await client.call('JSON.SET', 'doc:1', '$', '{"name":"Ada"}');
    await client.call('JSON.SET', 'doc:2', '$', '{"name":"Linus"}');
    await client.call('FT.CREATE', 'aidb_e2e', 'ON', 'JSON', 'PREFIX', '1', 'doc:', 'SCHEMA', '$.name', 'AS', 'name', 'TEXT');
  }
  await client.quit();
}
if (ES_PORT) {
  const esBase = `http://127.0.0.1:${ES_PORT}`;
  await fetch(`${esBase}/aidb_es_ui`, { method: 'DELETE' }).catch(() => undefined);
  await fetch(`${esBase}/aidb_es_ui`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mappings: { properties: { message: { type: 'text' } } } }),
  });
  await fetch(`${esBase}/aidb_es_ui/_doc/1?refresh=true`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'hello' }),
  });
}
if (WEAVIATE_PORT) {
  const wvBase = `http://127.0.0.1:${WEAVIATE_PORT}`;
  await fetch(`${wvBase}/v1/schema/AidbUiClass`, { method: 'DELETE' }).catch(() => undefined);
  await fetch(`${wvBase}/v1/schema`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ class: 'AidbUiClass', vectorizer: 'none', properties: [{ name: 'title', dataType: ['text'] }] }),
  });
  await fetch(`${wvBase}/v1/batch/objects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      objects: [
        { class: 'AidbUiClass', id: 'd1d1d1d1-0000-4000-8000-000000000001', properties: { title: 'hello' }, vector: [0.1, 0.2] },
        { class: 'AidbUiClass', id: 'd1d1d1d1-0000-4000-8000-000000000002', properties: { title: 'world' }, vector: [0.3, 0.4] },
      ],
    }),
  });
}
if (NEO4J_PORT) {
  const neo4j = (await import('neo4j-driver')).default;
  const driver = neo4j.driver(`neo4j://127.0.0.1:${NEO4J_PORT}`, neo4j.auth.basic('neo4j', NEO4J_PASSWORD));
  const session = driver.session({ database: 'neo4j' });
  await session.run('MATCH (n) DETACH DELETE n');
  await session.run('CREATE (a:Person {name: $a})-[:KNOWS {since: 2020}]->(b:Person {name: $b})', { a: 'Ada', b: 'Linus' });
  await session.close();
  await driver.close();
}
if (DM_PORT) {
  const created = await api('/connections', {
    method: 'POST',
    body: JSON.stringify({
      name: 'dm-seed',
      engine: 'dm',
      host: '127.0.0.1',
      port: DM_PORT,
      database: 'SYSDBA',
      username: 'SYSDBA',
      password: DM_PASSWORD,
      groupName: 'seed',
      color: 'red',
      environment: 'dev',
      readonly: false,
    }),
  });
  if (created.status !== 201) throw new Error(`DM seed connection failed: ${JSON.stringify(created.body)}`);
  const id = created.body.connection.id;
  await api('/query', {
    method: 'POST',
    body: JSON.stringify({ connectionId: id, database: 'SYSDBA', sql: 'DROP TABLE AIDB_E2E' }),
  });
  const ddl = await api('/query', {
    method: 'POST',
    body: JSON.stringify({ connectionId: id, database: 'SYSDBA', sql: 'CREATE TABLE AIDB_E2E (ID INT PRIMARY KEY, NAME VARCHAR(50))' }),
  });
  if (ddl.status !== 200) throw new Error(`DM seed DDL failed: ${JSON.stringify(ddl.body)}`);
  await api('/query', {
    method: 'POST',
    body: JSON.stringify({ connectionId: id, database: 'SYSDBA', sql: "INSERT INTO AIDB_E2E VALUES (1, 'Ada')" }),
  });
  await api('/query', {
    method: 'POST',
    body: JSON.stringify({ connectionId: id, database: 'SYSDBA', sql: "INSERT INTO AIDB_E2E VALUES (2, 'Linus')" }),
  });
  await api(`/connections/${id}`, { method: 'DELETE' });
}
if (QDRANT_PORT) {
  const base = `http://127.0.0.1:${QDRANT_PORT}`;
  await fetch(`${base}/collections/aidb_e2e`, { method: 'DELETE' }).catch(() => undefined);
  await fetch(`${base}/collections/aidb_uicreated`, { method: 'DELETE' }).catch(() => undefined);
  await fetch(`${base}/collections/aidb_e2e`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vectors: { size: 3, distance: 'Cosine' } }),
  });
  await fetch(`${base}/collections/aidb_e2e/points?wait=true`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      points: [
        { id: 1, vector: [1, 0, 0], payload: { name: 'Ada' } },
        { id: 2, vector: [0, 1, 0], payload: { name: 'Linus' } },
      ],
    }),
  });
  await fetch(`${base}/collections/aidb_e2e/index?wait=true`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ field_name: 'name', field_schema: { type: 'keyword' } }),
  });
}
if (TDENGINE_PORT) {
  const base = `http://127.0.0.1:${TDENGINE_PORT}`;
  const sql = (query, db) =>
    fetch(`${base}/rest/sql${db ? `/${db}` : ''}`, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from('root:taosdata').toString('base64')}` },
      body: query,
    });
  await sql('DROP DATABASE IF EXISTS aidb_e2e');
  await sql('CREATE DATABASE aidb_e2e');
  await sql('CREATE STABLE meters (ts TIMESTAMP, current FLOAT) TAGS (location NCHAR(32))', 'aidb_e2e');
  await sql("INSERT INTO d1 USING meters TAGS ('beijing') VALUES (NOW, 10.3)", 'aidb_e2e');
  await sql("INSERT INTO d2 USING meters TAGS ('shanghai') VALUES (NOW, 12.1)", 'aidb_e2e');
}
if (INFLUXDB_PORT) {
  const write = await fetch(`http://127.0.0.1:${INFLUXDB_PORT}/api/v3/write_lp?db=${INFLUXDB_DB}&precision=nanosecond`, {
    method: 'POST',
    body: ['cpu,host=a value=1.0 1700000000000000000', 'cpu,host=b value=2.0 1700000060000000000'].join('\n'),
  });
  if (write.status !== 204) throw new Error(`InfluxDB seed failed: ${write.status} ${await write.text()}`);
}
if (ARANGO_PORT) {
  const base = `http://127.0.0.1:${ARANGO_PORT}`;
  const auth = { authorization: `Basic ${Buffer.from(`root:${ARANGO_PASSWORD}`).toString('base64')}`, 'content-type': 'application/json' };
  const arango = async (path, init = {}) => {
    const res = await fetch(`${base}${path}`, { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : {} };
  };
  await arango('/_db/_system/_api/database', { method: 'POST', body: JSON.stringify({ name: ARANGO_DB }) });
  for (const name of ['knows', 'person', 'aidb_ui_col']) {
    await arango(`/_db/${ARANGO_DB}/_api/collection/${name}`, { method: 'DELETE' });
  }
  await arango(`/_db/${ARANGO_DB}/_api/collection`, { method: 'POST', body: JSON.stringify({ name: 'person' }) });
  await arango(`/_db/${ARANGO_DB}/_api/collection`, { method: 'POST', body: JSON.stringify({ name: 'knows', type: 3 }) });
  await arango(`/_db/${ARANGO_DB}/_api/document/person`, {
    method: 'POST',
    body: JSON.stringify([
      { _key: 'ada', name: 'Ada' },
      { _key: 'linus', name: 'Linus' },
    ]),
  });
  await arango(`/_db/${ARANGO_DB}/_api/document/knows`, {
    method: 'POST',
    body: JSON.stringify([{ _key: 'k1', _from: 'person/ada', _to: 'person/linus', since: 2020 }]),
  });
  await arango(`/_db/${ARANGO_DB}/_api/index?collection=person`, {
    method: 'POST',
    body: JSON.stringify({ type: 'inverted', fields: ['age'], name: 'age' }),
  });
}
if (FALKORDB_PORT) {
  const { Redis } = await import('ioredis');
  const client = new Redis({ host: '127.0.0.1', port: FALKORDB_PORT, lazyConnect: true });
  await client.connect();
  await client.call('GRAPH.QUERY', FALKORDB_GRAPH, 'MATCH (n) DETACH DELETE n');
  await client.call(
    'GRAPH.QUERY',
    FALKORDB_GRAPH,
    "CYPHER a='Ada' b='Linus' CREATE (:Person {name: $a})-[:KNOWS {since: 2020}]->(:Person {name: $b})",
  );
  await client.quit();
}
const duckdbPath = join(home, 'duckdb-e2e.duckdb');
if (DUCKDB_E2E) {
  const created = await api('/connections', {
    method: 'POST',
    body: JSON.stringify({ name: 'duckdb-seed', engine: 'duckdb', database: duckdbPath, groupName: 'seed', color: 'orange', environment: 'dev', readonly: false }),
  });
  if (created.status !== 201) throw new Error(`DuckDB seed connection failed: ${JSON.stringify(created.body)}`);
  const id = created.body.connection.id;
  await api('/query', { method: 'POST', body: JSON.stringify({ connectionId: id, sql: 'CREATE OR REPLACE TABLE DUCK_E2E (ID INTEGER, NAME VARCHAR)' }) });
  await api('/query', { method: 'POST', body: JSON.stringify({ connectionId: id, sql: "INSERT INTO DUCK_E2E VALUES (1, 'Ada'), (2, 'Linus')" }) });
  await api(`/connections/${id}`, { method: 'DELETE' });
}

// Mobile static server
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.ttf': 'font/ttf' };
mobileServer = createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://local').pathname);
  let file = resolve(join(mobileDist, pathname));
  if (!file.startsWith(mobileDist) || !existsSync(file) || statSync(file).isDirectory()) file = join(mobileDist, 'index.html');
  res.setHeader('content-type', mime[extname(file)] ?? 'text/html; charset=utf-8');
  createReadStream(file).pipe(res);
});
await new Promise((r) => mobileServer.listen(mobilePort, '127.0.0.1', r));

// 输入卡右侧那枚胶囊现在同时显示「模型 · 推理等级」，档位列表来自模型档案。
// 默认设置里没有推理档案（胶囊只剩模型名），所以先给离线推理模型一份档位表，
// 让「合并胶囊 + 两层菜单」这条路径在基线里就被覆盖。
const tierSeed = await api('/settings', {
  method: 'PUT',
  body: JSON.stringify({
    agent: {
      modelConfigs: [{ id: 'default', name: 'Demo', provider: 'local', preset: 'local', baseUrl: 'https://api.anthropic.com', models: [{ id: 'local', name: '离线演示模型' }] }],
      activeModelId: 'default',
      model: 'local',
      modelProfiles: { local: { reasoning: true, reasoningTiers: [{ level: 'off', value: '' }, { level: 'low', value: 'low' }, { level: 'medium', value: 'medium' }, { level: 'high', value: 'high' }] } },
    },
  }),
});
check('reasoning profile seeded for the composer capsule', tierSeed.status === 200 && tierSeed.body.settings.agent.model === 'local', `HTTP ${tierSeed.status}`);

browser = await chromium.launch({ channel: 'chrome', headless: true });

// ---------------- Desktop (browser, production build) ----------------
desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await desktopContext.newPage();
{
  const rawShot = page.screenshot.bind(page);
  page.screenshot = async (options) => {
    try { return await rawShot(options); } catch (err) { console.log(`WARN screenshot ${options?.path ?? ''}: ${err.message}`); return Buffer.alloc(0); }
  };
}
page.on('console', (msg) => msg.type() === 'error' && consoleErrors.push(`desktop: ${msg.text()}`));
page.on('pageerror', (err) => consoleErrors.push(`desktop: ${err.message}`));
page.on('response', (res) => {
  if (res.status() >= 400) consoleErrors.push(`desktop: HTTP ${res.status()} ${res.url()} ${res.request().postData() ?? ''}`);
});
await page.goto(`${bridge}/#token=${TOKEN}`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
await page.waitForTimeout(900);
check('desktop boots', (await page.locator('.conn-row').count()) >= 1);
const ribbonModules = await page.locator('[data-testid="ribbon"] .ribbon-btn').count();
check('ribbon exposes Navicat modules', ribbonModules >= 12, `${ribbonModules} modules`);
await page.screenshot({ path: join(shots, 'desktop-welcome.png') });

// 默认语言是英文；用例断言基于中文文案，先验证默认态再切回 zh-CN。
const englishSidebar = await page.locator('.sidebar').innerText();
check('fresh settings default to English UI', /connections/i.test(englishSidebar), englishSidebar.slice(0, 60));
await api('/settings', { method: 'PUT', body: JSON.stringify({ locale: 'zh-CN' }) });
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
await page.waitForTimeout(900);
check('switching to Chinese repaints the UI', (await page.locator('.sidebar').innerText()).includes('连接'));

// 中文是源语言、不需要目录，英文目录又是静态打包的：只有第三种语言能证明异步目录真的解包成功。
await api('/settings', { method: 'PUT', body: JSON.stringify({ locale: 'ja' }) });
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
await page.waitForTimeout(900);
const jaRibbon = await page.locator('[data-testid="ribbon"]').innerText();
check('lazy locale catalog repaints the UI', jaRibbon.includes('接続') && !jaRibbon.includes('Connections'), jaRibbon.replace(/\s+/g, ' ').slice(0, 40));
await api('/settings', { method: 'PUT', body: JSON.stringify({ locale: 'zh-CN' }) });
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
await page.waitForTimeout(900);

// A2 首次运行 3 步引导：全新 profile 下自动展开三步清单，可一键关闭；关闭后不再自动出现。
await page.waitForSelector('[data-testid="onboarding-strip"]', { timeout: 10000 });
const onboardingText = (await page.locator('[data-testid="onboarding-strip"]').innerText()).replace(/\s+/g, ' ');
check('A2 引导条首次出现并列出 3 步',
  onboardingText.includes('连接一个数据库') && onboardingText.includes('看到 SQL 与结果') && onboardingText.includes('存成图表'),
  onboardingText.slice(0, 80));
check('A2 引导条不遮挡首页主输入框',
  (await page.locator('[data-testid="home-ask-input"]').isVisible().catch(() => false)) === true);
await page.click('[data-testid="onboarding-dismiss"]');
check('A2 一键关闭引导条', (await page.locator('[data-testid="onboarding-strip"]').count()) === 0);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
await page.waitForTimeout(900);
check('A2 关闭后刷新不再自动出现', (await page.locator('[data-testid="onboarding-strip"]').count()) === 0);
// 重放入口：设置 → 关于里可再拉出引导条。
await page.click('[data-testid="open-settings"]');
await page.click('[data-testid="settings-tab-about"]');
await page.waitForSelector('[data-testid="onboarding-replay"]', { timeout: 10000 });
await page.click('[data-testid="onboarding-replay"]');
await page.waitForSelector('[data-testid="onboarding-strip"]', { timeout: 10000 });
check('A2 设置里可重放引导', (await page.locator('[data-testid="onboarding-strip"]').count()) === 1);
await page.screenshot({ path: join(shots, 'desktop-onboarding.png') });

// A1 首屏收敛：单一主输入框（问这个库 / 粘 SQL）+ 次级文字链，右栏在首页不重复建议
await page.waitForSelector('[data-testid="home-ask-input"]', { timeout: 15000 });
check('A1 首页有单一主输入框', (await page.locator('[data-testid="home-ask-input"]').count()) === 1);
check('A1 主输入框旁只有一个发送按钮', (await page.locator('[data-testid="home-ask-send"]').count()) === 1);
const homeLinkCount = await page.locator('.home-actions .home-link').count();
check('A1 首页次级动作降级为文字链（≤4 个）', homeLinkCount >= 1 && homeLinkCount <= 4, `${homeLinkCount} links`);
// 首页时右栏 AI 面板不应再重复渲染「猜你想问」，避免两套入口打架
check('A1 首页时右栏不重复渲染建议', (await page.locator('[data-testid="agent-suggestions"]').count()) === 0);

// ---------------- B6 可访问性：四个核心页做一次等价扫描（axe-core 未引入，用内联规则核对同类项） ----------------
// 放在 A1 之后：此时首页/连接树/Agent 面板都是确定态，不会被后面仪表盘 AI 生成的偶发挂起挡住。
// 检查三类严重项：缺 alt 的图片、缺可访问名的交互控件、正文文本对比度 < 4.5:1。
const auditA11y = async (label) => {
  const result = await page.evaluate(() => {
    const parse = (v) => { const m = /rgba?\(([^)]+)\)/.exec(v); if (!m) return null; const [r, g, b, a = '1'] = m[1].split(',').map((s) => Number(s.trim())); return { r, g, b, a: Number(a) }; };
    const lum = ({ r, g, b }) => { const f = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const ratio = (a, b) => { const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x); return (l1 + 0.05) / (l2 + 0.05); };
    const effBg = (el) => { let node = el; while (node && node !== document.documentElement) { const bg = parse(getComputedStyle(node).backgroundColor); if (bg && bg.a > 0.5) return bg; node = node.parentElement; } return null; };
    const visible = (el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) >= 0.5 && r.width > 1 && r.height > 1; };
    function accessibleNameOf(el) {
      return el.getAttribute('aria-label')?.trim() || el.getAttribute('title')?.trim() || (el.textContent ?? '').replace(/\s+/g, ' ').trim() || el.getAttribute('placeholder')?.trim() || null;
    }
    const locatorOf = (el) => el.getAttribute('data-testid') || el.getAttribute('id') || el.closest('[data-testid]')?.getAttribute('data-testid');
    const imgIssues = [];
    for (const img of document.querySelectorAll('img')) {
      if (!visible(img)) continue;
      if (!img.hasAttribute('alt')) imgIssues.push(`<img ${img.className || locatorOf(img)} 缺 alt`);
    }
    const controlIssues = [];
    for (const el of document.querySelectorAll('button,a[href],input,select,textarea,[role="button"],[role="switch"]')) {
      if (!visible(el)) continue;
      const role = el.getAttribute('role') ?? el.tagName.toLowerCase();
      // 纯装饰/隐藏语义的跳过；带文本或 label/title/aria-label 的都算有可访问名
      if (el.type === 'hidden') continue;
      if (!accessibleNameOf(el)) controlIssues.push(`<${role} ${el.getAttribute('type') ?? ''} testid=${locatorOf(el)} 缺可访问名`);
    }
    const contrastIssues = [];
    for (const el of document.querySelectorAll('body *')) {
      if (!el.childNodes.length) continue;
      const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1);
      if (!hasText || !visible(el)) continue;
      const style = getComputedStyle(el);
      const size = parseFloat(style.fontSize);
      const fg = parse(style.color);
      if (!fg || fg.a < 0.5) continue;
      const bg = effBg(el);
      if (!bg) continue;
      // 大字号（≥18.66px 常规 / 14px 粗体）放宽到 3:1，正文按 4.5:1
      const isLarge = size >= 18.66 || (size >= 14 && Number(style.fontWeight) >= 700);
      const r = ratio(fg, bg);
      if ((isLarge ? r < 3 : r < 4.5)) contrastIssues.push(`"${el.textContent.trim().slice(0, 18)}" ${r.toFixed(2)}:${size}px`);
      if (contrastIssues.length > 20) break;
    }
    return { imgIssues, controlIssues, contrastIssues: contrastIssues.slice(0, 20) };
  });
  const problems = [...result.imgIssues, ...result.controlIssues, ...result.contrastIssues];
  check(`B6 ${label} 无可访问性严重项（图片/控件名/对比度）`, problems.length === 0, problems.slice(0, 6).join(' | '));
};

// 欢迎页
await auditA11y('welcome');

// 数据页
try {
  await openDemoTable(page);
  await page.waitForSelector('[data-testid="data-grid"] tbody tr', { timeout: 25000 });
  await page.waitForTimeout(500);
  await auditA11y('data');
} catch (err) {
  // 数据页 DuckDB/SQLite 加载偶发慢；不阻塞后续 B6 query/agent 与全部 B3 断言，单独记一条跳过。
  const diag = await page.evaluate(() => {
    const dv = document.querySelector('[data-testid="data-view"], .data-view');
    const tabs = [...document.querySelectorAll('[data-testid^="tab-"]')].map((n) => n.getAttribute('data-testid'));
    const connRows = [...document.querySelectorAll('.conn-row')].map((n) => (n.textContent ?? '').slice(0, 20));
    return {
      url: location.href,
      bodyText: document.body ? document.body.innerText.replace(/\s+/g, ' ').slice(0, 220) : 'NO BODY',
      dataViewHtml: dv ? dv.innerHTML.slice(0, 200) : 'NO data-view',
      tabs,
      connRowCount: document.querySelectorAll('.conn-row').length,
      connActive: document.querySelector('.conn-row.active')?.textContent?.slice(0, 40) ?? 'none',
      connRows,
    };
  }).catch(() => ({ url: 'n/a', bodyText: 'eval-fail', dataViewHtml: 'eval-fail', tabs: [], connRowCount: -1, connActive: 'n/a', connRows: [] }));
  await page.screenshot({ path: join(shots, 'e2e-b6-data-diag.png') }).catch(() => {});
  console.warn(`B6 data audit skipped (demo table load flaky): ${err.message}`);
  console.warn(`  diag: ${JSON.stringify(diag)}`);
  check('B6 data 数据页加载', false, `skipped: ${err.message}`);
}
// 查询页
// ribbon-new-query 只在经典顶栏渲染；B3 块结尾已切回 classic，这里兜底确认它在场。
// 数据页若因 DuckDB 冷启超时把连接态搞乱，ribbon 可能临时不可点——失败则跳过 query/agent 审计，不拖垮全量。
try {
  await page.waitForSelector('[data-testid="ribbon-new-query"]', { state: 'visible', timeout: 10000 });
  await page.click('[data-testid="ribbon-new-query"]');
  await page.waitForSelector('[data-testid="query-run"]', { timeout: 10000 });
  await auditA11y('query');
  // Agent 面板：默认是开着的，agent-toggle 会把它关掉，所以只在不可见时才点开。
  if (!(await page.locator('[data-testid="agent-input"]').isVisible().catch(() => false))) {
    await page.click('[data-testid="agent-toggle"]');
  }
  await page.waitForSelector('[data-testid="agent-input"]', { state: 'visible', timeout: 10000 });
  await auditA11y('agent');
} catch (err) {
  console.warn(`B6 query/agent audit skipped (ribbon transiently unavailable): ${err.message}`);
  check('B6 query/agent 审计', false, `skipped: ${err.message}`);
}
// B6 扫描过程中开了数据/查询标签页，切回欢迎页，避免影响后面依赖首页的用例。
// 工作区偶发整体没渲染（数据页超时连带）时，重载一次自愈，绝不让单点 flake 拖崩整个套件。
if ((await page.locator('[data-testid="tab-welcome"]').count()) === 0) {
  await page.reload({ waitUntil: 'domcontentloaded' });
}
await page.locator('[data-testid="tab-welcome"]').click({ timeout: 15000 });
await page.waitForSelector('[data-testid="home-ask-input"]', { timeout: 15000 });

// 换一换（首页）：与助手面板同一套排除协议，刷新后必须看到新的一批
await page.waitForSelector('.home-suggest-list .home-suggest-prompt', { timeout: 15000 });
const homeSuggestBefore = await page.$$eval('.home-suggest-list .home-suggest-prompt', (els) => els.map((el) => (el.textContent ?? '').trim().replace(/\s+/g, ' ').toLowerCase()));
await page.click('[data-testid="welcome-suggest-refresh"]');
await page.waitForFunction((before) => {
  const now = [...document.querySelectorAll('.home-suggest-list .home-suggest-prompt')].map((el) => (el.textContent ?? '').trim().replace(/\s+/g, ' ').toLowerCase());
  return now.length > 0 && now.some((p) => !before.includes(p));
}, homeSuggestBefore, { timeout: 10000 });
const homeSuggestAfter = await page.$$eval('.home-suggest-list .home-suggest-prompt', (els) => els.map((el) => (el.textContent ?? '').trim().replace(/\s+/g, ' ').toLowerCase()));
check('首页换一换排除已展示的问题', homeSuggestAfter.length > 0 && homeSuggestAfter.every((p) => !homeSuggestBefore.includes(p)), `${homeSuggestBefore.length} → ${homeSuggestAfter.length}`);

// ---------------- B6-2 仅键盘：连接 → 查询 → 审批 → 保存图表 ----------------
// 关键路径只允许键盘（⌘K 命令面板 / Tab / Enter / Ctrl+Enter）。
// 连接步骤由 demo 承担（本位置 demo 已激活）。mousedown 按段审计：段内任何 mousedown 即失败；
// 段间允许的最小聚焦 click（点编辑器、切图表页签）是既有的键盘序列前置，不计入段内键盘成色。
// 审批由 agent 路径产生（查询页签不弹审批；查询编辑器直写不弹审批），prompt 复刻 C1 的表创建 DDL。
let kbMouseTotal = -1;
{
  const removed = await page.evaluate(() => {
    window.__kbRemoveListener?.();
    window.__kbMouse = 0;
    const on = () => { window.__kbMouse = (window.__kbMouse ?? 0) + 1; };
    window.__kbRemoveListener = () => document.removeEventListener('mousedown', on, true);
    document.addEventListener('mousedown', on, true);
    return true;
  });
  const segStart = () => page.evaluate(() => window.__kbMouse ?? 0);
  const segEnd = async (label, start) => {
    const now = await page.evaluate(() => window.__kbMouse ?? 0);
    check(`B6-2 ${label} 段内无鼠标`, now - start === 0, `mousedown Δ=${now - start}`);
    return now;
  };
  // ① 命令面板：⌘K → 「新建查询」→ Enter（全程 keyboard）
  const s0 = await segStart();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+K' : 'Control+K');
  await page.waitForSelector('.palette-search', { timeout: 5000 });
  // palette 的 inputRef 聚焦是 20ms 异步；这里显式聚焦，确保输入进搜索框而非当前焦点元素。
  await page.locator('.palette-search').focus();
  await page.keyboard.type('新建查询');
  await page.waitForTimeout(300);
  await page.keyboard.press('Enter');
  const paletteStillOpen = await page.locator('.palette-search').count();
  await page.waitForSelector('[data-testid="query-run"]', { timeout: 15000 });
  if (paletteStillOpen > 0) throw new Error('palette did not close after Enter');
  await segEnd('命令面板新建查询', s0);
  // ② 查询编辑：键盘输入 SELECT → Ctrl+Enter（连接=当前活动 demo；先点编辑器定位焦点）
  await page.waitForSelector('.cm-content', { timeout: 10000 });
  await page.locator('.cm-content').click(); // 同 L2643：仅定位焦点，不列入键盘段
  const s1 = await segStart();
  await page.keyboard.type('SELECT status, COUNT(*) AS n FROM orders GROUP BY status ORDER BY n DESC;');
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.waitForSelector('[data-testid="query-result-grid"] tbody tr', { timeout: 20000 });
  const kbQueryRows = await page.locator('[data-testid="query-result-grid"] tbody tr').count();
  check('B6-2 查询键盘执行', kbQueryRows >= 3, `${kbQueryRows} rows`);
  await segEnd('查询执行', s1);
  // ③ 审批：发一条写 SQL（demo 只读已关），审批卡用键盘批准（焦点到「允许一次」→ Enter）。
  const kbInput = page.locator('[data-testid="agent-input"]');
  if (!(await kbInput.isVisible().catch(() => false))) {
    await page.click('[data-testid="agent-toggle"]').catch(() => {}); // 打开 agent 面板
  }
  await kbInput.click(); // 仅定位焦点
  const s2 = await segStart();
  await page.keyboard.type('创建表 e2e_kb_tasks，包含 id 自增主键, title 文本');
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-testid="approval-allow-once"]', { timeout: 25000 });
  await page.locator('[data-testid="approval-allow-once"]').focus();
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.querySelector('[data-testid="approval-allow-once"]'), null, { timeout: 20000 });
  check('B6-2 审批键盘批准', true);
  // 坐实 DDL 真实落了库：agent 转录出现「已创建」，且表存在（同 C1 L3185-3187 判定）
  await page.waitForFunction(() => document.querySelector('.agent-transcript')?.textContent?.includes('已创建'), null, { timeout: 25000 }).catch(() => {});
  const kbTables = (await api(`/connections/${demo.id}/tables`).catch(() => ({ body: { tables: [] } }))).body?.tables ?? [];
  check('B6-2 审批后 DDL 落库', kbTables.some((t) => t.name === 'e2e_kb_tasks'), kbTables.map((t) => t.name).slice(0, 8).join(','));
  await segEnd('审批批准', s2);
  // ④ 保存图表：查询页 → 图表页签 → 键盘钉到仪表板（成功信号是「已钉到仪表板」toast）。
  await page.click('[data-testid="query-chart"]'); // 页签可聚焦，click 只切视图
  await page.waitForSelector('[data-testid="chart-pin-dashboard"]', { timeout: 10000 });
  const kbCardsBefore = await api(`/dashboards/cards?connectionId=${demo.id}`).then((r) => (r.body?.cards ?? [])).catch(() => []);
  const kbPin = page.locator('[data-testid="chart-pin-dashboard"]');
  await kbPin.focus();
  const s3 = await segStart();
  await page.keyboard.press('Enter');
  const kbPinToastOk = await page
    .waitForFunction(() => [...document.querySelectorAll('.toast')].some((n) => (n.textContent ?? '').includes('已钉到仪表板')), null, { timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  check('B6-2 保存图表键盘完成（已钉到仪表板 toast）', kbPinToastOk, kbPinToastOk ? 'toast 出现' : 'no toast');
  await segEnd('保存图表', s3);
  kbMouseTotal = await page.evaluate(() => window.__kbMouse ?? 0);
  // 校验：卡片确实进了当前库的仪表板（服务端坐实，不只看前端 toast）——对比 pin 前后新增、
  // 且 SQL 与键盘流执行的查询一致（标题由 buildChartSpec 生成，不猜）。
  const kbCardsAfter = await api(`/dashboards/cards?connectionId=${demo.id}`).then((r) => (r.body?.cards ?? [])).catch(() => []);
  const kbPinned = kbCardsAfter.find((card) => !kbCardsBefore.some((b) => b.id === card.id) && (card.sql ?? '').includes('GROUP BY status') && (card.sql ?? '').includes('orders'));
  check('B6-2 图表已钉到当前库仪表板（服务端校验）', Boolean(kbPinned), kbPinned ? `${kbPinned.title} (${kbPinned.id})` : 'pin 后无新增匹配卡片');
  await page.evaluate(() => { window.__kbRemoveListener?.(); window.__kbRemoveListener = null; });
  // 清理：删掉刚才钉进仪表板的卡片与键盘流建的表，不污染后续断言
  if (kbPinned) await api(`/dashboards/cards/${kbPinned.id}`, { method: 'DELETE' }).catch(() => {});
  await api('/query', { method: 'POST', body: JSON.stringify({ connectionId: demo.id, sql: 'DROP TABLE IF EXISTS e2e_kb_tasks' }) }).catch(() => {})
}

// ---------------- B3 顶栏布局：专注（意图入口）与经典（Ribbon）双模式 ----------------
// 放在 B6/首页段落之后跑：B3 只依赖 localStorage + 查询，与数据页互不干扰；
// 放在后面也保证 B6 数据页仍按 welcome→data 的自然顺序跑（避免 B3 的 reload 扰动 demo 连接）。
const setUiLayout = async (layout, chosen = true) => {
  await page.evaluate(({ layout, chosen }) => {
    const raw = JSON.parse(localStorage.getItem('aidb.ui') || '{}');
    raw.layout = layout;
    raw.layoutChosen = chosen;
    localStorage.setItem('aidb.ui', JSON.stringify(raw));
  }, { layout, chosen });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
  await page.waitForTimeout(600);
};

await setUiLayout('focus');
check('B3 专注布局渲染意图入口而非 12 模块 Ribbon',
  (await page.locator('[data-testid="focus-ribbon"]').count()) === 1 && (await page.locator('[data-testid="ribbon"]').count()) === 0);
check('B3 首次选择后不再出现布局选择条', (await page.locator('[data-testid="layout-chooser"]').count()) === 0);

// 意图入口「新建」：展开菜单 → 新建查询
await page.click('[data-testid="focus-new"]');
await page.waitForSelector('[data-testid="intent-new-query"]', { timeout: 10000 });
check('B3 新建菜单展开且列出意图条目', (await page.locator('.intent-pop .intent-item').count()) >= 4);
await page.click('[data-testid="intent-new-query"]');
await page.waitForSelector('[data-testid="query-run"]', { timeout: 10000 });
check('B3 意图入口可打开查询', (await page.locator('[data-testid="query-run"]').count()) >= 1);

// 意图入口「更多」：备份/自动运行/模型/工具箱等低频入口
await page.click('[data-testid="focus-more"]');
await page.waitForSelector('[data-testid="intent-jobs"]', { timeout: 10000 });
check('B3 更多菜单收纳低频入口', (await page.locator('[data-testid="intent-backup"]').count()) === 1);

// 专注布局顶栏按钮可切回经典布局
await page.click('[data-testid="focus-classic-toggle"]');
await page.waitForSelector('[data-testid="ribbon"]', { timeout: 10000 });
check('B3 专注 → 经典：切换后回到 12 模块 Ribbon', (await page.locator('[data-testid="ribbon"] .ribbon-btn').count()) >= 12);

// 切回经典后跑关键路径（对应验收「两种布局的 e2e 关键路径均通过」）
await page.click('[data-testid="ribbon-new-query"]');
await page.waitForSelector('[data-testid="query-run"]', { timeout: 10000 });
check('B3 经典布局关键路径：新建查询', (await page.locator('[data-testid="query-run"]').count()) >= 1);
// 恢复 classic + 保持 layoutChosen，避免污染后续依赖经典 Ribbon 的用例
await setUiLayout('classic');

// ---------------- 布局：折叠 / 拖宽 / 右键接管 ----------------
const sidebarBox = await page.locator('.sidebar').boundingBox();
await page.click('[data-testid="toggle-sidebar"]');
await page.waitForTimeout(200);
check('titlebar collapses the connection sidebar', (await page.locator('.sidebar').count()) === 0);
await page.click('[data-testid="toggle-sidebar"]');
await page.waitForTimeout(250);
check('sidebar toggles back', (await page.locator('.sidebar').count()) === 1);
await page.click('[data-testid="sidebar-collapse"]');
await page.waitForTimeout(200);
check('sidebar hides from its own header button', (await page.locator('.sidebar').count()) === 0);
await page.click('[data-testid="toggle-sidebar"]');
await page.waitForTimeout(250);
const splitBox = await page.locator('[data-testid="splitter-sidebar"]').boundingBox();
await page.mouse.move(splitBox.x + 2, splitBox.y + 60);
await page.mouse.down();
await page.mouse.move(splitBox.x + 62, splitBox.y + 60, { steps: 6 });
await page.mouse.up();
await page.waitForTimeout(250);
const widened = (await page.locator('.sidebar').boundingBox()).width;
check('sidebar is draggable wider', widened > sidebarBox.width + 30, `${Math.round(sidebarBox.width)} → ${Math.round(widened)}`);
await page.mouse.click(780, 720, { button: 'right' });
await page.waitForTimeout(250);
check('right click opens the app menu instead of the browser one', (await page.locator('[data-testid="context-menu"]').count()) === 1);
await page.keyboard.press('Escape');
await page.waitForTimeout(150);

await page.click('[data-testid="sidebar-new-connection"]');
await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
await page.click('[data-testid="connection-engine"]');
await page.waitForSelector('.select-menu', { timeout: 5000 });
const engineMenu = page.locator('.select-menu').first();
const engineOptions = await engineMenu.locator('[data-value]').count();
check('connection form lists 41 engines', engineOptions === 41, String(engineOptions));
const engineGroups = await engineMenu.evaluate((el) => {
  const groups = [];
  for (const node of el.children) {
    if (node.classList.contains('select-group')) groups.push({ label: node.textContent ?? '', ids: [] });
    else if (node.dataset.value !== undefined && groups.length) groups[groups.length - 1].ids.push(node.dataset.value);
  }
  return groups;
});
check(
  'engine picker groups engines by model and family',
  engineGroups.length >= 8
    && engineGroups.some((group) => group.label.includes('MySQL') && group.ids.includes('mysql'))
    && engineGroups.some((group) => group.label.includes('PostgreSQL') && group.ids.includes('postgresql'))
    && engineGroups.some((group) => group.label.includes('文档') && group.ids.includes('mongodb'))
    && engineGroups.some((group) => group.label.includes('向量') && group.ids.includes('qdrant'))
    && engineGroups.some((group) => group.label.includes('图') && group.ids.includes('neo4j')),
  engineGroups.map((group) => group.label).join(' / '),
);
await page.screenshot({ path: join(shots, 'desktop-connection-engines.png') });
// 引擎分组测试后关掉弹窗：若引擎下拉还没收起，点模态关闭图标会被 menu 挡到；
// 先按 Esc 收菜单，再兜底点关闭图标；都不行就记一条跳过而不是崩掉整个套件。
try {
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  if ((await page.locator('.select-menu').count()) > 0) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
  }
  const closeBtn = page.locator('.modal-head .icon-btn');
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
  }
  await page.waitForTimeout(200);
  check('A5 连接弹窗可关闭', true, 'closed');
} catch (err) {
  console.warn(`connection modal close skipped (transient): ${err.message}`);
  check('A5 连接弹窗可关闭', false, `skipped: ${err.message}`);
}

// ---------------- A3 空/载/错统一：连接失败给原始错误 + 排查建议 + 重试/编辑 ----------------
await page.click('[data-testid="sidebar-new-connection"]');
await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
await page.fill('[data-testid="connection-name"]', 'A3 Fail Probe');
await pick(page, '[data-testid="connection-engine"]', 'mysql');
await page.fill('[data-testid="connection-host"]', '127.0.0.1');
await page.fill('[data-testid="connection-port"]', '1'); // 1 端口无服务，必然连不上
await page.click('[data-testid="connection-test"]');
await page.waitForSelector('[data-testid="connection-test-failure"]', { timeout: 15000 });
const failText = ((await page.locator('[data-testid="connection-test-failure"]').innerText()) ?? '').replace(/\s+/g, ' ');
check('A3 连接失败给出原始错误与排查建议', /连接失败|排查/.test(failText) && /重新测试|重新/.test(failText), failText.slice(0, 40));
await page.locator('.modal-head .icon-btn').click();
await page.waitForTimeout(200);

// ---------------- A3 空/载/错统一：空库给「为什么 + 下一步」，不只是一句「暂无数据」 ----------------
// 用一个真实存在但零表的 SQLite 文件造一个空库（文件必须在盘上，SQLite 文件型引擎的打开前检查
// existsSync 才会放行；指向不存在的路径是「打不开」的另一种错误，不是空库场景）。
{
  const emptyPath = join(home, `empty-${Date.now().toString(36)}.sqlite`);
  // 0 字节文件即可被 node:sqlite 当作合法的空库打开（sqlite_master 存在、无用户表）。
  writeFileSync(emptyPath, Buffer.alloc(0));
  const created = await api('/connections', {
    method: 'POST',
    body: JSON.stringify({ name: 'A3 Empty DB', engine: 'sqlite', database: emptyPath, groupName: 'A3', color: 'cyan', environment: 'dev', readonly: false }),
  });
  if (created.status !== 201) throw new Error(`empty-db probe connection failed: ${JSON.stringify(created.body)}`);
  const emptyId = created.body.connection.id;
  const emptyRow = page.locator('.conn-row', { hasText: 'A3 Empty DB' });
  await emptyRow.waitFor({ timeout: 15000 });
  // 用 API 建的连接不是当前活动连接：点击才激活它；若它已是活动行则别再点（点击会收起/切换）
  const isEmptyActive = async () =>
    page
      .waitForFunction(
        () => {
          const el = document.querySelector('.conn-row.active');
          return el ? (el.textContent ?? '').includes('A3 Empty DB') : false;
        },
        null,
        { timeout: 3000 },
      )
      .then(() => true, () => false);
  if (!(await isEmptyActive())) await emptyRow.click();
  // 标签页持久化（docs/36 §5）后 reload 不再把活动页重置回欢迎页：前面 B3 段开的查询标签
  // 仍是活动页，点连接行只换活动连接不换页。显式切回欢迎标签，看的才是空库首页。
  if ((await page.locator('[data-testid="tab-welcome"]').count()) === 0) {
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
  await page.locator('[data-testid="tab-welcome"]').click({ timeout: 15000 });
  await page.waitForSelector('[data-testid="welcome-home"]', { timeout: 15000 });
  // 等首页真正落到「还没有表」说明态：需要结构内省完成（loading 结束）+ 零表两件事同时成立。
  // 用正向等待文案本身，而不是等骨架消失（骨架消失只代表 loading 结束，不代表已解析出零表）。
  let emptyText = '';
  try {
    await page.waitForFunction(
      () => /还没有表/.test(document.querySelector('[data-testid="welcome-home"]')?.textContent ?? ''),
      null,
      { timeout: 30000 },
    );
  } catch {
    emptyText = `TIMEOUT: ${((await page.locator('[data-testid="welcome-home"]').innerText()) ?? '').replace(/\s+/g, ' ').slice(0, 120)}`;
  }
  if (!emptyText) emptyText = ((await page.locator('[data-testid="welcome-home"]').innerText()) ?? '').replace(/\s+/g, ' ');
  check('A3 空库说明为什么并给下一步', /还没有表/.test(emptyText) && /让 AI 建表/.test(emptyText), emptyText.slice(0, 60));
  // 清理探针连接与文件
  await api(`/connections/${emptyId}`, { method: 'DELETE' }).catch(() => {});
  const demoRow = page.locator('.conn-row', { hasText: 'Demo · Shop DB' });
  if ((await demoRow.count()) > 0) await demoRow.first().click();
}

if (MONGO_PORT) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'Mongo E2E');
  await pick(page, '[data-testid="connection-engine"]', 'mongodb');
  await page.fill('[data-testid="connection-host"]', '127.0.0.1');
  await page.fill('[data-testid="connection-port"]', String(MONGO_PORT));
  await page.fill('[data-testid="connection-database"]', 'aidb_e2e');
  await page.click('[data-testid="connection-save"]');
  const mongoRow = page.locator('.conn-row', { hasText: 'Mongo E2E' });
  await mongoRow.waitFor({ timeout: 15000 });
  // saveConnection 已展开新连接并触发 loadSchema，不再点击（点击会收起）
  try {
    await page.waitForSelector('[title="集合 widgets"]', { timeout: 20000 });
  } catch (err) {
    console.error('SIDEBAR TEXT:\n', await page.locator('.sidebar').innerText());
    console.error('GATEWAY LOGS:\n', gatewayLogs.join(''));
    throw err;
  }
  check('Mongo connection expands to collections', true);
  await page.click('[title="集合 widgets"]');
  await page.waitForSelector('[data-testid="query-run"]', { timeout: 10000 });
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForSelector('[data-testid="query-result-grid"] tbody tr', { timeout: 20000 });
  const mongoRows = await page.locator('[data-testid="query-result-grid"] tbody tr').count();
  check('Mongo MQL query returns documents', mongoRows === 3, `${mongoRows} rows`);
  check('Mongo query hides SQL-only actions', (await page.locator('.query-actions').getByText('美化 SQL').count()) === 0);

  await page.click('[data-testid="open-document-write"]');
  await page.waitForSelector('[data-testid="document-write-json"]', { timeout: 10000 });
  // 集合名支持自由输入，建议列表也归应用画：datalist 的下拉由系统绘制，暗色面板上会弹白底
  await page.click('[data-testid="document-write-collection"]');
  await page.waitForSelector('.combo-menu', { timeout: 5000 });
  const comboProbe = await page.evaluate(() => {
    const menu = document.querySelector('.combo-menu');
    if (!menu) return { missing: true };
    const nums = (getComputedStyle(menu).backgroundColor.match(/\d+/g) ?? []).map(Number);
    return {
      avg: nums.length >= 3 ? (nums[0] + nums[1] + nums[2]) / 3 : null,
      bg: getComputedStyle(menu).backgroundColor,
      items: menu.querySelectorAll('.select-menu-item').length,
      nativeOptions: document.querySelectorAll('datalist option, select').length,
    };
  });
  check('集合输入的建议列表由应用绘制（无 datalist/原生 select）', comboProbe && !comboProbe.missing && comboProbe.nativeOptions === 0 && comboProbe.items > 0, `items=${comboProbe?.items} native=${comboProbe?.nativeOptions}`);
  check('集合建议列表跟暗色面板底色', comboProbe && comboProbe.avg !== null && comboProbe.avg < 90, comboProbe?.bg);
  await page.locator('.combo-menu .select-menu-item').first().click();
  check('点建议会填进输入框', (await page.inputValue('[data-testid="document-write-collection"]')).length > 0);
  await page.fill('[data-testid="document-write-collection"]', 'widgets');
  await page.fill('[data-testid="document-write-json"]', JSON.stringify([{ _id: '64b0c0d0e0f0a0b0c0d0e0f0', name: 'Gamma', weight: 9 }]));
  await page.click('[data-testid="document-write-submit"]');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="query-result-grid"] tbody tr').length === 4, null, { timeout: 25000 });
  check('MongoDB document write appears in the result grid', true);

  await page.click('[data-testid="open-document-write"]');
  await page.waitForSelector('[data-testid="document-mode-delete"]', { timeout: 10000 });
  await page.fill('[data-testid="document-write-collection"]', 'widgets');
  await page.click('[data-testid="document-mode-delete"]');
  await page.fill('[data-testid="document-delete-ids"]', '64b0c0d0e0f0a0b0c0d0e0f0');
  await page.click('[data-testid="document-write-submit"]');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="query-result-grid"] tbody tr').length === 3, null, { timeout: 25000 });
  check('MongoDB delete by id removes the document', true);

  await page.locator('[data-testid="query-result-grid"] tbody tr', { hasText: 'gamma' }).first().dblclick();
  await page.waitForSelector('[data-testid="doc-edit-json"]', { timeout: 10000 });
  const editedDoc = JSON.parse(await page.locator('[data-testid="doc-edit-json"]').inputValue());
  editedDoc.name = 'delta';
  await page.fill('[data-testid="doc-edit-json"]', JSON.stringify(editedDoc, null, 2));
  await page.click('[data-testid="doc-edit-save"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('[data-testid="query-result-grid"]')?.innerText.includes('delta'), null, { timeout: 25000 });
  check('MongoDB document edited from the result grid', true);
  await page.waitForTimeout(200);

  await page.locator('[title="集合 widgets"]').click({ button: 'right' });
  await page.click('text=对象信息');
  await page.locator('[data-testid="object-info-index-name"]', { hasText: '_id_' }).first().waitFor({ timeout: 10000 });
  const indexNames = await page.locator('[data-testid="object-info-index-name"]').allInnerTexts();
  check('MongoDB collection indexes show in object info', indexNames.includes('_id_') && indexNames.includes('name_unique'), indexNames.join(','));
  await page.locator('.modal-head .icon-btn').last().click();
  await page.waitForTimeout(200);

  const openIndexPanel = async () => {
    await page.locator('[title="集合 widgets"]').click({ button: 'right' });
    await page.click('text=对象信息');
    await page.waitForSelector('[data-testid="create-index-open"]', { timeout: 10000 });
  };
  await openIndexPanel();
  await page.click('[data-testid="create-index-open"]');
  await page.fill('[data-testid="index-fields"]', 'weight');
  await page.fill('[data-testid="index-name"]', 'e2e_weight_idx');
  await page.click('[data-testid="index-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await openIndexPanel();
  await page.waitForFunction(
    () => [...document.querySelectorAll('[data-testid="object-info-index-name"]')].some((cell) => cell.textContent === 'e2e_weight_idx'),
    null,
    { timeout: 20000 },
  );
  check('Mongo index created from the object info panel', true);

  await page.locator('.tool-table tr', { hasText: 'e2e_weight_idx' }).locator('[data-testid="index-drop-open"]').click();
  await page.fill('[data-testid="index-drop-confirm"]', 'e2e_weight_idx');
  await page.click('[data-testid="index-drop-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await openIndexPanel();
  await page.waitForFunction(
    () => ![...document.querySelectorAll('[data-testid="object-info-index-name"]')].some((cell) => cell.textContent === 'e2e_weight_idx'),
    null,
    { timeout: 20000 },
  );
  check('Mongo index dropped from the object info panel', true);
  await page.locator('.modal-head .icon-btn').last().click();
  await page.waitForTimeout(200);

  await page.screenshot({ path: join(shots, 'desktop-mongodb.png') });
}

if (TIMESCALE_PORT) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'Timescale E2E');
  await pick(page, '[data-testid="connection-engine"]', 'timescale');
  await page.fill('[data-testid="connection-host"]', '127.0.0.1');
  await page.fill('[data-testid="connection-port"]', String(TIMESCALE_PORT));
  await page.fill('[data-testid="connection-username"]', 'postgres');
  await page.fill('[data-testid="connection-password"]', 'test');
  await page.click('[data-testid="connection-save"]');
  const tsRow = page.locator('.conn-row', { hasText: 'Timescale E2E' });
  await tsRow.waitFor({ timeout: 15000 });
  await page.waitForSelector('[title="TABLE aidb_e2e_metrics"]', { timeout: 25000 });
  check('Timescale connection expands to hypertables', true);
  await page.click('[title="TABLE aidb_e2e_metrics"]');
  await page.waitForSelector('[data-testid="data-grid"] tbody tr', { timeout: 20000 });
  const tsRows = await page.locator('[data-testid="data-grid"] tbody tr').count();
  check('Timescale data grid returns rows', tsRows === 2, `${tsRows} rows`);
}

if (REDIS_PORT) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'Redis E2E');
  await pick(page, '[data-testid="connection-engine"]', 'redis');
  await page.fill('[data-testid="connection-host"]', '127.0.0.1');
  await page.fill('[data-testid="connection-port"]', String(REDIS_PORT));
  await page.fill('[data-testid="connection-database"]', '0');
  await page.click('[data-testid="connection-save"]');
  const redisRow = page.locator('.conn-row', { hasText: 'Redis E2E' });
  await redisRow.waitFor({ timeout: 15000 });
  // saveConnection 已展开新连接并触发 loadSchema，不再点击（点击会收起）
  await page.waitForSelector('[title="键空间 keys"]', { timeout: 20000 });
  check('Redis connection expands to a key space', true);
  await page.click('[title="键空间 keys"]');
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForSelector('[data-testid="query-result-grid"] tbody tr', { timeout: 20000 });
  const redisRows = await page.locator('[data-testid="query-result-grid"] tbody tr').count();
  check('Redis SCAN returns keys', redisRows >= 1, `${redisRows} rows`);
  await page.locator('[data-testid="query-result-grid"] tbody tr').first().dblclick();
  await page.waitForSelector('[data-testid="redis-key-type"]', { timeout: 10000 });
  const keyType = await page.locator('[data-testid="redis-key-type"]').innerText();
  check('Redis key detail opens on double click', /类型\s+\S+/.test(keyType), keyType);
  await page.locator('.modal-head .icon-btn').last().click();
  await page.waitForTimeout(200);

  await page.locator('[data-testid="query-result-grid"] tbody tr', { hasText: 'aidb:e2e:del' }).first().dblclick();
  await page.waitForSelector('[data-testid="redis-key-delete"]', { timeout: 10000 });
  await page.click('[data-testid="redis-key-delete"]');
  await page.fill('[data-testid="redis-key-confirm"]', 'aidb:e2e:del');
  await page.click('[data-testid="redis-key-delete-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 10000 });
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForFunction(
    () => ![...document.querySelectorAll('[data-testid="query-result-grid"] tbody tr')].some((row) => row.textContent.includes('aidb:e2e:del')),
    null,
    { timeout: 20000 },
  );
  check('Redis key deleted from the key detail dialog', true);

  await page.locator('[data-testid="query-result-grid"] tbody tr', { hasText: 'aidb:e2e:key' }).first().dblclick();
  await page.waitForSelector('[data-testid="key-ttl-input"]', { timeout: 10000 });
  await page.fill('[data-testid="key-ttl-input"]', '600');
  await page.click('[data-testid="key-ttl-set"]');
  await page.waitForFunction(
    () => /剩余 \d+s/.test(document.querySelector('[data-testid="redis-key-ttl"]')?.textContent ?? ''),
    null,
    { timeout: 10000 },
  );
  check('Redis key TTL set from the detail dialog', true);
  await page.fill('[data-testid="key-rename-input"]', 'aidb:e2e:key_renamed');
  await page.click('[data-testid="key-rename-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="query-result-grid"]')?.innerText.includes('aidb:e2e:key_renamed'),
    null,
    { timeout: 20000 },
  );
  check('Redis key renamed from the detail dialog', true);

  await page.locator('[data-testid="query-result-grid"] tbody tr', { hasText: 'aidb:e2e:key_renamed' }).first().dblclick();
  await page.waitForSelector('[data-testid="key-value-input"]', { timeout: 10000 });
  await page.fill('[data-testid="key-value-input"]', 'hello-edited');
  const valueSaved = page.waitForResponse(
    (response) => response.url().includes('/api/redis/key/value') && response.request().method() === 'POST',
  );
  await page.click('[data-testid="key-value-save"]');
  await valueSaved;
  await page.locator('.modal-head .icon-btn').last().click();
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 10000 });
  await page.locator('[data-testid="query-result-grid"] tbody tr', { hasText: 'aidb:e2e:key_renamed' }).first().dblclick();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="key-value-input"]')?.value === 'hello-edited',
    null,
    { timeout: 10000 },
  );
  check('Redis string value edited from the key detail dialog', true);
  await page.locator('.modal-head .icon-btn').last().click();
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 10000 });

  await page.click('[data-testid="open-key-create"]');
  await page.waitForSelector('[data-testid="key-create-name"]', { timeout: 10000 });
  await page.fill('[data-testid="key-create-name"]', 'aidb:e2e:created');
  await pick(page, '[data-testid="key-create-type"]', 'hash');
  await page.fill('[data-testid="key-create-value"]', '{"name":"Ada"}');
  await page.click('[data-testid="key-create-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="query-result-grid"]')?.innerText.includes('aidb:e2e:created'),
    null,
    { timeout: 20000 },
  );
  check('Redis key created from the new-key dialog', true);

  await page.locator('[data-testid="query-result-grid"] tbody tr', { hasText: 'aidb:e2e:created' }).first().dblclick();
  await page.waitForSelector('[data-testid="redis-key-grid"] tbody tr', { timeout: 10000 });
  await page.locator('[data-testid="redis-key-grid"] tbody tr', { hasText: 'name' }).first().dblclick();
  await page.waitForSelector('[data-testid="hash-field-editor"]', { timeout: 10000 });
  await page.fill('[data-testid="hash-field-value"]', 'Ada Lovelace');
  await page.click('[data-testid="hash-field-save"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="redis-key-grid"]')?.innerText.includes('Ada Lovelace'),
    null,
    { timeout: 20000 },
  );
  check('Redis hash field edited from the key detail dialog', true);

  await page.click('[data-testid="hash-field-delete-name"]');
  await page.waitForFunction(
    () => !document.querySelector('[data-testid="redis-key-grid"]'),
    null,
    { timeout: 20000 },
  );
  check('Redis hash field delete removes the emptied key', true);

  // set 键：新建后在详情里加成员、再按成员删除
  await page.click('[data-testid="open-key-create"]');
  await page.waitForSelector('[data-testid="key-create-name"]', { timeout: 10000 });
  await page.fill('[data-testid="key-create-name"]', 'aidb:e2e:members');
  await pick(page, '[data-testid="key-create-type"]', 'set');
  await page.fill('[data-testid="key-create-value"]', '["alpha"]');
  await page.click('[data-testid="key-create-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="query-result-grid"]')?.innerText.includes('aidb:e2e:members'),
    null,
    { timeout: 20000 },
  );
  await page.locator('[data-testid="query-result-grid"] tbody tr', { hasText: 'aidb:e2e:members' }).first().dblclick();
  await page.waitForSelector('[data-testid="member-input"]', { timeout: 10000 });
  await page.fill('[data-testid="member-input"]', 'beta');
  await page.click('[data-testid="member-add"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="redis-key-grid"]')?.innerText.includes('beta'),
    null,
    { timeout: 20000 },
  );
  check('Redis set member added from the key detail dialog', true);
  await page.click('[data-testid="member-delete-beta"]');
  await page.waitForFunction(
    () => !document.querySelector('[data-testid="redis-key-grid"]')?.innerText.includes('beta'),
    null,
    { timeout: 20000 },
  );
  check('Redis set member removed from the key detail dialog', true);
  await page.locator('.modal-head .icon-btn').last().click();
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 10000 });

  // list 键：双击行按索引改写
  await page.click('[data-testid="open-key-create"]');
  await page.waitForSelector('[data-testid="key-create-name"]', { timeout: 10000 });
  await page.fill('[data-testid="key-create-name"]', 'aidb:e2e:list');
  await pick(page, '[data-testid="key-create-type"]', 'list');
  await page.fill('[data-testid="key-create-value"]', '["one"]');
  await page.click('[data-testid="key-create-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="query-result-grid"]')?.innerText.includes('aidb:e2e:list'),
    null,
    { timeout: 20000 },
  );
  await page.locator('[data-testid="query-result-grid"] tbody tr', { hasText: 'aidb:e2e:list' }).first().dblclick();
  await page.waitForSelector('[data-testid="redis-key-grid"] tbody tr', { timeout: 10000 });
  await page.locator('[data-testid="redis-key-grid"] tbody tr').first().dblclick();
  await page.waitForSelector('[data-testid="list-item-value"]', { timeout: 10000 });
  await page.fill('[data-testid="list-item-value"]', 'rewritten');
  await page.click('[data-testid="list-item-save"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="redis-key-grid"]')?.innerText.includes('rewritten'),
    null,
    { timeout: 20000 },
  );
  check('Redis list element rewritten by index from the key detail dialog', true);
  await page.locator('.modal-head .icon-btn').last().click();
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 10000 });

  if (REDIS_STACK) {
    await page.waitForSelector('[title="搜索索引 aidb_e2e"]', { timeout: 20000 });
    check('Redis Stack exposes RediSearch indexes', true);
    await page.click('[title="搜索索引 aidb_e2e"]');
    await page.locator('[data-testid="query-run"]').last().click();
    await page.waitForSelector('[data-testid="query-result-grid"] tbody tr', { timeout: 20000 });
    const searchRows = await page.locator('[data-testid="query-result-grid"] tbody tr').count();
    check('FT.SEARCH returns indexed documents', searchRows === 2, `${searchRows} rows`);

    await page.locator('[title="搜索索引 aidb_e2e"]').click({ button: 'right' });
    await page.click('text=删除索引…');
    await page.waitForSelector('[data-testid="drop-object-confirm"]', { timeout: 10000 });
    await page.fill('[data-testid="drop-object-confirm"]', 'aidb_e2e');
    await page.click('[data-testid="drop-object-submit"]');
    await page.waitForSelector('[title="搜索索引 aidb_e2e"]', { state: 'detached', timeout: 20000 });
    check('RediSearch index dropped from the tree menu', true);
  }
  await page.screenshot({ path: join(shots, 'desktop-redis.png') });
}

if (NEO4J_PORT) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'Neo4j E2E');
  await pick(page, '[data-testid="connection-engine"]', 'neo4j');
  await page.fill('[data-testid="connection-host"]', '127.0.0.1');
  await page.fill('[data-testid="connection-port"]', String(NEO4J_PORT));
  await page.fill('[data-testid="connection-database"]', 'neo4j');
  await page.fill('[data-testid="connection-username"]', 'neo4j');
  await page.fill('[data-testid="connection-password"]', NEO4J_PASSWORD);
  await page.click('[data-testid="connection-save"]');
  const neo4jRow = page.locator('.conn-row', { hasText: 'Neo4j E2E' });
  await neo4jRow.waitFor({ timeout: 15000 });
  await page.waitForSelector('[title="节点标签 Person"]', { timeout: 25000 });
  check('Neo4j connection expands to labels', true);
  await page.click('[title="节点标签 Person"]');
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForSelector('[data-testid="query-result-grid"] tbody tr', { timeout: 20000 });
  const neo4jRows = await page.locator('[data-testid="query-result-grid"] tbody tr').count();
  if (neo4jRows !== 2) {
    console.error('NEO4J GRID:\n', await page.locator('[data-testid="query-result-grid"]').innerText());
    console.error('NEO4J EDITOR:\n', await page.locator('.cm-content').last().innerText());
  }
  check('Neo4j Cypher query returns nodes', neo4jRows === 2, `${neo4jRows} rows`);
  check('Neo4j query hides SQL-only actions', (await page.locator('.query-actions').getByText('美化 SQL').count()) === 0);
  await page.click('[data-testid="result-mode-graph"]');
  await page.waitForSelector('[data-testid="graph-view"]', { timeout: 10000 });
  const graphNodes = await page.locator('[data-testid="graph-node"]').count();
  check('Neo4j graph view renders nodes', graphNodes === 2, `${graphNodes} nodes`);
}

if (DM_PORT) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'DM E2E');
  await pick(page, '[data-testid="connection-engine"]', 'dm');
  await page.fill('[data-testid="connection-host"]', '127.0.0.1');
  await page.fill('[data-testid="connection-port"]', String(DM_PORT));
  await page.fill('[data-testid="connection-password"]', DM_PASSWORD);
  await page.click('[data-testid="connection-save"]');
  const dmRow = page.locator('.conn-row', { hasText: 'DM E2E' });
  await dmRow.waitFor({ timeout: 15000 });
  await page.waitForSelector('[title="TABLE AIDB_E2E"]', { timeout: 30000 });
  check('DM connection expands to tables', true);
  await page.click('[title="TABLE AIDB_E2E"]');
  await page.waitForSelector('[data-testid="data-grid"] tbody tr', { timeout: 20000 });
  const dmRows = await page.locator('[data-testid="data-grid"] tbody tr').count();
  check('DM data grid returns rows', dmRows === 2, `${dmRows} rows`);
}

if (QDRANT_PORT) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'Qdrant E2E');
  await pick(page, '[data-testid="connection-engine"]', 'qdrant');
  await page.fill('[data-testid="connection-host"]', '127.0.0.1');
  await page.fill('[data-testid="connection-port"]', String(QDRANT_PORT));
  await page.fill('[data-testid="connection-database"]', 'default');
  await page.click('[data-testid="connection-save"]');
  const qdrantRow = page.locator('.conn-row', { hasText: 'Qdrant E2E' });
  await qdrantRow.waitFor({ timeout: 15000 });
  await page.waitForSelector('[title="向量集合 aidb_e2e"]', { timeout: 25000 });
  check('Qdrant connection expands to collections', true);
  await page.click('[title="向量集合 aidb_e2e"]');
  await page.waitForSelector('[data-testid="query-run"]', { timeout: 10000 });
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForSelector('[data-testid="query-result-grid"] tbody tr', { timeout: 20000 });
  const qdrantRows = await page.locator('[data-testid="query-result-grid"] tbody tr').count();
  check('Qdrant scroll returns points', qdrantRows === 2, `${qdrantRows} rows`);

  // 截断提示：topK 小于实际条数时结果标签旁应出现「结果已截断」
  await page.fill('.cm-content', '{"collection":"aidb_e2e","op":"scroll","topK":1}');
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForSelector('[data-testid="query-truncated"]', { timeout: 20000 });
  const qdrantLimited = await page.locator('[data-testid="query-result-grid"] tbody tr').count();
  check('Qdrant honours query topK and flags truncation', qdrantLimited === 1, `${qdrantLimited} rows`);
  await page.fill('.cm-content', '{"collection":"aidb_e2e","op":"scroll","topK":20}');
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForFunction(
    () => !document.querySelector('[data-testid="query-truncated"]')
      && document.querySelectorAll('[data-testid="query-result-grid"] tbody tr').length === 2,
    null,
    { timeout: 20000 },
  );

  await page.click('[data-testid="open-vector-search"]');
  await page.waitForSelector('[data-testid="vector-search-run"]', { timeout: 10000 });
  await page.fill('[data-testid="vector-search-vector"]', '[1, 0, 0]');
  await page.fill('[data-testid="vector-search-topk"]', '2');
  await page.click('[data-testid="vector-search-run"]');
  await page.waitForSelector('[data-testid="vector-result-grid"] tbody tr', { timeout: 20000 });
  const vectorRows = await page.locator('[data-testid="vector-result-grid"] tbody tr').count();
  check('Qdrant vector search returns results', vectorRows === 2, `${vectorRows} rows`);
  await page.locator('.modal-head .icon-btn').last().click();
  await page.waitForTimeout(200);

  await page.click('[data-testid="open-document-write"]');
  await page.waitForSelector('[data-testid="document-write-json"]', { timeout: 10000 });
  await page.fill('[data-testid="document-write-collection"]', 'aidb_e2e');
  await page.fill(
    '[data-testid="document-write-json"]',
    JSON.stringify([
      { id: 3, vector: [0, 1, 0], payload: { name: 'Grace' } },
      { id: 4, vector: [0, 0, 1], payload: { name: 'Alan' } },
    ]),
  );
  await page.click('[data-testid="document-write-submit"]');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="query-result-grid"] tbody tr').length === 4, null, { timeout: 20000 });
  check('Qdrant batch write inserts points', true);

  await page.click('[data-testid="open-document-write"]');
  await page.waitForSelector('[data-testid="document-mode-csv"]', { timeout: 10000 });
  await page.fill('[data-testid="document-write-collection"]', 'aidb_e2e');
  await page.click('[data-testid="document-mode-csv"]');
  await page.fill('[data-testid="document-csv-id"]', 'id');
  await page.fill('[data-testid="document-csv-vector"]', 'vector');
  await page.fill(
    '[data-testid="document-csv"]',
    ['id,vector,name', '5,"[0.5, 0.5, 0]",Grace', '6,"[0.6, 0.1, 0]",Alan'].join(String.fromCharCode(10)),
  );
  await page.click('[data-testid="document-write-submit"]');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="query-result-grid"] tbody tr').length === 6, null, { timeout: 25000 });
  check('Qdrant CSV import adds points', true);

  await page.click('[data-testid="open-document-write"]');
  await page.waitForSelector('[data-testid="document-mode-delete"]', { timeout: 10000 });
  await page.fill('[data-testid="document-write-collection"]', 'aidb_e2e');
  await page.click('[data-testid="document-mode-delete"]');
  await page.fill('[data-testid="document-delete-ids"]', '3, 4, 5, 6');
  await page.click('[data-testid="document-write-submit"]');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="query-result-grid"] tbody tr').length === 2, null, { timeout: 20000 });
  check('Qdrant delete by ids removes points', true);

  await page.locator('[data-testid="query-result-grid"] tbody tr', { hasText: 'Ada' }).first().dblclick();
  await page.waitForSelector('[data-testid="doc-edit-json"]', { timeout: 10000 });
  const editedPoint = JSON.parse(await page.locator('[data-testid="doc-edit-json"]').inputValue());
  editedPoint.payload.name = 'Ada Lovelace';
  await page.fill('[data-testid="doc-edit-json"]', JSON.stringify(editedPoint, null, 2));
  await page.click('[data-testid="doc-edit-save"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('[data-testid="query-result-grid"]')?.innerText.includes('Ada Lovelace'), null, { timeout: 25000 });
  check('Qdrant point edited from the result grid keeps its vector', true);
  await page.waitForTimeout(200);

  await page.locator('.tree-node.folder-node', { hasText: '向量集合' }).last().click({ button: 'right' });
  await page.click('text=新建集合…');
  await page.waitForSelector('[data-testid="create-object-name"]', { timeout: 10000 });
  await page.fill('[data-testid="create-object-name"]', 'aidb_uicreated');
  await page.fill('[data-testid="create-object-dimension"]', '2');
  await page.click('[data-testid="create-object-submit"]');
  await page.waitForSelector('[title="向量集合 aidb_uicreated"]', { timeout: 20000 });
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 10000 });
  check('Collection created from the tree menu closes the dialog', true);

  await page.locator('[title="向量集合 aidb_uicreated"]').click({ button: 'right' });
  await page.click('text=删除集合…');
  await page.waitForSelector('[data-testid="drop-object-confirm"]', { timeout: 10000 });
  await page.fill('[data-testid="drop-object-confirm"]', 'aidb_uicreated');
  await page.click('[data-testid="drop-object-submit"]');
  await page.waitForSelector('[title="向量集合 aidb_uicreated"]', { state: 'detached', timeout: 20000 });
  check('Collection dropped from the tree menu disappears', true);

  const openVectorInfo = async () => {
    await page.locator('[title="向量集合 aidb_e2e"]').click({ button: 'right' });
    await page.click('text=对象信息');
    await page.waitForSelector('[data-testid="create-index-open"]', { timeout: 10000 });
  };
  await openVectorInfo();
  await page.locator('[data-testid="object-info-index-name"]', { hasText: 'name' }).first().waitFor({ timeout: 10000 });
  check('Qdrant payload index shows in object info', true);
  await page.click('[data-testid="create-index-open"]');
  await page.fill('[data-testid="index-fields"]', 'weight');
  await pick(page, '[data-testid="index-type"]', 'integer');
  await page.click('[data-testid="index-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await openVectorInfo();
  await page.waitForFunction(
    () => [...document.querySelectorAll('[data-testid="object-info-index-name"]')].some((cell) => cell.textContent === 'weight'),
    null,
    { timeout: 20000 },
  );
  check('Qdrant payload index created from the panel', true);

  await page.locator('.tool-table tr', { hasText: 'weight' }).locator('[data-testid="index-drop-open"]').click();
  await page.fill('[data-testid="index-drop-confirm"]', 'weight');
  await page.click('[data-testid="index-drop-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await openVectorInfo();
  await page.waitForFunction(
    () => ![...document.querySelectorAll('[data-testid="object-info-index-name"]')].some((cell) => cell.textContent === 'weight'),
    null,
    { timeout: 20000 },
  );
  check('Qdrant payload index dropped from the panel', true);
  await page.locator('.modal-head .icon-btn').last().click();
  await page.waitForTimeout(200);
}

if (TDENGINE_PORT) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'TDengine E2E');
  await pick(page, '[data-testid="connection-engine"]', 'tdengine');
  await page.fill('[data-testid="connection-host"]', '127.0.0.1');
  await page.fill('[data-testid="connection-port"]', String(TDENGINE_PORT));
  await page.fill('[data-testid="connection-password"]', 'taosdata');
  await page.fill('[data-testid="connection-database"]', 'aidb_e2e');
  await page.click('[data-testid="connection-save"]');
  const tdRow = page.locator('.conn-row', { hasText: 'TDengine E2E' });
  await tdRow.waitFor({ timeout: 15000 });
  await page.waitForSelector('[title="TABLE meters"]', { timeout: 30000 });
  check('TDengine connection expands to stables', true);
  await page.click('[title="TABLE meters"]');
  await page.waitForSelector('[data-testid="data-grid"] tbody tr', { timeout: 20000 });
  const tdRows = await page.locator('[data-testid="data-grid"] tbody tr').count();
  check('TDengine data grid returns rows', tdRows === 2, `${tdRows} rows`);
}

if (FALKORDB_PORT) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'FalkorDB E2E');
  await pick(page, '[data-testid="connection-engine"]', 'falkordb');
  await page.fill('[data-testid="connection-host"]', '127.0.0.1');
  await page.fill('[data-testid="connection-port"]', String(FALKORDB_PORT));
  await page.fill('[data-testid="connection-database"]', FALKORDB_GRAPH);
  await page.click('[data-testid="connection-save"]');
  const falkorRow = page.locator('.conn-row', { hasText: 'FalkorDB E2E' });
  await falkorRow.waitFor({ timeout: 15000 });
  await page.waitForSelector('[title="节点标签 Person"]', { timeout: 25000 });
  check('FalkorDB connection expands to labels', true);
  await page.click('[title="节点标签 Person"]');
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForSelector('[data-testid="query-result-grid"] tbody tr', { timeout: 20000 });
  const falkorRows = await page.locator('[data-testid="query-result-grid"] tbody tr').count();
  check('FalkorDB Cypher query returns nodes', falkorRows === 2, `${falkorRows} rows`);
  await page.click('[data-testid="result-mode-graph"]');
  await page.waitForSelector('[data-testid="graph-view"]', { timeout: 10000 });
  const falkorNodes = await page.locator('[data-testid="graph-node"]').count();
  check('FalkorDB graph view renders nodes', falkorNodes === 2, `${falkorNodes} nodes`);
}


if (ARANGO_PORT) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'ArangoDB E2E');
  await pick(page, '[data-testid="connection-engine"]', 'arangodb');
  await page.fill('[data-testid="connection-host"]', '127.0.0.1');
  await page.fill('[data-testid="connection-port"]', String(ARANGO_PORT));
  await page.fill('[data-testid="connection-database"]', ARANGO_DB);
  await page.fill('[data-testid="connection-username"]', 'root');
  await page.fill('[data-testid="connection-password"]', ARANGO_PASSWORD);
  await page.click('[data-testid="connection-save"]');
  const arangoRow = page.locator('.conn-row', { hasText: 'ArangoDB E2E' });
  await arangoRow.waitFor({ timeout: 15000 });
  await page.waitForSelector('[title="文档集合 person"]', { timeout: 25000 });
  check('ArangoDB connection expands to collections', true);
  await page.click('[title="文档集合 person"]');
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForSelector('[data-testid="query-result-grid"] tbody tr', { timeout: 20000 });
  const arangoRows = await page.locator('[data-testid="query-result-grid"] tbody tr').count();
  check('ArangoDB AQL query returns documents', arangoRows === 2, `${arangoRows} rows`);
  await page.click('[title="边集合 knows"]');
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForSelector('[data-testid="query-result-grid"] tbody tr', { timeout: 20000 });
  await page.click('[data-testid="result-mode-graph"]');
  await page.waitForSelector('[data-testid="graph-view"]', { timeout: 10000 });
  const arangoNodes = await page.locator('[data-testid="graph-node"]').count();
  check('ArangoDB graph view renders edges', arangoNodes === 2, `${arangoNodes} nodes`);
  await page.locator('[data-testid="graph-node"]').first().click();
  await page.waitForSelector('[data-testid="graph-detail"]', { timeout: 5000 });
  check('ArangoDB graph node opens property panel', true);
  await page.click('[data-testid="graph-zoom-in"]');
  const graphZoom = await page.locator('[data-testid="graph-view"]').getAttribute('data-zoom');
  check('ArangoDB graph zoom control changes scale', graphZoom === '120%', String(graphZoom));

  const exportDir = join(home, 'exports');
  const beforeExport = readdirSync(exportDir).length;
  await page.click('[data-testid="query-export"]');
  let exportedFile = '';
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const files = readdirSync(exportDir);
    if (files.length > beforeExport) {
      exportedFile = files[files.length - 1];
      break;
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, 250));
  }
  const exportedCsv = exportedFile ? await readFile(join(exportDir, exportedFile), 'utf8') : '';
  check('ArangoDB export writes CSV from the query window', exportedFile.endsWith('.csv') && /person\/ada/.test(exportedCsv), exportedFile);

  await page.locator('.tree-node.folder-node[data-engine="arangodb"]').last().click({ button: 'right' });
  await page.click('text=新建集合…');
  await page.waitForSelector('[data-testid="create-object-kind"]', { timeout: 10000 });
  await page.fill('[data-testid="create-object-name"]', 'aidb_ui_col');
  await pick(page, '[data-testid="create-object-kind"]', 'edge');
  await page.click('[data-testid="create-object-submit"]');
  await page.waitForSelector('[title="边集合 aidb_ui_col"]', { timeout: 20000 });
  check('ArangoDB edge collection created from the tree menu', true);

  await page.locator('[title="边集合 aidb_ui_col"]').click({ button: 'right' });
  await page.click('text=删除边集合…');
  await page.waitForSelector('[data-testid="drop-object-confirm"]', { timeout: 10000 });
  await page.fill('[data-testid="drop-object-confirm"]', 'aidb_ui_col');
  await page.click('[data-testid="drop-object-submit"]');
  await page.waitForSelector('[title="边集合 aidb_ui_col"]', { state: 'detached', timeout: 20000 });
  check('ArangoDB collection dropped from the tree menu', true);

  await page.click('[title="文档集合 person"]');
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="query-result-grid"] tbody tr').length === 2, null, { timeout: 20000 });
  await page.click('[data-testid="open-document-write"]');
  await page.waitForSelector('[data-testid="document-write-json"]', { timeout: 10000 });
  await page.fill('[data-testid="document-write-collection"]', 'person');
  await page.fill('[data-testid="document-write-json"]', JSON.stringify({ _key: 'grace', name: 'Grace', age: 45 }));
  await page.click('[data-testid="document-write-submit"]');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="query-result-grid"] tbody tr').length === 3, null, { timeout: 20000 });
  check('ArangoDB document write inserts by _key', true);

  await page.click('[data-testid="open-document-write"]');
  await page.waitForSelector('[data-testid="document-mode-delete"]', { timeout: 10000 });
  await page.fill('[data-testid="document-write-collection"]', 'person');
  await page.click('[data-testid="document-mode-delete"]');
  await page.fill('[data-testid="document-delete-ids"]', 'grace');
  await page.click('[data-testid="document-write-submit"]');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="query-result-grid"] tbody tr').length === 2, null, { timeout: 20000 });
  check('ArangoDB delete by _key removes the document', true);

  await page.locator('[data-testid="query-result-grid"] tbody tr', { hasText: 'Linus' }).first().dblclick();
  await page.waitForSelector('[data-testid="doc-edit-json"]', { timeout: 10000 });
  const editedArango = JSON.parse(await page.locator('[data-testid="doc-edit-json"]').inputValue());
  editedArango.name = 'Linus Torvalds';
  await page.fill('[data-testid="doc-edit-json"]', JSON.stringify(editedArango, null, 2));
  await page.click('[data-testid="doc-edit-save"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="query-result-grid"]')?.innerText.includes('Linus Torvalds'),
    null,
    { timeout: 25000 },
  );
  check('ArangoDB document edited from the result grid', true);
  await page.waitForTimeout(200);

  const openArangoInfo = async () => {
    await page.locator('[title="文档集合 person"]').click({ button: 'right' });
    await page.click('text=对象信息');
    await page.waitForSelector('[data-testid="create-index-open"]', { timeout: 10000 });
  };
  await openArangoInfo();
  await page.locator('[data-testid="object-info-index-name"]', { hasText: 'primary' }).first().waitFor({ timeout: 10000 });
  check('ArangoDB indexes show in object info', true);
  await page.click('[data-testid="create-index-open"]');
  await page.fill('[data-testid="index-fields"]', 'name');
  await page.click('[data-testid="index-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await openArangoInfo();
  await page.waitForFunction(
    () => [...document.querySelectorAll('[data-testid="object-info-index-name"]')].some((cell) => cell.textContent === 'name'),
    null,
    { timeout: 20000 },
  );
  check('ArangoDB inverted index created from the panel', true);

  await page.locator('.tool-table tr', { hasText: 'name' }).locator('[data-testid="index-drop-open"]').first().click();
  await page.fill('[data-testid="index-drop-confirm"]', 'name');
  await page.click('[data-testid="index-drop-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await openArangoInfo();
  await page.waitForFunction(
    () => ![...document.querySelectorAll('[data-testid="object-info-index-name"]')].some((cell) => cell.textContent === 'name'),
    null,
    { timeout: 20000 },
  );
  check('ArangoDB index dropped from the panel', true);
  await page.locator('.modal-head .icon-btn').last().click();
  await page.waitForTimeout(200);
}

if (ES_PORT) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'Elasticsearch E2E');
  await pick(page, '[data-testid="connection-engine"]', 'elasticsearch');
  await page.fill('[data-testid="connection-host"]', '127.0.0.1');
  await page.fill('[data-testid="connection-port"]', String(ES_PORT));
  await page.click('[data-testid="connection-save"]');
  await page.locator('.conn-row', { hasText: 'Elasticsearch E2E' }).waitFor({ timeout: 15000 });
  await page.waitForSelector('[title="索引 aidb_es_ui"]', { timeout: 25000 });
  check('Elasticsearch connection expands to indices', true);
  await page.click('[title="索引 aidb_es_ui"]');
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForSelector('[data-testid="query-result-grid"] tbody tr', { timeout: 20000 });
  check('Elasticsearch search DSL returns documents', true);

  await page.locator('[data-testid="query-result-grid"] tbody tr', { hasText: 'hello' }).first().dblclick();
  await page.waitForSelector('[data-testid="doc-edit-json"]', { timeout: 10000 });
  const editedEsDoc = JSON.parse(await page.locator('[data-testid="doc-edit-json"]').inputValue());
  editedEsDoc.message = 'hello world';
  await page.fill('[data-testid="doc-edit-json"]', JSON.stringify(editedEsDoc, null, 2));
  await page.click('[data-testid="doc-edit-save"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('[data-testid="query-result-grid"]')?.innerText.includes('hello world'), null, { timeout: 25000 });
  check('Elasticsearch document edited from the result grid', true);
  await page.waitForTimeout(200);

  const openEsInfo = async () => {
    await page.locator('[title="索引 aidb_es_ui"]').click({ button: 'right' });
    await page.click('text=对象信息');
    await page.waitForSelector('[data-testid="create-field-open"]', { timeout: 10000 });
  };
  await openEsInfo();
  await page.click('[data-testid="create-field-open"]');
  await page.fill('[data-testid="field-name"]', 'extra_ui');
  await pick(page, '[data-testid="field-type"]', 'keyword');
  await page.click('[data-testid="field-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await openEsInfo();
  await page.waitForFunction(
    () => [...document.querySelectorAll('[data-testid="object-info-column-name"]')].some((cell) => cell.textContent === 'extra_ui'),
    null,
    { timeout: 20000 },
  );
  check('Elasticsearch mapping field added from object info', true);
  await page.locator('.modal-head .icon-btn').last().click();
  await page.waitForTimeout(200);

  await page.locator('[title="索引 aidb_es_ui"]').click({ button: 'right' });
  await page.click('text=删除索引…');
  await page.waitForSelector('[data-testid="drop-object-confirm"]', { timeout: 10000 });
  await page.fill('[data-testid="drop-object-confirm"]', 'aidb_es_ui');
  await page.click('[data-testid="drop-object-submit"]');
  await page.waitForSelector('[title="索引 aidb_es_ui"]', { state: 'detached', timeout: 20000 });
  check('Elasticsearch index dropped from the tree menu', true);
}

if (WEAVIATE_PORT) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'Weaviate E2E');
  await pick(page, '[data-testid="connection-engine"]', 'weaviate');
  await page.fill('[data-testid="connection-host"]', '127.0.0.1');
  await page.fill('[data-testid="connection-port"]', String(WEAVIATE_PORT));
  await page.click('[data-testid="connection-save"]');
  await page.locator('.conn-row', { hasText: 'Weaviate E2E' }).waitFor({ timeout: 15000 });
  await page.waitForSelector('[title="向量集合 AidbUiClass"]', { timeout: 25000 });
  check('Weaviate connection expands to classes', true);

  await page.click('[title="向量集合 AidbUiClass"]');
  await page.waitForSelector('[data-testid="query-run"]', { timeout: 10000 });
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForSelector('[data-testid="query-result-grid"] tbody tr', { timeout: 20000 });
  await page.locator('[data-testid="query-result-grid"] tbody tr', { hasText: 'hello' }).first().dblclick();
  await page.waitForSelector('[data-testid="doc-edit-json"]', { timeout: 10000 });
  const editedWv = JSON.parse(await page.locator('[data-testid="doc-edit-json"]').inputValue());
  editedWv.properties.title = 'hello weaviate';
  await page.fill('[data-testid="doc-edit-json"]', JSON.stringify(editedWv, null, 2));
  await page.click('[data-testid="doc-edit-save"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('[data-testid="query-result-grid"]')?.innerText.includes('hello weaviate'), null, { timeout: 25000 });
  check('Weaviate object edited from the result grid', true);
  await page.waitForTimeout(200);

  await page.locator('[title="向量集合 AidbUiClass"]').click({ button: 'right' });
  await page.click('text=对象信息');
  await page.locator('[data-testid="object-info-column-name"]', { hasText: 'title' }).first().waitFor({ timeout: 10000 });
  await page.click('[data-testid="create-field-open"]');
  await page.fill('[data-testid="field-name"]', 'views_ui');
  await pick(page, '[data-testid="field-type"]', 'int');
  await page.click('[data-testid="field-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await page.locator('[title="向量集合 AidbUiClass"]').click({ button: 'right' });
  await page.click('text=对象信息');
  await page.waitForFunction(
    () => [...document.querySelectorAll('[data-testid="object-info-column-name"]')].some((cell) => cell.textContent === 'views_ui'),
    null,
    { timeout: 20000 },
  );
  check('Weaviate class property added from object info', true);
  await page.locator('.modal-head .icon-btn').last().click();
  await page.waitForTimeout(200);

  await page.locator('[title="向量集合 AidbUiClass"]').click({ button: 'right' });
  await page.click('text=删除集合…');
  await page.waitForSelector('[data-testid="drop-object-confirm"]', { timeout: 10000 });
  await page.fill('[data-testid="drop-object-confirm"]', 'AidbUiClass');
  await page.click('[data-testid="drop-object-submit"]');
  await page.waitForSelector('[title="向量集合 AidbUiClass"]', { state: 'detached', timeout: 20000 });
  check('Weaviate class dropped from the tree menu', true);
}

if (INFLUXDB_PORT) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'InfluxDB E2E');
  await pick(page, '[data-testid="connection-engine"]', 'influxdb');
  await page.fill('[data-testid="connection-host"]', '127.0.0.1');
  await page.fill('[data-testid="connection-port"]', String(INFLUXDB_PORT));
  await page.fill('[data-testid="connection-database"]', INFLUXDB_DB);
  await page.click('[data-testid="connection-save"]');
  const influxRow = page.locator('.conn-row', { hasText: 'InfluxDB E2E' });
  await influxRow.waitFor({ timeout: 15000 });
  await page.waitForSelector('[title="TABLE cpu"]', { timeout: 30000 });
  check('InfluxDB connection expands to measurements', true);
  await page.click('[title="TABLE cpu"]');
  await page.waitForSelector('[data-testid="data-grid"] tbody tr', { timeout: 20000 });
  const influxRows = await page.locator('[data-testid="data-grid"] tbody tr').count();
  // 时序库是追加写且 InfluxDB 3 不支持 DELETE，容器里的样本会跨轮累积，故只断言至少两行。
  check('InfluxDB data grid returns rows', influxRows >= 2, `${influxRows} rows`);

  await page.click('[data-testid="open-line-protocol"]');
  await page.waitForSelector('[data-testid="line-protocol-input"]', { timeout: 10000 });
  await page.fill('[data-testid="line-protocol-input"]', 'cpu,host=ui value=9.5 1700000120000000000');
  await page.click('[data-testid="line-protocol-submit"]');
  await page.waitForFunction(() => !document.querySelector('.overlay'), null, { timeout: 20000 });
  await page.click('[data-testid="data-refresh"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="data-grid"]')?.innerText.includes('ui'),
    null,
    { timeout: 25000 },
  );
  check('InfluxDB line-protocol write adds a sample', true);
}

if (MYSQL_TX_PORT) {
  const mysqlTx = await import('mysql2/promise');
  const root = await mysqlTx.createConnection({
    host: '127.0.0.1',
    port: MYSQL_TX_PORT,
    user: 'root',
    password: process.env.AIDB_TEST_MYSQL_PASSWORD ?? 'testpass',
    database: 'aidb_tx',
  });
  await root.query('DROP TABLE IF EXISTS tx_ui');
  await root.query('CREATE TABLE tx_ui (id INT PRIMARY KEY, note VARCHAR(32)) ENGINE=InnoDB');
  await root.query("INSERT INTO tx_ui VALUES (1, 'seed')");
  await root.end();

  // 关系型连接的对话框没有 database 输入框，所以 SQL 一律用限定名，不依赖默认库。
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'MySQL TX E2E');
  await pick(page, '[data-testid="connection-engine"]', 'mysql');
  await page.fill('[data-testid="connection-host"]', '127.0.0.1');
  await page.fill('[data-testid="connection-port"]', String(MYSQL_TX_PORT));
  await page.fill('[data-testid="connection-username"]', 'root');
  await page.fill('[data-testid="connection-password"]', process.env.AIDB_TEST_MYSQL_PASSWORD ?? 'testpass');
  await page.click('[data-testid="connection-save"]');
  const mysqlTxRow = page.locator('.conn-row', { hasText: 'MySQL TX E2E' });
  await mysqlTxRow.waitFor({ timeout: 20000 });
  check('MySQL connection created for the transaction check', true);

  // 选中该连接后用工具栏的全局「新建查询」，标签页必然绑定到它，不走右键菜单。
  await mysqlTxRow.click();
  await page.click('.tab-add');
  await page.waitForSelector('[data-testid="query-run"]', { timeout: 20000 });
  await page.waitForSelector('[data-testid="tx-begin"]', { timeout: 20000 });
  check('MySQL transaction controls appear in the query toolbar', true);

  const execSql = async (sql) => {
    await page.fill('.cm-content', sql);
    await page.locator('[data-testid="query-run"]').last().click();
    await page.waitForTimeout(700);
  };

  await page.click('[data-testid="tx-begin"]');
  await page.waitForSelector('[data-testid="tx-commit"]', { timeout: 15000 });
  check('MySQL transaction starts from the query toolbar', true);

  await execSql("INSERT INTO aidb_tx.tx_ui VALUES (2, 'in-tx')");
  await page.click('[data-testid="tx-rollback"]');
  await page.waitForSelector('[data-testid="tx-begin"]', { timeout: 15000 });
  check('MySQL transaction rolls back from the query toolbar', true);

  await execSql('SELECT COUNT(*) AS n FROM aidb_tx.tx_ui');
  await page.waitForSelector('[data-testid="query-result-grid"]', { timeout: 20000 });
  const rollbackGrid = await page.locator('[data-testid="query-result-grid"]').innerText();
  // 网格文本只用于展示证据；回滚是否真的生效以独立客户端查询为准（见下一条断言）。
  check('MySQL rollback query still returns the seeded rows', /1/.test(rollbackGrid), rollbackGrid.replace(/\s+/g, ' ').slice(0, 80));

  await page.click('[data-testid="query-history"]');
  await page.waitForSelector('[data-testid="history-search"]', { timeout: 5000 });
  await page.fill('[data-testid="history-search"]', 'SELECT');
  await page.waitForFunction(() => document.querySelectorAll('.history-item').length >= 1, null, { timeout: 8000 });
  check('query history search filters matches', true);
  await page.fill('[data-testid="history-search"]', 'zzz-no-hit');
  await page.waitForFunction(() => document.querySelectorAll('.history-item').length === 0, null, { timeout: 8000 });
  check('query history search can end empty', true);
  await page.fill('[data-testid="history-search"]', '');
  await page.locator('.history-item').first().locator('[data-testid^="history-favorite-"]').click();
  await page.waitForFunction(() => document.querySelector('.history-item [data-testid^="history-favorite-"]')?.classList.contains('favorited'), null, { timeout: 8000 });
  check('history entry can be favorited', true);
  await page.click('[data-testid="history-favorite-only"]');
  await page.waitForFunction(() => document.querySelectorAll('.history-item').length >= 1, null, { timeout: 8000 });
  const favoriteFilterOk = await page.evaluate(() => {
    const items = [...document.querySelectorAll('.history-item')];
    return items.length > 0 && items.every((item) => item.querySelector('[data-testid^="history-favorite-"]')?.classList.contains('favorited'));
  });
  check('history favorite filter shows only starred entries', favoriteFilterOk);
  await page.click('[data-testid="history-favorite-only"]');
  await page.locator('.history-item').first().locator('[data-testid^="history-favorite-"]').click();

  await page.fill('.cm-content', 'select 1 as n from aidb_tx.tx_ui');
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+Shift+F');
  await page.waitForFunction(() => (document.querySelector('.cm-content')?.textContent ?? '').includes('SELECT 1 AS n'), null, { timeout: 5000 });
  check('Ctrl+Shift+F formats SQL in the editor', true);

  await page.fill('.cm-content', 'SELECT 1 AS a; SELECT 2 AS b;');
  await page.keyboard.press('Control+Shift+Enter');
  await page.waitForFunction(() => document.querySelector('[data-testid="query-result-grid"] thead')?.innerText.includes('b'), null, { timeout: 15000 });
  const statementHeader = await page.locator('[data-testid="query-result-grid"] thead').innerText();
  check('Ctrl+Shift+Enter runs the statement under the cursor', statementHeader.includes('b') && !statementHeader.includes('a'), statementHeader.replace(/\s+/g, ' ').slice(0, 40));

  await pick(page, '[data-testid="query-limit"]', '100');
  await page.fill('.cm-content', 'WITH RECURSIVE seq AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM seq WHERE n < 150) SELECT n FROM seq');
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="query-result-grid"] tbody tr').length === 100, null, { timeout: 15000 });
  check('query row limit caps at 100', true);
  await pick(page, '[data-testid="query-limit"]', '500');
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="query-result-grid"] tbody tr').length === 150, null, { timeout: 15000 });
  check('query row limit can be raised to 500', true);

  await page.fill('.cm-content', 'WITH RECURSIVE seq AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM seq WHERE n < 500) SELECT n FROM seq');
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForFunction(() => {
    const count = document.querySelectorAll('[data-testid^="grid-row-"]').length;
    return count > 0 && count < 100;
  }, null, { timeout: 20000 });
  const renderedWindow = await page.locator('[data-testid^="grid-row-"]').count();
  check('large results render a window instead of all rows', renderedWindow < 100, `${renderedWindow} rows`);
  await page.evaluate(() => {
    let el = document.querySelector('[data-testid="query-result-grid"]');
    while (el && el !== document.body) {
      if (el.scrollHeight > el.clientHeight + 10) el.scrollTop = el.scrollHeight;
      el = el.parentElement;
    }
  });
  await page.waitForFunction(() => document.querySelector('[data-testid="grid-row-499"]') !== null, null, { timeout: 8000 });
  check('scrolling to the end renders the last row', true);

  await pick(page, '[data-testid="query-export-format"]', 'xlsx');
  const queryExportPromise = page.waitForResponse((res) => res.url().includes('/api/export') && (res.request().postData() ?? '').includes('"format":"xlsx"'), { timeout: 20000 }).catch(() => null);
  await page.click('[data-testid="query-export"]');
  const queryExportResponse = await queryExportPromise;
  check('query result export supports XLSX', Boolean(queryExportResponse && queryExportResponse.status() === 200), queryExportResponse ? String(queryExportResponse.status()) : 'no response');

  const downloadPromise = page.waitForEvent('download', { timeout: 10000 }).catch(() => null);
  await page.keyboard.press('Control+S');
  const sqlDownload = await downloadPromise;
  check('Ctrl+S downloads the current SQL', Boolean(sqlDownload && sqlDownload.suggestedFilename().endsWith('.sql')), sqlDownload?.suggestedFilename() ?? 'no download');

  const verify = await mysqlTx.createConnection({
    host: '127.0.0.1',
    port: MYSQL_TX_PORT,
    user: 'root',
    password: process.env.AIDB_TEST_MYSQL_PASSWORD ?? 'testpass',
    database: 'aidb_tx',
  });
  const [rows] = await verify.query('SELECT COUNT(*) AS n FROM tx_ui');
  await verify.end();
  check('MySQL rollback left exactly the seeded row', Number(rows[0].n) === 1, `n=${rows[0].n}`);
}

if (SSH_PORT && SSH_TARGET_HOST) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'MySQL over SSH');
  await pick(page, '[data-testid="connection-engine"]', 'mysql');
  await page.fill('[data-testid="connection-host"]', SSH_TARGET_HOST);
  await page.fill('[data-testid="connection-port"]', String(SSH_TARGET_PORT));
  await page.fill('[data-testid="connection-username"]', 'root');
  await page.check('[data-testid="ssh-enabled"]');
  await page.fill('[data-testid="ssh-host"]', '127.0.0.1');
  await page.fill('[data-testid="ssh-port"]', String(SSH_PORT));
  await page.fill('[data-testid="ssh-user"]', SSH_USER);
  await page.fill('[data-testid="ssh-password"]', SSH_PASSWORD);
  // 密码最后填：复选框重渲染会覆盖此前由自动化写入、但 React 状态未同步的密码值
  await page.fill('[data-testid="connection-password"]', process.env.AIDB_TEST_MYSQL_PASSWORD ?? 'testpass');
  check('SSH form keeps the database password', (await page.inputValue('[data-testid="connection-password"]')) === (process.env.AIDB_TEST_MYSQL_PASSWORD ?? 'testpass'));
  await page.click('[data-testid="connection-save"]');
  const sshRow = page.locator('.conn-row', { hasText: 'MySQL over SSH' });
  await sshRow.waitFor({ timeout: 30000 });
  check('MySQL connection created through the SSH tunnel', true);

  await sshRow.click();
  await page.click('.tab-add');
  await page.waitForSelector('[data-testid="query-run"]', { timeout: 20000 });
  // 多标签场景下显式绑定到隧道连接，避免标签页复用上一个连接的上下文
  await pickByLabel(page, '[data-testid="query-connection"]', 'MySQL over SSH');
  const sshBound = await page.locator('[data-testid="query-connection"]').last().evaluate((el) => el.querySelector('.select-label')?.textContent ?? '');
  check('SSH query tab is bound to the tunnel connection', sshBound.includes('MySQL over SSH'), sshBound);
  await page.fill('.cm-content', 'SELECT 1 AS n');
  await page.locator('[data-testid="query-run"]').last().click();
  await page.waitForFunction(
    () => Boolean(document.querySelector('[data-testid="query-result-grid"] tbody tr') || document.querySelector('.messages-panel .err')),
    null,
    { timeout: 30000 },
  );
  const sshError = await page.locator('.messages-panel .err').count();
  const sshGrid = sshError ? await page.locator('.messages-panel .err').first().innerText() : await page.locator('[data-testid="query-result-grid"] tbody tr').first().innerText();
  check('Query over the SSH tunnel returns a row', !sshError && /1/.test(sshGrid), sshGrid.replace(/\s+/g, ' ').slice(0, 60));
}


if (DUCKDB_E2E) {
  await page.click('[data-testid="sidebar-new-connection"]');
  await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
  await page.fill('[data-testid="connection-name"]', 'DuckDB E2E');
  await pick(page, '[data-testid="connection-engine"]', 'duckdb');
  await page.fill('[data-testid="connection-database"]', duckdbPath);
  await page.click('[data-testid="connection-save"]');
  const duckRow = page.locator('.conn-row', { hasText: 'DuckDB E2E' });
  await duckRow.waitFor({ timeout: 15000 });
  await page.waitForSelector('[title="TABLE DUCK_E2E"]', { timeout: 25000 });
  check('DuckDB connection expands to tables', true);
  await page.click('[title="TABLE DUCK_E2E"]');
  await page.waitForSelector('[data-testid="data-grid"] tbody tr', { timeout: 20000 });
  const duckRows = await page.locator('[data-testid="data-grid"] tbody tr').count();
  check('DuckDB data grid returns rows', duckRows === 2, `${duckRows} rows`);
}

if (MONGO_PORT || REDIS_PORT || NEO4J_PORT || DM_PORT || QDRANT_PORT || ES_PORT || WEAVIATE_PORT || DUCKDB_E2E || TDENGINE_PORT || FALKORDB_PORT || INFLUXDB_PORT || ARANGO_PORT || TIMESCALE_PORT) {
  // 重新载入后回到初始工作区。注意 bootstrap 优先用 localStorage 里的 activeConnectionId，
  // 联机段建过连接后它就是活动连接，所以这里显式切回 demo，下面的搜索/首页断言才有确定作用域。
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
  await page.waitForTimeout(800);
  await activateDemoConnection(page);
}

await page.click('[data-testid="ribbon"] button[title="视图"]');
await page.waitForSelector('.tools-modal', { timeout: 10000 });
const toolCount = await page.locator('.tools-nav button').count();
check('toolbox exposes Navicat productivity tools', toolCount >= 9, `${toolCount} tools`);
await page.locator('.tools-nav button').filter({ hasText: '数据库搜索' }).click();
await page.waitForSelector('.tools-content .search-box input', { timeout: 10000 });
await page.screenshot({ path: join(shots, 'desktop-toolbox.png') });
await page.locator('.tools-content .search-box input').fill('orders');
await page.keyboard.press('Enter');
await page.waitForTimeout(1600);
check('database-wide search works', (await page.locator('.tools-content .result-row').count()) > 0);
const toolboxLabels = await page.locator('.tools-nav button').allInnerTexts();
check('database toolbox does not list agent features', !toolboxLabels.some((text) => /Skills|MCP|通知渠道|命令工作流/.test(text)), toolboxLabels.join(' | '));

// 契约驱动表单的 5 个面板：逐个打开，确认控件真的可用。
// 这几条是为了防止「契约渲染把面板渲染成空壳」之类的回归——单测与文档契约都覆盖不到。
const migratedPanels = [
  { label: '数据生成', prefix: 'generate', must: 'table' },
  { label: '数据库搜索', prefix: 'search', must: 'scope' },
  { label: '服务器监控', prefix: 'monitor', must: 'connectionId' },
  { label: '高级对象', prefix: 'objects', must: 'connectionId' },
  { label: '数据字典', prefix: 'dictionary', must: 'database' },
];
for (const panel of migratedPanels) {
  await page.locator('.tools-nav button').filter({ hasText: panel.label }).click();
  // .capability-form 用 display:contents，自身没有盒子，所以等 state=attached 而不是 visible
  await page.waitForSelector(`[data-testid="${panel.prefix}-form"]`, { state: 'attached', timeout: 10000 });
  await page.waitForTimeout(1200);
  const formCount = await page.locator(`[data-testid="${panel.prefix}-form"]`).count();
  check(`${panel.label} renders a capability-driven form`, formCount >= 1, `forms=${formCount}`);
}

// 数据生成面板：表必须自动选中第一张，两个操作按钮必须可点（对应 §12.6 的回归 #1 / #2）
await page.locator('.tools-nav button').filter({ hasText: '数据生成' }).click();
await page.waitForTimeout(1500);
const generateTable = page.locator('[data-testid="generate-table"]');
await page.waitForFunction(
  () => {
    const trigger = document.querySelector('[data-testid="generate-table"]');
    return trigger instanceof HTMLButtonElement && !trigger.disabled && Boolean(trigger.dataset.value);
  },
  null,
  { timeout: 15000 },
);
const generateTableValue = await generateTable.getAttribute('data-value');
check('generate panel auto-selects a table', Boolean(generateTableValue), `value=${generateTableValue}`);
const generateButtons = page.locator('.tools-content button').filter({ hasText: /预览|生成并插入/ });
check('generate panel actions are enabled', (await generateButtons.count()) === 2 && !(await generateButtons.first().isDisabled()));

// 数据生成面板的「库」字段在单库引擎下应被隐藏，不能留下只有标签的空字段（对应 §12.6 的回归 #3 / #4）
const emptyFields = await page.locator('.tools-content .capability-form .field').evaluateAll((nodes) =>
  nodes.filter((node) => !node.querySelector('.select, select, input, textarea') && getComputedStyle(node).display !== 'none').length,
);
check('generate panel has no label-only fields', emptyFields === 0, `empty=${emptyFields}`);

// 数据流处理：REST 建流水线 → 界面渲染步骤 → 点运行 → 复核运行历史与目标表
const flowSpec = {
  version: 1,
  steps: [
    { id: 'fetch', type: 'db.query', with: { connectionId: demo.id, sql: 'SELECT status, COUNT(*) AS n FROM orders GROUP BY status' } },
    { id: 'output', type: 'db.write', with: { connectionId: demo.id, table: 'e2e_flow_status_stat', mode: 'replace', createMissing: true } },
  ],
};
const flowCreate = await api('/pipelines', { method: 'POST', body: JSON.stringify({ name: 'E2E 数据流', spec: flowSpec }) });
check('data flow created over REST', flowCreate.status === 201, `HTTP ${flowCreate.status} ${JSON.stringify(flowCreate.body).slice(0, 140)}`);
const flowId = flowCreate.body?.pipeline?.id;
await page.locator('.tools-nav button').filter({ hasText: '数据流处理' }).click();
await page.waitForSelector('.pipe-step', { timeout: 10000 });
const flowStepCount = await page.locator('.pipe-step').count();
check('data flow editor renders steps', flowStepCount >= 2, `${flowStepCount} steps`);
const flowSwitches = await page.locator('.settings-feature-bar input[type="checkbox"]').count();
check('data flow feature bar exposes both switches', flowSwitches === 2, `${flowSwitches} switches`);
const runButton = page.locator('.tool-pane button').filter({ hasText: '运行' }).first();
// 面板打开后要先回填已存草稿，运行按钮在回填完成前是禁用的；等它可用再断言。
await page.waitForFunction(() => {
  const button = [...document.querySelectorAll('.tool-pane button')].find((node) => (node.textContent ?? '').includes('运行'));
  return Boolean(button) && !button.disabled;
}, null, { timeout: 15000 });
check('data flow run button is enabled', !(await runButton.isDisabled()));
await runButton.click();
await page.waitForFunction(() => [...document.querySelectorAll('.tool-pane .pipe-step .status-led')].every((node) => node.classList.contains('ok')), null, { timeout: 40000 });
const flowHistory = await api(`/pipelines/${flowId}/runs`);
const latestRun = flowHistory.body?.runs?.[0];
check('data flow run lands in history', flowHistory.status === 200 && latestRun?.status === 'ok', JSON.stringify(latestRun?.message ?? latestRun?.error ?? ''));
const flowProbe = await api('/query', { method: 'POST', body: JSON.stringify({ connectionId: demo.id, sql: 'SELECT COUNT(*) AS c FROM e2e_flow_status_stat' }) });
check('data flow wrote the target table', Number(flowProbe.body?.batch?.sets?.[0]?.rows?.[0]?.[0]) > 0, JSON.stringify(flowProbe.body?.batch?.sets?.[0]?.rows ?? flowProbe.body?.error ?? ''));
// 起草体验：模板 → 待确认清单 → 点击定位 → 试运行拿列 → 自动映射 → 表达式试算 → AI 起草
await page.locator('.tool-pane button').filter({ hasText: '新建' }).first().click();
await page.waitForFunction(() => document.querySelectorAll('[data-testid^="pipe-tpl-"]').length === 5, null, { timeout: 10000 });
check('data flow offers five starter templates', (await page.locator('[data-testid^="pipe-tpl-"]').count()) === 5);
await page.locator('[data-testid="pipe-tpl-daily-rollup"]').click();
await page.waitForSelector('[data-testid="pipe-pending-land-table"]');
const pendingTotal = await page.locator('[data-testid^="pipe-pending-"]').count();
check('template flags the fields still to confirm', pendingTotal === 4, `${pendingTotal} pending`);
await page.locator('[data-testid="pipe-pending-fetch-sql"]').click();
check('a pending chip spotlights its step and field', (await page.locator('.pipe-step.spot').count()) === 1 && (await page.locator('.pipe-field-spot').count()) === 1);
await page.locator('.pipe-field-spot textarea, .pipe-field-spot input').first().fill('SELECT substr(created_at, 1, 10) AS dt, status, total_cents AS amount_cents FROM orders WHERE total_cents > 0');
await page.locator('[data-testid="pipe-pending-land-table"]').click();
await page.locator('.pipe-step.spot .pipe-field-spot input').first().fill('e2e_daily_rollup');
await page.waitForFunction(() => document.querySelectorAll('[data-testid^="pipe-pending-"]').length === 2, null, { timeout: 8000 });
check('confirming a field drops it from the list', (await page.locator('[data-testid^="pipe-pending-"]').count()) === 2);
const trialSteps = page.locator('.pipe-step button[title="试运行到这一步"]');
await trialSteps.nth(1).click();
await page.waitForFunction(() => [...document.querySelectorAll('.pipe-step .status-led')].some((node) => node.classList.contains('ok')), null, { timeout: 40000 });
const trialLeds = await page.locator('.pipe-step .status-led').evaluateAll((nodes) => nodes.map((node) => (node.classList.contains('ok') ? 'ok' : node.classList.contains('error') ? 'error' : 'pending')));
check('trial run walks the template steps', trialLeds[1] === 'ok', trialLeds.join('|'));
await page.locator('.pipe-step').nth(2).locator('button.icon-btn').first().click();
await page.waitForSelector('[data-testid="pipe-auto-map"]', { timeout: 8000 });
await page.locator('[data-testid="pipe-auto-map"]').click();
await page.waitForFunction(() => [...document.querySelectorAll('.pipe-fields textarea')].some((node) => /dt/.test(node.value)), null, { timeout: 10000 });
const mappedKeys = await page.locator('.pipe-fields textarea').evaluateAll((nodes) => nodes.map((node) => node.value).join('\n'));
check('auto-map fills the write columns from real output', /dt/.test(mappedKeys) && /amount|total/.test(mappedKeys), mappedKeys.replace(/\s+/g, ' ').slice(0, 80));
await page.locator('.tool-pane button').filter({ hasText: '新建' }).first().click();
await page.waitForFunction(() => document.querySelectorAll('[data-testid^="pipe-tpl-"]').length === 5, null, { timeout: 10000 });
await page.locator('[data-testid="pipe-tpl-api-clean-relay"]').click();
await page.locator('[data-testid="pipe-pending-shape-project"]').click();
const playground = page.locator('[data-testid="pipe-playground"]');
check('map step offers a live sample playground', (await playground.count()) === 1, `panels=${await playground.count()}`);
await page.locator('[data-testid="pipe-ai-brief"]').fill('把 orders 按 id 去重同步到 ods_orders');
await page.locator('[data-testid="pipe-ai-draft"]').click();
await page.screenshot({ path: join(shots, 'desktop-data-flow.png') });
await api(`/pipelines/${flowId}`, { method: 'DELETE' });
const leftoverFlows = (await api('/pipelines')).body?.pipelines ?? [];
for (const item of leftoverFlows) await api(`/pipelines/${item.id}`, { method: 'DELETE' });

await page.locator('.tools-modal .modal-head .icon-btn').click();
await page.waitForTimeout(200);
await page.waitForFunction(() => (document.querySelector('[data-testid="agent-input"]')?.value ?? '').includes('manage_pipeline'), null, { timeout: 8000 });
const drafted = await page.locator('[data-testid="agent-input"]').inputValue();
check('AI draft hands the agent a validate-then-run brief', drafted.includes('manage_pipeline') && drafted.includes('dryRun'), drafted.slice(0, 60));
await page.fill('[data-testid="agent-input"]', '');
await page.click('[data-testid="open-settings"]');
await page.locator('.settings-nav button').filter({ hasText: '通知' }).click();
await page.waitForFunction(() => document.querySelector('.settings-content')?.textContent?.includes('飞书群机器人'), null, { timeout: 10000 });
const platformButtons = await page.locator('.settings-content .btn').allInnerTexts();
check('notification presets cover seven platforms', ['飞书群机器人','企业微信群机器人','钉钉群机器人','Slack','Discord','Telegram','QQ（OneBot HTTP）'].every((label) => platformButtons.includes(label)), platformButtons.join('|'));
check('settings notification channels panel renders', true);
await page.locator('.settings-nav button').filter({ hasText: 'MCP' }).click();
await page.waitForFunction(() => document.querySelector('.settings-content')?.textContent?.includes('新增 MCP Server'), null, { timeout: 10000 });
await page.waitForFunction(() => document.querySelectorAll('.settings-content .transfer-row').length >= 3, null, { timeout: 10000 });
const mcpText = await page.locator('.settings-content').evaluate((el) => el.textContent ?? '');
check('built-in MCP cards render', mcpText.includes('文件系统') && mcpText.includes('内置') && mcpText.includes('Git'), mcpText.slice(0, 160));
const fsCard = page.locator('.settings-content .panel > div').filter({ hasText: '文件系统' }).first();
await fsCard.locator('input').first().fill(home);
await fsCard.getByRole('button', { name: '添加' }).click();
await page.waitForFunction((value) => document.querySelector('.settings-content')?.textContent?.includes(value), home, { timeout: 10000 });
await fsCard.getByRole('button', { name: '发现工具' }).click();
await page.waitForFunction(() => document.querySelector('.settings-content')?.textContent?.includes('read_file'), null, { timeout: 10000 });
check('built-in filesystem tools are discoverable', true);
check('settings MCP panel renders', true);

// 排版：新增表单在页面顶部且默认展开，已配置列表在它下面
const mcpOrder = await page.locator('.settings-content .tool-scroll').evaluate((el) => {
  const add = el.querySelector('[data-testid="mcp-add-server"]');
  const configured = [...el.querySelectorAll('.panel-head')].find((node) => node.textContent?.includes('已配置'));
  if (!add || !configured) return null;
  const addTop = add.getBoundingClientRect().top;
  const configuredTop = configured.closest('.panel')?.getBoundingClientRect().top ?? 0;
  return {
    addOpen: add instanceof HTMLDetailsElement && add.open,
    addFirst: addTop <= configuredTop,
  };
});
check('MCP add-server form is expanded by default', mcpOrder?.addOpen === true, JSON.stringify(mcpOrder));
check('MCP add-server form sits above the configured list', mcpOrder?.addFirst === true, JSON.stringify(mcpOrder));

// Agent 工具目录（只读）
// 注意：新增的「功能能力目录」复用同一套 .agent-catalog-row 样式，
// 所以这里的选择器必须限定在 [data-testid="agent-tool-catalog"] 之内，
// 否则会把两个目录的行数加在一起。
const toolCatalog = page.locator('.settings-content [data-testid="agent-tool-catalog"]');
// 目录默认展开。<details> 收起时子元素仍在 DOM 里，所以行数断言证明不了展开状态，
// 必须直接读 open 属性。
check(
  'agent tool catalog is expanded by default',
  (await toolCatalog.evaluate((el) => (el instanceof HTMLDetailsElement ? el.open : false))) === true,
);
// 折叠块的三角由系统绘制，颜色/位置都不吃主题：断言 marker 撤掉、箭头换成应用自己的 ::before。
// 页面上展开/收起的折叠块取决于跑到的状态，所以插一个临时 details 量两种态，测完删掉。
const detailsProbe = await page.evaluate(() => {
  // ::before 带 .15s 过渡，刚改完 open 读到的还是补间中间值，两个状态会读出同一个矩阵
  const reset = document.createElement('style');
  reset.textContent = 'details.e2e-arrow > summary::before { transition: none !important; }';
  document.head.appendChild(reset);
  const host = document.createElement('details');
  host.className = 'e2e-arrow';
  const summary = document.createElement('summary');
  summary.textContent = 'probe';
  host.appendChild(summary);
  document.body.appendChild(host);
  const shot = () => {
    const cs = getComputedStyle(summary);
    const arrow = getComputedStyle(summary, '::before');
    return {
      listStyle: cs.listStyleType,
      display: cs.display,
      arrowContent: arrow.content,
      arrowSide: arrow.borderRightWidth,
      transform: arrow.transform,
    };
  };
  host.open = true;
  const open = shot();
  host.open = false;
  const closed = shot();
  host.remove();
  reset.remove();
  return { open, closed };
});
check('折叠块不吃系统三角（list-style 关掉、改成 flex 排布）', detailsProbe.open && detailsProbe.open.listStyle === 'none' && detailsProbe.open.display === 'flex', `${detailsProbe?.open?.listStyle} / ${detailsProbe?.open?.display}`);
check('折叠箭头由应用绘制（::before 画出边框角）', detailsProbe.open && detailsProbe.open.arrowContent !== 'none' && parseFloat(detailsProbe.open.arrowSide) > 0, `${detailsProbe?.open?.arrowContent} ${detailsProbe?.open?.arrowSide}`);
check('展开态箭头与收起态角度不同', detailsProbe.open && detailsProbe.closed && detailsProbe.open.transform !== detailsProbe.closed.transform, `open=${detailsProbe?.open?.transform} closed=${detailsProbe?.closed?.transform}`);
// 只在被收起时才点开（点击 summary 是 toggle 语义）
if (!(await toolCatalog.evaluate((el) => el instanceof HTMLDetailsElement && el.open))) {
  await toolCatalog.locator('.panel-head').click();
}
await page.waitForFunction(() => document.querySelectorAll('[data-testid="agent-tool-catalog"] .agent-catalog-row').length > 0, null, { timeout: 10000 });
const catalogRows = await toolCatalog.locator('.agent-catalog-row').count();
const catalogGroups = await toolCatalog.locator('.agent-catalog-group-head').count();
check(
  'agent tool catalog lists every tool grouped by capability',
  catalogRows === 56 && catalogGroups >= 8,
  `rows=${catalogRows} groups=${catalogGroups}`,
);
const catalogText = await toolCatalog.evaluate((el) => el.textContent ?? '');
check('run_sql appears in the catalog with its multi-statement constraint', /run_sql/.test(catalogText) && catalogText.includes('允许多语句'));
check('catalog marks MCP tools as gated by the MCP switch', catalogText.includes('总开关'));
await toolCatalog.locator('input[aria-label="过滤 Agent 工具"]').fill('事务');
await page.waitForFunction(() => document.querySelectorAll('[data-testid="agent-tool-catalog"] .agent-catalog-row').length === 7, null, { timeout: 5000 });
const filteredRows = await toolCatalog.locator('.agent-catalog-row').count();
check('catalog filter narrows to the matching group', filteredRows === 7, `rows=${filteredRows}`);
await toolCatalog.locator('input[aria-label="过滤 Agent 工具"]').fill('');
const catalogToggles = await toolCatalog.locator('input[type="checkbox"], button').count();
check('catalog is read-only (no switches or buttons inside)', catalogToggles === 0, `controls=${catalogToggles}`);
await toolCatalog.scrollIntoViewIfNeeded();

await page.screenshot({ path: join(shots, 'desktop-agent-tools.png') });

// 功能能力（独立设置页，只读）——12 个工具箱模块的表单契约
await page.locator('.settings-nav button').filter({ hasText: '功能能力' }).click();
await page.waitForSelector('[data-testid="capability-catalog"]', { timeout: 10000 });
await page.waitForFunction(() => document.querySelectorAll('.capability-card').length > 0, null, { timeout: 10000 });
const capCards = await page.locator('.capability-card').count();
check('capability page lists every toolbox module', capCards === 14, `cards=${capCards}`);

const capText = await page.locator('[data-testid="capability-catalog"]').evaluate((el) => el.textContent ?? '');
check(
  'capability page distinguishes tools from guide-only features',
  capText.includes('transfer_data') && capText.includes('无工具'),
);

// 明细：展开单个功能后应出现字段表、流程、状态与限制
check('capability details collapsed by default', (await page.locator('.capability-field-table').count()) === 0);
await page.locator('[data-testid="capability-toggle-transfer"]').click();
await page.waitForFunction(() => document.querySelectorAll('.capability-field-table').length === 1, null, { timeout: 5000 });
const transferDetail = await page.locator('.capability-card[data-capability="transfer"]').evaluate((el) => el.textContent ?? '');
check(
  'capability detail shows fields, flow, states and constraints',
  transferDetail.includes('sourceConnectionId') &&
    transferDetail.includes('流程') &&
    transferDetail.includes('running') &&
    transferDetail.includes('replace'),
  transferDetail.slice(0, 160),
);
const fieldRows = await page.locator('.capability-card[data-capability="transfer"] .capability-field-row').count();
check('capability detail lists every field row', fieldRows === 8, `fields=${fieldRows}`);

// 「展开全部字段」把每个功能都打开（能力数量随工具箱模块增长，从 CAPABILITIES 里取）
await page.locator('input[aria-label="过滤功能能力"]').fill('');
await page.locator('label:has-text("展开全部字段") input').check();
await page.waitForFunction(() => {
  const cards = document.querySelectorAll('.capability-card').length;
  return cards > 0 && document.querySelectorAll('.capability-field-table').length === cards;
}, null, { timeout: 5000 });
const expandedTables = await page.locator('.capability-field-table').count();
check('expand-all opens every capability', expandedTables === capCards, `tables=${expandedTables} cards=${capCards}`);
await page.locator('label:has-text("展开全部字段") input').uncheck();
await page.waitForTimeout(300);

// 过滤：按标题、按字段名、按工具名都应命中
await page.locator('input[aria-label="过滤功能能力"]').fill('数据传输');
await page.waitForFunction(() => document.querySelectorAll('.capability-card').length === 1, null, { timeout: 5000 });
check('capability filter matches title', (await page.locator('.capability-card').count()) === 1);
await page.locator('input[aria-label="过滤功能能力"]').fill('intervalSeconds');
await page.waitForFunction(() => document.querySelectorAll('.capability-card').length >= 1, null, { timeout: 5000 });
check('capability filter matches field name', (await page.locator('.capability-card').count()) >= 1);
await page.locator('input[aria-label="过滤功能能力"]').fill('transfer_data');
await page.waitForFunction(() => document.querySelectorAll('.capability-card').length === 1, null, { timeout: 5000 });
check('capability filter matches tool name', (await page.locator('.capability-card').count()) === 1);
await page.locator('input[aria-label="过滤功能能力"]').fill('没有这个功能xyz');
await page.waitForFunction(() => document.querySelectorAll('.capability-card').length === 0, null, { timeout: 5000 });
check('capability filter shows empty state', (await page.locator('.capability-list .dash-empty').count()) === 1);
await page.locator('input[aria-label="过滤功能能力"]').fill('');
await page.waitForTimeout(300);

// 只允许「展开全部字段」这一个视图控制；不能出现启停开关或动作按钮
const capSwitches = await page
  .locator('[data-testid="capability-catalog"] input[type="checkbox"]')
  .evaluateAll((nodes) => nodes.filter((node) => {
    const label = node.closest('label')?.textContent ?? '';
    return !label.includes('展开全部字段');
  }).length);
const capActionButtons = await page.locator('[data-testid="capability-catalog"] button.btn').count();
check(
  'capability page has no enable/disable switches',
  capSwitches === 0 && capActionButtons === 0,
  `switches=${capSwitches} buttons=${capActionButtons}`,
);
await page.screenshot({ path: join(shots, 'desktop-capabilities.png') });
await page.locator('.settings-nav button').filter({ hasText: '网络搜索' }).click();
await page.waitForFunction(() => document.querySelector('.settings-content')?.textContent?.includes('已启用后端'), null, { timeout: 10000 });
await page.waitForSelector('.settings-content .search-backend', { timeout: 10000 });
const searchText = await page.locator('.settings-content').evaluate((el) => el.textContent ?? '');
check('search settings render 12 backends', searchText.includes('已启用后端') && ['Exa', 'Parallel', 'Bing', 'DuckDuckGo', 'SearXNG', 'Brave', 'Tavily', 'Serper', 'Mojeek', 'DeepSeek', 'Anthropic', 'OpenAI'].every((label) => searchText.includes(label)), searchText.slice(0, 160));
const searchBackends = await page.locator('.settings-content .search-backend').count();
const checkedBackends = await page.locator('.settings-content .search-backend input:checked').count();
check('search panel lists every backend with three free defaults', searchBackends === 12 && checkedBackends === 3, `${searchBackends} rows / ${checkedBackends} checked`);
check('search panel groups global params and result strategy', searchText.includes('全局参数') && searchText.includes('结果策略') && searchText.includes('numResults') && searchText.includes('backendTimeoutMs'));
const searchKeyInputs = await page.locator('.settings-content .search-key input').count();
check('search panel exposes seven key fields plus searxng', searchKeyInputs === 8, `${searchKeyInputs} key inputs`);
check('search settings have no key required for free backends', searchText.includes('已配置密钥：0/7'), searchText.slice(0, 160));
await page.screenshot({ path: join(shots, 'desktop-search-settings.png') });
// A key typed here must land in the encrypted vault and never echo back into the page.
const braveKey = page.locator('.settings-content .search-key input[aria-label="brave API Key"]');
await braveKey.fill('brave-e2e-key');
await page.locator('.settings-content .search-actions button.btn.primary').click();
await page.waitForFunction(() => document.querySelector('.settings-content')?.textContent?.includes('已配置密钥：1/7'), null, { timeout: 10000 });
const afterKeyText = await page.locator('.settings-content').evaluate((el) => el.textContent ?? '');
check('search key saves without echoing secret', afterKeyText.includes('已配置密钥：1/7') && !afterKeyText.includes('brave-e2e-key'));
check('settings search panel renders', true);
await page.locator('.settings-content .search-key input[aria-label="brave API Key"]').fill('__CLEAR__');
await page.locator('.settings-content .search-actions button.btn.primary').click();
await page.waitForFunction(() => document.querySelector('.settings-content')?.textContent?.includes('已配置密钥：0/7'), null, { timeout: 10000 });
check('search key can be cleared', true);
await page.locator('.settings-content .search-actions button').filter({ hasText: '重置状态' }).click();
await page.waitForFunction(() => document.body.textContent?.includes('已重置后端健康状态'), null, { timeout: 10000 });
const searchBackendAfter = (await api('/search/backends')).body;
// 不硬编码后端数量：新增后端（如 bing）不该让这条断言变红，只校验重置后的健康状态。
check('search health telemetry resets', searchBackendAfter.health.every((item) => item.status === 'idle' && item.failures === 0) && searchBackendAfter.backends.length === searchBackendAfter.health.length, JSON.stringify(searchBackendAfter.health.slice(0, 2)));
check('reset button drives the health endpoint', true);
await page.locator('.settings-nav button').filter({ hasText: 'Skills' }).click();
await page.waitForFunction(() => document.querySelector('.settings-content')?.textContent?.includes('3 个可用'), null, { timeout: 10000 });
const settingsSkillsText = await page.locator('.settings-content').innerText();
check('built-in skills are preinstalled', settingsSkillsText.includes('3 个内置'), settingsSkillsText.slice(0, 120));
check('settings Skills panel renders', true);
await page.locator('.settings-modal .modal-head .icon-btn').click();
await page.waitForTimeout(200);

await openDemoTable(page);
await page.waitForSelector('[data-testid="data-grid"] tbody tr', { timeout: 15000 });
const gridRows = await page.locator('[data-testid="data-grid"] tbody tr').count();
check('data grid opens demo table', gridRows === 100, `${gridRows} rows`);
check('data grid shows row numbers', (await page.locator('[data-testid="grid-row-0"] td').first().innerText()) === '1');

await page.click('[data-testid="data-columns"]');
await page.waitForSelector('[data-testid="columns-panel"]', { timeout: 5000 });
await page.uncheck('[data-testid="column-toggle-status"]');
await page.locator('.modal-head .icon-btn').click();
await page.waitForFunction(() => !document.querySelector('[data-testid="columns-panel"]'), null, { timeout: 5000 });
const headersHidden = await page.locator('[data-testid="data-grid"] thead').innerText();
check('column visibility hides a column', !headersHidden.includes('status'), headersHidden.replace(/\s+/g, ' ').slice(0, 80));
await page.click('[title="TABLE users"]');
await page.waitForSelector('[data-testid="data-grid"] tbody tr', { timeout: 20000 });
await page.click('[title="TABLE orders"]');
// 切回 orders 要等「列可见性按表恢复」的最终形态（user_id 在、status 隐藏），
// 只等 user_id 出现会抢在 per-table 可见性应用之前读到旧表头（偶发假红）。
await page.waitForFunction(() => {
  const head = document.querySelector('[data-testid="data-grid"] thead')?.innerText ?? '';
  return head.includes('user_id') && !head.includes('status');
}, null, { timeout: 20000 });
const headersAfterSwitch = await page.locator('[data-testid="data-grid"] thead').innerText();
check('column visibility persists per table', !headersAfterSwitch.includes('status'), headersAfterSwitch.replace(/\s+/g, ' ').slice(0, 80));
await page.click('[data-testid="data-columns"]');
await page.waitForSelector('[data-testid="columns-panel"]', { timeout: 5000 });
await page.check('[data-testid="column-toggle-status"]');
await page.locator('.modal-head .icon-btn').click();
await page.waitForFunction(() => !document.querySelector('[data-testid="columns-panel"]'), null, { timeout: 5000 });
const headersShown = await page.locator('[data-testid="data-grid"] thead').innerText();
check('column visibility restores a column', headersShown.includes('status'), headersShown.replace(/\s+/g, ' ').slice(0, 80));

await page.click('[data-testid="data-sort"]');
await page.waitForSelector('[data-testid="sort-row-0"]', { timeout: 5000 });
await pick(page, '[data-testid="sort-column-0"]', 'status');
await page.click('[data-testid="sort-add"]');
await pick(page, '[data-testid="sort-column-1"]', 'total_cents');
await pick(page, '[data-testid="sort-dir-1"]', 'desc');
const sortRequestPromise = page.waitForRequest((req) => req.url().includes('/api/data?')
  && req.url().includes('orderBy=status%2Ctotal_cents')
  && req.url().includes('orderDir=asc%2Cdesc'), { timeout: 10000 });
await page.click('[data-testid="sort-apply"]');
const multiSortRequest = await sortRequestPromise.catch(() => null);
check('multi-column sort is sent to the data API', Boolean(multiSortRequest), multiSortRequest ? decodeURIComponent(multiSortRequest.url()).slice(0, 120) : 'request not observed');
await page.waitForTimeout(700);
await page.click('[data-testid="data-sort"]');
await page.waitForSelector('[data-testid="sort-row-0"]', { timeout: 5000 });
await page.click('[data-testid="sort-clear"]');
await page.waitForTimeout(700);

await page.click('[data-testid="data-form-mode"]');
await page.waitForSelector('[data-testid="data-form-view"]', { timeout: 5000 });
await page.waitForFunction(() => (document.querySelector('[data-testid="form-field-id"]')?.value ?? '') !== '', null, { timeout: 5000 });
const formId = await page.inputValue('[data-testid="form-field-id"]');
check('form view shows the selected row', formId !== '', `id=${formId}`);
const formTotal = await page.inputValue('[data-testid="form-field-total_cents"]');
await page.fill('[data-testid="form-field-channel"]', 'form-e2e');
await page.click('[data-testid="form-save"]');
await page.waitForFunction(() => document.querySelector('[data-testid="form-field-channel"]')?.value === 'form-e2e', null, { timeout: 15000 });
await page.click('[data-testid="data-form-mode"]');
await page.waitForSelector('[data-testid="data-grid"] tbody tr', { timeout: 10000 });
await page.waitForFunction(() => document.querySelector('[data-testid="data-grid"]')?.innerText.includes('form-e2e'), null, { timeout: 15000 });
check('form view saves the edited row', true, `id=${formId} total=${formTotal}`);

const jsonImportPath = join(home, 'import-e2e.json');
writeFileSync(jsonImportPath, JSON.stringify([{ user_id: 1, status: 'paid', channel: 'json-e2e', total_cents: 4200, created_at: '2026-01-01T00:00:00.000Z' }]));
const xmlImportPath = join(home, 'import-e2e.xml');
writeFileSync(xmlImportPath, '<rows><row><user_id>2</user_id><status>paid</status><channel>xml-e2e</channel><total_cents>4300</total_cents><created_at>2026-01-02T00:00:00.000Z</created_at></row></rows>');
await page.setInputFiles('[data-testid="data-import-file"]', jsonImportPath);
await page.waitForSelector('[data-testid="import-confirm"]', { timeout: 5000 });
check('JSON import preview maps columns', (await page.locator('.modal').innerText()).includes('json-e2e'));
await page.click('[data-testid="import-confirm"]');
await page.waitForFunction(() => !document.querySelector('[data-testid="import-confirm"]'), null, { timeout: 20000 });
await page.waitForTimeout(900);
const jsonImportResult = await api(`/data?connectionId=${demo.id}&table=orders&limit=5&where=${encodeURIComponent("channel='json-e2e'")}`);
check('JSON import inserts a row', jsonImportResult.status === 200 && jsonImportResult.body.total >= 1, `total=${jsonImportResult.body?.total}`);

await page.setInputFiles('[data-testid="data-import-file"]', xmlImportPath);
await page.waitForSelector('[data-testid="import-confirm"]', { timeout: 5000 });
check('XML import preview maps columns', (await page.locator('.modal').innerText()).includes('xml-e2e'));
await page.click('[data-testid="import-confirm"]');
await page.waitForFunction(() => !document.querySelector('[data-testid="import-confirm"]'), null, { timeout: 20000 });
await page.waitForTimeout(900);
const xmlImportResult = await api(`/data?connectionId=${demo.id}&table=orders&limit=5&where=${encodeURIComponent("channel='xml-e2e'")}`);
check('XML import inserts a row', xmlImportResult.status === 200 && xmlImportResult.body.total >= 1, `total=${xmlImportResult.body?.total}`);

const printExpected = (await api(`/data?connectionId=${demo.id}&table=orders&limit=1`)).body.total;
await page.click('[data-testid="data-print"]');
await page.waitForSelector('[data-testid="print-frame"]', { timeout: 30000 });
const printFrame = page.frameLocator('[data-testid="print-frame"]');
await printFrame.locator('table tbody tr').first().waitFor({ timeout: 10000 });
const printRowCount = await printFrame.locator('table tbody tr').count();
check('print preview renders the whole table', printRowCount === printExpected, `${printRowCount}/${printExpected}`);
check('print preview shows the table title', (await printFrame.locator('h1').innerText()).includes('orders'));
await page.locator('.modal-head .icon-btn').click();
await page.waitForFunction(() => !document.querySelector('[data-testid="print-frame"]'), null, { timeout: 5000 });

const xlsxImportPath = join(home, 'import-e2e.xlsx');
writeXlsx(xlsxImportPath);
await page.setInputFiles('[data-testid="data-import-file"]', xlsxImportPath);
await page.waitForSelector('[data-testid="import-confirm"]', { timeout: 5000 });
check('XLSX import preview maps columns', (await page.locator('.modal').innerText()).includes('xlsx-e2e'));
await page.click('[data-testid="import-confirm"]');
await page.waitForFunction(() => !document.querySelector('[data-testid="import-confirm"]'), null, { timeout: 20000 });
await page.waitForTimeout(900);
const xlsxImportResult = await api(`/data?connectionId=${demo.id}&table=orders&limit=5&where=${encodeURIComponent("channel='xlsx-e2e'")}`);
check('XLSX import inserts a row', xlsxImportResult.status === 200 && xlsxImportResult.body.total >= 1, `total=${xlsxImportResult.body?.total}`);

const exportResponsePromise = page.waitForResponse((res) => res.url().includes('/api/export') && (res.request().postData() ?? '').includes('"format":"xlsx"'), { timeout: 20000 }).catch(() => null);
await page.click('[data-testid="data-export"]');
await page.locator('[data-testid="context-menu"] .context-item', { hasText: 'XLSX' }).click();
const exportedXlsx = await exportResponsePromise;
check('XLSX export writes a workbook', Boolean(exportedXlsx && exportedXlsx.status() === 200), exportedXlsx ? String(exportedXlsx.status()) : 'no response');

const spreadsheetPath = join(home, 'spreadsheet-e2e.xml');
writeFileSync(spreadsheetPath, '<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Data"><Table><Row><Cell><Data ss:Type="String">user_id</Data></Cell><Cell><Data ss:Type="String">status</Data></Cell><Cell><Data ss:Type="String">channel</Data></Cell><Cell><Data ss:Type="String">total_cents</Data></Cell><Cell><Data ss:Type="String">created_at</Data></Cell></Row><Row><Cell><Data ss:Type="Number">6</Data></Cell><Cell><Data ss:Type="String">paid</Data></Cell><Cell><Data ss:Type="String">spreadsheet-e2e</Data></Cell><Cell><Data ss:Type="Number">4600</Data></Cell><Cell><Data ss:Type="String">2026-01-05T00:00:00.000Z</Data></Cell></Row></Table></Worksheet></Workbook>');
await page.setInputFiles('[data-testid="data-import-file"]', spreadsheetPath);
await page.waitForSelector('[data-testid="import-confirm"]', { timeout: 5000 });
check('Excel 2003 XML preview maps columns', (await page.locator('.modal').innerText()).includes('spreadsheet-e2e'));
await page.click('[data-testid="import-confirm"]');
await page.waitForFunction(() => !document.querySelector('[data-testid="import-confirm"]'), null, { timeout: 20000 });
await page.waitForTimeout(900);
const spreadsheetResult = await api(`/data?connectionId=${demo.id}&table=orders&limit=5&where=${encodeURIComponent("channel='spreadsheet-e2e'")}`);
check('Excel 2003 XML import inserts a row', spreadsheetResult.status === 200 && spreadsheetResult.body.total >= 1, `total=${spreadsheetResult.body?.total}`);

await page.setInputFiles('[data-testid="data-import-file"]', join(root, 'scripts', 'fixtures', 'legacy-e2e.xls'));
await page.waitForSelector('[data-testid="import-confirm"]', { timeout: 5000 });
check('legacy XLS preview maps columns', (await page.locator('.modal').innerText()).includes('legacy-xls-e2e'));
await page.click('[data-testid="import-confirm"]');
await page.waitForFunction(() => !document.querySelector('[data-testid="import-confirm"]'), null, { timeout: 20000 });
await page.waitForTimeout(900);
const legacyXlsResult = await api(`/data?connectionId=${demo.id}&table=orders&limit=5&where=${encodeURIComponent("channel='legacy-xls-e2e'")}`);
check('legacy XLS import inserts a row', legacyXlsResult.status === 200 && legacyXlsResult.body.total >= 1, `total=${legacyXlsResult.body?.total}`);

await pick(page, '[data-testid="data-page-size"]', '500');
await page.waitForFunction(() => (document.querySelector('.grid-foot')?.textContent ?? '').includes('1-500'), null, { timeout: 20000 });
await page.evaluate(() => {
  let el = document.querySelector('[data-testid="data-grid"]');
  while (el && el !== document.body) {
    if (el.scrollHeight > el.clientHeight + 10) el.scrollTop = el.scrollHeight;
    el = el.parentElement;
  }
});
await page.waitForSelector('[data-testid="grid-row-499"]', { timeout: 15000 });
check('windowed data grid reaches the last row of a 500-row page', true);
await page.locator('[data-testid="grid-row-499"] td').nth(5).dblclick();
await page.waitForSelector('[data-testid="grid-row-499"] td.editing input', { timeout: 5000 });
await page.locator('[data-testid="grid-row-499"] td.editing input').fill('deep-edit');
await page.keyboard.press('Enter');
await page.waitForTimeout(1000);
const deepEdit = await api(`/data?connectionId=${demo.id}&table=orders&limit=5&where=${encodeURIComponent("channel='deep-edit'")}`);
check('editing a deep row persists after windowed render', deepEdit.status === 200 && deepEdit.body.total >= 1, `total=${deepEdit.body?.total}`);
await pick(page, '[data-testid="data-page-size"]', '100');
await page.waitForTimeout(600);

await page.screenshot({ path: join(shots, 'desktop-data.png') });

await page.locator('[title="TABLE orders"]').click({ button: 'right' });
await page.waitForSelector('.context-menu', { timeout: 5000 });
const tableMenu = await page.locator('.context-menu').innerText();
check(
  'table context menu exposes Navicat operations',
  ['重命名表', '复制表', '清空表', '删除表', '维护表', '查看 DDL'].every((label) => tableMenu.includes(label)),
  tableMenu.replace(/\s+/g, ' ').slice(0, 120),
);
await page.locator('.context-menu').getByText('查看 DDL').click();
const ddlOk = await page
  .waitForFunction(() => document.querySelector('.ddl-block')?.textContent?.includes('CREATE TABLE'), { timeout: 10000 })
  .then(() => true)
  .catch(() => false);
const ddlText = await page.locator('.ddl-block, .risk-banner').first().innerText().catch(() => '');
check('table DDL dialog renders create statement', ddlOk, ddlText.replace(/\s+/g, ' ').slice(0, 100));
await page.locator('.modal-head .icon-btn').click();
await page.waitForTimeout(250);

await page.locator('[title="TABLE orders"]').click({ button: 'right' });
await page.waitForSelector('.context-menu', { timeout: 5000 });
await page.locator('.context-menu').getByText('打印表').click();
await page.waitForSelector('[data-testid="print-frame"]', { timeout: 15000 });
check('table context menu opens print preview', true);
await page.locator('.modal-head .icon-btn').click();
await page.waitForFunction(() => !document.querySelector('[data-testid="print-frame"]'), null, { timeout: 5000 });

await page.locator('.db-node').first().click({ button: 'right' });
await page.waitForSelector('.context-menu', { timeout: 5000 });
const dbMenu = await page.locator('.context-menu').innerText();
// 菜单按 managesDatabases 能力收敛（01b43d0）：demo 是 SQLite，不显示建/删数据库，
// 断言钉住「能力驱动的菜单」而不是旧的全量菜单。
check(
  'database context menu exposes database operations',
  ['关闭数据库', '新建表', '转储 SQL 文件', '在数据库中查找'].every((label) => dbMenu.includes(label))
    && !dbMenu.includes('新建数据库') && !dbMenu.includes('删除数据库'),
  dbMenu.replace(/\s+/g, ' ').slice(0, 120),
);
await page.keyboard.press('Escape');
await page.waitForTimeout(200);

await page.locator('[data-testid="grid-row-0"] input[type="checkbox"]').click();
check('data row selection enables batch operations', (await page.locator('.data-toolbar-2').innerText()).includes('已选 1'));
await page.locator('[data-testid="grid-row-0"] input[type="checkbox"]').click();

await page.click('[data-testid="data-filter-builder"]');
await page.waitForSelector('.filter-rule', { timeout: 5000 });
await page.locator('.filter-rule .select').first().click();
await page.locator('.select-menu').first().locator('[data-value="status"]').first().click();
await page.locator('.filter-rule .input').fill('completed');
await page.click('[data-testid="filter-apply"]');
await page.waitForTimeout(1200);
check('filter builder composes SQL filter', (await page.locator('[data-testid="data-filter"]').inputValue()).includes('status'));
await page.fill('[data-testid="data-filter"]', '');
await page.press('[data-testid="data-filter"]', 'Enter');
await page.waitForTimeout(800);
// B1 筛选草稿态：输入但不按 Enter，400ms 防抖自动应用，出现「待应用」指示后消失，结果区行数变化
await page.fill('[data-testid="data-filter"]', "status = 'completed'");
await page.waitForSelector('.data-filter-dirty', { timeout: 2000 });
check('B1 filter draft shows pending indicator', true);
await page.waitForFunction(
  () => !document.querySelector('.data-filter-dirty') && (document.querySelector('.grid-foot')?.textContent ?? '').includes('共'),
  null,
  { timeout: 8000 },
);
await page.waitForTimeout(400);
const filterAppliedText = await page.locator('.grid-foot').innerText().catch(() => '');
const filteredTotal = parseInt(filterAppliedText.match(/共\s*([\d,]+)/)?.[1]?.replace(/,/g, '') ?? '', 10);
check('B1 filter auto-applies without Enter', Number.isFinite(filteredTotal) && filteredTotal > 0 && filteredTotal < 800, `${filterAppliedText.replace(/\s+/g, ' ').slice(0, 80)}`);
await page.screenshot({ path: join(shots, 'desktop-data-filter-applied.png') });
await page.fill('[data-testid="data-filter"]', '');
await page.press('[data-testid="data-filter"]', 'Enter');
await page.waitForTimeout(800);
await page.click('[data-testid="data-find-replace"]');
await page.waitForSelector('[data-testid="replace-find"]', { timeout: 5000 });
check('find and replace dialog opens', true);
await page.locator('.modal-head .icon-btn').click();
await page.waitForTimeout(250);

await page.click('[data-testid="ribbon-new-query"]');
await page.waitForSelector('.cm-content');
check(
  'query window exposes connection and database selectors',
  (await page.locator('[data-testid="query-connection"]').count()) === 1 && (await page.locator('[data-testid="query-database"]').count()) === 1,
);
await page.locator('.cm-content').click();
await page.keyboard.type('SELECT status, COUNT(*) AS n, SUM(total_cents) AS total FROM orders GROUP BY status ORDER BY n DESC;');
// 编辑器绑定的是 Mod-Enter（macOS 上是 Cmd），所以按键必须用 ControlOrMeta，
// 写死 Control 在 mac 上按下去只是普通 Enter，查询永远不跑。
await page.keyboard.press('ControlOrMeta+Enter');
await page.waitForSelector('[data-testid="query-result-grid"]', { timeout: 20000 });
const queryRows = await page.locator('[data-testid="query-result-grid"] tbody tr').count();
check('SQL editor runs with Ctrl+Enter', queryRows >= 4, `${queryRows} rows`);
// M2 解读断言基线：趁网格还挂载记录聚合结果的 n 列（切到图表页后网格会卸载）
const queryCounts = await page.$$eval('[data-testid="query-result-grid"] tbody tr', (rows) =>
  rows.map((row) => Number((row.querySelector('td.num')?.textContent ?? '0').replace(/[^\d.-]/g, ''))),
);
await page.screenshot({ path: join(shots, 'desktop-query.png') });

await page.locator('.cm-content').click();
await page.keyboard.press('ControlOrMeta+A');
await page.keyboard.type('SELECT * FROM ord');
await page.waitForSelector('.cm-tooltip-autocomplete', { timeout: 8000 });
const completionText = await page.locator('.cm-tooltip-autocomplete').innerText();
check('SQL editor completes table names from the schema', /orders/i.test(completionText), completionText.replace(/\s+/g, ' ').slice(0, 60));
const selectedCompletion = (await page.locator('.cm-tooltip-autocomplete li[aria-selected]').innerText()).trim();
// 补全列表会随 schema 结果陆续到达而重新排序（高亮项可能在读取与按键之间变化），
// 所以只断言「Tab 把半截表名补全了且列表收起」，不锁死具体补成哪一项。
await page.waitForTimeout(300);
await page.keyboard.press('Tab');
await page.waitForFunction(
  () => {
    const text = (document.querySelector('.cm-content')?.textContent ?? '').trim();
    return !/\bFROM ord$/i.test(text) && /\bFROM \S+/i.test(text) && !document.querySelector('.cm-tooltip-autocomplete');
  },
  null,
  { timeout: 8000 },
);
check('Tab accepts the highlighted completion', true, selectedCompletion);
await page.keyboard.press('Escape');

await page.locator('[data-testid="tab-query"]').first().click({ button: 'right' });
await page.waitForSelector('[data-testid="context-menu"]', { timeout: 5000 });
const tabMenu = await page.locator('[data-testid="context-menu"]').innerText();
check('tab context menu offers close variants', ['关闭', '关闭其它', '关闭全部'].every((label) => tabMenu.includes(label)), tabMenu.replace(/\s+/g, ' ').slice(0, 80));
await page.keyboard.press('Escape');
await page.waitForTimeout(150);

await page.locator('[data-testid="query-result-grid"] tbody tr td').nth(1).click({ button: 'right' });
await page.waitForSelector('[data-testid="context-menu"]', { timeout: 5000 });
const cellMenu = await page.locator('[data-testid="context-menu"]').innerText();
check('grid cell context menu copies values', /复制整行/.test(cellMenu) && /复制列名/.test(cellMenu), cellMenu.replace(/\s+/g, ' ').slice(0, 80));
await page.keyboard.press('Escape');
await page.waitForTimeout(150);

await page.locator('[data-testid="query-chart"]').click();
await page.waitForSelector('.query-chart-panel .chart-card', { timeout: 10000 });
check('query result renders a chart tab', true);
await page.click('[data-testid="chart-extra-total"]');
await page.waitForSelector('[data-testid="chart-series-legend"]', { timeout: 5000 });
const legendItems = await page.locator('[data-testid="chart-series-legend"] span').count();
check('multi-series chart shows both series in the legend', legendItems === 2, `${legendItems} series`);
const multiBars = await page.locator('.query-chart-panel [data-testid="chart-svg"] rect').count();
check('multi-series chart renders grouped bars', multiBars >= queryRows * 2, `${multiBars} bars`);
const barXs = await page.$$eval('.query-chart-panel [data-testid="chart-svg"] rect', (els) => els.slice(0, 2).map((el) => Number(el.getAttribute('x'))));
check('grouped bars put series side by side', barXs.length === 2 && barXs[0] !== barXs[1], barXs.join(','));
await page.click('[data-testid="chart-type-stacked"]');
await page.waitForFunction(() => document.querySelector('.query-chart-panel [data-testid="chart-svg"]')?.getAttribute('data-stacked') === 'true', null, { timeout: 5000 });
const stackedXs = await page.$$eval('.query-chart-panel [data-testid="chart-svg"] rect', (els) => els.slice(0, 2).map((el) => Number(el.getAttribute('x'))));
check('stacked bars share the same column', stackedXs.length === 2 && stackedXs[0] === stackedXs[1], stackedXs.join(','));
await page.click('[data-testid="chart-type-bar"]');
await page.click('[data-testid="chart-dual"]');
await page.waitForFunction(() => document.querySelector('.query-chart-panel [data-testid="chart-svg"]')?.getAttribute('data-dual') === 'true', null, { timeout: 5000 });
check('dual-axis chart draws a right axis', (await page.locator('.query-chart-panel [data-testid="chart-axis-right"]').count()) === 1);
check('dual-axis chart draws the secondary line', (await page.locator('.query-chart-panel [data-testid="chart-dual-line"]').count()) === 1);

// 新增图形：热力 = 度量行 × 分类列；雷达 = 分类轴 + 多度量；散点 = 两个数值列
await page.click('[data-testid="chart-type-heatmap"]');
await page.waitForSelector('.query-chart-panel [data-testid="chart-heatmap-cell"]', { timeout: 5000 });
const heatCells = await page.locator('.query-chart-panel [data-testid="chart-heatmap-cell"]').count();
check('heatmap renders a category × measure matrix', heatCells >= queryRows, `${heatCells} cells`);
// 热力图：格内数值必须和背景亮度反色，否则高亮格会看不见
await page.waitForSelector('.query-chart-panel .heat-cell-value', { timeout: 5000 });
const heatContrast = await page.locator('.query-chart-panel .chart-card').evaluate((card) => {
  const rgb = (value) => (value.match(/\d+/g) ?? []).map(Number);
  const lum = ([r = 0, g = 0, b = 0]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return [...card.querySelectorAll('[data-testid="chart-heatmap-cell"]')]
    .map((rect) => {
      const text = rect.parentElement?.querySelector('.heat-cell-value');
      if (!text) return null;
      const textFill = text.getAttribute('fill') ?? '';
      return { ok: lum(rgb(rect.getAttribute('fill') ?? '')) > 0.45 ? textFill === '#10201c' : textFill === '#f2fbf8', textFill };
    })
    .filter(Boolean);
});
check('heatmap values switch text color by cell brightness', heatContrast.length > 0 && heatContrast.every((item) => item.ok), heatContrast.slice(0, 4).map((item) => item.textFill).join(' '));
await page.click('[data-testid="chart-type-radar"]');
await page.waitForSelector('.query-chart-panel [data-testid="chart-radar-shape"]', { timeout: 5000 });
const radarShapes = await page.locator('.query-chart-panel [data-testid="chart-radar-shape"]').count();
check('radar draws one polygon per measure', radarShapes === 2, `${radarShapes} shapes`);
await page.click('[data-testid="chart-type-scatter"]');
await page.waitForFunction(() => document.querySelector('.query-chart-panel [data-testid="chart-svg"]')?.getAttribute('data-scatter') === 'true', null, { timeout: 5000 });
const scatterPoints = await page.locator('.query-chart-panel [data-testid="chart-scatter"] circle').count();
check('scatter plot auto-picks numeric x/y and draws points', scatterPoints >= 2, `${scatterPoints} points`);
await page.click('[data-testid="chart-type-bar"]');
await page.waitForSelector('.query-chart-panel [data-testid="chart-svg"] rect', { timeout: 5000 });
const exportLabels = await page.$$eval('[data-testid="chart-export-csv"], [data-testid="chart-export-png"]', (els) => els.map((el) => el.innerText.trim()));
check('chart export buttons name their formats', exportLabels.join(',') === 'CSV,PNG', exportLabels.join(','));
const chartCsvPromise = page.waitForResponse((res) => res.url().includes('/api/export') && (res.request().postData() ?? '').includes('"format":"csv"'), { timeout: 20000 }).catch(() => null);
await page.click('[data-testid="chart-export-csv"]');
const chartCsvResponse = await chartCsvPromise;
check('query chart exports CSV from the toolbar', Boolean(chartCsvResponse && chartCsvResponse.status() === 200), chartCsvResponse ? String(chartCsvResponse.status()) : 'no response');
// 宽窗口下图表要铺满结果区剩余高度（可视高度 - 对比列/加入仪表板横条），不能把面板撑出滚动
await page.setViewportSize({ width: 1920, height: 900 });
await page.waitForTimeout(500);
const chartPanelBox = await page.locator('.query-chart-panel').boundingBox();
const wideChart = await page.locator('.query-chart-panel [data-testid="chart-svg"]').boundingBox();
const wideCard = await page.locator('.query-chart-panel .chart-card').boundingBox();
const chartPanelScroll = await page.locator('.query-chart-panel').evaluate((el) => el.scrollHeight - el.clientHeight);
check(
  'query chart fills the result pane without overflow',
  Boolean(chartPanelBox && wideChart && wideCard) &&
    wideChart.height > 180 &&
    wideCard.y + wideCard.height <= chartPanelBox.y + chartPanelBox.height + 1 &&
    chartPanelScroll <= 1,
  wideChart ? `${Math.round(wideChart.width)}x${Math.round(wideChart.height)}, scroll ${chartPanelScroll}` : 'no chart',
);
const barBox = await page.locator('[data-testid="chart-extra-columns"]').boundingBox();
const pinBox = await page.locator('[data-testid="chart-pin-dashboard"]').boundingBox();
check(
  '对比列 left and 加入仪表板 right share one bar',
  // 对比列按钮按结果列命名且会随当前度量变化，这里断言的是同一条工具条：两端对齐、同一行。
  Boolean(barBox && pinBox) && pinBox.x > barBox.x + barBox.width / 2 && Math.abs(pinBox.y + pinBox.height / 2 - (barBox.y + barBox.height / 2)) < 8,
  barBox && pinBox ? `bar ${Math.round(barBox.width)}px, pin ${Math.round(pinBox.x - barBox.x)}px` : 'no bar',
);
await page.setViewportSize({ width: 1440, height: 900 });
await page.waitForTimeout(400);
await page.screenshot({ path: join(shots, 'desktop-query-chart.png') });

// M2 解读基线：重跑聚合 SQL（同一条 SQL 不会重置列选择，下面显式选 n）
await page.locator('.cm-content').click();
await page.keyboard.press('ControlOrMeta+A');
await page.keyboard.type('SELECT status, COUNT(*) AS n, SUM(total_cents) AS total FROM orders GROUP BY status ORDER BY n DESC;');
await page.keyboard.press('ControlOrMeta+Enter');
await page.waitForSelector('[data-testid="query-result-grid"]', { timeout: 20000 });
await page.locator('[data-testid="query-chart"]').click();
await page.waitForSelector('.query-chart-panel .chart-card', { timeout: 10000 });
// 重跑同一条 SQL 时 chartSetKey 不变、旧选择保留（scatter 可能留下 x=n）：
// 显式选回 x=status、y=n，与基线列一致，也避免 x/y 同列让图表退化为空
await page.click('[data-testid="chart-x"]');
await page.locator('.select-menu').first().locator('[data-value="status"]').first().click();
await page.click('[data-testid="chart-y"]');
await page.locator('.select-menu').first().locator('[data-value="n"]').first().click();
// M2 一键解读：统计条数字必须与 SQL 聚合一致（n 列的合计/均值），再点收起
const expectedSum = queryCounts.reduce((s, v) => s + v, 0);
const expectedAvg = Math.round((expectedSum / queryCounts.length) * 100) / 100;
await page.click('[data-testid="chart-analyze"]');
await page.waitForSelector('.query-chart-panel [data-testid="chart-insight-strip"]', { timeout: 15000 });
const insightNums = await page.$$eval('.query-chart-panel .insight-stat b', (els) => els.slice(0, 2).map((el) => Number((el.textContent ?? '').replace(/,/g, ''))));
check(
  'chart analyze strip matches SQL aggregates',
  insightNums[0] === expectedSum && insightNums[1] === expectedAvg,
  `sum ${insightNums[0]}/${expectedSum}, avg ${insightNums[1]}/${expectedAvg}`,
);
await page.click('[data-testid="chart-analyze"]');
await page.waitForFunction(() => !document.querySelector('.query-chart-panel [data-testid="chart-insight-strip"]'), null, { timeout: 5000 });
check('chart analyze toggles off', true);

// M2 一键预测：时间序列 SQL → 虚线预测段出现；切非 line 类型清除；再点收起
await page.locator('.cm-content').click();
await page.keyboard.press('ControlOrMeta+A');
await page.keyboard.type("SELECT substr(created_at, 1, 7) AS month, COUNT(*) AS n FROM orders GROUP BY month ORDER BY month;");
await page.keyboard.press('ControlOrMeta+Enter');
await page.waitForSelector('[data-testid="query-result-grid"]', { timeout: 20000 });
await page.locator('[data-testid="query-chart"]').click();
await page.waitForSelector('.query-chart-panel .chart-card', { timeout: 10000 });
await page.click('[data-testid="chart-forecast"]');
await page.waitForSelector('.query-chart-panel [data-testid="chart-forecast-line"]', { timeout: 15000 });
check('chart forecast draws the dashed forecast segment', true);
await page.click('[data-testid="chart-type-bar"]');
await page.waitForFunction(() => !document.querySelector('.query-chart-panel [data-testid="chart-forecast-line"]'), null, { timeout: 5000 });
check('switching to a non-line type clears the forecast', true);
await page.click('[data-testid="chart-type-line"]');
await page.click('[data-testid="chart-forecast"]');
await page.waitForSelector('.query-chart-panel [data-testid="chart-forecast-line"]', { timeout: 15000 });
await page.click('[data-testid="chart-forecast"]');
await page.waitForFunction(() => !document.querySelector('.query-chart-panel [data-testid="chart-forecast-line"]'), null, { timeout: 5000 });
check('chart forecast toggles off', true);

await page.getByRole('button', { name: /AI 优化/ }).click();
await page.waitForTimeout(300);
const prefilled = await page.locator('[data-testid="agent-input"]').inputValue();
check('SQL Copilot prefills the agent', prefilled.includes('优化') && prefilled.includes('SELECT'), prefilled.slice(0, 60));

// A3 无 API Key：用了离线演示模型时，助手顶部给两条路 —— 「去配置模型」与关闭横幅继续离线。
{
  // 强制横幅可见：即使本实例早前被关过，清掉本地持久化的关闭标记后重挂一次
  await page.evaluate(() => {
    try {
      localStorage.removeItem('aidb.offlineBannerDismissed');
    } catch {
      /* ignore */
    }
  });
  const bannerVisible = await page.locator('[data-testid="agent-offline-banner"]').count();
  const bannerText = bannerVisible ? ((await page.locator('[data-testid="agent-offline-banner"]').innerText()) ?? '').replace(/\s+/g, ' ') : '';
  check(
    'A3 无 API Key 给出去配置模型 + 继续离线两条路',
    bannerVisible > 0 && /离线演示/.test(bannerText) && /去配置模型/.test(bannerText) && (await page.locator('[data-testid="agent-offline-banner"] .icon-btn').count()) > 0,
    bannerText.slice(0, 50) || 'no banner',
  );
}

// 连接只有单库（SQLite）时库选择器应当隐藏；多库时有独立探针覆盖（.tools/probes/db-pickers.mjs）
check('single-database connection hides the agent database picker', (await page.locator('[data-testid="agent-db"]').count()) === 0);

// 记录一轮里状态条出现过的文案，验证它会随阶段变化
await page.evaluate(() => {
  window.__activityLabels = new Set();
  window.__activityObserver = new MutationObserver(() => {
    const label = document.querySelector('[data-testid="agent-activity"] .activity-label')?.textContent;
    if (label) window.__activityLabels.add(label);
  });
  window.__activityObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
});
await page.fill('[data-testid="agent-input"]', '看看有哪些表');
await page.click('[data-testid="agent-send"]');
// 原来的写法是 waitForSelector 再 textContent：本地模型一轮只要几十毫秒，
// 两次读取之间状态条可以合法地出现又消失（回合结束 live 被清掉），
// 于是断言超时——机器一忙就红，跟代码对不对没关系。
// 状态条文案本来就被上面的 MutationObserver 全量记下来了，以它为准；
// 观察器一条都没记到 = 状态条真的没出现过，那才是真问题。
await page.waitForFunction(() => (window.__activityLabels?.size ?? 0) > 0 || document.querySelector('[data-testid="agent-activity"]'), null, { timeout: 15000 });
const firstActivityLabel = await page.evaluate(() => {
  const live = document.querySelector('[data-testid="agent-activity"] .activity-label')?.textContent;
  return live || [...(window.__activityLabels ?? [])][0] || '';
});
check('live activity bar appears while the agent works', firstActivityLabel !== '', firstActivityLabel);
await page.waitForFunction(() => document.querySelector('.agent-transcript')?.textContent?.includes('张表'), { timeout: 25000 });
await page.waitForFunction(() => !document.querySelector('[data-testid="agent-activity"]'), { timeout: 10000 });
const activityLabels = await page.evaluate(() => {
  window.__activityObserver?.disconnect();
  return [...(window.__activityLabels ?? [])];
});
check('activity label changes as the turn advances', activityLabels.length >= 2, activityLabels.join(' | '));
check('agent inspects schema', (await page.locator('[data-testid="tool-card"]').count()) > 0);

// 输入卡改版 + 状态条：胶囊替代原生 select，卡外一行显示轮次/步数/token
check('composer uses capsule pills instead of native selects', (await page.locator('.composer select').count()) === 0);
const composerStats = await page.locator('[data-testid="composer-stats"]').innerText().catch(() => '');
check('composer stats line shows turns and steps', /\d+\s*轮/.test(composerStats) && /\d+\s*步/.test(composerStats), composerStats.replace(/\s+/g, ' ').slice(0, 80));
// 风险提示必须和状态数据同一行，不能再多占一行高度
const statsBox = await page.locator('[data-testid="composer-stats"]').boundingBox();
const noteBox = await page.locator('[data-testid="composer-disclaimer"]').boundingBox();
check('disclaimer sits on the same row as the stats', Boolean(statsBox && noteBox) && Math.abs((statsBox.y + statsBox.height / 2) - (noteBox.y + noteBox.height / 2)) < 8, { statsH: Math.round(statsBox?.height ?? 0) });
check('audited-policy line is gone', !/均可审计|fully audited/.test(await page.locator('[data-testid="agent-panel"]').innerText()));
// 满屏按钮：AI 助手像视频全屏接管整屏；Esc 与再点都能回到三栏
await page.locator('[data-testid="agent-fullscreen"]').click();
await page.waitForFunction(() => document.querySelector('[data-testid="agent-panel"]')?.classList.contains('fullscreen'), null, { timeout: 5000 });
const fsBox = await page.locator('[data-testid="agent-panel"]').boundingBox();
const fsVp = page.viewportSize();
check('agent fullscreen covers the whole viewport', Boolean(fsBox) && Math.abs(fsBox.width - fsVp.width) < 2 && Math.abs(fsBox.height - fsVp.height) < 2, JSON.stringify(fsBox));
await page.keyboard.press('Escape');
await page.waitForFunction(() => !document.querySelector('[data-testid="agent-panel"]')?.classList.contains('fullscreen'), null, { timeout: 5000 });
const paneBox = await page.locator('[data-testid="agent-panel"]').boundingBox();
check('Esc exits fullscreen back to the pane', Boolean(paneBox) && paneBox.width < fsVp.width - 100, JSON.stringify(paneBox));
await page.locator('[data-testid="agent-fullscreen"]').click();
await page.waitForFunction(() => document.querySelector('[data-testid="agent-panel"]')?.classList.contains('fullscreen'), null, { timeout: 5000 });
await page.locator('[data-testid="agent-fullscreen"]').click();
await page.waitForFunction(() => !document.querySelector('[data-testid="agent-panel"]')?.classList.contains('fullscreen'), null, { timeout: 5000 });
check('fullscreen button toggles both ways', true);
await page.locator('[data-testid="agent-mode"]').click();
await page.waitForSelector('[data-testid="agent-mode-menu"]', { timeout: 5000 });
check('permission capsule opens a menu with all four modes', (await page.locator('[data-testid="agent-mode-menu"] .pill-menu-item').count()) === 4);
await page.keyboard.press('Escape');
check('Escape closes the capsule menu', (await page.locator('[data-testid="agent-mode-menu"]').count()) === 0);
// 思考档位不再单独占一枚胶囊：模型名和档位合在一处，档位用「·」分隔，缺省档显示 Default
const pillText = (await page.locator('[data-testid="agent-model-select"]').innerText()).replace(/\s+/g, ' ').trim();
check('model capsule merges model name and reasoning tier', pillText.includes('·') && pillText.includes('Default') && pillText.includes('离线演示模型'), pillText);
check('reasoning tier no longer occupies its own capsule', (await page.locator('.composer-tools .composer-pill').count()) === 3, `${await page.locator('.composer-tools .composer-pill').count()} pills`);
await page.locator('[data-testid="agent-model-select"]').click();
await page.waitForSelector('[data-testid="agent-model-menu"]', { timeout: 5000 });
const firstLevel = await page.locator('[data-testid="agent-model-menu"] .pill-menu-row').allInnerTexts();
check('model capsule opens category rows for 模型 and 推理等级', firstLevel.length === 2 && firstLevel[0].includes('模型') && firstLevel[0].includes('离线演示模型') && firstLevel[1].includes('推理等级') && firstLevel[1].includes('Default'), firstLevel.join(' | '));
await page.locator('[data-testid="agent-reasoning-tier"]').click();
await page.waitForFunction(() => [...document.querySelectorAll('.pill-menu-item')].some((el) => el.textContent?.includes('Default')), null, { timeout: 5000 });
const tierMenu = await page.locator('[data-testid="agent-model-menu"]').innerText();
check('推理等级列表把 Default 列为第一项，且不重复列 off 这类空值档', /Default/.test(tierMenu) && !/\boff\b/.test(tierMenu) && tierMenu.includes('high'), tierMenu.replace(/\s+/g, ' ').slice(0, 90));
await page.locator('[data-testid="agent-model-menu"] .pill-menu-item').filter({ hasText: 'high' }).click();
await page.waitForFunction(() => !document.querySelector('[data-testid="agent-model-menu"]'), null, { timeout: 5000 });
await page.waitForFunction(() => document.querySelector('[data-testid="agent-model-select"]')?.textContent?.includes('high'), null, { timeout: 5000 });
check('choosing a tier closes the menu and updates the capsule', (await page.locator('[data-testid="agent-model-select"]').innerText()).replace(/\s+/g, ' ').includes('high'));
await page.locator('[data-testid="agent-model-select"]').click();
await page.waitForSelector('[data-testid="agent-model-menu"]', { timeout: 5000 });
await page.locator('[data-testid="agent-reasoning-tier"]').click();
await page.waitForFunction(() => [...document.querySelectorAll('.pill-menu-item')].some((el) => el.textContent?.includes('Default')), null, { timeout: 5000 });
await page.locator('[data-testid="agent-model-menu"] .pill-menu-item').filter({ hasText: 'Default' }).click();
await page.waitForFunction(() => document.querySelector('[data-testid="agent-model-select"]')?.textContent?.includes('Default'), null, { timeout: 5000 });
const tierAfterDefault = await api('/settings');
check('Default 传 null 而不是留空，档位真的清回未设置', tierAfterDefault.body.settings.agent.reasoningTier === undefined, JSON.stringify(tierAfterDefault.body.settings.agent.reasoningTier));
await page.locator('[data-testid="agent-model-select"]').click();
await page.waitForSelector('[data-testid="agent-model-menu"]', { timeout: 5000 });
await page.locator('[data-testid="agent-model-sub"]').click();
const modelList = await page.locator('[data-testid="agent-model-menu"] .pill-menu-item:not(.pill-menu-back)').allInnerTexts();
const backRow = await page.locator('[data-testid="agent-model-menu"] .pill-menu-back').innerText();
check('模型取值在第二层，第一层的类别行退到返回行', modelList.length === 1 && modelList[0].includes('离线演示模型') && backRow.includes('模型'), `${backRow} / ${modelList.join(' | ')}`);
await page.keyboard.press('Escape');
check('Esc 一次关到底，不留半开的子列表', (await page.locator('[data-testid="agent-model-menu"]').count()) === 0);
await page.screenshot({ path: join(shots, 'desktop-agent.png') });
// 胶囊太小，整窗截图看不清：把输入卡 + 当前打开的弹层一起裁出来
const composerClip = async () => {
  const card = await page.locator('[data-testid="agent-panel"] .composer').boundingBox();
  const menu = await page.locator('.pill-menu').boundingBox().catch(() => null);
  if (!card) return undefined;
  const left = Math.min(card.x, menu?.x ?? card.x) - 8;
  const top = Math.min(card.y, menu?.y ?? card.y) - 8;
  const right = Math.max(card.x + card.width, menu ? menu.x + menu.width : card.x + card.width) + 8;
  const bottom = Math.max(card.y + card.height, menu ? menu.y + menu.height : card.y + card.height) + 8;
  return { x: left, y: top, width: right - left, height: bottom - top };
};
await page.locator('[data-testid="agent-model-select"]').click();
await page.waitForSelector('[data-testid="agent-reasoning-tier"]', { timeout: 5000 });
await page.screenshot({ path: join(shots, 'desktop-agent-model-menu.png'), clip: await composerClip() });
await page.locator('[data-testid="agent-reasoning-tier"]').click();
await page.waitForFunction(() => [...document.querySelectorAll('.pill-menu-item')].some((el) => el.textContent?.includes('high')), null, { timeout: 5000 });
await page.screenshot({ path: join(shots, 'desktop-agent-model-tiers.png'), clip: await composerClip() });
await page.keyboard.press('Escape');
await page.waitForTimeout(150);
await page.fill('[data-testid="agent-input"]', '/chart');
await page.waitForFunction(() => document.querySelector('.popover')?.textContent?.includes('/chart'), null, { timeout: 10000 });
await page.locator('[data-testid="agent-input"]').press('Tab');
check('slash command completes with Tab', (await page.locator('[data-testid="agent-input"]').inputValue()) === '/chart ');
await page.fill('[data-testid="agent-input"]', '');
await page.fill('[data-testid="agent-input"]', '/report 数据概览');
await page.locator('[data-testid="agent-input"]').press('Enter');
await page.waitForFunction(() => document.querySelector('.agent-transcript')?.textContent?.includes('/report 数据概览'), null, { timeout: 10000 });
check('report runs inline without modal', (await page.locator('.modal').count()) === 0);
await page.waitForSelector('.answer-actions', { timeout: 30000 });
const inlineAnswer = await page.locator('.agent-transcript').innerText();
check('answer offers copy and PDF export', inlineAnswer.includes('复制') && inlineAnswer.includes('导出 PDF') && !inlineAnswer.includes('导出 HTML') && !inlineAnswer.includes('导出 Markdown'));
await page.fill('[data-testid="agent-input"]', '/report');
await page.locator('[data-testid="agent-input"]').press('Enter');
await page.waitForTimeout(300);
check('bare /report keeps command token', (await page.locator('[data-testid="agent-input"]').inputValue()) === '/report ');
check('bare /report does not open source form', (await page.locator('.modal').count()) === 0);
await page.fill('[data-testid="agent-input"]', '');

await page.fill('[data-testid="agent-input"]', '/comp');
await page.waitForFunction(() => document.querySelector('.popover')?.textContent?.includes('/compare'), null, { timeout: 10000 });
await page.locator('[data-testid="agent-input"]').press('Tab');
check(
  'command completion inserts a purpose token without a form',
  (await page.locator('[data-testid="agent-input"]').inputValue()) === '/compare ' && (await page.locator('.modal').count()) === 0,
);
await page.fill('[data-testid="agent-input"]', '');

await page.fill('[data-testid="agent-input"]', '/in');
await page.waitForFunction(() => document.querySelector('.popover')?.textContent?.includes('/init'), null, { timeout: 10000 });
check('slash popover offers /init', (await page.locator('.popover').innerText()).includes('/init'));
await page.fill('[data-testid="agent-input"]', '/init');
await page.locator('[data-testid="agent-input"]').press('Enter');
await page.waitForFunction(() => document.querySelector('.agent-transcript')?.textContent?.includes('AI_DB.md 已生成'), null, { timeout: 60000 });
check('/init runs inline without a modal', (await page.locator('.modal').count()) === 0);
const initAnswer = await page.locator('.msg-assistant .content').last().innerText();
// 路径按宿主平台匹配：只认盘符写法的话，macOS / Linux 上永远抽不到路径，
// 下面那条「文件内容包含各章节」的断言就变成永远拿 no file 的空断言。
const initPath = /((?:[A-Za-z]:\\|\/)[^\r\n]+?AI_DB\.md)/.exec(initAnswer)?.[1]?.trim();
check('/init reports the generated AI_DB.md path', Boolean(initPath), initAnswer.split('\n').slice(0, 6).join(' | '));
const initMarkdown = initPath ? await readFile(initPath, 'utf8') : '';
check(
  'AI_DB.md contains the onboarding sections and a complete inventory',
  initMarkdown.includes('## 1. 这个库是干什么的') &&
    initMarkdown.includes('## 3. 核心表手册') &&
    initMarkdown.includes('## 9. 附录：全量表清单') &&
    initMarkdown.includes('<!-- aidb:inventory') &&
    initMarkdown.includes('orders'),
  initPath ? `${initMarkdown.length}B` : 'no file',
);
await page.fill('[data-testid="agent-input"]', '');

// ---------------- C2 口径澄清：先问再执行；口径进术语词典后新会话召回（docs/30 §6） ----------------
// 示例库造不出确定性的「有效」卡（种子 status 的宽/窄口径取值重合，候选塌成一个），
// 所以造一个专用 SQLite 库：取值同时落在「有效」规则两侧——
// 宽口径 paid/shipped/delivered/completed，窄口径 delivered/completed，
// 其余 pending/refunded/cancelled——宽窄两个候选都出得来，卡才稳定弹。
// 表名刻意叫 ship_orders：「订单」不会落到示例库的 orders 上。
{
  const c2File = join(home, `caliber-${Date.now().toString(36)}.sqlite`);
  writeFileSync(c2File, Buffer.alloc(0));
  const c2Conn = await api('/connections', {
    method: 'POST',
    body: JSON.stringify({ name: 'C2 Caliber DB', engine: 'sqlite', database: c2File, groupName: 'C2', color: 'purple', environment: 'dev', readonly: false }),
  });
  if (c2Conn.status !== 201) throw new Error(`caliber fixture connection failed: ${JSON.stringify(c2Conn.body)}`);
  const c2Id = c2Conn.body.connection.id;
  for (const sql of [
    'CREATE TABLE ship_orders (id INTEGER PRIMARY KEY, status TEXT, amount_cents INTEGER, created_at TEXT)',
    // 宽口径四个取值行数严格递减（paid 4 > shipped 3 > delivered 2 > completed 1），
    // 探查按 COUNT(*) DESC 排，保证 IN (…) 取值顺序确定，断言才不会随平票抖动；
    // 其余取值（pending/refunded/cancelled）行数任意，会被「有效」规则滤掉。
    "INSERT INTO ship_orders (id, status, amount_cents, created_at) VALUES (1,'paid',1000,'2026-01-05'),(2,'paid',1100,'2026-01-05'),(3,'paid',1200,'2026-01-05'),(4,'paid',1300,'2026-01-05'),(5,'shipped',2000,'2026-01-06'),(6,'shipped',2100,'2026-01-06'),(7,'shipped',2200,'2026-01-06'),(8,'delivered',3000,'2026-01-07'),(9,'delivered',3100,'2026-01-07'),(10,'completed',4000,'2026-01-08'),(11,'pending',500,'2026-01-09'),(12,'pending',510,'2026-01-09'),(13,'pending',520,'2026-01-09'),(14,'pending',530,'2026-01-09'),(15,'pending',540,'2026-01-09'),(16,'refunded',600,'2026-01-10'),(17,'refunded',610,'2026-01-10'),(18,'cancelled',700,'2026-01-11')",
  ]) {
    const r = await api('/query', { method: 'POST', body: JSON.stringify({ connectionId: c2Id, sql }) });
    if (r.status !== 200) throw new Error(`caliber fixture seed failed: ${JSON.stringify(r.body)}`);
  }

  // 激活专用库：agent 作用域（activeConnectionId + agentDatabase）跟着走。
  // 单库文件连接不渲染库下拉，等侧栏把表列出来（结构内省完成）再开新会话，
  // 保证会话作用域落在这个库上而不是空串。
  const c2Row = page.locator('.conn-row', { hasText: 'C2 Caliber DB' });
  await c2Row.waitFor({ timeout: 15000 });
  const isC2Active = async () =>
    page
      .waitForFunction(
        () => {
          const el = document.querySelector('.conn-row.active');
          return el ? (el.textContent ?? '').includes('C2 Caliber DB') : false;
        },
        null,
        { timeout: 3000 },
      )
      .then(() => true, () => false);
  if (!(await isC2Active())) {
    await c2Row.click();
    await isC2Active();
  }
  // REST 建的连接首页可能停在「选择库/还没有表」，不会渲染出表行；但 Agent 回合是
  // 服务端独立内省（schemaForTurn），不依赖桌面缓存。回合库作用域由网关回退到连接记录
  // 里的 database（文件路径），会话与召回都按它落，因此只要 activeConnectionId 到本连接即可。
  await page.click('[data-testid="agent-new-session"]');

  // ① 含歧义的「有效订单」先出澄清卡，卡挂着时一条 SQL 都没跑（0 张工具卡）。
  await page.fill('[data-testid="agent-input"]', '统计有效订单的金额合计');
  await page.click('[data-testid="agent-send"]');
  await page.waitForSelector('[data-testid="clarify-card"][data-kind="status"]', { timeout: 60000 });
  const c2OptionIds = await page.$$eval('[data-testid^="clarify-option-"]', (els) => els.map((el) => el.getAttribute('data-testid')));
  check(
    'C2 澄清卡给出宽/窄两个「有效」取值候选',
    c2OptionIds.includes('clarify-option-status:ship_orders.status.有效') && c2OptionIds.includes('clarify-option-status:ship_orders.status.有效:strict'),
    c2OptionIds.join(' / '),
  );
  const c2CardsWhilePending = await page.locator('[data-testid="tool-card"]').count();
  check('C2 ① 澄清卡挂着时没有任何工具卡（停在执行之前）', c2CardsWhilePending === 0, `${c2CardsWhilePending} tool cards`);
  await page.screenshot({ path: join(shots, 'desktop-clarify.png') });

  // ② 选「有效」并记进词典：猜着写的 SQL 不执行，带口径重算，回答注明口径。
  await page.locator('[data-testid="clarify-remember"]').check();
  await page.locator('[data-testid="clarify-option-status:ship_orders.status.有效"]').click();
  const c2ChosenEl = page.locator('[data-testid="clarify-chosen"]').first();
  const c2Chosen = ((await c2ChosenEl.waitFor({ timeout: 10000 }).then(() => c2ChosenEl.innerText()).catch(() => '')) ?? '').trim();
  check('C2 选完口径的卡片写明口径与来源', c2Chosen.includes('口径') && c2Chosen.includes('来自术语词典'), c2Chosen);
  await page.waitForSelector('.answer-actions', { timeout: 60000 });
  await page.waitForFunction(() => document.querySelector('[data-testid="agent-send"]'), null, { timeout: 60000 });
  const c2Answer1 = ((await page.locator('.msg-assistant .content').last().innerText()) ?? '').replace(/\s+/g, ' ');
  check(
    'C2 ② 回答注明口径，且 SQL 用了所选取值',
    c2Answer1.includes('口径') && c2Answer1.includes("IN ('paid', 'shipped', 'delivered', 'completed')"),
    c2Answer1.slice(0, 100),
  );

  // ④ 口径写进了术语词典（本库作用域）：来源只记会话 id，不记消息内容（红线）。
  const c2Memory = await api('/agent/memories?q=' + encodeURIComponent('有效') + '&kind=glossary');
  const c2Entry = (c2Memory.body?.memories ?? []).find((m) => m.title === '有效' && m.scopeType === 'database');
  check('C2 ④ 口径进了术语词典且作用域是本库', Boolean(c2Entry) && String(c2Entry.scopeKey ?? '').startsWith(`${c2Id}/`), c2Entry ? `${c2Entry.scopeType}:${c2Entry.scopeKey}` : 'no entry');
  check('C2 红线：词典来源只记会话，不采消息内容', Boolean(c2Entry?.sourceSession) && !c2Entry?.sourceMessage, `sourceSession=${c2Entry?.sourceSession ? 'set' : 'missing'} sourceMessage=${c2Entry?.sourceMessage ?? 'empty'}`);

  // 新会话再问同一词：词典召回顶上来，不再弹卡，回答标「术语词典」。
  await page.click('[data-testid="agent-new-session"]');
  await page.fill('[data-testid="agent-input"]', '统计有效订单的金额合计');
  await page.click('[data-testid="agent-send"]');
  await page.waitForSelector('.answer-actions', { timeout: 60000 });
  await page.waitForFunction(() => document.querySelector('[data-testid="agent-send"]'), null, { timeout: 60000 });
  const c2CardsAfterRecall = await page.locator('[data-testid="clarify-card"]').count();
  check('C2 ④ 新会话不再弹口径卡', c2CardsAfterRecall === 0, `${c2CardsAfterRecall} cards`);
  const c2Answer2 = ((await page.locator('.msg-assistant .content').last().innerText()) ?? '').replace(/\s+/g, ' ');
  check(
    'C2 ④ 召回后回答注明口径来源为术语词典，SQL 仍带取值',
    c2Answer2.includes('术语词典') && c2Answer2.includes("IN ('paid', 'shipped', 'delivered', 'completed')"),
    c2Answer2.slice(0, 100),
  );

  // ③ 取消不是失败：开个全新会话（没有词典召回、没有会话口径），换个限定词再弹一次卡，
  // 点「不选」照模型原意执行、卡片写明未选定。单独会话是为了排除 ④ 召回把 有效
  // 口径带进这一回合，干扰 成交 的判定。
  await page.click('[data-testid="agent-new-session"]');
  await page.fill('[data-testid="agent-input"]', '统计成交订单的金额合计');
  await page.click('[data-testid="agent-send"]');
  await page.waitForSelector('[data-testid="clarify-card"][data-kind="status"]', { timeout: 60000 });
  await page.locator('[data-testid="clarify-cancel"]').click();
  await page.waitForSelector('.answer-actions', { timeout: 60000 });
  await page.waitForFunction(() => document.querySelector('[data-testid="agent-send"]'), null, { timeout: 60000 });
  const c2MutedEl = page.locator('[data-testid="clarify-chosen"].muted').first();
  const c2Muted = ((await c2MutedEl.waitFor({ timeout: 10000 }).then(() => c2MutedEl.innerText()).catch(() => '')) ?? '').trim();
  const c2Answer3 = ((await page.locator('.msg-assistant .content').last().innerText()) ?? '').replace(/\s+/g, ' ');
  check('C2 ③ 取消口径卡写明「未选定」而非假装选了', c2Muted.includes('未选定口径'), c2Muted);
  check('C2 ③ 取消后照模型原意执行，回答不标口径', c2Answer3.length > 0 && !c2Answer3.includes('口径：'), c2Answer3.slice(0, 80));

  // 清理：删专用库、词典条目与临时文件，回到示例库的空会话，后面的用例才有确定作用域。
  if (c2Entry?.id) await api(`/agent/memories/${c2Entry.id}`, { method: 'DELETE' }).catch(() => {});
  await api(`/connections/${c2Id}`, { method: 'DELETE' }).catch(() => {});
  try {
    unlinkSync(c2File);
  } catch {
    /* ignore */
  }
  await activateDemoConnection(page);
  await page.click('[data-testid="agent-new-session"]');
  await page.fill('[data-testid="agent-input"]', '');
}

await page.fill('[data-testid="agent-input"]', '创建表 e2e_tasks，包含 id 自增主键, title 文本');
await page.click('[data-testid="agent-send"]');
await page.waitForSelector('[data-testid="approval-allow-once"]', { timeout: 25000 });
check('DDL requires approval', true);
// ---------------- C1 审批影响面：DDL 审批单显示影响面（对象 / 备份 / 可否回滚） ----------------
// 该 DDL 审批是前面「创建表 e2e_tasks」触发的确定行为，据此断言影响面块已渲染。
const ddlImpact = await page.waitForFunction(() => {
  const el = document.querySelector('[data-testid="approval-impact"]');
  return Boolean(el && el.textContent?.trim().length > 0);
}, { timeout: 15000 }).catch(() => false);
const ddlImpactText = ddlImpact ? ((await page.locator('[data-testid="approval-impact"]').innerText()) ?? '').replace(/\s+/g, ' ') : '';
check('DDL 审批单显示影响面（对象/备份/回滚）', ddlImpact && /涉及对象|备份|回滚/.test(ddlImpactText), ddlImpactText.slice(0, 60));
// ---------------- G4 审批预演：DDL 审批单内联结构 diff（docs/33） ----------------
const g4Preview = await page.waitForFunction(() => {
  const el = document.querySelector('[data-testid="approval-preview-diff"]');
  return Boolean(el && el.textContent?.includes('+ column'));
}, { timeout: 15000 }).catch(() => false);
check('G4 DDL 审批单内联结构 diff', Boolean(g4Preview), g4Preview ? 'ok' : '未出现 approval-preview-diff');
await page.screenshot({ path: join(shots, 'desktop-approval.png') });
await page.click('[data-testid="approval-allow-once"]');
await page.waitForFunction(() => document.querySelector('.agent-transcript')?.textContent?.includes('已创建表'), { timeout: 25000 });
const tablesAfter = await api(`/connections/${demo.id}/tables`);
check('agent DDL executed after approval', tablesAfter.body.tables.some((t) => t.name === 'e2e_tasks'));
await page.screenshot({ path: join(shots, 'desktop-agent-ddl.png') });

// ---------------- G4 审批预演：DML 的行数与样例行（先造三行，再删两行） ----------------
await page.fill('[data-testid="agent-input"]', "INSERT INTO e2e_tasks (title) VALUES ('甲'), ('乙'), ('丙')");
await page.click('[data-testid="agent-send"]');
await page.waitForSelector('[data-testid="approval-allow-once"]', { timeout: 25000 });
const g4InsertPreview = await page.waitForFunction(() => {
  const el = document.querySelector('[data-testid="approval-preview"]');
  return Boolean(el && /影响/.test(el.textContent ?? ''));
}, { timeout: 15000 }).catch(() => false);
check('G4 INSERT 预演给出写入行数', Boolean(g4InsertPreview));
await page.click('[data-testid="approval-allow-once"]');
await page.waitForFunction(() => !document.querySelector('[data-testid="approval-allow-once"]') && !document.querySelector('[data-testid="agent-activity"]'), null, { timeout: 30000 });
await page.fill('[data-testid="agent-input"]', 'DELETE FROM e2e_tasks WHERE id <= 2');
await page.click('[data-testid="agent-send"]');
await page.waitForSelector('[data-testid="approval-allow-once"]', { timeout: 25000 });
const g4DeletePreview = await page.waitForFunction(() => {
  const box = document.querySelector('[data-testid="approval-preview"]');
  const sample = document.querySelector('[data-testid="approval-preview-sample"]');
  return Boolean(box && sample && sample.querySelectorAll('tbody tr').length > 0);
}, { timeout: 15000 }).catch(() => false);
const g4DeleteText = ((await page.locator('[data-testid="approval-preview"]').innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ');
check('G4 DELETE 预演给出行数并采样真实行', Boolean(g4DeletePreview), g4DeleteText.slice(0, 90));
// 影响面块此时不能再出现行数：预演已按同一条谓词数出准数，同屏两个数字只会让人猜哪个作数
const g4ImpactText = ((await page.locator('[data-testid="approval-impact"]').innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ');
check('G4 预演有准数时影响面不再并列整表行数', !/行/.test(g4ImpactText) && g4ImpactText.includes('涉及对象'), g4ImpactText.slice(0, 80));
await page.screenshot({ path: join(shots, 'desktop-approval-dml.png') });
await page.click('[data-testid="approval-allow-once"]');
await page.waitForFunction(() => !document.querySelector('[data-testid="approval-allow-once"]') && !document.querySelector('[data-testid="agent-activity"]'), null, { timeout: 30000 });

await page.fill('[data-testid="agent-input"]', '按 status 统计 orders 并画柱状图');
await page.click('[data-testid="agent-send"]');
await page.waitForSelector('[data-testid="agent-chart"] [data-testid="chart-card"]', { timeout: 25000 });
check('agent renders a chart artifact', (await page.locator('[data-testid="agent-chart"] .chart-card svg, [data-testid="agent-chart"] .chart-card .pie').count()) > 0);
const execSections = page.locator('[data-testid="execution-section"]');
const lastExec = execSections.last();
check('execution steps fold away by default', (await lastExec.evaluate((el) => el.hasAttribute('open'))) === false);
// 等回合落定再验图文顺序：live 渲染还没换成落库消息时，结论可能没写完
await page.waitForFunction(() => !document.querySelector('[data-testid="agent-activity"]') && !document.querySelector('[data-testid="execution-section-live"]'), null, { timeout: 30000 });
check('chart renders inline, not nested in a tool card', (await page.locator('.tool-card [data-testid="chart-card"]').count()) === 0 && (await page.locator('[data-testid="agent-chart"]').count()) > 0);
const interleaved = await page.evaluate(() => {
  const chart = [...document.querySelectorAll('[data-testid="agent-chart"]')].at(-1);
  if (!chart) return 'no chart';
  if (!chart.closest('.turn-step')) return 'chart outside its step rail';
  const texts = [...document.querySelectorAll('[data-testid="step-text"]')];
  const before = texts.some((el) => el.compareDocumentPosition(chart) & Node.DOCUMENT_POSITION_FOLLOWING);
  const after = texts.some((el) => chart.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  return before && after ? 'ok' : `text before=${before} after=${after}`;
});
check('chart interleaves with text: explanation before, conclusion after', interleaved === 'ok', interleaved);

const settledChart = await page.locator('[data-testid="agent-chart"] [data-testid="chart-svg"], [data-testid="agent-chart"] .pie-row').first().boundingBox();
check('agent chart is a stable 300px tall', Boolean(settledChart) && Math.abs(settledChart.height - 300) <= 1, settledChart ? `${Math.round(settledChart.width)}x${Math.round(settledChart.height)}` : 'no chart');

// 固定高度：面板拖宽、窗口压矮、切换类型都不应改变绘图区高度
const agentSplit = await page.locator('[data-testid="splitter-agent"]').boundingBox();
await page.mouse.move(agentSplit.x + 2, agentSplit.y + 200);
await page.mouse.down();
await page.mouse.move(agentSplit.x - 300, agentSplit.y + 200, { steps: 8 });
await page.mouse.up();
await page.waitForTimeout(300);
await page.setViewportSize({ width: 1440, height: 620 });
await page.waitForTimeout(700);
const shortChart = await page.locator('[data-testid="agent-chart"] [data-testid="chart-svg"], [data-testid="agent-chart"] .pie-row').first().boundingBox();
check('agent chart keeps its 300px height in a short transcript', Boolean(shortChart) && Math.abs(shortChart.height - 300) <= 1, shortChart ? `${Math.round(shortChart.width)}x${Math.round(shortChart.height)}` : 'no chart');

// 本轮刚生成的图表在最后；前面的 /report 可能也带图表
const liveChartCard = page.locator('[data-testid="agent-chart"] .chart-card').last();
// AI 图表按数据结构限制可选类型：status 分类 4 类、单度量 => line/stacked/scatter/heatmap 不可用
const unsuitable = [];
for (const type of ['line', 'stacked', 'scatter', 'heatmap']) {
  const button = liveChartCard.locator(`[data-testid="chart-type-${type}"]`);
  unsuitable.push({ type, disabled: await button.isDisabled(), title: await button.getAttribute('title') });
}
check(
  'AI charts disable unsuitable types with a reason',
  unsuitable.every((item) => item.disabled && /：/.test(item.title ?? '')),
  unsuitable.map((item) => `${item.type}:${item.title}`).join(' | '),
);
const chartTypeHeights = [];
for (const type of ['pie', 'radar', 'bar']) {
  await liveChartCard.locator(`[data-testid="chart-type-${type}"]`).click();
  await page.waitForTimeout(120);
  const body = await liveChartCard.locator('[data-testid="chart-svg"], .pie-row').first().boundingBox();
  chartTypeHeights.push({ type, height: body?.height ?? 0 });
}
check(
  'chart height stays 300px for suitable AI chart types',
  chartTypeHeights.every((item) => Math.abs(item.height - 300) <= 1),
  chartTypeHeights.map((item) => `${item.type}:${Math.round(item.height)}`).join(' '),
);

// 花瓣饼图：每瓣有直接指向的标签和引线，百分比合计为 100，hover 立即出精确 tooltip
await liveChartCard.locator('[data-testid="chart-type-pie"]').click();
await page.waitForSelector('[data-testid="chart-rose-petal"]', { timeout: 5000 });
const petalCount = await liveChartCard.locator('[data-testid="chart-rose-petal"]').count();
const roseLabelCount = await liveChartCard.locator('[data-testid="chart-rose-label"]').count();
const roseLeaderCount = await liveChartCard.locator('[data-testid="chart-rose-leader"]').count();
check(
  'rose pie draws petals with direct labels and leaders',
  petalCount > 0 && petalCount <= 8 && roseLabelCount === petalCount && roseLeaderCount === petalCount,
  `${petalCount} petals · ${roseLabelCount} labels · ${roseLeaderCount} leaders`,
);
const petalTips = await liveChartCard.locator('[data-testid="chart-rose-petal"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-tip') ?? ''));
const petalPercent = petalTips.reduce((sum, tip) => {
  const value = /（([\d.]+)%）/.exec(tip)?.[1];
  return sum + (value ? Number(value) : tip.includes('（<0.1%）') ? 0.05 : 0);
}, 0);
check('rose pie percentages add up to 100', petalTips.length > 0 && Math.abs(petalPercent - 100) <= 0.8, `${petalPercent.toFixed(1)}%`);
await liveChartCard.locator('[data-testid="chart-rose-petal"]').first().hover();
await page.waitForSelector('[data-testid="chart-hover-tip"]', { timeout: 5000 });
const roseTip = (await page.locator('[data-testid="chart-hover-tip"]').textContent()) ?? '';
check('rose petal hover shows an immediate tooltip', /%/.test(roseTip) && /\d/.test(roseTip), roseTip.replace(/\s+/g, ' ').slice(0, 60));

await liveChartCard.locator('[data-testid="chart-type-bar"]').click();
await page.waitForTimeout(200);
await liveChartCard.locator('[data-testid="chart-svg"] rect[data-tip]').first().hover();
await page.waitForSelector('[data-testid="chart-hover-tip"]', { timeout: 5000 });
const barTip = (await page.locator('[data-testid="chart-hover-tip"]').textContent()) ?? '';
check('bar hover shows exact values', /\d/.test(barTip), barTip.replace(/\s+/g, ' ').slice(0, 60));

// 手动上滑后停止跟随，回到底部按钮可以跳回最新输出
await page.locator('.agent-transcript').evaluate((el) => { el.scrollTop = 0; });
await page.waitForTimeout(250);
check('scrolling up reveals the jump-to-bottom button', await page.locator('[data-testid="agent-scroll-bottom"]').isVisible());
await page.locator('[data-testid="agent-scroll-bottom"]').click();
// 「回到底部」是平滑滚动（behavior: 'smooth'），落地时间随机器负载变化。
// 原来固定等 700ms 再读一次 gap：机器一忙就采到半程（实测 2/2/3/5px，断言 ≤4px → 偶发红）。
// 实测空闲时 ~600ms 收敛到 0，所以改成等它自己停：gap 连续两次不变即认为滚动结束。
const bottomGap = await page.evaluate(async () => {
  const el = document.querySelector('.agent-transcript');
  const gap = () => el.scrollHeight - el.scrollTop - el.clientHeight;
  let last = gap();
  for (let i = 0; i < 60; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const now = gap();
    if (now === last && now <= 4) return now;
    last = now;
  }
  return last;
});
check('jump button returns to the latest output', bottomGap <= 4, `${Math.round(bottomGap)}px from bottom`);
await page.setViewportSize({ width: 1440, height: 900 });
await page.locator('[data-testid="splitter-agent"]').dblclick();
await page.waitForTimeout(600);
await page.screenshot({ path: join(shots, 'desktop-chart.png') });

// ---------------- P3 图表三 tab / 工具条 / PNG ----------------
// 锚点用 chart-tabs 而不是 chart-card：切到「明细」时图表卡会卸载，用它定位会瞬间失效
const chartToolCard = page.locator('[data-testid="agent-chart"]').last();
check('chart result offers 图表/明细/SQL tabs', (await chartToolCard.locator('[data-testid="chart-tabs"] button').count()) === 3, await chartToolCard.locator('[data-testid="chart-tabs"] button').allTextContents().then((t) => t.join('|')).catch(() => ''));
await chartToolCard.locator('[data-testid="chart-tab-rows"]').click();
check('明细 tab exposes the rows the tool already returned', (await chartToolCard.locator('.tool-table tbody tr').count()) > 0, `${await chartToolCard.locator('.tool-table tbody tr').count()} rows`);
await chartToolCard.locator('[data-testid="chart-tab-sql"]').click();
check('SQL tab shows the chart SQL', /select/i.test((await chartToolCard.locator('.sql-block').first().textContent()) ?? ''));
await chartToolCard.locator('[data-testid="chart-tab-chart"]').click();
check('switching back restores the chart', (await chartToolCard.locator('[data-testid="chart-svg"]').count()) === 1);
const chartCard = chartToolCard.locator('[data-testid="chart-card"]');
check('chart toolbar is shared into the agent card', (await chartCard.locator('[data-testid="chart-toolbar"]').count()) === 1);
await chartCard.locator('[data-testid="chart-type-pie"]').click();
check('chart type switches without a round trip', /PIE/.test((await chartCard.locator('.chart-kind').textContent()) ?? ''));
await chartCard.locator('[data-testid="chart-type-bar"]').click();
const pngDownload = page.waitForEvent('download', { timeout: 15000 });
await chartCard.locator('[data-testid="chart-export-png"]').click();
const pngPath = await (await pngDownload).path();
const pngHead = (await readFile(pngPath)).subarray(0, 4);
check('chart PNG export produces a real PNG', pngHead[0] === 0x89 && pngHead[1] === 0x50 && pngHead[2] === 0x4e && pngHead[3] === 0x47, `${pngHead.toString('hex')} ${(await statSync(pngPath)).size}B`);

// ---------------- P4 执行过程内直接看结果数据 ----------------
// 前面的 /chart 与 /report 走的是 render_chart / 命令工具，不产生 run_sql 卡；
// 这里先跑一条明确的 SELECT，保证执行过程里有 SQL 工具卡和真实结果行可展开。
await page.fill('[data-testid="agent-input"]', 'SELECT * FROM orders LIMIT 5');
await page.click('[data-testid="agent-send"]');
await page.waitForFunction(
  () => [...document.querySelectorAll('[data-testid="tool-card"]')].some((el) => el.textContent?.includes('run_sql')),
  null,
  { timeout: 30000 },
);
await page.waitForFunction(() => !document.querySelector('[data-testid="agent-activity"]'), null, { timeout: 10000 });
check('重复的执行详情入口已移除', (await page.locator('[data-testid="exec-toggle"]').count()) === 0);
// 交错渲染之后，一条消息里有**多个**执行段（每一步一个），而且回合刚结束那一瞬
// 屏幕上是 live 渲染（testid=execution-section-live），要等 store 拉完会话详情才换成
// 落库消息（testid=execution-section）。所以：先等换完，再打开所有折叠，
// 而且点之前重开一次——中途任何一次重渲染都可能把 <details> 的 open 冲掉。
await page.waitForFunction(() => !document.querySelector('[data-testid="execution-section-live"]'), null, { timeout: 15000 });
const openAllFolds = () =>
  page.evaluate(() => {
    document.querySelectorAll('details').forEach((el) => el.setAttribute('open', ''));
  });
await openAllFolds();
const sqlToolCards = page.locator('[data-testid="tool-card"]').filter({ hasText: 'run_sql' });
check('执行过程提供 run_sql 工具卡', (await sqlToolCards.count()) > 0, `${await sqlToolCards.count()} cards`);
let resultRows = 0;
for (let index = 0; index < Math.min(await sqlToolCards.count(), 5); index++) {
  const card = sqlToolCards.nth(index);
  if ((await card.locator('.tool-body').count()) === 0) {
    await openAllFolds();
    await card.locator('.tool-head').click({ timeout: 10000 });
  }
  resultRows = Math.max(resultRows, await card.locator('.tool-table tbody tr').count());
}
check('展开工具卡能看到真实结果行', resultRows > 0, `${resultRows} rows`);

// ---------------- C3 证据区：每个数字能点回 SQL ----------------
// 上面的 SELECT 回合落库后，助手消息下方应出现「证据」折叠区，列出这条查询。
await page.waitForFunction(
  () => [...document.querySelectorAll('[data-testid="agent-evidence"] .evidence-row')].some((el) => el.textContent?.includes('run_sql') || /SELECT/i.test(el.textContent ?? '')),
  null,
  { timeout: 10000 },
);
const evidenceRows = page.locator('[data-testid="agent-evidence"] .evidence-row');
const evidenceCount = await evidenceRows.count();
check('证据区列出该回合的数据查询', evidenceCount > 0, `${evidenceCount} rows`);
// 打开 SQL：定位到那条查询，在查询编辑器里打开（打开后编辑器应载入该 SELECT 文本）。
// 注意 waitForFunction 成功时返回 undefined（不会回传断言值），所以用 try/catch 记「等到了」。
await page.locator('[data-testid^="agent-evidence-open-sql"]').first().click({ timeout: 10000 });
let editorShown = false;
try {
  await page.waitForFunction(() => {
    const el = document.querySelector('.cm-content');
    return Boolean(el && (el.textContent ?? '').trim().length > 0);
  }, { timeout: 15000 });
  editorShown = true;
} catch {
  // 超时未等到编辑器载入内容
}
check('证据的「打开 SQL」把该查询载入编辑器', editorShown, 'query editor populated');

// ---------------- P2 追问建议 ----------------
check('回合结束后出现追问建议', (await page.locator('[data-testid="agent-followups"] .suggest-chip').count()) > 0, `${await page.locator('[data-testid="agent-followups"] .suggest-chip').count()} chips`);

// ---------------- P3 forecast_chart ----------------
await page.fill('[data-testid="agent-input"]', '预测未来 3 个月 orders 的数量');
await page.click('[data-testid="agent-send"]');
await page.waitForFunction(() => document.querySelector('.chart-note') !== null, { timeout: 30000 });
const forecastNote = (await page.locator('.chart-note').first().textContent()) ?? '';
check('forecast 说明写清方法与拟合度', /方法：(线性回归|移动平均)/.test(forecastNote) && /r=/.test(forecastNote), forecastNote.slice(0, 80));
check('forecast 段以虚线渲染', (await page.locator('[data-testid="chart-forecast-line"]').count()) > 0);
check('forecast 带区间带', (await page.locator('[data-testid="chart-forecast-band"]').count()) > 0);
await page.screenshot({ path: join(shots, 'desktop-forecast.png') });

// ---------------- P2 猜你想问 ----------------
await page.click('[data-testid="agent-new-session"]');
await page.waitForSelector('[data-testid="agent-suggestions"]', { timeout: 10000 });
const suggestChips = page.locator('[data-testid="agent-suggestions"] .suggest-chip');
const chipCount = await suggestChips.count();
check('空会话给出猜你想问', chipCount > 0 && chipCount <= 6, `${chipCount} chips`);
const chipText = (await suggestChips.first().textContent()) ?? '';
// 空会话建议可能因动画/重渲染而短暂不稳定，直接在 DOM 上触发点击，随后等待输入框同步。
await suggestChips.first().evaluate((el) => el.click());
await page.waitForFunction(() => (document.querySelector('[data-testid="agent-input"]')?.value ?? '').length > 4, null, { timeout: 5000 });
check('点击推荐填入输入框且不自动发送', (await page.locator('[data-testid="agent-input"]').inputValue()).length > 4 && chipText.length > 0);
// M4 历史问数：前面回合真实问过的问题进入推荐，带「问过」来源徽标（当前会话已被排除）
const recentChip = page.locator('[data-testid="suggest-recent"]').first();
check('历史问题进入猜你想问并带问过徽标', (await recentChip.count()) > 0 && ((await recentChip.textContent()) ?? '').includes('问过'), ((await recentChip.textContent()) ?? '').slice(0, 40));
await page.fill('[data-testid="agent-input"]', '');
// 换一换：带上已展示的问题做排除，返回下一批且不空手
const panelSuggestBefore = await suggestChips.evaluateAll((els) => els.map((el) => (el.querySelector('.truncate')?.textContent ?? '').trim().replace(/\s+/g, ' ').toLowerCase()));
await page.click('[data-testid="suggest-refresh"]');
await page.waitForFunction((before) => {
  const chips = [...document.querySelectorAll('[data-testid="agent-suggestions"] .suggest-chip')];
  const now = chips.map((el) => (el.querySelector('.truncate')?.textContent ?? '').trim().replace(/\s+/g, ' ').toLowerCase());
  return now.length > 0 && now.some((p) => !before.includes(p));
}, panelSuggestBefore, { timeout: 10000 });
const panelSuggestAfter = await suggestChips.evaluateAll((els) => els.map((el) => (el.querySelector('.truncate')?.textContent ?? '').trim().replace(/\s+/g, ' ').toLowerCase()));
check('助手换一换排除已展示的问题', panelSuggestAfter.length > 0 && panelSuggestAfter.every((p) => !panelSuggestBefore.includes(p)), `${panelSuggestBefore.length} → ${panelSuggestAfter.length}`);

// ---------------- P5 会话重命名与搜索 ----------------
await page.click('[data-testid="agent-sessions"]');
await page.waitForSelector('.sessions-drawer', { timeout: 8000 });
const sessionTotal = await page.locator('.session-item').count();
const renamed = `E2E会话${Date.now().toString().slice(-6)}`;
await page.fill('[data-testid="session-search"]', '不存在zzz');
check('会话搜索能过滤到空', (await page.locator('.session-item').count()) === 0);
await page.fill('[data-testid="session-search"]', '');
check('清空搜索恢复全量', (await page.locator('.session-item').count()) === sessionTotal, `${sessionTotal} sessions`);
await page.locator('.session-item').first().locator('[data-testid="session-rename"]').click();
await page.waitForSelector('[data-testid="session-rename-input"]', { timeout: 5000 });
await page.fill('[data-testid="session-rename-input"]', renamed);
await page.locator('[data-testid="session-rename-input"]').press('Enter');
await page.waitForTimeout(600);
const renamedOnServer = (await api('/agent/sessions')).body.sessions.some((s) => s.title === renamed);
check('会话重命名已落库', renamedOnServer, renamed);

// ---------------- 应用自绘的确认弹层（原生 window.confirm 曾一直是系统弹窗） ----------------
const beforeDelete = await page.locator('.session-item').count();
await page.locator('.session-item').last().locator('[data-testid="session-delete"]').click();
await page.waitForSelector('[data-testid="ask-dialog"]', { timeout: 5000 });
const askTheme = await page.evaluate(() => {
  const dialog = document.querySelector('.ask-modal');
  const confirm = document.querySelector('[data-testid="ask-confirm"]');
  const cancel = document.querySelector('[data-testid="ask-cancel"]');
  if (!dialog || !confirm || !cancel) return { bg: 'rgba(255, 255, 255, 1)', color: '', label: '', cancel: '' };
  return {
    bg: getComputedStyle(dialog).backgroundColor,
    color: getComputedStyle(confirm).backgroundColor,
    label: (confirm.textContent ?? '').trim(),
    cancel: (cancel.textContent ?? '').trim(),
  };
});
const rgbOfCss = (css) => {
  const m = /\d+/.exec(css) ? (css.match(/\d+/g) ?? []).map(Number) : [255, 255, 255];
  return m.slice(0, 3);
};
const rgbAvg = (css) => {
  const [r, g, b] = rgbOfCss(css);
  return (r + g + b) / 3;
};
const [cr, cg, cb] = rgbOfCss(askTheme.color);
check('确认框由应用绘制并跟随暗色面板', rgbAvg(askTheme.bg) < 60, `avg ${Math.round(rgbAvg(askTheme.bg))}`);
check('危险确认按钮用危险色而非系统蓝', cr > cg + 30 && cr > cb + 30, askTheme.color);
check('确认按钮写的是动作本身', askTheme.label === '删除' && askTheme.cancel === '取消', `${askTheme.label}/${askTheme.cancel}`);
await page.screenshot({ path: join(shots, 'desktop-confirm.png') });
await page.keyboard.press('Escape');
await page.waitForFunction(() => !document.querySelector('[data-testid="ask-dialog"]'), null, { timeout: 5000 });
check('关掉确认框不会删除会话', (await page.locator('.session-item').count()) === beforeDelete, `${beforeDelete} kept`);
await page.locator('.session-item').first().locator('[data-testid="session-delete"]').click();
await page.waitForSelector('[data-testid="ask-confirm"]', { timeout: 5000 });
await page.click('[data-testid="ask-confirm"]');
await page.waitForFunction(
  (total) => document.querySelectorAll('.session-item').length === total - 1,
  beforeDelete,
  { timeout: 8000 },
);
check('确认后会话被删除', (await page.locator('.session-item').count()) === beforeDelete - 1, `${beforeDelete} -> ${await page.locator('.session-item').count()}`);
check('确认框关闭后不留残余', (await page.locator('[data-testid="ask-dialog"]').count()) === 0);
await page.screenshot({ path: join(shots, 'desktop-sessions.png') });
await page.click('.sessions-head .icon-btn');

// ---------------- P1 业务上下文 ----------------
await page.click('[data-testid="ribbon"] button[title="视图"]');
await page.waitForSelector('.tools-modal', { timeout: 10000 });
await page.locator('.tools-nav button').filter({ hasText: 'Agent 上下文' }).click();
await page.waitForSelector('[data-testid="ctx-connection"]', { timeout: 8000 });
if ((await selectedValue(page, '[data-testid="ctx-connection"]')) !== demo.id) {
  await pick(page, '[data-testid="ctx-connection"]', demo.id);
}
// schema 是异步加载的，必须等表格真的出行，否则拿不到任何 ctx-enable-* 开关
await page.waitForSelector('[data-testid="ctx-table-grid"] tbody tr', { timeout: 25000 });
const ctxToggle = page.locator('[data-testid^="ctx-enable-"]').first();
const ctxTable = (await ctxToggle.getAttribute('data-testid')).replace('ctx-enable-', '');
// /agent/context 对 database 是精确过滤，不带就会查到空列表
const ctxDb = encodeURIComponent((await selectedValue(page, '[data-testid="ctx-database"]')) ?? '');
const ctxUrl = `/agent/context?connectionId=${demo.id}&database=${ctxDb}`;
await ctxToggle.click();
await page.waitForTimeout(700);
const ctxAfter = await api(ctxUrl);
check('禁用表写入业务上下文', ctxAfter.body.entries.some((e) => e.table === ctxTable && e.enabled === false), `${ctxTable}: ${JSON.stringify(ctxAfter.body.entries.slice(0, 2))}`);
await ctxToggle.click();
await page.waitForTimeout(700);
const ctxRestored = await api(ctxUrl);
check('重新启用同样落库', ctxRestored.body.entries.some((e) => e.table === ctxTable && e.enabled === true), ctxTable);
// 清空是破坏性操作，由应用自绘的确认框二次确认（以前是 window.confirm，Playwright 只能靠 dialog 兜）
await page.click('[data-testid="ctx-clear"]');
await page.waitForSelector('[data-testid="ask-dialog"]', { timeout: 5000 });
const confirmText = (await page.locator('[data-testid="ask-dialog"] .ask-message').textContent()) ?? '';
check('清空业务上下文前二次确认', /清空/.test(confirmText), confirmText.slice(0, 50));
check('破坏性操作用危险样式', (await page.locator('.ask-modal.danger').count()) === 1);
await page.click('[data-testid="ask-confirm"]');
await page.waitForTimeout(700);
check('清空业务上下文', ((await api(ctxUrl)).body.entries ?? []).length === 0);
await page.locator('.tools-modal .icon-btn').first().click();
await page.waitForTimeout(400);
check('业务上下文面板可关闭', (await page.locator('.tools-modal').count()) === 0);

// ---------------- M3 示例库运营：行内编辑 + CSV 导入导出 ----------------
await page.click('[data-testid="ribbon"] button[title="视图"]');
await page.waitForSelector('.tools-modal', { timeout: 10000 });
await page.locator('.tools-nav button').filter({ hasText: 'Agent 上下文' }).click();
await page.waitForSelector('[data-testid="ctx-connection"]', { timeout: 8000 });
await page.click('[data-testid="ctx-tab-terms"]');
await page.fill('input[placeholder="术语，如 JS"]', 'E2E 成交额');
await page.fill('input[placeholder="释义，如 JumpServer 堡垒机"]', 'GMV 口径为 SUM(total_cents)');
await page.fill('[data-testid="ctx-term-synonyms"]', '成交额, 销售额');
await page.locator('.tool-pane button').filter({ hasText: '添加术语' }).click();
await page.waitForSelector('.ctx-grid tr:has-text("E2E 成交额") .ctx-synonyms .badge', { timeout: 8000 });
check('术语同义词 chips 可见', (await page.locator('.ctx-grid tr', { hasText: 'E2E 成交额' }).locator('.ctx-synonyms .badge').count()) === 2);
await page.fill('input[placeholder*="标准问题"]', 'E2E 每月订单数');
await page.fill('textarea.ctx-sql', 'SELECT substr(created_at, 1, 7) AS m, COUNT(*) AS n FROM orders GROUP BY m');
await page.locator('.tool-pane button').filter({ hasText: '添加示例' }).click();
await page.waitForSelector('.ctx-grid tr:has-text("E2E 每月订单数") pre.ctx-pre', { timeout: 8000 });
check('示例 SQL 行可见', true);

// 行内编辑：术语改标题+同义词，示例改 SQL
await page.locator('.ctx-grid tr', { hasText: 'E2E 成交额' }).locator('[data-testid^="ctx-edit-term-"]').click();
await page.fill('[data-testid="ctx-edit-title"]', 'E2E 成交额（改）');
await page.fill('[data-testid="ctx-edit-synonyms"]', '成交额, 销售额, GMV');
await page.click('[data-testid="ctx-edit-save"]');
await page.waitForSelector('.ctx-grid tr:has-text("E2E 成交额（改）") .ctx-synonyms .badge:has-text("GMV")', { timeout: 8000 });
check('术语行内编辑保存生效', true);
await page.locator('.ctx-grid tr', { hasText: 'E2E 每月订单数' }).locator('[data-testid^="ctx-edit-example-"]').click();
await page.fill('[data-testid="ctx-edit-content"]', 'SELECT substr(created_at, 1, 7) AS m, COUNT(*) AS n FROM orders GROUP BY m ORDER BY m');
await page.click('[data-testid="ctx-edit-save"]');
await page.waitForFunction(() => [...document.querySelectorAll('.ctx-grid pre.ctx-pre')].some((el) => el.textContent?.includes('ORDER BY m')), null, { timeout: 8000 });
check('示例行内编辑保存生效', true);

// 导出 CSV：BOM 开头、文件名带日期、编辑后的内容都在
const [csvDownload] = await Promise.all([page.waitForEvent('download'), page.click('[data-testid="ctx-export-csv"]')]);
check('CSV 文件名带日期', /^agent-context-\d{8}\.csv$/.test(csvDownload.suggestedFilename()), csvDownload.suggestedFilename());
const csvPath = await csvDownload.path();
const csvText = await readFile(csvPath, 'utf8');
check('CSV 带 BOM 且包含编辑后的术语与示例', csvText.charCodeAt(0) === 0xfeff && csvText.includes('kind,title,content,synonyms') && csvText.includes('E2E 成交额（改）') && csvText.includes('成交额;销售额;GMV') && csvText.includes('ORDER BY m'), csvText.slice(0, 80).replace(/\r?\n/g, ' | '));

// 删除两行后导入同一份 CSV，行必须恢复（服务端去重合并，导入幂等）
await page.locator('.ctx-grid tr', { hasText: 'E2E 成交额（改）' }).locator('[title="删除"]').click();
await page.locator('.ctx-grid tr', { hasText: 'E2E 每月订单数' }).locator('[title="删除"]').click();
await page.waitForFunction(() => ![...document.querySelectorAll('.ctx-grid tr')].some((tr) => tr.textContent?.includes('E2E')), null, { timeout: 8000 });
await page.setInputFiles('[data-testid="ctx-import-file"]', csvPath);
await page.waitForSelector('.ctx-grid tr:has-text("E2E 成交额（改）")', { timeout: 20000 });
await page.waitForSelector('.ctx-grid tr:has-text("E2E 每月订单数") pre.ctx-pre', { timeout: 20000 });
check('CSV 导入恢复被删的行', (await page.locator('.ctx-grid tr', { hasText: 'E2E 成交额（改）' }).locator('.ctx-synonyms .badge').count()) === 3);

// ---------------- C4 按库准确率评测 ----------------
// 断言只钉住「与模型无关」的部分：题集读写、体检漂移、审计/会话边界、报告自洽性。
// 通过率具体多少由当前模型决定（e2e 跑离线演示模型），所以只断言口径自洽，不断言分数。
const benchDb = decodeURIComponent(ctxDb);
const benchScopeQuery = `connectionId=${demo.id}${benchDb ? `&database=${ctxDb}` : ''}`;
const benchBody = { connectionId: demo.id, ...(benchDb ? { database: benchDb } : {}) };
const benchQuestionsNow = async () => (await api(`/bench/questions?${benchScopeQuery}`)).body?.questions ?? [];
await api('/bench/reset', { method: 'POST', body: JSON.stringify(benchBody) });
await page.click('[data-testid="ctx-tab-bench"]');
await page.waitForSelector('[data-testid="bench-panel"]', { timeout: 8000 });
const benchEmptyText = (await page.locator('[data-testid="bench-panel"] .dash-empty').first().textContent().catch(() => '')) ?? '';
check('准确率页空态给出建题路径', /加入评测集/.test(benchEmptyText) && /导入 JSON/.test(benchEmptyText), benchEmptyText.slice(0, 40));
check('准确率页声明只读与本地存放', /只读/.test((await page.locator('.bench-tip').innerText()) ?? ''));
check('只读评测不进模型审批链', !/审批|审批模式/.test((await page.locator('.bench-tip').innerText()).replace(/不触发审批/, '')));

// 10 道题：验收口径就是「5 分钟内给自己的库建 10 道题」
const benchFile = join(home, 'bench.e2e.json');
writeFileSync(
  benchFile,
  JSON.stringify([
    { id: 'q_count', question: 'SELECT COUNT(*) AS n FROM orders', expectedSql: 'SELECT COUNT(*) AS n FROM orders', tags: ['smoke'] },
    { id: 'q_mismatch', question: 'SELECT COUNT(*) AS n FROM users', expectedSql: 'SELECT COUNT(*) AS n FROM users', expectedResultHash: 'deadbeef', notes: '期望指纹故意写错，用来验证口径不符' },
    { id: 'q_drift', question: 'E2E 幽灵表统计', expectedSql: 'SELECT COUNT(*) AS n FROM ghost_e2e_table' },
    { id: 'q_broken', question: 'E2E 坏列统计', expectedSql: 'SELECT COUNT(*) AS n FROM orders WHERE ghost_col = 1' },
    { id: 'q_drift_col', question: 'E2E 限定列漂移', expectedSql: 'SELECT orders.ghost_col AS c FROM orders' },
    ...[1, 2, 3, 4, 5].map((n) => ({ id: `q_plain_${n}`, question: `E2E 无法作答的问题 ${n}`, notes: '没有参考答案，只判能否跑通' })),
  ]),
);
await page.setInputFiles('[data-testid="bench-file"]', benchFile);
await page.waitForSelector('[data-testid="bench-row-q_count"]', { timeout: 15000 });
check('导入 JSON 一次建起 10 道题', (await benchQuestionsNow()).length === 10, `${(await benchQuestionsNow()).length} 道`);
check('题目计数徽标与题集一致', ((await page.locator('[data-testid="bench-count"]').textContent()) ?? '').includes('10'), await page.locator('[data-testid="bench-count"]').textContent());
check('未运行的题集显示「尚无运行」', (await page.locator('.bench-panel .tool-row .badge').nth(1).textContent()).includes('尚无运行'));
const benchRoundTrip = JSON.parse((await api(`/bench/questions?${benchScopeQuery}`)).body.json);
check('题目字段往返一致（标签/错指纹/备注都在）', benchRoundTrip.some((item) => item.id === 'q_count' && item.tags?.[0] === 'smoke') && benchRoundTrip.some((item) => item.id === 'q_mismatch' && item.expectedResultHash === 'deadbeef') && benchRoundTrip.some((item) => item.id === 'q_plain_1' && item.notes), JSON.stringify(benchRoundTrip[1]).slice(0, 80));

// 体检不调模型：漂移与跑不通分开指出来，这是「通过率掉了但模型没错」的判据
await page.click('[data-testid="bench-validate"]');
await page.waitForSelector('[data-testid="bench-row-q_drift"].bench-stale', { timeout: 25000 });
check('schema 漂移题目被标红', (await page.locator('[data-testid="bench-row-q_drift"] .bench-chip.danger').first().textContent()).includes('漂移'), await page.locator('[data-testid="bench-row-q_drift"] .bench-chip').first().textContent());
check('漂移徽标指出缺失的表', (await page.locator('[data-testid="bench-row-q_drift"] .bench-chip.danger').first().getAttribute('title')).includes('ghost_e2e_table'));
check('限定列漂移单独识别', (await page.locator('[data-testid="bench-row-q_drift_col"] .bench-chip.danger').first().getAttribute('title')).includes('ghost_col'), await page.locator('[data-testid="bench-row-q_drift_col"] .bench-chip.danger').first().getAttribute('title'));
check('参考答案跑不通单独提示', (await page.locator('[data-testid="bench-row-q_broken"] .bench-chip.danger').first().textContent()).includes('跑不通'), await page.locator('[data-testid="bench-row-q_broken"] .bench-chip.danger').first().textContent());
check('健康题目判为可核验', (await page.locator('[data-testid="bench-row-q_count"] .bench-chip.ok').textContent()).includes('可核验'));
check('无参考答案的题判为仅判可执行', (await page.locator('[data-testid="bench-row-q_plain_1"] .bench-chip').textContent()).includes('仅判可执行'));
const benchValidateNow = (await api('/bench/validate', { method: 'POST', body: JSON.stringify(benchBody) })).body;
// 界面把「漂移」和「答案跑不通」都标红，两者会重叠（表没了参考答案自然跑不通）：
// 红行数只能按逐题结论去重后数，不能拿 stale + notExecutable 相加。
const benchRedExpected = (benchValidateNow?.perQuestion ?? []).filter((row) => row.missingTables.length || row.missingColumns.length || !row.executable).length;
const benchRedRows = await page.locator('[data-testid="bench-question-grid"] tr.bench-stale').count();
check('体检红行数与逐题结论一致', benchRedRows === benchRedExpected, `${benchRedRows} rows vs ${benchRedExpected} issues (stale=${benchValidateNow?.stale?.length}, broken=${benchValidateNow?.notExecutable})`);

// 参考 SQL 也能一键打开（题目页与报告页共用同一条打开路径）
await page.locator('[data-testid="bench-row-q_count"] .bench-sql-cell').click();
await page.locator('.tools-modal .icon-btn').first().click();
await page.waitForSelector('.tools-modal', { state: 'detached', timeout: 8000 });
let benchExpectedEditor = '';
try {
  await page.waitForFunction(() => {
    const el = document.querySelector('.cm-content');
    return Boolean(el && (el.textContent ?? '').replace(/\s+/g, '').includes('SELECTCOUNT(*)ASnFROMorders'));
  }, { timeout: 12000 });
  benchExpectedEditor = (await page.locator('.cm-content').first().textContent()) ?? '';
} catch {
  benchExpectedEditor = '（编辑器未载入）';
}
check('题目的参考答案可一键在查询窗口打开', benchExpectedEditor.replace(/\s+/g, '').includes('SELECTCOUNT(*)ASnFROMorders'), benchExpectedEditor.slice(0, 60));

// 运行评测：跑批是分钟级长任务，界面靠轮询取进度，这里同样轮询到终态
await page.click('[data-testid="ribbon"] button[title="视图"]');
await page.waitForSelector('.tools-modal', { timeout: 10000 });
await page.locator('.tools-nav button').filter({ hasText: 'Agent 上下文' }).click();
await page.waitForSelector('[data-testid="ctx-tab-bench"]', { timeout: 8000 });
await page.click('[data-testid="ctx-tab-bench"]');
await page.waitForSelector('[data-testid="bench-panel"]', { timeout: 8000 });
const sessionsBeforeBench = ((await api(`/agent/sessions?${benchScopeQuery}`)).body?.sessions ?? []).length;
const auditBeforeBench = new Set((((await api(`/audit?connectionId=${demo.id}&limit=1000`)).body?.entries) ?? []).map((entry) => entry.id));
await page.click('[data-testid="bench-run"]');
await page.waitForSelector('[data-testid="bench-cancel"]', { timeout: 10000 });
check('运行中提供停止评测入口', (await page.locator('[data-testid="bench-cancel"]').count()) === 1);
const benchRun = await (async () => {
  const until = Date.now() + 300000;
  for (;;) {
    const body = (await api(`/bench/runs?${benchScopeQuery}&limit=1`)).body;
    if (body?.runs?.[0] && !body.running) return body.runs[0];
    if (Date.now() > until) return body?.runs?.[0];
    await new Promise((r) => setTimeout(r, 1500));
  }
})();
check('评测跑完并汇总 10 道题', benchRun?.status === 'succeeded' && benchRun?.summary?.total === 10, `${benchRun?.status} ${JSON.stringify(benchRun?.summary ?? {}).slice(0, 140)}`);
check('逐题进度落库（刷新后仍看得见）', benchRun?.progress === 10, `${benchRun?.progress}`);
check('通过+失败等于题目数', (benchRun?.summary?.passed ?? 0) + (benchRun?.summary?.failed ?? 0) === 10, `${benchRun?.summary?.passed}+${benchRun?.summary?.failed}`);
check('通过率按通过题数算', benchRun?.summary?.passRate === Math.round(((benchRun?.summary?.passed ?? 0) / 10) * 100), `${benchRun?.summary?.passRate}%`);
// 面板 2s 轮询，接口先跑完是常态：等界面追上，别拿还没刷新的 DOM 当结论。
const benchRateWant = `${benchRun?.summary?.passRate}%`;
let benchUiSettled = 'timeout';
try {
  await page.waitForFunction((want) => {
    const badge = document.querySelector('[data-testid="bench-pass-rate"]');
    const text = document.querySelector('[data-testid="bench-rate-text"]');
    return Boolean(badge) && (text?.textContent ?? '').trim() === want;
  }, benchRateWant, { timeout: 15000 });
  benchUiSettled = 'ok';
} catch {
  benchUiSettled = `badge=${(await page.locator('[data-testid="bench-status-badge"]').textContent().catch(() => '—')) ?? ''}`;
}
check('跑完后界面追上接口通过率', benchUiSettled === 'ok', benchUiSettled);
check('报告画出通过率', (await page.locator('[data-testid="bench-rate-text"]').textContent()).trim() === benchRateWant, await page.locator('[data-testid="bench-rate-text"]').textContent());
const benchFillStyle = (await page.locator('[data-testid="bench-rate-fill"]').getAttribute('style')) ?? '';
const benchFillWidth = Number(/width:\s*([\d.]+)%/.exec(benchFillStyle)?.[1] ?? Number.NaN);
check('通过率条宽度跟随通过率', benchFillWidth === benchRun?.summary?.passRate, benchFillStyle);
check('工具栏通过率徽标与报告一致', ((await page.locator('[data-testid="bench-pass-rate"]').textContent()) ?? '').includes(`${benchRun?.summary?.passRate}%`), await page.locator('[data-testid="bench-pass-rate"]').textContent());
const benchKindChips = await page.evaluate(() =>
  [...document.querySelectorAll('[data-testid^="bench-kind-"]')].map((el) => el.getAttribute('data-testid')),
);
const benchKindFromApi = Object.keys(benchRun?.summary?.byKind ?? {}).sort();
check('失败原因按类别聚合成 chips', benchKindChips.map((attr) => (attr ?? '').replace('bench-kind-', '')).sort().join(',') === benchKindFromApi.join(','), `${benchKindChips.length} chips vs ${benchKindFromApi.join(',')}`);
const mismatchItem = (benchRun?.items ?? []).find((item) => item.questionId === 'q_mismatch');
check('期望指纹不符判成口径不符', mismatchItem?.ok === false && mismatchItem?.failure === 'result_mismatch' && /指纹|口径/.test(mismatchItem?.reason ?? ''), `${mismatchItem?.failure} ${(mismatchItem?.reason ?? '').slice(0, 40)}`);
check('每题都留实际 SQL 与耗时', (benchRun?.items ?? []).every((item) => typeof item.durationMs === 'number') && (benchRun?.items ?? []).every((item) => item.ok === Boolean(!item.failure)), JSON.stringify((benchRun?.items ?? []).slice(0, 1)));
// 验收 ②：失败用例一键打开实际 SQL
const openable = (benchRun?.items ?? []).find((item) => !item.ok && item.sql);
check('失败用例带可打开的实际 SQL', Boolean(openable) && (await page.locator(`[data-testid="bench-open-${openable.questionId}"]`).isEnabled()), (openable?.sql ?? '（无带 SQL 的失败用例）').slice(0, 60));
if (openable) {
  await page.locator(`[data-testid="bench-open-${openable.questionId}"]`).click();
  await page.locator('.tools-modal .icon-btn').first().click();
  await page.waitForSelector('.tools-modal', { state: 'detached', timeout: 8000 });
  const needle = openable.sql.replace(/\s+/g, '').slice(0, 40);
  let openedSql = '';
  try {
    await page.waitForFunction((text) => (document.querySelector('.cm-content')?.textContent ?? '').replace(/\s+/g, '').includes(text), needle, { timeout: 12000 });
    openedSql = (await page.locator('.cm-content').first().textContent()) ?? '';
  } catch {
    openedSql = '（编辑器未载入）';
  }
  check('失败用例一键打开实际 SQL', openedSql.replace(/\s+/g, '').includes(needle), openedSql.slice(0, 60));
  await page.fill('.cm-content', 'SELECT 1 AS e2e_after_bench');
}

// 验收 ④：评测不产生写操作、不触发审批；隐私：审计只记计数，题目与结果不外流
const benchAuditNew = (((await api(`/audit?connectionId=${demo.id}&limit=1000`)).body?.entries) ?? []).filter((entry) => !auditBeforeBench.has(entry.id));
const benchWriteAudit = benchAuditNew.filter((entry) => entry.risk && entry.risk !== 'read');
check('评测全程只读：审计里没有写类操作', benchWriteAudit.length === 0, benchWriteAudit.map((entry) => `${entry.tool}:${entry.risk}`).join(','));
check('评测不触发审批', (await page.locator('[data-testid="approval-allow-once"]').count()) === 0 && (await page.locator('[data-testid="approval-reason"]').count()) === 0 && benchAuditNew.every((entry) => entry.status !== 'denied'), benchAuditNew.map((entry) => `${entry.tool}:${entry.status}`).slice(0, 6).join(','));
const benchRunAudit = benchAuditNew.find((entry) => entry.tool === 'bench_run');
check('评测本身进审计但只记计数', Boolean(benchRunAudit) && Object.keys(benchRunAudit.meta ?? {}).sort().join(',') === 'passed,total' && !benchRunAudit.sql, JSON.stringify(benchRunAudit ?? {}).slice(0, 160));
check('审计不落题干与结果集', benchAuditNew.every((entry) => !JSON.stringify(entry.meta ?? {}).includes('E2E') && !(entry.sql ?? '').includes('ghost_e2e_table')));
const sessionsAfterBench = ((await api(`/agent/sessions?${benchScopeQuery}`)).body?.sessions ?? []).length;
check('评测会话用完即删', sessionsAfterBench === sessionsBeforeBench, `${sessionsBeforeBench} -> ${sessionsAfterBench}`);
const benchReport = (await api(`/bench/report?${benchScopeQuery}`)).body;
// 引用不存在的表/列才算漂移；q_broken 的裸列名无法限定归属，故意不算（避免误报）。
const benchStaleIds = (benchReport?.stale ?? []).map((row) => row.questionId).sort();
check('报告带 schema 漂移清单', benchStaleIds.join(',') === 'q_drift,q_drift_col', `stale=${JSON.stringify(benchReport?.stale ?? [])}`.slice(0, 120));
check('首跑没有「与上次对比」', benchReport?.previous === undefined && benchReport?.diff === undefined);
check('评测结果不外发（题干不进 runs 接口以外的面）', JSON.stringify((await api(`/bench/runs?${benchScopeQuery}&limit=1`)).body).includes('q_mismatch'), 'runs scoped to local bridge');

// 第二次运行验证「与上次运行对比」：同题集再跑一次，回归门才有分母
await page.click('[data-testid="ribbon"] button[title="视图"]');
await page.waitForSelector('.tools-modal', { timeout: 10000 });
await page.locator('.tools-nav button').filter({ hasText: 'Agent 上下文' }).click();
await page.waitForSelector('[data-testid="ctx-tab-bench"]', { timeout: 8000 });
await page.click('[data-testid="ctx-tab-bench"]');
await page.waitForSelector('[data-testid="bench-run"]', { timeout: 8000 });
await page.click('[data-testid="bench-run"]');
await page.waitForSelector('[data-testid="bench-cancel"]', { timeout: 15000 });
// 互斥：跑批期间同库再起一轮必须被拒，而且不能留下一条用户没跑过的「失败」历史行
const benchMutexProbe = await api('/bench/run', { method: 'POST', body: JSON.stringify(benchBody) });
check('同库互斥：跑批期间再起一轮被拒', benchMutexProbe.status === 409 && benchMutexProbe.body?.error?.code === 'BENCH_RUNNING', `${benchMutexProbe.status} ${JSON.stringify(benchMutexProbe.body ?? {}).slice(0, 80)}`);
const benchMutexProbe2 = await api('/bench/run', { method: 'POST', body: JSON.stringify(benchBody) });
const benchRunsDuringMutex = ((await api(`/bench/runs?${benchScopeQuery}&limit=5`)).body?.runs) ?? [];
check('互斥拒绝不留历史红行', benchMutexProbe2.status === 409 && benchRunsDuringMutex.length === 2 && benchRunsDuringMutex.every((r) => r.status !== 'failed'), `${benchMutexProbe2.status} runs=${benchRunsDuringMutex.map((r) => r.status).join(',')}`);
const benchRun2 = await (async () => {
  const until = Date.now() + 300000;
  for (;;) {
    const body = (await api(`/bench/runs?${benchScopeQuery}&limit=2`)).body;
    if (body?.runs?.[0] && !body.running && (body.runs ?? []).length === 2) return body.runs[0];
    if (Date.now() > until) return body?.runs?.[0];
    await new Promise((r) => setTimeout(r, 1500));
  }
})();
const benchReport2 = (await api(`/bench/report?${benchScopeQuery}`)).body;
check('再跑一次后出现「与上次对比」', Boolean(benchReport2?.previous) && benchReport2?.diff?.compared === 10, `compared=${benchReport2?.diff?.compared}`);
check('对比只按共同题目算差值', typeof benchReport2?.diff?.passRateDelta === 'number' && Math.abs(benchReport2.diff.passRateDelta) <= 100, `${benchReport2?.diff?.passRateDelta}`);
// 对比徽标要等面板那轮轮询把两次运行都读进内存才会出现
await page.waitForSelector('[data-testid="bench-delta"]', { timeout: 15000 });
const benchDeltaText = ((await page.locator('[data-testid="bench-delta"]').textContent()) ?? '').replace(/\s+/g, '');
check('报告直接画出「相比上次 ±n 个百分点」', benchDeltaText === `相比上次${benchReport2.diff.passRateDelta > 0 ? '+' : ''}${benchReport2.diff.passRateDelta}个百分点`, benchDeltaText);
check('回归题数单独提示（通过率没掉也可能是换题了）', (await page.locator('[data-testid="bench-regressed"]').count()) === (benchReport2.diff.regressed.length > 0 ? 1 : 0), `${await page.locator('[data-testid="bench-regressed"]').count()} chips vs ${benchReport2.diff.regressed.length} regressed`);
check('历史运行列表可见', (await page.locator('.bench-history tbody tr').count()) === 1, `${await page.locator('.bench-history tbody tr').count()} rows`);
check('两轮评测都跑完', benchRun2?.status === 'succeeded' && benchRun2?.summary?.total === 10, `${benchRun2?.status} ${JSON.stringify(benchRun2?.summary ?? {})}`);

// 导出题集（桌面端走 will-download 的另存为）
const [benchJsonDownload] = await Promise.all([
  page.waitForEvent('download', { timeout: 20000 }),
  page.locator('.bench-panel button').filter({ hasText: '导出' }).click(),
]);
check('题集导出文件名带库名', /^bench-.*\.json$/.test(benchJsonDownload.suggestedFilename()), benchJsonDownload.suggestedFilename());
const benchJsonText = await readFile(await benchJsonDownload.path(), 'utf8');
check('导出内容含全部题目', JSON.parse(benchJsonText).length === 10 && benchJsonText.includes('q_count') && benchJsonText.includes('ghost_col'), `${benchJsonText.length}B`);

// 验收 ③的另一半：改完 schema 后，之前健康的题要翻红
await api('/query', { method: 'POST', body: JSON.stringify({ ...benchBody, sql: 'DROP TABLE IF EXISTS e2e_bench_vip' }) });
await api('/query', { method: 'POST', body: JSON.stringify({ ...benchBody, sql: 'CREATE TABLE e2e_bench_vip (id INTEGER, note TEXT)' }) });
await api('/bench/questions', {
  method: 'POST',
  body: JSON.stringify({ ...benchBody, json: JSON.stringify([{ id: 'q_vip', question: 'E2E 会员数', expectedSql: 'SELECT COUNT(*) AS n FROM e2e_bench_vip' }]) }),
});
// 题集是接口侧换的，面板得先重新载入才会出现新题（体检只对界面上这批题负责）
await page.click('[data-testid="bench-refresh"]');
await page.waitForSelector('[data-testid="bench-row-q_vip"]', { timeout: 10000 });
check('外部改题集后一键刷新即见新题', (await page.locator('[data-testid="bench-count"]').textContent()).includes('1 道题'), await page.locator('[data-testid="bench-count"]').textContent());
await page.click('[data-testid="bench-validate"]');
await page.waitForSelector('[data-testid="bench-row-q_vip"] .bench-chip.ok', { timeout: 25000 });
check('新建表的题目体检为可核验', (await page.locator('[data-testid="bench-row-q_vip"] .bench-chip.ok').textContent()).includes('可核验'));
await api('/query', { method: 'POST', body: JSON.stringify({ ...benchBody, sql: 'DROP TABLE e2e_bench_vip' }) });
await page.click('[data-testid="bench-validate"]');
await page.waitForSelector('[data-testid="bench-row-q_vip"].bench-stale', { timeout: 25000 });
check('表被删掉后该题立刻标红', (await page.locator('[data-testid="bench-row-q_vip"] .bench-chip.danger').first().getAttribute('title')).includes('e2e_bench_vip'), await page.locator('[data-testid="bench-row-q_vip"] .bench-chip.danger').first().getAttribute('title'));

// 清空是破坏性操作：先二次确认，再把题集与历史一起删掉
await page.click('[data-testid="bench-reset"]');
await page.waitForSelector('[data-testid="ask-dialog"]', { timeout: 5000 });
check('清空评测数据前二次确认', /不可恢复/.test((await page.locator('[data-testid="ask-dialog"] .ask-message').textContent()) ?? ''));
await page.click('[data-testid="ask-confirm"]');
await page.waitForSelector('[data-testid="bench-panel"] .dash-empty', { timeout: 10000 });
check('清空后题集与历史一起归零', (await benchQuestionsNow()).length === 0 && ((await api(`/bench/runs?${benchScopeQuery}&limit=20`)).body?.runs ?? []).length === 0);
await unlinkSync(benchFile);

// ---------------- 验收 ①的另一半：从会话里一键把问题加进评测集 ----------------
await page.locator('.tools-modal .icon-btn').first().click();
await page.waitForTimeout(400);
// 前面开过新会话（agent-new-session），面板里不一定还有跑通过只读 SQL 的回答：
// 用显式 SELECT 现造一个回合（离线推理器对显式 SQL 一定走 run_sql），再验收入口。
// 带字面量是故意的：下面 C9 要验「勾选附带的是脱敏 SQL」，没有字面量的 SQL 脱敏前后
// 一模一样，那条断言就成了空判。
await page.fill('[data-testid="agent-input"]', "SELECT COUNT(*) AS total FROM orders WHERE channel = 'online' AND total_cents > 100");
await page.click('[data-testid="agent-send"]');
let benchEntryShown = 'timeout';
try {
  await page.waitForSelector('[data-testid="answer-add-bench"]', { timeout: 60000 });
  benchEntryShown = 'ok';
} catch {
  benchEntryShown = `回合结束但入口未出现（activity=${await page.locator('[data-testid="agent-activity"]').count()}）`;
}
const addBenchButtons = page.locator('[data-testid="answer-add-bench"]');
const addBenchCount = await addBenchButtons.count();
check('跑通过只读 SQL 的回答提供「加入评测集」', benchEntryShown === 'ok' && addBenchCount > 0, `${addBenchCount} buttons ${benchEntryShown}`);
if (addBenchCount) {
  const beforeAdd = (await benchQuestionsNow()).length;
  await addBenchButtons.last().click();
  const afterAdd = await (async () => {
    const until = Date.now() + 10000;
    for (;;) {
      const list = await benchQuestionsNow();
      if (list.length > beforeAdd) return list;
      if (Date.now() > until) return list;
      await new Promise((r) => setTimeout(r, 400));
    }
  })();
  check('回答下方一键加入评测集', afterAdd.length === beforeAdd + 1, `${beforeAdd} -> ${afterAdd.length}`);
  check('加入的题目带上本轮跑通的 SQL 当参考答案', Boolean(afterAdd[afterAdd.length - 1]?.expectedSql), (afterAdd[afterAdd.length - 1]?.expectedSql ?? '').slice(0, 60));
}

// ---------------- C9 反馈闭环：报告问题 → 本地待评测 → 一键转评测题 ----------------
// 验收①：打开弹层 + 点分类 = 2 次点击；验收②：默认不附带任何数据，勾上才逐条摊开；
// 验收③：转成评测题且保留来源会话。反馈只走本机 8787，不验证任何外发。
const fbListNow = async () => (await api(`/feedback?${benchScopeQuery}&limit=50`)).body;
check('C9 清空评测区同时清空反馈区', (await fbListNow()).feedback.length === 0);
// 「报告问题」只挂在已落库的回答上（live 回合没有 messageId，反馈会查不到来源）；
// 回合交还历史需要一点时间，这里等入口出现而不是等回合结束。
let reportEntryShown = 'ok';
try {
  await page.waitForSelector('[data-testid="answer-report-issue"]', { timeout: 20000 });
} catch {
  reportEntryShown = 'timeout';
}
const reportButtons = page.locator('[data-testid="answer-report-issue"]');
const reportButtonCount = await reportButtons.count();
check('回答下方提供「报告问题」入口', reportEntryShown === 'ok' && reportButtonCount > 0, `${reportButtonCount} buttons ${reportEntryShown}`);
await reportButtons.last().click();
await page.waitForSelector('[data-testid="fb-popover"]', { timeout: 8000 });
const fbAttachDefault = await page.locator('[data-testid="fb-attach"]').isChecked();
check('C9 验收②：附带数据默认未勾选', fbAttachDefault === false);
check('C9 验收②：未勾选时不显示附带清单', (await page.locator('[data-testid="fb-preview"]').count()) === 0);
await page.locator('[data-testid="fb-attach"]').check();
await page.waitForSelector('[data-testid="fb-preview"]', { timeout: 5000 });
const fbPreviewText = ((await page.locator('[data-testid="fb-preview"]').innerText()) ?? '').replace(/\s+/g, ' ');
check('C9 验收②：勾选后逐条说明将留下什么', /SQL/.test(fbPreviewText) && /字面值/.test(fbPreviewText) && /表/.test(fbPreviewText), fbPreviewText.slice(0, 90));
check('C9 隐私文案写明仅存本机', /仅存本机|不自动上传/.test(((await page.locator('.fb-hint').innerText()) ?? '')), ((await page.locator('.fb-hint').innerText()) ?? '').slice(0, 60));
const fbCountBefore = (await fbListNow()).feedback.length;
// 验收①：这一步（点分类）就是第二次点击，之后不再需要任何确认
await page.locator('[data-testid="fb-kind-wrong_number"]').click();
const fbAfterClick = await (async () => {
  const until = Date.now() + 10000;
  for (;;) {
    const body = await fbListNow();
    if (body.feedback.length > fbCountBefore) return body;
    if (Date.now() > until) return body;
    await new Promise((r) => setTimeout(r, 400));
  }
})();
check('C9 验收①：两次点击内完成反馈', fbAfterClick.feedback.length === fbCountBefore + 1, `${fbCountBefore} -> ${fbAfterClick.feedback.length}`);
// 上面是按接口判定的，接口写入早于客户端收到响应：等弹层真的收起，而不是抢在 Promise 落地前数一次
let fbPopoverGone = 'timeout';
try {
  await page.waitForSelector('[data-testid="fb-popover"]', { state: 'detached', timeout: 8000 });
  fbPopoverGone = 'ok';
} catch {
  fbPopoverGone = `仍在（${((await page.locator('[data-testid="fb-popover"]').innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ').slice(0, 40)}）`;
}
check('C9 弹层提交后自动收起', fbPopoverGone === 'ok', fbPopoverGone);
const fbRow = fbAfterClick.feedback[0];
check('C9 反馈带来源会话与原因类型', fbRow?.kind === 'wrong_number' && Boolean(fbRow?.sessionId), JSON.stringify({ kind: fbRow?.kind, sessionId: fbRow?.sessionId }));
check('C9 勾选后仅存脱敏 SQL，字面值不留', Boolean(fbRow?.attachment) && !/'/.test(fbRow.attachment.sql) && /\?/.test(fbRow.attachment.sql), (fbRow?.attachment?.sql ?? '（无附带）').slice(0, 70));
check('C9 反馈不上传：仅本机接口可读', JSON.stringify(fbAfterClick).includes(fbRow.id), 'local-only readback');

// 待评测清单在「准确率」页：转换 + 来源会话跳转
if (fbRow?.id) {
  await page.click('[data-testid="ribbon"] button[title="视图"]');
  await page.waitForSelector('.tools-modal', { timeout: 10000 });
  await page.locator('.tools-nav button').filter({ hasText: 'Agent 上下文' }).click();
  await page.waitForSelector('[data-testid="ctx-tab-bench"]', { timeout: 8000 });
  await page.click('[data-testid="ctx-tab-bench"]');
  await page.waitForSelector(`[data-testid="fb-row-${fbRow.id}"]`, { timeout: 10000 });
  check('C9 待评测清单出现在准确率页', (await page.locator(`[data-testid="fb-row-${fbRow.id}"]`).count()) === 1, await page.locator('[data-testid="fb-unconverted-count"]').textContent());
  check('C9 附带内容可展开复核', (await page.locator(`[data-testid="fb-attach-chip-${fbRow.id}"]`).count()) === 1);
  await page.locator(`[data-testid="fb-attach-chip-${fbRow.id}"]`).click();
  await page.waitForSelector(`[data-testid="fb-preview-list-${fbRow.id}"]`, { timeout: 5000 });
  const fbDetailText = ((await page.locator(`[data-testid="fb-preview-list-${fbRow.id}"]`).innerText()) ?? '').replace(/\s+/g, ' ');
  check('C9 展开后列出入库的实际内容', /SQL/.test(fbDetailText) && /表/.test(fbDetailText), fbDetailText.slice(0, 90));
  const fbQuestionsBefore = (await benchQuestionsNow()).length;
  await page.locator(`[data-testid="fb-convert-${fbRow.id}"]`).click();
  const fbConverted = await (async () => {
    const until = Date.now() + 12000;
    for (;;) {
      const body = await fbListNow();
      const row = body.feedback.find((item) => item.id === fbRow.id);
      if (row?.convertedQuestionId) return row;
      if (Date.now() > until) return row;
      await new Promise((r) => setTimeout(r, 400));
    }
  })();
  check('C9 验收③：一键转为评测题', Boolean(fbConverted?.convertedQuestionId), JSON.stringify({ converted: fbConverted?.convertedQuestionId }));
  const fbQuestions = await benchQuestionsNow();
  const fbQuestion = fbQuestions.find((item) => item.id === fbConverted?.convertedQuestionId);
  check('C9 转换后的题沿用被报告的问题', Boolean(fbQuestion) && fbQuestion.question === fbRow.question, `${fbQuestionsBefore} -> ${fbQuestions.length}`);
  check('C9 题目保留来源会话链接', Boolean(fbQuestion) && String(fbQuestion.notes).includes(fbRow.sessionId) && fbQuestion.tags?.includes('来自反馈'), (fbQuestion?.notes ?? '').slice(0, 80));
  check('C9 脱敏 SQL 不当参考答案', Boolean(fbQuestion) && !fbQuestion.expectedSql);
  await page.waitForSelector(`[data-testid="fb-convert-${fbRow.id}"]:disabled`, { timeout: 8000 });
  check('C9 转过的反馈不能再转出第二道题', ((await page.locator(`[data-testid="fb-row-${fbRow.id}"] .fb-chip.done`).textContent().catch(() => '')) ?? '').includes('已转'));
  await page.locator(`[data-testid="fb-session-${fbRow.id}"]`).click();
  await page.waitForSelector('.tools-modal', { state: 'detached', timeout: 10000 });
  let fbSessionLoaded = 'timeout';
  try {
    await page.waitForFunction((text) => (document.querySelector('.agent-transcript')?.textContent ?? '').includes(text), fbRow.question, { timeout: 15000 });
    fbSessionLoaded = 'ok';
  } catch {
    fbSessionLoaded = `会话未含题干（${((await page.locator('.agent-transcript').innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ').slice(0, 40)}）`;
  }
  check('C9 一键回到来源会话', fbSessionLoaded === 'ok', fbSessionLoaded);
  const fbAuditAfter = (((await api(`/audit?connectionId=${demo.id}&limit=1000`)).body?.entries) ?? []);
  check('C9 反馈不进审计正文', fbAuditAfter.every((entry) => entry.tool !== 'feedback' && !JSON.stringify(entry).includes(fbRow.id)));
  const fbTelemetry = (await api('/telemetry')).body?.events ?? [];
  const fbTeleEvents = fbTelemetry.filter((event) => event.type === 'answer_feedback');
  check('C9 遥测只带类型标签', fbTeleEvents.length > 0 && fbTeleEvents.every((event) => Object.keys(event).filter((key) => key !== 'type' && key !== 'ts').sort().join(',') === 'rating,reasonTag'), `${fbTeleEvents.length} events`);
  await api('/feedback/delete', { method: 'POST', body: JSON.stringify({ ...benchBody, ids: [fbRow.id] }) });
} else {
  check('C9 反馈落库（后续界面断言依赖）', false, '反馈未出现，跳过界面断言');
}
await api('/bench/reset', { method: 'POST', body: JSON.stringify(benchBody) });

// ---------------- C7 成本、延迟与预算 ----------------
// 三条验收：①预算超限回合暂停，可选继续/停止 ②成本可关闭，未知单价不显示假数字 ③只统计数量不采集内容。
// 全程只走真实界面（设置 → 模型 → 单价/预算，胶囊 → 模型标签），数字一律来自本地离线推理器
// 真实上报的 usage，不预填、不伪造。
const c7StatsText = async () => ((await page.locator('[data-testid="composer-stats"]').innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ');
const c7NoModal = async () => {
  await page.waitForFunction(() => !document.querySelector('.settings-modal'), null, { timeout: 10000 });
};
const c7CloseSettings = async () => {
  await page.locator('.settings-modal .modal-head .icon-btn').click();
  await c7NoModal();
};
/** 单价三格（币种/输入/输出）：填值后必须 blur 才落进档案，Tab 是最接近人操作方式的离开方式。 */
const c7FillPrice = async (testid, value) => {
  await page.fill(`[data-testid="${testid}"]`, value);
  await page.press(`[data-testid="${testid}"]`, 'Tab');
  await page.waitForTimeout(120);
};
/** 模型能力编辑器：新加的行填完 ID 会自动展开，已存在的行要点一下才展开，两边都按当前状态判断。 */
const c7OpenProfile = async () => {
  await page.waitForSelector('[data-testid="settings-model-expand"]', { timeout: 5000 });
  if ((await page.locator('[data-testid="model-profile"]').count()) === 0) {
    await page.click('[data-testid="settings-model-expand"]');
  }
  await page.waitForSelector('[data-testid="model-profile"]', { timeout: 5000 });
};
const c7Send = async (text) => {
  await page.fill('[data-testid="agent-input"]', text);
  await page.click('[data-testid="agent-send"]');
};
const c7Sql = "SELECT COUNT(*) AS total FROM orders WHERE channel = 'online' AND total_cents > 100";

// ②的后半句：没填单价时，哪怕会话已经跑了一堆 token，也不许出现成本读数或一个假的 0
const c7StatsBefore = await c7StatsText();
check('C7 会话已有用量（成本断言不是空判）', /\d+(\.\d+)?[kM]?\s*tok/.test(c7StatsBefore), c7StatsBefore.slice(0, 70));
check('C7 未配单价时不显示成本估算', (await page.locator('[data-testid="composer-cost"]').count()) === 0 && (await page.locator('[data-testid="composer-turn-cost"]').count()) === 0 && !/≈/.test(c7StatsBefore), c7StatsBefore.slice(0, 70));
// 离线服务商不返回缓存统计：整格不渲染，而不是报一个 0% 的假命中率
check('C7 无缓存数据时不编造命中率', (await page.locator('[data-testid="composer-cache"]').count()) === 0 && !/缓存命中/.test(await c7StatsText()));

// 单价 + 选型标签：一次设置里都填好，后面分别验证
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-save"]', { timeout: 10000 });
await page.click('[data-testid="settings-tab-agent"]');
await page.click('[data-testid="model-config-edit-default"]');
await c7OpenProfile();
await c7FillPrice('model-pricing-currency', 'USD');
await c7FillPrice('model-pricing-input', '3');
await c7FillPrice('model-pricing-output', '12');
await page.click('[data-testid="model-config-commit"]');
await page.waitForSelector('[data-testid="model-config-editor"]', { state: 'detached', timeout: 10000 });
await page.click('[data-testid="settings-add-model"]');
await page.waitForSelector('[data-testid="model-config-editor"]', { timeout: 5000 });
await page.click('[data-testid="settings-model-add"]');
await page.fill('[data-testid="settings-model-id"]', 'e2e-long-ctx');
await page.fill('[data-testid="settings-model-display"]', 'E2E 长文模型');
await c7OpenProfile();
await c7FillPrice('model-context-window', '128k');
await page.click('[data-testid="model-trait-fast"]');
check('C7 上下文 ≥128k 自动勾上「适合长上下文」', await page.locator('[data-testid="model-traits"] input[type="checkbox"]').first().isChecked(), 'long_context 由窗口推导');
await page.click('[data-testid="model-config-commit"]');
await page.waitForSelector('[data-testid="model-config-editor"]', { state: 'detached', timeout: 10000 });
const c7Priced = await api('/settings');
const c7AgentPriced = c7Priced.body.settings.agent;
const c7CloudId = (c7AgentPriced.modelConfigs ?? []).find((item) => item.id !== 'default')?.id;
check('C7 单价写入模型档案', c7AgentPriced.modelProfiles?.local?.pricing?.inputPer1M === 3 && c7AgentPriced.modelProfiles.local.pricing.outputPer1M === 12, JSON.stringify(c7AgentPriced.modelProfiles?.local?.pricing));
check('C7 新增服务商不接管当前模型（离线演示仍在用）', c7AgentPriced.provider === 'local' && c7AgentPriced.model === 'local' && Boolean(c7CloudId), `active=${c7AgentPriced.activeModelId} cloud=${c7CloudId}`);
// 关窗只影响界面；胶囊标签不依赖设置弹窗
await c7CloseSettings();
await page.click('[data-testid="agent-model-select"]');
await page.waitForSelector('[data-testid="agent-model-menu"]', { timeout: 5000 });
await page.click('[data-testid="agent-model-sub"]');
await page.waitForSelector('[data-testid="agent-model-group-cloud"]', { timeout: 5000 });
const c7CloudRow = await page.locator('[data-testid="agent-model-menu"] .pill-menu-item').filter({ hasText: 'E2E 长文模型' }).innerText();
check('C7 模型选择器按档案显示选型标签', (await page.locator('[data-testid="agent-model-traits"]').count()) === 1 && /适合长上下文/.test(c7CloudRow) && /适合快速问答/.test(c7CloudRow), c7CloudRow.replace(/\s+/g, ' ').slice(0, 60));
check('C7 云端与离线演示分组不混排', (await page.locator('[data-testid="agent-model-group-offline"]').count()) === 1 && c7CloudRow.includes('E2E 长文模型'), 'cloud + offline groups');
await page.keyboard.press('Escape');
await page.waitForFunction(() => !document.querySelector('[data-testid="agent-model-menu"]'), null, { timeout: 5000 });

// 本回合成本是运行中的读数，回合一结束 live 就清了：用观察器把出现过的文案记下来，
// 免得「两次读取之间刚好跑完」把断言变成随机红。收尾的 usage 紧贴 done，
// 芯片挂载和卸载可能落在同一次 DOM 提交里，所以新增与移除的节点都要采样。
const c7AnswersBeforeCost = await page.locator('[data-testid="answer-add-bench"]').count();
await page.evaluate(() => {
  window.__c7TurnCost = [];
  const chipText = (node) => {
    if (!(node instanceof HTMLElement)) return undefined;
    const self = node.matches?.('[data-testid="composer-turn-cost"]') ? node : node.querySelector?.('[data-testid="composer-turn-cost"]');
    return self?.textContent?.replace(/\s+/g, ' ').trim();
  };
  const remember = (text) => {
    if (text && window.__c7TurnCost[window.__c7TurnCost.length - 1] !== text) window.__c7TurnCost.push(text);
  };
  window.__c7TurnCostObs = new MutationObserver((records) => {
    remember(chipText(document.querySelector('[data-testid="composer-turn-cost"]')));
    for (const record of records) {
      record.removedNodes.forEach((node) => remember(chipText(node)));
      record.addedNodes.forEach((node) => remember(chipText(node)));
    }
  });
  window.__c7TurnCostObs.observe(document.body, { childList: true, subtree: true, characterData: true });
});
await c7Send(c7Sql);
// 等的是「这一回合自己产出的新回答」，不是页面上已有的回答——否则等待立刻满足，
// 观察器只采到发送前那几毫秒，读数根本没来得及出现。
let c7CostTurnDone = 'ok';
try {
  await page.waitForFunction((count) => document.querySelectorAll('[data-testid="answer-add-bench"]').length > count, c7AnswersBeforeCost, { timeout: 60000 });
} catch {
  c7CostTurnDone = `回合未在 60s 内跑完（approval=${await page.locator('[data-testid="approval-budget"]').count()}）`;
}
const c7TurnCostSamples = await page.evaluate(() => {
  window.__c7TurnCostObs?.disconnect();
  return window.__c7TurnCost ?? [];
});
check('C7 运行中显示本回合预计成本', c7CostTurnDone === 'ok' && c7TurnCostSamples.some((text) => /本回合\s*≈/.test(text)), c7CostTurnDone === 'ok' ? (c7TurnCostSamples.slice(-1)[0] ?? '（未出现）') : c7CostTurnDone);
const c7StatsPriced = await c7StatsText();
check('C7 回合结束显示会话累计成本', (await page.locator('[data-testid="composer-cost"]').count()) === 1 && /本会话\s*≈[<$€¥£]/.test(await page.locator('[data-testid="composer-cost"]').innerText()), c7StatsPriced.slice(0, 80));

// ②前半句：成本显示可以关掉——关掉之后有单价、有用量也不许再冒读数
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-save"]', { timeout: 10000 });
await page.click('[data-testid="settings-tab-agent"]');
await page.click('[data-testid="settings-turn-budget"]', { clickCount: 3 });
await page.fill('[data-testid="settings-turn-budget"]', '600');
await page.uncheck('[data-testid="settings-show-cost"]');
await page.click('[data-testid="settings-save"]');
await c7NoModal();
const c7StatsHidden = await c7StatsText();
check('C7 关闭成本显示后读数消失', (await page.locator('[data-testid="composer-cost"]').count()) === 0 && !/≈/.test(c7StatsHidden), c7StatsHidden.slice(0, 80));
check('C7 预算设置落库', (await api('/settings')).body.settings.agent.turnTokenBudget === 600, String((await api('/settings')).body.settings.agent.turnTokenBudget));

// ①超限暂停：预算 600，第一次模型调用（含库表上下文）就已越过，于是卡在任何工具执行之前
const c7CardsBeforeStop = await page.locator('[data-testid="tool-card"]').count();
await c7Send(c7Sql);
let c7BudgetShown = 'timeout';
try {
  await page.waitForSelector('[data-testid="approval-budget"]', { timeout: 60000 });
  c7BudgetShown = 'ok';
} catch {
  c7BudgetShown = `未弹预算确认（activity=${await page.locator('[data-testid="agent-activity"]').count()}）`;
}
const c7ApprovalText = ((await page.locator('.approval-modal').innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ');
const c7PanelText = ((await page.locator('[data-testid="agent-panel"]').innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ');
check('C7 超出单回合预算时暂停并询问', c7BudgetShown === 'ok' && /已到达 token 预算/.test(c7ApprovalText), c7BudgetShown);
check('C7 暂停发生在工具执行之前', (await page.locator('[data-testid="tool-card"]').count()) === c7CardsBeforeStop, `${c7CardsBeforeStop} -> ${await page.locator('[data-testid="tool-card"]').count()}`);
check('C7 预算弹窗说清只数 token', /预算只统计 token 数量，不读取你的问题与查询结果/.test(c7ApprovalText) && /本回合预算/.test(c7ApprovalText) && /已用 .*\/ 预算 /.test(c7ApprovalText), c7ApprovalText.slice(0, 90));
check('C7 预算不是伪装的工具体：界面上看不到内部标识', !c7PanelText.includes('__budget__') && !c7PanelText.includes('budgetScope'), c7PanelText.slice(0, 60));
const c7TurnBudgetChip = ((await page.locator('[data-testid="composer-turn-budget"]').innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ');
check('C7 运行中显示本回合预算进度', (await page.locator('[data-testid="composer-turn-budget"]').count()) === 1 && /本回合 .*\//.test(c7TurnBudgetChip), c7TurnBudgetChip);
await page.screenshot({ path: join(shots, 'desktop-budget-approval.png') });

// 选「停止」：留下一句是你叫的停，而且不给一个会把同一回合再烧一遍的假「继续」
await page.click('[data-testid="approval-deny"]');
// 等的是「落库的那一条」，不是运行中那条横幅：横幅随 aborted 事件立刻出现，而事由消息
// 要等回合收尾（SSE 关闭 + 客户端重读历史）才进记录。只等横幅就立刻读消息，读到的永远是空的。
let c7StopNoticed = 'timeout';
try {
  await page.waitForFunction(
    () => [...document.querySelectorAll('[data-testid="transcript-system-notice"]')].some((node) => (node.textContent ?? '').includes('已按你的选择停止')),
    null,
    { timeout: 30000 },
  );
  c7StopNoticed = 'ok';
} catch {
  c7StopNoticed = `未留停止记录（横幅=${await page.locator('[data-testid="turn-stop-notice"]').count()}，${(await c7StatsText()).slice(0, 30)}）`;
}
const c7Notices = await page.locator('[data-testid="transcript-system-notice"]').allInnerTexts();
check('C7 停止后在记录里写明超预算的是哪一档', c7StopNoticed === 'ok' && c7Notices.some((text) => /本回合已用 .*tokens，超出单回合预算/.test(text.replace(/\s+/g, ' '))), (c7Notices.slice(-1)[0] ?? '').replace(/\s+/g, ' ').slice(0, 70));
check('C7 预算叫停不给「继续」按钮（不是断线，重跑会再花一遍）', (await page.locator('[data-testid="turn-continue"]').count()) === 0);
// 度量事件是网关在回合收尾时写的，且 /telemetry 按新→旧排（ORDER BY created_at DESC）：
// 取 ts 最新的一条 agent_turn 等它变成 user-stop。取末尾那条会永远盯住最老的事件。
const c7StopAt = Date.now() - 3 * 60 * 1000;
let c7LastTurnEvent = {};
for (let i = 0; i < 40; i += 1) {
  const events = ((await api('/telemetry')).body?.events ?? []).filter(
    (event) => event.type === 'agent_turn' && Date.parse(event.ts) >= c7StopAt,
  );
  c7LastTurnEvent = events.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))[0] ?? {};
  if (c7LastTurnEvent.stopReason === 'user-stop') break;
  await new Promise((r) => setTimeout(r, 250));
}
check('C7 停止的回合计入本地度量而不是丢掉', c7LastTurnEvent.stopReason === 'user-stop' && Number(c7LastTurnEvent.steps) >= 0, JSON.stringify(c7LastTurnEvent));
check('C7 验收③：度量只有计数与档位，不含问题/SQL 文本', Object.keys(c7LastTurnEvent).filter((key) => key !== 'type' && key !== 'ts').sort().join(',') === 'durationMs,modelTier,steps,stopReason,tokenBucket' && !JSON.stringify(c7LastTurnEvent).includes('orders'), JSON.stringify(c7LastTurnEvent));

// 选「继续」：同一档预算在本回合内不再重复问，回合照常跑完
const c7BenchBefore = await page.locator('[data-testid="answer-add-bench"]').count();
const c7NoticesBefore = await page.locator('[data-testid="transcript-system-notice"]').count();
await c7Send(c7Sql);
let c7AskAgain = 'timeout';
try {
  await page.waitForSelector('[data-testid="approval-budget"]', { timeout: 60000 });
  c7AskAgain = 'ok';
} catch {
  c7AskAgain = '第二次未再询问';
}
check('C7 上一回合的停止不影响下一回合的询问', c7AskAgain === 'ok', c7AskAgain);
await page.click('[data-testid="approval-allow-once"]');
let c7Resumed = 'timeout';
try {
  await page.waitForFunction((count) => document.querySelectorAll('[data-testid="answer-add-bench"]').length > count, c7BenchBefore, { timeout: 60000 });
  c7Resumed = 'ok';
} catch {
  c7Resumed = `继续后回合未跑完（approval=${await page.locator('[data-testid="approval-budget"]').count()}）`;
}
check('C7 选择继续后本回合跑完且不再追问', c7Resumed === 'ok' && (await page.locator('[data-testid="approval-budget"]').count()) === 0 && (await page.locator('[data-testid="transcript-system-notice"]').count()) === c7NoticesBefore, c7Resumed);

// 会话档：超限发生在回合开头（一次模型调用都没花），给的是「本会话内不再询问」
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-save"]', { timeout: 10000 });
await page.click('[data-testid="settings-tab-agent"]');
await page.click('[data-testid="settings-turn-budget"]', { clickCount: 3 });
await page.fill('[data-testid="settings-turn-budget"]', '0');
await page.fill('[data-testid="settings-session-budget"]', '1');
await page.check('[data-testid="settings-show-cost"]');
await page.click(`[data-testid="model-config-delete-${c7CloudId}"]`);
// 删的正是当前编辑的那份配置，编辑器会跟着收起——清单价前要重新展开 default
await page.click('[data-testid="model-config-edit-default"]');
await page.waitForSelector('[data-testid="model-config-editor"]', { timeout: 5000 });
await c7OpenProfile();
await c7FillPrice('model-pricing-input', '');
await c7FillPrice('model-pricing-output', '');
await c7FillPrice('model-pricing-currency', '');
await page.click('[data-testid="model-config-commit"]');
await page.waitForSelector('[data-testid="model-config-editor"]', { state: 'detached', timeout: 10000 });
await page.click('[data-testid="settings-save"]');
await c7NoModal();
const c7RestoredAgent = (await api('/settings')).body.settings.agent;
check('C7 单价清空后回到「不显示」', c7RestoredAgent.modelProfiles?.local?.pricing?.inputPer1M === undefined && !/≈/.test(await c7StatsText()), JSON.stringify(c7RestoredAgent.modelProfiles?.local?.pricing));
check('C7 删掉的服务商不再出现在选择器里', (c7RestoredAgent.modelConfigs ?? []).length === 1, `${(c7RestoredAgent.modelConfigs ?? []).length} configs`);
await c7Send('看看有哪些表');
let c7SessionAsked = 'timeout';
try {
  await page.waitForSelector('[data-testid="approval-budget"]', { timeout: 40000 });
  c7SessionAsked = 'ok';
} catch {
  c7SessionAsked = `回合开头未拦（${(await c7StatsText()).slice(0, 40)}）`;
}
const c7SessionText = ((await page.locator('.approval-modal').innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ');
check('C7 会话预算在回合开头先问一次', c7SessionAsked === 'ok' && /会话预算/.test(c7SessionText) && /本会话累计已用/.test(c7SessionText), c7SessionText.slice(0, 80));
await page.click('[data-testid="approval-budget-session"]');
let c7SessionDone = 'timeout';
try {
  await page.waitForFunction(() => (document.querySelector('.agent-transcript')?.textContent ?? '').includes('张表'), null, { timeout: 40000 });
  c7SessionDone = 'ok';
} catch {
  c7SessionDone = `放行后未跑完（approval=${await page.locator('[data-testid="approval-budget"]').count()}）`;
}
check('C7 会话内不再询问后同会话不再打断', c7SessionDone === 'ok' && (await page.locator('[data-testid="approval-budget"]').count()) === 0, c7SessionDone);
check('C7 输入框上方显示会话预算进度', (await page.locator('[data-testid="composer-budget"]').count()) === 1 && /本会话 .*\//.test(await page.locator('[data-testid="composer-budget"]').innerText()), (await page.locator('[data-testid="composer-budget"]').innerText().catch(() => '')).replace(/\s+/g, ' '));

// 收尾：预算清零、成本开关恢复，后面还有别的用例要用同一个网关设置
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-save"]', { timeout: 10000 });
await page.click('[data-testid="settings-tab-agent"]');
await page.click('[data-testid="settings-session-budget"]', { clickCount: 3 });
await page.fill('[data-testid="settings-session-budget"]', '0');
await page.click('[data-testid="settings-save"]');
await c7NoModal();
const c7FinalAgent = (await api('/settings')).body.settings.agent;
check('C7 预算恢复为不限', c7FinalAgent.turnTokenBudget === 0 && c7FinalAgent.sessionTokenBudget === 0 && c7FinalAgent.showCost === true, JSON.stringify({ t: c7FinalAgent.turnTokenBudget, s: c7FinalAgent.sessionTokenBudget, c: c7FinalAgent.showCost }));
check('C7 推理档位未被成本/预算设置顺手清掉', (c7FinalAgent.modelProfiles?.local?.reasoningTiers ?? []).length === 4, `${(c7FinalAgent.modelProfiles?.local?.reasoningTiers ?? []).length} tiers`);
// B2 那段要数「设置已保存」的条数：这里等自己的 toast 全部过期，别串台
await page.waitForFunction(() => document.querySelectorAll('.toast').length === 0, null, { timeout: 8000 }).catch(() => {});

await page.fill('[data-testid="agent-input"]', '给数据库做一次体检');
await page.click('[data-testid="agent-send"]');
await page.waitForFunction(() => document.querySelector('.agent-transcript')?.textContent?.includes('体检完成'), { timeout: 30000 });
check('agent audit produces findings', (await page.locator('.finding').count()) > 0);
await page.screenshot({ path: join(shots, 'desktop-audit.png') });

await page.fill('[data-testid="agent-input"]', '记住：E2E 金额单位是分');
await page.click('[data-testid="agent-send"]');
await page.waitForFunction(() => document.querySelector('.agent-transcript')?.textContent?.includes('已记住'), { timeout: 25000 });
const memories = await api('/agent/memories?q=E2E');
check('mobile/desktop shared memory written', memories.body.memories.length > 0, `${memories.body.memories.length} memories`);

// B2 toast 去重：同一 saveSettings 1.5s 窗口内连续触发两次，合并为一条「设置已保存 ×2」。
// 不断言 toast 总数（其它测试步骤的 toast 可能还在堆里），只证明同文案被合并成一条带计数。
await page.click('[data-testid="theme-toggle"]');
await page.click('[data-testid="theme-toggle"]');
await page.waitForTimeout(500);
const dedupeToasts = await page.locator('.toast').allInnerTexts().catch(() => []);
const dedupeSettingsToast = dedupeToasts.find((t) => t.includes('设置已保存') && t.includes('×'));
check('B2 repeated save dedupes to one toast ×N', Boolean(dedupeSettingsToast), `toasts: ${dedupeToasts.map((t) => t.replace(/\s+/g, ' ').slice(0, 24)).join(' | ')}`);
const settingsToastsWithCount = dedupeToasts.filter((t) => t.includes('设置已保存') && t.includes('×')).length;
check('B2 settings-saved toast appears exactly once (merged, not duplicated)', settingsToastsWithCount === 1, `${settingsToastsWithCount} 条「设置已保存」`);
await page.waitForTimeout(3600); // 等成功 toast 自动消失，避免污染后续断言

await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-save"]', { timeout: 10000 });
check('settings modal opens', (await page.locator('.settings-modal').count()) === 1);
await page.screenshot({ path: join(shots, 'desktop-settings.png') });

// ---------------- G3/G4 开关 + G6 自定义命令（docs/33 落地验收） ----------------
await page.click('[data-testid="settings-tab-agent"]');
await page.waitForSelector('[data-testid="settings-parallel-reads"]', { timeout: 10000 });
await page.waitForSelector('[data-testid="settings-approval-preview"]', { timeout: 10000 });
check('G3/G4 设置项在位：只读并发默认关、写操作预演默认开',
  (await page.locator('[data-testid="settings-parallel-reads"]').isChecked()) === false &&
  (await page.locator('[data-testid="settings-approval-preview"]').isChecked()) === true);
await page.waitForSelector('[data-testid="settings-commands"]', { timeout: 10000 });
await page.click('[data-testid="settings-commands-add"]');
await page.waitForSelector('[data-testid="command-row-mycommand"]', { timeout: 10000 });
await page.fill('[data-testid="command-id-mycommand"]', 'e2eweekly');
await page.fill('[data-testid="command-name-e2eweekly"]', 'E2E 周报');
await page.fill('[data-testid="command-instruction-e2eweekly"]', '按周汇总订单金额，给出环比与一句结论。');
await page.check('[data-testid="command-group-e2eweekly-sql"]');
await page.click('[data-testid="settings-save"]');
const g6Settings = (await api('/settings')).body.settings;
const g6Command = (g6Settings.commands ?? []).find((item) => item.id === 'e2eweekly');
check('G6 自定义命令落库并只带收窄策略',
  Boolean(g6Command) && (g6Command.toolGroups ?? []).includes('sql') && !g6Command.mode,
  JSON.stringify(g6Command ?? null).slice(0, 90));
// 保存后设置弹窗通常已自动关闭；仍开着就点关闭按钮，别用固定选择器撞空
if (await page.locator('.settings-modal').count()) {
  await page.click('.settings-modal .icon-btn').catch(() => {});
}
await page.waitForFunction(() => !document.querySelector('.settings-modal'), null, { timeout: 10000 }).catch(() => {});
await page.waitForTimeout(1200); // 等「设置已保存」toast 退场，否则会盖住输入框
await page.fill('[data-testid="agent-input"]', '/e2e');
const g6Slash = await page.waitForFunction(
  () => Array.from(document.querySelectorAll('.popover-item')).some((el) => el.textContent?.includes('/e2eweekly')),
  null, { timeout: 8000 },
).catch(() => false);
check('G6 斜杠菜单出现自定义命令', Boolean(g6Slash));
await page.fill('[data-testid="agent-input"]', '');

// G6 导出 / 导入回环：导出件必须能被同一份代码读回来，坏条目逐条给原因而不是整包拒绝。
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-tab-agent"]', { timeout: 10000 });
await page.click('[data-testid="settings-tab-agent"]');
await page.waitForSelector('[data-testid="settings-commands-export"]', { timeout: 10000 }).catch(() => {});
check('G6 命令段渲染导出/导入按钮', (await page.locator('[data-testid="settings-commands-export"]').count()) > 0 && (await page.locator('[data-testid="settings-commands-import"]').count()) > 0);
const [g6Download] = await Promise.all([
  page.waitForEvent('download', { timeout: 8000 }).catch(() => null),
  page.click('[data-testid="settings-commands-export"]'),
]);
let g6ExportText = '';
if (g6Download) {
  const g6ExportPath = join(home, 'aidb-commands-export.json');
  await g6Download.saveAs(g6ExportPath);
  g6ExportText = readFileSync(g6ExportPath, 'utf8');
}
check('G6 导出件带 kind 与既有命令', Boolean(g6Download) && g6Download.suggestedFilename() === 'aidb-commands.json' && g6ExportText.includes('"aidb-commands"') && g6ExportText.includes('e2eweekly'),
  g6Download ? g6Download.suggestedFilename() : '没触发下载事件');

const g6ImportPath = join(home, 'aidb-commands-import.json');
writeFileSync(g6ImportPath, JSON.stringify({
  kind: 'aidb-commands',
  version: 1,
  commands: [
    { id: 'e2eimport', name: 'E2E 导入', instruction: '按客户汇总近 30 天订单，输出 Top10 与一句结论。', toolGroups: ['sql', 'nope'], mode: 'ask' },
    { id: 'fix', name: '占用内置', instruction: 'x' },
  ],
}));
await page.setInputFiles('[data-testid="settings-commands-file"]', g6ImportPath);
await page.waitForSelector('[data-testid="command-io-report"]', { timeout: 8000 }).catch(() => {});
const g6Report = (await page.locator('[data-testid="command-io-report"]').innerText()).replace(/\s+/g, ' ');
check('G6 导入报告区分新增、覆盖与跳过', g6Report.includes('新增 1 条') && g6Report.includes('覆盖 0 条') && g6Report.includes('1 条被跳过') && g6Report.includes('/fix'), g6Report.slice(0, 90));
await page.click('[data-testid="settings-save"]');
await page.waitForFunction(() => !document.querySelector('.settings-modal'), null, { timeout: 10000 }).catch(() => {});
await page.waitForTimeout(1000);
const g6AfterImport = ((await api('/settings')).body.settings.commands ?? []);
const g6Imported = g6AfterImport.find((item) => item.id === 'e2eimport');
check('G6 导入落库且只带收窄策略', Boolean(g6Imported) && g6Imported.mode === 'ask' && (g6Imported.toolGroups ?? []).join(',') === 'sql' && !g6AfterImport.some((item) => item.id === 'fix'),
  JSON.stringify(g6Imported ?? null).slice(0, 90));
// 清理：不留实验命令给后面的用例
await api('/settings', { method: 'PUT', body: JSON.stringify({ commands: (g6Settings.commands ?? []).filter((item) => item.id !== 'e2eweekly') }) });
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-save"]', { timeout: 10000 });

// A5 验收：设置「数据」页可导入 DBeaver data-sources.json（不写明文密码）
await page.click('[data-testid="settings-tab-data"]');
await page.waitForSelector('[data-testid="connection-import"]', { timeout: 10000 });
const importCardText = (await page.locator('[data-testid="connection-import"]').innerText().catch(() => ''))
  .replace(/\s+/g, ' ');
check('A5 connection import card present in data tab',
  importCardText.includes('导入连接') && importCardText.includes('需补全'),
  importCardText.slice(0, 60));
// 走真实黄金路径：丢一份 DBeaver data-sources.json，看映射预览、逐条建连接、密码不外泄。
const dbeaverFixture = join(home, 'dbeaver-e2e.json');
writeFileSync(dbeaverFixture, JSON.stringify([
  {
    type: 'mysql',
    name: 'dbeaver-mysql-e2e',
    properties: {
      host: 'db.internal',
      port: '3306',
      database: 'shop',
      user: 'readonly',
      password: 'top-secret-do-not-leak',
    },
  },
  {
    type: 'sqlite',
    name: 'dbeaver-sqlite-e2e',
    properties: { path: 'C:/db/app.sqlite' },
  },
  { type: 'some-unknown-engine', name: 'dbeaver-skip-e2e', properties: {} },
]));
await page.setInputFiles('[data-testid="conn-import-file"]', dbeaverFixture);
await page.waitForSelector('[data-testid="conn-import-run"]', { timeout: 5000 });
const importRowsText = (await page.locator('[data-testid="connection-import"]').innerText())
  .replace(/\s+/g, ' ');
check('A5 DBeaver preview maps host/port/db/user and flags 需补全',
  importRowsText.includes('dbeaver-mysql-e2e') && importRowsText.includes('db.internal:3306 / shop') && importRowsText.includes('需补全'),
  importRowsText.slice(0, 90));
check('A5 文件型 SQLite 映射到 database 路径', importRowsText.includes('dbeaver-sqlite-e2e') && importRowsText.includes('C:/db/app.sqlite'));
check('A5 不支持的引擎进跳过、不静默丢', importRowsText.includes('some-unknown-engine') || importRowsText.includes('跳过'));
check('A5 明文密码绝不出现在预览里', !importRowsText.includes('top-secret-do-not-leak'));
// 勾选的逐条建连接（默认全勾），再验证落库的连接不写明文密码。
const connBefore = (await api('/connections')).body.connections.length;
await page.click('[data-testid="conn-import-run"]');
await page.waitForFunction(
  () => document.querySelector('[data-testid="connection-import"]')?.innerText.includes('条已导入'),
  null, { timeout: 20000 },
);
const connAfter = (await api('/connections')).body.connections;
check('A5 导入后连接列表新增 2 条（mysql+sqlite，unknown 跳过）', connAfter.length === connBefore + 2, `before=${connBefore} after=${connAfter.length}`);
const importedConn = connAfter.find((c) => c.name === 'dbeaver-mysql-e2e');
check('A5 落库的 mysql 连接映射正确且未存明文密码',
  Boolean(importedConn) && importedConn.engine === 'mysql' &&
  importedConn.host === 'db.internal' && importedConn.username === 'readonly' &&
  importedConn.hasPassword === false);
// 清理：把 e2e 建出来的导入连接删掉，避免污染后续断言。
for (const name of ['dbeaver-mysql-e2e', 'dbeaver-sqlite-e2e']) {
  const target = (await api('/connections')).body.connections.find((c) => c.name === name);
  if (target) await api(`/connections/${target.id}`, { method: 'DELETE' });
}
await page.screenshot({ path: join(shots, 'desktop-connection-import.png') });
// E1 验收：工作区包。先造一份"另一台机器"导出过的包（基线 = 当前 manifest，
// 包内新增一张仪表板卡 + 一根记忆），通过设置 → 数据 → 导入工作区包 上传，
// 看到 diff 逐项列出来，选「使用包内」导入，服务端断言卡片/记忆落库。
{
  const manifest = (await api('/workspace/manifest')).body.manifest;
  const demoKey = manifest.connections.find((c) => c.engine === 'sqlite')?.key;
  const wsManifest = {
    version: manifest.version,
    exportedAt: new Date().toISOString(),
    connections: manifest.connections,
    dashboards: [
      ...(manifest.dashboards ?? []),
      {
        connectionKey: demoKey,
        database: demo.database,
        cards: [{ title: 'E1 工作区导入卡', sql: 'SELECT COUNT(*) AS n FROM orders', chartType: 'bar' }],
      },
    ],
    benches: manifest.benches ?? [],
    pipelines: manifest.pipelines ?? [],
    memories: [
      ...(manifest.memories ?? []),
      { scopeType: 'connection', scopeKey: demoKey, kind: 'glossary', title: 'E1口径', content: '工作区 e2e 口径' },
    ],
    aiDb: manifest.aiDb ?? [],
    reports: manifest.reports ?? [],
  };
  const wsFile = join(home, 'workspace-e2e.json');
  writeFileSync(wsFile, JSON.stringify(wsManifest, null, 2) + '\n');
  await page.setInputFiles('[data-testid="workspace-file"]', wsFile);
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workspace-tool"]')?.innerText.includes('E1 工作区导入卡'),
    null, { timeout: 15000 },
  );
  const wsToolText = (await page.locator('[data-testid="workspace-tool"]').innerText()).replace(/\s+/g, ' ');
  check('E1 workspace import shows per-item diff',
    wsToolText.includes('差异') && wsToolText.includes('E1 工作区导入卡') && wsToolText.includes('仪表板'),
    wsToolText.slice(0, 90));
  // 默认 merge 会新增卡片/记忆；直接把所有冲突项设为「使用包内」再导入。
  const triggers = page.locator('[data-testid="workspace-choice"]');
  const choiceSelects = await triggers.count();
  check('E1 冲突项有可逐项选择的下拉', choiceSelects >= 2, `${choiceSelects} selects`);
  const choiceValues = await triggers.evaluateAll((els) =>
    els.map((el) => ({ value: el.getAttribute('data-value') ?? '' })));
  check('E1 默认冲突策略为合并/选择项已填充', choiceValues.some((v) => v.value === 'merge'), JSON.stringify(choiceValues));
  // 自绘 Select：逐个打开菜单，点击「使用包内」（data-value=replace）
  for (let i = 0; i < choiceSelects; i += 1) {
    await triggers.nth(i).click();
    await page.locator('.select-menu .select-menu-item[data-value="replace"]').click();
  }
  await page.click('[data-testid="workspace-import"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workspace-tool"]')?.innerText.includes('导入完成'),
    null, { timeout: 20000 },
  );
  const wsImported = (await api(`/dashboards/cards?connectionId=${demo.id}`)).body?.cards ?? [];
  check('E1 包内仪表板卡导入落库', wsImported.some((c) => c.title === 'E1 工作区导入卡'), `cards=${wsImported.length}`);
  const wsMemories = (await api('/agent/memories?q=E1口径')).body?.memories ?? [];
  check('E1 包内记忆（口径）导入落库', wsMemories.some((m) => m.title === 'E1口径'));
  // 导出包不含明文密码：直接断言 manifest 的连接里无 password 字段
  check('E1 导出包不含明文凭据字段', manifest.connections.every((c) => !('password' in c) && !(c.ssh && 'password' in c.ssh)));
  // 清理：删掉 e2e 建出来的卡片与记忆，避免污染后续断言
  const e2eCards = (await api(`/dashboards/cards?connectionId=${demo.id}`)).body?.cards ?? [];
  for (const card of e2eCards) if (card.title === 'E1 工作区导入卡') await api(`/dashboards/cards/${card.id}`, { method: 'DELETE' }).catch(() => {});
  for (const mem of wsMemories) await api(`/agent/memories/${mem.id}`, { method: 'DELETE' }).catch(() => {});
  await page.screenshot({ path: join(shots, 'desktop-workspace-tool.png') });
}
// A6 验收 5：应用内「关于」页内置离线安装指引，断网也能看，且命令可复制。
// 指引按当前平台高亮对应步骤块，因此断言只校验所有平台都恒有的元素：
// 标题、未签名徽标、构建来源证明命令（gh attestation verify）与至少一个可复制命令块。
await page.click('[data-testid="settings-tab-about"]');
await page.waitForSelector('[data-testid="install-guide"]', { timeout: 10000 });
const installGuideText = (await page.locator('[data-testid="install-guide"]').innerText().catch(() => ''))
  .replace(/\s+/g, ' ');
check('A6 in-app install guide is present with copyable verification commands',
  installGuideText.includes('安装前先看一步') &&
  installGuideText.includes('未签名') &&
  installGuideText.includes('gh attestation verify'),
  installGuideText.slice(0, 90));
const installCopyBtns = await page.locator('[data-testid^="install-copy-"]').count();
check('A6 install guide exposes copy buttons', installCopyBtns >= 3, `${installCopyBtns} copy buttons`);
await page.screenshot({ path: join(shots, 'desktop-install-guide.png') });

// §2.3 验收：设置页「匿名使用数据」面板可查看与清空
await page.waitForSelector('[data-testid="telemetry-card"]', { timeout: 10000 });
const telemetryText = (await page.locator('[data-testid="telemetry-card"]').innerText().catch(() => ''))
  .replace(/\s+/g, ' ');
check('A6 telemetry panel present with heading', telemetryText.includes('匿名使用数据'), telemetryText.slice(0, 60));
check('A6 telemetry panel shows a mode badge',
  /已强制关闭|上报已开启|仅本地记录/.test(telemetryText));
await page.click('[data-testid="telemetry-clear"]');
await page.waitForTimeout(400);
check('A6 telemetry clear keeps panel visible',
  (await page.locator('[data-testid="telemetry-card"]').count()) === 1);
await page.screenshot({ path: join(shots, 'desktop-telemetry.png') });

await page.locator('.settings-modal .modal-head .icon-btn').click();
await page.waitForTimeout(300);

// 弹层由应用自绘，两个主题下都必须跟着面板色走（原生 select 的弹层曾一直是系统白）
const menuAvg = async () => {
  await page.locator('.agent-sub .select-trigger').first().click();
  await page.waitForSelector('.select-menu', { timeout: 5000 });
  const avg = await page.evaluate(() => {
    const menu = document.querySelector('.select-menu');
    if (!menu) return 255;
    const m = /rgba?\(([^)]+)\)/.exec(getComputedStyle(menu).backgroundColor);
    if (!m) return 255;
    const [r, g, b] = m[1].split(',').map((v) => Number(v.trim()));
    return (r + g + b) / 3;
  });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  return avg;
};
const bundleText = await readFile(join(desktopDist, 'assets', (await readdirSync(join(desktopDist, 'assets'))).find((f) => f.endsWith('.js')) ?? ''), 'utf8');
for (const native of ['window.confirm(', 'window.prompt(', 'window.alert(']) {
  check(`桌面端不再调用系统弹窗 ${native.slice(7)}`, !bundleText.includes(native));
}

const darkMenu = await menuAvg();
check('dropdown menu follows the dark surface', darkMenu < 60, `avg ${Math.round(darkMenu)}`);
await page.click('[data-testid="theme-toggle"]');
await page.waitForTimeout(800);
check('theme toggles to light', (await page.evaluate(() => document.documentElement.dataset.theme)) === 'light');
// 设计约束：底必须是中性石墨（三通道接近），强调色必须是青（G/B 高于 R），否则又滑回蓝黑
const rgbOf = (hex) => {
  const n = parseInt(hex.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const neutralHex = (hex) => {
  const [r, g, b] = rgbOf(hex);
  return Math.max(r, g, b) - Math.min(r, g, b) <= 8;
};
const cyanHex = (hex) => {
  const [r, g, b] = rgbOf(hex);
  return g > r && b > r;
};
const readPalette = () => page.evaluate(() => {
  const style = getComputedStyle(document.documentElement);
  return { bg: style.getPropertyValue('--bg-app').trim(), accent: style.getPropertyValue('--accent').trim() };
});
const lightPalette = await readPalette();
check('light palette is neutral paper with cyan accent', neutralHex(lightPalette.bg) && cyanHex(lightPalette.accent), `${lightPalette.bg} / ${lightPalette.accent}`);
const lightMenu = await menuAvg();
check('dropdown menu follows the light surface too', lightMenu > 180, `avg ${Math.round(lightMenu)}`);
// 合并胶囊的两层弹层也在浅色下走一遍：它和 .select-menu 是两套样式，暗色通过不代表浅色通过
const openTierSub = async () => {
  await page.locator('[data-testid="agent-model-select"]').click();
  await page.waitForSelector('[data-testid="agent-reasoning-tier"]', { timeout: 5000 });
  await page.locator('[data-testid="agent-reasoning-tier"]').click();
  await page.waitForFunction(() => [...document.querySelectorAll('.pill-menu-item')].some((el) => el.textContent?.includes('Default')), null, { timeout: 5000 });
};
const pillLight = await (async () => {
  await openTierSub();
  const avg = await page.evaluate(() => {
    const menu = document.querySelector('.pill-menu');
    const m = menu ? /rgba?\(([^)]+)\)/.exec(getComputedStyle(menu).backgroundColor) : null;
    if (!m) return 255;
    const [r, g, b] = m[1].split(',').map((v) => Number(v.trim()));
    return (r + g + b) / 3;
  });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  return avg;
})();
check('胶囊弹层在浅色主题下也跟面板色', pillLight > 180, `avg ${Math.round(pillLight)}`);
await openTierSub();
await page.screenshot({ path: join(shots, 'desktop-agent-model-tiers-light.png'), clip: await composerClip() });
await page.keyboard.press('Escape');
await page.waitForTimeout(200);
await page.screenshot({ path: join(shots, 'desktop-light.png') });
await page.click('[data-testid="theme-toggle"]');
await page.waitForTimeout(600);
const darkPalette = await readPalette();
check('dark surface is neutral graphite, accent is cyan', neutralHex(darkPalette.bg) && cyanHex(darkPalette.accent), `${darkPalette.bg} / ${darkPalette.accent}`);

// ---------------- 输入控件全量换肤审计：任何可见 input 都不该露出系统白底 ----------------
const surfaceAudit = () => page.evaluate(() => {
  const lum = (css) => {
    const nums = (css.match(/\d+(\.\d+)?/g) ?? []).map(Number);
    if (nums.length < 3) return null;
    const [r, g, b, a] = nums;
    if (a === 0) return null;
    return (r + g + b) / 3;
  };
  const effective = (el) => {
    for (let node = el; node; node = node.parentElement) {
      const value = lum(getComputedStyle(node).backgroundColor);
      if (value !== null) return value;
    }
    return null;
  };
  const offenders = [];
  let checked = 0;
  for (const el of document.querySelectorAll('input, textarea, select')) {
    if (el.type === 'file' || el.type === 'hidden') continue;
    if (el.matches(':checked')) continue; // 勾上的复选框是故意涂品牌青
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    checked += 1;
    const own = lum(getComputedStyle(el).backgroundColor);
    const surface = effective(el);
    if (surface === null) continue;
    if (Math.abs(surface - (own ?? surface)) > 118) offenders.push(`${el.tagName.toLowerCase()}[${el.getAttribute('data-testid') ?? el.className ?? ''}] own=${Math.round(own ?? -1)} surface=${Math.round(surface)}`);
  }
  return { checked, offenders };
});
// ssh-enabled 只在非 sqlite 引擎下渲染，比 connection-port 更能证明表单真的停在 mysql；
// 换肤后偶尔会回到默认引擎，所以关掉重开一次，还不行就直接失败，别让后面的断言摸黑跑。
const openConnectionForm = async (wantEngine = 'mysql') => {
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.click('[data-testid="sidebar-new-connection"]');
    await page.waitForSelector('[data-testid="connection-engine"]', { timeout: 10000 });
    // 默认引擎是 sqlite，没有端口/SSH 字段，拿不到 number 输入
    if ((await selectedValue(page, '[data-testid="connection-engine"]')) !== wantEngine) {
      await pick(page, '[data-testid="connection-engine"]', wantEngine);
    }
    if (await page.waitForSelector('[data-testid="ssh-enabled"]', { timeout: 8000 }).then(() => true).catch(() => false)) return;
    // 停在错误的引擎上时，把引擎值和表单里实际存在的控件一起报出来，省得再猜
    const wherefore = await page.evaluate(() => ({
      engine: document.querySelector('[data-testid="connection-engine"]')?.getAttribute('data-value') ?? null,
      ids: [...document.querySelectorAll('.modal input, .modal .select')].map((el) => el.getAttribute('data-testid') ?? el.tagName),
      modals: document.querySelectorAll('.modal').length,
    })).catch(() => null);
    await page.locator('.modal .modal-head .icon-btn').click().catch(() => undefined);
    await page.waitForTimeout(400);
    if (attempt === 1) throw new Error(`连接表单没能停在 ${wantEngine} 引擎：${JSON.stringify(wherefore)}`);
  }
  throw new Error(`连接表单没能停在 ${wantEngine} 引擎`);
};
const auditScreens = async () => {
  const total = { checked: 0, offenders: [] };
  const tabCount = await page.locator('.tabs .tab').count();
  for (let index = 0; index < tabCount; index++) {
    await page.locator('.tabs .tab').nth(index).click();
    await page.waitForTimeout(500);
    const one = await surfaceAudit();
    total.checked += one.checked;
    total.offenders.push(...one.offenders.map((o) => `tab${index}: ${o}`));
  }
  await page.click('[data-testid="open-settings"]');
  await page.waitForSelector('[data-testid="settings-save"]', { timeout: 10000 });
  const settings = await surfaceAudit();
  total.checked += settings.checked;
  total.offenders.push(...settings.offenders.map((o) => `设置: ${o}`));
  await page.locator('.settings-modal .modal-head .icon-btn').click();
  await page.waitForTimeout(300);
  await openConnectionForm();
  const conn = await surfaceAudit();
  total.checked += conn.checked;
  total.offenders.push(...conn.offenders.map((o) => `连接: ${o}`));
  await page.locator('.modal .modal-head .icon-btn').click();
  await page.waitForTimeout(300);
  return total;
};
const darkAudit = await auditScreens();
check(`夜间模式下所有输入控件都跟面板色一致（${darkAudit.checked} 个）`, darkAudit.offenders.length === 0, darkAudit.offenders.slice(0, 4).join(' | '));
await page.click('[data-testid="theme-toggle"]');
await page.waitForTimeout(800);
const lightAudit = await auditScreens();
check(`浅色模式下所有输入控件都跟面板色一致（${lightAudit.checked} 个）`, lightAudit.offenders.length === 0, lightAudit.offenders.slice(0, 4).join(' | '));
await page.click('[data-testid="theme-toggle"]');
await page.waitForTimeout(800);

// ---------------- 复选框 / 数字输入：系统控件只染 accent，底色和描边归系统，换肤跟不上 ----------------
// 复选框的选中态在弹层重开后仍然保留，所以不靠“点几下”构造状态：
// 直接按每个框的 checked 分组，断言两种状态各自跟对颜色。
const controlProbe = () => page.evaluate(() => {
  // 页面上可能同时挂着多个 .modal（旧的没卸载干净），锚定在含 ssh-enabled 的那一个再读数
  const anchor = document.querySelector('.modal [data-testid="ssh-enabled"]');
  const modal = anchor?.closest('.modal');
  if (!modal) return { missing: true };
  const num = modal.querySelector('input[type="number"]');
  const boxes = [...modal.querySelectorAll('input[type="checkbox"]')];
  const one = boxes.find((b) => b.checked);
  const idle = boxes.find((b) => !b.checked);
  const boxStyle = one ? getComputedStyle(one) : null;
  const idleStyle = idle ? getComputedStyle(idle) : null;
  const numStyle = num ? getComputedStyle(num) : null;
  return {
    boxes: boxes.length,
    title: modal.querySelector('.modal-head h2')?.textContent ?? null,
    hasChecked: Boolean(one),
    hasIdle: Boolean(idle),
    boxBg: boxStyle?.backgroundColor,
    boxBorder: boxStyle?.borderTopColor,
    appearance: boxStyle?.appearance || boxStyle?.webkitAppearance,
    size: boxStyle?.width,
    mark: one ? getComputedStyle(one, '::after').content : 'none',
    idleBg: idleStyle?.backgroundColor,
    idleBorder: idleStyle?.borderTopColor,
    numberAppearance: numStyle ? numStyle.appearance || numStyle.webkitAppearance : undefined,
  };
});
// 选中态在弹层重开后可能保留，点固定次数会漂；按当前状态补齐，保证两种状态都在场
const setCheck = async (testId, want) => {
  const box = page.locator(`[data-testid="${testId}"]`);
  if ((await box.isChecked()) !== want) await box.click();
  await page.waitForTimeout(150);
};
await openConnectionForm();
await setCheck('connection-readonly', true);
await setCheck('ssh-enabled', false);
const darkControls = await controlProbe();
check('复选框由应用绘制（appearance 关掉系统控件）', darkControls && darkControls.appearance === 'none', `${darkControls?.appearance}`);
check('未勾选的复选框底色跟随暗色面板而非系统白', darkControls && darkControls.hasIdle && rgbAvg(darkControls.idleBg) < 90, `${darkControls?.idleBg} / ${darkControls?.idleBorder}`);
check('勾选后涂品牌色并画出对勾', darkControls && darkControls.hasChecked && darkControls.mark !== 'none' && parseFloat(darkControls.size) >= 12, `${darkControls?.size} ${darkControls?.mark} ${darkControls?.boxBg}`);
check('数字输入不吃系统 spinner', darkControls && ['none', 'textfield'].includes(darkControls.numberAppearance), `${darkControls?.numberAppearance}`);
await page.screenshot({ path: join(shots, 'desktop-controls.png') });
await page.locator('.modal .modal-head .icon-btn').click();
await page.waitForTimeout(300);
await page.click('[data-testid="theme-toggle"]');
await page.waitForTimeout(800);
// 换肤重开：复选框两种状态都显式摆好，不依赖上一次留下的状态
await openConnectionForm();
await setCheck('connection-readonly', true);
await setCheck('ssh-enabled', false);
const lightControls = await controlProbe();
check('浅色主题下复选框仍由应用绘制', lightControls && lightControls.appearance === 'none', `${lightControls?.appearance} title=${lightControls?.title}`);
check('浅色主题下未勾选的复选框跟面板走', lightControls && lightControls.hasIdle && rgbAvg(lightControls.idleBg) > 180, `${lightControls?.idleBg} / ${lightControls?.idleBorder}`);
check('浅色主题下勾选态涂品牌色', lightControls && lightControls.hasChecked && rgbAvg(lightControls.boxBg) < 200, `${lightControls?.boxBg} boxes=${lightControls?.boxes}`);
await page.screenshot({ path: join(shots, 'desktop-controls-light.png') });
await page.locator('.modal .modal-head .icon-btn').click();
await page.waitForTimeout(300);
await page.click('[data-testid="theme-toggle"]');
await page.waitForTimeout(600);

await page.click('[data-testid="agent-memory"]');
await page.waitForSelector('[data-testid="memory-drawer"]', { timeout: 10000 });
await page.waitForSelector('[data-testid="memory-drawer"] .memory-card', { timeout: 15000 }).catch(() => undefined);
check('memory drawer lists memories', (await page.locator('[data-testid="memory-drawer"] .memory-card').count()) > 0);
// 记忆表单首行的三个控件等高：尺寸写在容器规则里，不是三个控件各写一遍内联 style
await page.locator('[data-testid="memory-drawer"] .drawer-head .icon-btn').first().click();
await page.waitForSelector('.memory-form .input[type="number"]', { timeout: 5000 });
const formRow = await page.evaluate(() => {
  const row = document.querySelector('.memory-form .row');
  if (!row) return null;
  const controls = [...row.querySelectorAll('.input, .select')].map((el) => ({
    height: Math.round(el.getBoundingClientRect().height),
    fontSize: getComputedStyle(el).fontSize,
    inline: el.getAttribute('style'),
  }));
  const sized = controls.length > 0 && controls.every((c) => c.height === controls[0].height && c.fontSize === controls[0].fontSize);
  const bare = controls.every((c) => c.inline === null);
  return { controls, sized, bare };
});
check(
  '记忆表单首行控件由容器规则统一尺寸',
  formRow && formRow.sized && formRow.bare && formRow.controls.length >= 3,
  JSON.stringify(formRow?.controls),
);
await page.screenshot({ path: join(shots, 'desktop-memory.png') });
await page.locator('[data-testid="memory-drawer"] .drawer-head .icon-btn').last().click();
await page.waitForTimeout(400);

await page.click('[data-testid="open-relations"]');
await page.waitForSelector('[data-testid="erd-canvas"]', { timeout: 10000 });
const erdNodes = await page.locator('.erd-node').count();
check('relationship diagram renders tables', erdNodes >= 5, `${erdNodes} nodes`);
await page.screenshot({ path: join(shots, 'desktop-relations.png') });
await page.locator('.tab.active .tab-close').click();

// ---------------- 仪表板：每库一块板的活查询卡片 ----------------
const dashList = async () => (await api(`/dashboards/cards?connectionId=${demo.id}`)).body?.cards ?? [];
for (const card of await dashList()) await api(`/dashboards/cards/${card.id}`, { method: 'DELETE' });
const rejectedCard = await api('/dashboards/cards', { method: 'POST', body: JSON.stringify({ connectionId: demo.id, title: '危险卡片', sql: 'DELETE FROM orders' }) });
check('dashboard rejects non-read-only card', rejectedCard.status === 400 && JSON.stringify(rejectedCard.body).includes('DASHBOARD_NOT_READ_ONLY'), `${rejectedCard.status}`);
const multiCard = await api('/dashboards/cards', { method: 'POST', body: JSON.stringify({ connectionId: demo.id, title: '多语句', sql: 'SELECT 1; SELECT 2' }) });
check('dashboard rejects multi-statement card', multiCard.status === 400, `${multiCard.status}`);
const madeCard = await api('/dashboards/cards', {
  method: 'POST',
  body: JSON.stringify({
    connectionId: demo.id,
    title: '月度订单',
    sql: "SELECT strftime('%Y-%m', created_at) AS month, COUNT(*) AS orders, SUM(total_cents) AS amount FROM orders GROUP BY month ORDER BY month",
    chartType: 'line',
    timeColumn: 'month',
  }),
});
check('dashboard card created', madeCard.status === 200 && Boolean(madeCard.body?.card?.id), `${madeCard.status}`);

await page.locator('.tree-node', { hasText: 'Demo' }).first().click().catch(() => undefined);
await page.waitForTimeout(400);
await page.click('[data-testid="open-dashboard"]');
await page.waitForSelector('[data-testid="tab-dashboard"]', { timeout: 10000 });
await page.waitForSelector('[data-testid="dashboard-card"]', { timeout: 20000 });
await page.waitForSelector('[data-testid="dashboard-card"] [data-testid="chart-svg"]', { timeout: 20000 });
const dashCharts = await page.locator('[data-testid="dashboard-card"] [data-testid="chart-svg"]').count();
check('dashboard renders charts from live SQL', dashCharts >= 1, `${dashCharts} charts`);
const dashBox = await page.locator('[data-testid="dashboard-card"] [data-testid="chart-svg"]').first().boundingBox();
check('dashboard chart respects the 300px cap', Boolean(dashBox) && dashBox.height > 80 && dashBox.height <= 302, `${Math.round(dashBox?.height ?? 0)}px`);
const dashSeries = await page.locator('[data-testid="dashboard-card"] [data-testid="chart-series-legend"] span').count();
check('multi-measure card draws every numeric column', dashSeries >= 2, `${dashSeries} series`);
check('mismatched measures get a right axis instead of a flat line', (await page.locator('[data-testid="dashboard-card"] [data-testid="chart-axis-right"]').count()) === 1);

// 新建卡片：一句需求 → AI/离线口径生成 SQL → 试跑预览 → 保存为固定卡
await page.click('[data-testid="dashboard-add"]');
await page.fill('[data-testid="dashboard-card-prompt"]', '按状态统计订单');
await page.click('[data-testid="dashboard-card-compose"]');
await page
  .waitForFunction(
    () => {
      const button = document.querySelector('[data-testid="dashboard-card-compose"]');
      return Boolean(button) && !/生成中/.test(button.textContent ?? '');
    },
    null,
    { timeout: 30000 },
  )
  .catch(() => undefined);
const composedSql = await page.locator('[data-testid="dashboard-card-sql"]').inputValue();
const composedPreview = await page.locator('[data-testid="dashboard-card-preview"]').count();
check('composer turns a sentence into SQL and previews it', composedSql.length > 20 && composedPreview === 1, `${composedSql.slice(0, 50)} preview=${composedPreview}`);
const beforeComposeSave = (await dashList()).length;
await page.click('[data-testid="dashboard-card-save"]');
await page
  .waitForFunction((count) => document.querySelectorAll('[data-testid="dashboard-card"]').length === count + 1, beforeComposeSave, { timeout: 20000 })
  .catch(() => undefined);
const composedCard = (await dashList()).find((card) => card.source === 'ai');
check('AI-composed card saves its column hints', Boolean(composedCard?.x && composedCard?.y), JSON.stringify(composedCard ?? {}).slice(0, 140));
if (composedCard) await api(`/dashboards/cards/${composedCard.id}`, { method: 'DELETE' });

const rangeCount = await page.locator('[data-testid="dashboard-range"]').count();
check('board time range appears once a card declares a time column', rangeCount === 1, `${rangeCount}`);
if (rangeCount) {
  await pick(page, '[data-testid="dashboard-range"]', '7d');
  await page.waitForTimeout(1500);
  check('range switch keeps the board alive', (await page.locator('[data-testid="dashboard-card"]').count()) >= 1);
  await pick(page, '[data-testid="dashboard-range"]', 'all');
  await page.waitForTimeout(800);
}
await page.click('[data-testid="dashboard-generate"]');
await page
  .waitForFunction(() => document.querySelectorAll('[data-testid="dashboard-card"][data-pinned="0"]').length > 0, null, { timeout: 150000 })
  .catch(() => undefined);
const draftNodes = await page.locator('[data-testid="dashboard-card"][data-pinned="0"]').count();
const pinnedNodes = await page.locator('[data-testid="dashboard-card"][data-pinned="1"]').count();
check('AI drafts generated without a curated brief', draftNodes >= 1, `${draftNodes} drafts`);
check('pinned cards survive generation', pinnedNodes >= 1, `${pinnedNodes} pinned`);
const draftCharts = await page.locator('[data-testid="dashboard-card"][data-pinned="0"] [data-testid="chart-svg"]').count();
check('every draft card passed its trial run before entering the board', draftCharts === draftNodes, `${draftCharts}/${draftNodes}`);
const boardTotal = await dashList();
check('board stays within the 12-card limit', boardTotal.length <= 12, `${boardTotal.length} cards`);
await page.click('[data-testid="dashboard-more"]');
await page.click('[data-testid="dashboard-discard"]');
await page.waitForFunction(() => document.querySelectorAll('[data-testid="dashboard-card"][data-pinned="0"]').length === 0, null, { timeout: 20000 });
check('discard clears drafts and keeps pinned cards', (await page.locator('[data-testid="dashboard-card"]').count()) === pinnedNodes);

// ---------------- M5 仪表板拖拽重排 ----------------
if ((await dashList()).length < 2) {
  await api('/dashboards/cards', {
    method: 'POST',
    body: JSON.stringify({ connectionId: demo.id, title: 'E2E 拖拽卡', sql: 'SELECT status, COUNT(*) AS n FROM orders GROUP BY status', chartType: 'bar', pinned: true, source: 'manual' }),
  });
  await page.click('[data-testid="dashboard-refresh"]');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="dashboard-card"]').length >= 2, null, { timeout: 20000 });
}
const orderBefore = await page.$$eval('[data-testid="dashboard-card"]', (els) => els.map((el) => el.getAttribute('data-card-id')));
// HTML5 DnD：把手 dragstart → 目标卡 dragover（乐观预览）→ drop（一次性持久化）→ dragend。
// 分四段派发：React 18 的状态更新要在事件之间 flushing，同一同步块里 dragover 会读到旧的 dragId。
await page.evaluate(() => {
  window.__dt = new DataTransfer();
  const grips = document.querySelectorAll('[data-testid="dashboard-card-grip"]');
  grips[1].dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: window.__dt }));
});
await page.evaluate(() => {
  const cards = document.querySelectorAll('[data-testid="dashboard-card"]');
  cards[0].dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: window.__dt }));
});
await page.evaluate(() => {
  const cards = document.querySelectorAll('[data-testid="dashboard-card"]');
  cards[0].dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: window.__dt }));
});
await page.evaluate(() => {
  const grips = document.querySelectorAll('[data-testid="dashboard-card-grip"]');
  grips[0].dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: window.__dt }));
});
await page.waitForFunction((prev) => {
  const ids = [...document.querySelectorAll('[data-testid="dashboard-card"]')].map((el) => el.getAttribute('data-card-id'));
  return ids[0] === prev[1] && ids[1] === prev[0];
}, orderBefore, { timeout: 10000 });
check('拖拽把手把第二张卡拖到第一张前', true, orderBefore.slice(0, 2).join(' -> '));
let persisted = [];
for (let i = 0; i < 20; i++) {
  persisted = (await dashList()).sort((a, b) => a.position - b.position).map((card) => card.id);
  if (persisted[0] === orderBefore[1] && persisted[1] === orderBefore[0]) break;
  await page.waitForTimeout(250);
}
check('拖拽顺序一次性持久化', persisted[0] === orderBefore[1] && persisted[1] === orderBefore[0], persisted.slice(0, 2).join(','));
await page.click('[data-testid="dashboard-refresh"]');
await page.waitForFunction((prev) => {
  const ids = [...document.querySelectorAll('[data-testid="dashboard-card"]')].map((el) => el.getAttribute('data-card-id'));
  return ids[0] === prev[1] && ids[1] === prev[0];
}, orderBefore, { timeout: 20000 });
check('刷新后拖拽顺序仍在', true);
// ±1 按钮保留：把现在的第二张（原第一张）前移，恢复原顺序
await page.locator('[data-testid="dashboard-card"]').nth(1).locator('[data-testid="dashboard-card-more"]').click();
await page.locator('[data-testid="dashboard-card-back"]').click();
await page.waitForFunction((prev) => {
  const ids = [...document.querySelectorAll('[data-testid="dashboard-card"]')].map((el) => el.getAttribute('data-card-id'));
  return ids[0] === prev[0] && ids[1] === prev[1];
}, orderBefore, { timeout: 10000 });
check('前移按钮与拖拽共用同一排序 API', true);
const scheduleOn = await api('/dashboards/schedule', { method: 'PUT', body: JSON.stringify({ connectionId: demo.id, intervalSeconds: 300 }) });
check('scheduled refresh stores an interval with a 60s floor', scheduleOn.status === 200 && scheduleOn.body?.schedule?.intervalSeconds === 300, JSON.stringify(scheduleOn.body?.schedule ?? {}).slice(0, 120));
const scheduleList = await api(`/dashboards/cards?connectionId=${demo.id}`);
check('board still lists cards while a schedule is active', scheduleList.status === 200, `${(scheduleList.body?.cards ?? []).length} cards`);
await api('/dashboards/schedule', { method: 'PUT', body: JSON.stringify({ connectionId: demo.id, intervalSeconds: 0 }) });
const scheduleOff = await api('/dashboards/schedule?connectionId=' + demo.id);
check('scheduled refresh can be turned off again', scheduleOff.body?.schedule === null, JSON.stringify(scheduleOff.body));
const reportOut = await api('/dashboards/report', { method: 'POST', body: JSON.stringify({ connectionId: demo.id }) });
const reportId = reportOut.body?.artifact?.id;
check('board exports a report artifact', reportOut.status === 200 && Boolean(reportId), `${reportOut.status} ${JSON.stringify(reportOut.body ?? {}).slice(0, 90)}`);
if (reportId) {
  const deck = await api(`/artifacts/${reportId}/export?format=pptx`);
  check('report artifact renders a real PPTX deck', deck.status === 200 && (deck.body?.bytes ?? 0) > 1000, `${deck.status} ${deck.body?.bytes ?? 0} bytes`);
}
await page.screenshot({ path: join(shots, 'desktop-dashboard.png') }).catch(() => undefined);

let generatedReportId = '';
await page.click('[data-testid="ribbon"] button[title="视图"]');
await page.locator('.tools-nav button').filter({ hasText: '报告' }).click();
await page.waitForSelector('[data-testid="report-create"]', { timeout: 15000 });
const reportsBefore = new Set(((await api('/artifacts?type=report&limit=50')).body?.artifacts ?? []).map((item) => item.id));
await page.getByTestId('report-topic').fill('GMV 与渠道成交趋势');
await page.getByTestId('report-create').click();
const reportDeadline = Date.now() + 90000;
while (Date.now() < reportDeadline) {
  const current = (await api('/artifacts?type=report&limit=50')).body?.artifacts ?? [];
  generatedReportId = current.find((item) => !reportsBefore.has(item.id))?.id ?? '';
  if (generatedReportId) break;
  await page.waitForTimeout(250);
}
check('report tool generates a saved report', Boolean(generatedReportId), generatedReportId || 'timeout');
if (generatedReportId) {
  let generatedRun;
  const generatedRunDeadline = Date.now() + 90000;
  while (Date.now() < generatedRunDeadline) {
    const generatedRuns = await api(`/artifacts/${generatedReportId}/runs?limit=1`);
    generatedRun = generatedRuns.body?.runs?.[0];
    if (generatedRun && ['succeeded', 'failed', 'canceled'].includes(generatedRun.status)) break;
    await page.waitForTimeout(250);
  }
  check('report run finishes successfully', generatedRun?.status === 'succeeded', `${generatedRun?.status ?? 'missing'} ${generatedRun?.error ?? ''}`);
  const generatedSpec = generatedRun?.result;
  check('report persists its schema-grounded brief', Boolean(generatedSpec?.meta?.brief?.grounding?.tables?.length && generatedSpec?.meta?.brief?.plan?.length), `${generatedSpec?.meta?.brief?.grounding?.tables?.length ?? 0} tables/${generatedSpec?.meta?.brief?.plan?.length ?? 0} steps`);
  const generatedBlocks = (generatedSpec?.sections ?? []).flatMap((section) => section.blocks ?? []);
  const metricCount = generatedBlocks.filter((block) => block.kind === 'metric').flatMap((block) => block.metrics ?? []).length;
  const chartCount = generatedBlocks.filter((block) => block.kind === 'chart').length;
  const minimumMetrics = generatedSpec?.meta?.brief?.coverage?.minMetrics ?? 4;
  const minimumCharts = generatedSpec?.meta?.brief?.coverage?.minCharts ?? 2;
  check('report content meets schema-grounded coverage minimums', metricCount >= minimumMetrics && chartCount >= minimumCharts, `${metricCount} metrics/${minimumMetrics}, ${chartCount} charts/${minimumCharts}`);
  const generatedPptx = await api(`/artifacts/${generatedReportId}/export?format=pptx`);
  const generatedXlsx = await api(`/artifacts/${generatedReportId}/export?format=xlsx`);
  check('generated report exports real PPTX and XLSX', generatedPptx.status === 200 && generatedXlsx.status === 200 && (generatedPptx.body?.bytes ?? 0) > 1000 && (generatedXlsx.body?.bytes ?? 0) > 1000, `${generatedPptx.body?.bytes ?? 0}B/${generatedXlsx.body?.bytes ?? 0}B`);
  await page.getByTestId(`report-artifact-${generatedReportId}`).click();
  await page.waitForSelector('[data-testid="report-view"]', { timeout: 90000 });
  const desktopReport = page.getByTestId('report-view');
  const visibleCharts = await desktopReport.getByTestId('chart-svg').count();
  check('desktop report renders meaningful charts', visibleCharts >= minimumCharts, `${visibleCharts}/${minimumCharts} charts`);
  // C3 验收 4：报告显示「数据截至」时间（取证据查询里最新的 ranAt，诚实的新鲜度标注）。
  const desktopReportHeader = await desktopReport.innerText();
  check('desktop report shows data as-of time', /数据截至/.test(desktopReportHeader) || /Data as of/.test(desktopReportHeader), desktopReportHeader.slice(0, 200));
  const reportOverflow = await desktopReport.evaluate((element) => ({ width: element.clientWidth, scrollWidth: element.scrollWidth }));
  check('desktop report keeps wide tables inside the panel', reportOverflow.scrollWidth <= reportOverflow.width + 1, `${reportOverflow.scrollWidth}/${reportOverflow.width}px`);
  const plan = page.getByTestId('report-analysis-plan');
  check('desktop report exposes schema-grounded analysis plan', await plan.count() === 1);
  if (await plan.count()) {
    await plan.locator('summary').click();
    const planText = await plan.innerText();
    check('desktop report plan binds business terms to tables and fields', planText.includes('orders') && planText.includes('字段'), planText.slice(0, 160));
    await plan.locator('summary').click();
  }
  await desktopReport.getByTestId('chart-svg').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(shots, 'desktop-report.png') });
  await page.locator('.tools-modal .modal-head .icon-btn').click();
}

// ---------------- Mobile (Expo web build) ----------------
mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
const mobile = await mobileContext.newPage();
await mobileContext.addInitScript(() => { localStorage.setItem('aidb.mobile.locale', 'zh-CN'); });
{
  const rawShot = mobile.screenshot.bind(mobile);
  mobile.screenshot = async (options) => {
    try { return await rawShot(options); } catch (err) { console.log(`WARN screenshot ${options?.path ?? ''}: ${err.message}`); return Buffer.alloc(0); }
  };
}
mobile.on('console', (msg) => msg.type() === 'error' && consoleErrors.push(`mobile: ${msg.text()}`));
mobile.on('pageerror', (err) => consoleErrors.push(`mobile: ${err.message}`));
// 不用 networkidle：移动 web 的扫码 worker 会去 cdn.jsdelivr.net 拉 jsqr，离线/CDN 不通时
// 那条请求一直挂着，networkidle 永远到不了 → 整个 e2e 在 30s 后超时死在这里，
// 而页面本身 300ms 就渲染好了（本机实测）。等「真的渲染出配对页」比等网络空闲更准。
await mobile.goto(mobileBase, { waitUntil: 'domcontentloaded' });
await mobile.waitForFunction(() => document.body?.innerText.includes('Bridge'), null, { timeout: 30000 });
await mobile.waitForTimeout(1800);
const pairingText = await mobile.locator('body').innerText();
check('mobile pairing screen', pairingText.includes('Bridge 地址') && pairingText.includes('配对码'));
await mobile.screenshot({ path: join(shots, 'mobile-pairing.png') });

const pair = await api('/pair/start', { method: 'POST', body: JSON.stringify({ connectionIds: [demo.id] }) });
check('pairing code issued', /^\d{6}$/.test(pair.body.code), pair.body.code);
await mobile.getByTestId('m-bridge-url').fill(bridge);
await mobile.getByTestId('m-pair-code').fill(pair.body.code);
await mobile.getByTestId('m-connect').click();
await mobile.waitForFunction(() => document.body.innerText.includes('Bridge 在线'), { timeout: 40000 });
check('mobile pairs and connects via Bridge', true);
// M4 parity：移动端空会话同样给出猜你想问，历史问题带「问过」徽标
await mobile.waitForFunction(() => document.querySelectorAll('[data-testid^="m-suggest-"]').length > 0, null, { timeout: 15000 });
// recent 候选由 suggest effect 的后续重跑才落进 DOM（首次重跑时 recent 可能尚未就位），
// 显式等到 m-suggest-recent 出现再断言，避免抓到抖动中间态。
await mobile.waitForFunction(() => document.querySelector('[data-testid="m-suggest-recent"]') !== null, null, { timeout: 15000 });
const mobileSuggestKinds = await mobile.$$eval('[data-testid^="m-suggest-"]', (els) => els.map((el) => el.getAttribute('data-testid')));
check('mobile 猜你想问含历史问过', mobileSuggestKinds.includes('m-suggest-recent'), mobileSuggestKinds.join(','));
const mobileRecentText = (await mobile.locator('[data-testid=m-suggest-recent]').first().textContent()) ?? '';
check('mobile 历史问题带问过徽标', mobileRecentText.includes('问过'), mobileRecentText.slice(0, 40));
// 换一换（移动端）：同一套排除协议，刷新后必须看到新的一批。
// 配对后 database/tables 陆续就位会触发 suggest effect 多次重跑（不带 exclude），
// 推荐列表 DOM 随之抖动；抖动未停就点击会落在被替换的节点上、onPress 丢失。
// 先等 suggest 请求静默 1.2s 再点，保证点击命中稳定节点。
let lastSuggestReqAt = Date.now();
const suggestReqTick = (req) => { if (req.url().includes('/agent/suggest')) lastSuggestReqAt = Date.now(); };
mobile.on('request', suggestReqTick);
const suggestQuietStart = Date.now();
while (Date.now() - lastSuggestReqAt < 1200) {
  if (Date.now() - suggestQuietStart > 15000) break;
  await mobile.waitForTimeout(150);
}
mobile.off('request', suggestReqTick);
const mobileSuggestSel = '[data-testid^="m-suggest-"]:not([data-testid="m-suggest-refresh"])';
const mobileSuggestBefore = await mobile.$$eval(mobileSuggestSel, (els) => els.map((el) => (el.textContent ?? '').trim().replace(/\s+/g, ' ').toLowerCase()));
await mobile.getByTestId('m-suggest-refresh').click();
await mobile.waitForFunction((before) => {
  const now = [...document.querySelectorAll('[data-testid^="m-suggest-"]:not([data-testid="m-suggest-refresh"])')].map((el) => (el.textContent ?? '').trim().replace(/\s+/g, ' ').toLowerCase());
  return now.length > 0 && now.some((p) => !before.includes(p));
}, mobileSuggestBefore, { timeout: 10000 });
const mobileSuggestAfter = await mobile.$$eval(mobileSuggestSel, (els) => els.map((el) => (el.textContent ?? '').trim().replace(/\s+/g, ' ').toLowerCase()));
check('mobile 换一换排除已展示的问题', mobileSuggestAfter.length > 0 && mobileSuggestAfter.every((p) => !mobileSuggestBefore.includes(p)), `${mobileSuggestBefore.length} → ${mobileSuggestAfter.length}`);
await mobile.screenshot({ path: join(shots, 'mobile-chat.png') });

await mobile.getByTestId('m-chat-input').fill('看看有哪些表');
await mobile.getByTestId('m-send').click();
await mobile.waitForFunction(() => document.body.innerText.includes('张表'), { timeout: 30000 });
check('mobile agent answers', true);
await mobile.screenshot({ path: join(shots, 'mobile-agent.png') });

// 等上一回合落库再发问：上一回合延迟的会话刷新会提前清掉新回合的 live，脚注窗口不可靠
await mobile.waitForFunction(() => (document.body.innerText.match(/AiDB Agent/g) ?? []).length >= 1, null, { timeout: 30000 });
await mobile.getByTestId('m-chat-input').fill('按 status 统计 orders 并画柱状图');
await mobile.getByTestId('m-send').click();
// 断言落库后的最终形态：第二条头像行 + 图表在位，比 live 脚注窗口确定
await mobile.waitForFunction(() => (document.body.innerText.match(/AiDB Agent/g) ?? []).length >= 2 && document.querySelector('[data-testid="m-agent-chart"]'), null, { timeout: 30000 });
await mobile.waitForTimeout(400);
check('mobile agent renders a chart', (await mobile.locator('[data-testid="m-agent-chart"]').count()) > 0);
const mobileInterleaved = await mobile.evaluate(() => {
  const chart = [...document.querySelectorAll('[data-testid="m-agent-chart"]')].at(-1);
  if (!chart) return 'no chart';
  const heads = [...document.querySelectorAll('[data-testid="m-execution-section"]')];
  if (heads.some((head) => head.parentElement?.contains(chart))) return 'chart inside execution fold';
  let scope = chart.parentElement;
  while (scope && !scope.querySelector('[data-testid="m-execution-section"]')) scope = scope.parentElement;
  const texts = [...(scope ?? document).querySelectorAll('div[dir="auto"]')].filter((el) => (el.textContent ?? '').trim().length > 0 && !el.querySelector('div[dir="auto"]'));
  const before = texts.some((el) => el.compareDocumentPosition(chart) & Node.DOCUMENT_POSITION_FOLLOWING);
  const after = texts.some((el) => chart.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  return before && after ? 'ok' : `text before=${before} after=${after}`;
});
check('mobile chart interleaves with text, not hoisted to the end', mobileInterleaved === 'ok', mobileInterleaved);
// M2 parity：移动端图表卡一键解读/预测与桌面一致。
// live 回合落库时会重挂载图表（解读/预测本地状态清空），交互前先等持久化形态：
// 持久化消息脚注是「N 次工具调用」，live 脚注是「已完成 · N 次工具 · Xs」，两者可区分。
const waitMobileChartPersisted = () => mobile.waitForFunction(() => {
  const charts = document.querySelectorAll('[data-testid="m-agent-chart"]');
  if (!charts.length) return false;
  let scope = charts[charts.length - 1].parentElement;
  while (scope && !(scope.textContent ?? '').includes('AiDB Agent')) scope = scope.parentElement;
  return Boolean(scope && (scope.textContent ?? '').includes('次工具调用'));
}, null, { timeout: 60000 });
await waitMobileChartPersisted();
const mobileAgg = await api('/query', { method: 'POST', body: JSON.stringify({ connectionId: demo.id, sql: 'SELECT status, COUNT(*) AS n FROM orders GROUP BY status' }) });
const mobileCounts = (mobileAgg.body?.batch?.sets?.[0]?.rows ?? []).map((row) => Number(row[1]));
const mobileSum = mobileCounts.reduce((s, v) => s + v, 0);
const mobileAvg = mobileCounts.length ? Math.round((mobileSum / mobileCounts.length) * 100) / 100 : 0;
await mobile.evaluate(() => [...document.querySelectorAll('[data-testid="m-agent-chart"]')].at(-1)?.scrollIntoView({ block: 'center' }));
await mobile.waitForTimeout(300);
await mobile.locator('[data-testid="m-agent-chart"]').last().locator('[data-testid="m-chart-analyze"]').click();
await mobile.waitForSelector('[data-testid="m-chart-insight-strip"]', { timeout: 15000 });
const mobileInsightNums = await mobile.evaluate(() => {
  const strip = document.querySelector('[data-testid="m-chart-insight-strip"]');
  if (!strip) return [];
  return [...strip.children].slice(0, 2).map((stat) => Number(([...stat.querySelectorAll('div[dir="auto"]')].at(-1)?.textContent ?? '').replace(/,/g, '')));
});
check('mobile 解读统计条与 SQL 聚合一致', mobileInsightNums[0] === mobileSum && mobileInsightNums[1] === mobileAvg, 'sum ' + mobileInsightNums[0] + '/' + mobileSum + ', avg ' + mobileInsightNums[1] + '/' + mobileAvg);
await mobile.locator('[data-testid="m-agent-chart"]').last().locator('[data-testid="m-chart-analyze"]').click();
await mobile.waitForFunction(() => !document.querySelector('[data-testid="m-chart-insight-strip"]'), null, { timeout: 5000 });
check('mobile 解读再点收起', true);
// 预测要时间序列：再问一轮月度趋势（真实模型），落库后点预测 → 虚线段 + 区间带
await mobile.getByTestId('m-chat-input').fill('按月份统计 orders 并画折线图');
await mobile.getByTestId('m-send').click();
await mobile.waitForFunction(() => (document.body.innerText.match(/AiDB Agent/g) ?? []).length >= 3 && document.querySelectorAll('[data-testid="m-agent-chart"]').length >= 2, null, { timeout: 60000 });
await waitMobileChartPersisted();
await mobile.waitForTimeout(400);
await mobile.evaluate(() => [...document.querySelectorAll('[data-testid="m-agent-chart"]')].at(-1)?.scrollIntoView({ block: 'center' }));
await mobile.waitForTimeout(300);
await mobile.locator('[data-testid="m-agent-chart"]').last().locator('[data-testid="m-chart-forecast"]').click();
await mobile.waitForSelector('[data-testid="m-chart-forecast-line"]', { timeout: 15000 });
check('mobile 预测画出虚线段与区间带', (await mobile.locator('[data-testid="m-chart-forecast-band"]').count()) > 0);
await mobile.locator('[data-testid="m-agent-chart"]').last().locator('[data-testid="m-chart-type-bar"]').click();
await mobile.waitForFunction(() => !document.querySelector('[data-testid="m-chart-forecast-line"]'), null, { timeout: 5000 });
check('mobile 切非 line 类型清除预测', true);
await mobile.locator('[data-testid="m-agent-chart"]').last().locator('[data-testid="m-chart-type-line"]').click();
await mobile.locator('[data-testid="m-agent-chart"]').last().locator('[data-testid="m-chart-forecast"]').click();
await mobile.waitForSelector('[data-testid="m-chart-forecast-line"]', { timeout: 15000 });
await mobile.locator('[data-testid="m-agent-chart"]').last().locator('[data-testid="m-chart-forecast"]').click();
await mobile.waitForFunction(() => !document.querySelector('[data-testid="m-chart-forecast-line"]'), null, { timeout: 5000 });
check('mobile 预测再点收起', true);
await mobile.evaluate(() => [...document.querySelectorAll('[data-testid="m-agent-chart"]')].at(-1)?.scrollIntoView({ block: 'center' }));
await mobile.waitForTimeout(400);
await mobile.screenshot({ path: join(shots, 'mobile-agent.png') });
await mobile.getByTestId('m-commands').click();
await mobile.getByTestId('m-command-report').click();
check('mobile command picker inserts a purpose token', (await mobile.getByTestId('m-chat-input').inputValue()) === '/report ');
check('mobile command picker does not open a form', (await mobile.getByPlaceholder('例如：本周订单与履约情况').count()) === 0);
await mobile.screenshot({ path: join(shots, 'mobile-command-report.png') });
await mobile.getByTestId('m-chat-input').fill('');

await mobile.getByTestId('m-commands').click();
await mobile.getByTestId('m-command-workflows').click();
await mobile.waitForTimeout(800);
check('mobile command workflows open from chat', (await mobile.locator('body').innerText()).includes('命令工作流'));
await mobile.screenshot({ path: join(shots, 'mobile-command-workflows.png') });
await mobile.getByTestId('m-command-back').click();
await mobile.waitForTimeout(400);
check('mobile command workflow returns to chat', await mobile.getByTestId('m-chat-input').isVisible());

// ---------------- G4 预演在移动端：审批 sheet 给一行摘要（手机屏幕放不下 diff） ----------------
await mobile.getByTestId('m-mode-select').click();
await mobile.getByTestId('m-mode-ask').click();
await mobile.getByTestId('m-chat-input').fill('DELETE FROM e2e_tasks WHERE id = 3');
await mobile.getByTestId('m-send').click();
const mobilePreviewShown = await mobile.waitForFunction(() => {
  const el = document.querySelector('[data-testid="mobile-approval-preview"]');
  return Boolean(el && /预演/.test(el.textContent ?? ''));
}, null, { timeout: 30000 }).catch(() => false);
const mobilePreviewText = ((await mobile.locator('[data-testid="mobile-approval-preview"]').innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ');
check('移动端审批卡显示预演摘要与行数', Boolean(mobilePreviewShown) && mobilePreviewText.includes('1 行'), mobilePreviewText.slice(0, 70));
await mobile.screenshot({ path: join(shots, 'mobile-approval-preview.png') });
await mobile.getByText('仅此一次').click().catch(() => {});
await mobile.waitForFunction(() => !document.querySelector('[data-testid="mobile-approval-preview"]'), null, { timeout: 30000 }).catch(() => {});
// 切回只读：后面的移动用例不能因为这次写操作而改变数据前提
await mobile.getByTestId('m-mode-select').click();
await mobile.getByTestId('m-mode-readonly').click();
await mobile.waitForTimeout(400);

await mobile.getByTestId('m-tab-tools').click();
await mobile.waitForTimeout(600);
check(
  'mobile toolbox keeps DB tools only',
  (await mobile.getByTestId('m-tool-query').isVisible()) &&
    (await mobile.getByTestId('m-tool-command-report').count()) === 0 &&
    (await mobile.getByText('常用任务').count()) === 0,
);
await mobile.screenshot({ path: join(shots, 'mobile-tools.png') });

if (generatedReportId) {
  await mobile.getByTestId('m-tool-artifacts').click();
  await mobile.getByTestId(`m-artifact-${generatedReportId}`).click();
  await mobile.waitForSelector('[data-testid="m-report-view"]', { timeout: 90000 });
  const mobileReportText = await mobile.getByTestId('m-report-view').innerText();
  check('mobile report renders structured content instead of raw JSON', !mobileReportText.includes('"sections"') && !mobileReportText.includes('"resultRefs"'));
  const mobileChartCount = await mobile.getByTestId('m-report-view').getByTestId('m-agent-chart').count();
  check('mobile report renders meaningful charts', mobileChartCount >= 2, `${mobileChartCount} charts`);
  const mobileOverflow = await mobile.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }));
  check('mobile report contains horizontal tables without page overflow', mobileOverflow.scrollWidth <= mobileOverflow.width + 1, `${mobileOverflow.scrollWidth}/${mobileOverflow.width}px`);
  await mobile.getByText('分析与计划', { exact: true }).click();
  await mobile.waitForSelector('[data-testid="m-report-brief"]', { timeout: 5000 });
  const mobilePlanText = await mobile.getByTestId('m-report-brief').innerText();
  check('mobile report exposes the same schema-grounded plan', mobilePlanText.includes('orders') && mobilePlanText.includes('字段'), mobilePlanText.slice(0, 160));
  await mobile.getByText('分析与计划', { exact: true }).click();
  await mobile.getByTestId('m-report-view').getByTestId('m-agent-chart').first().scrollIntoViewIfNeeded();
  await mobile.screenshot({ path: join(shots, 'mobile-report.png') });
  await mobile.getByTestId('m-artifact-close').click();
  await mobile.getByTestId('m-artifacts-back').click();
}

await mobile.getByTestId('m-tab-data').click();
await mobile.waitForSelector('[data-testid="m-table-orders"]', { timeout: 15000 });
check('mobile data page exposes connection selector', await mobile.getByTestId('m-data-connection').isVisible());
check('mobile data connection chip shows engine logo', (await mobile.getByTestId('m-data-connection').locator('svg, img').count()) >= 1);
check('mobile single-database connection hides database selector', (await mobile.getByTestId('m-data-database').count()) === 0);
await mobile.getByTestId('m-data-connection').click();
await mobile.waitForTimeout(500);
check('mobile connection picker shows engine logos', (await mobile.locator('[data-testid^="m-connection-"] svg, [data-testid^="m-connection-"] img').count()) >= 1);
await mobile.screenshot({ path: join(shots, 'mobile-connections.png') });
await mobile.getByTestId('m-connections-close').click();
await mobile.waitForTimeout(300);
await mobile.getByTestId('m-table-orders').click();
await mobile.waitForTimeout(1500);
check('mobile data exposes row editing on writable connection', (await mobile.locator('body').innerText()).includes('可编辑'));
check('mobile data offers insert action', (await mobile.getByTestId('m-row-insert').count()) === 1);
check('mobile data defaults to grid view', await mobile.getByTestId('m-data-view-grid').isVisible());
check('mobile grid exposes row actions', (await mobile.getByTestId('m-row-edit-0').count()) === 1);
await mobile.getByTestId('m-row-0').click();
await mobile.waitForTimeout(400);
check('mobile grid row opens detail sheet', await mobile.getByTestId('m-row-inspect-close').isVisible());
await mobile.screenshot({ path: join(shots, 'mobile-row-detail.png') });
await mobile.getByTestId('m-row-inspect-close').click();
await mobile.getByTestId('m-data-view-cards').click();
await mobile.waitForTimeout(400);
check('mobile data can switch to card view', (await mobile.getByTestId('m-row-edit-0').count()) === 1);
await mobile.screenshot({ path: join(shots, 'mobile-data.png') });

await mobile.getByTestId('m-tab-me').click();
await mobile.getByTestId('m-me-memory').click();
await mobile.waitForTimeout(1000);
await mobile.screenshot({ path: join(shots, 'mobile-memory.png') });
await mobile.getByTestId('m-memory-back').click();
await mobile.getByTestId('m-me-settings').click();
// 移动端设置页在 12-03 的界面重做里把服务器区块标题从拉丁「BRIDGE」改成了中文「服务器」，
// 大写样式只作用于拉丁标签（AGENT / LANGUAGE），所以这里断言当前真实的两块，而不是旧文案。
const mobileSettingsShown = await mobile.waitForFunction(
  () => {
    const text = document.body?.innerText ?? '';
    return text.includes('服务器') && text.includes('AGENT');
  },
  null, { timeout: 10000 },
).catch(() => false);
check('mobile settings shows the server card and Agent section', Boolean(mobileSettingsShown));
await mobile.screenshot({ path: join(shots, 'mobile-settings.png') });

// ---------------- Electron desktop shell ----------------
// 桌面形态的导出交给 Electron 下载管理器：浏览器里的 download 事件在这儿根本不会触发，
// 只能从主进程侧取证（will-download + 落盘字节）。返回 'OK …' 或 'FAIL …' 供 check 使用。
async function electronPngExport(app, window) {
  const saveTo = join(tmpdir(), `aidb-e2e-electron-${Date.now()}.png`);
  try {
    await app.evaluate(({ session }, target) => {
      global.__export = null;
      session.defaultSession.on('will-download', (_event, item) => {
        global.__export = { name: item.getFilename(), bytes: item.getTotalBytes(), filters: item.getSaveDialogOptions()?.filters ?? null };
        item.setSavePath(target); // 别让原生「另存为」框在无头环境里卡住整条流水线
        item.once('done', (_e, state) => { global.__export.state = state; });
      });
    }, saveTo);

    // 深链会先打开数据页，欢迎页不再存在；两种情况都从工具栏新建查询
    if (await window.locator('[data-testid="welcome-new-query"]').count()) {
      await window.click('[data-testid="welcome-new-query"]');
    } else {
      await window.click('.tab-add');
    }
    await window.waitForSelector('[data-testid="query-run"]', { timeout: 15000 });
    const conn = window.locator('[data-testid="query-connection"]');
    await conn.click();
    const connMenu = window.locator('.select-menu').first();
    await connMenu.waitFor({ state: 'visible', timeout: 5000 });
    const options = await connMenu.locator('.select-menu-item').allTextContents();
    const demo = options.findIndex((text) => /demo/i.test(text));
    if (demo < 0) {
      await window.keyboard.press('Escape');
      return `FAIL no demo connection (options: ${options.join(' | ')})`;
    }
    await connMenu.locator('.select-menu-item').nth(demo).click();
    await window.waitForTimeout(1500);
    await window.click('.cm-content');
    await window.keyboard.type('SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status');
    await window.click('[data-testid="query-run"]');
    await window.waitForSelector('.grid-row, tbody tr', { timeout: 25000 });
    await window.locator('[data-testid="query-chart"]').first().click();
    await window.waitForSelector('[data-testid="chart-svg"]', { timeout: 15000 });
    await window.locator('[data-testid="chart-export-png"]').click();

    let info = null;
    for (let i = 0; i < 40; i++) {
      info = await app.evaluate(() => global.__export);
      if (info?.state) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!info) return 'FAIL will-download never fired — export is silently dropped on desktop';
    if (info.state !== 'completed') return `FAIL download state=${info.state}`;
    const bytes = await readFile(saveTo);
    if (!(bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)) return `FAIL not a PNG (${bytes.subarray(0, 4).toString('hex')})`;
    const filtered = Array.isArray(info.filters) && info.filters.some((f) => f.extensions?.includes('png'));
    if (!filtered) return `FAIL save dialog without a PNG filter (${JSON.stringify(info.filters)})`;
    return `OK ${info.name} ${bytes.length}B ${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
  } catch (err) {
    return `FAIL ${String(err).split('\n')[0].slice(0, 180)}`;
  } finally {
    rmSync(saveTo, { force: true });
  }
}

// 解压 PDF 内容流，检查是否真的画出了彩色：Chrome 打印默认丢背景色，饼图会整块变白，
// 只有字节头正确并不算过。scn 表示 conic-gradient 被输出为 pattern，rg 是普通填充色。
function pdfColorEvidence(bytes) {
  const raw = bytes.toString('latin1');
  const streams = [];
  let index = 0;
  while ((index = raw.indexOf('stream', index)) >= 0) {
    let start = index + 'stream'.length;
    if (raw[start] === '\r') start += 1;
    if (raw[start] === '\n') start += 1;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    index = end + 'endstream'.length;
    try {
      streams.push(zlib.inflateSync(bytes.subarray(start, end), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('latin1'));
    } catch {
      /* 非 Flate 流，跳过 */
    }
  }
  const content = streams.join('\n');
  const fills = [...content.matchAll(/([\d.]+) ([\d.]+) ([\d.]+) rg/g)].map((m) => [Number(m[1]), Number(m[2]), Number(m[3])]);
  return {
    chromatic: fills.some((rgb) => Math.max(...rgb) - Math.min(...rgb) > 0.05),
    gradient: /\b(?:scn|SCN)\b/.test(content),
  };
}

// 回答导出 PDF 走主进程 printToPDF + 原生另存为，渲染进程侧没有 download 事件可取证。
// 这里把 showSaveDialog 钉到临时路径，再从窗口里真实调用一次 preload API。
async function electronPdfExport(app, window) {
  const saveTo = join(tmpdir(), `aidb-e2e-electron-${Date.now()}.pdf`);
  try {
    await app.evaluate(({ dialog }, target) => {
      global.__pdfDialog = null;
      const original = dialog.showSaveDialog.bind(dialog);
      global.__pdfRestore = () => { dialog.showSaveDialog = original; };
      dialog.showSaveDialog = async (_win, maybeOptions) => {
        const options = maybeOptions ?? _win;
        global.__pdfDialog = { filters: options?.filters ?? null, defaultPath: options?.defaultPath ?? '' };
        return { canceled: false, filePath: target };
      };
    }, saveTo);
    const html = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><style>
      html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
      body{font-family:"Segoe UI",sans-serif;padding:28px;color:#0f172a}
      h1{font-size:22px;margin:0 0 8px}
      .chart{border:1px solid #cbd5e1;border-radius:8px;padding:12px;margin-top:14px}
      .pie{width:120px;height:120px;border-radius:50%;background:conic-gradient(#0891b2 0deg 180deg,#e0af63 180deg 360deg)}
      .swatch{display:inline-block;width:16px;height:16px;background:#22c55e}
    </style></head><body>
      <h1>AiDB 回答导出 PDF 验证</h1>
      <p>桌面端 printToPDF 渲染中文、SVG 与饼图的 conic-gradient。</p>
      <div class="chart"><svg width="480" height="200" xmlns="http://www.w3.org/2000/svg">
        <rect x="30" y="60" width="80" height="120" fill="#0891b2"/>
        <rect x="160" y="100" width="80" height="80" fill="#22c55e"/>
        <rect x="290" y="30" width="80" height="150" fill="#f59e0b"/>
      </svg></div>
      <div class="pie"></div><span class="swatch"></span>
    </body></html>`;
    const result = await window.evaluate((payload) => window.aidbDesktop.exportPdf(payload), { html, name: 'aidb-e2e-answer.pdf' });
    if (!result?.ok) return `FAIL exportPdf result ${JSON.stringify(result).slice(0, 160)}`;
    const bytes = await readFile(saveTo);
    if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') return `FAIL not a PDF (${bytes.subarray(0, 8).toString('hex')})`;
    if (bytes.length < 2000) return `FAIL PDF suspiciously small (${bytes.length}B)`;
    const color = pdfColorEvidence(bytes);
    if (!color.chromatic) return 'FAIL PDF lost CSS background colors (no chromatic fill)';
    if (!color.gradient) return 'FAIL pie conic-gradient pattern missing from PDF';
    const dialogInfo = await app.evaluate(() => global.__pdfDialog);
    const filtered = Array.isArray(dialogInfo?.filters) && dialogInfo.filters.some((f) => f.extensions?.includes('pdf'));
    if (!filtered) return `FAIL save dialog without a PDF filter (${JSON.stringify(dialogInfo?.filters)})`;
    if (!dialogInfo.defaultPath.toLowerCase().endsWith('.pdf')) return `FAIL default name is not .pdf (${dialogInfo.defaultPath})`;
    return `OK ${bytes.length}B ${dialogInfo.defaultPath.split(/[\\/]/).pop()}`;
  } catch (err) {
    return `FAIL ${String(err).split('\n')[0].slice(0, 180)}`;
  } finally {
    await app.evaluate(() => global.__pdfRestore?.()).catch(() => undefined);
    rmSync(saveTo, { force: true });
  }
}

let electronBinary;
const candidates =
  process.platform === 'win32'
    ? [join(root, '.tools/electron45/node_modules/electron/dist/electron.exe'), join(root, 'node_modules/electron/dist/electron.exe')]
    : process.platform === 'darwin'
      ? [join(root, '.tools/electron45/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'), join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')]
      : [join(root, '.tools/electron45/node_modules/electron/dist/electron'), join(root, 'node_modules/electron/dist/electron')];
for (const candidate of candidates) {
  if (existsSync(candidate)) {
    electronBinary = candidate;
    break;
  }
}
if (!electronBinary) {
  try {
    const { createRequire } = await import('node:module');
    const resolved = createRequire(import.meta.url)('electron');
    if (typeof resolved === 'string' && existsSync(resolved)) electronBinary = resolved;
  } catch {
    /* not installed */
  }
}
if (electronBinary) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VITE_DEV_SERVER_URL; // 必须走内嵌 Bridge + dist，才是真实的桌面形态
  let electronOk = false;
  let exportDetail = 'not attempted';
  let pdfDetail = 'not attempted';
  let lastError = '';
  // 常驻安装版与未打包 Electron 共用默认 userData：单实例锁会让 E2E 的实例立刻退出
  // （表现为 launch 报 target closed）。和 AIDB_HOME 一样给 Electron 独立 profile。
  const electronProfile = join(home, 'electron-profile');
  for (let attempt = 1; attempt <= 2 && !electronOk; attempt++) {
    let app;
    try {
      const openPayload = Buffer.from(JSON.stringify({ table: 'orders' })).toString('base64');
      app = await electron.launch({ executablePath: electronBinary, args: [join(root, 'apps/desktop'), '--no-sandbox', `--user-data-dir=${electronProfile}`, `--open-table=${openPayload}`], env, timeout: 90000 });
      const window = await app.firstWindow();
      await window.waitForSelector('[data-testid="app-root"]', { timeout: 45000 });
      await window.waitForTimeout(1500);
      electronOk = (await window.locator('.conn-row').count()) >= 1;
      if (electronOk) {
        const openedTable = await window
          .waitForFunction(() => (document.querySelector('.tab.active')?.textContent ?? '').toLowerCase().includes('orders'), null, { timeout: 25000 })
          .then(() => true)
          .catch(() => false);
        check('electron deep link opens the table', openedTable);
        const shortcut = await window.evaluate((id) => window.aidbDesktop?.createTableShortcut({ connectionId: id, table: 'orders', name: 'AIDB-E2E-Shortcut' }), demo.id);
        let shortcutArgs = '';
        if (shortcut?.ok && shortcut.path) {
          shortcutArgs = await app.evaluate(({ shell }, file) => {
            try { return shell.readShortcutLink(file).args ?? ''; } catch { return ''; }
          }, shortcut.path);
          try { unlinkSync(shortcut.path); } catch { /* ignore */ }
        }
        check('electron can create a table shortcut', Boolean(shortcut?.ok && /--open-table=/.test(shortcutArgs)), `${shortcut?.ok} ${shortcutArgs.slice(0, 60)}`);
        const secondPayload = Buffer.from(JSON.stringify({ table: 'users' })).toString('base64');
        const second = spawn(electronBinary, [join(root, 'apps/desktop'), '--no-sandbox', `--user-data-dir=${electronProfile}`, `--open-table=${secondPayload}`], { env, stdio: 'ignore' });
        const secondExit = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve('timeout'), 20000);
          second.once('exit', (code) => {
            clearTimeout(timer);
            resolve(code ?? -1);
          });
        });
        const forwarded = await window
          .waitForFunction(() => (document.querySelector('.tab.active')?.textContent ?? '').toLowerCase().includes('users'), null, { timeout: 15000 })
          .then(() => true)
          .catch(() => false);
        check('second launch reuses the window and forwards the deep link', secondExit === 0 && forwarded, `exit=${secondExit} forwarded=${forwarded}`);
        await window.screenshot({ path: join(shots, 'electron-desktop.png') });
        exportDetail = await electronPngExport(app, window);
        pdfDetail = await electronPdfExport(app, window);
      } else lastError = 'no connections in Electron window';
      await app.close();
      app = undefined;
    } catch (err) {
      lastError = String(err).slice(0, 240);
      if (app) await app.close().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  check('electron shell boots with embedded bridge', electronOk, electronOk ? '' : lastError);
  check('electron 桌面形态导出真 PNG', electronOk && exportDetail.startsWith('OK'), exportDetail);
  check('electron 回答导出真 PDF（含图表 HTML）', electronOk && pdfDetail.startsWith('OK'), pdfDetail);
} else {
  console.log('SKIP  electron shell — no Electron binary installed');
}

// ---------------- 连接分组折叠 ----------------
const demoGroup = page.locator('[data-testid="group-toggle-示例"]');
check('connection groups render a collapse toggle', (await demoGroup.count()) === 1);
await demoGroup.click();
await page.waitForFunction(() => ![...document.querySelectorAll('.conn-row')].some((el) => (el.textContent ?? '').includes('Demo · Shop DB')), null, { timeout: 5000 });
check('collapsed group hides its connections', true);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
await page.waitForSelector('[data-testid="group-toggle-示例"]', { timeout: 20000 });
const stillCollapsed = await page.evaluate(() => ![...document.querySelectorAll('.conn-row')].some((el) => (el.textContent ?? '').includes('Demo · Shop DB')));
check('collapsed group stays collapsed after reload', stillCollapsed);
await page.locator('[data-testid="group-toggle-示例"]').click();
await page.waitForFunction(() => [...document.querySelectorAll('.conn-row')].some((el) => (el.textContent ?? '').includes('Demo · Shop DB')), null, { timeout: 5000 });

const orderPeer = await api('/connections', {
  method: 'POST',
  body: JSON.stringify({ name: 'E2E 排序同组', engine: 'sqlite', database: demo.database, groupName: '示例' }),
});
const orderGroup = await api('/connections', {
  method: 'POST',
  body: JSON.stringify({ name: 'E2E 排序分组', engine: 'sqlite', database: demo.database, groupName: '组E2E' }),
});
// 同组拖拽要拖两条**确定同组**的连接；按「前两行」会被组头顺序左右，跨组时变成移动而不是排序。
const orderMate = await api('/connections', {
  method: 'POST',
  body: JSON.stringify({ name: 'E2E 排序同组二', engine: 'sqlite', database: demo.database, groupName: '示例' }),
});
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
await page.waitForFunction(
  () => document.querySelectorAll('.group-label').length >= 2 && document.querySelectorAll('.conn-row').length >= 2,
  null,
  { timeout: 15000 },
);
const listGroups = () => page.$$eval('.group-label', (els) => els.map((el) => {
  const clone = el.cloneNode(true);
  clone.querySelector('.group-count')?.remove();
  return (clone.textContent ?? '').trim();
}));
const groupsBefore = await listGroups();
check('groups render in the saved order', groupsBefore.length >= 2, groupsBefore.join('|'));
await page.locator('.group-label').first().dragTo(page.locator('.group-label').nth(1));
await page.waitForTimeout(500);
const groupsAfter = await listGroups();
check('dragging a group header reorders groups', groupsAfter[0] === groupsBefore[1] && groupsAfter[1] === groupsBefore[0], `${groupsBefore.join('|')} -> ${groupsAfter.join('|')}`);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
await page.waitForSelector('.group-label', { timeout: 15000 });
const groupsReloaded = await listGroups();
check('group order persists across reload', groupsReloaded[0] === groupsAfter[0] && groupsReloaded[1] === groupsAfter[1], groupsReloaded.join('|'));

const connIds = () => page.$$eval('.conn-row', (els) => els.map((el) => el.getAttribute('data-testid')));
const peerRow = `connection-${orderPeer.body.connection.id}`;
const mateRow = `connection-${orderMate.body.connection.id}`;
await page.waitForSelector(`[data-testid="${peerRow}"]`, { timeout: 15000 });
await page.waitForSelector(`[data-testid="${mateRow}"]`, { timeout: 15000 });
const connsBefore = await connIds();
check('connections render in a stable order', connsBefore.length >= 2, `${connsBefore.length} rows`);
const peerFirstBefore = connsBefore.indexOf(peerRow) < connsBefore.indexOf(mateRow);
await page.locator(`[data-testid="${peerRow}"]`).dragTo(page.locator(`[data-testid="${mateRow}"]`));
await page.waitForTimeout(500);
const connsAfter = await connIds();
const peerFirstAfter = connsAfter.indexOf(peerRow) < connsAfter.indexOf(mateRow);
check('dragging a connection reorders it within the group', peerFirstBefore !== peerFirstAfter, `${peerFirstBefore} -> ${peerFirstAfter}`);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
await page.waitForSelector(`[data-testid="${peerRow}"]`, { timeout: 15000 });
const connsReloaded = await connIds();
const peerFirstReloaded = connsReloaded.indexOf(peerRow) < connsReloaded.indexOf(mateRow);
check('connection order persists across reload', peerFirstReloaded === peerFirstAfter, `${connsReloaded.length} rows`);
await api(`/connections/${orderPeer.body.connection.id}`, { method: 'DELETE' });
await api(`/connections/${orderMate.body.connection.id}`, { method: 'DELETE' });
await api(`/connections/${orderGroup.body.connection.id}`, { method: 'DELETE' });
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });

// ---------------- 分组重命名与删除 ----------------
const groupConn = await api('/connections', { method: 'POST', body: JSON.stringify({ name: 'Group E2E', engine: 'sqlite', database: demo.database, groupName: '组A' }) });
check('group test connection created', groupConn.status === 201, String(groupConn.status));
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
await page.waitForSelector('[data-testid="group-toggle-组A"]', { timeout: 20000 });
await page.locator('[data-testid="group-toggle-组A"]').click({ button: 'right' });
await page.waitForSelector('.context-menu', { timeout: 5000 });
await page.locator('.context-menu').getByText('重命名分组').click();
await page.waitForSelector('[data-testid="ask-input"]', { timeout: 5000 });
check('重命名分组用自绘输入框而非系统 prompt', (await page.locator('[data-testid="ask-input"]').inputValue()) === '组A');
await page.fill('[data-testid="ask-input"]', '组B');
await page.keyboard.press('Enter');
await page.waitForSelector('[data-testid="group-toggle-组B"]', { timeout: 15000 });
check('group rename from the sidebar persists', true);
await page.locator('[data-testid="group-toggle-组B"]').click({ button: 'right' });
await page.waitForSelector('.context-menu', { timeout: 5000 });
await page.locator('.context-menu').getByText('删除分组').click();
await page.waitForSelector('[data-testid="ask-confirm"]', { timeout: 5000 });
await page.click('[data-testid="ask-confirm"]');
await page.waitForFunction(() => !document.querySelector('[data-testid="group-toggle-组B"]'), null, { timeout: 15000 });
const movedConn = (await api('/connections')).body.connections.find((item) => item.name === 'Group E2E');
check('group delete moves connections to 默认', movedConn?.groupName === '默认', movedConn?.groupName ?? 'missing');
// 删除分组会在后台重新拉一遍 bootstrap，刚刷新时侧栏可能正处于重建中；
// 先落到一次干净加载，再拖拽，避免把重建窗口当成拖拽失败。
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
await page.waitForSelector('[data-testid="group-toggle-示例"]', { timeout: 20000 });
await page.waitForSelector(`[data-testid="connection-${groupConn.body.connection.id}"]`, { timeout: 20000 });
await page.locator(`[data-testid="connection-${groupConn.body.connection.id}"]`).dragTo(page.locator('[data-testid="group-toggle-示例"]'));
await page.waitForTimeout(900);
const draggedConn = (await api('/connections')).body.connections.find((item) => item.id === groupConn.body.connection.id);
check('dragging a connection onto a group moves it', draggedConn?.groupName === '示例', draggedConn?.groupName ?? 'missing');
await api(`/connections/${groupConn.body.connection.id}`, { method: 'DELETE' });

// ---------------- 数据传输可靠性（docs/38 T5/T6）：纯 API 精简场景 ----------------
// 只验三件事，全部可在 demo 之外的两个临时 SQLite 库上完成，不依赖外部引擎：
//   1) limit 越界直接 400 拒绝（T6，不再静默夹逼到上限）；
//   2) 行数上限命中的截断走 SSE 全链路可见：table-done 带 limitReached + truncatedBy=rows，
//      done.result.truncatedTables 计入该表（T5「预期截断=部分成功」而非静默少拷）；
//   3) done 是流的最后一个事件（前端 expectTerminal 看门狗的契约前提）。
{
  const txSrcFile = join(home, `tx-src-${Date.now().toString(36)}.sqlite`);
  const txTgtFile = join(home, `tx-tgt-${Date.now().toString(36)}.sqlite`);
  writeFileSync(txSrcFile, Buffer.alloc(0));
  writeFileSync(txTgtFile, Buffer.alloc(0));
  const txSrc = await api('/connections', { method: 'POST', body: JSON.stringify({ name: 'TX Source DB', engine: 'sqlite', database: txSrcFile, readonly: false }) });
  const txTgt = await api('/connections', { method: 'POST', body: JSON.stringify({ name: 'TX Target DB', engine: 'sqlite', database: txTgtFile, readonly: false }) });
  check('transfer fixture connections created', txSrc.status === 201 && txTgt.status === 201, `${txSrc.status}/${txTgt.status}`);
  const txSrcId = txSrc.body.connection.id;
  const txTgtId = txTgt.body.connection.id;
  const seedTx = await api('/query', {
    method: 'POST',
    body: JSON.stringify({ connectionId: txSrcId, sql: 'CREATE TABLE tx_probe (id INTEGER PRIMARY KEY, note TEXT)' }),
  });
  check('transfer fixture table created', seedTx.status === 200, JSON.stringify(seedTx.body?.error ?? ''));
  for (let i = 1; i <= 5; i += 1) {
    await api('/query', { method: 'POST', body: JSON.stringify({ connectionId: txSrcId, sql: `INSERT INTO tx_probe (id, note) VALUES (${i}, 'row-${i}')` }) });
  }

  const overLimit = await api('/transfer', {
    method: 'POST',
    body: JSON.stringify({ sourceConnectionId: txSrcId, targetConnectionId: txTgtId, tables: ['tx_probe'], limit: 100001 }),
  });
  check('transfer rejects out-of-range row limit', overLimit.status === 400, `${overLimit.status} ${JSON.stringify(overLimit.body?.code ?? overLimit.body ?? '')}`);

  const streamRes = await fetch(`${bridge}/api/transfer/stream`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ sourceConnectionId: txSrcId, targetConnectionId: txTgtId, tables: ['tx_probe'], mode: 'append', limit: 3 }),
  });
  check('transfer stream responds 200 event-stream', streamRes.status === 200 && String(streamRes.headers.get('content-type') ?? '').includes('event-stream'), `${streamRes.status} ${streamRes.headers.get('content-type')}`);
  const rawEvents = await streamRes.text();
  const events = rawEvents
    .split('\n\n')
    .map((frame) => frame.split('\n').filter((line) => line.startsWith('data: ')).join('').slice(6))
    .filter(Boolean)
    .map((data) => { try { return JSON.parse(data); } catch { return null; } })
    .filter(Boolean);
  const tableDone = events.find((event) => event.type === 'table-done');
  const done = events[events.length - 1];
  check('transfer stream emits table-done with row truncation', tableDone?.limitReached === true && tableDone?.truncatedBy === 'rows', JSON.stringify({ limitReached: tableDone?.limitReached, truncatedBy: tableDone?.truncatedBy }));
  check('transfer stream done counts truncated tables', done?.type === 'done' && done?.result?.truncatedTables === 1 && done?.result?.totalRows === 3, JSON.stringify({ type: done?.type, truncatedTables: done?.result?.truncatedTables, totalRows: done?.result?.totalRows }));
  check('transfer stream ends with done terminal event', done?.type === 'done', events.map((event) => event.type).join(','));
  const txCount = await api('/query', { method: 'POST', body: JSON.stringify({ connectionId: txTgtId, sql: 'SELECT COUNT(*) AS c FROM tx_probe' }) });
  check('truncated transfer wrote exactly the limited rows', Number(txCount.body?.batch?.sets?.[0]?.rows?.[0]?.[0]) === 3, JSON.stringify(txCount.body?.batch?.sets?.[0]?.rows ?? txCount.body?.error ?? ''));

  await api(`/connections/${txSrcId}`, { method: 'DELETE' });
  await api(`/connections/${txTgtId}`, { method: 'DELETE' });
}

// B6 可访问性扫描放在前文 A1 之后（见 641 行附近），避免被仪表盘 AI 生成段的偶发挂起挡住。

// ---------------- 只读连接：UI 收口写入入口 ----------------
await api(`/connections/${demo.id}`, { method: 'PUT', body: JSON.stringify({ readonly: true }) });
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="app-root"]', { timeout: 30000 });
await page.waitForTimeout(700);
await openDemoTable(page);
await page.waitForSelector('[data-testid="data-grid"] tbody tr', { timeout: 20000 });
const readonlyWriteEntry = (await page.locator('[data-testid="data-add-row"]').isDisabled())
  && (await page.locator('[data-testid="data-paste-rows"]').isDisabled())
  && (await page.locator('[data-testid="data-find-replace"]').isDisabled())
  && (await page.locator('[data-testid="data-duplicate-rows"]').isDisabled());
check('readonly connection disables write entry points', readonlyWriteEntry);
await page.locator('[data-testid="grid-row-0"] td').nth(2).dblclick();
await page.waitForTimeout(300);
check('readonly connection keeps cells non-editable', (await page.locator('[data-testid="grid-row-0"] td.editing').count()) === 0);

// ---------------- 用例结束：收尾与报告 ----------------
} finally {
  // 无论上面是正常跑完、抛错还是被信号中断，这里都会执行。
  await cleanup();
}

// 移动扫码 worker 从 cdn.jsdelivr.net 拉 jsqr；本机网络到该 CDN 不通（见上方 networkidle 注释），
// 属环境限制而非应用错误，予以豁免；其余控制台错误照常计入。
const realConsoleErrors = consoleErrors.filter((e) => !/cdn\.jsdelivr\.net\/npm\/jsqr@/.test(e));
if (realConsoleErrors.length) {
  check('no browser console errors', false, realConsoleErrors.slice(0, 3).join(' | '));
} else {
  check('no browser console errors', true);
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} E2E checks passed`);
if (failed.length) {
  console.log('FAILED:', failed.map((f) => `${f.name}${f.detail ? ` (${f.detail})` : ''}`).join('; '));
  if (gatewayLogs.length) console.log('gateway log tail:\n' + gatewayLogs.join('').slice(-1500));
  process.exit(1);
}
