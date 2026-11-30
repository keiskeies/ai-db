import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);

function stubModule(id: string, exports: unknown) {
  const filename = require.resolve(id);
  const mod = new Module(filename);
  mod.filename = filename;
  mod.loaded = true;
  mod.exports = exports;
  require.cache[filename] = mod;
}

stubModule('react-native', { Platform: { OS: 'web' }, View() {}, Pressable() {} });
stubModule('lucide-react-native', { Sparkles() {}, Table2() {}, Wrench() {}, User() {} });
stubModule('../src/theme.ts', { colors: {} });
stubModule('../src/styles.ts', { styles: {} });
stubModule('../src/components/base.tsx', { Text({ children }: { children?: unknown }) { return children ?? null; } });

const { pendingApprovalBadge } = require('../src/components/BottomTabs.tsx') as typeof import('../src/components/BottomTabs');

// C8 L811：推送不可达时，应用内仍要有未处理审批的醒目数字入口。
// badge 文案逻辑抽成纯函数（组件渲染调用同一函数，测试不走 RN 渲染器）。
test('C8 待审批 badge：0 不显示', () => {
  assert.equal(pendingApprovalBadge(0), null);
});

test('C8 待审批 badge：1~9 显示数字', () => {
  assert.equal(pendingApprovalBadge(1), '1');
  assert.equal(pendingApprovalBadge(5), '5');
  assert.equal(pendingApprovalBadge(9), '9');
});

test('C8 待审批 badge：超过 9 显示 9+，不撑破 tab 图标', () => {
  assert.equal(pendingApprovalBadge(10), '9+');
  assert.equal(pendingApprovalBadge(42), '9+');
});

test('C8 待审批 badge：非法/负数按无待审批处理', () => {
  assert.equal(pendingApprovalBadge(-1), null);
  assert.equal(pendingApprovalBadge(Number.NaN), null);
  assert.equal(pendingApprovalBadge(Number.POSITIVE_INFINITY), null);
});
