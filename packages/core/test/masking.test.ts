import assert from 'node:assert/strict';
import test from 'node:test';
import { MASKED_VALUE, maskByConnection, maskColumnSet, maskResultSet } from '../src/masking';

const cols = [{ name: 'id' }, { name: 'phone' }, { name: 'Email' }, { name: 'ssn' }, { name: 'name' }];
// id, phone, Email, ssn, name
const rows = [
  [1, '13800000000', 'a@b.com', '110101199001011111', 'Alice'],
  [2, null, undefined, '110101199001012222', 'Bob'],
];

test('命中列且非空 → ••••；空值保留；非敏感列原样', () => {
  const sensitive = maskColumnSet(['phone', 'email', 'ssn']);
  const masked = maskResultSet(cols, rows, sensitive);
  // 第一行：phone/email/ssn 全遮罩，id/name 保留
  assert.deepEqual(masked[0], [1, MASKED_VALUE, MASKED_VALUE, MASKED_VALUE, 'Alice']);
  // 第二行：phone=null、email=undefined 保留（空值不遮），ssn 遮罩
  assert.equal(masked[1][0], 2);
  assert.equal(masked[1][1], null);
  assert.equal(masked[1][2], undefined);
  assert.equal(masked[1][3], MASKED_VALUE);
  assert.equal(masked[1][4], 'Bob');
});

test('列名大小写不敏感（Email 命中 email）', () => {
  const sensitive = maskColumnSet(['email']);
  const masked = maskResultSet(cols, rows, sensitive);
  assert.equal(masked[0][2], MASKED_VALUE);
});

test('没有敏感列 / 空行：不改动内容，但返回副本（不共享引用）', () => {
  const out = maskResultSet(cols, rows, maskColumnSet([]));
  assert.deepEqual(out[0], rows[0]);
  out[0][4] = 'changed';
  assert.equal(rows[0][4], 'Alice', '入参不能被原地改写');
});

test('敏感列都不在本结果集：原样（副本）返回', () => {
  const out = maskResultSet([{ name: 'id' }], [[42]], maskColumnSet(['phone']));
  assert.deepEqual(out, [[42]]);
});

test('maskByConnection：连接没配 maskColumns 时全部原样', () => {
  const out = maskByConnection({ maskColumns: [] }, cols, rows);
  assert.deepEqual(out, rows);
});

test('maskByConnection：按连接配置脱敏，效果与直接 set 一致', () => {
  const out = maskByConnection({ maskColumns: ['phone', 'ssn'] }, cols, rows);
  assert.equal(out[0][1], MASKED_VALUE);
  assert.equal(out[0][3], MASKED_VALUE);
  assert.equal(out[0][4], 'Alice');
});
