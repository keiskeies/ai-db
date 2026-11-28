/**
 * 「报告问题 → 待评测 → 评测题」（docs/28 C9）。
 *
 * 这一层只放纯函数与类型：反馈的落库、转换都在网关做，但「附带的到底是什么、
 * 脱敏成什么样」必须先在这里定死——单测能钉住的脱敏，才谈得上向用户承诺
 * 「默认不附带任何数据，勾选后明确显示将发送什么」。
 */

/** 报告问题的六类原因：都是「模型答错了」的具体形状，不是满意度打分。 */
export const ANSWER_FEEDBACK_KINDS = ['wrong_number', 'wrong_table', 'wrong_metric', 'sql_error', 'incomplete', 'other'] as const;

export type AnswerFeedbackKind = (typeof ANSWER_FEEDBACK_KINDS)[number];

export function isAnswerFeedbackKind(value: unknown): value is AnswerFeedbackKind {
  return typeof value === 'string' && (ANSWER_FEEDBACK_KINDS as readonly string[]).includes(value);
}

/** 勾选「附带本次 SQL、结果摘要与 schema 片段」后存下来的东西——没有一行结果数据。 */
export interface FeedbackAttachment {
  /** 脱敏后的 SQL：字面量已替换成 ?。 */
  sql: string;
  /** SQL 里出现的表，schema 片段只取这几张。 */
  tables: string[];
  rowCount?: number;
  durationMs?: number;
  /** 仅表名 + 列名/列类型，不含任何行值。 */
  schema?: Array<{ table: string; columns: string[] }>;
}

export interface AnswerFeedback {
  id: string;
  connectionId: string;
  database?: string;
  /** 来源会话：验收要求「保留来源会话链接」，转成评测题后也要能跳回原对话。 */
  sessionId?: string;
  messageId?: string;
  /** 被报告的那条回答对应的问题原文——它同时是将来那道评测题的题干。 */
  question: string;
  kind: AnswerFeedbackKind;
  note?: string;
  /** 只有用户显式勾选才会有值；未勾选时恒为 undefined。 */
  attachment?: FeedbackAttachment;
  /** 已转成评测题时记下题 id，界面据此收掉「转为评测题」按钮。 */
  convertedQuestionId?: string;
  createdAt: string;
}

const SQL_MAX_CHARS = 4000;
const SCHEMA_TABLE_LIMIT = 8;
const SCHEMA_COLUMN_LIMIT = 80;

/**
 * 字面量脱敏：字符串常量与裸数字换成 `?`。
 *
 * 为什么值得单独做：用户勾选附带 SQL 时想给的是「查询的形状」，而 WHERE 里的
 * `'张三'`、`2024-11-01`、`100000` 恰恰是数据本身。标识符里的数字（`t2`、`col1`）
 * 前面一定是字母/下划线/点/数字，据此跳过，不会把列名打成 ?。
 */
export function redactSqlLiterals(sql: string): string {
  const noStrings = sql.replace(/'((?:[^']|'')*)'/g, '?');
  const noNumbers = noStrings.replace(/(^|[^\w.$])(\d+(?:\.\d+)?)/g, '$1?');
  return noNumbers.replace(/\s+/g, ' ').trim();
}

/** 从 SQL 里抽出被引用的表，用于把 schema 片段限制到真正涉及的几张表。 */
export function tablesInSql(sql: string): string[] {
  const out: string[] = [];
  const patterns = [
    /\bFROM\s+(?:ONLY\s+)?([`"[\]\w.$:]+)/i,
    /\bJOIN\s+(?:ONLY\s+)?([`"[\]\w.$:]+)/i,
    /\bUPDATE\s+(?:ONLY\s+)?([`"[\]\w.$:]+)/i,
    /\bINSERT\s+INTO\s+([`"[\]\w.$:]+)/i,
    /\bDELETE\s+FROM\s+([`"[\]\w.$:]+)/i,
  ];
  for (const re of patterns) {
    for (const match of sql.matchAll(new RegExp(re, `${re.flags.includes('g') ? '' : 'g'}i`))) {
      const raw = match[1];
      if (!raw) continue;
      const name = raw.replace(/[`"\[\]]/g, '').replace(/^[.(]+|[);]+$/g, '');
      if (name && !out.includes(name)) out.push(name);
    }
  }
  return out;
}

export function buildFeedbackAttachment(input: {
  sql: string;
  rowCount?: number;
  durationMs?: number;
  tables?: string[];
  schema?: Array<{ table: string; columns: string[] }>;
}): FeedbackAttachment {
  const sql = redactSqlLiterals(input.sql).slice(0, SQL_MAX_CHARS);
  const named = (input.tables ?? []).map((table) => table.trim()).filter(Boolean);
  const referenced = [...named];
  for (const table of tablesInSql(sql)) if (!referenced.some((t) => t.toLowerCase() === table.toLowerCase())) referenced.push(table);
  const wanted = new Set(referenced.map((table) => table.toLowerCase()));
  const bare = (table: string) => table.toLowerCase().split('.').pop() ?? table.toLowerCase();
  const wantedBare = new Set(referenced.map(bare));
  // 裸名与 schema 限定名要能互相匹配：SQL 里写 shop.orders，结构里存的是 orders（反之亦然）。
  const matches = (table: string) => wanted.has(table.toLowerCase()) || wantedBare.has(bare(table));
  const schema = (input.schema ?? [])
    .filter((entry) => wanted.size === 0 || matches(entry.table))
    .slice(0, SCHEMA_TABLE_LIMIT)
    .map((entry) => ({ table: entry.table, columns: entry.columns.slice(0, SCHEMA_COLUMN_LIMIT) }));
  return {
    sql,
    tables: referenced.slice(0, SCHEMA_TABLE_LIMIT),
    ...(Number.isFinite(input.rowCount) ? { rowCount: Math.max(0, Math.floor(input.rowCount as number)) } : {}),
    ...(Number.isFinite(input.durationMs) ? { durationMs: Math.max(0, Math.floor(input.durationMs as number)) } : {}),
    ...(schema.length ? { schema } : {}),
  };
}

/**
 * 「将附带什么」的逐条清单（验收②）。做成结构化行而不是整句中文，界面才能把每条
 * 翻成当前语言；不写「附带相关信息」这种让人猜的文案——勾选前必须看到具体字段。
 */
export type FeedbackAttachmentLine =
  | { key: 'sql'; maxChars: number }
  | { key: 'tables'; tables: string[] }
  | { key: 'rowCount'; rowCount: number }
  | { key: 'durationMs'; durationMs: number }
  | { key: 'schema'; tables: Array<{ table: string; columnCount: number }> };

export function describeFeedbackAttachment(attachment: FeedbackAttachment): FeedbackAttachmentLine[] {
  const lines: FeedbackAttachmentLine[] = [{ key: 'sql', maxChars: SQL_MAX_CHARS }];
  if (attachment.tables.length) lines.push({ key: 'tables', tables: attachment.tables });
  if (attachment.rowCount !== undefined) lines.push({ key: 'rowCount', rowCount: attachment.rowCount });
  if (attachment.durationMs !== undefined) lines.push({ key: 'durationMs', durationMs: attachment.durationMs });
  if (attachment.schema?.length) {
    lines.push({ key: 'schema', tables: attachment.schema.map((entry) => ({ table: entry.table, columnCount: entry.columns.length })) });
  }
  return lines;
}

export const FEEDBACK_SQL_MAX_CHARS = SQL_MAX_CHARS;

/** 反馈的本地汇总：团队版汇总之前，先把「本机攒了哪些类型的问题」说清楚。 */
export function summarizeFeedback(rows: AnswerFeedback[]): { total: number; byKind: Record<string, number>; unconverted: number } {
  const byKind: Record<string, number> = {};
  let unconverted = 0;
  for (const row of rows) {
    byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
    if (!row.convertedQuestionId) unconverted += 1;
  }
  return { total: rows.length, byKind, unconverted };
}

/** 评测题上标注来源，让「这道题是从哪次翻车来的」在题集里也能看出来。 */
export const FEEDBACK_QUESTION_TAG = '来自反馈';
