import test from 'node:test';
import assert from 'node:assert/strict';
import { renderTable } from '../bin/table.mjs';

test('renderTable 输出列对齐表格', () => {
  const out = renderTable(['id', 'name'], [[1, 'Alice'], [2, 'Bob']]);
  assert.match(out, /id/);
  assert.match(out, /Alice/);
  const lines = out.split('\n');
  assert.equal(lines[0].startsWith('+'), true);
  assert.match(lines[1], /\| id\s+\| name\s+\|/);
});

test('renderTable 空结果输出占位', () => {
  assert.equal(renderTable([], []), '(空结果)');
});

test('renderTable 超宽列按比例截断不刷屏', () => {
  const columns = ['col'];
  const rows = [['x'.repeat(500)]];
  const out = renderTable(columns, rows, { maxWidth: 40 });
  const longest = Math.max(...out.split('\n').map((line) => line.length));
  assert.ok(longest <= 40, `最长的行 ${longest} 应不超过 40`);
});
