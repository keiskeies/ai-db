import type { AgentContextBundle, ColumnInfo, DatabaseSchema, TableInfo } from '../types';
import { applyTableVisibility, isColumnDisabled } from './context';

export type SuggestionKind = 'trend' | 'group' | 'topn' | 'quality' | 'relation' | 'recent' | 'cap';

export interface QuestionSuggestion {
  id: string;
  kind: SuggestionKind;
  /** 直接填入输入框的自然语言问题 */
  prompt: string;
  /** 为什么推荐这条（UI tooltip） */
  reason: string;
  table: string;
  database?: string;
}

export interface SuggestOptions {
  limit?: number;
  /** 最近查询里出现过的表名，命中的表优先推荐 */
  history?: string[];
  bundle?: AgentContextBundle;
  /** 每类最多保留几条，保证推荐结果的多样性 */
  maxPerKind?: number;
  /** 推荐语语言；未指定时保持中文，避免改变已有调用与测试。 */
  locale?: 'zh' | 'en';
  /** 用户最近真实问过的问题（新→旧）；进入「猜你想问」并带「问过」来源标识。 */
  recentQuestions?: string[];
  /** 换一换：本视图已展示过的 prompt（原样传入即可），排除后返回下一批；排光时回绕。 */
  exclude?: string[];
}

const TIME_TYPE = /(date|time|timestamp|year)/i;
const TIME_NAME = /(created?|updated?|deleted?|_at$|_time$|_date$|^date$|day|month|year|timestamp)/i;
const NUMERIC_TYPE = /(int|decimal|numeric|double|float|real|number|money|bit)/i;
const TEXT_TYPE = /(char|text|enum|uuid|json)/i;
const DIMENSION_NAME = /(status|state|type|kind|category|class|level|grade|channel|source|gender|flag|is_|enabled|region|city)/i;
/**
 * 标识符列虽然常是数值类型，但对它求和/趋势毫无业务意义
 * （demo 库里就会推出「近 12 个月 events 的 user_id 趋势」这种废话）。
 * 物理外键能覆盖的情况由 foreignKeyColumns 处理，这里兜住没有外键约束的库。
 */
const IDENTIFIER_NAME = /(^|_)(id|ids|uuid|guid|key|code|seq|sn|no)$|^id$/i;

const lower = (value: string) => value.trim().toLowerCase();

/** 推荐问去重统一口径：折叠空白 + 小写。客户端排除集与服务端候选必须共用这一份。 */
export function normalizeSuggestionPrompt(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function isTimeColumn(column: ColumnInfo): boolean {
  return TIME_TYPE.test(column.type) || TIME_NAME.test(column.name);
}

export function isMeasureColumn(column: ColumnInfo, foreignKeyColumns: Set<string>): boolean {
  if (column.primaryKey || column.autoIncrement) return false;
  if (foreignKeyColumns.has(lower(column.name))) return false;
  if (IDENTIFIER_NAME.test(column.name)) return false;
  if (isTimeColumn(column)) return false;
  return isNumericColumn(column);
}

/** 纯类型判定：散点轴等场景要的是「是不是数值」，不排除标识列。 */
export function isNumericColumn(column: ColumnInfo): boolean {
  return NUMERIC_TYPE.test(column.type);
}

export function isDimensionColumn(column: ColumnInfo): boolean {
  if (column.primaryKey || column.autoIncrement) return false;
  if (isTimeColumn(column)) return false;
  return TEXT_TYPE.test(column.type) || DIMENSION_NAME.test(column.name);
}

export function foreignKeyColumnsOf(table: TableInfo): Set<string> {
  const set = new Set<string>();
  for (const fk of table.foreignKeys ?? []) for (const c of fk.columns) set.add(lower(c));
  return set;
}

export function visibleColumns(table: TableInfo, bundle?: AgentContextBundle): ColumnInfo[] {
  const columns = table.columns ?? [];
  return bundle ? columns.filter((c) => !isColumnDisabled(bundle, table.name, c.name)) : columns;
}

/** 业务别名优先，退回物理名——推荐语直接说人话。 */
export function tableLabel(bundle: AgentContextBundle | undefined, table: TableInfo): string {
  const alias = bundle?.tableMeta[lower(table.name)]?.alias?.trim();
  return alias || table.comment?.trim() || table.name;
}

export function columnLabel(bundle: AgentContextBundle | undefined, table: TableInfo, column: ColumnInfo): string {
  const meta = bundle?.columnMeta[lower(table.name)]?.[column.name] ?? bundle?.columnMeta[lower(table.name)]?.[lower(column.name)];
  return meta?.alias?.trim() || column.comment?.trim() || column.name;
}

interface Candidate extends QuestionSuggestion {
  score: number;
}

/**
 * 基于已加载的 schema 生成推荐问题。
 *
 * 纯函数：不查库、不调模型，因此离线模式下同样可用，也不会产生任何 token 成本。
 * 只在「有把握」时推荐——找不到时间列就不编趋势问题，找不到外键就不编关联问题。
 */
export function suggestQuestions(schemas: DatabaseSchema[] | undefined, opts: SuggestOptions = {}): QuestionSuggestion[] {
  const limit = Math.max(1, Math.min(12, opts.limit ?? 6));
  const maxPerKind = Math.max(1, opts.maxPerKind ?? 2);
  const bundle = opts.bundle;
  const en = opts.locale === 'en';
  const L = (zh: string, english: string) => (en ? english : zh);
  const history = new Set((opts.history ?? []).map(lower));
  const candidates: Candidate[] = [];

  for (const schema of schemas ?? []) {
    const tables = applyTableVisibility(schema.tables ?? [], bundle).filter((t) => t.type === 'table' && (t.columns?.length ?? 0) > 0);
    for (const table of tables) {
      const columns = visibleColumns(table, bundle);
      if (!columns.length) continue;
      const fkColumns = foreignKeyColumnsOf(table);
      const tLabel = tableLabel(bundle, table);
      // 用户显式标注过、或最近查询里出现过的表，说明它在业务里更重要
      const boost = (history.has(lower(table.name)) ? 0.15 : 0) + (bundle?.tableMeta[lower(table.name)] ? 0.1 : 0);
      const push = (kind: SuggestionKind, prompt: string, reason: string, score: number, refTable?: string) => {
        candidates.push({ id: `${kind}:${schema.name}:${table.name}:${refTable ?? ''}:${prompt.length}`, kind, prompt, reason, table: table.name, database: schema.name, score: score + boost });
      };

      const time = columns.find(isTimeColumn);
      const measure = columns.find((c) => isMeasureColumn(c, fkColumns));
      const dimension = columns.find(isDimensionColumn);

      if (time) {
        push(
          'trend',
          measure
            ? L(`近 12 个月 ${tLabel} 的 ${columnLabel(bundle, table, measure)} 趋势`, `Trend of ${columnLabel(bundle, table, measure)} in ${tLabel} over the last 12 months`)
            : L(`近 12 个月 ${tLabel} 的记录数趋势`, `Record count trend for ${tLabel} over the last 12 months`),
          L(
            `${table.name} 有时间列 ${time.name}${measure ? `、数值列 ${measure.name}` : ''}`,
            `${table.name} has a time column (${time.name})${measure ? ` and a numeric column (${measure.name})` : ''}`,
          ),
          measure ? 0.9 : 0.75,
        );
      }
      if (dimension) {
        push(
          'group',
          measure
            ? L(`按 ${columnLabel(bundle, table, dimension)} 统计 ${tLabel} 的 ${columnLabel(bundle, table, measure)} 合计`, `Total ${columnLabel(bundle, table, measure)} in ${tLabel} by ${columnLabel(bundle, table, dimension)}`)
            : L(`按 ${columnLabel(bundle, table, dimension)} 统计 ${tLabel} 的记录数分布`, `Record count in ${tLabel} by ${columnLabel(bundle, table, dimension)}`),
          L(`${table.name}.${dimension.name} 适合做分组维度`, `${table.name}.${dimension.name} works well as a grouping dimension`),
          measure ? 0.85 : 0.7,
        );
        push('quality', L(`检查 ${tLabel} 的 ${columnLabel(bundle, table, dimension)} 空值、空串与重复情况`, `Check nulls, empty strings and duplicates in ${tLabel}.${columnLabel(bundle, table, dimension)}`), L(`${table.name}.${dimension.name} 的取值质量`, `Value quality of ${table.name}.${dimension.name}`), 0.55);
      }
      for (const fk of (table.foreignKeys ?? []).slice(0, 3)) {
        if (bundle && (isColumnDisabled(bundle, table.name, fk.columns[0] ?? '') || fk.columns.some((c) => isColumnDisabled(bundle, table.name, c)))) continue;
        const refLabel = bundle?.tableMeta[lower(fk.refTable)]?.alias?.trim() || fk.refTable;
        push('topn', L(`${refLabel} 中关联 ${tLabel} 数量最多的前 10 个`, `Top 10 ${refLabel} by number of related ${tLabel}`), L(`${table.name}.${fk.columns.join(',')} → ${fk.refTable} 的外键`, `Foreign key: ${table.name}.${fk.columns.join(',')} → ${fk.refTable}`), 0.8, fk.refTable);
        push('relation', L(`检查 ${tLabel} 与 ${refLabel} 的关联完整性（是否存在孤儿记录）`, `Check referential integrity between ${tLabel} and ${refLabel} for orphan records`), L(`外键 ${fk.name ?? fk.columns.join(',')}`, `Foreign key ${fk.name ?? fk.columns.join(',')}`), 0.6, fk.refTable);
      }
    }
  }

  // 真实问过的问题比结构推断更贴近意图：基础分 0.95，重复出现每次 +0.05，封顶 1.05。
  // 输入按新→旧，规范化后去重保留首次出现；与结构候选完全相同的 prompt 不再重复推荐。
  const structuralPrompts = new Set(candidates.map((c) => normalizeSuggestionPrompt(c.prompt)));
  const recentSeen = new Map<string, { prompt: string; count: number }>();
  for (const raw of opts.recentQuestions ?? []) {
    const prompt = raw.trim().replace(/\s+/g, ' ');
    if (prompt.length < 6 || prompt.length > 80) continue;
    const key = normalizeSuggestionPrompt(prompt);
    if (structuralPrompts.has(key)) continue;
    const found = recentSeen.get(key);
    if (found) found.count += 1;
    else recentSeen.set(key, { prompt, count: 1 });
  }
  for (const { prompt, count } of recentSeen.values()) {
    candidates.push({
      id: `recent::${normalizeSuggestionPrompt(prompt)}`,
      kind: 'recent',
      prompt,
      reason: L(`最近问过（${count} 次）`, `Asked recently (${count}×)`),
      table: '',
      score: Math.min(1.05, 0.95 + (count - 1) * 0.05),
    });
  }

  // 换一换：排除本视图已展示过的 prompt，让每次刷新都看到新内容；
  // 候选被排除光时回绕到完整集合——只要还有候选，刷新就不空手。
  const excluded = new Set((opts.exclude ?? []).map(normalizeSuggestionPrompt).filter(Boolean));
  let pool = candidates;
  if (excluded.size) {
    const remaining = candidates.filter((c) => !excluded.has(normalizeSuggestionPrompt(c.prompt)));
    if (remaining.length) pool = remaining;
  }
  if (!pool.length) return [];

  // 先按分数排序，再按种类轮转挑选，避免 6 条全是同一类问题
  pool.sort((a, b) => b.score - a.score || a.prompt.localeCompare(b.prompt));
  const perKind = new Map<SuggestionKind, number>();
  const byKind = new Map<SuggestionKind, Candidate[]>();
  for (const c of pool) {
    const used = perKind.get(c.kind) ?? 0;
    if (used >= maxPerKind) continue;
    perKind.set(c.kind, used + 1);
    byKind.set(c.kind, [...(byKind.get(c.kind) ?? []), c]);
  }
  const picked: Candidate[] = [];
  const seen = new Set<string>();
  let added = true;
  while (picked.length < limit && added) {
    added = false;
    for (const list of byKind.values()) {
      const next = list.shift();
      if (!next || seen.has(next.prompt)) continue;
      seen.add(next.prompt);
      picked.push(next);
      added = true;
      if (picked.length >= limit) break;
    }
  }
  return picked
    .sort((a, b) => b.score - a.score)
    .map(({ id, kind, prompt, reason, table, database }) => ({ id, kind, prompt, reason, table, database }));
}

/** 从 SQL 文本里粗提表名，用于把「最近查过的表」加权到推荐前列。 */
export function tablesFromSql(sql: string): string[] {
  if (!sql) return [];
  const out = new Set<string>();
  const re = /\b(?:from|join|update|into|table)\s+[`"[]?([A-Za-z_][A-Za-z0-9_$]*)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(sql)) !== null) out.add(match[1].toLowerCase());
  return [...out];
}

/** 执行层硬约束：SQL 引用了上下文里被禁用的表时返回该表名。 */
export function disabledTableInSql(sql: string, disabledTables: string[] | undefined): string | undefined {
  if (!sql || !disabledTables?.length) return undefined;
  const names = [...new Set(disabledTables.map((name) => name.trim()).filter(Boolean))];
  for (const name of names) {
    // 词边界匹配覆盖 `FROM a, b`、`db.table` 等 tablesFromSql 抓不全的写法；
    // 禁用是用户显式做的硬约束，宁可误伤也不要放过。
    const pattern = new RegExp(`(^|[^A-Za-z0-9_$])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_$]|$)`, 'i');
    if (pattern.test(sql)) return name.toLowerCase();
  }
  return undefined;
}

const KIND_LABEL: Record<SuggestionKind, string> = {
  trend: '趋势',
  group: '分组统计',
  topn: 'Top N',
  quality: '数据质量',
  relation: '关联完整性',
  recent: '问过',
  cap: '能力',
};

export function suggestionLabel(kind: SuggestionKind, locale: 'zh' | 'en' = 'zh'): string {
  if (locale === 'en') {
    const english: Record<SuggestionKind, string> = {
      trend: 'Trend',
      group: 'Group',
      topn: 'Top N',
      quality: 'Data quality',
      relation: 'Relations',
      recent: 'Asked',
      cap: 'Capability',
    };
    return english[kind];
  }
  return KIND_LABEL[kind];
}

/**
 * 追问建议：基于本轮真正调用过的工具与涉及的表生成，
 * 对所有 provider 都成立（不依赖模型输出特定标签），且零 token 成本。
 */
export function suggestFollowUps(input: {
  schemas: DatabaseSchema[] | undefined;
  tables: string[];
  usedTools: string[];
  bundle?: AgentContextBundle;
  limit?: number;
  locale?: 'zh' | 'en';
}): QuestionSuggestion[] {
  const wanted = new Set(input.tables.map(lower));
  if (!wanted.size || !input.schemas?.length) return [];
  const scoped: DatabaseSchema[] = input.schemas.map((s) => ({ ...s, tables: (s.tables ?? []).filter((t) => wanted.has(lower(t.name))) }));
  const base = suggestQuestions(scoped, { bundle: input.bundle, limit: Math.max(3, input.limit ?? 3), maxPerKind: 1, locale: input.locale });
  // 已经查过质量/审计的，就别再推荐同类问题
  const used = new Set(input.usedTools);
  const filtered = base.filter((s) => {
    if (s.kind === 'quality' && (used.has('check_data_quality') || used.has('audit_database'))) return false;
    if (s.kind === 'trend' && used.has('render_chart')) return false;
    return true;
  });
  return (filtered.length ? filtered : base).slice(0, input.limit ?? 3);
}
