import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  ChevronDown,
  ClipboardCopy,
  ClipboardPaste,
  Columns3,
  CopyPlus,
  Download,
  Filter,
  ListFilter,
  Plus,
  Printer,
  RefreshCw,
  Rows3,
  Search,
  Table2,
  Trash2,
  Type,
  Upload,
  Wrench,
  X,
} from 'lucide-react';
import { quoteIdent, quoteLiteral, writesLineProtocol, type TableInfo } from '@aidb/core';
import { api, type DataPage } from '../lib/api';
import { deliverExport } from '../lib/exportDelivery';
import { useApp, type Tab } from '../store';
import { DataGrid } from './DataGrid';
import { askConfirm } from './AskDialog';
import { LineProtocolPanel } from './LineProtocolPanel';
import { EmptyState, ErrorState, LoadingState, Modal, Option, Select, Spinner } from './ui';
import { formatDuration } from '../lib/format';
import { MAX_SORT_COLUMNS, nextSorts, resolveFormChanges } from '../lib/gridEditing';
import { jsonToCsv, xmlToCsv } from '../lib/importConvert';
import { xlsxToCsv } from '../lib/xlsx';
import { xlsToCsv } from '../lib/biff';
import { t as tr } from '../i18n';

type DataTab = Extract<Tab, { kind: 'data' }>;

function parseCsvPreview(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += char;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === delimiter) {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (rows.length >= 60) break;
    } else if (char !== '\r') field += char;
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((item) => item.some((value) => value.trim() !== ''));
}

interface ImportDraft {
  name: string;
  csv: string;
  delimiter: string;
  hasHeader: boolean;
  rows: string[][];
  mapping: Record<string, number>;
}

/**
 * 表数据页缓存：DataView 在页签切换时整体卸载重挂，
 * 行数据原本只活在组件局部 state 里，切回就整页 loading 重新查询。
 * 这个模块级 LRU 让「切回即秒开」：首帧直接渲染缓存，后台用相同条件的完整查询
 * （含 COUNT，总数一并刷新）静默 revalidate，成功替换、失败保留缓存并在页脚提示。
 * 容量 12 页（每页几十到几百行，量级可控），访问即提升为最新。
 */
const PAGE_CACHE_LIMIT = 12;
/** 数据页默认每页行数；必须与组件里 limit 的初值一致，否则首帧缓存键对不上。 */
const DEFAULT_PAGE_LIMIT = 100;
const pageCache = new Map<string, DataPage>();

function pageCacheKey(
  connectionId: string,
  database: string | undefined,
  table: string,
  limit: number,
  offset: number,
  sorts: Array<{ column: string; dir: string }>,
  where: string,
): string {
  return [connectionId, database ?? '', table, limit, offset, sorts.map((s) => `${s.column}:${s.dir}`).join(','), where].join('\u0000');
}

function cacheGet(key: string): DataPage | null {
  const hit = pageCache.get(key);
  if (!hit) return null;
  pageCache.delete(key);
  pageCache.set(key, hit);
  return hit;
}

function cachePut(key: string, value: DataPage): void {
  pageCache.delete(key);
  pageCache.set(key, value);
  while (pageCache.size > PAGE_CACHE_LIMIT) {
    const oldest = pageCache.keys().next();
    if (oldest.done) break;
    pageCache.delete(oldest.value);
  }
}

/** 数据变更后作废该表所有页：行数、分页偏移与总数都可能变，下次必须完整重查。 */
function invalidateTableCache(connectionId: string, database: string | undefined, table: string): void {
  const prefix = [connectionId, database ?? '', table].join('\u0000');
  for (const key of [...pageCache.keys()]) if (key.startsWith(prefix)) pageCache.delete(key);
}

export function DataView({ tab }: { tab: DataTab }) {
  const t = useApp((s) => s.t);
  const schemas = useApp((s) => s.schemas[tab.connectionId]);
  const connections = useApp((s) => s.connections);
  const notify = useApp((s) => s.notify);
  const openDesign = useApp((s) => s.openDesign);
  const loadSchema = useApp((s) => s.loadSchema);
  const printRequested = useApp((s) => s.printRequested);
  const consumePrint = useApp((s) => s.consumePrint);
  const persistHiddenColumns = useApp((s) => s.setHiddenColumns);
  const persistColumnWidths = useApp((s) => s.setColumnWidths);
  const resetColumnLayout = useApp((s) => s.resetColumnLayout);
  // columnKey 必须先于任何引用它的 selector 初始化，压缩器重排时也会先赋值。
  const columnKey = `${tab.connectionId}:${tab.database ?? ''}:${tab.table}`;
  const storedColumnWidths = useApp((s) => s.columnWidths[columnKey]);
  const openContextMenu = useApp((s) => s.openContextMenu);

  const conn = connections.find((c) => c.id === tab.connectionId);
  const tableInfo: TableInfo | undefined = useMemo(() => {
    for (const schema of schemas ?? []) {
      if (tab.database && schema.name !== tab.database && conn?.engine !== 'postgresql') continue;
      const found = schema.tables.find((tbl) => tbl.name === tab.table);
      if (found) return found;
    }
    return (schemas ?? []).flatMap((s) => s.tables).find((tbl) => tbl.name === tab.table);
  }, [schemas, tab.database, tab.table]);

  const pkColumns = useMemo(() => (tableInfo?.columns ?? []).filter((c) => c.primaryKey), [tableInfo]);
  const writable = !conn?.readonly;
  const canEdit = pkColumns.length > 0 && writable;
  const canLineProtocol = conn ? writesLineProtocol(conn.engine) : false;
  const [lineOpen, setLineOpen] = useState(false);

  // 首帧缓存键：limit/offset/sorts 的初值与下面 useState 初值必须一致，否则切回时命不中。
  const initialCacheKey = pageCacheKey(
    tab.connectionId,
    tab.database,
    tab.table,
    DEFAULT_PAGE_LIMIT,
    0,
    [],
    useApp.getState().filterStates[columnKey]?.applied ?? '',
  );
  // 切表首帧仍展示整页 loading 而非直接甩缓存：加载指示是「已切换并重载」的可见反馈。
  // 缓存的价值在别处：revalidate 直接用缓存行先渲染（loading 因此只闪一下）、
  // 请求带 COUNT 校准总数，失败时保留缓存数据并在页脚标注过期。
  const [page, setPage] = useState<DataPage | null>(() => cacheGet(initialCacheKey));
  const [loading, setLoading] = useState(true);
  // 「切换中」= 本组件挂载后的第一次 load 尚未落地；仅它触发整页 loading 遮蔽网格，
  // 同表内翻页/排序/写后刷新仍是旧数据原地等待，不闪整页。
  const [switching, setSwitching] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // 后台 revalidate 失败但缓存仍在展示 → 页脚标注可能过期（不遮蔽表格）。
  const [stale, setStale] = useState(false);
  const [limit, setLimit] = useState(DEFAULT_PAGE_LIMIT);
  const [offset, setOffset] = useState(0);
  const [sorts, setSorts] = useState<Array<{ column: string; dir: 'asc' | 'desc' }>>([]);
  const persistFilterState = useApp((s) => s.setFilterState);

  // docs/28 B4.1：深表（≥10 万行、有主键、无自定义排序）用键集「加载更多」累积后续页。
  // baseRows 永远是当前基础页，moreRows 是后续追加的页；游标随前进累加。
  const [moreRows, setMoreRows] = useState<unknown[][]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const moreSeq = useRef(0);
  // state 是异步的：双击「加载更多」时仅靠 loadingMore 判断会发两次请求，用 ref 做同步闸门。
  const loadingMoreRef = useRef(false);

  // docs/28 B4.1：从某页结果取「末行主键」作为下一页的 after 游标。
  // 任一主键值为 null/undefined 时不产生游标（P1-9）：服务端 /data 遇到这类主键的游标会
  // 整体退回 offset 分页，而 loadMore 只传 after 不传 offset，等于从第一页重新取并重复追加。
  // 返回 null 会让 cursorRef 为 null、禁用「加载更多」，宁可不续读也不重复追加。
  const pkOfLastRow = (result: DataPage): Record<string, unknown> | null => {
    const pks = result.pkColumns;
    if (!pks?.length) return null;
    const columns = result.batch.sets[0]?.columns ?? [];
    const last = result.batch.sets[0]?.rows.at(-1);
    if (!last) return null;
    const cursor: Record<string, unknown> = {};
    for (const pk of pks) {
      const idx = columns.findIndex((c) => c.name === pk);
      if (idx === -1) return null;
      const value = last[idx];
      if (value === null || value === undefined) return null;
      cursor[pk] = value;
    }
    return cursor;
  };

  // docs/28 B4.1：键集深分页。有主键且无自定义排序时，「下一页」用 after 游标
  // （WHERE pk > :last），深页只扫 limit 行；回退/首页/排序变化仍走 OFFSET。
  // 游标是每页起点，随前进累加，故用 ref 而非 state，避免 load/effect 循环。
  const cursorRef = useRef<Record<string, unknown> | null>(null);

  const [whereInput, setWhereInput] = useState(() => useApp.getState().filterStates[columnKey]?.draft ?? '');
  const [where, setWhere] = useState(() => useApp.getState().filterStates[columnKey]?.applied ?? '');
  const [filterStatus, setFilterStatus] = useState<'idle' | 'dirty' | 'applying' | 'error'>('idle');
  const [filterError, setFilterError] = useState<string | null>(null);
  const filterDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const filterReqSeqRef = useRef(0);
  const [newRow, setNewRow] = useState<Record<number, string> | null>(null);
  const [importDraft, setImportDraft] = useState<ImportDraft | null>(null);
  const [importing, setImporting] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  /** 写操作后统一走这里：先作废该表缓存，再触发重查（带全表 COUNT 校准总数）。 */
  const bumpRefresh = () => {
    invalidateTableCache(tab.connectionId, tab.database, tab.table);
    setRefreshKey((key) => key + 1);
  };
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [replaceDraft, setReplaceDraft] = useState({ column: '', find: '', replace: '', scoped: true });
  const [replacePreview, setReplacePreview] = useState<number | null>(null);
  const [replaceBusy, setReplaceBusy] = useState(false);
  // 预览 → 确认 → 写入期间同步持锁：state 更新是异步的，且确认框打开时 Esc/关闭按钮
  // 可能关闭弹窗，ref 保证流程不被重入或被改到一半的草稿打断（P0-1）。
  const replaceBusyRef = useRef(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [textMode, setTextMode] = useState(false);
  const [sortOpen, setSortOpen] = useState(false);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [hiddenColumns, setHiddenColumns] = useState<string[]>([]);
  const [formMode, setFormMode] = useState(false);
  const [formRow, setFormRow] = useState(0);
  const [formDraft, setFormDraft] = useState<Record<string, string> | null>(null);
  const [formSaving, setFormSaving] = useState(false);
  // U-1（docs/36 §5.1）：表单视图里勾选的列 = 显式写回数据库 NULL。
  // 与「输入框留空」区分开：留空仍是「未编辑」，防止日期/数字列被静默写成 NULL。
  const [formNulls, setFormNulls] = useState<Record<string, boolean>>({});
  const [printOpen, setPrintOpen] = useState(false);
  const [printRows, setPrintRows] = useState<unknown[][] | null>(null);
  const [printTotal, setPrintTotal] = useState(0);
  const [printLoading, setPrintLoading] = useState(false);
  const printFrameRef = useRef<HTMLIFrameElement>(null);
  const [sortDraft, setSortDraft] = useState<Array<{ column: string; dir: 'asc' | 'desc' }>>([{ column: '', dir: 'asc' }]);
  const [conditions, setConditions] = useState<Array<{ column: string; op: string; value: string; connector: 'AND' | 'OR' }>>([
    { column: '', op: '=', value: '', connector: 'AND' },
  ]);
  const fileRef = useRef<HTMLInputElement>(null);
  // 快速切排序/翻页/过滤时旧响应可能后到，seq 守卫保证只有最新一次 load 能写结果。
  const loadSeq = useRef(0);
  const [exporting, setExporting] = useState(false);
  const exportAbortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    // 重新 load 会让在途的「加载更多」结果失效，并复位它的 loading 态，避免旧筛选的后续页拼到新结果上。
    moreSeq.current += 1;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setLoading(true);
    setError(null);
    setMoreRows([]);
    cursorRef.current = null;
    // 命中缓存 = 后台静默 revalidate：仍发送带 COUNT 的同一查询，保证他人/别处改动后的
    // 总行数也是新的；旧实现用 count=0 并沿用缓存 total，行数会长期停在旧值（P2-3）。
    const key = pageCacheKey(tab.connectionId, tab.database, tab.table, limit, offset, sorts, where);
    const cached = cacheGet(key);
    const hadCache = cached !== null;
    try {
      const result = await api.data({
        connectionId: tab.connectionId,
        table: tab.table,
        database: tab.database,
        limit,
        offset,
        orderBy: sorts.length ? sorts.map((sort) => sort.column).join(',') : undefined,
        orderDir: sorts.length ? sorts.map((sort) => sort.dir).join(',') : undefined,
        where: where || undefined,
      });
      if (seq !== loadSeq.current) return;
      setStale(false);
      setPage(result);
      cachePut(key, result);
      // 首屏用 OFFSET，但键集深分页前进时改用游标（loadMore）。首屏游标 = 本页末行主键。
      if (result.keyset && result.pkColumns?.length && result.batch.sets[0]?.rows.length) {
        cursorRef.current = pkOfLastRow(result);
      }
    } catch (err: any) {
      if (seq !== loadSeq.current) return;
      if (hadCache) {
        // 手里还有可看的旧数据：不弹整块错误态，只在页脚标注过期风险。
        setStale(true);
      } else {
        setError(err?.message ?? tr("加载失败"));
        setPage(null);
      }
    } finally {
      if (seq === loadSeq.current) {
        setLoading(false);
        setSwitching(false);
      }
    }
  }, [tab.connectionId, tab.table, tab.database, limit, offset, sorts, where]);

  // docs/28 B4.1：键集「加载更多」。从上一页末行主键继续，只扫 limit 行；累积到 moreRows。
  const loadMore = useCallback(async () => {
    const cursor = cursorRef.current;
    if (!cursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const seq = ++moreSeq.current;
    setLoadingMore(true);
    try {
      const result = await api.data({
        connectionId: tab.connectionId,
        table: tab.table,
        database: tab.database,
        limit,
        orderBy: undefined,
        orderDir: undefined,
        where: where || undefined,
        after: cursor,
      });
      if (seq !== moreSeq.current) return;
      const pageRows = result.batch.sets[0]?.rows ?? [];
      setMoreRows((prev) => [...prev, ...pageRows]);
      const nextCursor = pkOfLastRow(result);
      if (pageRows.length === 0 || !nextCursor) {
        cursorRef.current = null; // 到尽头，禁止再加载
      } else {
        cursorRef.current = nextCursor;
      }
    } catch (err: any) {
      // 追加失败不破坏已显示数据；保持游标，允许再次点「加载更多」。旧实现空 catch 且
      // moreSeq.current -= 1 让 finally 的 seq 守卫永不成立，按钮永久卡在 loading（P2-1）。
      if (seq !== moreSeq.current) return;
      notify('error', tr("加载失败"), err?.message);
    } finally {
      if (seq === moreSeq.current) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [tab.connectionId, tab.table, tab.database, limit, where]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  /**
   * 筛选框草稿态（B1）：输入不立即生效，400ms 防抖后自动应用；
   * 应用失败保留草稿并显示错误，不留“输入了但没反应”的死角。
   */
  const applyFilter = useCallback(async (raw: string) => {
    const seq = ++filterReqSeqRef.current;
    const next = raw.trim();
    setFilterStatus('applying');
    setFilterError(null);
    setLoading(true);
    try {
      const result = await api.data({
        connectionId: tab.connectionId,
        table: tab.table,
        database: tab.database,
        limit,
        offset: 0,
        orderBy: sorts.length ? sorts.map((sort) => sort.column).join(',') : undefined,
        orderDir: sorts.length ? sorts.map((sort) => sort.dir).join(',') : undefined,
        where: next || undefined,
      });
      if (seq !== filterReqSeqRef.current) return;
      setWhere(next);
      setStale(false);
      setPage(result);
      cachePut(pageCacheKey(tab.connectionId, tab.database, tab.table, limit, 0, sorts, next), result);
      setMoreRows([]);
      cursorRef.current = result.keyset && result.pkColumns?.length && result.batch.sets[0]?.rows.length ? pkOfLastRow(result) : null;
      setFilterStatus('idle');
      if (offset !== 0) setOffset(0);
    } catch (err: any) {
      if (seq !== filterReqSeqRef.current) return;
      setFilterStatus('error');
      setFilterError(err?.message ?? tr("筛选应用失败"));
    } finally {
      if (seq === filterReqSeqRef.current) setLoading(false);
    }
  }, [tab.connectionId, tab.table, tab.database, limit, sorts, offset]);

  const onFilterInput = (value: string) => {
    setWhereInput(value);
    setFilterStatus(value.trim() === where ? 'idle' : 'dirty');
    if (filterDebounceRef.current) clearTimeout(filterDebounceRef.current);
    filterDebounceRef.current = setTimeout(() => {
      if (value.trim() !== where) void applyFilter(value);
    }, 400);
  };

  const clearFilter = () => {
    if (filterDebounceRef.current) clearTimeout(filterDebounceRef.current);
    filterReqSeqRef.current += 1;
    setWhereInput('');
    setWhere('');
    setFilterStatus('idle');
    setFilterError(null);
    setOffset(0);
  };

  // 筛选草稿与已应用值都持久化：切回标签页/重启后保留输入框内容与生效筛选
  useEffect(() => {
    persistFilterState(columnKey, { draft: whereInput, applied: where });
  }, [whereInput, where, columnKey, persistFilterState]);

  // 卸载时清理防抖定时器，避免跨页签残留
  useEffect(() => () => {
    if (filterDebounceRef.current) clearTimeout(filterDebounceRef.current);
  }, []);

  const columns = page?.batch.sets[0]?.columns ?? [];
  const orderBy = sorts[0]?.column;
  const orderDir = sorts[0]?.dir ?? 'asc';
  const baseRows = page?.batch.sets[0]?.rows ?? [];
  const total = page?.total ?? 0;
  const rows = useMemo(
    () => (moreRows.length ? [...baseRows, ...moreRows] : baseRows),
    [baseRows, moreRows],
  );
  // 键集深分页开关：主键表且无自定义排序时启用；仅对真正深表（≥10 万行）改默认交互。
  const keysetActive = !!(page?.keyset) && sorts.length === 0;
  const useLoadMore = keysetActive && total >= 100000;
  const totalRows = rows.length;
  const printHtml = useMemo(() => {
    const sourceRows = printRows ?? rows;
    const sourceTotal = printTotal || total;
    const escape = (value: unknown) => String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const head = columns.map((column) => `<th>${escape(column.name)}</th>`).join('');
    const body = sourceRows.map((row) => `<tr>${row.map((cell) => `<td>${escape(typeof cell === 'object' && cell !== null ? JSON.stringify(cell) : cell)}</td>`).join('')}</tr>`).join('');
    const scope = printRows ? (printRows.length < sourceTotal ? tr("预览前 {0} 条（共 {1} 条）", [printRows.length, sourceTotal]) : tr("全部 {0} 条", [sourceTotal])) : tr("当前页 {0} 条（共 {1} 条）", [sourceRows.length, sourceTotal]);
    return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(tab.table)}</title><style>body{font-family:system-ui,sans-serif;color:#111;margin:24px}h1{font-size:18px;margin:0 0 4px}.meta{font-size:11px;color:#555;margin-bottom:12px}table{border-collapse:collapse;width:100%;font-size:11px}th,td{border:1px solid #ccc;padding:4px 6px;text-align:left;vertical-align:top}th{background:#f1f2f3}</style></head><body><h1>${escape(tab.table)}</h1><div class="meta">${escape(tab.database ?? '')} · ${scope}</div><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></body></html>`;
  }, [columns, rows, tab.table, tab.database, total, printRows, printTotal]);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const currentPage = Math.floor(offset / limit) + 1;

  useEffect(() => {
    setSelected(new Set());
  }, [tab.connectionId, tab.table, tab.database, limit, offset, sorts, where, refreshKey]);

  useEffect(() => {
    setHiddenColumns(useApp.getState().hiddenColumns[columnKey] ?? []);
    setFormMode(false);
    setFormRow(0);
    setFormDraft(null);
  }, [columnKey]);

  const applyHiddenColumns = (next: string[]) => {
    setHiddenColumns(next);
    persistHiddenColumns(columnKey, next);
  };

  // docs/28 B4.4：列宽按表记忆，跨会话/重启保留。DataGrid 释放拖拽时回传整张表的列宽映射。
  const handleColumnResize = (widths: Record<string, number>) => {
    persistColumnWidths(columnKey, widths);
  };

  // 「恢复默认列」：同时清掉这张表记忆的隐藏列与列宽，回到引擎默认布局。
  const handleResetColumns = () => {
    resetColumnLayout(columnKey);
    setHiddenColumns([]);
  };
  const draftOfRow = (index: number): Record<string, string> => {
    const row = rows[index] ?? [];
    const draft: Record<string, string> = {};
    columns.forEach((column, i) => {
      const value = row[i];
      draft[column.name] = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
    });
    return draft;
  };

  useEffect(() => {
    if (printRequested && rows.length) {
      consumePrint();
      void openPrint();
    }
  }, [printRequested, rows, consumePrint]);

  useEffect(() => {
    if (!formMode || !rows.length) {
      setFormDraft(null);
      return;
    }
    if (formRow > rows.length - 1) {
      setFormRow(rows.length - 1);
      return;
    }
    setFormDraft(draftOfRow(formRow));
    // 切行即弃上一行的 NULL 勾选：草稿跟着重置，勾选残留会把旧意图写进新行（U-1）。
    setFormNulls({});
  }, [formMode, formRow, rows, columns]);

  useEffect(() => {
    if (!replaceDraft.column && columns.length) {
      setReplaceDraft((prev) => ({ ...prev, column: columns[0].name }));
    }
  }, [columns, replaceDraft.column]);

  const toggleSort = (column: string, additive = false) => {
    const { sorts: next, capped } = nextSorts(sorts, column, additive);
    if (capped) {
      // 旧行为是 Shift+点击第 4 列时静默替换第一列，用户以为排了 4 列；现在明说封顶。
      notify('info', tr("最多按 {0} 列排序，可在排序面板调整", [MAX_SORT_COLUMNS]));
      return;
    }
    setSorts(next);
    setOffset(0);
  };

  const rowKey = (rowIndex: number): Record<string, unknown> | null => {
    if (!canEdit || !page) return null;
    const values = rows[rowIndex];
    if (!values) return null;
    const names = page.batch.sets[0].columns.map((c) => c.name);
    const key: Record<string, unknown> = {};
    for (const pk of pkColumns) {
      const idx = names.indexOf(pk.name);
      if (idx === -1) return null;
      key[pk.name] = values[idx];
    }
    return key;
  };

  const selectedIndices = useMemo(
    () => [...selected].filter((index) => index >= 0 && index < rows.length).sort((a, b) => a - b),
    [selected, rows.length],
  );

  const toggleRow = (rowIndex: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(rowIndex)) next.delete(rowIndex);
      else next.add(rowIndex);
      return next;
    });
  };

  const toggleAll = () => {
    setSelected((prev) => (prev.size === rows.length ? new Set() : new Set(rows.map((_, index) => index))));
  };

  const clipboardValue = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  };

  const copySelected = async () => {
    const indices = selectedIndices.length ? selectedIndices : rows.map((_, index) => index);
    if (!indices.length) {
      notify('warning', tr("没有可复制的行"));
      return;
    }
    const text = [
      columns.map((column) => column.name).join('\t'),
      ...indices.map((index) => rows[index].map(clipboardValue).join('\t')),
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      notify('success', tr("已复制 {0} 行", [indices.length]), tr("TSV 格式，可直接粘贴到表格或 Excel"));
    } catch (err: any) {
      notify('error', tr("复制失败"), err?.message);
    }
  };

  const duplicateSelected = async () => {
    if (!selectedIndices.length) {
      notify('warning', tr("请先勾选要复制的行"));
      return;
    }
    const auto = new Set((tableInfo?.columns ?? []).filter((column) => column.autoIncrement).map((column) => column.name));
    const records = selectedIndices.map((index) => {
      const values: Record<string, unknown> = {};
      columns.forEach((column, columnIndex) => {
        if (!auto.has(column.name)) values[column.name] = rows[index][columnIndex];
      });
      return values;
    });
    try {
      const { result } = await api.rows({ connectionId: tab.connectionId, database: tab.database, table: tab.table, op: 'insertMany', rows: records });
      notify('success', tr("已复制 {0} 行", [records.length]), tr("影响 {0} 行", [result.affected ?? records.length]));
      setSelected(new Set());
      bumpRefresh();
    } catch (err: any) {
      notify('error', tr("复制行失败"), err?.message);
    }
  };

  const deleteSelected = async () => {
    if (!selectedIndices.length) {
      notify('warning', tr("请先勾选要删除的行"));
      return;
    }
    const keys = selectedIndices.map((index) => rowKey(index));
    if (keys.some((key) => !key)) {
      notify('warning', tr("所选行缺少主键，无法安全批量删除"));
      return;
    }
    // P1-15：单行与多行各用合适文案；英文默认界面下 1 行不该出现 "1 rows"。
    if (!(await askConfirm({ message: keys.length === 1 ? tr("删除这一行？") : tr("删除所选 {0} 行？", [keys.length]), detail: tr("此操作不可恢复。"), danger: true, confirmLabel: tr("删除") }))) return;
    try {
      const { result } = await api.rows({ connectionId: tab.connectionId, database: tab.database, table: tab.table, op: 'deleteMany', keys });
      notify('success', tr("已删除 {0} 行", [result.affected ?? keys.length]));
      setSelected(new Set());
      bumpRefresh();
    } catch (err: any) {
      notify('error', tr("批量删除失败"), err?.message);
    }
  };

  const confirmPaste = async () => {
    const lines = pasteText.replace(/\r/g, '').split('\n').filter((line) => line.trim().length);
    if (!lines.length) {
      notify('warning', tr("粘贴内容为空"));
      return;
    }
    const matrix = lines.map((line) => line.split('\t'));
    const header = matrix[0].map((item) => item.trim());
    const hasHeader = header.some((item) => columns.some((column) => column.name.toLowerCase() === item.toLowerCase()));
    const source = hasHeader ? matrix.slice(1) : matrix;
    const mapping = columns.map((column) => (hasHeader ? header.findIndex((item) => item.toLowerCase() === column.name.toLowerCase()) : columns.findIndex((item) => item.name === column.name)));
    const records = source
      .map((cells) => {
        const values: Record<string, unknown> = {};
        columns.forEach((column, index) => {
          const sourceIndex = mapping[index];
          if (sourceIndex !== undefined && sourceIndex >= 0) values[column.name] = cells[sourceIndex] ?? null;
        });
        return values;
      })
      .filter((record) => Object.keys(record).length);
    if (!records.length) {
      notify('warning', tr("没有可导入的行"));
      return;
    }
    try {
      const { result } = await api.rows({ connectionId: tab.connectionId, database: tab.database, table: tab.table, op: 'insertMany', rows: records });
      notify('success', tr("已粘贴 {0} 行", [result.affected ?? records.length]));
      setPasteOpen(false);
      setPasteText('');
      bumpRefresh();
    } catch (err: any) {
      notify('error', tr("粘贴失败"), err?.message);
    }
  };

  const runReplace = async (preview: boolean) => {
    if (replaceBusyRef.current) return;
    if (!replaceDraft.column || !replaceDraft.find) {
      notify('warning', tr("请选择列并填写查找内容"));
      return;
    }
    // 发起前拍一份草稿快照，后续等待确认期间即使控件变化也按这份条件执行。
    const draft = replaceDraft;
    const base = {
      connectionId: tab.connectionId,
      database: tab.database,
      table: tab.table,
      column: draft.column,
      find: draft.find,
      replace: draft.replace,
      where: draft.scoped && where ? where : undefined,
    };
    replaceBusyRef.current = true;
    setReplaceBusy(true);
    // 预览阶段失败说「预览失败」；只有确认后才进入写入阶段，此时失败才是「替换失败」。
    let stage: 'preview' | 'apply' = 'preview';
    try {
      const matched = await api.replaceData({ ...base, preview: true });
      setReplacePreview(matched.affected);
      if (preview) {
        notify('info', tr("匹配 {0} 行", [matched.affected]), matched.sql);
        return;
      }
      // P0-1：替换必须先用同一条件现算匹配数再确认，确认框只引用这个刚得到的数字，
      // 绝不沿用可能过期的 replacePreview，更不允许先 preview:false 写库再弹确认。
      if (matched.affected === 0) {
        notify('info', tr("匹配 {0} 行", [matched.affected]), matched.sql);
        return;
      }
      if (!(await askConfirm({ message: tr("将修改 {0} 行。", [matched.affected]), detail: tr("替换会直接写入，不保留原值。"), danger: true, confirmLabel: tr("替换") }))) return;
      stage = 'apply';
      const result = await api.replaceData({ ...base, preview: false });
      notify('success', tr("已替换 {0} 行", [result.affected]));
      setReplaceOpen(false);
      setReplacePreview(null);
      bumpRefresh();
    } catch (err: any) {
      notify('error', stage === 'apply' ? tr("替换失败") : tr("预览失败"), err?.message);
    } finally {
      replaceBusyRef.current = false;
      setReplaceBusy(false);
    }
  };

  const applyFilterBuilder = () => {
    const engine = conn?.engine ?? 'sqlite';
    const parts = conditions
      .filter((condition) => condition.column && (condition.op === 'IS NULL' || condition.op === 'IS NOT NULL' || condition.value.trim()))
      .map((condition, index) => {
        const column = quoteIdent(condition.column, engine);
        const value = condition.value.trim();
        let expression: string;
        if (condition.op === 'IS NULL' || condition.op === 'IS NOT NULL') expression = `${column} ${condition.op}`;
        else if (condition.op === 'IN') expression = `${column} IN (${value.split(',').map((item) => quoteLiteral(item.trim(), engine)).join(', ')})`;
        else if (condition.op === 'LIKE' || condition.op === 'NOT LIKE') expression = `${column} ${condition.op} ${quoteLiteral(`%${value}%`, engine)}`;
        else expression = `${column} ${condition.op} ${quoteLiteral(value, engine)}`;
        return index === 0 ? expression : `${condition.connector} ${expression}`;
      });
    const sql = parts.join(' ');
    if (filterDebounceRef.current) clearTimeout(filterDebounceRef.current);
    filterReqSeqRef.current += 1;
    setWhereInput(sql);
    setWhere(sql);
    setOffset(0);
    setFilterStatus('idle');
    setFilterError(null);
    setFilterOpen(false);
  };

  const updateCell = async (rowIndex: number, colIndex: number, value: string | null): Promise<string | null> => {
    const key = rowKey(rowIndex);
    if (!key) {
      notify('warning', tr("该表没有主键，无法安全更新"));
      return null;
    }
    const column = columns[colIndex]?.name;
    if (!column) return null;
    // U-1：value === null 是用户在编辑态显式「置为 NULL」，直写数据库 NULL（可撤销链路同下）。
    if (value === null) {
      // 落入下方提交路径
    } else if (value.trim() === '') {
      // 兜底拦截（编辑层已就地拦过）：服务端对空串按列类型转换（日期/数字→NULL）会静默改写数据。
      notify('info', tr("空值未提交：双击单元格后用「置为 NULL」写入 NULL"));
      return null;
    }
    // docs/28 B4.2 单元格撤销：记住写入前的原值（含 null），成功后挂一条 5s 内可点的「撤销」。
    const original: unknown = rows[rowIndex]?.[colIndex];
    const undo = async () => {
      try {
        await api.rows({
          connectionId: tab.connectionId,
          database: tab.database,
          table: tab.table,
          op: 'update',
          values: { [column]: original },
          key,
        });
        notify('success', tr("已撤销 {0}", [column]));
        bumpRefresh();
      } catch (err: any) {
        notify('error', tr("撤销失败"), err?.message);
      }
    };
    try {
      await api.rows({
        connectionId: tab.connectionId,
        database: tab.database,
        table: tab.table,
        op: 'update',
        values: { [column]: value },
        key,
      });
      notify('success', tr("已更新 1 行"), column, { label: tr("撤销更改"), testId: 'cell-undo', onClick: () => void undo() });
      bumpRefresh();
      return null;
    } catch (err: any) {
      // docs/28 B4.5：保留原始错误 + 一句列类型/长度建议，交回给 DataGrid 原地显示，不弹全局 toast、不整表刷新。
      const type = columns[colIndex]?.type;
      const hint = type
        ? tr("列 {0} 类型 {1}，请检查取值/长度", [column, type])
        : tr("请检查取值与长度", [column]);
      return `${err?.message ?? String(err)}\n${hint}`;
    }
  };

  const saveForm = async () => {
    if (!formDraft) return;
    const key = rowKey(formRow);
    if (!key) {
      notify('warning', tr("该表没有主键，无法安全更新"));
      return;
    }
    // U-1：表单侧改动 diff 走 resolveFormChanges 纯函数（可单测）；勾选「NULL」的列
    // 写回数据库 NULL，未勾选列沿用「空串按未编辑」规则，主键列永不参与。
    const rawForDiff: Record<string, unknown> = {};
    columns.forEach((column, index) => {
      rawForDiff[column.name] = rows[formRow]?.[index];
    });
    const changes = resolveFormChanges(rawForDiff, formDraft, formNulls, (name) => pkColumns.some((pk) => pk.name === name));
    if (!Object.keys(changes).length) {
      notify('info', tr("没有改动"));
      return;
    }
    // docs/28 B4.2：记录改动前各列原值（含 null），保存成功后一次性撤销整批改动。
    const rawRow = rows[formRow] ?? [];
    const originals: Record<string, unknown> = {};
    columns.forEach((column, index) => {
      if (changes[column.name] !== undefined) originals[column.name] = rawRow[index];
    });
    const undo = async () => {
      try {
        await api.rows({
          connectionId: tab.connectionId,
          database: tab.database,
          table: tab.table,
          op: 'update',
          values: originals,
          key,
        });
        notify('success', tr("已撤销 {0}", [Object.keys(changes).join(', ')]));
        bumpRefresh();
      } catch (err: any) {
        notify('error', tr("撤销失败"), err?.message);
      }
    };
    setFormSaving(true);
    try {
      await api.rows({
        connectionId: tab.connectionId,
        database: tab.database,
        table: tab.table,
        op: 'update',
        values: changes,
        key,
      });
      notify('success', tr("已更新 1 行"), Object.keys(changes).join(', '), { label: tr("撤销更改"), testId: 'form-undo', onClick: () => void undo() });
      bumpRefresh();
    } catch (err: any) {
      notify('error', tr("更新失败"), err?.message);
    } finally {
      setFormSaving(false);
    }
  };

  const deleteRow = async (rowIndex: number) => {
    const key = rowKey(rowIndex);
    if (!key) {
      notify('warning', tr("该表没有主键，无法安全删除"));
      return;
    }
    if (!(await askConfirm({ message: tr("删除这一行？"), detail: JSON.stringify(key), danger: true, confirmLabel: tr("删除") }))) return;
    try {
      await api.rows({ connectionId: tab.connectionId, database: tab.database, table: tab.table, op: 'delete', key });
      notify('success', tr("已删除 1 行"));
      bumpRefresh();
    } catch (err: any) {
      notify('error', tr("删除失败"), err?.message);
    }
  };

  const saveNewRow = async () => {
    if (!newRow || !columns.length) return;
    const autoInc = new Set((tableInfo?.columns ?? []).filter((c) => c.autoIncrement).map((c) => c.name));
    const values: Record<string, unknown> = {};
    columns.forEach((col, index) => {
      if (autoInc.has(col.name)) return;
      const raw = newRow[index];
      if (raw === undefined || raw === '') return;
      values[col.name] = raw;
    });
    if (!Object.keys(values).length) {
      notify('warning', tr("请至少填写一列"));
      return;
    }
    try {
      await api.rows({ connectionId: tab.connectionId, database: tab.database, table: tab.table, op: 'insert', values });
      setNewRow(null);
      bumpRefresh();
      notify('success', tr("已插入 1 行"));
    } catch (err: any) {
      notify('error', tr("插入失败"), err?.message);
    }
  };

  const exportData = async (format: 'csv' | 'json' | 'sql' | 'xml' | 'xlsx') => {
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExporting(true);
    try {
      const { file } = await api.exportData({ connectionId: tab.connectionId, database: tab.database, table: tab.table, format, limit: 200000 }, controller.signal);
      await deliverExport(file, t('export'));
    } catch (err: any) {
      if (err?.name === 'AbortError') notify('info', tr("已取消导出"));
      else notify('error', t('error'), err?.message);
    } finally {
      setExporting(false);
      exportAbortRef.current = null;
    }
  };

  const openExportMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    // 导出进行中：这个按钮变为取消入口，不再弹格式菜单。
    if (exporting) {
      exportAbortRef.current?.abort();
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    openContextMenu(rect.left, rect.bottom + 4, [
      { label: tr("导出为 CSV"), onClick: () => void exportData('csv') },
      { label: tr("导出为 JSON"), onClick: () => void exportData('json') },
      { label: tr("导出为 SQL"), onClick: () => void exportData('sql') },
      { label: tr("导出为 XML"), onClick: () => void exportData('xml') },
      { label: tr("导出为 XLSX"), onClick: () => void exportData('xlsx') },
    ]);
  };

  const openPrint = async () => {
    if (printLoading) return;
    setPrintLoading(true);
    try {
      const pageSize = 1000;
      const sortColumn = orderBy ?? pkColumns[0]?.name;
      const collected: unknown[][] = [];
      let expected = total;
      for (let offset = 0; offset < expected && collected.length < 10000; offset += pageSize) {
        const result = await api.data({
          connectionId: tab.connectionId,
          table: tab.table,
          database: tab.database,
          limit: pageSize,
          offset,
          orderBy: sortColumn,
          orderDir: orderBy ? orderDir : 'asc',
          where: where || undefined,
        });
        const set = result.batch.sets[0];
        if (!set?.rows.length) break;
        collected.push(...set.rows);
        expected = result.total;
      }
      setPrintRows(collected);
      setPrintTotal(expected);
      setPrintOpen(true);
    } catch (err: any) {
      notify('error', tr("打印预览失败"), err?.message);
    } finally {
      setPrintLoading(false);
    }
  };

  const importFile = async (file: File) => {
    try {
      const name = file.name.toLowerCase();
      let csv = await file.text();
      const delimiter = file.name.toLowerCase().endsWith('.tsv') ? '\t' : ',';
      if (name.endsWith('.json')) csv = jsonToCsv(csv);
      else if (name.endsWith('.xml')) csv = xmlToCsv(csv);
      else if (name.endsWith('.xlsx')) csv = await xlsxToCsv(await file.arrayBuffer());
      else if (name.endsWith('.xls')) csv = xlsToCsv(await file.arrayBuffer());
      const rows = parseCsvPreview(csv, delimiter);
      if (!rows.length) {
        notify('warning', tr("CSV 没有内容"));
        return;
      }
      const header = rows[0];
      const targetColumns = (tableInfo?.columns ?? columns).map((column) => column.name);
      const mapping: Record<string, number> = {};
      for (const column of targetColumns) {
        const index = header.findIndex((value) => value.trim().toLowerCase() === column.toLowerCase());
        mapping[column] = index;
      }
      setImportDraft({ name: file.name, csv, delimiter, hasHeader: true, rows, mapping });
    } catch (err: any) {
      notify('error', t('error'), err?.message);
    }
  };

  const confirmImport = async () => {
    if (!importDraft) return;
    const mapping = Object.entries(importDraft.mapping)
      .filter(([, index]) => index >= 0)
      .map(([column, sourceIndex]) => ({ column, sourceIndex }));
    if (!mapping.length) {
      notify('warning', tr("请至少映射一列"));
      return;
    }
    setImporting(true);
    try {
      const { result } = await api.importCsv({
        connectionId: tab.connectionId,
        database: tab.database,
        table: tab.table,
        csv: importDraft.csv,
        hasHeader: importDraft.hasHeader,
        delimiter: importDraft.delimiter,
        mapping,
      });
      notify('success', t('import'), tr("{0} 行 → {1}", [result.inserted, tab.table]));
      setImportDraft(null);
      bumpRefresh();
    } catch (err: any) {
      notify('error', t('error'), err?.message);
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="view">
      <div className="toolbar data-toolbar">
        <button className="icon-btn" title={t('refresh')} onClick={() => { bumpRefresh(); void loadSchema(tab.connectionId, true, tab.database); }} data-testid="data-refresh">
          <RefreshCw size={14} />
        </button>
        {canLineProtocol && conn && !conn.readonly ? (
          <button className="btn small ai" title={tr("写入行协议")} onClick={() => setLineOpen(true)} data-testid="open-line-protocol">
            <Upload size={12} /> <span className="btn-text">{tr("写入行协议")}</span>
          </button>
        ) : null}
        <div className="sep" />
        <div className="row gap-4 data-filter-box">
          <Filter size={12} className="muted" />
          <div className="data-filter-input" style={{ position: 'relative', flex: 1 }}>
            <input
              className="inline-input mono"
              placeholder="WHERE id > 10 AND status = 'completed'"
              value={whereInput}
              onChange={(e) => onFilterInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  if (filterDebounceRef.current) clearTimeout(filterDebounceRef.current);
                  void applyFilter(whereInput);
                }
              }}
              data-testid="data-filter"
              style={filterStatus === 'error' ? { borderColor: 'var(--danger)' } : undefined}
              aria-invalid={filterStatus === 'error'}
            />
            {filterStatus === 'dirty' ? (
              <span
                className="data-filter-dirty"
                title={tr("有未应用的筛选，输入后自动应用")}
                style={{
                  position: 'absolute',
                  right: 6,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: 'var(--warning)',
                  pointerEvents: 'none',
                }}
              />
            ) : null}
          </div>
          {whereInput ? (
            <button className="icon-btn" title={t('cancel')} onClick={clearFilter}>
              <X size={12} />
            </button>
          ) : null}
        </div>
        {filterStatus === 'error' ? (
          <div className="data-filter-error" style={{ color: 'var(--danger)', fontSize: 11, padding: '2px 8px 0 26px' }} data-testid="data-filter-error">
            {filterError}
          </div>
        ) : null}
        <div className="sep" />
        <button className="btn small" title={tr("筛选构建器")} onClick={() => setFilterOpen(true)} data-testid="data-filter-builder">
          <ListFilter size={12} /> <span className="btn-text">{tr("筛选")}</span>
        </button>
        <button className="btn small" title={tr("排序")} onClick={() => { setSortDraft(sorts.length ? sorts : [{ column: columns[0]?.name ?? '', dir: 'asc' }]); setSortOpen(true); }} data-testid="data-sort">
          <ArrowUpDown size={12} /> <span className="btn-text">{tr("排序")}</span>
        </button>
        <button className={`btn small ${textMode ? 'active' : ''}`} title={tr("文本视图")} onClick={() => setTextMode((value) => !value)} data-testid="data-text-mode">
          <Type size={12} /> <span className="btn-text">{tr("文本")}</span>
        </button>
        <button className={`btn small ${formMode ? 'active' : ''}`} title={tr("表单视图（逐行编辑）")} onClick={() => { setFormMode((value) => !value); setFormRow(0); }} data-testid="data-form-mode">
          <Rows3 size={12} /> <span className="btn-text">{tr("表单")}</span>
        </button>
        <button className={`btn small ${hiddenColumns.length ? 'active' : ''}`} title={tr("列显示管理")} onClick={() => setColumnsOpen(true)} data-testid="data-columns">
          <Columns3 size={12} /> <span className="btn-text">{tr("列")}{hiddenColumns.length ? ` ${hiddenColumns.length}` : ''}</span>
        </button>
        <button className="btn small" title={tr("查找替换")} onClick={() => setReplaceOpen(true)} disabled={!writable} data-testid="data-find-replace">
          <Search size={12} /> <span className="btn-text">{tr("查找")}</span>
        </button>
      </div>

      <div className="toolbar data-toolbar-2">
        <button className="btn small" title={tr("复制所选行（TSV）")} onClick={() => void copySelected()} data-testid="data-copy-rows">
          <ClipboardCopy size={12} /> <span className="btn-text">{tr("复制")}</span>
        </button>
        <button className="btn small" title={tr("粘贴行")} onClick={() => setPasteOpen(true)} disabled={!writable} data-testid="data-paste-rows">
          <ClipboardPaste size={12} /> <span className="btn-text">{tr("粘贴")}</span>
        </button>
        <button className="btn small" title={tr("复制所选行到表尾")} onClick={() => void duplicateSelected()} disabled={!selectedIndices.length || !canEdit} data-testid="data-duplicate-rows">
          <CopyPlus size={12} /> <span className="btn-text">{tr("复制行")}</span>
        </button>
        <button className="btn small danger" title={tr("删除所选行")} onClick={() => void deleteSelected()} disabled={!selectedIndices.length || !canEdit} data-testid="data-delete-rows">
          <Trash2 size={12} /> <span className="btn-text">{tr("删除所选")}</span>
        </button>
        {selectedIndices.length ? <span className="badge write">{tr("已选 ")}{selectedIndices.length}</span> : null}
        <div className="spacer" />
        {newRow ? (
          <>
            <button className="btn primary small" onClick={() => void saveNewRow()} data-testid="data-save-new-row">
              {tr(" 保存新行 ")}</button>
            <button className="btn small" title={tr("取消新增（Esc）")} onClick={() => setNewRow(null)} data-testid="data-cancel-new-row">
              <X size={12} /> <span className="btn-text">{tr("取消")}</span>
            </button>
          </>
        ) : (
          <button className="btn small" title={t('addRow')} onClick={() => setNewRow({})} disabled={!columns.length || !writable} data-testid="data-add-row">
            <Plus size={12} /> <span className="btn-text">{t('addRow')}</span>
          </button>
        )}
        <button className="btn small" title={t('import')} onClick={() => fileRef.current?.click()} disabled={!writable} data-testid="data-import">
          <Upload size={12} /> <span className="btn-text">{t('import')}</span>
        </button>
        <input
          ref={fileRef}
          className="file-input"
          type="file"
          accept=".csv,.tsv,.txt,.json,.xml,.xlsx,.xls"
          data-testid="data-import-file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void importFile(file);
            e.target.value = '';
          }}
        />
        <button className="btn small" title={exporting ? tr("正在导出，点击取消") : t('export')} onClick={openExportMenu} data-testid="data-export">
          {exporting ? <Spinner /> : <Download size={12} />} <span className="btn-text">{exporting ? tr("导出中…") : t('export')}</span>{exporting ? null : <ChevronDown size={10} className="btn-caret" />}
        </button>
        <button className="btn small" title={tr("打印")} onClick={() => void openPrint()} disabled={!rows.length || printLoading} data-testid="data-print">
          <Printer size={12} /> <span className="btn-text">{tr("打印")}</span>
        </button>
        <button className="btn small" title={t('design')} onClick={() => openDesign(tab.connectionId, tab.table, tab.database)}>
          <Wrench size={12} /> <span className="btn-text">{t('design')}</span>
        </button>
      </div>

      {error ? (
        <ErrorState
          detail={error}
          hint={tr("检查连接是否在线、表结构是否存在，或放宽筛选后重试。")}
          actions={[{ label: t('retry'), onClick: () => void load(), primary: true, icon: <RefreshCw size={12} /> }]}
        />
      ) : switching && loading ? (
        <LoadingState label={tr("正在读取这张表的数据…")} />
      ) : page && rows.length ? (
        formMode ? (
          <div style={{ padding: 12, overflow: 'auto' }} data-testid="data-form-view">
            <div className="row gap-8" style={{ marginBottom: 10, alignItems: 'center' }}>
              <button className="btn small" disabled={formRow <= 0} onClick={() => setFormRow((value) => Math.max(0, value - 1))} data-testid="form-prev">‹</button>
              <span className="muted">{tr("第 ")}{Math.min(formRow, rows.length - 1) + 1} / {rows.length}{tr(" 行（当前页）")}</span>
              <button className="btn small" disabled={formRow >= rows.length - 1} onClick={() => setFormRow((value) => Math.min(rows.length - 1, value + 1))} data-testid="form-next">›</button>
              <div className="spacer" />
              <button className="btn small" onClick={() => { setFormDraft(draftOfRow(formRow)); setFormNulls({}); }} data-testid="form-reset">{tr("重置")}</button>
              <button className="btn primary small" onClick={() => void saveForm()} disabled={!canEdit || formSaving} data-testid="form-save">
                {formSaving ? tr("保存中…") : tr("保存")}
              </button>
            </div>
            <div className="form-grid">
              {columns.map((column) => {
                const isPk = pkColumns.some((pk) => pk.name === column.name);
                // U-1：NULL 勾选与输入互斥——勾选即声明「这一列写数据库 NULL」，输入框随之禁用，
                // 杜绝「勾了 NULL 又改了文本」的两可状态；红线：form-field-<列名> 留在 input 上。
                const isNull = Boolean(formNulls[column.name]);
                return (
                  // 外层从 label 降级为 div：内部已有 for=id 的 NULL 复选 label，
                  // <label> 嵌套 <label> 是非法 HTML 且会把点击抢到第一个控件上。
                  <div className="field" key={column.name}>
                    <span>{column.name}{isPk ? tr(" · 主键") : ''}{column.type ? <span className="muted" style={{ fontSize: 11 }}> · {column.type}</span> : null}</span>
                    <input
                      className="input mono"
                      value={isNull ? '' : formDraft?.[column.name] ?? ''}
                      disabled={!canEdit || isPk || isNull}
                      onChange={(event) => setFormDraft((prev) => ({ ...(prev ?? {}), [column.name]: event.target.value }))}
                      data-testid={`form-field-${column.name}`}
                    />
                    {!isPk ? (
                      <span className="form-null-row">
                        <input
                          type="checkbox"
                          id={`form-null-${column.name}`}
                          checked={isNull}
                          disabled={!canEdit || !writable}
                          onChange={(event) => setFormNulls((prev) => ({ ...prev, [column.name]: event.target.checked }))}
                          data-testid={`form-null-${column.name}`}
                        />
                        <label htmlFor={`form-null-${column.name}`} title={tr("保存时把该列写为 NULL；取消勾选恢复编辑文本")}>{tr("置为 NULL")}</label>
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
            {!writable ? <div className="muted" style={{ marginTop: 8, fontSize: 11 }}>{tr("只读连接，表单不可保存。")}</div> : !canEdit ? <div className="muted" style={{ marginTop: 8, fontSize: 11 }}>{tr("该表没有主键，表单只读。")}</div> : null}
          </div>
        ) : (
        <DataGrid
          columns={columns}
          rows={rows}
          orderBy={orderBy}
          orderDir={orderDir}
          sorts={sorts}
          onSort={toggleSort}
          editable={canEdit}
          onCellEdit={updateCell}
          onRowDelete={deleteRow}
          newRowValues={newRow ?? undefined}
          onNewRowChange={(index, value) => setNewRow((prev) => ({ ...(prev ?? {}), [index]: value }))}
          onNewRowCancel={() => setNewRow(null)}
          selectedRows={selected}
          onToggleRow={toggleRow}
          onToggleAll={toggleAll}
          rowNumberStart={offset}
          textMode={textMode}
          hiddenColumns={hiddenColumns}
          columnWidths={storedColumnWidths}
          onColumnResize={handleColumnResize}
        />
        )
      ) : loading ? (
        <LoadingState label={tr("正在读取这张表的数据…")} />
      ) : (
        <EmptyState icon={<Table2 size={20} />} title={t('noResults')}>
          {!writable ? tr("只读连接，当前以只读方式展示。") : canEdit ? tr("这张表还没有数据，点击“新增行”开始。") : tr("该表没有主键，当前以只读方式展示。")}
        </EmptyState>
      )}

      <div className="grid-foot">
        <span>
          {tr("第 {0}-{1} 条，共 {2} 条 · 第 {3}/{4} 页", [total ? offset + 1 : 0, Math.min(offset + rows.length, total), total.toLocaleString(), currentPage, totalPages])}{page?.batch.sets[0] ? ` · ${formatDuration(page.batch.durationMs)}` : ''}
          {selectedIndices.length ? tr(" · 已选 {0} 行", [selectedIndices.length]) : ''}
          {!writable ? tr(" · 只读连接") : !canEdit ? tr(" · 只读（无主键）") : ''}
          {stale ? <span className="badge write" title={tr("后台刷新失败，当前展示的是缓存数据")}>{tr(" 数据可能已过期 ")}</span> : null}
        </span>
        {page?.batch.sets[0]?.truncated ? <span className="badge write">{tr("结果已截断")}</span> : null}
        <div className="pager">
          <Select className="select" style={{ height: 24, fontSize: 11 }} value={limit} onChange={(e) => { setLimit(Number(e.target.value)); setOffset(0); setMoreRows([]); }} data-testid="data-page-size">
            {[50, 100, 200, 500].map((n) => (
              <Option key={n} value={n}>
                {n}{tr(" / 页 ")}</Option>
            ))}
          </Select>
          <button className="btn ghost" disabled={offset <= 0} onClick={() => { setOffset(Math.max(0, offset - limit)); setMoreRows([]); }}>
            ‹
          </button>
          <span style={{ minWidth: 54, textAlign: 'center' }}>
            {useLoadMore ? `${totalRows.toLocaleString()} / ${total.toLocaleString()}` : `${currentPage} / ${totalPages}`}
          </span>
          {useLoadMore ? (
            <button
              className="btn ghost"
              data-testid="load-more"
              disabled={loadingMore || cursorRef.current === null}
              onClick={() => void loadMore()}
              title={tr("加载更多（按主键续读）")}
            >
              {loadingMore ? tr("加载中…") : tr("加载更多")}
            </button>
          ) : (
            <button className="btn ghost" disabled={currentPage >= totalPages} onClick={() => { setOffset(offset + limit); setMoreRows([]); }}>
              ›
            </button>
          )}
        </div>
      </div>

      {importDraft ? (
        <Modal
          title={tr("导入数据 · {0}", [importDraft.name])}
          onClose={() => setImportDraft(null)}
          footer={
            <>
              <span className="hint" style={{ marginRight: 'auto' }}>
                {tr(" 预览 ")}{Math.max(0, importDraft.rows.length - (importDraft.hasHeader ? 1 : 0))}{tr(" 行 · 目标 ")}{tab.table}
              </span>
              <button className="btn" onClick={() => setImportDraft(null)}>{t('cancel')}</button>
              <button className="btn primary" onClick={() => void confirmImport()} disabled={importing} data-testid="import-confirm">
                {importing ? tr("导入中…") : t('import')}
              </button>
            </>
          }
        >
          <div className="col gap-10">
            <div className="row gap-10">
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={importDraft.hasHeader}
                  onChange={(e) => setImportDraft({ ...importDraft, hasHeader: e.target.checked })}
                /> {tr(" 首行为表头 ")}</label>
              <div className="field" style={{ width: 150 }}>
                <Select
                  className="select"
                  value={importDraft.delimiter === '\t' ? '\t' : importDraft.delimiter}
                  onChange={(e) => {
                    const delimiter = e.target.value;
                    setImportDraft({ ...importDraft, delimiter, rows: parseCsvPreview(importDraft.csv, delimiter) });
                  }}
                >
                  <Option value=",">{tr("逗号 ,")}</Option>
                  <Option value=";">{tr("分号 ;")}</Option>
                  <Option value="\t">Tab</Option>
                </Select>
              </div>
            </div>
            <div className="mini-table-wrap" style={{ maxHeight: 160 }}>
              <table className="tool-table">
                <thead>
                  <tr>
                    <th>#</th>
                    {(importDraft.hasHeader ? importDraft.rows[0] : importDraft.rows[0]?.map((_, index) => tr("列 {0}", [index + 1])))?.map((header, index) => (
                      <th key={index}>{header}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {importDraft.rows.slice(importDraft.hasHeader ? 1 : 0, importDraft.hasHeader ? 6 : 5).map((row, index) => (
                    <tr key={index}>
                      <td className="muted">{index + 1}</td>
                      {row.map((value, valueIndex) => <td key={valueIndex}>{value.slice(0, 60)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div>
              <div className="tool-section-title">{tr("列映射")}</div>
              <div className="mapping-grid">
                {(tableInfo?.columns ?? columns).map((column) => (
                  <div key={column.name} className="mapping-row">
                    <span className="mono">{column.name}</span>
                    <span className="muted">←</span>
                    <Select
                      className="select"
                      value={importDraft.mapping[column.name] ?? -1}
                      onChange={(e) => setImportDraft({ ...importDraft, mapping: { ...importDraft.mapping, [column.name]: Number(e.target.value) } })}
                    >
                      <Option value={-1}>{tr("不导入")}</Option>
                      {(importDraft.hasHeader ? importDraft.rows[0] : importDraft.rows[0]?.map((_, index) => tr("列 {0}", [index + 1])) ?? []).map((header, index) => (
                        <Option key={index} value={index}>{header} (#{index + 1})</Option>
                      ))}
                    </Select>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </Modal>
      ) : null}
      {printOpen ? (
        <Modal
          title={tr("打印预览 · {0}", [tab.table])}
          onClose={() => setPrintOpen(false)}
          footer={
            <>
              <button className="btn" onClick={() => setPrintOpen(false)}>{tr("关闭")}</button>
              <button className="btn primary" onClick={() => printFrameRef.current?.contentWindow?.print()} data-testid="print-confirm">{tr("打印")}</button>
            </>
          }
        >
          <iframe
            ref={printFrameRef}
            title="print-preview"
            data-testid="print-frame"
            srcDoc={printHtml}
            style={{ width: '100%', height: 420, border: '1px solid var(--border-strong)', borderRadius: 'var(--radius-md)', background: '#fff' }}
          />
        </Modal>
      ) : null}

      {columnsOpen ? (
        <Modal
          title={tr("列显示 · {0}", [tab.table])}
          onClose={() => setColumnsOpen(false)}
          footer={
            <>
              <button className="btn" onClick={() => handleResetColumns()} data-testid="columns-reset">{tr("恢复默认列")}</button>
              <button className="btn primary" onClick={() => setColumnsOpen(false)}>{tr("完成")}</button>
            </>
          }
        >
          <div className="column-picker" data-testid="columns-panel">
            {columns.map((column) => {
              const visible = !hiddenColumns.includes(column.name);
              return (
                <label key={column.name} className="checkbox">
                  <input
                    type="checkbox"
                    checked={visible}
                    onChange={() => {
                      if (visible) {
                        // 至少保留一列，否则表格只剩行号
                        if (columns.length - hiddenColumns.length <= 1) return;
                        applyHiddenColumns([...hiddenColumns, column.name]);
                        return;
                      }
                      applyHiddenColumns(hiddenColumns.filter((name) => name !== column.name));
                    }}
                    data-testid={`column-toggle-${column.name}`}
                  />
                  {column.name}
                  {column.type ? <span className="muted" style={{ fontSize: 11 }}>{column.type}</span> : null}
                </label>
              );
            })}
          </div>
        </Modal>
      ) : null}

      {sortOpen ? (
        <Modal
          title={tr("排序 · {0}", [tab.table])}
          onClose={() => setSortOpen(false)}
          footer={
            <>
              <button className="btn" onClick={() => { setSorts([]); setOffset(0); setSortOpen(false); }} data-testid="sort-clear">{tr("不排序")}</button>
              <button className="btn" onClick={() => setSortOpen(false)}>{t('cancel')}</button>
              <button
                className="btn primary"
                onClick={() => { setSorts(sortDraft.filter((rule) => rule.column).slice(0, 3)); setOffset(0); setSortOpen(false); }}
                data-testid="sort-apply"
              >
                {tr(" 应用 ")}</button>
            </>
          }
        >
          <div className="sort-rules">
            {sortDraft.map((rule, index) => (
              <div className="row gap-8" key={index} data-testid={`sort-row-${index}`}>
                <Select
                  className="select"
                  value={rule.column}
                  onChange={(e) => setSortDraft((prev) => prev.map((item, i) => (i === index ? { ...item, column: e.target.value } : item)))}
                  data-testid={`sort-column-${index}`}
                >
                  <Option value="">{tr("选择排序列")}</Option>
                  {columns.map((column) => <Option key={column.name} value={column.name}>{column.name}</Option>)}
                </Select>
                <Select
                  className="select"
                  value={rule.dir}
                  onChange={(e) => setSortDraft((prev) => prev.map((item, i) => (i === index ? { ...item, dir: e.target.value as 'asc' | 'desc' } : item)))}
                  data-testid={`sort-dir-${index}`}
                >
                  <Option value="asc">{tr("升序 ASC")}</Option>
                  <Option value="desc">{tr("降序 DESC")}</Option>
                </Select>
                {sortDraft.length > 1 ? (
                  <button className="icon-btn" title={tr("移除该排序条件")} onClick={() => setSortDraft((prev) => prev.filter((_, i) => i !== index))} data-testid={`sort-remove-${index}`}>
                    <X size={12} />
                  </button>
                ) : null}
              </div>
            ))}
            {sortDraft.length < 3 ? (
              <button className="btn small" onClick={() => setSortDraft((prev) => [...prev, { column: '', dir: 'asc' }])} data-testid="sort-add">
                <Plus size={12} /> {tr(" 添加排序条件 ")}</button>
            ) : null}
            <div className="muted" style={{ fontSize: 11 }}>{tr("先按第一列排序，值相同的行再按后续列排序（最多 3 列）。")}</div>
          </div>
        </Modal>
      ) : null}

      {filterOpen ? (
        <Modal
          title={tr("筛选构建器")}
          onClose={() => setFilterOpen(false)}
          footer={
            <>
              <button className="btn" onClick={() => setConditions([{ column: columns[0]?.name ?? '', op: '=', value: '', connector: 'AND' }])}>{tr("重置")}</button>
              <button className="btn" onClick={() => setFilterOpen(false)}>{t('cancel')}</button>
              <button className="btn primary" onClick={applyFilterBuilder} data-testid="filter-apply">{tr("应用筛选")}</button>
            </>
          }
        >
          <div className="col gap-8">
            {conditions.map((condition, index) => (
              <div key={index} className="filter-rule">
                {index === 0 ? (
                  <span className="filter-kw">WHERE</span>
                ) : (
                  <Select
                    className="select"
                    value={condition.connector}
                    onChange={(e) => setConditions((prev) => prev.map((item, i) => (i === index ? { ...item, connector: e.target.value as 'AND' | 'OR' } : item)))}
                  >
                    <Option value="AND">AND</Option>
                    <Option value="OR">OR</Option>
                  </Select>
                )}
                <Select
                  className="select"
                  value={condition.column}
                  onChange={(e) => setConditions((prev) => prev.map((item, i) => (i === index ? { ...item, column: e.target.value } : item)))}
                >
                  <Option value="">{tr("选择列")}</Option>
                  {columns.map((column) => <Option key={column.name} value={column.name}>{column.name}</Option>)}
                </Select>
                <Select
                  className="select"
                  value={condition.op}
                  onChange={(e) => setConditions((prev) => prev.map((item, i) => (i === index ? { ...item, op: e.target.value } : item)))}
                >
                  {['=', '!=', '>', '>=', '<', '<=', 'LIKE', 'NOT LIKE', 'IN', 'IS NULL', 'IS NOT NULL'].map((op) => (
                    <Option key={op} value={op}>{op}</Option>
                  ))}
                </Select>
                <input
                  className="input mono"
                  placeholder={condition.op === 'IN' ? 'a, b, c' : condition.op.includes('NULL') ? '—' : tr("值")}
                  value={condition.value}
                  disabled={condition.op.includes('NULL')}
                  onChange={(e) => setConditions((prev) => prev.map((item, i) => (i === index ? { ...item, value: e.target.value } : item)))}
                />
                <button className="icon-btn" title={tr("移除条件")} onClick={() => setConditions((prev) => prev.filter((_, i) => i !== index))}>
                  <X size={12} />
                </button>
              </div>
            ))}
            <button
              className="btn small"
              style={{ alignSelf: 'flex-start' }}
              onClick={() => setConditions((prev) => [...prev, { column: columns[0]?.name ?? '', op: '=', value: '', connector: 'AND' }])}
            >
              <Plus size={12} /> {tr(" 添加条件 ")}</button>
          </div>
        </Modal>
      ) : null}

      {replaceOpen ? (
        <Modal
          title={tr("查找替换 · {0}", [tab.table])}
          onClose={() => { if (replaceBusyRef.current) return; setReplaceOpen(false); setReplacePreview(null); }}
          footer={
            <>
              <button className="btn" onClick={() => { if (replaceBusyRef.current) return; setReplaceOpen(false); setReplacePreview(null); }} disabled={replaceBusy}>{t('cancel')}</button>
              <button className="btn" onClick={() => void runReplace(true)} disabled={replaceBusy} data-testid="replace-preview">{tr("预览匹配")}</button>
              <button className="btn primary" onClick={() => void runReplace(false)} disabled={replaceBusy} data-testid="replace-apply">{tr("替换")}</button>
            </>
          }
        >
          <div className="col gap-10">
            <div className="row gap-8">
              <Select
                className="select"
                value={replaceDraft.column}
                disabled={replaceBusy}
                onChange={(e) => { setReplaceDraft({ ...replaceDraft, column: e.target.value }); setReplacePreview(null); }}
              >
                {columns.map((column) => <Option key={column.name} value={column.name}>{column.name}</Option>)}
              </Select>
              <input
                className="input mono"
                placeholder={tr("查找内容")}
                value={replaceDraft.find}
                disabled={replaceBusy}
                onChange={(e) => { setReplaceDraft({ ...replaceDraft, find: e.target.value }); setReplacePreview(null); }}
                data-testid="replace-find"
              />
              <input
                className="input mono"
                placeholder={tr("替换为")}
                value={replaceDraft.replace}
                disabled={replaceBusy}
                onChange={(e) => setReplaceDraft({ ...replaceDraft, replace: e.target.value })}
                data-testid="replace-with"
              />
            </div>
            <label className="checkbox">
              <input type="checkbox" checked={replaceDraft.scoped} disabled={replaceBusy} onChange={(e) => setReplaceDraft({ ...replaceDraft, scoped: e.target.checked })} /> {tr(" 仅作用于当前筛选条件 ")}</label>
            <p className="hint" style={{ margin: 0 }}>{tr("按文本匹配；建议先预览匹配行数，再执行替换。")}</p>
            {replacePreview !== null ? <div className="badge write">{tr("当前条件匹配 ")}{replacePreview}{tr(" 行")}</div> : null}
          </div>
        </Modal>
      ) : null}

      {pasteOpen ? (
        <Modal
          title={tr("粘贴行（TSV）")}
          onClose={() => setPasteOpen(false)}
          footer={
            <>
              <button className="btn" onClick={() => setPasteOpen(false)}>{t('cancel')}</button>
              <button
                className="btn"
                onClick={async () => {
                  try {
                    setPasteText(await navigator.clipboard.readText());
                  } catch {
                    notify('warning', tr("无法读取剪贴板，请手动粘贴"));
                  }
                }}
              >
                {tr(" 从剪贴板读取 ")}</button>
              <button className="btn primary" onClick={() => void confirmPaste()} data-testid="paste-confirm">{tr("插入数据")}</button>
            </>
          }
        >
          <div className="col gap-10">
            <p className="hint" style={{ margin: 0 }}>
              {tr(" 支持从 Excel / Navicat 复制的制表符分隔文本；首行若为列名会自动映射，否则按列顺序写入。 ")}</p>
            <textarea
              className="textarea grow"
              style={{ minHeight: 180 }}
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder={'id\tname\n1\tAlpha\n2\tBeta'}
              data-testid="paste-text"
            />
          </div>
        </Modal>
      ) : null}
      {lineOpen && conn ? (
        <LineProtocolPanel
          connection={conn}
          database={tab.database}
          onDone={() => bumpRefresh()}
          onClose={() => setLineOpen(false)}
        />
      ) : null}
    </div>
  );
}
