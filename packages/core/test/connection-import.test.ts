import test from 'node:test';
import assert from 'node:assert/strict';
import { importDBeaverConnections, importItemToPayload } from '../src/connectionImport';

test('MySQL 连接映射 host/port/库/用户，密码只留「需补全」标记', () => {
  const res = importDBeaverConnections([
    {
      type: 'mysql',
      name: 'shop',
      properties: { host: 'db.internal', port: '3306', database: 'shop', username: 'app', password: 'secret' },
    },
  ]);
  assert.equal(res.items.length, 1);
  const item = res.items[0];
  assert.equal(item.engine, 'mysql');
  assert.equal(item.host, 'db.internal');
  assert.equal(item.port, 3306);
  assert.equal(item.database, 'shop');
  assert.equal(item.username, 'app');
  assert.equal(item.needsCredentials, true, '源里带密码 → 需补全凭据');
  const payload = importItemToPayload(item);
  assert.equal(payload.password, undefined, '明文密码绝不进 payload');
  assert.equal(payload.imported, true);
});

test('SQLite 文件型：路径映射到 database，去重键用文件路径', () => {
  const res = importDBeaverConnections([
    { type: 'sqlite', name: 'local', properties: { path: '/data/app.db' } },
  ]);
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].engine, 'sqlite');
  assert.equal(res.items[0].database, '/data/app.db');
  assert.equal(res.items[0].needsCredentials, false);
});

test('不支持的引擎进 skipped，不静默丢', () => {
  const res = importDBeaverConnections([{ type: 'hbase', name: 'h', properties: { host: 'x' } }]);
  assert.equal(res.items.length, 0);
  assert.equal(res.skipped.length, 1);
  assert.match(res.skipped[0].reason, /不支持/);
});

test('同 host/port/库/用户 重复默认只留第一条', () => {
  const base = { type: 'postgresql', name: 'a', properties: { host: 'pg', port: '5432', database: 'pub', username: 'u' } };
  const res = importDBeaverConnections([base, { ...base, name: 'b' }]);
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].name, 'a');
  assert.equal(res.skipped.length, 1);
  assert.match(res.skipped[0].reason, /重复/);
});

test('SSH 隧道：抽出 host/port/user，密码不外泄', () => {
  const res = importDBeaverConnections([
    {
      type: 'mysql',
      name: 'ssh-db',
      properties: { host: '10.0.0.5', port: 3306, username: 'root', sshHost: 'bastion', sshPort: 2222, sshUser: 'ops', sshPassword: 'pw' },
    },
  ]);
  assert.equal(res.items.length, 1);
  const item = res.items[0];
  assert.ok(item.ssh);
  assert.equal(item.ssh!.host, 'bastion');
  assert.equal(item.ssh!.port, 2222);
  assert.equal(item.ssh!.user, 'ops');
  assert.equal(item.needsCredentials, true);
  const payload = importItemToPayload(item);
  assert.ok(payload.ssh);
  assert.equal((payload.ssh as { password?: string }).password, undefined);
});

test('空 / 非数组输入安全返回空', () => {
  assert.equal(importDBeaverConnections([]).items.length, 0);
  assert.equal(importDBeaverConnections('not-json').items.length, 0);
  const fromStr = importDBeaverConnections(JSON.stringify([{ type: 'redis', name: 'r', properties: { host: 'r', port: 6379 } }]));
  assert.equal(fromStr.items.length, 1);
  assert.equal(fromStr.items[0].engine, 'redis');
});
