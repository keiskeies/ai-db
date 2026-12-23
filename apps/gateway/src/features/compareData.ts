import { dialectOf, engineUsesSchema, quoteIdent, quoteQualified, type ConnectionConfig, type TableInfo } from '@aidb/core';
import type { ConnectionManager } from '../manager';
import type { Store } from '../store';
import { sqlLiteral } from '../exportFormat';
import { supportsTransaction } from '../drivers/types';
import { throwIfAborted } from '../drivers/timeout';

export interface DataCompareRow {
  table: string;
  /** 所属 schema：仅当引擎区分 schema 且确实归属某 schema 时出现（F-CMP-9 schema-qualified 对比）。 */
  schema?: string;
  sourceRows: number;
  targetRows: number | null;
  status: 'same' | 'different' | 'missing' | 'error';
  error?: string;
}

export interface DataCompareResult {
  source: string;
  target: string;
  rows: DataCompareRow[];
  same: number;
  different: number;
  missing: number;
}

const PAGE_ROWS = 1000;
const KEY_CHUNK_ROWS = 100;

function tableRef(conn: ConnectionConfig, table: TableInfo): string {
  return quoteQualified([engineUsesSchema(conn.engine) ? table.schema : undefined, table.name], conn.engine);
}

function pageSql(conn: ConnectionConfig, table: TableInfo, primary: NonNullable<TableInfo['columns']>, offset: number): string {
  const order = primary.map((column) => quoteIdent(column.name, conn.engine)).join(', ');
  const dialect = dialectOf(conn.engine);
  if (dialect === 'mssql') return `SELECT * FROM ${tableRef(conn, table)} ORDER BY ${order} OFFSET ${offset} ROWS FETCH NEXT ${PAGE_ROWS} ROWS ONLY`;
  if (dialect === 'oracle' || dialect === 'dm') return `SELECT * FROM ${tableRef(conn, table)} ORDER BY ${order} OFFSET ${offset} ROWS FETCH NEXT ${PAGE_ROWS} ROWS ONLY`;
  return `SELECT * FROM ${tableRef(conn, table)} ORDER BY ${order} LIMIT ${PAGE_ROWS} OFFSET ${offset}`;
}

function snapshotSql(engine: ConnectionConfig['engine']): string | undefined {
  const dialect = dialectOf(engine);
  if (dialect === 'postgres') return 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY';
  if (dialect === 'mssql') return 'SET TRANSACTION ISOLATION LEVEL SNAPSHOT';
  if (dialect === 'oracle' || dialect === 'dm') return 'SET TRANSACTION READ ONLY';
  return undefined;
}

function numericColumnType(type: string | undefined): boolean {
  return /^(?:u?int(?:eger)?|bigint|smallint|mediumint|tinyint|serial|bigserial|numeric|decimal|dec|real|float|double|money|number|binary_float|binary_double)\b/i.test(type?.trim() ?? '');
}

const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * 把数值列的值规范成精确十进制（digits × 10^exponent）的字符串形式，用于跨驱动比较。
 *
 * 不能用 Number()：PG 的 int8/numeric 与 Oracle 的 NUMBER 常以字符串返回，
 * 超过 2^53 的整数或高精度 NUMERIC 会被舍入成同一个 double，导致不同的行被判为相等（F-CMP-3）。
 * 这里只做字符串层面的规范化：去前导零/小数点后尾零，指数平移后比较有效数字与十进制指数。
 * 非数值返回 undefined（调用方回退到原有严格类型比较）。
 */
function canonicalDecimal(value: unknown): string | undefined {
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    text = String(value);
  } else if (typeof value === 'string') {
    text = value.trim();
  } else {
    return undefined;
  }
  if (!text || !DECIMAL_PATTERN.test(text)) return undefined;
  let body = text;
  let negative = false;
  if (body[0] === '+' || body[0] === '-') {
    negative = body[0] === '-';
    body = body.slice(1);
  }
  let exponent = 0;
  const expIndex = body.search(/[eE]/);
  if (expIndex >= 0) {
    exponent = Number(body.slice(expIndex + 1));
    body = body.slice(0, expIndex);
    if (!Number.isFinite(exponent)) return undefined;
  }
  const dot = body.indexOf('.');
  let digits = body;
  if (dot >= 0) {
    exponent -= body.length - dot - 1;
    digits = body.slice(0, dot) + body.slice(dot + 1);
  }
  digits = digits.replace(/^0+/, '');
  if (!digits) return '0';
  const trimmed = digits.replace(/0+$/, '');
  exponent += digits.length - trimmed.length;
  // 统一成「有效数字e十进制指数」，1.50 与 1.5、1000 与 1e3 都归一为同一写法。
  return `${negative ? '-' : ''}${trimmed}e${exponent}`;
}

function valuesEqual(left: unknown, right: unknown, leftType?: string, rightType?: string): boolean {
  if (left === null || right === null) return left === null && right === null;
  if (left === undefined || right === undefined) return left === undefined && right === undefined;

  // 仅当两侧列都声明为数值列时，兼容 PG/Oracle 返回数值字符串而另一侧返回 number 的驱动差异。
  // TEXT/VARCHAR 的 '1' 与数值 1、BOOLEAN 的 true 与数值 1 仍必须视为不同。
  if (numericColumnType(leftType) && numericColumnType(rightType)) {
    const a = canonicalDecimal(left);
    const b = canonicalDecimal(right);
    if (a !== undefined && b !== undefined) return a === b;
  }

  if (typeof left !== typeof right) return false;
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  if (left instanceof Uint8Array && right instanceof Uint8Array) return Buffer.from(left).equals(Buffer.from(right));
  if (typeof left === 'object' && typeof right === 'object') return JSON.stringify(left) === JSON.stringify(right);
  return left === right;
}

interface CompareExecution {
  signal?: AbortSignal;
  timeoutMs?: number;
  executionId?: string;
}

async function compareTables(
  manager: ConnectionManager,
  sourceId: string,
  sourceDatabase: string | undefined,
  source: ConnectionConfig,
  sourceTable: TableInfo,
  targetId: string,
  targetDatabase: string | undefined,
  target: ConnectionConfig,
  targetTable: TableInfo,
  execution: CompareExecution = {},
): Promise<{ sourceRows: number; targetRows: number; equal: boolean; error?: string }> {
  throwIfAborted(execution.signal);
  const sourcePrimary = (sourceTable.columns ?? []).filter((column) => column.primaryKey);
  const targetPrimary = (targetTable.columns ?? []).filter((column) => column.primaryKey);
  if (!sourcePrimary.length || !targetPrimary.length) return { sourceRows: 0, targetRows: 0, equal: false, error: '无主键表无法证明数据一致，请使用对账功能' };

  const sourceColumns = sourceTable.columns ?? [];
  const targetColumns = targetTable.columns ?? [];
  const targetIndex = new Map(targetColumns.map((column, index) => [column.name.toLowerCase(), index]));
  if (sourceColumns.length !== targetColumns.length || sourceColumns.some((column) => !targetIndex.has(column.name.toLowerCase()))) {
    return { sourceRows: 0, targetRows: 0, equal: false, error: '两侧列集合不同' };
  }
  const alignedTargetColumns = sourceColumns.map((column) => targetColumns[targetIndex.get(column.name.toLowerCase())!]);
  const targetNames = alignedTargetColumns.map((column) => column.name);
  if (sourcePrimary.some((column) => !targetIndex.has(column.name.toLowerCase()))) {
    return { sourceRows: 0, targetRows: 0, equal: false, error: '目标表缺少同名的源主键列' };
  }
  const targetKeyNames = sourcePrimary.map((column) => targetColumns[targetIndex.get(column.name.toLowerCase())!].name);
  const [sourceDriver, targetDriver] = await Promise.all([manager.rawDriver(sourceId), manager.rawDriver(targetId)]);
  if (!supportsTransaction(sourceDriver) || !supportsTransaction(targetDriver)) {
    return { sourceRows: 0, targetRows: 0, equal: false, error: '当前驱动不支持一致快照，无法可靠比较' };
  }

  const sourceTx = `compare-source-${crypto.randomUUID()}`;
  const sharedSnapshot = sourceId === targetId && source.engine === 'sqlite';
  const targetTx = sharedSnapshot ? sourceTx : `compare-target-${crypto.randomUUID()}`;
  try {
    await manager.beginTransaction(sourceTx, sourceId, { database: sourceDatabase, actor: 'user', ...execution, atomicWrite: true });
    if (!sharedSnapshot) await manager.beginTransaction(targetTx, targetId, { database: targetDatabase, actor: 'user', ...execution, atomicWrite: true });
    const sourceSnapshotSql = snapshotSql(source.engine);
    const targetSnapshotSql = snapshotSql(target.engine);
    await Promise.all([
      ...(sourceSnapshotSql ? [manager.query(sourceId, sourceSnapshotSql, { database: sourceDatabase, allowMulti: false, autoLimit: false, sessionId: sourceTx, actor: 'user', ...execution })] : []),
      ...(!sharedSnapshot && targetSnapshotSql ? [manager.query(targetId, targetSnapshotSql, { database: targetDatabase, allowMulti: false, autoLimit: false, sessionId: targetTx, actor: 'user', ...execution })] : []),
    ]);
    const query = async (sessionId: string, connectionId: string, database: string | undefined, sql: string, maxRows: number) => {
      const result = await manager.query(connectionId, sql, { database, maxRows, allowMulti: false, autoLimit: false, sessionId, actor: 'user', ...execution });
      const set = result.sets[0];
      if (!set || set.truncated) throw new Error('比较查询未返回完整结果');
      return set.rows;
    };
    if (dialectOf(source.engine) === 'mysql') {
      const isolation = await query(sourceTx, sourceId, sourceDatabase, 'SELECT @@transaction_isolation', 1);
      if (!String(isolation[0]?.[0] ?? '').toUpperCase().includes('REPEATABLE-READ')) throw new Error('MySQL 未启用 REPEATABLE READ，无法建立可靠比较快照');
    }
    if (!sharedSnapshot && dialectOf(target.engine) === 'mysql') {
      const isolation = await query(targetTx, targetId, targetDatabase, 'SELECT @@transaction_isolation', 1);
      if (!String(isolation[0]?.[0] ?? '').toUpperCase().includes('REPEATABLE-READ')) throw new Error('MySQL 未启用 REPEATABLE READ，无法建立可靠比较快照');
    }
    const [sourceCountRows, targetCountRows] = await Promise.all([
      query(sourceTx, sourceId, sourceDatabase, `SELECT COUNT(*) FROM ${tableRef(source, sourceTable)}`, 1),
      query(targetTx, targetId, targetDatabase, `SELECT COUNT(*) FROM ${tableRef(target, targetTable)}`, 1),
    ]);
    const sourceRows = Number(sourceCountRows[0]?.[0] ?? 0);
    const targetRows = Number(targetCountRows[0]?.[0] ?? 0);
    let equal = sourceRows === targetRows;
    let matched = 0;
    const targetSelect = targetNames.map((name) => quoteIdent(name, target.engine)).join(', ');
    const sourceKeyIndexes = sourcePrimary.map((column) => sourceColumns.findIndex((item) => item.name === column.name));
    if (sourceKeyIndexes.some((index) => index < 0)) throw new Error('源表主键列元数据不完整');

    for (let offset = 0; offset < sourceRows; offset += PAGE_ROWS) {
      throwIfAborted(execution.signal);
      const batch = await query(sourceTx, sourceId, sourceDatabase, pageSql(source, sourceTable, sourcePrimary, offset), PAGE_ROWS);
      if (!batch.length && offset < sourceRows) throw new Error('源表在一致快照中发生变化');
      for (let start = 0; start < batch.length; start += KEY_CHUNK_ROWS) {
        throwIfAborted(execution.signal);
        const chunk = batch.slice(start, start + KEY_CHUNK_ROWS);
        const conditions = chunk.map((row) => `(${sourcePrimary.map((_, index) => `${quoteIdent(targetKeyNames[index], target.engine)} = ${sqlLiteral(row[sourceKeyIndexes[index]], target.engine)}`).join(' AND ')})`);
        const rows = await query(
          targetTx,
          targetId,
          targetDatabase,
          `SELECT ${targetSelect} FROM ${tableRef(target, targetTable)} WHERE ${conditions.join(' OR ')}`,
          KEY_CHUNK_ROWS * 2 + 1,
        );
        for (const row of chunk) {
          const other = rows.find((candidate) => sourceKeyIndexes.every((index, keyIndex) => valuesEqual(row[index], candidate[sourceKeyIndexes[keyIndex]], sourceColumns[index].type, alignedTargetColumns[index].type)));
          if (!other) {
            equal = false;
            continue;
          }
          matched++;
          if (sourceColumns.some((_, index) => !valuesEqual(row[index], other[index], sourceColumns[index].type, alignedTargetColumns[index].type))) equal = false;
        }
      }
    }
    return { sourceRows, targetRows, equal: equal && matched === sourceRows };
  } finally {
    const sessions = sharedSnapshot ? [sourceTx] : [sourceTx, targetTx];
    await Promise.allSettled(sessions.map((sessionId) => manager.rollbackTransaction(sessionId)));
  }
}

interface CompareTableEntry {
  table: TableInfo;
  /** 只有区分 schema 的引擎才带 schema（SQLite 的 'main' 只是分组名，不能视为用户 schema）。 */
  schema?: string;
}

function compareTableEntries(schemas: { name: string; tables: TableInfo[] }[], engine: ConnectionConfig['engine']): CompareTableEntry[] {
  const usesSchema = engineUsesSchema(engine);
  const entries: CompareTableEntry[] = [];
  for (const group of schemas) {
    for (const table of group.tables) {
      if (table.type !== 'table') continue;
      const schema = usesSchema ? (table.schema ?? group.name) : undefined;
      entries.push({ table: schema ? { ...table, schema } : table, schema });
    }
  }
  return entries;
}

/** tables 过滤：大小写不敏感，接受裸表名（匹配所有 schema）或 schema.table（F-CMP-9）。 */
function matchesTableSelection(entry: CompareTableEntry, selected: Set<string> | undefined): boolean {
  if (!selected) return true;
  const name = entry.table.name.toLowerCase();
  if (selected.has(name)) return true;
  return Boolean(entry.schema && selected.has(`${entry.schema.toLowerCase()}.${name}`));
}

function findCounterpart(entry: CompareTableEntry, targets: CompareTableEntry[], targetUsesSchema: boolean): CompareTableEntry | undefined {
  const name = entry.table.name.toLowerCase();
  if (entry.schema && targetUsesSchema) {
    return targets.find(
      (candidate) => candidate.table.name.toLowerCase() === name && (candidate.schema ?? '').toLowerCase() === entry.schema!.toLowerCase(),
    );
  }
  return targets.find((candidate) => candidate.table.name.toLowerCase() === name);
}

export async function compareData(
  store: Store,
  manager: ConnectionManager,
  opts: {
    sourceId: string;
    sourceDatabase?: string;
    targetId?: string;
    targetDatabase?: string;
    tables?: string[];
    signal?: AbortSignal;
    timeoutMs?: number;
    executionId?: string;
  },
): Promise<DataCompareResult> {
  throwIfAborted(opts.signal);
  const source = store.getConnection(opts.sourceId);
  const target = store.getConnection(opts.targetId ?? opts.sourceId);
  if (!source || !target) throw new Error('连接不存在');
  const targetId = opts.targetId ?? opts.sourceId;
  const execution: CompareExecution = { signal: opts.signal, timeoutMs: opts.timeoutMs, executionId: opts.executionId };
  const [sourceSchemas, targetSchemas] = await Promise.all([
    manager.schema(opts.sourceId, opts.sourceDatabase, true, undefined, execution),
    manager.schema(targetId, opts.targetDatabase, true, undefined, execution),
  ]);
  throwIfAborted(opts.signal);
  const sourceEntries = compareTableEntries(sourceSchemas, source.engine);
  const targetEntries = compareTableEntries(targetSchemas, target.engine);
  const targetUsesSchema = engineUsesSchema(target.engine);
  const selected = opts.tables?.length ? new Set(opts.tables.map((name) => String(name).trim().toLowerCase()).filter(Boolean)) : undefined;
  const selectedEntries = sourceEntries.filter((entry) => matchesTableSelection(entry, selected));
  const rows: DataCompareRow[] = [];
  for (const entry of selectedEntries) {
    throwIfAborted(opts.signal);
    const srcTable = entry.table;
    const tgtEntry = findCounterpart(entry, targetEntries, targetUsesSchema);
    const schemaPart = entry.schema ? { schema: entry.schema } : {};
    if (!tgtEntry) {
      rows.push({ table: srcTable.name, ...schemaPart, sourceRows: -1, targetRows: null, status: 'missing' });
      continue;
    }
    try {
      const compared = await compareTables(manager, opts.sourceId, opts.sourceDatabase, source, srcTable, targetId, opts.targetDatabase, target, tgtEntry.table, execution);
      rows.push({
        table: srcTable.name,
        ...schemaPart,
        sourceRows: compared.sourceRows,
        targetRows: compared.targetRows,
        status: compared.equal ? 'same' : 'different',
        ...(compared.error ? { error: compared.error } : {}),
      });
    } catch (err: any) {
      if (err?.code === 'ABORTED') throw err;
      rows.push({ table: srcTable.name, ...schemaPart, sourceRows: -1, targetRows: null, status: 'error', error: err?.message ?? '比较失败' });
    }
  }
  return {
    source: opts.sourceDatabase ? `${source.name}/${opts.sourceDatabase}` : source.name,
    target: opts.targetDatabase ? `${target.name}/${opts.targetDatabase}` : target.name,
    rows,
    same: rows.filter((row) => row.status === 'same').length,
    different: rows.filter((row) => row.status === 'different').length,
    missing: rows.filter((row) => row.status === 'missing').length,
  };
}
