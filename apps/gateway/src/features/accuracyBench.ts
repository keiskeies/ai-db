import {
  classifySql,
  compareBenchRuns,
  findStaleBenchQuestions,
  hashBenchResult,
  resolveBenchFailure,
  tablesFromSql,
  type AgentEvent,
  type BenchFailureKind,
  type BenchQuestion,
  type BenchQuestionIssue,
  type BenchRunDiff,
  type BenchRunItem,
} from '@aidb/core';
import type { ConnectionManager } from '../manager';
import type { Store } from '../store';
import type { AgentHost } from '../agentHost';
import { assertDashboardSql, disabledColumnTouched, disabledTablesTouched } from './dashboards';

/**
 * 按库准确率评测的执行侧（docs/28 C4）。
 *
 * 两条硬约束决定了这里的形状：
 * 1) **只读**：跑的是用户的真实业务库，所以每道题都开一个 `permissionMode: 'readonly'`
 *    的会话，写操作在 Agent 策略层就被拒——评测不产生写、不触发审批，这是底线。
 * 2) **可比对**：参考答案与实际答案必须走同一条只读执行路径、同一个行数上限，
 *    否则指纹差异可能只是「各取了多少行」，而不是口径差异。
 */

/** 参与指纹的结果行数上限：口径差异在这个规模前都会显形，再多只是把库拖慢。 */
const HASH_ROW_CAP = 500;
/** 一次运行的题目数上限。 */
const MAX_QUESTIONS_PER_RUN = 200;
/** 同 scope 的运行互斥：两次评测并行跑会互相把对方的临时会话当噪音删掉。 */
const inFlight = new Map<string, string>();

export interface BenchReadResult {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  durationMs: number;
  error?: string;
  truncated?: boolean;
}

/** 只读跑一条 SQL：与仪表板预览同一道闸门（单条 + read + 未禁用表）。 */
export async function runBenchRead(input: {
  store: Store;
  manager: ConnectionManager;
  connectionId: string;
  database?: string;
  sql: string;
}): Promise<BenchReadResult> {
  const guard = assertDashboardSql(input.sql);
  if (guard) return { columns: [], rows: [], rowCount: 0, durationMs: 0, error: guard };
  const bundle = input.store.agentContextBundle(input.connectionId, input.database);
  const blocked = disabledTablesTouched(input.sql, bundle.disabledTables);
  if (blocked.length) {
    return { columns: [], rows: [], rowCount: 0, durationMs: 0, error: `这些表已在 Agent 上下文中禁用：${blocked.join('、')}` };
  }
  const columnHit = disabledColumnTouched(input.sql, bundle.disabledColumns);
  if (columnHit) {
    return { columns: [], rows: [], rowCount: 0, durationMs: 0, error: `列 ${columnHit.table}.${columnHit.column} 已在 Agent 上下文中禁用，不能读取或聚合。` };
  }
  const settings = input.store.getSettings();
  try {
    const batch = await input.manager.query(input.connectionId, input.sql, {
      database: input.database,
      maxRows: HASH_ROW_CAP,
      timeoutMs: settings.queryTimeoutMs,
      allowMulti: false,
      autoLimit: settings.autoLimit,
      actor: 'user',
    });
    const set = batch.sets[batch.sets.length - 1];
    if (!set) return { columns: [], rows: [], rowCount: 0, durationMs: batch.durationMs, error: '查询没有返回结果集' };
    return {
      columns: set.columns.map((column) => column.name),
      rows: set.rows,
      rowCount: set.rowCount,
      durationMs: set.durationMs ?? batch.durationMs,
      truncated: set.truncated,
    };
  } catch (err) {
    return { columns: [], rows: [], rowCount: 0, durationMs: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface BenchQuestionValidation {
  questionId: string;
  question: string;
  /** 参考答案能否在当前库跑通；没有参考答案时视为通过。 */
  executable: boolean;
  error?: string;
  /** 跑通时的结果指纹，可一键写回题目当 expectedResultHash。 */
  resultHash?: string;
  rowCount?: number;
  missingTables: string[];
  missingColumns: string[];
}

export interface BenchValidateResult {
  /** schema 漂移：题目引用的表/列已经不在了。 */
  stale: BenchQuestionIssue[];
  perQuestion: BenchQuestionValidation[];
  notExecutable: number;
  schemaLoaded: boolean;
}

/**
 * 校验题集与当前 schema 是否还对得上（不调用模型，所以免费且快）。
 * 这一步很值钱：模型没变、通过率掉了，八成是库改了而不是模型变笨了。
 */
export async function validateBenchQuestions(input: {
  store: Store;
  manager: ConnectionManager;
  connectionId: string;
  database?: string;
  questions: BenchQuestion[];
}): Promise<BenchValidateResult> {
  let schema: { tables: Array<{ name: string; columns?: Array<{ name: string }> }> } | undefined;
  try {
    const schemas = await input.manager.schema(input.connectionId, input.database);
    schema = { tables: schemas.flatMap((entry) => entry.tables ?? []) };
  } catch {
    schema = undefined;
  }
  const stale = findStaleBenchQuestions(input.questions, schema);
  const perQuestion: BenchQuestionValidation[] = [];
  for (const question of input.questions) {
    const drift = stale.find((item) => item.questionId === question.id);
    const base = {
      questionId: question.id,
      question: question.question,
      missingTables: drift?.missingTables ?? [],
      missingColumns: drift?.missingColumns ?? [],
    };
    const sql = question.expectedSql?.trim();
    if (!sql) {
      perQuestion.push({ ...base, executable: true });
      continue;
    }
    const read = await runBenchRead({
      store: input.store,
      manager: input.manager,
      connectionId: input.connectionId,
      database: input.database,
      sql,
    });
    perQuestion.push({
      ...base,
      executable: !read.error,
      ...(read.error ? { error: read.error } : { resultHash: hashBenchResult(read.rows), rowCount: read.rowCount }),
    });
  }
  return {
    stale,
    perQuestion,
    notExecutable: perQuestion.filter((item) => !item.executable).length,
    schemaLoaded: Boolean(schema),
  };
}

interface TurnCapture {
  /** 本回合模型跑过的 run_sql（按发生顺序）。 */
  calls: Array<{ callId: string; sql: string; read: boolean }>;
  okByCall: Set<string>;
  errorByCall: Map<string, string>;
  answered: boolean;
  turnError?: string;
}

function captureTurn(): TurnCapture {
  return { calls: [], okByCall: new Set(), errorByCall: new Map(), answered: false };
}

function consumeEvent(capture: TurnCapture, event: AgentEvent): void {
  if (event.type === 'text_delta' && event.text.trim()) capture.answered = true;
  if (event.type === 'tool_call' && event.tool === 'run_sql') {
    const sql = String((event.args as { sql?: unknown } | undefined)?.sql ?? '');
    if (sql.trim()) {
      let read = false;
      try {
        read = classifySql(sql).kind === 'read';
      } catch {
        read = false;
      }
      capture.calls.push({ callId: event.callId, sql, read });
    }
  }
  if (event.type === 'tool_result' && event.tool === 'run_sql') {
    if (event.result.ok) capture.okByCall.add(event.callId);
    else capture.errorByCall.set(event.callId, event.result.error?.message ?? event.result.summary ?? '执行失败');
  }
  if (event.type === 'error') capture.turnError = `${event.code}: ${event.message}`;
}

/** 一次运行的表名快照：失败分类要靠它区分「选错表」与真正的语法错。 */
let schemaSnapshot: { key: string; at: number; tables: string[] } | undefined;

async function primeSchemaSnapshot(input: { manager: ConnectionManager; connectionId: string; database?: string }): Promise<string[]> {
  const key = `${input.connectionId}/${input.database ?? ''}`;
  if (schemaSnapshot && schemaSnapshot.key === key && Date.now() - schemaSnapshot.at < 60_000) return schemaSnapshot.tables;
  let tables: string[] = [];
  try {
    const schemas = await input.manager.schema(input.connectionId, input.database);
    tables = schemas.flatMap((entry) => entry.tables ?? []).map((table) => table.name.toLowerCase());
  } catch {
    tables = [];
  }
  schemaSnapshot = { key, at: Date.now(), tables };
  return tables;
}

/**
 * 把一题的回合采集判成一条结果。
 *
 * 判定时用「最后一条跑通的只读 SQL」，并把它重新按只读路径跑一遍取指纹——
 * Agent 结果里的行是被 maxRows 截断的，直接哈希会和参考答案的完整指纹对不上。
 */
async function judgeQuestion(input: {
  store: Store;
  manager: ConnectionManager;
  connectionId: string;
  database?: string;
  question: BenchQuestion;
  capture: TurnCapture;
  startedAtMs: number;
  schemaTables: string[];
}): Promise<BenchRunItem> {
  const { question, capture } = input;
  const base = { questionId: question.id, question: question.question, durationMs: Date.now() - input.startedAtMs, answered: capture.answered };
  const lastOkRead = [...capture.calls].reverse().find((call) => call.read && capture.okByCall.has(call.callId));
  const lastAny = [...capture.calls].reverse().find((call) => capture.okByCall.has(call.callId) || capture.errorByCall.has(call.callId));

  if (!capture.calls.length) {
    const failure = resolveBenchFailure({ hasSql: false, answered: capture.answered });
    return { ...base, ok: !failure, ...(failure ? { failure: failure.kind, reason: failure.reason } : {}) };
  }

  const tablesUsed = [...new Set(capture.calls.filter((call) => call.read).flatMap((call) => tablesFromSql(call.sql)))];
  const sql = lastAny?.sql;

  if (!lastOkRead) {
    // 跑过 SQL 但没有一条只读跑通：要么是错句（按报错分类），要么是模型想写库。
    const firstError = lastAny ? capture.errorByCall.get(lastAny.callId) : undefined;
    const readOnlyMode = capture.calls.length > 0 && capture.calls.every((call) => !call.read);
    const failure = readOnlyMode
      ? { kind: 'not_executable' as BenchFailureKind, reason: '本回合只产生了写类语句：评测以只读模式运行，写操作不会执行。' }
      : resolveBenchFailure({
          hasSql: true,
          executable: false,
          error: firstError ?? capture.turnError,
          tablesUsed,
          schemaTables: input.schemaTables,
          answered: capture.answered,
        });
    return {
      ...base,
      ok: false,
      ...(sql ? { sql } : {}),
      tablesUsed,
      ...(firstError ? { error: firstError.slice(0, 300) } : {}),
      ...(failure ? { failure: failure.kind, reason: failure.reason } : { failure: 'no_answer' as BenchFailureKind, reason: '没有跑通任何只读查询。' }),
    };
  }

  const actual = await runBenchRead({
    store: input.store,
    manager: input.manager,
    connectionId: input.connectionId,
    database: input.database,
    sql: lastOkRead.sql,
  });
  const failure = resolveBenchFailure({
    hasSql: true,
    executable: !actual.error,
    error: actual.error ?? capture.turnError,
    tablesUsed,
    tablesExpected: question.expectedTables,
    resultHash: actual.error ? undefined : hashBenchResult(actual.rows),
    expectedResultHash: question.expectedResultHash,
    answered: capture.answered,
    schemaTables: input.schemaTables,
  });
  return {
    ...base,
    ok: !failure,
    sql: lastOkRead.sql,
    tablesUsed,
    ...(actual.error ? { error: actual.error.slice(0, 300) } : { resultHash: hashBenchResult(actual.rows), rowCount: actual.rowCount }),
    ...(failure ? { failure: failure.kind, reason: failure.reason } : {}),
  };
}

export interface BenchRunOutcome {
  items: BenchRunItem[];
  /** 运行层面的中止原因（离线模式、用户取消等），与单题失败区分开。 */
  error?: string;
}

export interface BenchRunInput {
  store: Store;
  manager: ConnectionManager;
  host: AgentHost;
  connectionId: string;
  database?: string;
  questions: BenchQuestion[];
  /** 进度回调：界面据此画「已完成 n/m」，并顺手把已判完的题落库。 */
  onProgress?: (done: number, total: number, items: BenchRunItem[]) => void;
  signal?: AbortSignal;
}

/**
 * 逐题跑一遍：一题一个临时会话，跑完即删。
 *
 * 不复用同一个会话是刻意的——上一题攒下的表结构与口径提示会替下一题「漏题」，
 * 那样测出来的是上下文记忆，不是这道题本身的准确率。
 */
export async function runBenchQuestions(input: BenchRunInput): Promise<BenchRunOutcome> {
  const questions = input.questions.slice(0, MAX_QUESTIONS_PER_RUN);
  if (!questions.length) return { items: [], error: '题集为空：先添加或导入题目。' };
  const schemaTables = await primeSchemaSnapshot(input);
  const items: BenchRunItem[] = [];
  for (const [index, question] of questions.entries()) {
    if (input.signal?.aborted) return { items, error: '评测已取消' };
    const startedAt = Date.now();
    const capture = captureTurn();
    const session = input.store.createSession({
      connectionId: input.connectionId,
      database: input.database,
      title: `评测 · ${question.question.slice(0, 24)}`,
      permissionMode: 'readonly',
    });
    try {
      await input.host.startTurn(
        session.id,
        { text: question.question, mode: 'readonly', connectionId: input.connectionId, database: input.database, disableMcp: true, remote: true },
        (event) => consumeEvent(capture, event),
      );
    } catch (err: any) {
      if (err?.code === 'SESSION_BUSY' || err?.code === 'GATEWAY_SHUTDOWN') {
        await dropSession(input.store, session.id);
        return { items, error: err?.message ?? '回合无法启动' };
      }
      items.push({
        questionId: question.id,
        question: question.question,
        ok: false,
        failure: 'not_executable',
        reason: `回合启动失败：${err?.message ?? String(err)}`.slice(0, 240),
        durationMs: Date.now() - startedAt,
        answered: false,
      });
      input.onProgress?.(index + 1, questions.length, items);
      await dropSession(input.store, session.id);
      continue;
    }
    items.push(
      await judgeQuestion({
        store: input.store,
        manager: input.manager,
        connectionId: input.connectionId,
        database: input.database,
        question,
        capture,
        startedAtMs: startedAt,
        schemaTables,
      }),
    );
    input.onProgress?.(index + 1, questions.length, items);
    await dropSession(input.store, session.id);
  }
  return { items };
}

/** 评测会话是耗材：留着会把侧栏会话列表刷满，也容易被误当成自己的工作会话。 */
async function dropSession(store: Store, sessionId: string): Promise<void> {
  try {
    store.deleteSession(sessionId);
  } catch {
    /* 删除失败不影响评测结果 */
  }
}

/** 同 scope 的运行互斥锁：被占用时返回已在跑的运行 id。 */
export function beginBenchRun(scopeKey: string, runId: string): string | undefined {
  const existing = inFlight.get(scopeKey);
  if (existing) return existing;
  inFlight.set(scopeKey, runId);
  return undefined;
}

export function endBenchRun(scopeKey: string, runId: string): void {
  if (inFlight.get(scopeKey) === runId) inFlight.delete(scopeKey);
}

/** 只探锁不占位：路由要在建运行记录之前判断是否已有评测在跑。 */
export function peekBenchRun(scopeKey: string): string | undefined {
  return inFlight.get(scopeKey);
}

export interface BenchReport {
  run?: ReturnType<Store['listBenchRuns']>[number];
  previous?: ReturnType<Store['listBenchRuns']>[number];
  diff?: BenchRunDiff;
  stale: BenchQuestionIssue[];
}

/** 组装「报告」：本次运行 + 上次对比 + schema 漂移。 */
export function buildBenchReport(input: {
  store: Store;
  connectionId: string;
  database?: string;
  runId?: string;
  stale?: BenchQuestionIssue[];
}): BenchReport {
  const runs = input.store.listBenchRuns(input.connectionId, input.database, 5);
  const run = input.runId ? runs.find((item) => item.id === input.runId) : runs[0];
  const previous = runs.find((item) => item.id !== run?.id && item.status === 'succeeded');
  return {
    run,
    previous,
    ...(run && run.status === 'succeeded' && previous ? { diff: compareBenchRuns(previous.items, run.items) } : {}),
    stale: input.stale ?? [],
  };
}
