import { disabledTableInSql } from '@aidb/core';
import type { AgentContextBundle, ToolCall, ToolResult } from '@aidb/core';

const OBJECT_KEYS = ['table', 'collection', 'index'] as const;
const IDENTITY_KEYS = ['table', 'tableName', 'name', 'object', 'collection', 'index', 'entity'] as const;
const ALL_TABLE_TOOLS = new Set(['schema_diff', 'transfer_data']);
// 有些工具的对象名走 name 参数（drop_object / create_collection / delete_collection）。
// 其它工具的 name 是索引名、连接名、流水线名等，不能一律当作表名拦截（F-CTX-1）。
const NAME_IS_OBJECT_TOOLS = new Set(['drop_object', 'create_collection', 'delete_collection']);

function disabledSet(disabled: string[]): Set<string> {
  return new Set(disabled.map((name) => name.trim().toLowerCase()).filter(Boolean));
}

function collectObjectNames(value: unknown, out: string[] = [], depth = 0, toolName?: string): string[] {
  if (depth > 4 || !value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectObjectNames(item, out, depth + 1, toolName);
    return out;
  }
  const record = value as Record<string, unknown>;
  for (const key of OBJECT_KEYS) {
    if (typeof record[key] === 'string') out.push(record[key] as string);
  }
  if (depth === 0 && toolName && NAME_IS_OBJECT_TOOLS.has(toolName) && typeof record.name === 'string') {
    out.push(record.name);
  }
  for (const [key, child] of Object.entries(record)) {
    if (key === 'tables' && Array.isArray(child)) {
      out.push(...child.map(String));
      continue;
    }
    collectObjectNames(child, out, depth + 1, toolName);
  }
  return out;
}

/** 对象级工具（含 recon_data 这类嵌套参数）是否指向禁用表。 */
export function disabledTableTarget(call: ToolCall, disabledTables: string[]): string | undefined {
  const set = disabledSet(disabledTables);
  if (!set.size) return undefined;
  return collectObjectNames(call.args ?? {}, [], 0, call.name).find((name) => set.has(name.trim().toLowerCase()));
}

/** schema_diff / transfer_data 未指定 tables 时会扫描整库，禁用上下文下必须要求显式表清单。 */
export function allTableScanNeedsScope(call: ToolCall, disabledTables: string[]): boolean {
  if (!disabledTables.length || !ALL_TABLE_TOOLS.has(call.name)) return false;
  const args = (call.args ?? {}) as Record<string, unknown>;
  return !Array.isArray(args.tables) || args.tables.length === 0;
}

export function scopeRequiredError(tool: string): ToolResult {
  return {
    ok: false,
    summary: '需要显式指定表',
    error: {
      code: 'TABLE_SCOPE_REQUIRED',
      message: `当前业务上下文禁用了部分表，${tool} 必须显式传入 tables，不能扫描整库。`,
      hint: '传入允许的表清单，或让用户在 Agent 上下文中调整禁用项。',
    },
    meta: { durationMs: 0 },
  };
}

export function disabledToolError(name: string): ToolResult {
  return {
    ok: false,
    summary: '对象已被业务上下文禁用',
    error: {
      code: 'TABLE_DISABLED',
      message: `对象 ${name} 已在业务上下文中禁用，不能读取或操作。`,
      hint: '改用未禁用的对象；若确需它，请让用户在 Agent 上下文里启用。',
    },
    meta: { durationMs: 0 },
  };
}

export function disabledColumnError(table: string, column: string): ToolResult {
  return {
    ok: false,
    summary: '列已被业务上下文禁用',
    error: {
      code: 'COLUMN_DISABLED',
      message: `列 ${table}.${column} 已在业务上下文中禁用，不能读取或聚合。`,
      hint: '改用未禁用的列；若确需该列，请让用户在 Agent 上下文里启用它。',
    },
    meta: { durationMs: 0 },
  };
}

/** 系统目录查询会绕过表名匹配枚举出禁用表，需要整体拒绝。 */
export function systemCatalogQuery(sql: string): boolean {
  const text = sql.trim();
  if (!text) return false;
  if (/\b(information_schema|performance_schema)\b/i.test(text)) return true;
  if (/\b(mysql|sys)\s*\./i.test(text)) return true;
  // PG / SQLite / Oracle 的目录同样能枚举出全部表名，不能只挡 MySQL。
  if (/\bpg_catalog\b/i.test(text)) return true;
  if (/\b(pg_tables|pg_class|pg_namespace|sqlite_master|sqlite_schema|all_tables|user_tables|dba_tables)\b/i.test(text)) return true;
  if (/^\s*show\s+(full\s+)?(tables|databases)\b/i.test(text)) return true;
  if (/^\s*show\s+table\s+status\b/i.test(text)) return true;
  return false;
}

export function metadataBlockedError(): ToolResult {
  return {
    ok: false,
    summary: '系统目录查询已被禁用',
    error: {
      code: 'METADATA_BLOCKED',
      message: '当前业务上下文禁用了部分表，禁止查询 information_schema / performance_schema / mysql / sys 或 SHOW TABLES / SHOW DATABASES，避免枚举被禁用对象。',
      hint: '直接查询业务表；需要结构时使用 inspect_schema（结果会自动过滤禁用表）。',
    },
    meta: { durationMs: 0 },
  };
}

/** SQL 文本里引用了禁用表时的统一错误（表名来自 disabledTableInSql）。 */
export function disabledSqlTableError(table: string): ToolResult {
  return {
    ok: false,
    summary: '表已被业务上下文禁用',
    error: {
      code: 'TABLE_DISABLED',
      message: `表 ${table} 已在业务上下文中禁用，不能执行包含它的 SQL。`,
      hint: '改用未禁用的表；若确需该表，请让用户在 Agent 上下文里启用它。',
    },
    meta: { durationMs: 0 },
  };
}

/** 守卫判定结果：blocked 为 undefined 表示放行；其余两个集合供执行器与结果过滤复用。 */
export interface ContextGuardDecision {
  blocked?: ToolResult;
  /** 本次调用实际生效的禁用表（跨库作用域下为空，仅 SQL 文本仍检查）。 */
  disabledTables: string[];
  disabledColumns: Record<string, string[]>;
}

/**
 * 业务上下文（表/列禁用）统一守卫：所有 executor.execute 调用方共用，避免只有 agentHost 接线。
 * scoped=false（目标库与上下文库不同或上下文未绑定库）时不禁用对象级/列级参数，
 * 但 SQL 文本检查不随作用域关闭——与 agentHost 既有语义一致，防止换库名绕过。
 */
export function evaluateContextGuard(call: ToolCall, bundle: AgentContextBundle | undefined, scoped: boolean): ContextGuardDecision {
  const args = (call.args ?? {}) as Record<string, unknown>;
  const contextTables = bundle?.disabledTables ?? [];
  const contextColumns = bundle?.disabledColumns ?? {};
  const disabledTables = scoped ? contextTables : [];
  const disabledColumns = scoped ? contextColumns : {};
  const sql = typeof args.sql === 'string' ? args.sql : undefined;

  if (contextTables.length && sql !== undefined) {
    if (systemCatalogQuery(sql)) return { blocked: metadataBlockedError(), disabledTables, disabledColumns };
    const blockedTable = disabledTableInSql(sql, contextTables);
    if (blockedTable) return { blocked: disabledSqlTableError(blockedTable), disabledTables, disabledColumns };
  }
  if (disabledTables.length) {
    if (allTableScanNeedsScope(call, disabledTables)) return { blocked: scopeRequiredError(call.name), disabledTables, disabledColumns };
    const target = disabledTableTarget(call, disabledTables);
    if (target) return { blocked: disabledToolError(target), disabledTables, disabledColumns };
  }
  if (sql !== undefined && Object.keys(contextColumns).length) {
    const blockedColumn = disabledColumnsInSql(sql, contextColumns);
    if (blockedColumn) return { blocked: disabledColumnError(blockedColumn.table, blockedColumn.column), disabledTables, disabledColumns };
  }
  if (Object.keys(disabledColumns).length) {
    const columnTarget = disabledColumnTarget(call, disabledColumns);
    if (columnTarget) return { blocked: disabledColumnError(columnTarget.table, columnTarget.column), disabledTables, disabledColumns };
  }
  return { disabledTables, disabledColumns };
}
function disabledIdentity(value: unknown, set: Set<string>): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return IDENTITY_KEYS.some((key) => typeof record[key] === 'string' && set.has(String(record[key]).trim().toLowerCase()));
}

function redact(value: unknown, set: Set<string>): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const out: unknown[] = [];
    for (const item of value) {
      if (disabledIdentity(item, set)) { changed = true; continue; }
      const child = redact(item, set);
      changed ||= child.changed;
      out.push(child.value);
    }
    return { value: out, changed };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (disabledIdentity(child, set)) { changed = true; continue; }
      const next = redact(child, set);
      changed ||= next.changed;
      out[key] = next.value;
    }
    return { value: out, changed };
  }
  return { value, changed: false };
}

function bareTable(table: string): string {
  return table.trim().toLowerCase().split('.').pop() ?? '';
}

/** 小写裸表名 -> 小写列名集合。表名可以带 schema 前缀，匹配时只看最后一段。 */
function disabledColumnSets(disabledColumns: Record<string, string[]>): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const [table, columns] of Object.entries(disabledColumns ?? {})) {
    const key = bareTable(table);
    if (!key) continue;
    const set = map.get(key) ?? new Set<string>();
    for (const column of columns ?? []) {
      const name = String(column).trim().toLowerCase();
      if (name) set.add(name);
    }
    if (set.size) map.set(key, set);
  }
  return map;
}

/** 某张表在当前上下文中被禁用的列名集合（小写；表名可带 schema 前缀）。 */
export function disabledColumnNamesFor(disabledColumns: Record<string, string[]> | undefined, table: string): Set<string> {
  if (!disabledColumns) return new Set();
  return disabledColumnSets(disabledColumns).get(bareTable(table)) ?? new Set();
}

/** 递归去掉对象里命中禁用列名的属性（文档/图的嵌套属性用；数组与标量保持原值）。 */
export function pruneDisabledColumnValues(value: unknown, banned: Set<string>): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = pruneDisabledColumnValues(item, banned);
      changed ||= next.changed;
      return next.value;
    });
    return changed ? { value: out, changed } : { value, changed: false };
  }
  if (value && typeof value === 'object' && !(value instanceof Date) && !(value instanceof Uint8Array)) {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (banned.has(key.trim().toLowerCase())) { changed = true; continue; }
      const next = pruneDisabledColumnValues(child, banned);
      changed ||= next.changed;
      out[key] = next.value;
    }
    return changed ? { value: out, changed } : { value, changed: false };
  }
  return { value, changed: false };
}

/**
 * 样例结果（sample_rows）按禁用列裁剪：列定义、每行对应下标、以及文档/图里的嵌套属性
 * 一并去掉，返回新对象，不修改入参。rowCount 等元信息保持原义。
 */
export function filterSampleRowsData<T>(input: T, banned: Set<string>): { data: T; changed: boolean } {
  const data = input as unknown as Record<string, unknown>;
  if (!banned.size) return { data: input, changed: false };
  let changed = false;
  const rawColumns = Array.isArray(data.columns) ? (data.columns as unknown[]) : undefined;
  let keptIdx: number[] | undefined;
  let columns = rawColumns;
  if (rawColumns) {
    keptIdx = rawColumns.map((c, index) => {
      const name = typeof c === 'string' ? c : (c as Record<string, unknown> | null)?.name;
      return typeof name === 'string' && banned.has(name.trim().toLowerCase()) ? -1 : index;
    }).filter((index) => index >= 0);
    if (keptIdx.length !== rawColumns.length) {
      changed = true;
      columns = keptIdx.map((index) => rawColumns[index]);
    }
  }
  let rows = data.rows;
  if (Array.isArray(data.rows)) {
    let rowsChanged = false;
    rows = (data.rows as unknown[]).map((row) => {
      const cells = Array.isArray(row) ? row : [row];
      const selected = keptIdx ? keptIdx.map((index) => cells[index]) : cells;
      return selected.map((cell) => {
        const next = pruneDisabledColumnValues(cell, banned);
        if (next.changed) rowsChanged = true;
        return next.value;
      });
    });
    if (rowsChanged) changed = true;
  }
  let graph = data.graph;
  if (graph && typeof graph === 'object') {
    const next = pruneDisabledColumnValues(graph, banned);
    if (next.changed) { changed = true; graph = next.value; }
  }
  if (!changed) return { data: input, changed: false };
  const out: Record<string, unknown> = { ...data };
  if (columns !== rawColumns) out.columns = columns;
  if (rows !== data.rows) out.rows = rows;
  if (graph !== data.graph) out.graph = graph;
  return { data: out as unknown as T, changed: true };
}

function disabledColumnHit(sets: Map<string, Set<string>>, table: unknown, column: unknown): { table: string; column: string } | undefined {
  if (typeof table !== 'string' || typeof column !== 'string') return undefined;
  const t = bareTable(table);
  const c = column.trim().toLowerCase();
  if (!t || !c || !sets.get(t)?.has(c)) return undefined;
  return { table, column };
}

/** 从各工具的列参数里收集 表.列 引用；没有列语义的参数（索引名等）不算。 */
function columnRefs(call: ToolCall): Array<{ table: string; column: string }> {
  const args = (call.args ?? {}) as Record<string, unknown>;
  const refs: Array<{ table: string; column: string }> = [];
  const add = (table: unknown, column: unknown): void => {
    if (typeof table !== 'string' || typeof column !== 'string') return;
    if (!table.trim() || !column.trim()) return;
    refs.push({ table, column });
  };
  const addList = (table: unknown, columns: unknown): void => {
    if (Array.isArray(columns)) for (const column of columns) add(table, column);
  };
  const table = args.table ?? args.collection;
  switch (call.name) {
    case 'profile_column':
      add(table, args.column);
      break;
    case 'check_data_quality':
      addList(table, args.columns);
      break;
    case 'create_table':
      if (Array.isArray(args.columns)) {
        for (const column of args.columns) add(table, (column as Record<string, unknown> | null)?.name);
      }
      if (Array.isArray(args.indexes)) {
        for (const index of args.indexes) addList(table, (index as Record<string, unknown> | null)?.columns);
      }
      break;
    case 'alter_table':
      if (Array.isArray(args.operations)) {
        for (const raw of args.operations) {
          const op = (raw ?? {}) as Record<string, unknown>;
          if (op.op === 'add_column') add(table, (op.column as Record<string, unknown> | null)?.name);
          else if (op.op === 'drop_column' || op.op === 'alter_column') add(table, op.name);
          else if (op.op === 'rename_column') { add(table, op.from); add(table, op.to); }
          else if (op.op === 'add_index') addList(table, (op.index as Record<string, unknown> | null)?.columns);
        }
      }
      break;
    case 'create_collection':
      addList(args.name, Array.isArray(args.fields) ? args.fields.map((f) => (f as Record<string, unknown> | null)?.name) : undefined);
      break;
    case 'import_csv':
      if (Array.isArray(args.mapping)) {
        for (const item of args.mapping) add(table, (item as Record<string, unknown> | null)?.column);
      }
      break;
    case 'vector_search':
    case 'run_mql':
      add(table, args.field);
      break;
    case 'import_documents':
      add(table, args.idColumn);
      add(table, args.vectorColumn);
      break;
    case 'recon_data': {
      const sides = [args.left, args.right].map((side) => (side && typeof side === 'object' ? (side as Record<string, unknown>) : undefined));
      for (const side of sides) {
        if (!side) continue;
        const sideTable = side.table ?? side.collection;
        addList(sideTable, side.fields);
        addList(sideTable, side.keyColumns);
        add(sideTable, side.idField);
      }
      if (Array.isArray(args.fieldMap)) {
        for (const raw of args.fieldMap) {
          const pair = (raw ?? {}) as Record<string, unknown>;
          add(sides[0]?.table ?? sides[0]?.collection, pair.left);
          add(sides[1]?.table ?? sides[1]?.collection, pair.right);
        }
      }
      break;
    }
  }
  return refs;
}

/** 列级工具（profile_column / alter_table / 向量与文档工具等）是否指向禁用列。 */
export function disabledColumnTarget(call: ToolCall, disabledColumns: Record<string, string[]>): { table: string; column: string } | undefined {
  const sets = disabledColumnSets(disabledColumns);
  if (!sets.size) return undefined;
  for (const ref of columnRefs(call)) {
    const hit = disabledColumnHit(sets, ref.table, ref.column);
    if (hit) return hit;
  }
  return undefined;
}

/** 只遮住字符串字面量与注释，保留双引号/反引号/[] 引用的标识符。 */
function maskSqlLiterals(sql: string): string {
  const out = sql.split('');
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const ch = sql[i];
    if (ch === "'") {
      out[i] = ' ';
      i += 1;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") { out[i] = ' '; out[i + 1] = ' '; i += 2; continue; }
        if (sql[i] === "'") { out[i] = ' '; i += 1; break; }
        out[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') { out[i] = ' '; i += 1; }
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      out[i] = ' '; out[i + 1] = ' '; i += 2;
      while (i < n) {
        if (sql[i] === '*' && sql[i + 1] === '/') { out[i] = ' '; out[i + 1] = ' '; i += 2; break; }
        out[i] = ' ';
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return out.join('');
}

function unquoteIdent(ident: string): string {
  const s = ident.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).replace(/""/g, '"').toLowerCase();
  if (s.length >= 2 && s.startsWith('`') && s.endsWith('`')) return s.slice(1, -1).replace(/``/g, '`').toLowerCase();
  if (s.length >= 2 && s.startsWith('[') && s.endsWith(']')) return s.slice(1, -1).toLowerCase();
  return s.toLowerCase();
}

function splitIdentChain(chain: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < chain.length; i += 1) {
    const ch = chain[i];
    if (quote) {
      cur += ch;
      if (quote === '[') {
        if (ch === ']') quote = '';
      } else if (ch === quote) {
        if (chain[i + 1] === quote) { cur += chain[i + 1]; i += 1; } else quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === '`' || ch === '[') { quote = ch; cur += ch; continue; }
    if (ch === '.') { parts.push(unquoteIdent(cur)); cur = ''; continue; }
    cur += ch;
  }
  parts.push(unquoteIdent(cur));
  return parts;
}

const SQL_IDENT = '(?:"(?:[^"]|"")*"|`[^`]*`|\\[[^\\]]*\\]|[A-Za-z_][A-Za-z0-9_$]*)';
const SQL_CHAIN = new RegExp(`${SQL_IDENT}(?:\\s*\\.\\s*${SQL_IDENT})+`, 'g');

/** 这些词跟在表名后面不是别名（JOIN/WHERE 等子句起点或关键字）。 */
const ALIAS_STOP_WORDS = new Set([
  'where', 'group', 'order', 'having', 'limit', 'offset', 'union', 'except', 'intersect', 'window', 'fetch', 'for',
  'into', 'using', 'on', 'join', 'inner', 'left', 'right', 'full', 'outer', 'cross', 'natural', 'straight_join',
  'set', 'values', 'returning', 'when', 'then', 'else', 'end', 'and', 'or', 'select', 'from', 'as',
]);

interface AliasToken {
  text: string;
  quoted: boolean;
}

/** 把已遮住字面量的 SQL 切成别名解析够用的标识符/标点流（括号、点、逗号）。 */
function aliasTokens(masked: string): AliasToken[] {
  const out: AliasToken[] = [];
  let i = 0;
  while (i < masked.length) {
    const ch = masked[i];
    if (ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      let j = i + 1;
      let text = '';
      while (j < masked.length) {
        if (masked[j] === close) {
          if (close !== ']' && masked[j + 1] === close) { text += close; j += 2; continue; }
          break;
        }
        text += masked[j];
        j += 1;
      }
      out.push({ text: text.toLowerCase(), quoted: true });
      i = j + 1;
      continue;
    }
    if (ch === '.' || ch === ',' || ch === '(' || ch === ')') {
      out.push({ text: ch, quoted: false });
      i += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < masked.length && /[A-Za-z0-9_$]/.test(masked[j])) j += 1;
      out.push({ text: masked.slice(i, j).toLowerCase(), quoted: false });
      i = j;
      continue;
    }
    i += 1;
  }
  return out;
}

/**
 * 从 FROM / JOIN 后的表引用里抽出「别名 -> 表名」映射。
 * 例：FROM orders o、JOIN "shop"."orders" AS o、FROM a x, b y。
 * 只认紧随表名的别名；子查询/表值函数（FROM (...) x）没有表名可映射，跳过。
 */
function sqlTableAliases(masked: string): Map<string, Set<string>> {
  const tokens = aliasTokens(masked);
  const aliases = new Map<string, Set<string>>();
  const isWord = (token: AliasToken | undefined, word: string) => Boolean(token && !token.quoted && token.text === word);

  const readTableRef = (index: number): { table?: string; next: number } => {
    let j = index;
    if (isWord(tokens[j], 'only') || isWord(tokens[j], 'lateral')) j += 1;
    if (tokens[j]?.text === '(') {
      // 派生表：跳到配对右括号，它后面的别名无从映射到基表。
      let depth = 0;
      while (j < tokens.length) {
        if (tokens[j].text === '(') depth += 1;
        else if (tokens[j].text === ')') { depth -= 1; if (depth === 0) { j += 1; break; } }
        j += 1;
      }
      return { next: j };
    }
    // 标识符链：db.schema.table / table
    let last: string | undefined;
    while (tokens[j] && (tokens[j].quoted || /^[A-Za-z_$]/.test(tokens[j].text))) {
      if (tokens[j].quoted || tokens[j].text !== 'as') last = tokens[j].text;
      j += 1;
      if (tokens[j]?.text === '.') { j += 1; continue; }
      break;
    }
    if (!last) return { next: index };
    let k = j;
    if (isWord(tokens[k], 'as')) k += 1;
    const aliasToken = tokens[k];
    if (aliasToken && (aliasToken.quoted || !ALIAS_STOP_WORDS.has(aliasToken.text)) && aliasToken.text !== '.' && aliasToken.text !== ',' && aliasToken.text !== '(' && aliasToken.text !== ')') {
      const targets = aliases.get(aliasToken.text) ?? new Set<string>();
      targets.add(last);
      aliases.set(aliasToken.text, targets);
      k += 1;
    }
    return { table: last, next: k };
  };

  for (let i = 0; i < tokens.length; i += 1) {
    if (!isWord(tokens[i], 'from') && !isWord(tokens[i], 'join')) continue;
    let j = i + 1;
    // FROM 后面允许逗号分隔的表列表；JOIN 只有一项。
    for (;;) {
      const parsed = readTableRef(j);
      j = parsed.next;
      if (isWord(tokens[i], 'join')) break;
      if (tokens[j]?.text !== ',') break;
      j += 1;
    }
  }
  return aliases;
}

/**
 * SQL 里是否引用了禁用列。检测 t.col / "t"."col" / `t`.`col` / [t].[col] / db.t.col，
 * 表名取点分链的最后一段列名与其前一段表名；前一段是 FROM/JOIN 里声明的表别名时按映射还原为基表。
 * 限制：未限定列（如 SELECT secret FROM orders）无法从文本判断所属表，不在此处检测（仍受其它列工具拦截）；
 * 不解析子查询/CTE 别名映射与函数内部列引用；字符串字面量和注释不参与匹配。
 */
export function disabledColumnsInSql(sql: string, disabledColumns: Record<string, string[]>): { table: string; column: string } | undefined {
  const sets = disabledColumnSets(disabledColumns);
  if (!sets.size || !sql) return undefined;
  const masked = maskSqlLiterals(sql);
  SQL_CHAIN.lastIndex = 0;
  let match: RegExpExecArray | null;
  let aliases: Map<string, Set<string>> | undefined;
  while ((match = SQL_CHAIN.exec(masked))) {
    const parts = splitIdentChain(match[0]);
    if (parts.length < 2) continue;
    const tablePart = parts[parts.length - 2];
    const columnPart = parts[parts.length - 1];
    let hit = disabledColumnHit(sets, tablePart, columnPart);
    if (!hit) {
      aliases ??= sqlTableAliases(masked);
      // 同一别名在同一 SQL 可能指向多张表：任一指到禁用列都算命中（宁可误伤）。
      for (const target of aliases.get(tablePart) ?? []) {
        hit = disabledColumnHit(sets, target, columnPart);
        if (hit) break;
      }
    }
    if (hit) return hit;
  }
  return undefined;
}

/** inspect_schema 的 columns 与 search_objects 的 matchedColumns 里剔除禁用列（不修改入参）。 */
function filterColumnsInData(
  call: ToolCall,
  data: Record<string, unknown>,
  sets: Map<string, Set<string>>,
): { data: Record<string, unknown>; changed: boolean } {
  if (!sets.size) return { data, changed: false };
  if (call.name === 'inspect_schema' && Array.isArray(data.tables)) {
    let changed = false;
    const tables = data.tables.map((raw) => {
      if (!raw || typeof raw !== 'object') return raw;
      const table = raw as Record<string, unknown>;
      if (!Array.isArray(table.columns)) return raw;
      const columns = sets.get(bareTable(String(table.name ?? table.table ?? '')));
      if (!columns) return raw;
      const kept = table.columns.filter((column) => {
        const name = typeof column === 'string' ? column : (column as Record<string, unknown> | null)?.name;
        return !(typeof name === 'string' && columns.has(name.trim().toLowerCase()));
      });
      if (kept.length === table.columns.length) return raw;
      changed = true;
      return { ...table, columns: kept };
    });
    if (changed) return { data: { ...data, tables }, changed };
  }
  if (call.name === 'search_objects' && Array.isArray(data.matches)) {
    let changed = false;
    const matches: unknown[] = [];
    for (const raw of data.matches) {
      if (!raw || typeof raw !== 'object') { matches.push(raw); continue; }
      const match = raw as Record<string, unknown>;
      if (!Array.isArray(match.matchedColumns)) { matches.push(raw); continue; }
      const columns = sets.get(bareTable(String(match.table ?? '')));
      if (!columns) { matches.push(raw); continue; }
      const before = match.matchedColumns.length;
      const kept = match.matchedColumns.filter((column) => !columns.has(String(column).trim().toLowerCase()));
      if (kept.length === before) { matches.push(raw); continue; }
      changed = true;
      // 只因禁用列命中：整条 match 移除，避免用空的 matchedColumns 继续暴露该列存在。
      if (kept.length === 0) continue;
      matches.push({ ...match, matchedColumns: kept });
    }
    if (changed) return { data: { ...data, matches }, changed };
  }
  // sample_rows 兜底：执行器已按 ctx.disabledColumns 裁剪，这里再挡一次（用于未透传 ctx 的入口）。
  if (call.name === 'sample_rows' && Array.isArray(data.columns)) {
    const tableName = String(data.table ?? data.object ?? data.collection ?? '');
    const banned = tableName ? sets.get(bareTable(tableName)) : undefined;
    if (banned?.size) {
      const pruned = filterSampleRowsData(data, banned);
      if (pruned.changed) return { data: pruned.data, changed: true };
    }
  }
  return { data, changed: false };
}

/**
 * 列表/聚合类工具调用后二次过滤：数组里带 table/name 等标识的禁用对象直接移除。
 * inspect_schema/search_objects 再按 disabledColumns 剔除禁用列。
 * run_sql 不做递归删行，避免误删业务数据里恰好等于表名的字符串。
 */
export function filterDisabledObjects(
  call: ToolCall,
  result: ToolResult,
  disabledTables: string[],
  disabledColumns: Record<string, string[]> = {},
): ToolResult {
  const set = disabledSet(disabledTables);
  const columnSets = disabledColumnSets(disabledColumns);
  if (!result.ok || !result.data || typeof result.data !== 'object') return result;
  if (call.name === 'run_sql') return result;
  if (!set.size && !columnSets.size) return result;
  const redacted = set.size ? redact(result.data, set) : { value: result.data, changed: false };
  const filtered = filterColumnsInData(call, redacted.value as Record<string, unknown>, columnSets);
  if (!redacted.changed && !filtered.changed) return result;
  const data = filtered.data;
  if (call.name === 'search_objects' && Array.isArray(data.matches)) data.total = data.matches.length;
  const suffix = redacted.changed && filtered.changed
    ? '（已过滤业务上下文禁用的表/列）'
    : filtered.changed
      ? '（已过滤业务上下文禁用的列）'
      : '（已过滤业务上下文禁用的表）';
  return { ...result, data, summary: `${result.summary}${suffix}` };
}
