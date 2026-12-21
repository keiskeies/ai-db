import assert from 'node:assert/strict';
import test from 'node:test';

// 纯类型导入会被完全擦除，不产生运行时依赖，放在 mocks 之前也安全。
import type { BridgeLinkEvent } from '../src/lib/schemaEvents';

// —— 浏览器环境替身：与 connection-events.test.ts 同一套骨架，先于任何 src 导入装好。
// token 走 #token=t，让 api.ts 在 import 期读出的 TOKEN 非空，WS 拨号路径可达。
globalThis.location = { hash: '#token=t', pathname: '/', search: '' } as unknown as Location;
globalThis.history = { replaceState() {} } as unknown as History;
const mem = new Map<string, string>();
globalThis.localStorage = {
  getItem: (key: string) => mem.get(key) ?? null,
  setItem: (key: string, value: string) => void mem.set(key, String(value)),
  removeItem: (key: string) => void mem.delete(key),
} as unknown as Storage;
globalThis.EventSource = class { addEventListener() {} close() {} } as unknown as typeof EventSource;
globalThis.fetch = (async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;

/**
 * 手工拨动的 WebSocket 替身：测试代码决定何时 open / close(code)，
 * 不依赖真实网络与定时器语义；closeWith 直接触发 onclose，等价于对端断链。
 */
class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  closeCalls = 0;
  onopen?: () => void;
  onmessage?: (frame: { data: string }) => void;
  onclose?: (event: { code: number }) => void;
  onerror?: () => void;
  constructor(public url: string) { FakeWebSocket.instances.push(this); }
  send() {}
  close() { this.closeCalls += 1; this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  closeWith(code: number) { this.readyState = 3; this.onclose?.({ code }); }
}
globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

const { startSchemaEvents } = await import('../src/lib/schemaEvents');
const { useApp, bridgeStatusView, pendingApprovalCount } = await import('../src/store');
const { t: tr, setI18nLocale } = await import('../src/i18n');
// 断言源码语言（zh-CN）文案：node 环境下 currentLocale 默认解析成 en，
// 会把新词条翻译成英文，测试必须钉死语言才与 app.css/App 展示的中文一致。
setI18nLocale('zh-CN');

function harness() {
  FakeWebSocket.instances.length = 0;
  const seen: BridgeLinkEvent[] = [];
  let reconnects = 0;
  const handle = startSchemaEvents({
    onChange: () => {},
    onConnectionsChange: () => {},
    onReconnect: () => { reconnects += 1; },
    onStatus: (event) => { seen.push(event); },
  });
  return { seen, handle, get reconnects() { return reconnects; }, socket: () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1] };
}

test('pendingApprovalCount 把弹窗槽位与队列按同一口径合并', () => {
  const a = { approvalId: 'a', tool: 't', args: {}, risk: 'low' as const, summary: '' };
  const b = { approvalId: 'b', tool: 't', args: {}, risk: 'low' as const, summary: '' };
  assert.equal(pendingApprovalCount({ approvalQueue: [] }), 0);
  assert.equal(pendingApprovalCount({ approval: a, approvalQueue: [] }), 1);
  assert.equal(pendingApprovalCount({ approvalQueue: [a, b] }), 2);
  assert.equal(pendingApprovalCount({ approval: a, approvalQueue: [b] }), 2);
});

test('bridgeStatusView：首连说正在连接，掉线才说断线，终态给出原因并可手点', () => {
  const online = bridgeStatusView({ status: 'online', everConnected: true });
  assert.deepEqual(online, { dotClass: '', label: ' Bridge 已连接 ', canRetry: false });
  // 冷启动还没连上过：不能吓唬用户说「断线」
  assert.deepEqual(bridgeStatusView({ status: 'reconnecting', everConnected: false }), { dotClass: '', label: '正在连接…', canRetry: false });
  // 曾在线又掉线：沿用既有离线文案，黄点，允许手动提前重连
  const down = bridgeStatusView({ status: 'reconnecting', everConnected: true });
  assert.equal(down.dotClass, 'warn');
  assert.equal(down.label, tr('offlineNotice'));
  assert.equal(down.canRetry, true);
  const auth = bridgeStatusView({ status: 'unreachable', reason: 'auth', everConnected: true });
  assert.deepEqual(auth, { dotClass: 'off', label: '令牌无效，请重新配对', canRetry: true });
  const noToken = bridgeStatusView({ status: 'unreachable', reason: 'no-token', everConnected: false });
  assert.deepEqual(noToken, { dotClass: 'off', label: '缺少访问令牌', canRetry: true });
});

test('链路事件：上线只报一次；断线报重连；旧 socket 余波被忽略；恢复后再报上线并触发补偿', () => {
  const h = harness();
  assert.equal(FakeWebSocket.instances.length, 1);
  const ws = h.socket();
  ws.open();
  assert.deepEqual(h.seen, [{ status: 'online' }]);
  // 首次上线不算「断线重连」，不触发补偿刷新
  assert.equal(h.reconnects, 0);
  ws.closeWith(1006);
  assert.deepEqual(h.seen[1], { status: 'reconnecting' });
  // 同一条 socket 的第二次 onclose 是余波，不能覆盖新链路状态、不能重复上报
  ws.closeWith(1006);
  assert.equal(h.seen.length, 2);
  // 手动重试：清掉退避定时器，新 socket 立刻拨出
  h.handle.retry();
  assert.equal(FakeWebSocket.instances.length, 2);
  h.socket().open();
  assert.deepEqual(h.seen[2], { status: 'online' });
  // 第二次真正建立连接 = 断线恢复：补偿回调必须触发
  assert.equal(h.reconnects, 1);
  h.handle.stop();
  assert.equal(h.socket().closeCalls, 1);
});

test('4401 终态停止重试；retry 重拨并把同一结论重新报给 UI（点击必须有反馈）', () => {
  const h = harness();
  const ws = h.socket();
  ws.open();
  ws.closeWith(4401);
  assert.deepEqual(h.seen, [{ status: 'online' }, { status: 'unreachable', reason: 'auth' }]);
  // 终态时 socket 已被 onclose 置空：retry 直接拨新号，旧号无从再关
  h.handle.retry();
  assert.equal(FakeWebSocket.instances.length, 2);
  const ws2 = h.socket();
  assert.notEqual(ws2, ws);
  // 令牌依旧无效：dedupe 已清零，同样的 unreachable/auth 会再报一次，
  // 界面按钮不会点了没反应（这是 retry 语义的核心：用户点击必须有反馈）
  ws2.closeWith(4401);
  assert.deepEqual(h.seen[2], { status: 'unreachable', reason: 'auth' });
  assert.equal(h.seen.length, 3);
  h.handle.stop();
});

test('stop 之后的 onclose 不再产生任何链路事件', () => {
  const h = harness();
  const ws = h.socket();
  ws.open();
  h.handle.stop();
  ws.closeWith(1006);
  assert.deepEqual(h.seen, [{ status: 'online' }]);
});

test('store：初始 bridgeConnection 是诚实的「正在连接」；boot 前的手动重试是无操作', () => {
  const state = useApp.getState();
  assert.deepEqual(state.bridgeConnection, { status: 'reconnecting', everConnected: false });
  assert.deepEqual(bridgeStatusView(state.bridgeConnection), { dotClass: '', label: '正在连接…', canRetry: false });
  // 没有链路句柄时点重试必须安静返回，不能把状态伪造成「正在重试」
  state.retryBridgeConnection();
  assert.deepEqual(useApp.getState().bridgeConnection, { status: 'reconnecting', everConnected: false });
});
