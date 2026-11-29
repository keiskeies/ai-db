/**
 * 隐私优先的本地事件模型（docs/28 §2.3 Phase 0）。
 *
 * 设计原则：
 * - 默认只写本地环形缓冲，永不上报；上报是显式 opt-in，且只发聚合值。
 * - 每个事件只保留白名单里的「桶/枚举/计数」字段；SQL、提示词、库名、表名、
 *   host、参数、标题一律进不了事件——哪怕上游 hook 误传，redact 也会剥掉。
 * - 未知事件类型直接丢弃（宁可少记，不记没把握的东西）。
 *
 * 这是纯模块：不碰数据库、不读环境变量，方便单测与桌面/网关共用。
 */

export type TelemetryEventType =
  | 'app_launched'
  | 'onboarding_step'
  | 'connection_created'
  | 'query_executed'
  | 'agent_turn'
  | 'tool_called'
  | 'approval'
  | 'clarification'
  | 'answer_feedback'
  | 'artifact_saved'
  | 'bench_run'
  | 'update_checked'
  | 'crash';

export interface TelemetryEvent {
  type: TelemetryEventType;
  /** ISO 时间戳；聚合时只用相对序，不含用户身份。 */
  ts: string;
  [key: string]: unknown;
}

/** 上报模式。`upload` 必须同时满足显式同意才真正发出去。 */
export type TelemetryMode = 'off' | 'local' | 'upload';

export type RowBucket = 'empty' | '1-99' | '100-999' | '1-9k' | '10-99k' | '100k+';
export type TokenBucket = '0' | '<1k' | '1-4k' | '4-16k' | '16-64k' | '64k+';

export const RISK_LEVELS = ['read', 'write', 'ddl', 'destructive'] as const;

export const QUERY_SOURCES = ['agent', 'manual', 'dashboard', 'report'] as const;
export type QuerySource = (typeof QUERY_SOURCES)[number];

export const STOP_REASONS = ['done', 'stalled', 'deadline', 'budget', 'user-stop', 'error'] as const;
export type StopReason = (typeof STOP_REASONS)[number];

export const APPROVAL_DECISIONS = ['approved', 'rejected', 'timeout'] as const;

export const APPROVAL_SCOPES = ['once', 'session', 'always'] as const;
export type ApprovalScope = (typeof APPROVAL_SCOPES)[number];

export const ENVIRONMENTS = ['dev', 'staging', 'prod'] as const;

/** 澄清的事件维度：只记「哪一类口径、人怎么答的」，术语名与列名一概不进遥测。 */
export const CLARIFY_KINDS = ['metric', 'time', 'status'] as const;
export const CLARIFY_OUTCOMES = ['chosen', 'free_text', 'cancelled', 'timeout'] as const;

export const FEEDBACK_RATINGS = ['good', 'bad'] as const;
export type FeedbackRating = (typeof FEEDBACK_RATINGS)[number];

export const ARTIFACT_TYPES = ['chart', 'dashboard', 'report'] as const;

const ENUM_SETS: Record<string, ReadonlySet<string>> = {
  risk: new Set(RISK_LEVELS),
  source: new Set(QUERY_SOURCES),
  stopReason: new Set(STOP_REASONS),
  decision: new Set(APPROVAL_DECISIONS),
  scope: new Set(APPROVAL_SCOPES),
  environment: new Set(ENVIRONMENTS),
  clarifyKind: new Set(CLARIFY_KINDS),
  outcome: new Set(CLARIFY_OUTCOMES),
  rating: new Set(FEEDBACK_RATINGS),
  artifactType: new Set(ARTIFACT_TYPES),
};

/** 每个事件类型允许落地的字段（白名单）。不在表里的键一律丢弃。 */
const FIELD_WHITELIST: Record<TelemetryEventType, readonly string[]> = {
  app_launched: ['version', 'platform', 'arch', 'installSource'],
  onboarding_step: ['step', 'durationMs', 'skipped'],
  connection_created: ['engine', 'environment', 'imported', 'testSuccess'],
  query_executed: ['source', 'engine', 'durationMs', 'rowBucket', 'error'],
  agent_turn: ['modelTier', 'steps', 'durationMs', 'tokenBucket', 'stopReason'],
  tool_called: ['tool', 'risk', 'durationMs', 'success'],
  approval: ['tool', 'risk', 'decision', 'scope', 'decisionMs'],
  // 口径澄清：只记类别与结局 + 是否记住，术语名/列名/自由输入原文都不进事件。
  clarification: ['clarifyKind', 'outcome', 'remembered', 'decisionMs'],
  answer_feedback: ['rating', 'reasonTag'],
  artifact_saved: ['artifactType'],
  // 只记题数/通过数与耗时：题干、SQL、库名一概不进遥测。
  bench_run: ['total', 'passed', 'durationMs'],
  update_checked: ['currentVersion', 'latestVersion', 'channel'],
  crash: ['version', 'platform'],
};

/** 这些字符串字段允许保留（非 PII：工具名/引擎/模型档位等自家标识），但要截断。 */
const STRING_FIELD = new Set(['version', 'platform', 'arch', 'installSource', 'engine', 'modelTier', 'tool', 'reasonTag', 'step', 'currentVersion', 'latestVersion', 'channel']);
/** 布尔字段原样保留。 */
const BOOL_FIELD = new Set(['skipped', 'imported', 'testSuccess', 'success', 'error', 'remembered']);
/** 时长字段：取非负整数，封顶避免异常大值。 */
const DURATION_FIELD = new Set(['durationMs', 'decisionMs']);

const VERSION_RE = /^[0-9][0-9A-Za-z.\-+_]{0,39}$/;
const TOOL_RE = /^[a-z][a-z0-9_]{0,63}$/;

export function rowBucketOf(count: number): RowBucket {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  if (n === 0) return 'empty';
  if (n < 100) return '1-99';
  if (n < 1000) return '100-999';
  if (n < 10_000) return '1-9k';
  if (n < 100_000) return '10-99k';
  return '100k+';
}

export function tokenBucketOf(tokens: number): TokenBucket {
  const n = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
  if (n === 0) return '0';
  if (n < 1_000) return '<1k';
  if (n < 4_000) return '1-4k';
  if (n < 16_000) return '4-16k';
  if (n < 64_000) return '16-64k';
  return '64k+';
}

function isEnum(key: string, value: unknown): value is string {
  const set = ENUM_SETS[key];
  return set ? set.has(String(value)) : false;
}

function coerceString(key: string, value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let out = value.trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!out) return undefined;
  if ((key === 'version' || key === 'currentVersion' || key === 'latestVersion') && !VERSION_RE.test(out)) return undefined;
  if (key === 'tool' && !TOOL_RE.test(out)) return undefined;
  return out;
}

function coerceDuration(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.min(Math.floor(n), 3_600_000);
}

/**
 * 把上游 hook 传来的原始载荷收敛成一个可安全入库/上报的事件。
 * 未知类型返回 null；白名单外的字段、未识别的枚举值、超长字符串一律丢弃。
 * 这是隐私保证的核心：即使 hook 误传了 SQL/库名，redact 也只会留下白名单字段。
 */
export function redactEvent(
  type: TelemetryEventType,
  raw: Record<string, unknown> | undefined,
  now: () => string = () => new Date().toISOString(),
): TelemetryEvent | null {
  const allowed = FIELD_WHITELIST[type];
  if (!allowed) return null;
  const out: Record<string, unknown> = { type, ts: now() };
  const source = raw ?? {};

  for (const key of allowed) {
    const value = source[key];
    // 派生桶：从原始数值（rowCount / tokensIn+Out）算出，与白名单键本身是否传了无关。
    if (key === 'rowBucket') {
      const n = Number(source.rowCount ?? source.rowBucket);
      if (Number.isFinite(n) && n >= 0) out.rowBucket = rowBucketOf(n);
      continue;
    }
    if (key === 'tokenBucket') {
      const tokens = (Number(source.tokensIn) || 0) + (Number(source.tokensOut) || 0);
      if (Number.isFinite(tokens) && tokens >= 0) out.tokenBucket = tokenBucketOf(tokens);
      continue;
    }
    if (value === undefined || value === null) continue;
    if (ENUM_SETS[key] || key === 'risk' || key === 'source' || key === 'stopReason' || key === 'decision' || key === 'scope' || key === 'environment' || key === 'rating' || key === 'type') {
      if (isEnum(key, value)) out[key] = String(value);
      continue;
    }
    if (BOOL_FIELD.has(key)) {
      if (typeof value === 'boolean') out[key] = value;
      continue;
    }
    if (DURATION_FIELD.has(key)) {
      const d = coerceDuration(value);
      if (d !== undefined) out[key] = d;
      continue;
    }
    if (key === 'steps') {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0 && n <= 10_000) out.steps = Math.floor(n);
      continue;
    }
    // 评测题数与通过数：同为计数，口径与 steps 一致，不记任何文本。
    if (key === 'total' || key === 'passed') {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0 && n <= 10_000) out[key] = Math.floor(n);
      continue;
    }
    if (STRING_FIELD.has(key)) {
      const s = coerceString(key, value);
      if (s !== undefined) out[key] = s;
      continue;
    }
    // 白名单里的未知键：安全起见直接忽略（不入库陌生字符串）。
  }

  return out as TelemetryEvent;
}

/** 环形缓冲：有上限、FIFO 淘汰，只存本地。 */
export class RingBuffer<T> {
  private items: T[] = [];
  constructor(private readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error('RingBuffer capacity must be a positive integer');
  }
  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.capacity) this.items.shift();
  }
  all(): readonly T[] {
    return this.items;
  }
  clear(): void {
    this.items.length = 0;
  }
  get size(): number {
    return this.items.length;
  }
}

/** 把本地事件聚合成可上报的统计。绝不携带任何字符串标识/SQL/数据值。 */
export interface TelemetryAggregate {
  totalEvents: number;
  byType: Record<string, number>;
  queryErrorRate: number;
  approval: { total: number; approved: number; rejected: number; timeout: number; rejectionRate: number };
  toolFailureRate: number;
  agentStopReasons: Record<string, number>;
  feedback: { good: number; bad: number };
  artifactCounts: Record<string, number>;
  durationMs: { queryP50: number; queryMax: number };
}

export function aggregateEvents(events: readonly TelemetryEvent[]): TelemetryAggregate {
  const byType: Record<string, number> = {};
  const approval = { total: 0, approved: 0, rejected: 0, timeout: 0, rejectionRate: 0 };
  const agentStopReasons: Record<string, number> = {};
  const feedback = { good: 0, bad: 0 };
  const artifactCounts: Record<string, number> = {};
  let queryTotal = 0;
  let queryErrors = 0;
  let toolTotal = 0;
  let toolFail = 0;
  const queryDurations: number[] = [];

  for (const e of events) {
    byType[e.type] = (byType[e.type] ?? 0) + 1;
    switch (e.type) {
      case 'query_executed':
        queryTotal += 1;
        if (e.error === true) queryErrors += 1;
        if (typeof e.durationMs === 'number') queryDurations.push(e.durationMs);
        break;
      case 'tool_called':
        toolTotal += 1;
        if (e.success === false) toolFail += 1;
        break;
      case 'approval': {
        approval.total += 1;
        if (e.decision === 'approved') approval.approved += 1;
        else if (e.decision === 'rejected') approval.rejected += 1;
        else if (e.decision === 'timeout') approval.timeout += 1;
        break;
      }
      case 'agent_turn':
        if (typeof e.stopReason === 'string') agentStopReasons[e.stopReason] = (agentStopReasons[e.stopReason] ?? 0) + 1;
        break;
      case 'answer_feedback':
        if (e.rating === 'good') feedback.good += 1;
        else if (e.rating === 'bad') feedback.bad += 1;
        break;
      case 'artifact_saved':
        if (typeof e.artifactType === 'string') artifactCounts[e.artifactType] = (artifactCounts[e.artifactType] ?? 0) + 1;
        break;
      default:
        break;
    }
  }

  approval.rejectionRate = approval.total ? +(approval.rejected / approval.total).toFixed(4) : 0;
  queryDurations.sort((a, b) => a - b);
  const mid = Math.floor(queryDurations.length / 2);
  const queryP50 = queryDurations.length
    ? queryDurations.length % 2
      ? queryDurations[mid]
      : (queryDurations[mid - 1] + queryDurations[mid]) / 2
    : 0;
  const queryMax = queryDurations.length ? queryDurations[queryDurations.length - 1] : 0;

  return {
    totalEvents: events.length,
    byType,
    queryErrorRate: queryTotal ? +(queryErrors / queryTotal).toFixed(4) : 0,
    approval,
    toolFailureRate: toolTotal ? +(toolFail / toolTotal).toFixed(4) : 0,
    agentStopReasons,
    feedback,
    artifactCounts,
    durationMs: { queryP50, queryMax },
  };
}

export interface TelemetryModeInput {
  /** `AIDB_TELEMETRY` 或企业策略：'off' | 'local' | 'upload'。off 是硬关闭。 */
  forced?: 'off' | 'local' | 'upload' | null;
  /** 用户是否显式同意上报。 */
  userConsent?: boolean;
}

/**
 * 解析有效模式。优先级：
 * 1. forced==='off'（env / 企业策略）→ 'off'，谁都覆盖不了；
 * 2. 用户未同意 → 'local'（只本地环形缓冲，不上报）；
 * 3. 用户同意且未强制关闭 → 'upload'。
 * 默认（无 forced、无 consent）= 'local'，满足「默认只写本地」。
 */
export function resolveTelemetryMode(input: TelemetryModeInput = {}): TelemetryMode {
  if (input.forced === 'off') return 'off';
  if (input.userConsent && input.forced !== 'local') return 'upload';
  return 'local';
}

/** 第 3 次会话后、尚未展示过 opt-in 时弹一次说明（非阻塞）。返回是否该弹。 */
export function optInPromptDue(sessionCount: number, alreadyShown: boolean): boolean {
  return sessionCount >= 3 && !alreadyShown;
}
