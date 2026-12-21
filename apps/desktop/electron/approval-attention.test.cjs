const assert = require('node:assert/strict');
const { test } = require('node:test');

const { MAX_BADGE_COUNT, normalizePendingCount, planAttention } = require('./approval-attention.cjs');

test('窗口有焦点时不闪烁、不挂徽章（即便有待审批）', () => {
  assert.deepEqual(planAttention({ pendingCount: 3, focused: true }), { flash: false, badgeCount: 0 });
});

test('窗口失焦且有待审批时闪烁并挂计数徽章', () => {
  assert.deepEqual(planAttention({ pendingCount: 2, focused: false }), { flash: true, badgeCount: 2 });
});

test('待审批清零时返回清除指令（flash=false, badge=0）', () => {
  assert.deepEqual(planAttention({ pendingCount: 0, focused: false }), { flash: false, badgeCount: 0 });
});

test('徽章计数封顶在 MAX_BADGE_COUNT，避免超长读数', () => {
  const plan = planAttention({ pendingCount: MAX_BADGE_COUNT + 500, focused: false });
  assert.equal(plan.flash, true);
  assert.equal(plan.badgeCount, MAX_BADGE_COUNT);
});

test('非法上报值一律归一化为 0（等同清除），不抛异常', () => {
  for (const bad of [undefined, null, NaN, 'x', -5, -0.5, {}, [], Infinity]) {
    assert.equal(normalizePendingCount(bad), 0, `bad=${String(bad)}`);
  }
});

test('小数截断、字符串数字可用（IPC 边界宽容）', () => {
  assert.equal(normalizePendingCount(2.9), 2);
  assert.equal(normalizePendingCount('3'), 3);
});
