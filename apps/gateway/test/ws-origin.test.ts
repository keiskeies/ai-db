import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isWsOriginAllowed } from '../src/server';

// 手机（Android WebSocket 实现会带 Origin）连的是通配绑定下的局域网 IP，
// 白名单里没有它；同源请求必须放行，跨站来源仍然拒绝。
test('WS Origin 校验：无 Origin 放行，同源放行，跨站拒绝', () => {
  const allowed = new Set(['http://127.0.0.1:6289', 'https://public.example.com']);
  assert.equal(isWsOriginAllowed(undefined, '192.168.31.38:6289', allowed), true);
  assert.equal(isWsOriginAllowed('http://127.0.0.1:6289', '192.168.31.38:6289', allowed), true);
  assert.equal(isWsOriginAllowed('http://192.168.31.38:6289', '192.168.31.38:6289', allowed), true);
  assert.equal(isWsOriginAllowed('http://192.168.31.38:9999', '192.168.31.38:6289', allowed), false);
  assert.equal(isWsOriginAllowed('http://evil.example', '192.168.31.38:6289', allowed), false);
  assert.equal(isWsOriginAllowed('not-a-url', '192.168.31.38:6289', allowed), false);
});
