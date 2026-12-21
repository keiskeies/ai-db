import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeRestoredTabs } from '../src/lib/sessionRestore';

// docs/36 §8.1：重启恢复标签页的校验语义——磁盘上的数据一律不可信，
// 不合格整条丢弃并计数，绝不让坏数据把启动搞崩。
const dataTab = { id: 'd1', kind: 'data', title: 't_users', connectionId: 'c1', database: 'db', table: 'users' };
const queryTab = { id: 'q1', kind: 'query', title: 'Q1', connectionId: 'c1', sql: 'SELECT 1' };

test('sanitizeRestoredTabs：没有存档返回 null，空数组且全失效返回计数', () => {
  assert.equal(sanitizeRestoredTabs(undefined, new Set(['c1'])), null);
  assert.deepEqual(sanitizeRestoredTabs([], new Set(['c1'])), { tabs: [], skipped: 0 });
});

test('sanitizeRestoredTabs：连接仍存活的标签原样恢复', () => {
  const r = sanitizeRestoredTabs([dataTab, queryTab], new Set(['c1']));
  assert.equal(r?.skipped, 0);
  assert.deepEqual(r?.tabs, [
    { id: 'd1', title: 't_users', connectionId: 'c1', database: 'db', kind: 'data', table: 'users' },
    { id: 'q1', title: 'Q1', connectionId: 'c1', kind: 'query', sql: 'SELECT 1' },
  ]);
});

test('sanitizeRestoredTabs：连接被删的标签整条跳过并计数', () => {
  const r = sanitizeRestoredTabs([dataTab, { ...queryTab, id: 'q9', connectionId: 'gone' }], new Set(['c1']));
  assert.equal(r?.tabs.length, 1);
  assert.equal(r?.skipped, 1);
});

test('sanitizeRestoredTabs：welcome/settings/未知 kind/缺必填字段/非对象 全部丢弃', () => {
  const bad = [
    { id: 'welcome', kind: 'welcome', title: '欢迎' },
    { id: 's1', kind: 'settings', title: '设置', section: 'about' },
    { id: 'x1', kind: 'time-travel', title: '?', connectionId: 'c1' },
    { id: 'd2', kind: 'data', title: 'no-table', connectionId: 'c1' }, // data 缺 table
    { id: 'q2', kind: 'query', title: 'no-sql', connectionId: 'c1' }, // query 缺 sql
    { id: 'n1', kind: 'data', title: 'no-conn', table: 't' }, // 缺 connectionId
    null,
    'oops',
    42,
  ];
  const r = sanitizeRestoredTabs(bad, new Set(['c1']));
  // welcome/settings 设计上不持久化 → 静默丢弃；其余 7 条是坏数据 → 计入失效提示。
  assert.deepEqual(r, { tabs: [], skipped: bad.length - 2 });
});

test('sanitizeRestoredTabs：重复 id 只留第一条（activeTabId/关闭语义依赖 id 唯一）', () => {
  const r = sanitizeRestoredTabs([dataTab, { ...queryTab, id: 'd1' }], new Set(['c1']));
  assert.equal(r?.tabs.length, 1);
  assert.equal(r?.skipped, 1);
});

test('sanitizeRestoredTabs：不认识的多余字段不带回内存（前向兼容的旧版存档）', () => {
  const r = sanitizeRestoredTabs([{ ...dataTab, futureField: 1 }], new Set(['c1']));
  assert.deepEqual(Object.keys(r!.tabs[0]).sort().join(','), 'connectionId,database,id,kind,table,title');
});
