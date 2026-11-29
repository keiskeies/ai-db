import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MASKED_VALUE, maskByConnection } from '@aidb/core';
import { Store } from '../src/store';

const cols = [{ name: 'id' }, { name: 'Phone' }, { name: 'Email' }];

test('maskByConnection 大小写不敏感命中敏感列，空值保留', () => {
  const rows = [
    [1, '13800000000', 'a@b.c'],
    [2, null, undefined],
    [3, '', 'x@y.z'],
  ] as unknown[][];
  const out = maskByConnection({ maskColumns: ['phone', 'EMAIL'] }, cols, rows);
  assert.equal(out[0][0], 1);
  assert.equal(out[0][1], MASKED_VALUE);
  assert.equal(out[0][2], MASKED_VALUE);
  // null/undefined 保留（本就无泄密）
  assert.equal(out[1][1], null);
  assert.equal(out[1][2], undefined);
  // 空串不算 null，命中敏感列就一并遮罩（无泄密，行为一致）
  assert.equal(out[2][1], MASKED_VALUE);
  assert.equal(out[2][2], MASKED_VALUE);
});

test('未配置 maskColumns 时原样（副本）返回', () => {
  const rows = [[1, 'secret']];
  const out = maskByConnection({}, cols, rows);
  assert.deepEqual(out, rows);
  assert.notEqual(out, rows);
});

test('maskColumns 在连接上持久化：创建 / 修改 / 清空', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-mask-'));
  const store = new Store(join(dir, 't.db'), 'unit-secret');
  try {
    const created = store.createConnection({ name: 'c', engine: 'sqlite', database: ':memory:', maskColumns: ['Phone', 'email'] });
    assert.deepEqual(created.maskColumns, ['Phone', 'email']);

    const updated = store.updateConnection(created.id, { maskColumns: ['card'] });
    assert.deepEqual(updated.maskColumns, ['card']);

    // 清空：给空数组应当把已存的遮罩一起抹掉
    const cleared = store.updateConnection(created.id, { maskColumns: [] });
    assert.equal(cleared.maskColumns, undefined);

    // 未给 maskColumns 字段则保留原值（不覆盖）
    const kept = store.updateConnection(created.id, { note: 'x' });
    assert.equal(kept.maskColumns, undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
