const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } = require('node:fs');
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

test('readCredentials throws a regenerate hint on corrupted json', () => {
  const dir = join(home, 'corrupt');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'mcp-credentials.json'), '{ not json');
  process.env.AIDB_MCP_CREDENTIALS = join(dir, 'mcp-credentials.json');
  assert.throws(() => readCredentials(), /损坏/);
  // 字段不完整同样拒读
  writeFileSync(join(dir, 'mcp-credentials.json'), JSON.stringify({ url: 'http://a', token: '' }));
  assert.throws(() => readCredentials(), /不完整/);
  delete process.env.AIDB_MCP_CREDENTIALS;
});

test('writeCredentials restricts the credential file to the owner', (t) => {
  const calls = [];
  const file = join(home, 'mode-capture', 'mcp-credentials.json');
  mkdirSync(join(home, 'mode-capture'), { recursive: true });
  const captureIo = {
    writeFileSync: (f, data, opts) => { calls.push(opts?.mode); writeFileSync(f, data, opts); },
    renameSync,
    unlinkSync,
    chmodSync: (f, mode) => { calls.push(mode); },
  };
  atomicWriteCredentials(file, { url: 'http://a', token: 't', deviceId: 'd', pairedAt: 'p' }, captureIo);
  // 写盘与收尾 chmod 都必须按 0600（Windows 无 POSIX 位，但 io 调用意图同样可断言）
  assert.ok(calls.includes(0o600), 'expected an 0o600 mode passed to write/chmod');
  if (process.platform === 'win32') {
    t.skip('POSIX mode bits do not apply on Windows');
    return;
  }
  const dir = join(home, 'mode');
  writeCredentials({ url: 'http://127.0.0.1:28787', token: 't', deviceId: 'd', pairedAt: 'p' }, dir);
  assert.equal(statSync(join(dir, 'mcp-credentials.json')).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});
