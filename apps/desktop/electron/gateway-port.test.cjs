const assert = require('node:assert/strict');
const { test } = require('node:test');
const { resolveGatewayPort, normalizePort } = require('./gateway-port.cjs');

// 反向代理要稳定上游：固定端口必须可配置，但进程内重启的 keep 优先级更高。
test('端口优先级：keep > AIDB_PORT > 随机', () => {
  assert.deepEqual(resolveGatewayPort(50001, '8787'), { port: 50001, source: 'keep' });
  assert.deepEqual(resolveGatewayPort(null, '8787'), { port: 8787, source: 'env' });
  assert.deepEqual(resolveGatewayPort(undefined, undefined), { port: null, source: 'random' });
});

test('非法端口（0/负数/超界/非数字/空串）一律忽略', () => {
  for (const bad of [0, -1, 65536, 'abc', '', ' ', null, undefined, NaN, 3.14]) {
    assert.equal(normalizePort(bad), null);
    assert.deepEqual(resolveGatewayPort(null, bad), { port: null, source: 'random' });
  }
  assert.equal(normalizePort('8787'), 8787);
  assert.equal(normalizePort(1), 1);
  assert.equal(normalizePort(65535), 65535);
});
