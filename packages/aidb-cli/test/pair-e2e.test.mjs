import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const gatewayRoot = resolve(here, '../../../apps/gateway');
const repoRoot = resolve(here, '../../..');
const cli = resolve(here, '../bin/aidb.mjs');

const TOKEN = 'aidb-cli-e2e-token';
const home = mkdtempSync(join(tmpdir(), 'aidb-cli-e2e-'));
for (const dir of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(home, dir), { recursive: true });
const credFile = join(home, 'cli-credentials.json');
const portFile = join(home, 'port.txt');

const gw = spawn(process.execPath, ['--import', 'tsx', join(gatewayRoot, 'test/fixtures/cli-gateway.ts')], {
  cwd: repoRoot,
  env: {
    ...process.env,
    AIDB_CLI_HOME: home,
    AIDB_CLI_TOKEN: TOKEN,
    AIDB_CLI_PORT_FILE: portFile,
    AIDB_TEST_PG_TX_PORT: process.env.AIDB_TEST_PG_TX_PORT,
    AIDB_TEST_PG_TX_PASSWORD: process.env.AIDB_TEST_PG_TX_PASSWORD,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let gwStderr = '';
gw.stderr.on('data', (c) => { gwStderr += c; });
gw.stdout.on('data', () => {});

async function stopGateway() {
  if (gw.exitCode !== null || gw.signalCode !== null) return;
  const closed = once(gw, 'close');
  let timer;
  gw.kill();
  await Promise.race([closed, new Promise((r) => { timer = setTimeout(r, 10_000); })]);
  clearTimeout(timer);
  if (gw.exitCode === null && gw.signalCode === null) {
    gw.kill('SIGKILL');
    await Promise.race([closed, new Promise((r) => { timer = setTimeout(r, 5_000); })]);
    clearTimeout(timer);
  }
}

async function waitForPort() {
  for (let i = 0; i < 600; i += 1) {
    try { return Number(readFileSync(portFile, 'utf8').trim()); } catch { /* not yet */ }
    if (gw.exitCode !== null || gw.signalCode !== null) throw new Error('gateway exited: ' + gwStderr);
    await new Promise((r) => setTimeout(r, 100));
  }
  await stopGateway();
  throw new Error('gateway did not start: ' + gwStderr);
}
const port = await waitForPort();
const BASE = 'http://127.0.0.1:' + port;

test.after(async () => {
  await stopGateway();
  rmSync(home, { recursive: true, force: true });
});

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, AIDB_CLI_CREDENTIALS: credFile, ...env },
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
}

/** 走真实配对链路：桌面端（主令牌）发配对码 → CLI 只凭码 claim，把凭据落到 AIDB_CLI_CREDENTIALS。 */
async function pairCli() {
  const started = await fetch(`${BASE}/api/pair/cli/start`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN },
  });
  assert.equal(started.status, 200);
  const { code } = await started.json();
  const claimed = await fetch(`${BASE}/api/pair/cli/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, deviceName: 'CLI e2e', platform: 'cli' }),
  });
  assert.equal(claimed.status, 200);
  const body = await claimed.json();
  writeFileSync(credFile, JSON.stringify({ url: BASE, token: body.token, deviceId: body.device.id, pairedAt: new Date().toISOString() }, null, 2) + '\n');
}

test('CLI 配对 → connections 列出脱敏视图 → 只读查询/导出/schema 全通；写 SQL 被拒绝', async () => {
  await pairCli();
  const connections = runCli(['connections', '--json']);
  assert.equal(connections.status, 0, connections.stderr);
  const list = JSON.parse(connections.stdout);
  assert.ok(Array.isArray(list.connections));
  const conn = list.connections.find((item) => item.name === 'CLI e2e');
  assert.ok(conn, 'CLI e2e 连接应可见');
  assert.equal(conn.host, undefined, 'CLI 视图不得泄露 host');
  assert.equal(conn.password, undefined, 'CLI 视图不得泄露 password');
  const id = conn.id;

  const query = runCli(['query', '--connection', id, '--sql', 'SELECT product, qty FROM orders ORDER BY id', '--format', 'table']);
  assert.equal(query.status, 0, query.stderr);
  assert.match(query.stdout, /widget/);
  assert.match(query.stdout, /gadget/);

  const json = runCli(['query', '--connection', id, '--sql', 'SELECT COUNT(*) AS n FROM orders', '--format', 'json']);
  assert.equal(json.status, 0, json.stderr);
  const body = JSON.parse(json.stdout);
  assert.equal(body.batch.sets[0].rows[0][0], 3);

  const schema = runCli(['schema', '--connection', id, '--json']);
  assert.equal(schema.status, 0, schema.stderr);
  assert.match(schema.stdout, /orders/);

  const exportFile = join(home, 'orders.json');
  const exportResp = runCli(['export', '--connection', id, '--table', 'orders', '--format', 'json', '--output', exportFile]);
  assert.equal(exportResp.status, 0, exportResp.stderr);
  const exported = JSON.parse(readFileSync(exportFile, 'utf8'));
  assert.ok(Array.isArray(exported.rows ?? exported), '导出文件应含数据');

  // 写操作在服务端被硬拒绝，无论是否 --allow-write
  const write = runCli(['query', '--connection', id, '--sql', 'DELETE FROM orders', '--allow-write']);
  assert.equal(write.status, 1); // 网关 403 → 退出码 1
  assert.match(write.stderr, /READONLY/);
});

test('CLI 未配对时给出可读引导', () => {
  const out = runCli(['connections'], { AIDB_CLI_CREDENTIALS: join(home, 'nope.json') });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /pair/);
});

test('CLI 用法错误退出码 2', () => {
  const out = runCli(['query']);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /需要 --connection/);
});

test('CLI workspace 导出/diff 只读可用；import 写操作被只读凭据拒绝', async () => {
  await pairCli();
  const wsFile = join(home, 'workspace.json');
  const exported = runCli(['workspace', 'export', '--output', wsFile]);
  assert.equal(exported.status, 0, exported.stderr);
  assert.match(exported.stdout, /已导出工作区包/);
  const manifest = JSON.parse(readFileSync(wsFile, 'utf8'));
  assert.equal(manifest.version, 1);
  assert.ok(Array.isArray(manifest.connections));
  assert.ok(manifest.connections.every((c) => !('password' in c)), '导出连接不含明文密码');

  // diff 是只读比较，CLI 只读凭据应可用
  const diff = runCli(['workspace', 'diff', '--input', wsFile]);
  assert.equal(diff.status, 0, diff.stderr);
  const parsedDiff = JSON.parse(diff.stdout);
  assert.ok(Array.isArray(parsedDiff.items));

  // import 是写操作，CLI 只读凭据必须被服务端拒绝
  const imported = runCli(['workspace', 'import', '--input', wsFile]);
  assert.equal(imported.status, 1);
  assert.match(imported.stderr, /READONLY|SCOPE_DENIED|只读/);
});

// live-engine CI（external-engines.yml）注入 PostgreSQL 服务后，cli-gateway
// fixture 会种一个 PG 连接（engine=postgresql）；本地没有 PG 时该测试跳过。
// 这是 D3「CI 中对 SQLite/PostgreSQL 跑只读查询，退出码正确」的 PostgreSQL 半边。
test('CLI 对 PostgreSQL 连接跑只读查询，成功退出码 0；写 SQL 仍被拒', { skip: !process.env.AIDB_TEST_PG_TX_PORT }, async () => {
  const connections = runCli(['connections', '--json']);
  assert.equal(connections.status, 0, connections.stderr);
  const list = JSON.parse(connections.stdout);
  const pg = list.connections.find((item) => item.engine === 'postgresql');
  assert.ok(pg, 'PG 连接应由 fixture 种入');
  const id = pg.id;

  // 先建一张真实 PG 表用于查询（用只读 query 无法建表，直接走管理令牌/HTTP 也违反本测试语义；
  // 这里沿用外部引擎测试的做法，由 fixture 用 SQLite 种子保证存在一张表——但 PG 连接是空的，
  // 因此在测试前置通过 /connections/:id/schema 存在性校验并构造查询前，先确保库里有表）。
  const seedCreate = await fetch(`${BASE}/api/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify({
      connectionId: id,
      database: 'aidb_tx',
      sql: 'CREATE TABLE IF NOT EXISTS cli_pg_probe (id INT PRIMARY KEY, note VARCHAR(32))',
    }),
  });
  assert.equal(seedCreate.status, 200, await seedCreate.text());
  const seedInsert = await fetch(`${BASE}/api/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify({
      connectionId: id,
      database: 'aidb_tx',
      sql: "INSERT INTO cli_pg_probe VALUES (1, 'seed') ON CONFLICT DO NOTHING",
    }),
  });
  assert.equal(seedInsert.status, 200, await seedInsert.text());

  const query = runCli(['query', '--connection', id, '--sql', 'SELECT id, note FROM cli_pg_probe ORDER BY id', '--format', 'json']);
  assert.equal(query.status, 0, query.stderr);
  const body = JSON.parse(query.stdout);
  const rows = body.batch.sets[0].rows;
  assert.deepEqual(rows, [[1, 'seed']]);

  // 写 SQL 无论是否 --allow-write 都在服务端被硬拒绝（cli:readonly 中间件）。
  for (const writeSql of ['DELETE FROM cli_pg_probe', 'DROP TABLE cli_pg_probe']) {
    const write = runCli(['query', '--connection', id, '--sql', writeSql, '--allow-write']);
    assert.equal(write.status, 1, writeSql);
    assert.match(write.stderr, /READONLY/);
  }

  // 清理种子表（管理令牌绕过 cli:readonly，直接用网关写接口）。
  const drop = await fetch(`${BASE}/api/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify({ connectionId: id, database: 'aidb_tx', sql: 'DROP TABLE IF EXISTS cli_pg_probe' }),
  });
  assert.equal(drop.status, 200, await drop.text());
});
