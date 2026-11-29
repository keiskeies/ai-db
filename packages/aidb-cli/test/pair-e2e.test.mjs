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
