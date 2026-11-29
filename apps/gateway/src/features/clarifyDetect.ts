import {
  applyTableVisibility,
  caliberWhere,
  calibersFromGlossary,
  detectAmbiguity,
  focusTablesForQuestion,
  isSqlEngine,
  isReadOnlyStatement,
  quoteIdent,
  statusQualifierOf,
  tablesFromSql,
  visibleColumns,
  type AgentContextBundle,
  type AgentRunInput,
  type CaliberNote,
  type Clarification,
  type ColumnInfo,
  type ConnectionConfig,
  type DatabaseSchema,
  type Engine,
  type Memory,
  type TableInfo,
  type ToolCall,
} from '@aidb/core';
import type { ConnectionManager } from '../manager';

/**
 * 口径歧义的宿主侧判定（docs/28 C2）。
 *
 * 判定本身在 core 的纯函数 `detectAmbiguity` 里，这里只负责把数据凑齐：
 * 本回合真正锁定了哪张表、这张表开放了哪些列、状态列实际有哪些取值。
 * 只有网关拿得到这些——runtime 只看见工具调用，core 纯函数不碰数据库。
 */

/** 状态取值探查的预算：宁可少一个候选，也不要让人等一次全表扫。 */
const STATUS_PROBE_ROWS = 24;
const STATUS_PROBE_TIMEOUT_MS = 2000;

/** 只对「读」类调用澄清；写操作是 C1 审批的地盘，不在这里插话。 */
const READ_TOOLS = new Set(['run_sql', 'render_chart', 'analyze_chart', 'profile_column', 'preview_table', 'query_structured']);

function sqlOf(call: ToolCall): string {
  return typeof call.args.sql === 'string' ? call.args.sql : '';
}

/**
 * 这一批调用是不是纯取数。
 *
 * 只要混进一条非只读语句就整体放弃澄清：那种回合该由审批把关，
 * 而且澄清后「带着口径重写」会重写出一条写语句，等于绕过了原意。
 */
function readOnlyFetch(calls: ToolCall[], engine: Engine | undefined): boolean {
  if (!calls.length) return false;
  for (const call of calls) {
    if (!READ_TOOLS.has(call.name)) return false;
    const sql = sqlOf(call);
    if (sql && engine && !isReadOnlyStatement(sql, engine)) return false;
  }
  return true;
}

/**
 * 澄清针对哪张表。
 *
 * 先看模型这一批 SQL 真正 FROM 了哪些表（最准，且能发现「问题问 A 表却查了 B 表」），
 * 再按问题语义排序兜底。表名以 schema 里的真实写法为准，避免大小写不一致时认错。
 */
function targetTableOf(question: string, calls: ToolCall[], tables: TableInfo[]): TableInfo | undefined {
  const byName = new Map(tables.map((table) => [table.name.toLowerCase(), table]));
  const named = calls
    .flatMap((call) => tablesFromSql(sqlOf(call)))
    .map((name) => byName.get(name.toLowerCase()))
    .filter((table): table is TableInfo => Boolean(table));
  if (named.length) return named[0];
  const argsTable = calls.map((call) => (typeof call.args.table === 'string' ? byName.get(call.args.table.toLowerCase()) : undefined)).find(Boolean);
  if (argsTable) return argsTable;
  if (tables.length === 1) return tables[0];
  if (!question.trim()) return undefined;
  const ranked = focusTablesForQuestion({ question, databases: [{ name: '', tables }] as DatabaseSchema[], max: 1 });
  return ranked.map((name) => byName.get(name.toLowerCase())).find(Boolean);
}

/**
 * 状态列的实际取值（「有效订单」要按真实取值解释，不能按列名猜）。
 *
 * 一次有界 GROUP BY：行数封顶 + 2s 超时 + 失败当作拿不到。拿不到时 detectAmbiguity
 * 会直接跳过 status 分支——没有取值就没有候选，编一个取值等于给用户一个假口径。
 */
async function probeStatusValues(input: {
  manager: ConnectionManager;
  connectionId: string;
  database?: string;
  engine: Engine;
  table: TableInfo;
  column: ColumnInfo;
  signal?: AbortSignal;
}): Promise<string[]> {
  const { manager, connectionId, database, engine, table, column } = input;
  const sql = `SELECT ${quoteIdent(column.name, engine)} AS v, COUNT(*) AS n FROM ${quoteIdent(table.name, engine)} GROUP BY ${quoteIdent(column.name, engine)} ORDER BY COUNT(*) DESC LIMIT ${STATUS_PROBE_ROWS}`;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), STATUS_PROBE_TIMEOUT_MS);
  const onOuterAbort = () => abort.abort();
  input.signal?.addEventListener('abort', onOuterAbort, { once: true });
  try {
    const batch = await manager.query(connectionId, sql, {
      database,
      maxRows: STATUS_PROBE_ROWS,
      timeoutMs: STATUS_PROBE_TIMEOUT_MS,
      actor: 'agent',
      signal: abort.signal,
    });
    const values = (batch.sets[0]?.rows ?? [])
      .map((row) => row?.[0])
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .slice(0, STATUS_PROBE_ROWS);
    return values;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onOuterAbort);
  }
}

export interface TurnClarifyInput {
  input: AgentRunInput;
  /** runtime 交给人判定的一批工具调用：模型想查什么，就是澄清要针对的内容。 */
  calls: ToolCall[];
  conn?: ConnectionConfig;
  schemas?: DatabaseSchema[];
  glossary?: Memory[];
  bundle?: AgentContextBundle;
  /** 会话里已确认的口径（含词典召回的），同名词不再问第二遍。 */
  known?: CaliberNote[];
  manager: ConnectionManager;
  /** 本连接已经探过的状态取值：同一回合多次模型往返不该反复查库。 */
  statusValues: Map<string, string[]>;
  signal?: AbortSignal;
}

/**
 * 本回合该不该先问一句口径。返回 undefined 表示按模型原意继续。
 *
 * 关掉整条链路的条件（宁可不问）：没有连接或没有结构、非 SQL 引擎、
 * 这批评的是写操作/非取数工具、表定不下来。表定不下来时问口径没有意义，
 * 交给正常流程去追问是哪张表。
 */
export async function detectTurnClarification(opts: TurnClarifyInput): Promise<Clarification | undefined> {
  const { input, calls, conn, schemas, manager } = opts;
  if (!conn || !schemas?.length) return undefined;
  const engine = conn.engine as Engine;
  if (!isSqlEngine(engine)) return undefined;
  if (!readOnlyFetch(calls, engine)) return undefined;
  const tables = applyTableVisibility(schemas.flatMap((db) => db.tables ?? []), opts.bundle);
  if (!tables.length) return undefined;
  const question = input.userText.trim();
  const table = targetTableOf(question, calls, tables);
  if (!table) return undefined;
  // 词典里已登记且能对上真实列的口径，先当作已定口径——这正是 docs/28「新会话能召回并说明来源」
  // 的入口：召回到的口径同时作为 known 传给判定，避免下一句换个问法又问一遍。
  const columns = visibleColumns(table, opts.bundle);
  const recalled = calibersFromGlossary(question, opts.glossary ?? [], columns);
  // 召回到的口径回写进宿主的 known 数组（就是回合的 caliberNotes）：
  // 一次召回同时完成三件事——不再弹卡、下一次模型调用在提示词里看得到它、
  // 回答里的来源标得出来。不写回去的话，词典召回只压住了卡，模型仍可能换一列算。
  if (opts.known && recalled.length) {
    for (const note of recalled) {
      if (!opts.known.some((item) => item.key === note.key)) opts.known.push(note);
    }
  }
  const known = [...(opts.known ?? []), ...recalled];
  const questionForProbe = statusQualifierOf(question);
  const statusColumn = questionForProbe
    ? columns.find((column) => /^(status|state)$/.test(column.name.trim().toLowerCase()) || /(status|state)$/.test(column.name.trim().toLowerCase()))
    : undefined;
  const statusValues: Record<string, string[]> = {};
  if (statusColumn) {
    const cacheKey = `${conn.id}/${conn.database ?? ''}/${table.name}/${statusColumn.name}`.toLowerCase();
    let values = opts.statusValues.get(cacheKey);
    if (!values) {
      values = await probeStatusValues({ manager, connectionId: conn.id, database: conn.database, engine, table, column: statusColumn, signal: opts.signal });
      opts.statusValues.set(cacheKey, values);
    }
    if (values.length) statusValues[statusColumn.name] = values;
  }
  return detectAmbiguity({
    question,
    table,
    columns,
    glossary: opts.glossary,
    known,
    statusValues,
    locale: input.context.locale,
  });
}

/**
 * 口径 → 术语词典条目（用户勾了「以后都按这个口径」）。
 *
 * 这段 content 是召回路径唯一能机器读回的东西，所以两件事必须写进去：
 * 物理列（caliberWhere 的 `orders.paid_at IN ('paid', …)`，状态口径的取值也在里面），
 * 以及 tags 里的类别标签。缺一样，新会话就只是「不再弹卡」——
 * 状态口径丢取值会查出一张没过滤的全量表，还照旧在回答里亮「口径」，比不问更糟。
 */
export function caliberGlossaryCandidate(note: CaliberNote): { kind: 'glossary'; title: string; content: string; synonyms: string[]; tags: string[] } | undefined {
  if (!note.term.trim()) return undefined;
  const where = caliberWhere(note);
  const content = note.column ? `「${note.term}」按 ${note.label} 统计，取 ${where}。` : `「${note.term}」按 ${note.label} 统计。`;
  return { kind: 'glossary', title: note.term, content, synonyms: [], tags: ['caliber', `caliber-kind:${note.kind ?? 'metric'}`] };
}
