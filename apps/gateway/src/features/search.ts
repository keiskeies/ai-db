import type { ConnectionConfig, Engine, TableInfo } from '@aidb/core';
import { buildSelectTable, dialectOf, isColumnDisabled, isTableDisabled, quoteLiteral } from '@aidb/core';
import type { ConnectionManager } from '../manager';
import type { Store } from '../store';
import { throwIfAborted } from '../drivers/timeout';
import { connectionSchema, q, textColumn } from './common';

export interface ObjectMatch {
  kind: 'table' | 'view' | 'column';
  table: string;
  column?: string;
  detail?: string;
}

export interface DataMatch {
  table: string;
  columns: string[];
  rows: unknown[][];
}

/** 单张表的数据搜索失败（权限、方言、超时等），不再被空 catch 吞掉。 */
export interface SearchFailure {
  table: string;
  message: string;
}

export interface SearchResult {
  query: string;
  scope: 'objects' | 'data' | 'all';
  objects: ObjectMatch[];
  data: DataMatch[];
  scannedTables: number;
  /** 汇总标记：对象截断、有表未扫描、有表失败或预算耗尽时为 true。 */
  truncated: boolean;
  /** 数据库里可以进入数据搜索的基表总数（视图、无文本列、业务上下文禁用的不计）。 */
  candidateTables: number;
  /** 达到 25 张表上限或时间预算而没扫描的候选表数量。 */
  skippedTables: number;
  failedTables: SearchFailure[];
  objectsTruncated: boolean;
  budgetExhausted: boolean;
  /** 命中行数触达单表 5 行上限的表名：这些表可能还有更多命中，结果按 LIMIT 截断。 */
  rowLimitTables: string[];
  /** 可搜索文本列超过 6 列、只用前 6 列搜索的表名：这些表可能漏掉其余文本列的命中。 */
  columnLimitTables: string[];
}

export interface SearchOptions {
  signal?: AbortSignal;
  executionId?: string;
  /** 整次搜索的总时间预算（毫秒，含 schema 读取阶段）；不传用 SEARCH_TIME_BUDGET_MS。 */
  timeoutMs?: number;
}

export const SEARCH_TIME_BUDGET_MS = 25_000;
export const SEARCH_TABLE_TIMEOUT_MS = 15_000;
export const SEARCH_MAX_TABLES = 25;
export const SEARCH_MAX_OBJECTS = 200;
export const SEARCH_MAX_TEXT_COLUMNS = 6;
export const SEARCH_ROWS_PER_TABLE = 5;

/** 把 LIKE 元字符转义为 ESCAPE '!' 形式；调用方必须同时在 SQL 里追加 ESCAPE '!'。 */
export function escapeLikeLiteral(value: string): string {
  return value.replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_');
}

/**
 * ClickHouse / TDengine 的 LIKE 默认只用反斜杠转义（且不保证有 ESCAPE 子句）：
 * 模式值里用反斜杠转义 \ % _，再按这两种引擎的字符串字面量规则把反斜杠和单引号各自再写一遍。
 */
export function escapeLikeBackslash(value: string): string {
  const pattern = value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
  return pattern.replace(/\\/g, '\\\\').replace(/'/g, "''");
}

/**
 * 生成单列的 LIKE 条件。标准 SQL 方言（SQLite/MySQL/PostgreSQL/SQL Server/Oracle/DM/InfluxDB）
 * 用 ESCAPE '!'；ClickHouse 与 TDengine 仍用反斜杠转义、不追加 ESCAPE 子句，避免旧版本语法报错。
 */
export function likeCondition(columnSql: string, needle: string, engine: Engine): string {
  const dialect = dialectOf(engine);
  if (dialect === 'clickhouse' || dialect === 'tdengine') {
    return `${columnSql} LIKE '%${escapeLikeBackslash(needle)}%'`;
  }
  const pattern = `%${escapeLikeLiteral(needle)}%`;
  return `${columnSql} LIKE ${quoteLiteral(pattern, engine)} ESCAPE '!'`;
}

export async function searchDatabase(
  store: Store,
  manager: ConnectionManager,
  connectionId: string,
  database: string | undefined,
  query: string,
  scope: 'objects' | 'data' | 'all' = 'all',
  options: SearchOptions = {},
): Promise<SearchResult> {
  throwIfAborted(options.signal);
  const conn = store.getConnection(connectionId);
  if (!conn) throw new Error('连接不存在');
  const needle = query.trim();
  if (!needle) throw new Error('请输入搜索内容');
  // 预算从入口开始计：schema 读取同样吃这份 25 秒总预算，不能等读完结构才起表。
  const budgetMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : SEARCH_TIME_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const schemas = await manager.schema(connectionId, database, false, undefined, {
    signal: options.signal,
    executionId: options.executionId,
    timeoutMs: Math.max(1, deadline - Date.now()),
  });
  const tables = schemas.flatMap((schema) => schema.tables);
  // 业务上下文：禁用表/列不参与对象命中，也不得进入数据搜索的 LIKE 条件。
  // database 为空时 store.agentContextBundle 返回空 bundle（既有语义：无法判断该套用哪个库）。
  const bundle = store.agentContextBundle(connectionId, database);
  const lower = needle.toLowerCase();
  const objects: ObjectMatch[] = [];

  if (scope !== 'data') {
    for (const table of tables) {
      if (isTableDisabled(bundle, table.name)) continue;
      if (table.name.toLowerCase().includes(lower) || (table.comment ?? '').toLowerCase().includes(lower)) {
        objects.push({ kind: table.type === 'view' ? 'view' : 'table', table: table.name, detail: table.comment });
      }
      for (const column of table.columns ?? []) {
        if (isColumnDisabled(bundle, table.name, column.name)) continue;
        if (column.name.toLowerCase().includes(lower) || (column.comment ?? '').toLowerCase().includes(lower)) {
          objects.push({ kind: 'column', table: table.name, column: column.name, detail: column.type });
        }
      }
    }
  }

  const eligibleTables = tables.filter((table) =>
    table.type === 'table'
    && !isTableDisabled(bundle, table.name)
    && (table.columns ?? []).some((column) => textColumn(column.type) && !isColumnDisabled(bundle, table.name, column.name)),
  ).length;
  const candidateTables = scope === 'objects' ? 0 : eligibleTables;

  const data: DataMatch[] = [];
  const failedTables: SearchFailure[] = [];
  const rowLimitTables: string[] = [];
  const columnLimitTables: string[] = [];
  let scanned = 0;
  let budgetExhausted = false;
  if (scope !== 'objects') {
    for (const table of tables) {
      throwIfAborted(options.signal);
      if (table.type !== 'table') continue;
      if (isTableDisabled(bundle, table.name)) continue;
      if (scanned >= SEARCH_MAX_TABLES) break;
      const eligibleColumns = (table.columns ?? [])
        .filter((column) => textColumn(column.type) && !isColumnDisabled(bundle, table.name, column.name));
      const columns = eligibleColumns.slice(0, SEARCH_MAX_TEXT_COLUMNS);
      if (!columns.length) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        budgetExhausted = true;
        break;
      }
      scanned++;
      if (eligibleColumns.length > SEARCH_MAX_TEXT_COLUMNS) columnLimitTables.push(table.name);
      try {
        const where = columns
          .map((column) => likeCondition(q(conn, column.name), needle, conn.engine))
          .join(' OR ');
        const sql = buildSelectTable(conn.engine, table.name, { schema: connectionSchema(conn, table), where, limit: SEARCH_ROWS_PER_TABLE });
        const batch = await manager.query(connectionId, sql, {
          database,
          maxRows: SEARCH_ROWS_PER_TABLE,
          allowMulti: false,
          autoLimit: false,
          actor: 'user',
          timeoutMs: Math.min(SEARCH_TABLE_TIMEOUT_MS, remaining),
          signal: options.signal,
          executionId: options.executionId,
        });
        const set = batch.sets[0];
        if (set?.rows.length) {
          data.push({ table: table.name, columns: set.columns.map((column) => column.name), rows: set.rows });
          // 返回行数触达 LIMIT：数据库里可能还有第 6 行以后的命中，必须如实告知截断。
          if (set.rows.length >= SEARCH_ROWS_PER_TABLE) rowLimitTables.push(table.name);
        }
      } catch (err: any) {
        // 用户取消 / 请求关闭必须向上抛，不能被当作单表失败继续扫描。
        if (options.signal?.aborted || err?.code === 'ABORTED') throw err;
        const message = String(err?.message ?? err).slice(0, 200);
        failedTables.push({ table: table.name, message });
        console.warn(`[toolbox-search] 表 ${table.name} 搜索失败：${message}`);
      }
    }
    // 表查询把剩余预算耗尽时循环会自然结束，不能等到“下一轮开头”才置位；
    // 但只有仍有候选表没扫时才说明结果可能不完整：候选表已全部扫完只是收尾超时，不能误报预算耗尽。
    if (!budgetExhausted && scanned < candidateTables && Date.now() >= deadline) budgetExhausted = true;
  }

  const objectsTruncated = objects.length > SEARCH_MAX_OBJECTS;
  const skippedTables = Math.max(0, candidateTables - scanned);
  return {
    query: needle,
    scope,
    objects: objects.slice(0, SEARCH_MAX_OBJECTS),
    data,
    scannedTables: scanned,
    truncated: objectsTruncated || skippedTables > 0 || failedTables.length > 0 || budgetExhausted
      || rowLimitTables.length > 0 || columnLimitTables.length > 0,
    candidateTables,
    skippedTables,
    failedTables,
    objectsTruncated,
    budgetExhausted,
    rowLimitTables,
    columnLimitTables,
  };
}

export async function previewTable(manager: ConnectionManager, conn: ConnectionConfig, table: TableInfo, database: string | undefined) {
  const sql = buildSelectTable(conn.engine, table.name, { schema: connectionSchema(conn, table), limit: 5 });
  const batch = await manager.query(conn.id, sql, { database, maxRows: 5, allowMulti: false, autoLimit: false, actor: 'user' });
  return batch.sets[0];
}
