import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DIAGNOSTIC_CAPACITY,
  MAX_MESSAGE_CHARS,
  MAX_STACK_FRAMES,
  DiagnosticLog,
  clipStackFrames,
  digestError,
  getDiagnosticLog,
  getSharedDiagnosticLog,
  clearDiagnosticLog,
  startGlobalErrorCapture,
} from '../src/lib/errorConsole';

/** 造一个可控时钟：每次调用前进 fixedStep，断言时间戳不依赖真实时间。 */
function makeClock(start: number, step: number): () => number {
  let t = start;
  return () => {
    const value = t;
    t += step;
    return value;
  };
}

test('容量常量按设计定为 50，栈摘要帧数为 6', () => {
  assert.equal(DIAGNOSTIC_CAPACITY, 50);
  assert.equal(MAX_STACK_FRAMES, 6);
});

test('重复错误聚合：count 增长、lastTs 更新、位置保持在首次发生处', () => {
  const log = new DiagnosticLog(10, makeClock(1000, 1000));
  assert.equal(log.record('uncaught', 'boom', 'at a'), true); // 首次：新建
  assert.equal(log.record('async', 'other'), true);
  assert.equal(log.record('uncaught', 'boom'), false); // 重复：并入
  assert.equal(log.record('uncaught', 'boom'), false);
  const entries = log.entries();
  assert.equal(entries.length, 2);
  // 聚合记录排在首次发生位置——时间序叙事不被重复打乱
  assert.equal(entries[0].message, 'boom');
  assert.equal(entries[0].count, 3);
  assert.equal(entries[0].firstTs, 1000);
  assert.equal(entries[0].lastTs, 4000);
  assert.equal(entries[0].stack, 'at a'); // 保留首次栈摘要
});

test('不同来源的相同消息各自独立成条', () => {
  const log = new DiagnosticLog(10, makeClock(0, 1));
  log.record('render', 'same');
  log.record('async', 'same');
  assert.equal(log.size, 2);
  assert.deepEqual(log.entries().map((e) => e.source), ['render', 'async']);
});

test('环形溢出丢最旧，且被挤出的消息再来时重新成条', () => {
  const log = new DiagnosticLog(3, makeClock(0, 10));
  log.record('uncaught', 'e1');
  log.record('uncaught', 'e2');
  log.record('uncaught', 'e3');
  log.record('uncaught', 'e4'); // 挤出 e1
  assert.deepEqual(log.entries().map((e) => e.message), ['e2', 'e3', 'e4']);
  log.record('uncaught', 'e1'); // 索引已随溢出清理：重新入队为全新条目
  assert.deepEqual(log.entries().map((e) => e.message), ['e3', 'e4', 'e1']);
  assert.equal(log.entries()[2].count, 1);
});

test('容量下限为 1；空/空白消息落固定占位而不是消失', () => {
  const one = new DiagnosticLog(0, () => 1); // 0 或负数都按 1 处理
  one.record('uncaught', 'x');
  one.record('uncaught', 'y');
  assert.equal(one.size, 1);
  const log = new DiagnosticLog();
  log.record('async', '   ');
  assert.equal(log.entries()[0].message, '(empty)');
});

test('entries() 返回拷贝，外部改写不会污染缓冲', () => {
  const log = new DiagnosticLog(5, () => 7);
  log.record('render', 'r');
  const snapshot = log.entries();
  snapshot[0].count = 999;
  assert.equal(log.entries()[0].count, 1);
});

test('clipStackFrames：V8 栈截取前 N 帧并标注丢弃数', () => {
  const frames = Array.from({ length: 12 }, (_, i) => `    at fn${i} (file.js:${i}:1)`);
  const stack = ['TypeError: bad', ...frames].join('\n');
  const clipped = clipStackFrames(stack, 6);
  const lines = clipped.split('\n');
  assert.equal(lines.length, 7); // 6 帧 + 丢弃标记
  assert.ok(lines[0].startsWith('at fn0'));
  assert.ok(lines[5].startsWith('at fn5'));
  assert.equal(lines[6], '... +6');
  // 帧数不超过 limit 时不加标记；空栈得到空串
  assert.equal(clipStackFrames('TypeError: bad\n  at only (x)', 6), 'at only (x)');
  assert.equal(clipStackFrames(''), '');
});

test('digestError：Error 走消息+摘要栈；非 Error 一律压成单行文本且绝不抛错', () => {
  const err = new Error('kaboom');
  const fromError = digestError(err);
  assert.equal(fromError.message, 'kaboom');
  assert.ok(fromError.stack.startsWith('at ')); // 首行消息行被剥掉，只留帧

  assert.deepEqual(digestError('plain string'), { message: 'plain string', stack: '' });
  assert.equal(digestError(null).message, 'null');
  assert.equal(digestError(undefined).message, 'undefined');
  assert.equal(digestError(42).message, '42');

  // 无原型对象让 String() 抛值：必须走 Object.prototype.toString 兜底而不是炸掉采集器
  const weird = Object.create(null);
  assert.equal(typeof digestError(weird).message, 'string');

  // toString 自己抛值：再兜一层也必须给出可用文本（走 Object.prototype.toString）
  const hostile = {
    toString() {
      throw new Error('no stringify');
    },
  };
  assert.equal(digestError(hostile).message, '[object Object]');
  const huge = digestError('x'.repeat(MAX_MESSAGE_CHARS * 3));
  assert.ok(huge.message.length <= MAX_MESSAGE_CHARS + 1); // 截断 + 省略号
});

test('toText：按首次发生时间排序，聚合标记 ×N，含来源标记；空缓冲给出明确文案', () => {
  const log = new DiagnosticLog(5, makeClock(1_700_000_000_000, 60_000));
  // 空日志检查用独立实例，避免消耗主 log 的注入时钟（makeClock 每调用前进一步），
  // 保证下方 firstTs 的 ISO 断言仍为起点 1700000000000（2023-11-14T22:13:20.000Z）。
  assert.ok(!new DiagnosticLog(5, makeClock(1_700_000_000_000, 60_000)).toText().includes('1700000000000'));
  log.record('render', 'render boom', 'at Comp');
  log.record('uncaught', 'sync boom');
  log.record('render', 'render boom');
  const text = log.toText();
  assert.ok(text.includes('[render] render boom'));
  assert.ok(text.includes('[uncaught] sync boom'));
  assert.ok(text.includes('×2')); // 聚合次数
  assert.ok(text.includes('2023-11-14T22:13:20.000Z')); // firstTs 的 ISO 形态
  assert.ok(text.indexOf('render boom') < text.indexOf('sync boom')); // 时间序 = 首次发生序
  assert.ok(text.includes('    at Comp')); // 栈摘要缩进呈现
  const empty = new DiagnosticLog(5, () => 0).toText();
  assert.ok(empty.length > 0);
  assert.ok(!empty.includes('[')); // 空缓冲不产生记录行
});

test('共享缓冲 + getDiagnosticLog/clearDiagnosticLog 面向 UI 的读写闭环', () => {
  clearDiagnosticLog();
  assert.equal(getSharedDiagnosticLog().size, 0);
  getSharedDiagnosticLog().record('render', 'ui crash', 'at View');
  const text = getDiagnosticLog();
  assert.ok(text.includes('[render] ui crash'));
  clearDiagnosticLog();
  assert.equal(getSharedDiagnosticLog().size, 0);
});

test('startGlobalErrorCapture 在非浏览器环境是无害空操作，导入无副作用', () => {
  const calls: Array<[string, string]> = [];
  const unsubscribe = startGlobalErrorCapture({
    onUserError: (message, detail) => calls.push([message, detail]),
  });
  assert.equal(typeof unsubscribe, 'function');
  unsubscribe(); // 重复注销也不能抛
  assert.deepEqual(calls, []);
  // 导入期不得写共享缓冲：全局捕获未触发前必须是空的
  assert.equal(getSharedDiagnosticLog().size, 0);
});

interface FakeListener {
  type: string;
  handler: (event: unknown) => void;
  capture: boolean;
}

/**
 * 浏览器路径用假 window 覆盖：只登记 add/removeEventListener，事件由测试手动派发。
 * 覆盖点——幂等注册、首次回调一次、重复静默、注销后失效、可重启。
 */
test('startGlobalErrorCapture：幂等注册、去重回调、注销与重启', () => {
  clearDiagnosticLog();
  const listeners: FakeListener[] = [];
  const fakeWindow = {
    addEventListener(type: string, handler: (event: unknown) => void, capture?: unknown): void {
      listeners.push({ type, handler, capture: capture === true });
    },
    removeEventListener(type: string, handler: (event: unknown) => void, capture?: unknown): void {
      const at = listeners.findIndex((l) => l.type === type && l.handler === handler && l.capture === (capture === true));
      if (at >= 0) listeners.splice(at, 1);
    },
  };
  // errorConsole 经由全局 window 注册；纯 node 下临时注入，finally 里必须复原，避免污染其它测试。
  const hadWindow = 'window' in globalThis;
  const previousWindow = globalThis.window;
  globalThis.window = fakeWindow;
  try {
    const first: string[] = [];
    const unsubA = startGlobalErrorCapture({ onUserError: (message) => first.push(message) });
    assert.equal(listeners.length, 2); // error(捕获阶段) + unhandledrejection
    assert.ok(listeners.some((l) => l.type === 'error' && l.capture)); // 资源加载错误只在捕获阶段可见
    assert.ok(listeners.some((l) => l.type === 'unhandledrejection'));

    // 幂等：重复启动不重复挂监听、返回同一个注销函数、回调热替换
    const second: string[] = [];
    const unsubB = startGlobalErrorCapture({ onUserError: (message) => second.push(message) });
    assert.equal(unsubB, unsubA);
    assert.equal(listeners.length, 2);

    const errorListener = listeners.find((l) => l.type === 'error');
    const rejectionListener = listeners.find((l) => l.type === 'unhandledrejection');
    assert.ok(errorListener !== undefined && rejectionListener !== undefined);

    // JS 运行时错误：target 是 window → 摘要入库并回调一次；重复同一错误只聚合不再提示
    const boom = new Error('window boom');
    errorListener.handler({ target: fakeWindow, error: boom, message: 'window boom' });
    assert.equal(second.length, 1); // 回调已热替换到第二个处理器
    assert.equal(first.length, 0);
    errorListener.handler({ target: fakeWindow, error: boom, message: 'window boom' });
    assert.equal(second.length, 1);
    const merged = getSharedDiagnosticLog().entries().find((e) => e.message === 'window boom');
    assert.ok(merged !== undefined && merged.source === 'uncaught' && merged.count === 2);

    // 未处理拒绝归入 async 来源，与同步错误分开计数
    rejectionListener.handler({ reason: new Error('rejection boom') });
    assert.ok(getSharedDiagnosticLog().entries().some((e) => e.source === 'async' && e.message === 'rejection boom'));

    // 注销：两个监听都按注册时的 capture 标志摘干净——window 不再派发，兜底就此停手
    unsubA();
    assert.equal(listeners.length, 0);
    const unsubC = startGlobalErrorCapture({ onUserError: () => undefined });
    assert.equal(listeners.length, 2);
    unsubC();
    assert.equal(listeners.length, 0);
  } finally {
    if (hadWindow) globalThis.window = previousWindow;
    else delete globalThis.window;
    clearDiagnosticLog();
  }
});
