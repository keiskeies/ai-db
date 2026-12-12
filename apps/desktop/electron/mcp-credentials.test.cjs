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
