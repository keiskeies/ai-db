import test from 'node:test';
import assert from 'node:assert/strict';
import { runPair, credentialsFromClaim } from '../bin/pair.mjs';

test('runPair 用用户提供的 URL 成功配对', async () => {
  const asked = [];
  const answers = ['123456', 'http://127.0.0.1:9000'];
  const io = {
    ask: async (q) => { asked.push(q); return answers.shift(); },
    log: () => {},
    writeCredentials: () => '/tmp/creds.json',
    fetch: async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:9000/api/pair/cli/claim');
      assert.equal(JSON.parse(init.body).code, '123456');
      return new Response(JSON.stringify({ token: 'cli-token', device: { id: 'dev-1', name: 'CLI Client' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  const result = await runPair(io);
  assert.equal(result.ok, true);
  assert.equal(result.credentials.url, 'http://127.0.0.1:9000');
  assert.equal(result.credentials.token, 'cli-token');
  assert.equal(asked.length, 2);
});

test('runPair 非 6 位码直接失败', async () => {
  const result = await runPair({ ask: async () => 'abc', log: () => {} });
  assert.equal(result.ok, false);
});

test('runPair 网络失败给出可读信息', async () => {
  const result = await runPair({
    ask: async () => '123456',
    log: () => {},
    fetch: async () => { throw new Error('ECONNREFUSED 127.0.0.1:8787'); },
  });
  assert.equal(result.ok, false);
});

test('credentialsFromClaim 拒绝缺 token 的响应', () => {
  assert.throws(() => credentialsFromClaim('http://x', { device: {} }), /缺少设备令牌/);
});
