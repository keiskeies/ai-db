import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config';
import {
  connectionCachePath,
  readConnectionsCache,
  toCachedConnection,
  writeConnectionsCache,
} from '../src/connectionCache';
import type { ConnectionConfig } from '@aidb/core';

function sampleConnection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: 'c1',
    name: 'demo',
    engine: 'mysql',
    color: 'blue',
    environment: 'dev',
    groupName: '默认',
    host: '127.0.0.1',
    port: 3306,
    username: 'root',
    hasPassword: true,
    password: 'secret',
    ssl: false,
    options: { replicaSet: 'rs0' },
    ssh: { host: 'proxy', port: 22, user: 'u' },
    readonly: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  } as ConnectionConfig;
}

test('cache only carries the sanitized public view, host/credentials never present', () => {
  const view = toCachedConnection(sampleConnection()) as unknown as Record<string, unknown>;
  assert.equal(view.id, 'c1');
  assert.equal(view.host, undefined);
  assert.equal((view as any).username, undefined);
  assert.equal((view as any).password, undefined);
  assert.equal((view as any).ssl, undefined);
  assert.equal((view as any).options, undefined);
  assert.equal((view as any).ssh, undefined);
  assert.equal(view.createdAt, '2026-01-01T00:00:00.000Z');
});

test('write then read round-trips the sanitized list, tolerates garbage input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-cache-'));
  try {
    const config = loadConfig({ home: dir });
    const path = connectionCachePath(config);
    assert.equal(existsSync(path), false);

    writeConnectionsCache(config, [sampleConnection()]);
    assert.equal(existsSync(path), true);

    const payload = JSON.parse(readFileSync(path, 'utf8'));
    // JSON 序列化会丢弃 undefined 字段：这里是缓存里真正长啥样的「事实」，避免 deepEqual 对齐 undefined。
    assert.deepEqual(payload.connections, [
      {
        id: 'c1', name: 'demo', engine: 'mysql', color: 'blue', environment: 'dev', groupName: '默认',
        readonly: false, hasPassword: true,
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastUsedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);

    const reread = readConnectionsCache(config);
    assert.equal(reread.length, 1);
    assert.equal(reread[0].id, 'c1');
    assert.equal(reread[0].name, 'demo');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('malformed cache file / missing cache yield empty list, never throw', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-cache-'));
  try {
    const config = loadConfig({ home: dir });
    assert.deepEqual(readConnectionsCache(config), []);

    const path = connectionCachePath(config);
    writeFileSync(path, '{ not json', 'utf8');
    assert.deepEqual(readConnectionsCache(config), []);
    writeFileSync(path, JSON.stringify({ connections: [{ id: 'x' }, { id: 'y', name: 7 }] }), 'utf8');
    assert.deepEqual(readConnectionsCache(config), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
