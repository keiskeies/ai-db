import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidServerUrl, nextConfigForServer } from '../src/lib/serverChange';

const config = { baseUrl: 'http://192.168.31.38:9123', token: 'tok_123', deviceId: 'dev_1' };

test('改地址沿用令牌与设备 id，只换 baseUrl 并规范化', () => {
  const next = nextConfigForServer(config, 'https://www.demo.com/');
  assert.deepEqual(next, { baseUrl: 'https://www.demo.com', token: 'tok_123', deviceId: 'dev_1' });
  const bare = nextConfigForServer(config, '192.168.31.38:9123');
  assert.equal(bare.baseUrl, 'http://192.168.31.38:9123', '缺省 scheme 补 http');
  assert.equal(config.baseUrl, 'http://192.168.31.38:9123', '不修改入参');
});

test('地址校验从宽但拒绝非法/带凭据的 URL', () => {
  assert.equal(isValidServerUrl('https://www.demo.com'), true);
  assert.equal(isValidServerUrl('http://192.168.1.10:8787'), true);
  assert.equal(isValidServerUrl('192.168.1.10:8787'), true, '允许省略 scheme');
  assert.equal(isValidServerUrl('ftp://www.demo.com'), false);
  assert.equal(isValidServerUrl('not a url'), false);
  assert.equal(isValidServerUrl('https://user:pass@www.demo.com'), false);
});
