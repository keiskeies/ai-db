import test from 'node:test';
import assert from 'node:assert/strict';
import { isBridgeBootstrap, isBridgeHealth } from '../src/lib/bridgePayload';

test('健康校验：必须是带 version 的对象，任意 200 的站点/数组都不算', () => {
  assert.equal(isBridgeHealth({ ok: true, version: '0.0.12', status: 'alive' }), true);
  assert.equal(isBridgeHealth({ ok: true }), false, '缺 version 不算');
  assert.equal(isBridgeHealth({ ok: false, version: '0.0.12' }), false);
  assert.equal(isBridgeHealth([1, 2, 3]), false, '数组（demo.com 返回的形状）不算');
  assert.equal(isBridgeHealth('<html></html>'), false);
  assert.equal(isBridgeHealth(null), false);
});

test('bootstrap 校验：数组/缺 connections/缺 settings.agent 全部拒绝', () => {
  const good = { connections: [], settings: { agent: { model: 'x' } } };
  assert.equal(isBridgeBootstrap(good), true);
  assert.equal(isBridgeBootstrap([...Array(10).keys()]), false, '数组不算');
  assert.equal(isBridgeBootstrap({ settings: { agent: {} } }), false, '缺 connections');
  assert.equal(isBridgeBootstrap({ connections: [], settings: {} }), false, '缺 agent');
  assert.equal(isBridgeBootstrap({ connections: [], settings: null }), false);
  assert.equal(isBridgeBootstrap(undefined), false);
});
