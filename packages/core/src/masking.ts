/**
 * 敏感列遮罩（docs/28 B4.3）。
 *
 * 连接可配置 `maskColumns`，这些列的值在网格、导出、Agent 结果三处必须用
 * 同一种方式脱敏，否则「网格看着是 ••••、导出却是明文」会漏数据。
 * 这里给出唯一的遮罩实现，三个消费点共用，保证三处一致。
 *
 * 纯函数、无副作用，便于单测；列名大小写不敏感（SQL 引擎列名约定不一）。
 */

export const MASKED_VALUE = '••••';

/** 归一化列名集合：小写 + 去空格，供 O(1) 判断某列是否敏感。 */
export function maskColumnSet(names: readonly string[] | undefined | null): Set<string> {
  if (!names || !names.length) return new Set();
  return new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean));
}

/** 按列位置算出「哪些列要遮罩」的布尔表，与 columns 对齐。 */
export function maskPositions(columns: ReadonlyArray<{ name: string }>, sensitive: Set<string>): boolean[] {
  return columns.map((col) => sensitive.has(col.name.trim().toLowerCase()));
}

/**
 * 对位置化的结果集（columns + rows: unknown[][]）原地返回脱敏副本。
 * 命中列且值非 null/undefined 时替换为 ••••；null/undefined 保留（空值本就无泄密）。
 * 不改动入参，返回新数组，避免缓存/历史结果被二次改写。
 */
export function maskResultSet<T extends ReadonlyArray<{ name: string }>>(
  columns: T,
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
  sensitive: Set<string>,
): unknown[][] {
  if (!sensitive.size || !rows.length) return rows.map((row) => [...row]);
  const positions = maskPositions(columns, sensitive);
  const anyMasked = positions.some(Boolean);
  if (!anyMasked) return rows.map((row) => [...row]);
  return rows.map((row) => row.map((value, index) => (positions[index] && value != null ? MASKED_VALUE : value)));
}

/** 便利入口：从连接的 maskColumns 直接对结果集脱敏。 */
export function maskByConnection(
  connection: { maskColumns?: readonly string[] },
  columns: ReadonlyArray<{ name: string }>,
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
): unknown[][] {
  return maskResultSet(columns, rows, maskColumnSet([...(connection.maskColumns ?? [])]));
}
