import {
  columnLine,
  documentsPreview,
  dmlCountSql,
  dmlPreviewTarget,
  dmlSampleSql,
  indexLine,
  structuredPreview,
  UNPARSABLE_TARGET_NOTE,
  type ApprovalPreview,
  type DatabaseSchema,
  type Engine,
  type ObjectSnapshot,
  type ToolCall,
} from '@aidb/core';
import type { ConnectionManager } from './manager';

/**
 * 审批预演的取数层（docs/33 G4）。
 *
 * 判定与算式全在 core 的 preview.ts（能离线测、三端共用），这里只做三件事：
 * 读当前结构快照、按同一谓词数行、采样前几行。三件事都必须**在超时与行数阈值内**完成，
 * 失败就退回 note——预演是给人多看一眼的，不能把审批变成一次不可预期的慢查询。
 */

/** 采样行数：够人看出「这是不是我要动的那批行」就行。 */
const SAMPLE_ROWS = 5;
/** COUNT 与采样的独立超时；与影响面估算同量级，避免审批弹窗被预演拖住。 */
const COUNT_TIMEOUT_MS = 1500;
const SAMPLE_TIMEOUT_MS = 1500;
/** 超过这个行数就不采样：预演不该退化成一次大范围扫描。 */
const SAMPLE_ROW_CEILING = 200_000;

export interface ApprovalPreviewOptions {
  call: ToolCall;
  engine: Engine;
  connectionId: string;
  database?: string;
  /** 本回合已加载的结构，优先复用；缺失时预演退回 note，而不是另发一次全库 schema 拉取。 */
  schemas: DatabaseSchema[];
  manager: ConnectionManager;
  /** 审计串联用；缺省不传。 */
  executionId?: string;
}

/** 结构化工具的目标对象名（SQL 文本走另一条路）。 */
function structuredTarget(call: ToolCall): string | undefined {
  if (call.name === 'drop_object') return typeof call.args.name === 'string' ? call.args.name : undefined;
  if (call.name === 'create_collection' || call.name === 'delete_collection') {
    const value = call.args.name ?? call.args.collection;
    return typeof value === 'string' ? value : undefined;
  }
  const table = call.args.table;
  return typeof table === 'string' && table ? table : undefined;
}

function snapshotOf(schemas: DatabaseSchema[], database: string | undefined, name: string): ObjectSnapshot | undefined {
  const db = schemas.find((item) => !database || item.name.toLowerCase() === database.toLowerCase()) ?? schemas[0];
  const found = db?.tables?.find((item) => item.name.toLowerCase() === name.toLowerCase());
  if (!found) return undefined;
  return {
    name: found.name,
    kind: found.type === 'view' ? 'view' : 'table',
    columns: (found.columns ?? []).map((column) => columnLine(column)),
    indexes: (found.indexes ?? []).map((index) => indexLine(index)),
  };
}

/** 单元格转展示文本：NULL 要显式写出来，否则空串与 null 在人眼里一样。 */
function cellText(cell: unknown): string {
  if (cell === null || cell === undefined) return 'NULL';
  if (cell instanceof Date) return cell.toISOString();
  if (typeof cell === 'object') {
    try {
      return JSON.stringify(cell);
    } catch {
      return String(cell);
    }
  }
  return String(cell);
}

async function queryOnce(
  manager: ConnectionManager,
  connectionId: string,
  database: string | undefined,
  sql: string,
  timeoutMs: number,
  maxRows: number,
  executionId?: string,
): Promise<{ columns: string[]; rows: unknown[][] } | undefined> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const batch = await manager.query(connectionId, sql, {
      ...(database ? { database } : {}),
      maxRows,
      allowMulti: false,
      autoLimit: false,
      actor: 'agent',
      timeoutMs,
      signal: abort.signal,
      ...(executionId ? { executionId } : {}),
    });
    const set = batch.sets?.[0];
    return { columns: (set?.columns ?? []).map((c) => (typeof c === 'string' ? c : String((c as { name?: string } | undefined)?.name ?? ''))), rows: set?.rows ?? [] };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 组装一次审批的预演。
 *
 * 返回 undefined 表示「这次不问预演」（非写操作、连接不可用、只读连接），
 * 返回带 note 的对象表示「试过了但只能说明原因」。两者在界面上的差别很重要：
 * 前者不显示预演区，后者显示「未预演 + 原因」。
 */
export async function buildApprovalPreview(opts: ApprovalPreviewOptions): Promise<ApprovalPreview | undefined> {
  const { call, engine, connectionId, database, schemas, manager } = opts;

  // 1) 结构化工具：DDL 用快照算 diff，读不到快照时如实标注
  const target = structuredTarget(call);
  if (target && ['create_table', 'alter_table', 'drop_object', 'manage_index', 'create_collection', 'delete_collection'].includes(call.name)) {
    return structuredPreview(call, snapshotOf(schemas, database, target));
  }

  // 2) 文档类工具：数量写在参数里，不需要查库
  const documents = documentsPreview(call);
  if (documents) return documents;

  // 3) SQL DML：按同一谓词数行 + 采样
  const sql = typeof call.args.sql === 'string' ? call.args.sql.trim() : '';
  if (!sql) return undefined;
  const dml = dmlPreviewTarget(sql, engine);
  if (!dml) return { kind: 'dml', notes: ['语句形状或目标表无法确定，未做预演'] };

  const preview: ApprovalPreview = { kind: 'dml', rows: {}, ...(dml.notes?.length ? { notes: [...dml.notes] } : {}) };

  // 目标拆不成单表（多表更新、带 JOIN）：连 COUNT 都不发，只说明原因。
  // 拿别的表的行数去支撑一次审批，比不显示数字更害人。
  if (dml.countable === false) {
    const notes = preview.notes ?? [];
    return { ...preview, notes: notes.includes(UNPARSABLE_TARGET_NOTE) ? notes : [...notes, UNPARSABLE_TARGET_NOTE] };
  }

  if (dml.kind === 'insert') {
    if (dml.valuesCount) preview.rows = { affected: dml.valuesCount };
    else preview.notes = [...(preview.notes ?? []), '未能确定插入行数'];
    return preview;
  }

  const counted = await queryOnce(manager, connectionId, database ?? (typeof call.args.database === 'string' ? call.args.database : undefined), dmlCountSql(dml, engine), COUNT_TIMEOUT_MS, 1);
  const value = Number(counted?.rows?.[0]?.[0]);
  const total = Number.isFinite(value) ? value : undefined;
  if (total === undefined) {
    preview.notes = [...(preview.notes ?? []), '行数预演查询失败或超时，未显示数字'];
    return preview;
  }
  if (dml.confident) {
    preview.rows = { affected: total };
  } else {
    preview.rows = { upperBound: total };
    preview.notes = [...(preview.notes ?? []), '谓词未能拆出，数字是整表行数上限'];
  }

  if (dml.confident && total <= SAMPLE_ROW_CEILING && total > 0) {
    const sampleSql = dmlSampleSql(dml, engine, SAMPLE_ROWS);
    const sampled = sampleSql
      ? await queryOnce(manager, connectionId, database ?? (typeof call.args.database === 'string' ? call.args.database : undefined), sampleSql, SAMPLE_TIMEOUT_MS, SAMPLE_ROWS)
      : undefined;
    if (sampled && sampled.rows.length) {
      preview.sample = { columns: sampled.columns, rows: sampled.rows.map((row) => row.map(cellText)) };
      preview.rows = { ...preview.rows, sampled: sampled.rows.length, truncated: total > sampled.rows.length };
    }
  } else if (total > SAMPLE_ROW_CEILING) {
    preview.notes = [...(preview.notes ?? []), '受影响行数超过预演阈值，不做样例读取'];
  }
  return preview;
}
