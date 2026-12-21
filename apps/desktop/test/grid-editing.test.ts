import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SORT_COLUMNS,
  moveActiveCell,
  nextSorts,
  resolveCellSubmit,
  resolveFormChanges,
  toDisplayText,
} from '../src/lib/gridEditing';

// docs/36 §5.3 U-3：表头点击的排序状态迁移。e2e 红线（orderBy/orderDir 的 csv 编码）由
// DataView 序列化保证，这里锁定的是迁移语义本身：同列循环、异列替换、Shift 追加、封顶。
test('nextSorts: 空表普通点击 = 单列 asc', () => {
  assert.deepEqual(nextSorts([], 'a', false), { sorts: [{ column: 'a', dir: 'asc' }], capped: false });
});

test('nextSorts: 同列 asc→desc→移除', () => {
  const one = nextSorts([], 'a', false).sorts;
  assert.deepEqual(nextSorts(one, 'a', false).sorts, [{ column: 'a', dir: 'desc' }]);
  assert.deepEqual(nextSorts([{ column: 'a', dir: 'desc' }], 'a', false).sorts, []);
  // Shift 对同列不改变循环语义
  assert.deepEqual(nextSorts(one, 'a', true).sorts, [{ column: 'a', dir: 'desc' }]);
});

test('nextSorts: 异列普通点击替换为单列（旧静默丢列行为改由 capped 显式提示）', () => {
  const two = nextSorts(nextSorts([], 'a', false).sorts, 'b', true).sorts;
  assert.deepEqual(nextSorts(two, 'c', false), { sorts: [{ column: 'c', dir: 'asc' }], capped: false });
});

test('nextSorts: Shift+点击追加次级列并保序', () => {
  const a = nextSorts([], 'status', false).sorts;
  const ab = nextSorts(a, 'total_cents', true);
  assert.deepEqual(ab.sorts, [{ column: 'status', dir: 'asc' }, { column: 'total_cents', dir: 'asc' }]);
  const abc = nextSorts(ab.sorts, 'channel', true);
  assert.equal(abc.sorts.length, MAX_SORT_COLUMNS);
  assert.deepEqual(abc.sorts.map((s) => s.column), ['status', 'total_cents', 'channel']);
});

test('nextSorts: 超过上限不追加并回报 capped', () => {
  const full = [
    { column: 'a', dir: 'asc' as const },
    { column: 'b', dir: 'asc' as const },
    { column: 'c', dir: 'asc' as const },
  ];
  const res = nextSorts(full, 'd', true);
  assert.equal(res.capped, true);
  assert.equal(res.sorts, full); // 原数组透传：调用方 setSorts 同引用即跳过重渲染
  // 已满时对既有列的同列循环仍可用
  assert.equal(nextSorts(full, 'b', true).sorts[1].dir, 'desc');
});

// docs/36 §5.1 U-1：单元格三态提交判定。
test('resolveCellSubmit: 显式置 NULL 优先于草稿文本', () => {
  assert.deepEqual(resolveCellSubmit(5, '7', true), { action: 'submit', value: null });
  assert.deepEqual(resolveCellSubmit(null, 'x', true), { action: 'noop' }); // 原本就是 NULL：无改动
});

test('resolveCellSubmit: 未置 NULL 时空白草稿拦截、未变 noop、有变提交', () => {
  assert.deepEqual(resolveCellSubmit(5, '', false), { action: 'empty-blocked' });
  assert.deepEqual(resolveCellSubmit(5, '  ', false), { action: 'empty-blocked' });
  assert.deepEqual(resolveCellSubmit(null, '', false), { action: 'noop' }); // NULL→空草稿：没改
  assert.deepEqual(resolveCellSubmit(5, '5', false), { action: 'noop' });
  assert.deepEqual(resolveCellSubmit(5, '7', false), { action: 'submit', value: '7' });
});

test('resolveCellSubmit: 对象原值按 stringify 文本比对（与编辑框初值映射一致）', () => {
  const orig = { a: 1 };
  assert.deepEqual(resolveCellSubmit(orig, toDisplayText(orig), false), { action: 'noop' });
});

test('resolveFormChanges: 勾选列写 null、未勾列空串视为未编辑、跳过列永不参与', () => {
  const original = { id: 1, name: 'x', note: null, qty: 2 };
  const changes = resolveFormChanges(
    original,
    { id: '9', name: 'y', note: '', qty: '' },
    {},
    (column) => column === 'id',
  );
  assert.deepEqual(changes, { name: 'y' });
  const withNulls = resolveFormChanges(original, {}, { name: true, qty: true, note: true }, (column) => column === 'id');
  assert.deepEqual(withNulls, { name: null, qty: null }); // note 原值已是 NULL → 不重复写
});

// docs/36 §5.4：网格键盘导航一步移动的语义。
test('moveActiveCell：方向键夹紧在边界内，不越界回绕', () => {
  const b = { rows: 5, cols: 4 };
  assert.deepEqual(moveActiveCell({ row: 2, col: 1 }, 'ArrowUp', b), { row: 1, col: 1 });
  assert.deepEqual(moveActiveCell({ row: 2, col: 1 }, 'ArrowDown', b), { row: 3, col: 1 });
  assert.deepEqual(moveActiveCell({ row: 2, col: 1 }, 'ArrowLeft', b), { row: 2, col: 0 });
  assert.deepEqual(moveActiveCell({ row: 2, col: 1 }, 'ArrowRight', b), { row: 2, col: 2 });
  // 边界：顶/底/左/右撞墙停在原地
  assert.deepEqual(moveActiveCell({ row: 0, col: 1 }, 'ArrowUp', b), { row: 0, col: 1 });
  assert.deepEqual(moveActiveCell({ row: 4, col: 1 }, 'ArrowDown', b), { row: 4, col: 1 });
  assert.deepEqual(moveActiveCell({ row: 2, col: 0 }, 'ArrowLeft', b), { row: 2, col: 0 });
  assert.deepEqual(moveActiveCell({ row: 2, col: 3 }, 'ArrowRight', b), { row: 2, col: 3 });
});

test('moveActiveCell：Home/End 行内跳边，Ctrl 组合跳表角', () => {
  const b = { rows: 5, cols: 4 };
  assert.deepEqual(moveActiveCell({ row: 2, col: 1 }, 'Home', b), { row: 2, col: 0 });
  assert.deepEqual(moveActiveCell({ row: 2, col: 1 }, 'End', b), { row: 2, col: 3 });
  assert.deepEqual(moveActiveCell({ row: 2, col: 1 }, 'Home', b, true), { row: 0, col: 0 });
  assert.deepEqual(moveActiveCell({ row: 2, col: 1 }, 'End', b, true), { row: 4, col: 3 });
});

test('moveActiveCell：Tab 沿阅读顺序换行，Shift+Tab 反向回上一行行尾', () => {
  const b = { rows: 3, cols: 2 };
  assert.deepEqual(moveActiveCell({ row: 0, col: 0 }, 'Tab', b), { row: 0, col: 1 });
  assert.deepEqual(moveActiveCell({ row: 0, col: 1 }, 'Tab', b), { row: 1, col: 0 }); // 换行
  assert.equal(moveActiveCell({ row: 2, col: 1 }, 'Tab', b), null); // 最后一格：放行原生 Tab，焦点离开网格
  assert.deepEqual(moveActiveCell({ row: 1, col: 0 }, 'TabBack', b), { row: 0, col: 1 });
  assert.equal(moveActiveCell({ row: 0, col: 0 }, 'TabBack', b), null); // 第一格：Shift+Tab 离开网格
});

test('moveActiveCell：空网格返回 null（没什么可聚焦的）', () => {
  assert.equal(moveActiveCell({ row: 0, col: 0 }, 'ArrowDown', { rows: 0, cols: 3 }), null);
  assert.equal(moveActiveCell({ row: 0, col: 0 }, 'ArrowDown', { rows: 3, cols: 0 }), null);
});
