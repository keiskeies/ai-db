import type { Engine, ForeignKeyInfo, TableInfo } from '../types';
import {
  buildAlterTable,
  buildCreateIndex,
  buildCreateTable,
  buildDropIndex,
  buildDropObject,
  defaultForeignKeyName,
  defaultIndexName,
  normalizeIndexMethod,
  normalizeColumnType,
  type AlterOp,
  type IndexDef,
} from '../sql/ddl';

export type SchemaChangeKind =
  | 'create_table'
  | 'drop_table'
  | 'add_column'
  | 'drop_column'
  | 'alter_column'
  | 'add_index'
  | 'drop_index'
  | 'add_foreign_key'
  | 'drop_foreign_key';

export interface SchemaChange {
  kind: SchemaChangeKind;
  table: string;
  /** 该表在目标侧生效的 schema；非 schema 引擎或未提供时为 undefined。 */
  schema?: string;
  column?: string;
  detail: string;
  sql?: string;
  destructive?: boolean;
  /** 方言不支持自动生成 DDL 时置 true，detail 说明原因，由用户手工处理。 */
  manual?: boolean;
}

export interface SchemaTableDiff {
  name: string;
  /** 该表在目标侧生效的 schema（用于同名不同 schema 的表区分展示）。 */
  schema?: string;
  status: 'added' | 'removed' | 'changed' | 'unchanged';
  changes: SchemaChange[];
  sql: string[];
}

export interface SchemaDiff {
  sourceTables: number;
  targetTables: number;
  tables: SchemaTableDiff[];
  sql: string[];
  summary: { added: number; removed: number; changed: number; unchanged: number; statements: number };
}

export interface DiffOptions {
  targetEngine: Engine;
  /** 源引擎：用于把源侧上报的索引方法归一到目标方言（如 MySQL BTREE → PostgreSQL 默认 btree）。 */
  sourceEngine?: Engine;
  targetSchema?: string;
  includeDrops?: boolean;
}

function typeSignature(engine: Engine, type: string): string {
  return normalizeColumnType(engine, type).replace(/\s+/g, ' ').trim().toUpperCase();
}

/**
 * 索引语义等价：列（顺序不敏感大小写）、唯一性与索引方法。
 * 索引方法只在两侧都上报时才比较：PostgreSQL / SQLite 驱动不填 method，
 * 不能因为 MySQL 上报 BTREE 就把同一个索引判成不同（会生成重复 CREATE INDEX）。
 */
function indexMethodOf(index: { method?: string }): string | undefined {
  return index.method?.trim().toUpperCase() || undefined;
}

function indexesEqual(
  a: { columns: string[]; unique?: boolean; method?: string },
  b: { columns: string[]; unique?: boolean; method?: string },
): boolean {
  if (a.columns.length !== b.columns.length || a.columns.some((column, index) => column.toLowerCase() !== b.columns[index].toLowerCase())) return false;
  if (Boolean(a.unique) !== Boolean(b.unique)) return false;
  const aMethod = indexMethodOf(a);
  const bMethod = indexMethodOf(b);
  if (!aMethod || !bMethod) return true;
  return aMethod === bMethod;
}

/**
 * 表身份键必须带 schema：多 schema 引擎里 public.orders 与 sales.orders 是两张表，
 * 只按表名做 Map 键会让后出现的那张覆盖前一张（F-CMP-2）。
 */
function tableKey(table: Pick<TableInfo, 'schema' | 'name'>): string {
  return `${(table.schema ?? '').toLowerCase()}\u0000${table.name.toLowerCase()}`;
}

function normalizeFkAction(value?: string): string {
  return (value ?? '').trim().toUpperCase().replace(/\s+/g, ' ') || 'NO ACTION';
}

function foreignKeyName(table: string, fk: ForeignKeyInfo): string {
  return fk.name || defaultForeignKeyName(table, fk.columns);
}

function foreignKeyLabel(fk: ForeignKeyInfo): string {
  return `(${fk.columns.join(', ')}) → ${fk.refSchema ? `${fk.refSchema}.` : ''}${fk.refTable}(${fk.refColumns.join(', ')})`;
}

/**
 * 外键语义等价：列顺序、引用表/列与 ON DELETE / ON UPDATE 行为都要一致。
 * refSchema 只在两侧都声明时比较（源侧常省略/被归一成默认 schema，目标驱动可能补上）。
 */
function foreignKeysEqual(a: ForeignKeyInfo, b: ForeignKeyInfo): boolean {
  if (a.columns.length !== b.columns.length || a.columns.some((column, index) => column.toLowerCase() !== b.columns[index].toLowerCase())) return false;
  if (a.refColumns.length !== b.refColumns.length || a.refColumns.some((column, index) => column.toLowerCase() !== b.refColumns[index].toLowerCase())) return false;
  if (a.refTable.toLowerCase() !== b.refTable.toLowerCase()) return false;
  const aSchema = a.refSchema?.toLowerCase();
  const bSchema = b.refSchema?.toLowerCase();
  if (aSchema && bSchema && aSchema !== bSchema) return false;
  return normalizeFkAction(a.onDelete) === normalizeFkAction(b.onDelete) && normalizeFkAction(a.onUpdate) === normalizeFkAction(b.onUpdate);
}

export function diffSchemas(source: TableInfo[], target: TableInfo[], options: DiffOptions): SchemaDiff {
  const { targetEngine, sourceEngine, targetSchema, includeDrops = true } = options;
  const targetMap = new Map(target.map((table) => [tableKey(table), table]));
  const sourceMap = new Map(source.map((table) => [tableKey(table), table]));
  const tables: SchemaTableDiff[] = [];
  const allSql: string[] = [];

  for (const srcTable of source) {
    if (srcTable.type !== 'table') continue;
    // DDL 的 schema 以目标侧生效值为准：调用方（schemaCompare）已把源表 schema 归一成目标 schema。
    const ddlSchema = srcTable.schema ?? targetSchema;
    const tgtTable = targetMap.get(tableKey(srcTable));
    if (!tgtTable) {
      const srcCreateIndexes: IndexDef[] = (srcTable.indexes ?? [])
        .filter((index) => !index.primary)
        .map((index) => ({ name: index.name, columns: index.columns, unique: index.unique, method: index.method }));
      // 目标方言没有等价方法的索引不进建表语句，单独降级为手工 add_index，避免整张表无法自动创建。
      const creatableIndexes: IndexDef[] = [];
      const manualIndexChanges: SchemaChange[] = [];
      for (const index of srcCreateIndexes) {
        try {
          normalizeIndexMethod(targetEngine, index.method, sourceEngine);
          creatableIndexes.push(index);
        } catch (err: any) {
          manualIndexChanges.push({
            kind: 'add_index',
            table: srcTable.name,
            schema: ddlSchema,
            detail: `需手工新增索引 ${index.name}(${index.columns.join(', ')})：${err.message}`,
            manual: true,
          });
        }
      }
      let statements: string[] = [];
      let createChange: SchemaChange;
      try {
        const ddl = buildCreateTable(
          targetEngine,
          {
            table: srcTable.name,
            columns: (srcTable.columns ?? []).map((column) => ({ ...column })),
            indexes: creatableIndexes,
            foreignKeys: (srcTable.foreignKeys ?? []).map((fk) => ({ ...fk, columns: [...fk.columns], refColumns: [...fk.refColumns] })),
            schema: ddlSchema,
            comment: srcTable.comment,
          },
          sourceEngine,
        );
        statements = ddl.split(';\n').map((statement) => statement.trim()).filter(Boolean).map((statement) => `${statement};`);
        createChange = {
          kind: 'create_table',
          table: srcTable.name,
          schema: ddlSchema,
          detail: `目标缺少表 ${srcTable.name}（${srcTable.columns?.length ?? 0} 列）`,
          sql: statements.join('\n'),
        };
      } catch (err: any) {
        createChange = {
          kind: 'create_table',
          table: srcTable.name,
          schema: ddlSchema,
          detail: `无法自动生成表 ${srcTable.name} 的建表语句：${err.message}`,
          manual: true,
        };
        statements = [];
      }
      const changes = createChange.manual ? [createChange] : [createChange, ...manualIndexChanges];
      tables.push({ name: srcTable.name, schema: ddlSchema, status: 'added', changes, sql: statements });
      allSql.push(...statements);
      continue;
    }

    const changes: SchemaChange[] = [];
    const sql: string[] = [];
    const srcColumns = srcTable.columns ?? [];
    const tgtColumns = tgtTable.columns ?? [];
    const tgtColumnMap = new Map(tgtColumns.map((column) => [column.name.toLowerCase(), column]));
    const srcColumnNames = new Set(srcColumns.map((column) => column.name.toLowerCase()));

    for (const srcColumn of srcColumns) {
      const tgtColumn = tgtColumnMap.get(srcColumn.name.toLowerCase());
      if (!tgtColumn) {
        const statements = buildAlterTable(targetEngine, srcTable.name, [{ op: 'add_column', column: { ...srcColumn } }], ddlSchema);
        statements.forEach((statement) => {
          changes.push({ kind: 'add_column', table: srcTable.name, column: srcColumn.name, detail: `新增列 ${srcColumn.name} ${srcColumn.type}`, sql: statement });
          sql.push(statement);
        });
        continue;
      }
      const typeChanged = typeSignature(targetEngine, srcColumn.type) !== typeSignature(targetEngine, tgtColumn.type);
      const nullChanged = srcColumn.nullable !== tgtColumn.nullable;
      const defaultChanged = (srcColumn.defaultValue ?? null) !== (tgtColumn.defaultValue ?? null);
      if (typeChanged || nullChanged || defaultChanged) {
        const operations: AlterOp[] = [
          {
            op: 'alter_column',
            name: srcColumn.name,
            type: srcColumn.type,
            nullable: srcColumn.nullable,
            defaultValue: srcColumn.defaultValue ?? null,
          },
        ];
        try {
          const statements = buildAlterTable(targetEngine, srcTable.name, operations, ddlSchema);
          statements.forEach((statement) => {
            changes.push({
              kind: 'alter_column',
              table: srcTable.name,
              column: srcColumn.name,
              detail: `修改列 ${srcColumn.name}：${[
                typeChanged ? `${tgtColumn.type} → ${srcColumn.type}` : '',
                nullChanged ? `nullable ${tgtColumn.nullable} → ${srcColumn.nullable}` : '',
                defaultChanged ? `default ${tgtColumn.defaultValue ?? 'NULL'} → ${srcColumn.defaultValue ?? 'NULL'}` : '',
              ]
                .filter(Boolean)
                .join('；')}`,
              sql: statement,
            });
            sql.push(statement);
          });
        } catch (err: any) {
          changes.push({ kind: 'alter_column', table: srcTable.name, column: srcColumn.name, detail: `无法自动生成变更：${err.message}`, manual: true });
        }
      }
    }

    for (const tgtColumn of tgtColumns) {
      if (srcColumnNames.has(tgtColumn.name.toLowerCase())) continue;
      if (!includeDrops) continue;
      const statements = buildAlterTable(targetEngine, srcTable.name, [{ op: 'drop_column', name: tgtColumn.name }], ddlSchema);
      statements.forEach((statement) => {
        changes.push({ kind: 'drop_column', table: srcTable.name, column: tgtColumn.name, detail: `目标多出列 ${tgtColumn.name}`, sql: statement, destructive: true });
        sql.push(statement);
      });
    }

    const isInternalIndex = (name: string) => /^sqlite_autoindex_/i.test(name);
    const srcIndexes = (srcTable.indexes ?? []).filter((index) => !index.primary && !isInternalIndex(index.name));
    const tgtIndexes = (tgtTable.indexes ?? []).filter((index) => !index.primary && !isInternalIndex(index.name));
    const matchedTargetIndexes = new Set<number>();
    const dropIndexes: { index: (typeof tgtIndexes)[number]; detail: string }[] = [];
    const addIndexes: (typeof srcIndexes)[number][] = [];
    for (const srcIndex of srcIndexes) {
      const equalIndex = tgtIndexes.findIndex((tgtIndex, index) => !matchedTargetIndexes.has(index) && indexesEqual(srcIndex, tgtIndex));
      if (equalIndex >= 0) {
        matchedTargetIndexes.add(equalIndex);
        continue;
      }
      if (srcIndex.name) {
        const sameNameIndex = tgtIndexes.findIndex(
          (tgtIndex, index) => !matchedTargetIndexes.has(index) && tgtIndex.name?.toLowerCase() === srcIndex.name!.toLowerCase(),
        );
        if (sameNameIndex >= 0) {
          matchedTargetIndexes.add(sameNameIndex);
          if (!includeDrops) {
            changes.push({
              kind: 'add_index',
              table: srcTable.name,
              detail: `同名索引 ${srcIndex.name} 定义与目标不同；勾选“包含删除”后可生成删除并重建的语句`,
              manual: true,
            });
            continue;
          }
          dropIndexes.push({ index: tgtIndexes[sameNameIndex], detail: `同名索引 ${srcIndex.name} 定义与目标不同，先删除后重建` });
        }
      }
      addIndexes.push(srcIndex);
    }
    for (let index = 0; index < tgtIndexes.length; index++) {
      if (!matchedTargetIndexes.has(index)) dropIndexes.push({ index: tgtIndexes[index], detail: `目标多出索引 ${tgtIndexes[index].name}` });
    }
    if (includeDrops) {
      for (const { index: tgtIndex, detail } of dropIndexes) {
        try {
          const statement = buildDropIndex(targetEngine, srcTable.name, tgtIndex.name, ddlSchema);
          changes.push({ kind: 'drop_index', table: srcTable.name, detail, sql: statement, destructive: true });
          sql.push(statement);
        } catch (err: any) {
          changes.push({
            kind: 'drop_index',
            table: srcTable.name,
            detail: `需手工删除索引 ${tgtIndex.name}：${err.message}`,
            destructive: true,
            manual: true,
          });
        }
      }
    }
    for (const srcIndex of addIndexes) {
      const index: IndexDef = {
        name: srcIndex.name || defaultIndexName(srcTable.name, srcIndex.columns, srcIndex.unique),
        columns: srcIndex.columns,
        unique: srcIndex.unique,
        method: srcIndex.method,
      };
      try {
        const statement = buildCreateIndex(targetEngine, srcTable.name, index, ddlSchema, sourceEngine);
        changes.push({ kind: 'add_index', table: srcTable.name, detail: `新增索引 ${index.name}(${index.columns.join(', ')})`, sql: statement });
        sql.push(statement);
      } catch (err: any) {
        changes.push({
          kind: 'add_index',
          table: srcTable.name,
          detail: `需手工新增索引 ${index.name}(${index.columns.join(', ')})：${err.message}`,
          manual: true,
        });
      }
    }

    // 外键：先算差异再落 SQL。源侧缺失的外键一律生成 ADD；目标侧多出的外键仅在 includeDrops 时生成 DROP。
    // 同名不同义的外键：先 DROP 后 ADD 才能重建（顺序按“先删后加”输出）；未包含删除时给出人工提示而不是生成必然冲突的 ADD。
    const srcForeignKeys = (srcTable.foreignKeys ?? []).filter((fk) => fk.columns?.length && fk.refColumns?.length);
    const tgtForeignKeys = (tgtTable.foreignKeys ?? []).filter((fk) => fk.columns?.length && fk.refColumns?.length);
    const matchedTargetFks = new Set<number>();
    const dropForeignKeys: ForeignKeyInfo[] = [];
    const addForeignKeys: ForeignKeyInfo[] = [];
    for (const srcFk of srcForeignKeys) {
      const equalIndex = tgtForeignKeys.findIndex((tgtFk, index) => !matchedTargetFks.has(index) && foreignKeysEqual(srcFk, tgtFk));
      if (equalIndex >= 0) {
        matchedTargetFks.add(equalIndex);
        continue;
      }
      if (srcFk.name) {
        const sameNameIndex = tgtForeignKeys.findIndex(
          (tgtFk, index) => !matchedTargetFks.has(index) && tgtFk.name?.toLowerCase() === srcFk.name!.toLowerCase(),
        );
        if (sameNameIndex >= 0) {
          matchedTargetFks.add(sameNameIndex);
          if (!includeDrops) {
            changes.push({
              kind: 'add_foreign_key',
              table: srcTable.name,
              detail: `同名外键 ${srcFk.name} 定义与目标不同；勾选“包含删除”后可生成删除并重建的语句`,
              manual: true,
            });
            continue;
          }
          dropForeignKeys.push(tgtForeignKeys[sameNameIndex]);
        }
      }
      addForeignKeys.push(srcFk);
    }
    for (let index = 0; index < tgtForeignKeys.length; index++) {
      if (!matchedTargetFks.has(index)) dropForeignKeys.push(tgtForeignKeys[index]);
    }
    if (includeDrops) {
      for (const tgtFk of dropForeignKeys) {
        const name = foreignKeyName(srcTable.name, tgtFk);
        try {
          const statements = buildAlterTable(targetEngine, srcTable.name, [{ op: 'drop_foreign_key', name }], ddlSchema);
          statements.forEach((statement) => {
            changes.push({ kind: 'drop_foreign_key', table: srcTable.name, detail: `目标多出外键 ${name}${foreignKeyLabel(tgtFk)}`, sql: statement, destructive: true });
            sql.push(statement);
          });
        } catch (err: any) {
          changes.push({
            kind: 'drop_foreign_key',
            table: srcTable.name,
            detail: `需手工删除外键 ${name}：${err.message}`,
            destructive: true,
            manual: true,
          });
        }
      }
    }
    for (const srcFk of addForeignKeys) {
      const name = foreignKeyName(srcTable.name, srcFk);
      try {
        const statements = buildAlterTable(targetEngine, srcTable.name, [{ op: 'add_foreign_key', fk: srcFk }], ddlSchema);
        statements.forEach((statement) => {
          changes.push({ kind: 'add_foreign_key', table: srcTable.name, detail: `新增外键 ${name}${foreignKeyLabel(srcFk)}`, sql: statement });
          sql.push(statement);
        });
      } catch (err: any) {
        changes.push({
          kind: 'add_foreign_key',
          table: srcTable.name,
          detail: `需手工新增外键 ${name}${foreignKeyLabel(srcFk)}：${err.message}`,
          manual: true,
        });
      }
    }

    for (const change of changes) change.schema = ddlSchema;
    tables.push({
      name: srcTable.name,
      schema: ddlSchema,
      status: changes.length ? 'changed' : 'unchanged',
      changes,
      sql,
    });
    allSql.push(...sql);
  }

  for (const tgtTable of target) {
    if (tgtTable.type !== 'table') continue;
    if (sourceMap.has(tableKey(tgtTable))) continue;
    const tgtSchema = tgtTable.schema ?? targetSchema;
    const change: SchemaChange = {
      kind: 'drop_table',
      table: tgtTable.name,
      schema: tgtSchema,
      detail: `目标独有表 ${tgtTable.name}${includeDrops ? '（将删除）' : ''}`,
      destructive: true,
      sql: includeDrops ? buildDropObject(targetEngine, 'table', tgtTable.name, false, tgtSchema) : undefined,
    };
    const sql = change.sql ? [change.sql] : [];
    tables.push({ name: tgtTable.name, schema: tgtSchema, status: 'removed', changes: [change], sql });
    if (includeDrops) allSql.push(...sql);
  }

  const summary = {
    added: tables.filter((table) => table.status === 'added').length,
    removed: tables.filter((table) => table.status === 'removed').length,
    changed: tables.filter((table) => table.status === 'changed').length,
    unchanged: tables.filter((table) => table.status === 'unchanged').length,
    statements: allSql.length,
  };
  return { sourceTables: source.length, targetTables: target.length, tables, sql: allSql, summary };
}
