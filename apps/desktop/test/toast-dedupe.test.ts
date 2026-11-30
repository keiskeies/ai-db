import assert from 'node:assert/strict';
import test from 'node:test';

// docs/28 B2 —— Toast 去重与堆叠：
//   · 相同 message+detail 在 1.5s（成功）/5s（错误）窗口内合并计数；
//   · 错误 toast 永不自动消失、不被后续 toast 挤掉。
const installed = await (async () => {
  globalThis.location = { hash: '#token=t', pathname: '/', search: '' } as unknown as Location;
  globalThis.history = { replaceState() {} } as unknown as History;
  const mem = new Map<string, string>();
  mem.set('aidb.locale', 'zh-CN');
  globalThis.localStorage = {
    getItem: (key: string) => mem.get(key) ?? null,
    setItem: (key: string, value: string) => void mem.set(key, String(value)),
    removeItem: (key: string) => void mem.delete(key),
    clear: () => void mem.clear(),
  } as unknown as Storage;
  globalThis.EventSource = class { addEventListener() {} close() {} } as unknown as typeof EventSource;
  globalThis.fetch = (async () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  const { useApp } = await import('../src/store');
  return { useApp };
})();

test('连续保存两次只出现一条「设置已保存 ×2」', () => {
  installed.useApp.setState({ toasts: [] });
  const { notify } = installed.useApp.getState();
  notify('success', '设置已保存');
  notify('success', '设置已保存');
  const toasts = installed.useApp.getState().toasts;
  assert.equal(toasts.length, 1, '同文案 1.5s 内应合并为一条');
  assert.equal(toasts[0].count, 2, '第二条合并进计数');
});

test('错误 toast 不会被成功 toast 挤掉', () => {
  installed.useApp.setState({ toasts: [] });
  const { notify } = installed.useApp.getState();
  notify('error', '保存失败');
  // 连续压 4 条成功 toast：非错误只保留 3 条，错误必须仍在列表里
  for (let i = 0; i < 4; i += 1) installed.useApp.getState().notify('success', `成功 ${i}`);
  const toasts = installed.useApp.getState().toasts;
  assert.ok(toasts.some((toast) => toast.kind === 'error' && toast.message === '保存失败'), '错误 toast 被成功 toast 挤掉了');
  assert.ok(toasts.filter((toast) => toast.kind === 'success').length <= 3, '成功 toast 最多保留 3 条');
});

test('错误 toast 不自动消失，需手动关闭', async () => {
  installed.useApp.setState({ toasts: [] });
  const { notify } = installed.useApp.getState();
  notify('error', '数据库连接失败');
  const id = installed.useApp.getState().toasts[0].id;
  // 等超过成功 toast 的自动收起时长，错误 toast 必须仍在
  await new Promise((resolve) => setTimeout(resolve, 4500));
  const toasts = installed.useApp.getState().toasts;
  assert.ok(toasts.some((toast) => toast.id === id), '错误 toast 不应随时间自动消失');
  installed.useApp.getState().dismissToast(id);
  assert.equal(installed.useApp.getState().toasts.length, 0, '手动关闭后消失');
});
