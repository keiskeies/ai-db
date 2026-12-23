import { dialectOf } from '../engines';
import type { Engine } from '../types';

export function quoteIdent(name: string, engine: Engine): string {
  if (name.includes('\u0000')) throw new Error('非法标识符');
  const dialect = dialectOf(engine);
  if (dialect === 'mysql' || dialect === 'clickhouse' || dialect === 'tdengine') return '`' + name.replace(/`/g, '``') + '`';
  if (dialect === 'mssql') return '[' + name.replace(/]/g, ']]') + ']';
  return '"' + name.replace(/"/g, '""') + '"';
}

export function quoteQualified(parts: Array<string | undefined>, engine: Engine): string {
  return parts.filter((p): p is string => Boolean(p)).map((p) => quoteIdent(p, engine)).join('.');
}

/**
 * 把字符串值写成 SQL 字面量。
 *
 * MySQL 默认启用反斜杠转义（NO_BACKSLASH_ESCAPES 关闭时）：未转义的 `\` 会吞掉后面的引号，
 * 让 `\'; SELECT ...` 这类值从字面量里逃出来。因此必须仅对 mysql 方言先转义反斜杠、再双写单引号；
 * PostgreSQL / SQLite / Oracle 等标准 SQL 不把反斜杠当转义符，多写反而会把字面量改脏。
 * 未传 engine 时保持历史行为（标准 SQL），新代码应一律传入引擎。
 */
export function quoteLiteral(value: string, engine?: Engine): string {
  let dialect: string | undefined;
  try {
    dialect = engine ? dialectOf(engine) : undefined;
  } catch {
    dialect = undefined;
  }
  const escaped = dialect === 'mysql' ? value.replace(/\\/g, '\\\\').replace(/'/g, "''") : value.replace(/'/g, "''");
  return "'" + escaped + "'";
}

/** Parameter placeholder for the given engine, 1-based index. */
export function placeholder(engine: Engine, index: number): string {
  const dialect = dialectOf(engine);
  if (dialect === 'postgres') return `$${index}`;
  if (dialect === 'oracle') return `:${index}`;
  if (dialect === 'mssql') return `@p${index}`;
  return '?';
}

export function isSafeIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(name);
}

export function sanitizeDefaultLiteral(value: string, engine?: Engine): string {
  const trimmed = value.trim();
  if (/^(NULL|CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|true|false)$/i.test(trimmed)) {
    const upper = trimmed.toUpperCase();
    if (upper === 'TRUE' || upper === 'FALSE') return trimmed.toLowerCase();
    return trimmed;
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return trimmed;
  if (/^'(?:[^']|'')*'$/.test(trimmed)) return trimmed;
  if (/^\(.*\)$/.test(trimmed)) return trimmed;
  return quoteLiteral(trimmed, engine);
}
