import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient, printResult } from '../bin/client.mjs';

test('createClient 成功解析 JSON 并返回信封', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ batch: { sets: [{ columns: [{ name: 'a' }], rows: [[1]] }] } }), { status: 200, headers: { 'content-type': 'application/json' } });
  const client = createClient({ url: 'http://127.0.0.1:1', token: 't', fetchImpl });
  const data = await client.api('/query', { method: 'POST', body: { sql: 'SELECT 1' } });
  assert.equal(data.batch.sets[0].rows[0][0], 1);
});

test('createClient 网关错误信封带 code 与退出码', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: { code: 'READONLY', message: 'CLI 凭据为只读' } }), { status: 403, headers: { 'content-type': 'application/json' } });
  const client = createClient({ url: 'http://127.0.0.1:1', token: 't', fetchImpl });
  await assert.rejects(() => client.api('/query', { method: 'POST', body: { sql: 'DELETE' } }), (err) => {
    assert.equal(err.code, 'READONLY');
    assert.equal(err.exitCode, 1);
    assert.match(err.message, /READONLY/);
    return true;
  });
});

test('createClient 连接失败返回退出码 1', async () => {
  const fetchImpl = async () => { throw new Error('ECONNREFUSED'); };
  const client = createClient({ url: 'http://127.0.0.1:1', token: 't', fetchImpl });
  await assert.rejects(() => client.api('/query'), (err) => {
    assert.equal(err.exitCode, 1);
    assert.match(err.message, /ECONNREFUSED/);
    return true;
  });
});

test('printResult table 输出第一条结果集', () => {
  const chunks = [];
  const orig = process.stdout.write;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    printResult({ batch: { sets: [{ columns: [{ name: 'n' }], rows: [[42]] }] } }, 'table');
  } finally {
    process.stdout.write = orig;
  }
  assert.match(chunks.join(''), /42/);
});
