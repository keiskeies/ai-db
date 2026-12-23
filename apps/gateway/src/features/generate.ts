import { randomUUID } from 'node:crypto';
import { buildInsert, buildSelectTable, quoteIdent, type ColumnInfo, type Engine, type ForeignKeyInfo, type TableInfo } from '@aidb/core';
import type { ConnectionManager } from '../manager';
import type { Store } from '../store';
import { DbError } from '../drivers';
import { throwIfAborted } from '../drivers/timeout';
import { sqlLiteral } from '../services';
import { connectionSchema, tableRef } from './common';

export interface GenerateOptions {
  connectionId: string;
  database?: string;
  table: string;
  rows?: number;
  dryRun?: boolean;
  executionId?: string;
  signal?: AbortSignal;
}

export interface GenerateResult {
  table: string;
  columns: string[];
  rowsPreview: unknown[][];
  sqlPreview: string;
  inserted: number;
  dryRun: boolean;
  /** 无法解析的外键引用等降级说明（F-CMP-4）：不再静默回退随机值。 */
  warnings?: string[];
}

const COUNTRIES = ['中国', '美国', '德国', '日本', '新加坡', '英国'];
const STATUSES = ['active', 'pending', 'completed', 'cancelled'];
const CATEGORIES = ['hardware', 'software', 'office', 'life'];
const FIRST_NAMES = ['Alex', 'Sam', 'Jordan', 'Taylor', 'Casey', 'Robin', 'Mia', 'Noah'];

/** 引用表采样行数：外键值域只取前 50 个组合，足以覆盖生成行数的随机引用。 */
const FK_SAMPLE_ROWS = 50;
/** 普通整数列的随机上限：沿用历史 1..1000 的取值习惯，再与类型上限取小。 */
const RANDOM_INT_CAP = 1000;
/** MySQL INT / PostgreSQL INT4 有符号上限；超出会触发 1264 / 22003。 */
const INT32_MAX = 2147483647;
/** MySQL INT UNSIGNED 上限。 */
const UINT32_MAX = 4294967295;

function textLimit(type: string): number | undefined {
  const match = type.match(/\((\d+)\)/);
  if (!match) return undefined;
  const max = Number(match[1]);
  return Number.isFinite(max) && max > 0 ? max : undefined;
}

function cappedText(value: string, type: string): string {
  const max = textLimit(type);
  return max === undefined ? value : value.slice(0, max);
}

/**
 * 整数列可安全生成的上界（F-CMP-10）：TINYINT 只有 127（UNSIGNED 255），
 * 继续按 1..1000 取值会在 MySQL 严格模式报 1264 / 被非严格模式截断。
 * 取值统一从 1 起，避开 0 常被当作“未设置”的哨兵语义；age/score/rating
 * 这类语义列再与合理的小值域取小。
 */
function integerLimit(column: ColumnInfo): number {
  const type = column.type.toLowerCase();
  const name = column.name.toLowerCase();
  const unsigned = /unsigned/.test(type);
  let limit = INT32_MAX;
  if (/tinyint|int1/.test(type)) limit = unsigned ? 255 : 127;
  else if (/smallint|int2/.test(type)) limit = unsigned ? 65535 : 32767;
  else if (/mediumint|int3/.test(type)) limit = unsigned ? 16777215 : 8388607;
  else if (/bigint|int8/.test(type)) limit = Number.MAX_SAFE_INTEGER;
  else if (unsigned) limit = UINT32_MAX;
  if (/age$/.test(name)) limit = Math.min(limit, 99);
  else if (/^score$|^rating$/.test(name)) limit = Math.min(limit, 100);
  return Math.max(1, limit);
}

function mockValue(column: ColumnInfo, index: number, engine: Engine): unknown {
  const name = column.name.toLowerCase();
  const type = column.type.toLowerCase();
  const intValue = () => 1 + Math.floor(Math.random() * Math.min(RANDOM_INT_CAP, integerLimit(column)));
  if (/bool|bit/.test(type)) return engine === 'postgresql' || engine === 'cockroachdb' ? index % 2 === 0 : index % 2 === 0 ? 1 : 0;
  if (/timestamp|datetime|date/.test(type) || /_at$|date|time/.test(name)) {
    return new Date(Date.now() - Math.floor(Math.random() * 30) * 86400000).toISOString().replace('T', ' ').slice(0, 19);
  }
  if (/uuid/.test(type) || name === 'uuid') return randomUUID();
  if (/decimal|numeric|real|double|float|money/.test(type) || /amount|price|total|balance|cost/.test(name)) {
    return Number((10 + Math.random() * 990).toFixed(2));
  }
  if (/int|serial/.test(type) || /count|qty|quantity|stock|age|score|rating/.test(name)) return intValue();
  if (/json/.test(type)) return JSON.stringify({ source: 'generator', index });
  if (name === 'email' || name === 'mail') return `demo${index}@example.com`;
  if (name === 'phone' || name === 'mobile') return `138${String(10000000 + index).slice(-8)}`;
  if (name === 'name' || name === 'username' || name === 'user_name') return `${FIRST_NAMES[index % FIRST_NAMES.length]} ${index}`;
  if (name === 'title' || name === 'subject') return cappedText(`示例标题 ${index}`, column.type);
  if (name === 'status' || name === 'state') return STATUSES[index % STATUSES.length];
  if (name === 'country') return COUNTRIES[index % COUNTRIES.length];
  if (name === 'category' || name === 'type') return CATEGORIES[index % CATEGORIES.length];
  if (name === 'city') return ['上海', '北京', '深圳', '杭州'][index % 4];
  if (name === 'address') return `${index} 号示例路`;
  if (name === 'url' || name === 'website') return `https://example.com/item/${index}`;
  if (name === 'ip') return `10.0.${index % 255}.${(index * 7) % 255}`;
  if (name === 'description' || name === 'content' || name === 'note' || name === 'remark') {
    return cappedText(`自动生成的示例内容 #${index}`, column.type);
  }
  return cappedText(`demo_${index}`, column.type);
}

function fkLabel(fk: ForeignKeyInfo): string {
  const scope = fk.refSchema ? `${fk.refSchema}.` : '';
  return `${fk.name ? `「${fk.name}」` : ''}(${fk.columns.join(', ')}) → ${scope}${fk.refTable}(${fk.refColumns.join(', ')})`;
}

/** 唯一约束涉及的列（小写）：单列唯一索引、联合唯一索引，以及非自增主键。 */
function uniqueColumnGroups(table: TableInfo, columns: ColumnInfo[]): string[][] {
  const present = new Set(columns.map((column) => column.name.toLowerCase()));
  const groups: string[][] = [];
  const seen = new Set<string>();
  const add = (raw: string[]) => {
    const cols = [...new Set(raw.map((name) => name.toLowerCase()))];
    if (!cols.length || cols.some((name) => !present.has(name))) return;
    const key = [...cols].sort().join('\u0000');
    if (seen.has(key)) return;
    seen.add(key);
    groups.push(cols);
  };
  for (const index of table.indexes ?? []) if (index.unique) add((index.columns ?? []).map(String));
  add(columns.filter((column) => column.primaryKey).map((column) => column.name));
  return groups;
}

function hasDuplicateTuple(rows: unknown[][], positions: number[]): boolean {
  const seen = new Set<string>();
  for (const row of rows) {
    const key = JSON.stringify(positions.map((position) => row[position] ?? null));
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/**
 * 把某个唯一列的取值改成与行号绑定的确定值（F-CMP-5）：小值域的
 * status/country 等列按 index%4 取模必然撞唯一索引，这里按整数序号 /
 * 行号后缀 / 秒级时间戳重排，且遵守列类型长度与整数范围。
 */
function rewriteUniqueColumn(rows: unknown[][], column: ColumnInfo, position: number, engine: Engine): boolean {
  const type = column.type.toLowerCase();
  const name = column.name.toLowerCase();
  if (rows.length <= 1) return true;
  if (/bool|bit/.test(type)) {
    if (rows.length > 2) return false;
    for (let r = 0; r < rows.length; r++) {
      rows[r][position] = engine === 'postgresql' || engine === 'cockroachdb' ? r % 2 === 0 : r % 2;
    }
    return true;
  }
  if (/int|serial/.test(type) || /count|qty|quantity|stock|age|score|rating/.test(name)) {
    const limit = integerLimit(column);
    if (rows.length > limit) return false;
    for (let r = 0; r < rows.length; r++) rows[r][position] = r + 1;
    return true;
  }
  if (/timestamp|datetime|date/.test(type) || /_at$|date|time/.test(name)) {
    for (let r = 0; r < rows.length; r++) {
      rows[r][position] = new Date(Date.now() - r * 60000).toISOString().replace('T', ' ').slice(0, 19);
    }
    return true;
  }
  const max = textLimit(column.type);
  for (let r = 0; r < rows.length; r++) {
    const raw = rows[r][position];
    let next = `${raw === null || raw === undefined ? '' : String(raw)}_${r + 1}`;
    if (max !== undefined) next = next.slice(0, max);
    rows[r][position] = next;
  }
  return true;
}

/** 生成后校验所有唯一约束：能按行号重排的自动去重，仍冲突则报错而不是让整批写入失败。 */
function enforceUniqueColumns(rows: unknown[][], columns: ColumnInfo[], groups: string[][], fkColumns: Set<string>, engine: Engine): void {
  if (!groups.length) return;
  const byName = new Map(columns.map((column, index) => [column.name.toLowerCase(), { column, index }]));
  for (const group of groups) {
    const entries = group.map((name) => byName.get(name)).filter((entry): entry is { column: ColumnInfo; index: number } => Boolean(entry));
    if (entries.length !== group.length) continue;
    const positions = entries.map((entry) => entry.index);
    if (!hasDuplicateTuple(rows, positions)) continue;
    // 外键列的值来自引用表，改了就破坏引用完整性；只尝试其它列。
    for (const entry of entries) {
      if (fkColumns.has(entry.column.name.toLowerCase())) continue;
      if (!rewriteUniqueColumn(rows, entry.column, entry.index, engine)) continue;
      if (!hasDuplicateTuple(rows, positions)) break;
    }
    if (hasDuplicateTuple(rows, positions)) {
      const names = entries.map((entry) => entry.column.name).join(', ');
      throw new DbError(`表中的唯一列（${names}）无法自动生成不重复的值，请减少生成行数或手工填写`, {
        code: 'GENERATE_UNIQUE_CONFLICT',
        status: 400,
      });
    }
  }
}

interface FkSource {
  columns: string[];
  tuples: unknown[][];
}

export async function generateData(store: Store, manager: ConnectionManager, opts: GenerateOptions): Promise<GenerateResult> {
  throwIfAborted(opts.signal);
  const conn = store.getConnection(opts.connectionId);
  if (!conn) throw new DbError('连接不存在', { code: 'CONNECTION_NOT_FOUND', status: 404 });
  if (conn.readonly && !opts.dryRun) throw new DbError('只读连接禁止写入', { code: 'READONLY', status: 403 });
  const { table } = await manager.findTable(opts.connectionId, opts.database, opts.table);
  throwIfAborted(opts.signal);
  const rowCount = Math.min(5000, Math.max(1, opts.rows ?? 10));
  // F-CMP-5：生成列（virtual/stored）由数据库计算，写进 INSERT 会报 3105/1364 等错误。
  const columns = (table.columns ?? []).filter((column) => !column.autoIncrement && !column.generated);
  if (!columns.length) throw new Error('没有可填充的列');
  const warnings: string[] = [];
  const execution = { signal: opts.signal, executionId: opts.executionId };
  let schemaGroups: Promise<Awaited<ReturnType<ConnectionManager['schema']>>> | undefined;
  const loadSchemas = () => (schemaGroups ??= manager.schema(opts.connectionId, opts.database, false, undefined, execution));

  // F-CMP-4：按完整外键列组合取引用值，尊重 refSchema，并在无法解析时回报 warning。
  const fkSources: FkSource[] = [];
  const fkColumns = new Set<string>();
  for (const fk of table.foreignKeys ?? []) {
    throwIfAborted(opts.signal);
    const label = fkLabel(fk);
    if (!fk.columns?.length || !fk.refColumns?.length || fk.columns.length !== fk.refColumns.length) {
      warnings.push(`外键 ${label} 的列数与引用列不一致，已跳过引用值`);
      continue;
    }
    try {
      let refTable: TableInfo | undefined;
      let refSchema: string | undefined;
      if (fk.refSchema) {
        const groups = await loadSchemas();
        throwIfAborted(opts.signal);
        const group = groups.find((item) => item.name.toLowerCase() === fk.refSchema!.toLowerCase());
        const found = group?.tables.find((item) => item.name.toLowerCase() === fk.refTable.toLowerCase());
        if (!group || !found) {
          warnings.push(`外键 ${label} 引用的表不存在，已跳过引用值`);
          continue;
        }
        refTable = { ...found, schema: found.schema ?? group.name };
        refSchema = connectionSchema(conn, refTable);
      } else {
        const ref = await manager.findTable(opts.connectionId, opts.database, fk.refTable);
        throwIfAborted(opts.signal);
        refTable = ref.table;
        refSchema = connectionSchema(conn, refTable);
      }
      const sql = buildSelectTable(conn.engine, refTable.name, {
        columns: fk.refColumns,
        schema: refSchema,
        limit: FK_SAMPLE_ROWS,
      });
      const batch = await manager.query(opts.connectionId, sql, {
        database: opts.database,
        maxRows: FK_SAMPLE_ROWS,
        allowMulti: false,
        autoLimit: false,
        actor: 'user',
        executionId: opts.executionId,
        signal: opts.signal,
      });
      throwIfAborted(opts.signal);
      const tuples = (batch.sets[0]?.rows ?? [])
        .map((row) => fk.refColumns.map((_, i) => row[i]))
        .filter((tuple) => tuple.every((value) => value !== null && value !== undefined));
      if (!tuples.length) {
        warnings.push(`外键 ${label} 引用的表没有可用数据，已跳过引用值`);
        continue;
      }
      const childColumns = fk.columns.map((name) => name.toLowerCase());
      if (childColumns.some((name) => fkColumns.has(name))) {
        warnings.push(`外键 ${label} 与其它外键重复占用同一列，已跳过引用值`);
        continue;
      }
      fkSources.push({ columns: childColumns, tuples });
      for (const name of childColumns) fkColumns.add(name);
    } catch (err) {
      if ((err as { code?: string })?.code === 'ABORTED') throw err;
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(`外键 ${label} 的引用数据读取失败，已跳过引用值：${message}`);
    }
  }

  const rows: unknown[][] = [];
  for (let index = 1; index <= rowCount; index++) {
    throwIfAborted(opts.signal);
    const assignments = new Map<string, unknown>();
    for (const source of fkSources) {
      const tuple = source.tuples[Math.floor(Math.random() * source.tuples.length)];
      source.columns.forEach((name, i) => assignments.set(name, tuple[i]));
    }
    rows.push(
      columns.map((column) => {
        const key = column.name.toLowerCase();
        if (assignments.has(key)) return assignments.get(key);
        return mockValue(column, index, conn.engine);
      }),
    );
  }
  enforceUniqueColumns(rows, columns, uniqueColumnGroups(table, columns), fkColumns, conn.engine);
  const columnNames = columns.map((column) => column.name);
  const previewRows = rows.slice(0, 5);
  const target = tableRef(conn, table);
  const previewSql =
    `INSERT INTO ${target} (${columnNames.map((column) => quoteIdent(column, conn.engine)).join(', ')}) VALUES ` +
    previewRows
      .map((row) => `(${row.map((value) => sqlLiteral(value, conn.engine)).join(', ')})`)
      .join(', ') +
    ';';
  if (opts.dryRun) {
    return { table: table.name, columns: columnNames, rowsPreview: previewRows, sqlPreview: previewSql, inserted: 0, dryRun: true, warnings };
  }

  let inserted = 0;
  for (let offset = 0; offset < rows.length; offset += 200) {
    throwIfAborted(opts.signal);
    const chunk = rows.slice(offset, offset + 200);
    const params = chunk.flat();
    const sql = buildInsert(conn.engine, table.name, columnNames, chunk.length, connectionSchema(conn, table));
    await manager.runParams(opts.connectionId, sql, params, {
      database: opts.database,
      actor: 'user',
      executionId: opts.executionId,
      signal: opts.signal,
    });
    throwIfAborted(opts.signal);
    inserted += chunk.length;
  }
  return { table: table.name, columns: columnNames, rowsPreview: previewRows, sqlPreview: previewSql, inserted, dryRun: false, warnings };
}
