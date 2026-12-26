const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const main = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');

function helperSource() {
  const start = main.indexOf('function isTrustedRenderer');
  const end = main.indexOf('\nfunction sshKeyImportFailure', start);
  assert.ok(start >= 0 && end > start, 'missing isTrustedRenderer helper');
  return main.slice(start, end);
}

function handlerSource(channel) {
  let start = main.indexOf(`ipcMain.handle('${channel}'`);
  if (start < 0) start = main.indexOf(`ipcMain.on('${channel}'`);
  assert.ok(start >= 0, `missing handler: ${channel}`);
  const rest = main.slice(start + 1);
  const candidates = [rest.search(/\nipcMain\.(?:handle|on)\(/), rest.search(/\n(?:\/\/ |function )/)].filter((n) => n >= 0);
  const next = candidates.length ? Math.min(...candidates) : -1;
  return main.slice(start, next >= 0 ? start + 1 + next : main.length);
}

function loadHelper(mainWindow) {
  const context = { mainWindow };
  vm.runInNewContext(`${helperSource()}\nthis.isTrusted = isTrustedRenderer;`, context);
  return context.isTrusted;
}

function fakeWindow(overrides = {}) {
  const mainFrame = { id: 'main-frame' };
  const webContents = { mainFrame };
  return {
    mainFrame,
    webContents,
    window: { isDestroyed: () => false, webContents, ...overrides },
  };
}

test('isTrustedRenderer 只接受主窗口主 frame 的 IPC 事件', () => {
  const { window, webContents, mainFrame } = fakeWindow();
  const isTrusted = loadHelper(window);
  assert.equal(isTrusted({ sender: webContents, senderFrame: mainFrame }), true, '主窗口主 frame 应通过');
  assert.equal(isTrusted({ sender: webContents }), true, '测试 fake event 缺 senderFrame 时按 sender 判定');
  assert.equal(isTrusted({ sender: {}, senderFrame: mainFrame }), false, '其它 webContents 一律拒绝');
  assert.equal(isTrusted({ sender: webContents, senderFrame: { id: 'iframe' } }), false, '子 iframe 不能触发主进程写操作');
  assert.equal(isTrusted({ sender: webContents, senderFrame: null }), false, 'senderFrame 为 null（frame 已销毁/导航）时拒绝');
  assert.equal(isTrusted({ sender: webContents, senderFrame: undefined }), false, 'senderFrame 字段存在但为空时拒绝');
  assert.equal(isTrusted(undefined), false);
  assert.equal(isTrusted(null), false);
  assert.equal(loadHelper(null)({ sender: webContents }), false, '没有主窗口时拒绝');
  assert.equal(loadHelper({ isDestroyed: () => true, webContents })({ sender: webContents }), false, '主窗口已销毁时拒绝');
  assert.equal(loadHelper({ isDestroyed: () => false })({ sender: webContents }), false, '没有 webContents 时拒绝');
});

test('所有 ipcMain 处理器都先过 isTrustedRenderer，旧的 sender 字面量不再出现', () => {
  assert.doesNotMatch(main, /event\?\.sender !== mainWindow\.webContents/);
  const re = /ipcMain\.(?:handle|on)\(/g;
  const matches = [...main.matchAll(re)];
  assert.ok(matches.length >= 20, 'IPC 处理器数量异常');
  const checked = [];
  for (const match of matches) {
    const start = match.index;
    const rest = main.slice(start + 1);
    const next = rest.search(/\nipcMain\.(?:handle|on)\(/);
    const block = main.slice(start, next >= 0 ? start + 1 + next : main.length);
    const channel = /^ipcMain\.(?:handle|on)\('([^']+)'/.exec(main.slice(start))?.[1];
    assert.ok(channel, '无法解析 IPC 通道名：' + main.slice(start, start + 80));
    assert.ok(block.includes('isTrustedRenderer(event)'), `IPC 处理器缺少发送者校验：${channel}`);
    checked.push(channel);
  }
  for (const expected of [
    'menu:set',
    'ssh:import-private-key',
    'bridge:get-lan',
    'bridge:set-lan',
    'bridge:set-port',
    'remote-access:get',
    'remote-access:set',
    'remote-access:clear',
    'bridge:restart',
    'mcp:enable-local',
    'mcp:disable-local',
    'update:status',
    'update:check',
    'update:download',
    'update:install',
    'update:open-download',
    'create-table-shortcut',
    'save-export-file',
    'export-pdf',
    'connections:cache:read',
    'agent:approval-attention',
  ]) {
    assert.ok(checked.includes(expected), `缺少对 ${expected} 的校验`);
  }
  assert.equal(checked.length, 21);
});

test('menu:set 拒绝非主窗口请求且不会触碰原生菜单', () => {
  const { window, webContents, mainFrame } = fakeWindow();
  let calls = 0;
  const handlers = {};
  const context = {
    ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } },
    mainWindow: window,
    isTrustedRenderer: loadHelper(window),
    installMenu: (spec) => { calls += 1; return Boolean(spec); },
    console: { error() {} },
  };
  vm.runInNewContext(handlerSource('menu:set'), context);
  assert.equal(handlers['menu:set']({ sender: {}, senderFrame: mainFrame }, {}), false);
  assert.equal(calls, 0, '未授权请求不得安装菜单');
  assert.equal(handlers['menu:set']({ sender: webContents, senderFrame: mainFrame }, { type: 'v' }), true);
  assert.equal(calls, 1);
});

test('connections:cache:read 对非主窗口请求返回空列表且不读磁盘', () => {
  const { window, webContents } = fakeWindow();
  const handlers = {};
  const context = {
    ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } },
    mainWindow: window,
    isTrustedRenderer: loadHelper(window),
    fs: { readFileSync() { throw new Error('untrusted request must not read'); } },
    path,
    app: { getPath: () => '/tmp/userData' },
  };
  vm.runInNewContext(handlerSource('connections:cache:read'), context);
  assert.deepEqual(JSON.parse(JSON.stringify(handlers['connections:cache:read']({ sender: {} }))), { connections: [] });
  assert.equal(handlers['connections:cache:read']({ sender: webContents }).connections.length, 0);
});

test('agent:approval-attention 拒绝非主窗口请求，不闪烁、不改徽标', () => {
  const { window } = fakeWindow();
  const calls = { flash: 0, badge: 0 };
  const handlers = {};
  const context = {
    ipcMain: { on: (channel, fn) => { handlers[channel] = fn; } },
    mainWindow: Object.assign(window, { isFocused: () => true, isMinimized: () => false, flashFrame: () => { calls.flash += 1; } }),
    isTrustedRenderer: loadHelper(window),
    app: { setBadgeCount: () => { calls.badge += 1; } },
    planAttention: () => ({ flash: true, badgeCount: 1 }),
  };
  vm.runInNewContext(handlerSource('agent:approval-attention'), context);
  handlers['agent:approval-attention']({ sender: {} }, { count: 3 });
  assert.deepEqual(calls, { flash: 0, badge: 0 });
  handlers['agent:approval-attention']({ sender: window.webContents }, { count: 3 });
  assert.deepEqual(calls, { flash: 1, badge: 1 });
});

test('update:status 对非主窗口请求返回 manual 状态且不调用 updater', () => {
  const { window, webContents } = fakeWindow();
  const handlers = {};
  let statusCalls = 0;
  const context = {
    ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } },
    mainWindow: window,
    isTrustedRenderer: loadHelper(window),
    updater: { status: () => { statusCalls += 1; return { mode: 'auto' }; }, onEvent() {} },
    process: { platform: 'win32', arch: 'x64' },
  };
  vm.runInNewContext(handlerSource('update:status'), context);
  const denied = handlers['update:status']({ sender: {} });
  assert.equal(denied.mode, 'manual');
  assert.equal(statusCalls, 0, '未授权不得触发更新检查');
  assert.equal(handlers['update:status']({ sender: webContents }).mode, 'auto');
  assert.equal(statusCalls, 1);
});
