import { tablesFromSql } from './suggest';

/**
 * 按库准确率评测（docs/28 C4）的判定内核。
 *
 * 这里只放「一题算不算过、为什么没过」的纯函数：网关负责跑模型与存历史，
 * 界面负责画报告，三方共用同一套判定，才不会出现在页面上点亮的绿灯和
 * `scripts/accuracy-bench.mjs` 跑出来的另一套口径互相打架。
 */

/** 失败原因分类；顺序即界面图例顺序。 */
export const BENCH_FAILURE_KINDS = [
  'table_missing',
  'column_missing',
  'not_executable',
  'timeout',
  'no_answer',
  'result_mismatch',
] as const;

export type BenchFailureKind = (typeof BENCH_FAILURE_KINDS)[number];

/** 一道评测题。只有 question 是必填的，其余都是「可核验的锚点」。 */
export interface BenchQuestion {
  id: string;
  question: string;
  /** 参考答案 SQL；用来算 expected 结果哈希，并在校验题目时查 schema 漂移。 */
  expectedSql?: string;
  /** 期望结果指纹（`hashBenchResult` 的产物）；没有就只判「可执行 + 选对表」。 */
  expectedResultHash?: string;
  /** 期望命中的表名（小写）；选错表是最常见的错法，值得单独钉住。 */
  expectedTables?: string[];
  tags?: string[];
  notes?: string;
}

/** 一次评测里单题的执行记录（存进 bench_runs.items_json）。 */
export interface BenchRunItem {
  questionId: string;
  question: string;
  ok: boolean;
  /** Agent 实际跑通的最后一条 SQL。 */
  sql?: string;
  tablesUsed?: string[];
  failure?: BenchFailureKind;
  /** 人可读的失败说明；与 failure 分类同时给出，界面不必自己猜。 */
  reason?: string;
  /** 底层报错原文（截断），用于「打开 SQL 与结果」时定位问题。 */
  error?: string;
  durationMs: number;
  rowCount?: number;
  resultHash?: string;
  /** 模型有没有给出正文回答；no_answer 与「答了但口径错」要能分开看。 */
  answered?: boolean;
}

export interface BenchRunSummary {
  total: number;
  passed: number;
  failed: number;
  /** 0-100 的整数通过率。 */
  passRate: number;
  byKind: Partial<Record<BenchFailureKind, number>>;
  avgDurationMs: number;
}

/** 一次运行的完整记录：网关存、界面画，字段口径只在这里定义一次。 */
export interface BenchRunInfo {
  id: string;
  connectionId: string;
  database?: string;
  model?: string;
  status: 'running' | 'succeeded' | 'failed';
  total: number;
  passed: number;
  /** 已完成题数：运行中用于画进度条，结束后等于 total。 */
  progress: number;
  summary?: BenchRunSummary;
  items: BenchRunItem[];
  error?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  createdAt: string;
}

/** 入库前的题目：id 可省略，由存储层补齐。 */
export interface BenchQuestionInput extends Omit<BenchQuestion, 'id'> {
  id?: string;
}

const lower = (value: string) => value.trim().toLowerCase();

/** 报错文案里的超时信号：各家驱动的措辞不一样，宁滥勿缺（这一类比语法错更难查）。 */
const TIMEOUT_MARKERS = /timeout|timed out|exceeded time|ETIMEDOUT|deadline|查询超时|超时/i;
/** 报错文案里的「表不存在」信号。 */
const MISSING_TABLE_MARKERS = /table|view|relation|no such object|doesn't exist|不存在/i;
/** 报错文案里的「列不存在」信号。 */
const MISSING_COLUMN_MARKERS = /column|field|attribute|字段|列/i;

/**
 * 结果指纹：同一道题两次跑出来的行序可能不同（没有 ORDER BY 的查询不保证顺序），
 * 所以按行规范化后排序再哈希，避免把「顺序不同」误判成口径错。
 */
export function hashBenchResult(rows: unknown): string {
  const lines: string[] = [];
  const list = Array.isArray(rows) ? rows : [];
  for (const row of list) {
    const cells = Array.isArray(row) ? row : row && typeof row === 'object' ? Object.keys(row as object).sort().map((key) => (row as Record<string, unknown>)[key]) : [row];
    lines.push(cells.map(canonicalCell).join('\u001f'));
  }
  lines.sort();
  return fnv1a(lines.join('\u001e'));
}

/** 单元格规范化：数字统一精度、日期转 ISO、其余走字符串。 */
function canonicalCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    return Number.isInteger(value) ? String(value) : value.toFixed(6);
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/** FNV-1a 32 位：够区分题目结果，且浏览器与 Node 同一实现，前端也能复算。 */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export interface BenchFailureInput {
  /** Agent 本回合是否真的执行过查询。 */
  hasSql: boolean;
  /** 最后一条 SQL 是否成功；undefined 表示没有执行记录。 */
  executable?: boolean;
  /** 底层报错原文。 */
  error?: string;
  tablesUsed?: string[];
  tablesExpected?: string[];
  resultHash?: string;
  expectedResultHash?: string;
  /** 模型是否给出了正文回答。 */
  answered?: boolean;
  /** 当前库的表名 / 「表.列」列名（小写），用于把语法错细分成选错表 / 选错列。 */
  schemaTables?: string[];
  schemaColumns?: string[];
}

/**
 * 判定单题失败原因。返回 undefined 表示通过。
 *
 * 优先级是刻意排的：能跑通才谈得上口径；跑不通时先归到「表/列选错」，
 * 因为这两类用户能自己修（补业务上下文或改题目），而语法错只能怪模型。
 */
export function resolveBenchFailure(input: BenchFailureInput): { kind: BenchFailureKind; reason: string } | undefined {
  if (!input.hasSql) {
    return input.answered
      ? undefined
      : { kind: 'no_answer', reason: '模型没有给出可执行的查询，也没有正面回答。' };
  }
  if (input.executable === false) {
    const error = (input.error ?? '').trim();
    if (TIMEOUT_MARKERS.test(error)) return { kind: 'timeout', reason: `查询超时：${error.slice(0, 160)}` };
    const tableMiss = pickMissingTable(error, input.tablesUsed, input.schemaTables);
    if (tableMiss) return { kind: 'table_missing', reason: `选错表：${tableMiss} 在当前库里不存在。` };
    const columnMiss = pickMissingIdentifier(error, input.schemaColumns, MISSING_COLUMN_MARKERS);
    if (columnMiss) return { kind: 'column_missing', reason: `选错列：${columnMiss} 在当前库里不存在。` };
    if (MISSING_TABLE_MARKERS.test(error)) return { kind: 'table_missing', reason: `报表不存在：${error.slice(0, 160)}` };
    return { kind: 'not_executable', reason: `SQL 执行失败：${error.slice(0, 160) || '驱动未给出原因'}` };
  }
  if (input.expectedResultHash && input.resultHash && input.expectedResultHash !== input.resultHash) {
    return { kind: 'result_mismatch', reason: '结果与期望指纹不一致，口径或过滤条件需要核对。' };
  }
  const expected = (input.tablesExpected ?? []).map(lower).filter(Boolean);
  if (expected.length) {
    const used = new Set((input.tablesUsed ?? []).map(lower));
    const missing = expected.filter((table) => !used.has(table));
    if (missing.length) return { kind: 'result_mismatch', reason: `没有用到期望的表：${missing.join('、')}。` };
  }
  if (input.expectedResultHash && !input.resultHash) {
    return { kind: 'result_mismatch', reason: '题目设了期望结果，但这回合没拿到可比对的结果集。' };
  }
  return undefined;
}

/** 从报错或实际使用的表里挑出一个当前库不存在的表名。 */
function pickMissingTable(error: string, tablesUsed: string[] | undefined, schemaTables: string[] | undefined): string | undefined {
  if (!schemaTables?.length) return undefined;
  const known = new Set(schemaTables.map(lower));
  for (const table of tablesUsed ?? []) {
    if (table && !known.has(lower(table)) && !known.has(lower(table.split('.').pop() ?? table))) return table;
  }
  if (!MISSING_TABLE_MARKERS.test(error)) return undefined;
  for (const token of identifiersIn(error)) {
    if (!known.has(token) && !known.has(token.split('.').pop() ?? token)) return token;
  }
  return undefined;
}

/** 从报错原文里挑出带引号的标识符，取第一个不在 schema 里的。 */
function pickMissingIdentifier(error: string, knownColumns: string[] | undefined, marker: RegExp): string | undefined {
  if (!error || !marker.test(error)) return undefined;
  const quoted = error.match(/['"`]([^'"`]+)['"`]/g)?.map((item) => lower(item.slice(1, -1))) ?? [];
  if (!knownColumns?.length) return quoted[0];
  const known = new Set(knownColumns.map(lower));
  return quoted.find((name) => {
    const leaf = name.split('.').pop() ?? name;
    return !known.has(name) && !known.has(leaf) && ![...known].some((col) => col.endsWith(`.${leaf}`));
  });
}

/** 取报错文案里的标识符候选（表名风格：字母开头，允许点号）。 */
function identifiersIn(text: string): string[] {
  return (text.match(/\b[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)?\b/g) ?? []).map(lower);
}

export interface BenchQuestionIssue {
  questionId: string;
  question: string;
  missingTables: string[];
  missingColumns: string[];
}

/**
 * schema 漂移检查：题目引用的表/列在当前库里找不到就列出来。
 * 不做这个，改表之后通过率会莫名其妙掉下来，而用户看到的是「模型变笨了」。
 */
export function findStaleBenchQuestions(
  questions: BenchQuestion[],
  schema: { tables?: Array<{ name: string; columns?: Array<{ name: string }> }> } | undefined,
): BenchQuestionIssue[] {
  if (!schema?.tables?.length) return [];
  const tables = new Set(schema.tables.map((table) => lower(table.name)));
  const columns = new Set<string>();
  for (const table of schema.tables) {
    for (const column of table.columns ?? []) {
      columns.add(lower(column.name));
      columns.add(`${lower(table.name)}.${lower(column.name)}`);
    }
  }
  const issues: BenchQuestionIssue[] = [];
  for (const question of questions) {
    const sql = question.expectedSql?.trim();
    if (!sql) continue;
    const missingTables: string[] = [];
    for (const ref of tableRefsInSql(sql)) {
      if (tables.has(ref) || tables.has(ref.split('.').pop() ?? ref)) continue;
      missingTables.push(ref);
    }
    const missingColumns: string[] = [];
    for (const raw of qualifiedColumns(sql)) {
      const name = lower(raw);
      // `FROM shop2.orders` 里的 shop2.orders 是表引用，不是「库.列」——
      // 不排掉的话每次跨库写法都会冒出一条假漂移。
      if (tables.has(name) || tables.has(name.split('.').pop() ?? name)) continue;
      if (columns.has(name) || columns.has(name.split('.').pop() ?? name)) continue;
      if (!raw.includes('.')) continue; // 裸列名可能是别名或表达式，不敢判
      missingColumns.push(raw);
    }
    if (missingTables.length || missingColumns.length) {
      issues.push({ questionId: question.id, question: question.question, missingTables, missingColumns });
    }
  }
  return issues;
}

/** 取 SQL 里 `xxx.yyy` 形式的限定列引用（去掉字符串字面量，避免把日期当列名）。 */
function qualifiedColumns(sql: string): string[] {
  const stripped = sql.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
  return [...new Set((stripped.match(/\b[a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*\b/g) ?? []))];
}

/**
 * 题目 SQL 里引用的表：粗提取 + schema 限定名（`db.orders`）。
 * `tablesFromSql` 只认裸标识符，`FROM db.orders` 会提出 `db`，
 * 漂移检查因此会把库名当成「不存在的表」误报——所以这里把限定形式提出来，
 * 再剔除被限定名覆盖的裸前缀。
 */
function tableRefsInSql(sql: string): string[] {
  const refs = new Set<string>();
  const pattern = /\b(?:from|join|update|into|table)\s+((?:[`"[]?[A-Za-z_][\w$]*[`"\]]?\.?)+[`"[]?[A-Za-z_][\w$]*[`"\]]?)/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(sql)) !== null) {
    const raw = match[1].replace(/[`"[\]]/g, '').toLowerCase();
    if (raw) refs.add(raw);
  }
  for (const table of tablesFromSql(sql)) {
    if (![...refs].some((ref) => ref !== table && ref.startsWith(`${table}.`))) refs.add(table);
  }
  return [...refs];
}

export function summarizeBenchRun(items: BenchRunItem[]): BenchRunSummary {
  const byKind: Partial<Record<BenchFailureKind, number>> = {};
  let passed = 0;
  let duration = 0;
  for (const item of items) {
    duration += item.durationMs || 0;
    if (item.ok) passed++;
    else if (item.failure) byKind[item.failure] = (byKind[item.failure] ?? 0) + 1;
  }
  const total = items.length;
  return {
    total,
    passed,
    failed: total - passed,
    passRate: total ? Math.round((passed / total) * 100) : 0,
    byKind,
    avgDurationMs: total ? Math.round(duration / total) : 0,
  };
}

export interface BenchRunDiff {
  improved: string[];
  regressed: string[];
  /** 两次运行都出现过的题目数；分母为 0 时 passRateDelta 不可用。 */
  compared: number;
  /** 只按共同题目算的通过率差（百分点）。整次运行的通过率会随题目增删漂移，不能当回归门。 */
  passRateDelta: number;
}

/**
 * 与上次运行对比：只看失败→通过 / 通过→失败。
 *
 * 通过率差只在「两次都跑过的题」上算——用户加了两道新题把整体通过率拉低 10 个点，
 * 不代表模型退步了；`--fail-on-regression` 这类门只看共同集合才成立。
 */
export function compareBenchRuns(previous: BenchRunItem[], next: BenchRunItem[]): BenchRunDiff {
  const before = new Map(previous.map((item) => [item.questionId, item.ok]));
  const improved: string[] = [];
  const regressed: string[] = [];
  let sharedPassed = 0;
  let shared = 0;
  for (const item of next) {
    const was = before.get(item.questionId);
    if (was === undefined) continue;
    shared++;
    if (item.ok) sharedPassed++;
    if (!was && item.ok) improved.push(item.questionId);
    if (was && !item.ok) regressed.push(item.questionId);
  }
  const previousShared = previous.filter((item) => next.some((n) => n.questionId === item.questionId));
  const beforePassed = previousShared.filter((item) => item.ok).length;
  const rate = (passed: number) => (shared ? (passed / shared) * 100 : 0);
  return {
    improved,
    regressed,
    compared: shared,
    passRateDelta: Math.round((rate(sharedPassed) - rate(beforePassed)) * 10) / 10,
  };
}

/** 导入/粘贴的 JSON → 题目列表；无法识别的结构返回 undefined，由调用方给具体提示。 */
export function parseBenchQuestions(text: string): { questions: BenchQuestion[]; error?: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { questions: [], error: `JSON 解析失败：${err instanceof Error ? err.message : String(err)}` };
  }
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { questions?: unknown }).questions) ? (raw as { questions: unknown[] }).questions : undefined;
  if (!list) return { questions: [], error: '需要是题目数组，或 { "questions": [...] }。' };
  const normalized = normalizeBenchQuestions(list);
  if (!normalized.length) return { questions: [], error: '没有可用题目：每题至少要填写 question（或旧脚本格式的 q）。' };
  return { questions: normalized };
}

/**
 * 规范化题目：补齐 id、丢掉空题目、去重 id，并兼容 `scripts/accuracy-bench.mjs`
 * 的旧格式（`{ q, tables }`）——已有的题集文件不用改写就能导入。
 */
export function normalizeBenchQuestions(input: unknown[]): BenchQuestion[] {
  const out: BenchQuestion[] = [];
  const used = new Set<string>();
  input.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') return;
    const item = raw as Record<string, unknown>;
    const question = typeof item.question === 'string' ? item.question : typeof item.q === 'string' ? item.q : '';
    if (!question.trim()) return;
    const id = uniqueId(typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `q${index + 1}`, used);
    const expectedTables = stringList(item.expectedTables ?? item.tables);
    const tags = stringList(item.tags);
    out.push({
      id,
      question: question.trim().slice(0, 500),
      expectedSql: typeof item.expectedSql === 'string' && item.expectedSql.trim() ? item.expectedSql.trim() : undefined,
      expectedResultHash:
        typeof item.expectedResultHash === 'string' && /^[0-9a-f]{8}$/i.test(item.expectedResultHash.trim())
          ? item.expectedResultHash.trim().toLowerCase()
          : undefined,
      expectedTables: expectedTables.length ? expectedTables.map(lower) : undefined,
      tags: tags.length ? tags : undefined,
      notes: typeof item.notes === 'string' && item.notes.trim() ? item.notes.trim().slice(0, 500) : undefined,
    });
  });
  return out;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim());
  if (typeof value === 'string') return value.split(/[,，、\s]+/).map((item) => item.trim()).filter(Boolean);
  return [];
}

function uniqueId(base: string, used: Set<string>): string {
  const safe = base.replace(/[^\w.-]/g, '-').slice(0, 40) || 'q';
  let id = safe;
  let n = 2;
  while (used.has(id)) id = `${safe}-${n++}`;
  used.add(id);
  return id;
}

/** 导出成脚本可直接消费的 JSON（与导入格式同一套字段）。 */
export function serializeBenchQuestions(questions: BenchQuestion[]): string {
  return `${JSON.stringify(
    questions.map((question) => ({
      id: question.id,
      question: question.question,
      ...(question.expectedSql ? { expectedSql: question.expectedSql } : {}),
      ...(question.expectedResultHash ? { expectedResultHash: question.expectedResultHash } : {}),
      ...(question.expectedTables?.length ? { expectedTables: question.expectedTables } : {}),
      ...(question.tags?.length ? { tags: question.tags } : {}),
      ...(question.notes ? { notes: question.notes } : {}),
    })),
    null,
    2,
  )}\n`;
}
