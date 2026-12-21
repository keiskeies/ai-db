import { t as tr } from '../i18n';
import { desktopBridge } from './desktop';

/**
 * 全局错误兜底与诊断环形缓冲（docs/36 §4.1 / U-4）。
 *
 * 现状问题：桌面端没有任何 window error / unhandledrejection 注册，异步错误
 * 不是「散落在控制台」，而是彻底消失。这里补上：
 *   · DiagnosticLog：纯逻辑环形缓冲（不依赖 DOM，可注入时钟，单测直接跑）；
 *   · startGlobalErrorCapture：把 window 事件汇入同一个缓冲并回调一次性用户提示；
 *   · getDiagnosticLog：按时间序拼出一段可整包粘贴进反馈面板的纯文本。
 * 渲染崩溃由 ErrorBoundary 以 'render' 来源写入同一个缓冲，诊断包因此是完整的。
 *
 * 界面文案走 tr()，但记录进缓冲的 message 一律是原始错误文本（技术原文，
 * 不做本地化）——诊断包面向开发者排障，翻译错误消息只会妨碍检索。
 */

/**
 * 环形缓冲容量：50 条。
 * 依据：① 一次故障现场通常是「循环报错 + 最终崩溃」，50 条足够还原整个前因后果，
 * 再多的重复噪声只会淹没关键信息；② 每条含栈摘要约几百字符，总量 ≤ ~25KB，
 * 常驻内存可忽略，且能整包粘贴进反馈表单而不超行数限制。
 */
export const DIAGNOSTIC_CAPACITY = 50;

/**
 * 栈摘要保留的帧数：6 帧。
 * 依据：V8 调用栈的前几帧覆盖「出错函数 → 直接调用方 → 入口」的完整因果链，
 * 6 帧在真实 React 应用里已越过事件分发/协调等框架样板（那些帧每条错误几乎
 * 相同，无鉴别力）；按每帧 ~80 字符计，6 帧 ≈ 500 字符，配合 50 条容量把
 * 诊断文本控制在反馈表单放得下的量级。超出部分以 ASCII 标记 "... +N" 标注
 * 丢弃帧数，不谎称栈完整。
 */
export const MAX_STACK_FRAMES = 6;

/**
 * 单条消息的最大字符数：300。
 * 依据：绝大多数 JS 错误消息在 100 字符内；越界的长消息基本是 SQL 转储或
 * HTML 片段，前 300 字符已足够定位，同时防止一条巨型消息把环形缓冲里
 * 其它现场记录挤出反馈文本的可读范围。
 */
export const MAX_MESSAGE_CHARS = 300;

/** 错误来源分类：渲染崩溃（ErrorBoundary）/ 异步未处理拒绝 / 未捕获同步错误（含资源加载失败）。 */
export type DiagnosticSource = 'render' | 'async' | 'uncaught';

/** 一条聚合后的诊断记录：同 source+message 的重复错误只增 count 与 lastTs。 */
export interface DiagnosticEntry {
  /** 首次发生时间（epoch ms），也是排序依据。 */
  firstTs: number;
  /** 最近一次发生时间（epoch ms）。 */
  lastTs: number;
  source: DiagnosticSource;
  message: string;
  /** 已按 MAX_STACK_FRAMES 截断的栈摘要；无栈时为空串。 */
  stack: string;
  /** 相同 source+message 的累计发生次数。 */
  count: number;
}

/** 环形缓冲内部聚合键：来源 + 消息。不同来源的相同文案不互相吞并。 */
function entryKey(source: DiagnosticSource, message: string): string {
  return `${source}\u0000${message}`;
}

/** 截断长文本并以省略号标示（诊断是纯文本链路，不复用 UI 层 truncate 以免牵动 i18n 依赖）。 */
function clip(text: string, n: number): string {
  return text.length > n ? `${text.slice(0, n)}…` : text;
}

/**
 * 把原始 stack 压成摘要：只保留前 limit 帧，丢弃的帧数用 ASCII 标记 "... +N"
 * 标注。V8 的帧以 "at " 开头；非 V8 布局（帧不带 at）退化为「去掉首行消息行」
 * 后按行取。
 */
export function clipStackFrames(stack: string, limit: number = MAX_STACK_FRAMES): string {
  if (!stack) return '';
  const lines = stack.split('\n').map((line) => line.trim()).filter(Boolean);
  const frames = lines.filter((line) => line.startsWith('at '));
  const usable = frames.length > 0 ? frames : lines.slice(1);
  if (usable.length === 0) return '';
  const kept = usable.slice(0, limit);
  const rest = usable.length - kept.length;
  return rest > 0 ? `${kept.join('\n')}\n... +${rest}` : kept.join('\n');
}

/** 从 Error 上安全取一行文本：子类可能用 getter 覆盖 message/name 并抛错，全部兜底。 */
function errorLikeText(err: Error): string {
  try {
    const m = err.message;
    if (typeof m === 'string' && m.trim()) return m.trim();
    const n = err.name;
    if (typeof n === 'string' && n.trim()) return n.trim();
  } catch {
    /* 极端子类 getter 抛错：落到固定兜底 */
  }
  return 'Error';
}

/** 从 Error 上安全取 stack（同样可能被 getter 覆盖）。 */
function errorStack(err: Error): string {
  try {
    return typeof err.stack === 'string' ? err.stack : '';
  } catch {
    return '';
  }
}

/**
 * 把任意被捕获的值压成 { message, stack }。
 * reject/throw  anything 都可能发生（字符串、null、无原型对象……），这里保证
 * 对任何输入都不抛错——诊断采集器自身绝不能成为新的错误源。
 */
export function digestError(err: unknown): { message: string; stack: string } {
  if (err instanceof Error) {
    return { message: clip(errorLikeText(err), MAX_MESSAGE_CHARS), stack: clipStackFrames(errorStack(err)) };
  }
  if (typeof err === 'string') {
    return { message: clip(err.trim(), MAX_MESSAGE_CHARS) || '(empty)', stack: '' };
  }
  if (err === null || err === undefined) return { message: String(err), stack: '' };
  let text: string;
  try {
    text = String(err);
  } catch {
    // 无原型对象等让 String() 抛值的极端情况：再用 Object.prototype.toString 兜一次。
    try {
      text = Object.prototype.toString.call(err);
    } catch {
      text = 'unknown error';
    }
  }
  return { message: clip(text.trim(), MAX_MESSAGE_CHARS) || '(empty)', stack: '' };
}

/**
 * 可注入时钟/容量的诊断环形缓冲（纯逻辑，无 DOM 依赖，单测直接 new）。
 * 溢出策略：丢最旧（按首次发生）；重复聚合策略：同 source+message 只增
 * count 与 lastTs，位置保持在首次发生处——「时间序」指首次发生顺序，
 * 这样读诊断时看到的仍是事件发生的先后叙事。
 */
export class DiagnosticLog {
  private readonly capacity: number;
  private readonly now: () => number;
  private list: DiagnosticEntry[] = [];
  private index = new Map<string, DiagnosticEntry>();

  constructor(capacity: number = DIAGNOSTIC_CAPACITY, now: () => number = Date.now) {
    // 容量至少为 1，否则缓冲永远留不下任何现场；非整数向下取整防误用。
    this.capacity = Math.max(1, Math.floor(capacity));
    this.now = now;
  }

  /** 记录一条诊断；返回 true 表示新建了一条记录（false 表示并入已有聚合）。 */
  record(source: DiagnosticSource, message: string, stack: string = ''): boolean {
    const ts = this.now();
    const normalized = message.trim() || '(empty)';
    const key = entryKey(source, normalized);
    const existing = this.index.get(key);
    if (existing) {
      existing.count += 1;
      existing.lastTs = ts;
      return false;
    }
    const entry: DiagnosticEntry = { firstTs: ts, lastTs: ts, source, message: normalized, stack, count: 1 };
    this.list.push(entry);
    this.index.set(key, entry);
    while (this.list.length > this.capacity) {
      const dropped = this.list.shift();
      if (dropped) this.index.delete(entryKey(dropped.source, dropped.message));
    }
    return true;
  }

  /** 按首次发生时间序返回记录快照（拷贝，防止外部改写内部状态）。 */
  entries(): DiagnosticEntry[] {
    return this.list.map((entry) => ({ ...entry }));
  }

  get size(): number {
    return this.list.length;
  }

  clear(): void {
    this.list = [];
    this.index = new Map();
  }

  /** 拼出可整包粘贴进反馈面板的纯文本；来源标记保持 ASCII（[render] 等）便于检索。 */
  toText(): string {
    // docs/36 §4.1③：诊断包 = 错误 + 版本 + 平台 + 端口 + 时间。版本/平台/端口在纯逻辑
    // 单测环境里全拿不到，逐项留空即可——采集器绝不因取环境信息而抛错。
    const env = environmentFacts();
    const head = `# ${tr('诊断日志')}\n${tr('生成于 {0}', [new Date(this.now()).toISOString()])}\n${env}\n`;
    if (this.list.length === 0) return `${head}${tr('暂无错误记录')}`;
    let total = 0;
    for (const entry of this.list) total += entry.count;
    const lines = this.list.map((entry, index) => {
      const repeated = entry.count > 1 ? ` ×${entry.count} (${tr('最近 {0}', [new Date(entry.lastTs).toISOString()])})` : '';
      const stack = entry.stack ? `\n${entry.stack.split('\n').map((line) => `    ${line}`).join('\n')}` : '';
      return `[${index + 1}] ${new Date(entry.firstTs).toISOString()} [${entry.source}] ${entry.message}${repeated}${stack}`;
    });
    return `${head}${tr('共 {0} 条记录，累计发生 {1} 次', [this.list.length, total])}\n\n${lines.join('\n\n')}`;
  }
}

/** 模块级共享实例：全局兜底与 ErrorBoundary 写入的是同一份现场。 */
const sharedLog = new DiagnosticLog();

/** 取共享诊断缓冲（ErrorBoundary 以 'render' 来源写入）。 */
export function getSharedDiagnosticLog(): DiagnosticLog {
  return sharedLog;
}

/**
 * 诊断包环境头（docs/36 §4.1③：版本 + 平台 + 端口）。对任何缺失环境降级为 '—'：
 * 纯逻辑单测跑在 node 里（无 Vite define、无 location、无桥接），采集器绝不能
 * 因为取环境信息而抛错。
 */
function environmentFacts(): string {
  // typeof 守卫是必需的：裸引用在纯 node 测试环境会直接 ReferenceError。
  const version = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '—';
  let platform = '—';
  try {
    if (desktopBridge?.platform) platform = desktopBridge.platform;
    else if (typeof navigator !== 'undefined' && navigator.userAgent) platform = navigator.userAgent.slice(0, 120);
  } catch {
    /* 桥接 getter 抛错（contextBridge 半初始化）按未知处理 */
  }
  let port = '—';
  try {
    if (typeof location !== 'undefined') {
      port = location.port || (location.protocol === 'https:' ? '443' : '80');
    }
  } catch {
    /* 非浏览器环境按未知处理 */
  }
  return `${tr('版本 {0} · 平台 {1} · 端口 {2}', [version, platform, port])}`;
}

/** 当前诊断缓冲的时间序文本，可直接粘贴进反馈面板。 */
export function getDiagnosticLog(): string {
  return sharedLog.toText();
}

/** 清空诊断缓冲（例如反馈提交成功后由调用方决定何时清）。 */
export function clearDiagnosticLog(): void {
  sharedLog.clear();
}

/** startGlobalErrorCapture 的回调：仅当错误是「首次出现」时回调一次，重复错误只进缓冲。 */
export interface GlobalErrorCaptureHandlers {
  /**
   * @param message 本地化的一句话标题（进 toast 主行）。
   * @param detail  原始错误消息摘要（技术原文，进 toast 明细行）。
   */
  onUserError: (message: string, detail: string) => void;
}

interface CaptureHandle {
  unsubscribe: () => void;
  setHandler: (handlers: GlobalErrorCaptureHandlers) => void;
}

// 全局注册只允许一份：重复调用不重复挂监听，只替换回调（热更新/严格模式双挂载安全）。
let activeCapture: CaptureHandle | null = null;

/**
 * 注册 window 的 error 与 unhandledrejection 兜底，返回注销函数。
 * 幂等：活动中重复调用只更新回调并返回同一个注销函数；注销后可再次启动。
 * 非浏览器环境（单测纯逻辑路径）返回空操作，导入本模块本身无任何副作用。
 */
export function startGlobalErrorCapture(handlers: GlobalErrorCaptureHandlers): () => void {
  if (typeof window === 'undefined') return () => undefined;
  if (activeCapture) {
    activeCapture.setHandler(handlers);
    return activeCapture.unsubscribe;
  }

  // 通过闭包变量间接引用回调，保证「重复调用换回调」对已挂载的监听器即时生效。
  let activeHandlers = handlers;

  const onError = (event: ErrorEvent): void => {
    // 捕获阶段（capture:true）能同时看到 JS 运行时错误与资源加载失败：
    // JS 错误的 target 是 window；资源错误（script/img/link）的 target 是元素本身，
    // 且没有 message——这类也必须记，bundle 加载失败正是最常见的白屏成因。
    let message: string;
    let stack = '';
    if (event.target === window || event.error != null || event.message) {
      const digest = digestError(event.error ?? event.message);
      message = digest.message;
      stack = digest.stack;
    } else {
      const target = event.target;
      // typeof 守卫：纯 node 环境没有 Element 全局，instanceof 会 ReferenceError——
      // 采集器自身绝不能成为新的错误源。
      const tag = typeof Element !== 'undefined' && target instanceof Element ? target.tagName.toLowerCase() : 'unknown';
      message = tr('资源加载失败：{0}', [tag]);
    }
    if (sharedLog.record('uncaught', message, stack)) {
      activeHandlers.onUserError(tr('发生未预期的错误'), message);
    }
  };

  const onRejection = (event: PromiseRejectionEvent): void => {
    const digest = digestError(event.reason);
    if (sharedLog.record('async', digest.message, digest.stack)) {
      activeHandlers.onUserError(tr('后台任务失败'), digest.message);
    }
  };

  // 资源加载错误不冒泡，必须捕获阶段监听；注销时 capture 标志必须与注册一致才能摘掉。
  window.addEventListener('error', onError, true);
  window.addEventListener('unhandledrejection', onRejection);

  const unsubscribe = (): void => {
    if (activeCapture && activeCapture.unsubscribe === unsubscribe) activeCapture = null;
    window.removeEventListener('error', onError, true);
    window.removeEventListener('unhandledrejection', onRejection);
  };
  const handle: CaptureHandle = { unsubscribe, setHandler: (next) => { activeHandlers = next; } };
  activeCapture = handle;
  return unsubscribe;
}
