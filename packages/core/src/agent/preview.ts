import { applyLimit, classifyStatement, maskLiterals, splitStatements } from '../sql/classify';
import { quoteQualified } from '../sql/ident';
import type { Engine } from '../types';
import type { ApprovalPreview, ToolCall } from './types';

/**
 * 写操作预演（docs/33 G4）。
 *
 * 这里只做「纯算」：把结构化工具的参数、或一条 DML 文本，换算成人能审阅的形状。
 * 取快照与跑预演查询是宿主的活（它有连接与超时），本模块必须能离线判定——
 * 界面、审计与将来的批量审批都共用这一套算式，不允许各画各的。
 *
 * 一条底线：**没有把握就只写说明（notes），不编数字**。审批单上的假行数比「无法预估」更害人，
 * 人会照着它判断影响面。
 */

/** 列定义的可读行；快照与预演共用，避免「界面上的列」和「diff 里的列」两套写法。 */
export function columnLine(column: {
  name: string;
  type: string;
  nullable?: boolean;
  defaultValue?: string | null;
  primaryKey?: boolean;
  autoIncrement?: boolean;
  unique?: boolean;
  comment?: string;
}): string {
  const parts = [column.name, String(column.type).toUpperCase()];
  if (column.primaryKey) parts.push('PRIMARY KEY');
  if (column.nullable === false && !column.primaryKey) parts.push('NOT NULL');
  if (column.autoIncrement) parts.push('AUTO_INCREMENT');
  if (column.unique && !column.primaryKey) parts.push('UNIQUE');
  if (column.defaultValue !== undefined && column.defaultValue !== null && column.defaultValue !== '') parts.push(`DEFAULT ${column.defaultValue}`);
  if (column.comment) parts.push(`COMMENT '${String(column.comment).replace(/'/g, "''")}'`);
  return parts.join(' ');
}

/** 索引定义的可读行（不带动词，前后快照与计划行都用它，diff 才不会自我矛盾）。 */
export function indexLine(index: { name?: string; columns?: string[]; unique?: boolean; ttlSeconds?: number; sparse?: boolean }): string {
  const columns = (index.columns ?? []).join(', ');
  const flags = [index.unique ? 'UNIQUE' : '', index.sparse ? 'SPARSE' : '', index.ttlSeconds ? `TTL ${index.ttlSeconds}s` : ''].filter(Boolean).join(' ');
  return `${index.name ? `${index.name} ` : ''}(${columns || '?'})${flags ? ` ${flags}` : ''}`;
}

export interface ObjectSnapshot {
  name: string;
  kind: 'table' | 'view' | 'collection';
  /** 已渲染好的列行（顺序即展示顺序）。 */
  columns: string[];
  /** 已渲染好的索引行。 */
  indexes: string[];
}

/** 快照 → 行序列：先列后索引，中间一条空行分隔，diff 才读得顺。 */
export function snapshotLines(snapshot: ObjectSnapshot | undefined): string[] {
  if (!snapshot) return [];
  return [...snapshot.columns.map((line) => `column ${line}`), ...snapshot.indexes.map((line) => `index ${line}`)];
}

/**
 * 行级 diff（unified 风格，前缀 ` `/`+`/`-`）。
 *
 * 用 LCS 而不是集合差：删一列再加一列同名列要显示成两行变化，集合差会把它们抵消掉。
 * 行数超过阈值时退回集合差写法——预演不能变成一次 CPU 表演。
 */
export function diffLines(before: string[], after: string[]): string[] {
  if (before.length * after.length > 400_000) {
    const beforeSet = new Set(before);
    const afterSet = new Set(after);
    return [
      ...before.filter((line) => !afterSet.has(line)).map((line) => `- ${line}`),
      ...after.filter((line) => !beforeSet.has(line)).map((line) => `+ ${line}`),
    ];
  }
  const rows = before.length + 1;
  const cols = after.length + 1;
  const table = new Uint32Array(rows * cols);
  const at = (i: number, j: number) => i * cols + j;
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      table[at(i, j)] = before[i] === after[j] ? table[at(i + 1, j + 1)] + 1 : Math.max(table[at(i + 1, j)], table[at(i, j + 1)]);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      out.push(`  ${before[i]}`);
      i += 1;
      j += 1;
    } else if (table[at(i + 1, j)] >= table[at(i, j + 1)]) {
      out.push(`- ${before[i]}`);
      i += 1;
    } else {
      out.push(`+ ${after[j]}`);
      j += 1;
    }
  }
  while (i < before.length) out.push(`- ${before[i++]}`);
  while (j < after.length) out.push(`+ ${after[j++]}`);
  return out;
}

const asArray = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value as Record<string, unknown>[] : []);
const asColumn = (value: unknown) => value as Parameters<typeof columnLine>[0];

/** 结构化工具的计划行（读不到当前结构时用它如实列出「打算做什么」）。 */
function plannedLines(call: ToolCall): string[] {
  const args = call.args;
  switch (call.name) {
    case 'create_table':
      return [
        `table ${String(args.table ?? '?')}`,
        ...asArray(args.columns).map((column) => `column ${columnLine(asColumn(column))}`),
        ...asArray(args.indexes).map((index) => `index ${indexLine(index as never)}`),
      ];
    case 'alter_table':
      return asArray(args.operations).map((op) => {
        const kind = String(op.op ?? '?');
        if (kind === 'rename_column') return `rename ${String(op.from ?? '?')} -> ${String(op.to ?? '?')}`;
        if (kind === 'drop_column') return `drop column ${String(op.name ?? (op.column as { name?: string } | undefined)?.name ?? '?')}`;
        if (kind === 'drop_index') return `drop index ${String(op.name ?? (op.index as { name?: string } | undefined)?.name ?? '?')}`;
        if (kind === 'add_index') return `add index ${indexLine((op.index ?? {}) as never)}`;
        const column = (op.column ?? op) as Parameters<typeof columnLine>[0];
        return `alter column ${columnLine(column)}`;
      });
    case 'manage_index':
      return [`${args.action === 'drop' ? 'drop' : 'add'} index ${indexLine((args.index ?? { name: args.name }) as never)}`];
    case 'create_collection':
      return [`collection ${String(args.name ?? args.collection ?? '?')}`];
    case 'delete_collection':
      return [`drop collection ${String(args.name ?? args.collection ?? '?')}`];
    case 'drop_object':
      return [`drop ${String(args.kind ?? 'table')} ${String(args.name ?? '?')}${args.cascade ? ' cascade' : ''}`];
    default:
      return [];
  }
}

/** 把结构化工具换算成 DDL 预演；`snapshot` 缺失时只给计划行 + 说明。 */
export function structuredPreview(call: ToolCall, snapshot: ObjectSnapshot | undefined): ApprovalPreview | undefined {
  if (!plannedLines(call).length) return undefined;
  const args = call.args;
  const before = snapshotLines(snapshot);
  if (!snapshot) {
    return {
      kind: 'ddl',
      exists: false,
      diff: plannedLines(call).map((line) => `+ ${line}`),
      notes: ['无法读取当前结构，下面只列出本次打算做的变更'],
    };
  }
  let after = [...snapshot.columns.map((line) => `column ${line}`), ...snapshot.indexes.map((line) => `index ${line}`)];
  const notes: string[] = [];
  if (call.name === 'create_table') {
    after = [
      ...asArray(args.columns).map((column) => `column ${columnLine(asColumn(column))}`),
      ...asArray(args.indexes).map((index) => `index ${indexLine(index as never)}`),
    ];
    if (before.length) notes.push('同名对象已存在，创建会失败或产生冲突');
  } else if (call.name === 'alter_table') {
    const columns = [...snapshot.columns];
    const indexes = [...snapshot.indexes];
    for (const op of asArray(args.operations)) {
      const kind = String(op.op ?? '');
      const column = (op.column ?? op) as { name?: string };
      const name = String(column.name ?? op.name ?? '');
      if (kind === 'add_column' && column.name) columns.push(columnLine(asColumn(column)));
      else if (kind === 'drop_column') {
        const at = columns.findIndex((line) => line.split(' ')[0]?.toLowerCase() === name.toLowerCase());
        if (at >= 0) columns.splice(at, 1);
        notes.push('删除列会永久丢弃该列数据');
      } else if (kind === 'rename_column') {
        const at = columns.findIndex((line) => line.split(' ')[0]?.toLowerCase() === String(op.from ?? '').toLowerCase());
        if (at >= 0) columns[at] = columns[at].replace(/^\S+/, String(op.to ?? ''));
      } else if (kind === 'alter_column' && column.name) {
        const at = columns.findIndex((line) => line.split(' ')[0]?.toLowerCase() === name.toLowerCase());
        if (at >= 0) columns[at] = columnLine(asColumn(column));
        else columns.push(columnLine(asColumn(column)));
        notes.push('改列类型可能触发隐式转换或失败');
      } else if (kind === 'add_index') indexes.push(indexLine((op.index ?? {}) as never));
      else if (kind === 'drop_index') {
        const target = String(op.name ?? (op.index as { name?: string } | undefined)?.name ?? '');
        const at = indexes.findIndex((line) => line.toLowerCase().includes(target.toLowerCase()));
        if (at >= 0) indexes.splice(at, 1);
      }
    }
    after = [...columns.map((line) => `column ${line}`), ...indexes.map((line) => `index ${line}`)];
  } else if (call.name === 'manage_index') {
    const indexes = [...snapshot.indexes];
    if (args.action === 'drop') {
      const target = String(args.name ?? (args.index as { name?: string } | undefined)?.name ?? '');
      const at = indexes.findIndex((line) => line.toLowerCase().includes(target.toLowerCase()));
      if (at >= 0) indexes.splice(at, 1);
    } else indexes.push(indexLine((args.index ?? {}) as never));
    after = [...snapshot.columns.map((line) => `column ${line}`), ...indexes.map((line) => `index ${line}`)];
  } else if (call.name === 'drop_object' || call.name === 'delete_collection') {
    after = [];
    notes.push(call.name === 'drop_object' ? '删除对象不可恢复，按设置会先自动备份' : '删除集合会清空其中全部文档');
  }
  const diff = diffLines(before, after);
  return { kind: 'ddl', exists: before.length > 0, diff, ...(notes.length ? { notes } : {}) };
}

/** 文档类工具的行数预演：参数里就写明了文档/主键，不需要查库。 */
export function documentsPreview(call: ToolCall): ApprovalPreview | undefined {
  const args = call.args;
  if (call.name === 'upsert_document' || call.name === 'import_documents') {
    const documents = asArray(args.documents);
    if (!documents.length && !Array.isArray(args.documents)) return undefined;
    return { kind: 'dml', rows: { affected: documents.length } };
  }
  if (call.name === 'delete_documents') {
    const ids = asArray(args.ids).length ? asArray(args.ids) : Array.isArray(args.ids) ? (args.ids as unknown[]) : [];
    const keys = Array.isArray(args.ids) ? args.ids : [];
    const count = keys.length || ids.length;
    if (!count) return undefined;
    return { kind: 'dml', rows: { affected: count }, notes: ['按主键删除，未匹配到的 id 会被跳过'] };
  }
  if (call.name === 'generate_data') {
    const rows = Number(args.rows ?? args.count ?? 0);
    if (!Number.isFinite(rows) || rows <= 0) return undefined;
    return { kind: 'dml', rows: { affected: Math.floor(rows) }, notes: ['按规则生成的测试数据'] };
  }
  return undefined;
}

export interface DmlTarget {
  kind: 'update' | 'delete' | 'insert';
  table: string;
  /** 拆好的标识符段（库/模式/表）。缺省＝没拆可信目标，宿主不该发预演查询。 */
  qualified?: string[];
  /** false = 目标写法拆不成单表（多表更新、带 JOIN、含函数），预演查询注定失败。 */
  countable?: boolean;
  /** 原样摘出的 WHERE 片段（未做改写）；缺省表示无 WHERE 或没把握摘。 */
  where?: string;
  /** INSERT 的 VALUES 组数。 */
  valuesCount?: number;
  /** false = 摘不出可靠谓词，宿主只能给表格总量上限，不能当「受影响行数」显示。 */
  confident: boolean;
  notes?: string[];
}

/**
 * 顶层（括号深度 0）关键字的位置。
 *
 * 在**掩码文本**上找、在**原文**上切片：掩码与原文等长，所以字面量与注释里的
 * `WHERE`、`)` 既不会被当成语法，也不会让切片跑偏。
 */
function topLevelKeyword(masked: string, keyword: RegExp, from = 0): { start: number; end: number } | undefined {
  const re = new RegExp(keyword.source, keyword.flags.includes('g') ? keyword.flags : `${keyword.flags}g`);
  re.lastIndex = Math.max(0, from);
  let depth = 0;
  let scanned = Math.max(0, from);
  let matched: RegExpExecArray | null;
  while ((matched = re.exec(masked))) {
    for (let i = scanned; i < matched.index; i++) {
      const c = masked[i];
      if (c === '(') depth += 1;
      else if (c === ')') depth -= 1;
    }
    scanned = matched.index + matched[0].length;
    const before = masked[matched.index - 1];
    if (depth === 0 && (!before || !/[\w$]/.test(before))) return { start: matched.index, end: matched.index + matched[0].length };
    re.lastIndex = matched.index + 1;
  }
  return undefined;
}

/** 预演说明集中在这里：每条都是不带插值的整句，界面与 20 个语言目录按整句取键。 */
export const UNPREDICATED_UPDATE_NOTE = '没有 WHERE，将影响全表';
export const UNPREDICATED_DELETE_NOTE = '没有 WHERE，将清空整张表';
export const INSERT_SELECT_NOTE = 'INSERT ... SELECT，行数取决于查询结果';
/** 目标拆不成单表时的说明。 */
export const UNPARSABLE_TARGET_NOTE = '目标写法拆不成单表，未做行数预演';

/**
 * 把 UPDATE/DELETE/INSERT 抓出来的目标文本收成能安全引用的标识符段。
 *
 * 模型爱写别名与库名前缀（`UPDATE shop.orders o SET …`）。原样丢给 `quoteIdent` 会得到
 * `` `shop.orders o` `` 这种假表名：预演查询必然失败，用户只看到「未做预演」。这里剥掉别名、
 * 拆出库/模式/表；拆不动的（多表更新、`DELETE t FROM t JOIN …`、带函数）标 `countable: false`，
 * 让宿主连 COUNT 都不发——预演宁可缺席，也不能报一个属于别的表的行数。
 */
export function normalizeDmlTable(raw: string): { table: string; qualified?: string[]; countable: boolean } {
  const cleaned = raw.replace(/[`"\[\]]/g, '').trim();
  const head = cleaned.split(/\s+/)[0] ?? '';
  if (!cleaned || /[(,;]/.test(cleaned)) return { table: head, countable: false };
  const parts = cleaned.split(/\s+/);
  const alias = /^[A-Za-z_@#][A-Za-z0-9_$]*$/;
  // `orders o` 与 `orders AS o` 都是别名；再多段就是别的东西（多表、子查询）
  if (parts.length === 2 && !alias.test(parts[1])) return { table: head, countable: false };
  if (parts.length === 3 && !(/^as$/i.test(parts[1]) && alias.test(parts[2]))) return { table: head, countable: false };
  if (parts.length > 3) return { table: head, countable: false };
  const segments = head.split('.');
  if (segments.length > 3 || segments.some((segment) => !/^[A-Za-z_@#][A-Za-z0-9_$]*$/.test(segment))) {
    return { table: head, countable: false };
  }
  return { table: head, qualified: segments, countable: true };
}

/**
 * 从一条 DML 里摘出「改哪张表、按什么条件」。
 *
 * 只在**单条语句 + 单一目标表 + 顶层 WHERE** 三个条件都成立时才认定 confident；
 * 其余情况一律 confident=false，让宿主退回「总量上限 + 说明」而不是猜一个数。
 */
export function dmlPreviewTarget(sql: string, engine?: Engine): DmlTarget | undefined {
  const statements = splitStatements(sql, engine);
  if (statements.length !== 1) return undefined;
  const statement = statements[0].trim().replace(/;\s*$/, '');
  const info = classifyStatement(statement, engine);
  if (info.kind === 'unknown') return undefined;
  const masked = maskLiterals(statement, engine);
  const code = masked.replace(/\s+/g, ' ').toUpperCase();
  if (/\b(INSERT\s+|CALL\s+|EXEC|MERGE\s+|LOAD\s+|COPY\s+|\bINTO\s+OUTFILE|\bINTO\s+DUMPFILE)/.test(code) && !/^INSERT\s+INTO\b/.test(code)) return undefined;
  const verb = (code.match(/^[A-Z]+/) ?? [''])[0];
  if (verb === 'UPDATE') {
    const rawTable = /^UPDATE\s+([^(]+?)\s+SET\b/i.exec(statement)?.[1]?.trim();
    if (!rawTable) return undefined;
    const target = normalizeDmlTable(rawTable);
    const where = topLevelKeyword(masked, /WHERE\b/i, masked.toUpperCase().indexOf('SET'));
    const tail = where ? topLevelKeyword(masked, /(ORDER\s+BY|LIMIT|RETURNING|FOR\s+(UPDATE|SHARE))\b/i, where.end) : undefined;
    const notes = [...(!where ? [UNPREDICATED_UPDATE_NOTE] : []), ...(target.countable ? [] : [UNPARSABLE_TARGET_NOTE])];
    return {
      kind: 'update',
      table: target.table,
      ...(target.qualified ? { qualified: target.qualified } : {}),
      countable: target.countable,
      ...(where ? { where: statement.slice(where.end, tail ? tail.start : statement.length).trim() } : {}),
      confident: target.countable && Boolean(where) && !tail && !/\b(SELECT|WITH)\b/.test((where ? statement.slice(where.end) : '').toUpperCase()),
      ...(notes.length ? { notes } : {}),
    };
  }
  if (verb === 'DELETE') {
    const rawTable = /^DELETE\s+(?:FROM\s+)?([^(]+?)(?:\s+WHERE\b|\s+USING\b|\s+ORDER\s+BY\b|\s+LIMIT\b|\s*$)/i.exec(statement)?.[1]?.trim();
    if (!rawTable) return undefined;
    const target = normalizeDmlTable(rawTable);
    const where = topLevelKeyword(masked, /WHERE\b/i);
    const tail = where ? topLevelKeyword(masked, /(ORDER\s+BY|LIMIT|RETURNING|USING)\b/i, where.end) : undefined;
    const notes = [...(!where ? [UNPREDICATED_DELETE_NOTE] : []), ...(target.countable ? [] : [UNPARSABLE_TARGET_NOTE])];
    return {
      kind: 'delete',
      table: target.table,
      ...(target.qualified ? { qualified: target.qualified } : {}),
      countable: target.countable,
      ...(where ? { where: statement.slice(where.end, tail ? tail.start : statement.length).trim() } : {}),
      confident: target.countable && Boolean(where) && !tail && !/\b(SELECT|USING)\b/.test((where ? statement.slice(where.end) : '').toUpperCase()),
      ...(notes.length ? { notes } : {}),
    };
  }
  if (verb === 'INSERT' || verb === 'REPLACE') {
    const rawTable = /^(?:INSERT|REPLACE)\s+(?:IGNORE\s+)?INTO\s+([^(]+?)\s*[(\s]/i.exec(statement)?.[1]?.trim();
    if (!rawTable) return undefined;
    const target = normalizeDmlTable(rawTable);
    const shape = { table: target.table, ...(target.qualified ? { qualified: target.qualified } : {}), countable: target.countable };
    const select = topLevelKeyword(masked, /\bSELECT\b/i, masked.toUpperCase().indexOf('VALUES') < 0 ? 0 : masked.toUpperCase().indexOf('VALUES'));
    if (select) return { kind: 'insert', ...shape, confident: false, notes: [INSERT_SELECT_NOTE] };
    const valuesAt = topLevelKeyword(masked, /VALUES\b/i);
    if (!valuesAt) return { kind: 'insert', ...shape, confident: false };
    // VALUES 后面顶层括号组的数量 = 行数
    let depth = 0;
    let groups = 0;
    for (let i = valuesAt.end; i < masked.length; i++) {
      const c = masked[i];
      if (c === '(') {
        if (depth === 0) groups += 1;
        depth += 1;
      } else if (c === ')') depth -= 1;
      else if (depth === 0 && c === ';' && i === masked.length - 1) break;
    }
    return { kind: 'insert', ...shape, valuesCount: groups || undefined, confident: groups > 0 };
  }
  return undefined;
}

/** 预演用的只读 COUNT；谓词不可信时只数全表（调用方必须标注为上限）。 */
export function dmlCountSql(target: DmlTarget, engine: Engine): string {
  const table = quoteQualified(target.qualified ?? [target.table], engine);
  if (target.kind === 'insert') return `SELECT COUNT(*) FROM ${table}`;
  return target.where && target.confident
    ? `SELECT COUNT(*) FROM ${table} WHERE ${target.where}`
    : `SELECT COUNT(*) FROM ${table}`;
}

/** 预演用的样例读取：只取前 N 行，且带与写操作相同的谓词。目标不可信时不出 SQL。 */
export function dmlSampleSql(target: DmlTarget, engine: Engine, limit: number): string | undefined {
  if (target.kind === 'insert' || target.countable === false) return undefined;
  const table = quoteQualified(target.qualified ?? [target.table], engine);
  const sql = target.where && target.confident
    ? `SELECT * FROM ${table} WHERE ${target.where}`
    : `SELECT * FROM ${table}`;
  return applyLimit(sql, Math.max(1, Math.floor(limit)), engine);
}
