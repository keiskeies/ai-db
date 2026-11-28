import type { AnswerFeedbackKind, DatabaseSchema, QueryEvidence } from '@aidb/core';
import { t as tr } from '../i18n';

/**
 * 「报告问题」的界面侧规则（docs/28 C9）。
 *
 * 单独成模块的原因：报告入口在会话里、待评测清单在准确率页，两处都要同一套
 * 分类文案与同一套「本次 SQL 是哪条」的判断；而且这两条判断是会撒谎的地方，
 * 得能被单测钉住。
 */

/** 报告面板里的展示顺序：按「模型最常错的方式」排，不按字典序。 */
export const FEEDBACK_KIND_ORDER: AnswerFeedbackKind[] = ['wrong_number', 'wrong_table', 'wrong_metric', 'sql_error', 'incomplete', 'other'];

export function feedbackKindLabel(kind: AnswerFeedbackKind): string {
  switch (kind) {
    case 'wrong_number':
      return tr("数字不对");
    case 'wrong_table':
      return tr("选错表");
    case 'wrong_metric':
      return tr("口径不对");
    case 'sql_error':
      return tr("SQL 报错");
    case 'incomplete':
      return tr("回答不完整");
    case 'other':
      return tr("其他");
    default:
      return kind;
  }
}

/**
 * 「本次 SQL」取这一轮最后一条数据查询——包括失败的。
 * 报告「SQL 报错」时只看跑通的查询会给出另一条 SQL，等于把证据指错地方。
 */
export function turnSqlForFeedback(evidence: QueryEvidence[]): string {
  const last = [...evidence].reverse().find((row) => row.sql.trim().length > 0);
  return last?.sql ?? '';
}

/**
 * schema 片段只取 SQL 真涉及的表，且只给列名/类型。
 * 列清单来自左侧已加载的结构——没展开过库就没有片段，界面会照实少列一条说明，
 * 而不是偷偷附上整库结构。
 */
export function schemaSnippetFor(
  schemas: Record<string, DatabaseSchema[]>,
  connectionId: string,
  database: string | undefined,
  tables: string[],
): Array<{ table: string; columns: string[] }> {
  if (!tables.length) return [];
  const lower = (value: string) => value.toLowerCase();
  const bare = (value: string) => lower(value).split('.').pop() ?? lower(value);
  const wanted = new Set(tables.map(lower));
  const wantedBare = new Set(tables.map(bare));
  const databases = schemas[connectionId] ?? [];
  const pool = (database ? databases.filter((entry) => entry.name === database) : databases).flatMap((entry) => entry.tables ?? []);
  const out: Array<{ table: string; columns: string[] }> = [];
  for (const table of pool) {
    // 裸名与 schema 限定名要能互相命中：SQL 里写 shop.orders，结构里存的是 orders（反之亦然）。
    if (!wanted.has(lower(table.name)) && !wantedBare.has(bare(table.name))) continue;
    out.push({ table: table.name, columns: (table.columns ?? []).map((column) => `${column.name} ${column.type}`.trim()) });
  }
  return out;
}

/** 反馈只在本机攒着，等到能转成评测题才有意义：非 SQL 引擎没有「跑通判定」，入口不出现。 */
export function isSqlEngineForFeedback(languages: string[]): boolean {
  return languages.includes('sql');
}
