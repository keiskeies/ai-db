import React, { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Copy, Trash2 } from 'lucide-react';
import type { ResultField } from '@aidb/core';
import { formatCell, truncate } from '../lib/format';
import { MAX_SORT_COLUMNS, moveActiveCell, resolveCellSubmit, toDisplayText, type GridNavKey, type SortRule } from '../lib/gridEditing';
import { useApp, type ContextMenuItem } from '../store';
import { t as tr } from '../i18n';

export interface DataGridProps {
  columns: ResultField[];
  rows: unknown[][];
  orderBy?: string;
  orderDir?: 'asc' | 'desc';
  /**
   * 完整多列排序状态（docs/36 §5.3 U-3）。传入时表头的方向箭头与次级序号以此为准，
   * orderBy/orderDir 仅作旧调用方的单列回退。上限 MAX_SORT_COLUMNS 列，与排序面板共用。
   */
  sorts?: SortRule[];
  /** 表头点击回调；additive 为 Shift+点击（追加次级排序列），普通点击为替换单列。 */
  onSort?: (column: string, additive: boolean) => void;
  editable?: boolean;
  /**
   * 提交单元格编辑。docs/28 B4.5：失败时返回错误串（保留编辑态、原地显示错误），成功返回 null。
   * docs/36 §5.1 U-1：value 为 null 表示用户显式「置为 NULL」，写回数据库 NULL；
   * 空白草稿不会走到这里（编辑层已拦截并原地提示）。
   */
  onCellEdit?: (rowIndex: number, columnIndex: number, value: string | null) => Promise<string | null> | string | null;
  onRowDelete?: (rowIndex: number) => void;
  newRowValues?: Record<number, string>;
  onNewRowChange?: (columnIndex: number, value: string) => void;
  /** 新行编辑时按 Esc 取消。 */
  onNewRowCancel?: () => void;
  selectedRows?: Set<number>;
  onToggleRow?: (rowIndex: number) => void;
  onToggleAll?: () => void;
  rowNumberStart?: number;
  textMode?: boolean;
  testId?: string;
  /** 双击一行时回调（如 Redis 键详情）。 */
  onRowActivate?: (rowIndex: number) => void;
  /** 不渲染的列名；回调仍用原始列下标。 */
  hiddenColumns?: string[];
  /** 用户已调整过宽度的列：列名 → 像素宽（docs/28 B4.4，由父组件按表持久化并回填）。 */
  columnWidths?: Record<string, number>;
  /** 调整列宽时回传「整张表」的列宽映射（列名→像素宽，含未动过的列的自然宽）；
   *  提供后每列表头出现拖拽把手。父组件按表持久化，切 fixed 布局时未列的列也不会塌成等宽。 */
  onColumnResize?: (widths: Record<string, number>) => void;
}

interface EditState {
  row: number;
  col: number;
  value: string;
  original: string;
  /** 单元格原始值（null 即数据库 NULL）：U-1 三态提交判定要区分「NULL→空草稿」与「有值→清空」。 */
  originalValue: unknown;
  /** docs/28 B4.5：提交失败后原地保留的错误，不再整表刷新；配 type/length/外键建议。 */
  error?: string;
  /** U-1：空白草稿被拦截时的原地提示（指向置 NULL 入口），区别于提交失败的 error。 */
  hint?: string;
}

/**
 * 编辑提交成功后的「刚改过」高亮驻留时长：2000ms。
 * 依据：① 必须明显长于一次点击→看结果的扫视（约 300~800ms），否则等于没闪；
 * ② 又必须短于用户改下一格的平均间隔，否则多格连改后满屏都是高亮，标记失去鉴别力；
 * ③ 与 toast 5s 自动消失同量级但不抢戏——这是位置标记，不是消息。2s 是两者折中。
 */
const EDITED_FLASH_MS = 2_000;

export function DataGrid({
  columns,
  rows,
  orderBy,
  orderDir,
  sorts,
  onSort,
  editable,
  onCellEdit,
  onRowDelete,
  newRowValues,
  onNewRowChange,
  onNewRowCancel,
  selectedRows,
  onToggleRow,
  onToggleAll,
  rowNumberStart = 0,
  textMode,
  onRowActivate,
  hiddenColumns,
  columnWidths,
  onColumnResize,
  testId = 'data-grid',
}: DataGridProps) {
  const [edit, setEdit] = useState<EditState | null>(null);
  // docs/36 §5.4 roving 焦点模型：焦点常驻 table 本身，aria-activedescendant 指向活动格。
  // 虚拟化下目标格可能压根没渲染，所以「聚焦」= 滚动到该格 + 画高亮框，而非 focus td。
  // active.col 是「可视列偏移」（隐藏列被排除，导航不会跳进隐藏列）。
  const [active, setActive] = useState<{ row: number; col: number } | null>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  // §5.5：编辑提交成功后的「刚改过」格集合与撤除定时器（row:col → timer）。
  const [editedCells, setEditedCells] = useState<Set<string>>(() => new Set());
  const flashTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = flashTimers.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    };
  }, []);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewHeight, setViewHeight] = useState(600);
  const [rowHeight, setRowHeight] = useState(30);
  const [headerHeight, setHeaderHeight] = useState(32);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [viewWidth, setViewWidth] = useState(1200);
  const [colState, setColState] = useState<{ key: string; widths: number[] }>({ key: '', widths: [] });
  // docs/28 B4.4：用户拖出的列宽。liveWidths 由父组件按表持久化回填（columnWidths），
  // 拖拽时先更新本地让表格即时变宽，同时回传父组件落库，刷新/重启后仍保留。
  const [liveWidths, setLiveWidths] = useState<Record<string, number>>(() => columnWidths ?? {});
  const dragRef = useRef<{ name: string; start: number; startWidth: number } | null>(null);
  useEffect(() => setLiveWidths(columnWidths ?? {}), [columnWidths]);
  const startResize = (name: string, e: React.MouseEvent) => {
    if (!onColumnResize) return;
    e.preventDefault();
    e.stopPropagation();
    const startWidth = liveWidths[name] ?? ((e.currentTarget as HTMLElement).offsetWidth || 160);
    // 拖拽开始先把「所有可见列」的自然宽快照进 liveWidths，切到 fixed 布局时
    // 未拖动的列才不会被塌成等宽；之后只改被拖的那列。
    const snapshot: Record<string, number> = { ...liveWidths };
    visibleColumns.forEach(({ col, index }) => {
      if (snapshot[col.name] !== undefined) return;
      const el = wrapRef.current?.querySelector(`th[data-grid-col="${index}"]`) as HTMLElement | null;
      snapshot[col.name] = el?.offsetWidth || startWidth;
    });
    setLiveWidths(snapshot);
    const dragStart = e.clientX;
    dragRef.current = { name, start: dragStart, startWidth };
    const clamp = (w: number) => Math.round(Math.min(900, Math.max(60, w)));
    const onMove = (ev: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      // 拖拽中只改本地，表格即时变宽；不落库，避免每次 mousemove 都写 localStorage。
      setLiveWidths((prev) => ({ ...prev, [d.name]: clamp(d.startWidth + (ev.clientX - d.start)) }));
    };
    const onUp = (ev: MouseEvent) => {
      const d = dragRef.current;
      dragRef.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      // 释放时落库一次：整张表的列宽映射（被拖列的新宽 + 其余列的快照自然宽）。
      if (d) onColumnResize({ ...snapshot, [d.name]: clamp(d.startWidth + (ev.clientX - dragStart)) });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };
  const inputRef = useRef<HTMLInputElement>(null);
  const visibleColumns = columns
    .map((col, index) => ({ col, index }))
    .filter(({ col }) => !hiddenColumns?.includes(col.name));
  const rowCount = rows.length;
  useEffect(() => {
    const wrap = wrapRef.current;
    if (wrap) wrap.scrollTop = 0;
    // 数据换了（切表/排序/过滤/行数变化）：旧的活动格坐标不再指向同一含义，作废。
    setActive(null);
  }, [rowCount]);
  /**
   * 列虚拟化（宽表 >40 列）：auto 布局下表格按列下标共享列宽，表体占位格会把表头列撑宽、
   * 测量随之失真，所以分两阶段——先按自然布局整列渲染一帧测出真实列宽，再切 table-layout: fixed
   * 把列宽锁在表头显式宽度上；此后表体只渲染横向窗口内的列，窗口外用占位格撑宽。
   * fixed 布局下列宽只由首行决定，长值靠 CSS ellipsis 截断，DOM 单元格数从 行×全部列 降到 行×可见列。
   */
  const colWindowed = visibleColumns.length > 40;
  /** 列名指纹：列集合变化时旧测量作废，回到 auto 布局重测，避免同列数换列时锁住旧宽。 */
  const colKey = visibleColumns.map(({ col }) => col.name).join('\n');
  const colWidths = colState.key === colKey ? colState.widths : [];
  useEffect(() => {
    const wrap = wrapRef.current;
    if (wrap) wrap.scrollLeft = 0;
  }, [colKey]);
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const sync = () => {
      setScrollTop(wrap.scrollTop);
      setViewHeight(wrap.clientHeight);
      setScrollLeft(wrap.scrollLeft);
      setViewWidth(wrap.clientWidth);
      const first = wrap.querySelector('tbody tr[data-testid^="grid-row-"]') as HTMLElement | null;
      const measuredRow = first?.offsetHeight ?? 0;
      if (measuredRow >= 20) setRowHeight((prev) => (Math.abs(prev - measuredRow) > 0.5 ? measuredRow : prev));
      const head = wrap.querySelector('thead') as HTMLElement | null;
      const measuredHead = head?.offsetHeight ?? 0;
      if (measuredHead > 0) setHeaderHeight((prev) => (Math.abs(prev - measuredHead) > 0.5 ? measuredHead : prev));
      if (colWindowed) {
        const heads = wrap.querySelectorAll('th[data-grid-col]');
        const widths = Array.from(heads, (h) => (h as HTMLElement).offsetWidth);
        setColState((prev) =>
          prev.key === colKey && prev.widths.length === widths.length && prev.widths.every((w, i) => Math.abs(w - widths[i]) < 1)
            ? prev
            : { key: colKey, widths },
        );
      }
    };
    sync();
    wrap.addEventListener('scroll', sync, { passive: true });
    const observer = new ResizeObserver(sync);
    observer.observe(wrap);
    return () => {
      wrap.removeEventListener('scroll', sync);
      observer.disconnect();
    };
  }, [rows, columns, hiddenColumns, colWindowed]);
  const windowed = rows.length > 200;
  const overscan = 8;
  const safeRowHeight = rowHeight >= 20 ? rowHeight : 27;
  const visibleStart = windowed ? Math.min(rows.length, Math.max(0, Math.floor(Math.max(0, scrollTop - headerHeight) / safeRowHeight) - overscan)) : 0;
  const visibleCount = windowed ? Math.ceil(viewHeight / safeRowHeight) + overscan * 2 : rows.length;
  const visibleEnd = windowed ? Math.min(rows.length, visibleStart + visibleCount) : rows.length;
  const renderedRows = rows.slice(visibleStart, visibleEnd);

  const colMeasured = colWindowed && colWidths.length === visibleColumns.length;
  let colStart = 0;
  let colEnd = visibleColumns.length;
  if (colMeasured) {
    const colOverscanPx = 240;
    const from = Math.max(0, scrollLeft - colOverscanPx);
    const to = scrollLeft + viewWidth + colOverscanPx;
    let acc = 0;
    colStart = visibleColumns.length;
    colEnd = visibleColumns.length;
    for (let i = 0; i < colWidths.length; i += 1) {
      const next = acc + colWidths[i];
      if (colStart === visibleColumns.length && next > from) colStart = i;
      if (acc >= to) {
        colEnd = i;
        break;
      }
      acc = next;
    }
  }
  const renderedColumns = visibleColumns.slice(colStart, colEnd);
  const columnSpan = visibleColumns.length + 1 + (onToggleRow ? 1 : 0) + (onRowDelete ? 1 : 0);
  /** 用户调整过列宽（docs/28 B4.4）：auto 布局下 td 会覆盖 th 宽，须切到 fixed 才锁得住。
   *  窗口化（>40 列）的表本来就走 fixed，不在这里重复处理。 */
  const hasUserWidths = Object.keys(liveWidths).length > 0;
  const userLayout = hasUserWidths && !colWindowed;
  /** fixed 布局的表格总宽 = 各固定列 CSS 宽 + 实测数据列宽之和（与表头显式宽度一致）。 */
  const fixedTotal = colMeasured ? 38 + (onToggleRow ? 30 : 0) + colWidths.reduce((a, b) => a + b, 0) + (onRowDelete ? 40 : 0) : 0;
  const spacer = (height: number) => (
    <tr className="grid-spacer" role="presentation">
      <td colSpan={columnSpan} style={{ height, padding: 0, border: 0 }} role="presentation" />
    </tr>
  );
  /** fixed 布局下单个 td 只占一个列槽，窗口外的列必须用 colSpan 横跨，宽度由表头列宽决定。
   *  背景/边框交给 CSS：内联 transparent 会盖掉 tr:hover / tr.selected 的整行底色。 */
  const colSpacer = (span: number, key: string) =>
    span > 0 ? <td key={key} colSpan={span} role="presentation" style={{ padding: 0 }} /> : null;

  /** 活动格元素 id（aria-activedescendant 的指向目标；虚拟化下格可能不在 DOM 里）。 */
  const cellId = (rowIndex: number, colIndex: number) => `${testId}-c-${rowIndex}-${colIndex}`;

  /**
   * 键盘导航的滚动跟随（§5.4 红线：虚拟化窗口必须跟着焦点走）。
   * 纵向按行号 × 行高直算（spacer 占位模型下行的内容位置就是 row×rowHeight）；
   * 横向仅在列已测量（fixed 布局）时累计列宽计算，未测量时列少无需滚动。
   */
  const scrollToCell = (row: number, colOffset: number) => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const rowTop = row * safeRowHeight;
    if (rowTop < wrap.scrollTop) wrap.scrollTop = rowTop;
    else if (rowTop + safeRowHeight > wrap.scrollTop + wrap.clientHeight - headerHeight) {
      wrap.scrollTop = rowTop + safeRowHeight - wrap.clientHeight + headerHeight;
    }
    if (colMeasured) {
      // 数据列左缘 = 行号列 38 + 勾选列 30（有勾选时），与 fixedTotal 的口径一致。
      let left = 38 + (onToggleRow ? 30 : 0);
      for (let i = 0; i < colOffset; i += 1) left += colWidths[i] ?? 0;
      const right = left + (colWidths[colOffset] ?? 0);
      if (left < wrap.scrollLeft) wrap.scrollLeft = left;
      else if (right > wrap.scrollLeft + wrap.clientWidth) wrap.scrollLeft = right - wrap.clientWidth;
    }
  };

  /** 焦点只走「可视列」：隐藏列被排除，活动列是可视偏移。 */
  const moveActive = (key: GridNavKey, ctrl: boolean) => {
    if (!active) return false;
    const next = moveActiveCell(active, key, { rows: rows.length, cols: visibleColumns.length }, ctrl);
    if (!next) return false;
    if (next.row !== active.row || next.col !== active.col) {
      setActive(next);
      scrollToCell(next.row, next.col);
    }
    return true;
  };

  /** Enter/F2 进入编辑；可选初值（Ctrl+V 用剪贴板内容预填草稿，仍需 Enter 确认才落库）。 */
  const beginEditFromKeyboard = (row: number, colIndex: number, preset?: string) => {
    if (!editable || !onCellEdit) return;
    const raw = rows[row]?.[colIndex];
    const value = preset ?? toDisplayText(raw);
    setEdit({ row, col: colIndex, value, original: toDisplayText(raw), originalValue: raw });
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTableElement>) => {
    // 编辑中的按键由单元格 input 自理（那里有 Enter/Esc/Ctrl+Shift+N），不双重处理。
    if (edit) return;
    if (event.nativeEvent.isComposing) return;
    const ctrl = event.ctrlKey || event.metaKey;
    if (ctrl && event.key.toLowerCase() === 'c') {
      if (!active) return;
      const colIndex = visibleColumns[active.col]?.index;
      if (colIndex === undefined) return;
      const v = rows[active.row]?.[colIndex];
      const text = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
      void navigator.clipboard.writeText(text).catch(() => undefined);
      event.preventDefault();
      return;
    }
    if (ctrl && event.key.toLowerCase() === 'v') {
      if (!active || !editable || !onCellEdit) return;
      const colIndex = visibleColumns[active.col]?.index;
      if (colIndex === undefined) return;
      event.preventDefault();
      // 剪贴板读取失败（权限/无文本）就只是不开编辑态，绝不清空原值。
      void navigator.clipboard.readText()
        .then((text) => {
          if (text) beginEditFromKeyboard(active.row, colIndex, text);
        })
        .catch(() => undefined);
      return;
    }
    if (event.key === 'Enter' || event.key === 'F2') {
      if (!active) return;
      const colIndex = visibleColumns[active.col]?.index;
      if (colIndex === undefined) return;
      event.preventDefault();
      beginEditFromKeyboard(active.row, colIndex);
      return;
    }
    let key: GridNavKey | null = null;
    if (event.key === 'ArrowUp') key = 'ArrowUp';
    else if (event.key === 'ArrowDown') key = 'ArrowDown';
    else if (event.key === 'ArrowLeft') key = 'ArrowLeft';
    else if (event.key === 'ArrowRight') key = 'ArrowRight';
    else if (event.key === 'Home') key = 'Home';
    else if (event.key === 'End') key = 'End';
    // Tab 只在「已经进了格子」时接管：没激活任何格时按 Tab 还能正常跳出网格，
    // 不制造键盘牢笼（这是 roving tabindex 的通行做法）。
    else if (event.key === 'Tab' && active) key = event.shiftKey ? 'TabBack' : 'Tab';
    if (!key) return;
    if (moveActive(key, ctrl)) event.preventDefault();
  };

  /** §5.5：点亮「刚改过」格（启用 app.css 的 td.edited 内嵌强调条），EDITED_FLASH_MS 后撤除。 */
  const flashEdited = (row: number, col: number) => {
    const id = `${row}:${col}`;
    const prev = flashTimers.current.get(id);
    if (prev) clearTimeout(prev);
    setEditedCells((prevSet) => (prevSet.has(id) ? prevSet : new Set(prevSet).add(id)));
    flashTimers.current.set(
      id,
      setTimeout(() => {
        flashTimers.current.delete(id);
        setEditedCells((prevSet) => {
          if (!prevSet.has(id)) return prevSet;
          const next = new Set(prevSet);
          next.delete(id);
          return next;
        });
      }, EDITED_FLASH_MS),
    );
  };

  const beginEdit = (row: number, col: number) => {
    if (!editable || !onCellEdit) return;
    const raw = rows[row]?.[col];
    const value = toDisplayText(raw);
    setEdit({ row, col, value, original: value, originalValue: raw });
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  /** 编辑结束（提交成功/无改动关闭/Esc）后把焦点还给表并把活动格定在刚才那格。 */
  const endEditAndRefocus = (row: number, col: number) => {
    const off = visibleColumns.findIndex((vc) => vc.index === col);
    if (off !== -1) setActive({ row, col: off });
    setTimeout(() => tableRef.current?.focus({ preventScroll: true }), 0);
  };

  /** nullify=true：用户显式置 NULL（按钮/Ctrl+Shift+N），提交写数据库 NULL。 */
  const commit = async (nullify = false) => {
    if (!edit) return;
    const current = edit;
    if (!onCellEdit) {
      setEdit(null);
      return;
    }
    const submit = resolveCellSubmit(current.originalValue, current.value, nullify);
    // 无改动直接关编辑态；但提交失败后重试（值未再改）要放行，走下面的重交路径。
    if (submit.action === 'noop' && !current.error) {
      setEdit(null);
      return;
    }
    if (submit.action === 'empty-blocked') {
      // 服务端对空串按列类型转换（日期/数字→NULL）会静默改写数据，编辑层就地拦截，
      // 不弹全局 toast：错误跟着单元格走，用户不用在 toast 消失前读懂它（docs/36 §5.1）。
      setEdit({ ...current, hint: tr('空值不会提交：点「置为 NULL」或 Ctrl+Shift+N 写入 NULL'), error: undefined });
      return;
    }
    const value = submit.action === 'submit' ? submit.value : current.value;
    try {
      const error = await onCellEdit(current.row, current.col, value as string | null);
      // 成功：清除编辑态；失败：原地保留编辑态并展示原始错误，不整表刷新（B4.5）。
      if (!error) flashEdited(current.row, current.col);
      setEdit(error ? { ...current, error, hint: undefined } : null);
    } catch (err: any) {
      setEdit({ ...current, error: err?.message ?? String(err), hint: undefined });
    }
  };

  return (
    <div className={`grid-wrap ${textMode ? 'text-mode' : ''}`} ref={wrapRef}>
      <table
        className="data-grid"
        data-testid={testId}
        // §5.4：role=grid + roving focus（tabIndex 0，焦点常驻表，activedescendant 指格）。
        // td/tr 用原生表格元素不改——e2e 的 grid-row-*/td.editing 全建立在原生结构上。
        role="grid"
        aria-label={tr("数据网格")}
        tabIndex={0}
        ref={tableRef}
        onKeyDown={onKeyDown}
        onFocus={() => {
          // 首次 Tab 进表：没有活动格就落在左上格，方向键立刻可用。
          // 编辑态的焦点在单元格 input 上（React onFocus 会冒泡到这里），不要抢设活动格。
          if (!active && !edit && rows.length > 0 && visibleColumns.length > 0) setActive({ row: 0, col: 0 });
        }}
        aria-activedescendant={active ? cellId(active.row, visibleColumns[active.col]?.index ?? -1) : undefined}
        style={
          colMeasured
            ? { tableLayout: 'fixed', width: fixedTotal }
            : userLayout
              ? { tableLayout: 'fixed' }
              : undefined
        }
      >
        <thead>
          <tr>
            <th className="grid-rowno">#</th>
            {onToggleRow ? (
              <th className="grid-select">
                <input
                  type="checkbox"
                  aria-label={tr("全选当前行")}
                  checked={rows.length > 0 && (selectedRows?.size ?? 0) === rows.length}
                  onChange={() => onToggleAll?.()}
                />
              </th>
            ) : null}
            {visibleColumns.map(({ col, index }, colOffset) => {
              // U-3：多列状态存在时以 sorts 为准（方向 + 次级序号）；旧调用方没传 sorts 时
              // 回退 orderBy/orderDir 单列语义，行为与改造前一致。
              const sortIndex = sorts ? sorts.findIndex((rule) => rule.column === col.name) : -1;
              const active = sorts ? sortIndex !== -1 : orderBy === col.name;
              const activeDir = sorts && sortIndex !== -1 ? sorts[sortIndex].dir : orderDir;
              const userWidth = liveWidths[col.name];
              const thStyle: React.CSSProperties | undefined = colMeasured
                ? { width: userWidth ?? colWidths[colOffset] }
                : userWidth
                  ? { width: userWidth }
                  : undefined;
              return (
                <th
                  key={`${col.name}_${index}`}
                  data-grid-col={index}
                  className={onSort ? 'sortable' : ''}
                  style={thStyle}
                  // §5.4：表头键盘可达——可聚焦 + Enter/Space 触发排序；aria-sort 播报当前方向。
                  aria-sort={active ? (activeDir === 'desc' ? 'descending' : 'ascending') : undefined}
                  tabIndex={onSort ? 0 : undefined}
                  onKeyDown={
                    onSort
                      ? (event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            onSort(col.name, event.shiftKey);
                          }
                        }
                      : undefined
                  }
                  onClick={(event) => onSort?.(col.name, event.shiftKey)}
                  title={
                    onSort
                      ? `${col.type ? `${col.name} · ${col.type}` : col.name} · ${tr('Shift+点击追加排序列')}`
                      : col.type
                        ? `${col.name} · ${col.type}`
                        : col.name
                  }
                >
                  {col.name}
                  {col.type ? <span className="th-type">{col.type}</span> : null}
                  {active ? (
                    <span className="sort">
                      {activeDir === 'desc' ? <ArrowDown size={10} /> : <ArrowUp size={10} />}
                      {/* 次级排序列标序号：两列箭头同形时不看顺序根本分不出主次（U-3） */}
                      {sorts && sorts.length > 1 && sortIndex !== -1 ? <span className="sort-rank">{sortIndex + 1}</span> : null}
                    </span>
                  ) : null}
                  {onColumnResize ? (
                    <span
                      className="col-resize"
                      onMouseDown={(e) => startResize(col.name, e)}
                      onClick={(e) => e.stopPropagation()}
                      title={tr("拖动调整列宽")}
                      data-testid={`col-resize-${index}`}
                    />
                  ) : null}
                </th>
              );
            })}
            {onRowDelete ? <th className="row-actions" /> : null}
          </tr>
        </thead>
        <tbody>
          {newRowValues ? (
            <tr>
              <td className="grid-rowno" />
              {onToggleRow ? <td className="grid-select" /> : null}
              {colSpacer(colStart, 'new-left')}
              {renderedColumns.map(({ col, index }) => (
                <td key={`new_${col.name}`} className="new-row" role="gridcell">
                  <input
                    className="mono"
                    value={newRowValues[index] ?? ''}
                    placeholder={col.name}
                    onChange={(e) => onNewRowChange?.(index, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') onNewRowCancel?.();
                    }}
                  />
                </td>
              ))}
              {colSpacer(visibleColumns.length - colEnd, 'new-right')}
              {onRowDelete ? <td className="row-actions new-row" /> : null}
            </tr>
          ) : null}
          {visibleStart > 0 ? spacer(visibleStart * safeRowHeight) : null}
          {/*
            行号 key 约束（记录型，勿删）：
            `key={rowIndex}`，`rowIndex = visibleStart + offset` 是按「可视窗口内的行位置」命名的，
            并非行的稳定主键。它仅在数据更新（增删行/排序/过滤）后调用方重置可见窗口时保持稳定——
            本组件已内置兜底：`rowCount` 变化时把滚动位重置到 0（见上方 useEffect）；若有调用方
            **原地增删/重排数据而不改变行数**（如原地 splice 后不换引用、排序/过滤在原数组上做），
            行号会偏移，导致编辑/选择落到错行，此时调用方必须在数据变更后自行重置窗口
            （设置可见窗口起点或触发 rows 引用替换），否则会串位。
          */}
          {renderedRows.map((row, offset) => {
            const rowIndex = visibleStart + offset;
            return (
            <tr
              key={rowIndex}
              data-testid={`grid-row-${rowIndex}`}
              className={selectedRows?.has(rowIndex) ? 'selected' : undefined}
              onDoubleClick={onRowActivate ? () => onRowActivate(rowIndex) : undefined}
              style={onRowActivate ? { cursor: 'pointer' } : undefined}
            >
              <td className="grid-rowno">{rowNumberStart + rowIndex + 1}</td>
              {onToggleRow ? (
                <td className="grid-select">
                  <input
                    type="checkbox"
                    aria-label={`${tr("选择第 {0} 行", [rowNumberStart + rowIndex + 1])}`}
                    checked={selectedRows?.has(rowIndex) ?? false}
                    onChange={() => onToggleRow(rowIndex)}
                  />
                </td>
              ) : null}
              {colSpacer(colStart, `left_${rowIndex}`)}
              {renderedColumns.map(({ col, index: colIndex }) => {
                const value = row[colIndex];
                const formatted = formatCell(value);
                const display = textMode && formatted.kind === 'null' ? '(Null)' : formatted.text;
                const editing = edit?.row === rowIndex && edit?.col === colIndex;
                // 完整值（不截断）只在用户主动复制/编辑时才 stringify，避免每帧渲染全量序列化。
                const rawText = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
                return (
                  <td
                    key={`${col.name}_${colIndex}`}
                    id={cellId(rowIndex, colIndex)}
                    role="gridcell"
                    // §5.4：单击把活动格定在这里（不抢焦点——焦点留在 table 上，
                    // 双击进编辑的原路径完全不变）；§5.5：提交成功的格短暂点亮 edited。
                    aria-selected={active?.row === rowIndex && visibleColumns[active.col]?.index === colIndex}
                    onClick={() => {
                      if (edit) return; // 编辑态内的点击是编辑操作的一部分（选中文字等），不重设活动格
                      const off = visibleColumns.findIndex((vc) => vc.index === colIndex);
                      if (off !== -1) {
                        setActive({ row: rowIndex, col: off });
                        // 单击非聚焦元素后焦点会落到 body：不主动把焦点收回 table，
                        // 「点一格再用方向键逛」的手感就没了。preventScroll 防止焦点滚动
                        // 打架——滚动位置由 scrollToCell 统一管。
                        tableRef.current?.focus({ preventScroll: true });
                      }
                    }}
                    className={`${formatted.kind === 'null' ? 'null' : ''} ${formatted.kind === 'number' ? 'num' : ''} ${editing ? 'editing' : ''} ${editedCells.has(`${rowIndex}:${colIndex}`) ? 'edited' : ''}`}
                    title={truncate(display, 1024)}
                    onDoubleClick={() => beginEdit(rowIndex, colIndex)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      const cell = formatted.kind === 'null' ? '' : rawText;
                      const line = row.map((item) => (item === null || item === undefined ? '' : typeof item === 'object' ? JSON.stringify(item) : String(item))).join('	');
                      const items: ContextMenuItem[] = [
                        { label: tr("复制「{0}」", [col.name]), icon: <Copy size={12} />, onClick: () => void navigator.clipboard.writeText(cell).catch(() => undefined) },
                        { label: tr("复制整行（制表符分隔）"), onClick: () => void navigator.clipboard.writeText(line).catch(() => undefined) },
                        { label: tr("复制列名"), onClick: () => void navigator.clipboard.writeText(col.name).catch(() => undefined) },
                      ];
                      if (editable) {
                        items.push({ label: tr("编辑此单元格"), onClick: () => beginEdit(rowIndex, colIndex) });
                      }
                      useApp.getState().openContextMenu(event.clientX, event.clientY, items);
                    }}
                  >
                    {editing ? (
                      <div className={`cell-editor${edit.error ? ' cell-error' : ''}`}>
                        <input
                          ref={inputRef}
                          value={edit.value}
                          onChange={(e) => setEdit({ ...edit, value: e.target.value, error: undefined, hint: undefined })}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void commit();
                            if (e.key === 'Escape') {
                              setEdit(null);
                              endEditAndRefocus(edit.row, edit.col);
                            }
                            // Ctrl+Shift+N 置为 NULL（docs/36 §5.1）。App.tsx 全局键表的
                            // `key === 'n'` 分支不看 shiftKey，Ctrl+Shift+N 会命中「新建连接」；
                            // React 的事件委托挂在根容器上，preventDefault 挡不住事件继续
                            // 冒泡到 window 监听器，必须 stopPropagation 掐断。
                            // 输入法组合中不触发，避免中文输入误写 NULL。
                            if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'n' && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              e.stopPropagation();
                              void commit(true);
                            }
                          }}
                          onBlur={() => void commit()}
                        />
                        {/* 置 NULL 入口（U-1）：mousedown preventDefault 保住输入焦点，
                            否则点击先触发 input blur→commit 关掉编辑态，按钮等于永远点不到。 */}
                        <div className="cell-editor-bar">
                          <button
                            type="button"
                            className="btn micro"
                            title={tr('置为 NULL（Ctrl+Shift+N）')}
                            data-testid="cell-set-null"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => void commit(true)}
                          >
                            NULL
                          </button>
                        </div>
                        {edit.hint ? <div className="cell-hint" data-testid="cell-null-hint">{edit.hint}</div> : null}
                        {edit.error ? <div className="cell-error-hint">{edit.error}</div> : null}
                      </div>
                    ) : (
                      display
                    )}
                  </td>
                );
              })}
              {colSpacer(visibleColumns.length - colEnd, `right_${rowIndex}`)}
              {onRowDelete ? (
                <td className="row-actions">
                  <button className="icon-btn danger" title="delete row" onClick={() => onRowDelete(rowIndex)}>
                    <Trash2 size={12} />
                  </button>
                </td>
              ) : null}
            </tr>
            );
          })}
          {visibleEnd < rows.length ? spacer((rows.length - visibleEnd) * safeRowHeight) : null}
        </tbody>
      </table>
      {!rows.length ? <div className="empty-state" style={{ padding: 30 }}>{tr("没有数据")}</div> : null}
    </div>
  );
}
