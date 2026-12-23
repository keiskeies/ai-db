import { diffSchemas, engineUsesSchema, type SchemaDiff, type SchemaTableDiff, type TableInfo } from '@aidb/core';
import type { ConnectionManager } from '../manager';
import type { Store } from '../store';
import { connectionSchema } from './common';
import { throwIfAborted } from '../drivers/timeout';

export interface SchemaCompareResult extends SchemaDiff {
  source: { id: string; name: string; engine: string; database?: string };
  target: { id: string; name: string; engine: string; database?: string };
}

export interface SchemaCompareOptions {
  includeDrops?: boolean;
  /** 表范围：接受 `table`（匹配所有 schema）或 `schema.table`（精确限定 schema，大小写不敏感）。 */
  tables?: string[];
  signal?: AbortSignal;
  timeoutMs?: number;
  executionId?: string;
}

/** 表范围是否命中：既支持裸表名，也支持 schema 限定名（F-CMP-2/F-CMP-8）。 */
function selectedTable(table: TableInfo, selected: Set<string> | undefined): boolean {
  if (!selected) return true;
  const name = table.name.toLowerCase();
  if (selected.has(name)) return true;
  const schema = table.schema?.toLowerCase();
  return Boolean(schema && selected.has(`${schema}.${name}`));
}

function normalizeSelection(tables: string[] | undefined): Set<string> | undefined {
  if (!tables?.length) return undefined;
  const selected = new Set<string>();
  for (const raw of tables) {
    const value = String(raw).trim().toLowerCase();
    if (value) selected.add(value);
  }
  return selected.size ? selected : undefined;
}

export async function compareSchemas(
  store: Store,
  manager: ConnectionManager,
  sourceId: string,
  sourceDatabase: string | undefined,
  targetId: string,
  targetDatabase: string | undefined,
  options: SchemaCompareOptions = {},
): Promise<SchemaCompareResult> {
  throwIfAborted(options.signal);
  const sourceConn = store.getConnection(sourceId);
  const targetConn = store.getConnection(targetId);
  if (!sourceConn || !targetConn) throw new Error('连接不存在');
  const execution = { signal: options.signal, timeoutMs: options.timeoutMs, executionId: options.executionId };
  const [sourceSchemas, targetSchemas] = await Promise.all([
    manager.schema(sourceId, sourceDatabase, true, undefined, execution),
    manager.schema(targetId, targetDatabase, true, undefined, execution),
  ]);
  throwIfAborted(options.signal);

  const selected = normalizeSelection(options.tables);
  // manager.schema 按组返回，部分驱动不回填 TableInfo.schema；分组名才是 schema 归属的权威来源。
  const withGroupSchema = (schemas: typeof sourceSchemas): TableInfo[] =>
    schemas.flatMap((group) => group.tables.map((table) => ({ ...table, schema: table.schema ?? group.name })));
  const sourceAll = withGroupSchema(sourceSchemas).filter((table) => selectedTable(table, selected));
  const targetAll = withGroupSchema(targetSchemas).filter((table) => selectedTable(table, selected));
  const includeDrops = options.includeDrops ?? false;
  const targetUsesSchema = engineUsesSchema(targetConn.engine);
  const sourceUsesSchema = engineUsesSchema(sourceConn.engine);
  const defaultTargetSchema = connectionSchema(targetConn);

  let diff: SchemaDiff;
  if (!targetUsesSchema) {
    // 目标引擎不区分 schema（SQLite / MySQL 库内）：沿用原来的单组按表名比较，忽略 schema 归属。
    const strip = (tables: TableInfo[]): TableInfo[] => tables.map((table) => ({ ...table, schema: undefined }));
    diff = diffSchemas(strip(sourceAll), strip(targetAll), {
      targetEngine: targetConn.engine,
      sourceEngine: sourceConn.engine,
      targetSchema: undefined,
      includeDrops,
    });
  } else {
    // 目标区分 schema：按 schema 分组比较，同名表不再互相覆盖，DDL 用各组自己的 schema（F-CMP-2）。
    const normalizedSource: TableInfo[] = sourceAll.map((table) => ({
      ...table,
      schema: (sourceUsesSchema ? table.schema : undefined) ?? defaultTargetSchema,
    }));
    const normalizedTarget: TableInfo[] = targetAll.map((table) => ({ ...table, schema: table.schema ?? defaultTargetSchema }));
    const sourceGroups = new Map<string, { name: string; tables: TableInfo[] }>();
    const targetGroups = new Map<string, { name: string; tables: TableInfo[] }>();
    for (const table of normalizedSource) {
      const key = (table.schema ?? '').toLowerCase();
      const group = sourceGroups.get(key) ?? { name: table.schema ?? '', tables: [] };
      group.tables.push(table);
      sourceGroups.set(key, group);
    }
    for (const table of normalizedTarget) {
      const key = (table.schema ?? '').toLowerCase();
      const group = targetGroups.get(key) ?? { name: table.schema ?? '', tables: [] };
      group.tables.push(table);
      targetGroups.set(key, group);
    }
    const tables: SchemaTableDiff[] = [];
    const sql: string[] = [];
    const keys = [...sourceGroups.keys(), ...[...targetGroups.keys()].filter((key) => !sourceGroups.has(key))];
    for (const key of keys) {
      const srcGroup = sourceGroups.get(key);
      const tgtGroup = targetGroups.get(key);
      const groupDiff = diffSchemas(srcGroup?.tables ?? [], tgtGroup?.tables ?? [], {
        targetEngine: targetConn.engine,
        sourceEngine: sourceConn.engine,
        targetSchema: srcGroup?.name ?? tgtGroup?.name,
        includeDrops,
      });
      tables.push(...groupDiff.tables);
      sql.push(...groupDiff.sql);
    }
    diff = {
      sourceTables: sourceAll.length,
      targetTables: targetAll.length,
      tables,
      sql,
      summary: {
        added: tables.filter((table) => table.status === 'added').length,
        removed: tables.filter((table) => table.status === 'removed').length,
        changed: tables.filter((table) => table.status === 'changed').length,
        unchanged: tables.filter((table) => table.status === 'unchanged').length,
        statements: sql.length,
      },
    };
  }
  throwIfAborted(options.signal);
  return {
    ...diff,
    source: { id: sourceConn.id, name: sourceConn.name, engine: sourceConn.engine, database: sourceDatabase ?? sourceConn.database },
    target: { id: targetConn.id, name: targetConn.name, engine: targetConn.engine, database: targetDatabase ?? targetConn.database },
  };
}
