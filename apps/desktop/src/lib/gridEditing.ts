/**
 * 数据网格编辑/排序的纯逻辑（docs/36 §5.1 U-1 / §5.3 U-3）。
 * 抽成独立模块的唯一理由是可单测性：状态迁移和提交判定此前内联在
 * DataView/DataGrid 组件里，Shift+点击、置 NULL、空串拦截这些规则
 * 一旦改动静默破坏 e2e 红线（orderBy/orderDir 的 csv 编码、cell-undo）无人察觉。
 */

/** 单条排序规则；与 store/DataView 的 sorts 状态、排序面板草稿同形。 */
export interface SortRule { column: string; dir: 'asc' | 'desc'; }

/** 排序面板与 Shift+点击共用的列数上限（docs/36 §5.3：与既有排序面板 slice(0,3) 对齐）。 */
export const MAX_SORT_COLUMNS = 3;

/**
 * 表头点击的排序状态迁移（U-3）：
 * - 同列（无论是否 Shift）：asc → desc → 移除，与单列时代的行为一致；
 * - 异列普通点击：替换为单列 asc（业界直觉：普通点击永远只按这一列排）；
 * - 异列 Shift+点击：追加为次级排序列；已满 MAX_SORT_COLUMNS 列时不追加，
 *   由调用方提示封顶（capped=true），返回原数组让 React 跳过重渲染。
 */
export function nextSorts(prev: SortRule[], column: string, additive: boolean): { sorts: SortRule[]; capped: boolean } {
  const index = prev.findIndex((rule) => rule.column === column);
  if (index !== -1) {
    const current = prev[index];
    if (current.dir === 'asc') {
      const next = prev.slice();
      next[index] = { column, dir: 'desc' };
      return { sorts: next, capped: false };
    }
    return { sorts: prev.filter((rule) => rule.column !== column), capped: false };
  }
  if (!additive) return { sorts: [{ column, dir: 'asc' }], capped: false };
  if (prev.length >= MAX_SORT_COLUMNS) return { sorts: prev, capped: true };
  return { sorts: [...prev, { column, dir: 'asc' }], capped: false };
}

/**
 * 单元格编辑提交判定（U-1）。三态：
 * - noop：没有任何要写的东西（值没变，或「置 NULL」但原值本来就是 NULL）；
 * - submit：要写回 value（string 或显式 null）；
 * - empty-blocked：草稿是空白且用户没有显式置 NULL——服务端对空串按列类型
 *   转换（日期/数字→NULL）会静默改写用户数据，必须拦下并指向置 NULL 入口。
 * originalValue 传「单元格原始值」（null 表示数据库 NULL），不是显示文本。
 */
export type CellSubmit =
  | { action: 'noop' }
  | { action: 'submit'; value: unknown }
  | { action: 'empty-blocked' };

export function resolveCellSubmit(originalValue: unknown, draft: string, nullRequested: boolean): CellSubmit {
  const originalIsNull = originalValue === null || originalValue === undefined;
  if (nullRequested) return originalIsNull ? { action: 'noop' } : { action: 'submit', value: null };
  const originalText = toDisplayText(originalValue);
  if (draft === originalText) return { action: 'noop' };
  if (draft.trim() === '') return { action: 'empty-blocked' };
  return { action: 'submit', value: draft };
}

/** 数据库值 → 编辑框文本：与 DataGrid.beginEdit / DataView.draftOfRow 的映射保持一致。 */
export function toDisplayText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * 表单视图按列 diff（U-1 表单侧）。规则与单元格编辑一致：
 * - nulls[name] 为真：显式置 NULL——原值已是 NULL 则跳过（无改动），否则写 null；
 * - 未勾选：草稿与原文本不同且非空白才提交（空串按「未编辑」处理，防止日期/数字列被静默写成 NULL）；
 * - skip(name) 为真的列（主键）永远不参与。
 * 返回「列名 → 要写的值」映射；空对象即「没有改动」。
 */
export function resolveFormChanges(
  original: Record<string, unknown>,
  draft: Record<string, string>,
  nulls: Record<string, boolean>,
  skip: (column: string) => boolean,
): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  for (const name of Object.keys(original)) {
    if (skip(name)) continue;
    const raw = original[name];
    const rawIsNull = raw === null || raw === undefined;
    if (nulls[name]) {
      if (!rawIsNull) changes[name] = null;
      continue;
    }
    const next = draft[name] ?? '';
    if (next !== toDisplayText(raw) && next.trim() !== '') changes[name] = next;
  }
  return changes;
}

/**
 * 网格键盘导航（docs/36 §5.4）的一步移动：纯函数，供组件与单测共用。
 * 坐标全部是「可视网格坐标」——行 ∈ [0, rows)，列 ∈ [0, cols)（cols 已排除隐藏列）。
 * rows/cols 为 0 时返回 null（空网格没什么可聚焦的）。所有移动都夹紧在边界内
 * （不越界回绕，Tab 例外：Tab 沿「本行→下一行」阅读顺序换行，与表格软件一致）。
 */
export type GridNavKey =
  | 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight'
  | 'Home' | 'End' | 'Tab' | 'TabBack';

export function moveActiveCell(
  current: { row: number; col: number },
  key: GridNavKey,
  bounds: { rows: number; cols: number },
  ctrl = false,
): { row: number; col: number } | null {
  const { rows, cols } = bounds;
  if (rows <= 0 || cols <= 0) return null;
  const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));
  switch (key) {
    case 'ArrowUp': return { row: clamp(current.row - 1, rows - 1), col: current.col };
    case 'ArrowDown': return { row: clamp(current.row + 1, rows - 1), col: current.col };
    case 'ArrowLeft': return { row: current.row, col: clamp(current.col - 1, cols - 1) };
    case 'ArrowRight': return { row: current.row, col: clamp(current.col + 1, cols - 1) };
    case 'Home': return ctrl ? { row: 0, col: 0 } : { row: current.row, col: 0 };
    case 'End': return ctrl ? { row: rows - 1, col: cols - 1 } : { row: current.row, col: cols - 1 };
    // Tab 走到最后一格（或 Shift+Tab 走到第一格）返回 null：调用方据此放行原生 Tab，
    // 让焦点离开网格——roving 焦点模型里整个网格只占一个 Tab 站，绝不能做成键盘牢笼。
    case 'Tab':
      if (current.col + 1 < cols) return { row: current.row, col: current.col + 1 };
      return current.row + 1 < rows ? { row: current.row + 1, col: 0 } : null;
    case 'TabBack':
      if (current.col > 0) return { row: current.row, col: current.col - 1 };
      return current.row > 0 ? { row: current.row - 1, col: cols - 1 } : null;
  }
}
