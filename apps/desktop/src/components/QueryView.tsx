import { useEffect, useMemo, useRef, useState } from 'react';
import { basicSetup, EditorView } from 'codemirror';
import { acceptCompletion } from '@codemirror/autocomplete';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import { tags as t } from '@lezer/highlight';
import { keymap } from '@codemirror/view';
import { MSSQL, MySQL, PostgreSQL, SQLite, StandardSQL, sql as sqlLang, type SQLNamespace } from '@codemirror/lang-sql';
import { AlignLeft, BarChart3, Bookmark, Check, Database, Download, FileDown, FilePlus, FileUp, Gauge, History, ListChecks, Network, Play, PlayCircle, Plus, Pin, Sparkles, Square, Star, Table2, TerminalSquare, Trash2, Undo2, WandSparkles, Wrench } from 'lucide-react';
import type { ConnectionConfig, DashboardChartType, DatabaseSchema, QueryBatchResult } from '@aidb/core';
import { engineMeta, editsRecords, supportsTransactions, writesDocuments, writesLineProtocol } from '@aidb/core';
import { api } from '../lib/api';
import { deliverExport } from '../lib/exportDelivery';
import { formatDuration } from '../lib/format';
import { formatSql } from '../lib/sqlFormat';
import { useApp, type Tab } from '../store';
import { askPrompt } from './AskDialog';
import { ChartView, type ChartSpec } from './ChartView';
import type { ChartType } from './ChartToolbar';
import { buildChartSpec, numericColumnNames } from './buildChartSpec';
import { DataGrid } from './DataGrid';
import { GraphView } from './GraphView';
import { VectorSearchPanel } from './VectorSearchPanel';
import { DocumentWritePanel } from './DocumentWritePanel';
import { DocumentEditDialog } from './DocumentEditDialog';
import { RedisKeyDialog } from './RedisKeyDialog';
import { RedisKeyCreateDialog } from './RedisKeyCreateDialog';
import { LineProtocolPanel } from './LineProtocolPanel';
import { Option, Select, Spinner, ErrorState } from './ui';
import { t as tr } from '../i18n';

type QueryTab = Extract<Tab, { kind: 'query' }>;

/** 结构化 MQL / 向量 / 搜索查询把集合名写在语句里（搜索索引叫 index）。 */
function collectionOf(statement: string | undefined): string | null {
  if (!statement) return null;
  try {
    const parsed = JSON.parse(statement) as { collection?: unknown; index?: unknown };
    const name = typeof parsed?.collection === 'string' ? parsed.collection : typeof parsed?.index === 'string' ? parsed.index : '';
    return name || null;
  } catch {
    return null;
  }
}

/** 网格里的主键单元格可能是 {"$oid":"…"} 的 JSON 字符串。 */
function idOf(cell: unknown): string {
  if (cell === undefined || cell === null) return '';
  const text = typeof cell === 'string' ? cell : String(cell);
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as { $oid?: unknown };
      return typeof parsed?.$oid === 'string' ? parsed.$oid : '';
    } catch {
      return '';
    }
  }
  return text;
}

// 语法着色的暖色版本：默认高亮是给浅色底调的，放在铸铁底上又冷又灰
const sqlHighlight = (dark: boolean) =>
  HighlightStyle.define([
    { tag: [t.keyword, t.modifier], color: dark ? '#5fd8d3' : '#0a7370' },
    { tag: [t.string, t.special(t.string)], color: dark ? '#a9c97e' : '#4d6b22' },
    { tag: [t.number, t.bool], color: dark ? '#e0af63' : '#8a5f0d' },
    { tag: [t.comment, t.lineComment, t.blockComment], color: dark ? '#9aa09d' : '#555d59', fontStyle: 'italic' },
    { tag: [t.typeName, t.className, t.namespace], color: dark ? '#8fa8f0' : '#3d4f9e' },
    { tag: [t.atom, t.null], color: dark ? '#f07c86' : '#bd3546' },
    { tag: [t.propertyName, t.attributeName], color: dark ? '#d3d5d4' : '#303633' },
    { tag: [t.variableName, t.name], color: dark ? '#ffffff' : '#080a09' },
    { tag: [t.operator, t.punctuation, t.bracket], color: dark ? '#a6ada9' : '#4f5753' },
    { tag: t.invalid, color: dark ? '#f07c86' : '#bd3546' },
  ]);

function buildSqlSchema(schemas: DatabaseSchema[] | undefined, database?: string): SQLNamespace {
  const tables: Record<string, string[]> = {};
  for (const schema of schemas ?? []) {
    if (database && schema.name !== database) continue;
    for (const table of schema.tables ?? []) {
      tables[table.name] = (table.columns ?? []).map((column) => column.name);
    }
  }
  return tables;
}

function dialectFor(engine?: ConnectionConfig['engine']) {
  const dialect = engine ? engineMeta(engine).dialect : undefined;
  if (dialect === 'mysql') return MySQL;
  if (dialect === 'postgres') return PostgreSQL;
  if (dialect === 'mssql') return MSSQL;
  if (dialect === 'oracle' || dialect === 'clickhouse') return StandardSQL;
  return SQLite;
}

export function QueryView({ tab }: { tab: QueryTab }) {
  const t = useApp((s) => s.t);
  const settings = useApp((s) => s.settings);
  const connections = useApp((s) => s.connections);
  const notify = useApp((s) => s.notify);
  const loadSchema = useApp((s) => s.loadSchema);
  const updateTab = useApp((s) => s.updateTab);
  const prefillAgent = useApp((s) => s.prefillAgent);
  const setActiveConnection = useApp((s) => s.setActiveConnection);
  const openTools = useApp((s) => s.openTools);
  const conn = connections.find((c) => c.id === tab.connectionId);
  const isSql = conn ? engineMeta(conn.engine).languages.includes('sql') : true;
  const canVector = conn ? engineMeta(conn.engine).model === 'vector' || engineMeta(conn.engine).dialect === 'postgres' : false;
  const canWriteDocuments = conn ? writesDocuments(conn.engine) : false;
  const canEditRecords = conn ? editsRecords(conn.engine) : false;
  const canLineProtocol = conn ? writesLineProtocol(conn.engine) : false;
  const canTransaction = conn ? supportsTransactions(conn.engine) : false;
  const [txSession, setTxSession] = useState<string | null>(null);
  const [queryLimit, setQueryLimit] = useState(settings.defaultLimit || 100);
  const schemasForTab = useApp((s) => s.schemas[tab.connectionId]);
  const sqlSchema = useMemo(() => buildSqlSchema(schemasForTab, tab.database), [schemasForTab, tab.database]);
  const sqlSchemaRef = useRef(sqlSchema);
  sqlSchemaRef.current = sqlSchema;
  const languageCompartment = useRef(new Compartment());
  useEffect(() => {
    if (!schemasForTab) void loadSchema(tab.connectionId);
  }, [schemasForTab, tab.connectionId, loadSchema]);
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: languageCompartment.current.reconfigure(sqlLang({ dialect: dialectFor(conn?.engine), schema: sqlSchema })) });
  }, [sqlSchema, conn?.engine]);
  const [queryExportFormat, setQueryExportFormat] = useState<'csv' | 'json' | 'sql' | 'xml' | 'xlsx'>('csv');
  const limitOptions = [...new Set([settings.defaultLimit || 100, 100, 500, 1000, 5000])].sort((a, b) => a - b);
  const [vectorOpen, setVectorOpen] = useState(false);
  const [writeOpen, setWriteOpen] = useState(false);
  const [keyDialog, setKeyDialog] = useState<string | null>(null);
  const [keyCreateOpen, setKeyCreateOpen] = useState(false);
  const [lineOpen, setLineOpen] = useState(false);
  const [docEdit, setDocEdit] = useState<{ collection: string; id: string } | null>(null);

  const [sql, setSql] = useState(tab.sql);
  const [batch, setBatch] = useState<QueryBatchResult | null>(null);
  const [activeSet, setActiveSet] = useState(0);
  const [resultTab, setResultTab] = useState<'results' | 'messages' | 'history' | 'chart' | 'snippets'>('results');
  const [resultMode, setResultMode] = useState<'table' | 'graph'>('table');
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [editorPct, setEditorPct] = useState(38);
  const [history, setHistory] = useState<Array<{ id: string; sql: string; status: string; durationMs?: number; rowCount?: number; error?: string; favorite?: boolean; createdAt: string }>>([]);
  const [historyQuery, setHistoryQuery] = useState('');
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [chartType, setChartType] = useState<ChartType>('bar');
  const [snippets, setSnippets] = useState<Array<{ id: string; name: string; sql: string; createdAt: string }>>([]);
  const [snippetsLoading, setSnippetsLoading] = useState(false);
  const [chartX, setChartX] = useState('');
  const [chartY, setChartY] = useState('');
  const [extraY, setExtraY] = useState<string[]>([]);
  const [chartDual, setChartDual] = useState(false);
  const [databases, setDatabases] = useState<string[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const sqlRef = useRef(sql);
  const tabIdRef = useRef(tab.id);
  const runSeq = useRef(0);
  // 运行/脚本执行共用一个中止句柄：取消按钮 abort 它，网关靠连接 close 终止服务端查询（WP2 G1）。
  const runAbortRef = useRef<AbortController | null>(null);
  // 上次已持久化到 tab 的 SQL（仅在真正写库时更新），用于卸载/切 tab 时去重，避免 updateTab 自我触发放大。
  const savedSqlRef = useRef(tab.sql);
  const runRef = useRef<() => void>(() => undefined);
  const isDark = settings.theme === 'dark' || (settings.theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (tabIdRef.current !== tab.id) {
      tabIdRef.current = tab.id;
      sqlRef.current = tab.sql;
      setSql(tab.sql);
      setBatch(null);
      setError(null);
      setActiveSet(0);
      setResultTab('results');
      setResultMode('table');
    }
    const theme = EditorView.theme(
      {
        '&': { backgroundColor: 'var(--bg-app)', color: 'var(--text-primary)', height: '100%' },
        '.cm-content': { caretColor: 'var(--accent)', padding: '8px 0' },
        '.cm-gutters': { backgroundColor: 'var(--bg-app)', color: 'var(--text-muted)', border: 'none', paddingRight: 4 },
        '.cm-activeLine': { backgroundColor: 'rgba(69,200,195,.06)' },
        '.cm-activeLineGutter': { backgroundColor: 'rgba(69,200,195,.09)', color: 'var(--text-secondary)' },
        '.cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'var(--selection-bg) !important', color: 'var(--selection-fg)' },
        '.cm-cursor': { borderLeftColor: 'var(--accent)' },
        '.cm-tooltip': { backgroundColor: 'var(--bg-elevated)', border: '1px solid var(--border-strong)', borderRadius: '6px' },
        '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--bg-hover)', color: 'var(--text-primary)' },
      },
      { dark: isDark },
    );
    const state = EditorState.create({
      doc: sqlRef.current,
      extensions: [
        Prec.highest(
          keymap.of([
            {
              key: 'Mod-Enter',
              run: () => {
                runRef.current();
                return true;
              },
            },
            // 补全列表打开时 Tab 直接接受当前项；未打开时 acceptCompletion 返回 false，
            // 继续落到默认按键行为（缩进 / 焦点切换）不变。
            { key: 'Tab', run: acceptCompletion },
          ]),
        ),
        basicSetup,
        languageCompartment.current.of(sqlLang({ dialect: dialectFor(conn?.engine), schema: sqlSchemaRef.current })),
        syntaxHighlighting(sqlHighlight(isDark)),
        theme,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const next = update.state.doc.toString();
            sqlRef.current = next;
            setSql(next);
          }
        }),
      ],
    });
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    return () => {
      // 卸载（切 tab / 切连接 / 组件销毁）前把编辑器里的最新 doc 存回 tab，
      // 避免扔到 updateList listener 之外的未提交改动。若与上次已持久化的值相同则跳过，
      // 防止 updateTab → tabs 更新 → 重渲染 → 再次触发卸载的自我循环。
      const live = view.state.doc.toString();
      if (savedSqlRef.current !== live) {
        sqlRef.current = live;
        savedSqlRef.current = live;
        updateTab(tab.id, { sql: live });
      }
      view.destroy();
      viewRef.current = null;
    };
  }, [tab.id, conn?.engine, isDark]);

  useEffect(() => {
    return () => {
      const live = viewRef.current?.state.doc.toString();
      if (live !== undefined && savedSqlRef.current !== live) {
        sqlRef.current = live;
        savedSqlRef.current = live;
        updateTab(tab.id, { sql: live });
      }
    };
    // 卸载时读取 viewRef 当前引用拿到最新 doc（不依赖可能陈旧的 sqlRef 快照）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, updateTab]);

  useEffect(() => {
    let active = true;
    api
      .databases(tab.connectionId)
      .then((result) => {
        if (active) setDatabases(result.databases);
      })
      .catch(() => {
        if (active) setDatabases([]);
      });
    return () => {
      active = false;
    };
  }, [tab.connectionId]);

  const currentSql = () => {
    const view = viewRef.current;
    if (view) {
      const { from, to } = view.state.selection.main;
      if (from !== to) return view.state.sliceDoc(from, to);
      return view.state.doc.toString();
    }
    return sqlRef.current;
  };

  const startTx = async () => {
    if (!conn) return;
    const sessionId = `${conn.id}:${Date.now()}`;
    try {
      await api.beginTransaction({ connectionId: conn.id, sessionId, database: tab.database });
      setTxSession(sessionId);
      notify('info', tr("事务已开启"), tr("提交前数据不会落库"));
    } catch (err: any) {
      notify('error', tr("开启事务失败"), err?.message);
    }
  };

  const finishTx = async (mode: 'commit' | 'rollback') => {
    if (!txSession) return;
    try {
      if (mode === 'commit') await api.commitTransaction({ sessionId: txSession });
      else await api.rollbackTransaction({ sessionId: txSession });
      setTxSession(null);
      notify('success', mode === 'commit' ? tr("事务已提交") : tr("事务已回滚"), '');
      void loadSchema(tab.connectionId, true, tab.database).catch(() => undefined);
    } catch (err: any) {
      notify('error', mode === 'commit' ? tr("提交失败") : tr("回滚失败"), err?.message);
    }
  };

  const run = async (override?: string) => {
    const text = (override ?? currentSql()).trim();
    if (!text) {
      notify('warning', tr("请输入查询"));
      return;
    }
    const seq = ++runSeq.current;
    const controller = new AbortController();
    runAbortRef.current = controller;
    setRunning(true);
    setError(null);
    updateTab(tab.id, { sql: text });
    try {
      const { batch: result } = await api.query({
        connectionId: tab.connectionId,
        database: tab.database,
        sql: text,
        limit: queryLimit,
        sessionId: txSession ?? undefined,
      }, controller.signal);
      if (seq !== runSeq.current) return;
      setBatch(result);
      setActiveSet(0);
      setResultTab('results');
      if (result.sets.length > 1) notify('info', tr("执行成功，返回 {0} 个结果集", [result.sets.length]));
    } catch (err: any) {
      if (seq !== runSeq.current) return;
      if (err?.name === 'AbortError') {
        notify('info', tr("已取消执行"));
        return;
      }
      setError(`${err?.message ?? tr('执行失败')}${err?.hint ? `\n${err.hint}` : ''}`);
      setBatch(null);
      setResultTab('messages');
    } finally {
      if (seq === runSeq.current) setRunning(false);
      if (runAbortRef.current === controller) runAbortRef.current = null;
    }
  };
  runRef.current = () => {
    void run();
  };

  const explain = async () => {
    const text = currentSql().trim();
    if (!text) return;
    const explainSql =
      conn?.engine === 'sqlite'
        ? `EXPLAIN QUERY PLAN ${text.replace(/;\s*$/, '')}`
        : conn?.engine === 'mysql'
          ? `EXPLAIN FORMAT=JSON ${text.replace(/;\s*$/, '')}`
          : `EXPLAIN (FORMAT JSON, ANALYZE false) ${text.replace(/;\s*$/, '')}`;
    const seq = ++runSeq.current;
    const controller = new AbortController();
    runAbortRef.current = controller;
    setRunning(true);
    setError(null);
    try {
      const { batch: result } = await api.query({ connectionId: tab.connectionId, database: tab.database, sql: explainSql }, controller.signal);
      if (seq !== runSeq.current) return;
      setBatch(result);
      setActiveSet(0);
      setResultTab('results');
    } catch (err: any) {
      if (seq !== runSeq.current) return;
      if (err?.name === 'AbortError') {
        notify('info', tr("已取消执行"));
        return;
      }
      setError(err?.message ?? tr("执行计划失败"));
      setResultTab('messages');
    } finally {
      if (seq === runSeq.current) setRunning(false);
      if (runAbortRef.current === controller) runAbortRef.current = null;
    }
  };

  const format = () => {
    const view = viewRef.current;
    if (!view) return;
    const formatted = formatSql(view.state.doc.toString());
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: formatted } });
    sqlRef.current = formatted;
    setSql(formatted);
  };

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      if (key === 's') {
        event.preventDefault();
        saveSqlFile();
      } else if (key === 'f' && event.shiftKey) {
        event.preventDefault();
        format();
      } else if (key === 'enter' && event.shiftKey) {
        event.preventDefault();
        const view = viewRef.current;
        if (!view) return;
        const selection = view.state.selection.main;
        if (selection.from !== selection.to) {
          void run(view.state.sliceDoc(selection.from, selection.to));
          return;
        }
        const doc = view.state.doc.toString();
        const head = selection.head;
        const start = doc.lastIndexOf(';', Math.max(0, head - 1)) + 1;
        const semicolon = doc.indexOf(';', head);
        const end = semicolon === -1 ? doc.length : semicolon;
        let statement = doc.slice(start, end);
        if (!statement.trim()) {
          // 光标停在末尾分号之后时，向前找最后一条非空语句
          let tail = Math.max(0, head - 1);
          while (tail > 0 && /[\s;]/.test(doc[tail])) tail -= 1;
          statement = doc.slice(doc.lastIndexOf(';', tail) + 1, tail + 1);
        }
        void run(statement);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  });

  const runScript = async () => {
    const text = currentSql().trim();
    if (!text) {
      notify('warning', tr("请输入 SQL 脚本"));
      return;
    }
    const seq = ++runSeq.current;
    const controller = new AbortController();
    runAbortRef.current = controller;
    setRunning(true);
    setError(null);
    updateTab(tab.id, { sql: text });
    try {
      const { batch: result } = await api.query({
        connectionId: tab.connectionId,
        database: tab.database,
        sql: text,
        limit: settings.defaultLimit,
        allowMulti: true,
      }, controller.signal);
      if (seq !== runSeq.current) return;
      setBatch(result);
      setActiveSet(0);
      setResultTab('results');
      notify('info', tr("脚本执行完成"), tr("{0} 个结果集", [result.sets.length]));
    } catch (err: any) {
      if (seq !== runSeq.current) return;
      if (err?.name === 'AbortError') {
        notify('info', tr("已取消执行"));
        return;
      }
      setError(`${err?.message ?? tr('执行失败')}${err?.hint ? `\n${err.hint}` : ''}`);
      setBatch(null);
      setResultTab('messages');
    } finally {
      if (seq === runSeq.current) setRunning(false);
      if (runAbortRef.current === controller) runAbortRef.current = null;
    }
  };

  const openSqlFile = async (file: File) => {
    const text = await file.text();
    const view = viewRef.current;
    if (view) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    sqlRef.current = text;
    setSql(text);
    updateTab(tab.id, { sql: text });
    notify('success', tr("SQL 文件已载入"), file.name);
  };

  const saveSqlFile = () => {
    const text = currentSql();
    const blob = new Blob([text], { type: 'text/sql;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${tab.title.replace(/[^\w\u4e00-\u9fff-]+/g, '_')}.sql`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const askCopilot = (kind: 'explain' | 'optimize') => {
    const text = currentSql().trim();
    if (!text) {
      notify('warning', tr("请输入或选中 SQL"));
      return;
    }
    const prompt =
      kind === 'explain'
        ? tr("解释下面这段 SQL 的执行计划、瓶颈与索引建议，给出具体到列和 DDL 的优化方案：\n\n```sql\n{0}\n```", [text])
        : tr("优化下面这段 SQL：请给出改写后的 SQL、精确的 CREATE INDEX DDL、EXPLAIN 依据和验证查询：\n\n```sql\n{0}\n```", [text]);
    prefillAgent(prompt);
  };

  const exportChartCsv = async (sql?: string) => {
    const text = (sql ?? currentSql()).trim();
    if (!text) return;
    try {
      const { file } = await api.exportData({ connectionId: tab.connectionId, database: tab.database, sql: text, format: 'csv', limit: 20000 });
      await deliverExport(file, tr("已导出 CSV"));
    } catch (err: any) {
      notify('error', tr("导出失败"), err?.message);
    }
  };

  const exportResult = async () => {
    const text = currentSql().trim();
    if (!text) return;
    try {
      const { file } = await api.exportData({ connectionId: tab.connectionId, database: tab.database, sql: text, format: queryExportFormat, limit: 20000 });
      await deliverExport(file, t('export'));
    } catch (err: any) {
      notify('error', t('error'), err?.message);
    }
  };

  const loadHistory = async () => {
    setHistoryLoading(true);
    try {
      const { items } = await api.history({ connectionId: tab.connectionId, limit: 100 });
      setHistory(items);
    } catch {
      /* ignore */
    } finally {
      setHistoryLoading(false);
    }
  };

  useEffect(() => {
    if (resultTab === 'history') void loadHistory();
    if (resultTab === 'snippets') void loadSnippets();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resultTab]);

  const loadSnippets = async () => {
    setSnippetsLoading(true);
    try {
      const { snippets: list } = await api.snippets();
      setSnippets(list);
    } catch {
      /* ignore */
    } finally {
      setSnippetsLoading(false);
    }
  };

  const saveSnippet = async () => {
    const sql = currentSql().trim();
    if (!sql) {
      notify('warning', tr("编辑器为空"));
      return;
    }
    const name = await askPrompt({ title: tr("保存 SQL 片段"), message: tr("片段名称"), value: tab.title, placeholder: tr("未命名片段"), confirmLabel: tr("保存") });
    if (!name) return;
    try {
      await api.createSnippet({ name, sql });
      await loadSnippets();
      notify('success', tr("SQL 片段已保存"));
    } catch (err: any) {
      notify('error', tr("保存失败"), err?.message);
    }
  };

  const set = batch?.sets[activeSet];
  const historyMatched = history.filter((item) => {
    if (favoriteOnly && !item.favorite) return false;
    const needle = historyQuery.trim().toLowerCase();
    return !needle || item.sql.toLowerCase().includes(needle) || (item.error ?? '').toLowerCase().includes(needle);
  });
  const messages = batch?.messages ?? [];

  const chartSpec: ChartSpec | null = useMemo(
    () => buildChartSpec({ data: set, type: chartType, x: chartX, y: chartY, extraY, dualAxis: chartDual }),
    [set, chartX, chartY, chartType, extraY, chartDual],
  );

  // 结果集换列后旧选择可能失效（甚至 x/y 退化为同一列让 buildChartSpec 返回 null），
  // 图表页会整块空白；结果变化时重置列选择，回到默认 x=首列 y=首个数值列。
  const chartSetKey = set ? `${set.statement ?? ''}\u0000${set.columns.map((c) => c.name).join(',')}` : '';
  useEffect(() => {
    setChartX('');
    setChartY('');
    setExtraY([]);
  }, [chartSetKey]);

  // 图表背后的 SQL 就是卡片本身：钉到仪表板后每次打开都会重新执行，不是截图。
  const pinToDashboard = async () => {
    if (!chartSpec?.sql) {
      notify('warning', tr("这张图没有可复用的 SQL"));
      return;
    }
    try {
      await api.dashboardSaveCard({
        connectionId: tab.connectionId,
        database: tab.database,
        title: chartSpec.title,
        sql: chartSpec.sql,
        chartType: chartSpec.type as DashboardChartType,
        x: chartSpec.xLabel,
        y: chartSpec.yLabel,
        pinned: true,
        source: 'manual',
      });
      // A2 引导第 3 步：把图表钉进仪表板即算「把结果保存下来」。
      useApp.getState().completeOnboardingStep(3);
      notify('success', tr("已钉到仪表板"), tr("{0} · 打开仪表板会重新执行这条查询", [chartSpec.title]));
    } catch (err: any) {
      notify('error', tr("加入仪表板失败"), err?.message);
    }
  };

  const numericColumns = useMemo(() => numericColumnNames(set), [set]);

  // 散点必须有数值 X/Y：切过去时自动换到前两个数值列，避免用分类列当 x 轴画出假相关。
  const changeChartType = (next: ChartType) => {
    setChartType(next);
    if (next !== 'bar' && next !== 'stacked') setChartDual(false);
    if (next !== 'scatter' || !set) return;
    const numeric = numericColumnNames(set, true);
    if (numeric.length < 2) return;
    const x = numeric.includes(chartX) ? chartX : numeric[0];
    const y = numeric.includes(chartY) && chartY !== x ? chartY : numeric.find((name) => name !== x)!;
    if (x !== chartX) setChartX(x);
    if (y !== chartY) setChartY(y);
  };

  const applyHistory = (text: string) => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    sqlRef.current = text;
    setSql(text);
    updateTab(tab.id, { sql: text });
    setResultTab('results');
  };

  return (
    <div className="view">
      <div className="toolbar query-meta">
        <span className="title">
          <TerminalSquare size={14} style={{ color: 'var(--accent)' }} />
          {tab.title}
        </span>
        <Database size={12} className="muted" />
        <Select
          className="select query-select"
          value={tab.connectionId}
          onChange={(e) => {
            const next = connections.find((item) => item.id === e.target.value);
            updateTab(tab.id, { connectionId: e.target.value, database: next?.database });
            setActiveConnection(e.target.value);
          }}
          data-testid="query-connection"
        >
          {connections.map((item) => <Option key={item.id} value={item.id}>{item.name}</Option>)}
        </Select>
        <Select
          className="select query-select"
          value={tab.database ?? ''}
          onChange={(e) => updateTab(tab.id, { database: e.target.value || undefined })}
          data-testid="query-database"
        >
          <Option value="">{tr("默认数据库")}</Option>
          {databases.map((database) => <Option key={database} value={database}>{database}</Option>)}
        </Select>
        <div className="spacer" />
        <Select
          className="select"
          style={{ width: 96 }}
          value={String(queryLimit)}
          onChange={(event) => setQueryLimit(Number(event.target.value))}
          title={tr("本次查询的行数上限")}
          data-testid="query-limit"
        >
          {limitOptions.map((value) => <Option key={value} value={value}>{value}{tr(" 行")}</Option>)}
        </Select>
        {running ? (
          <button className="btn small" onClick={() => runAbortRef.current?.abort()} title={tr("取消当前执行")} data-testid="query-cancel">
            <Square size={12} /> <span className="btn-text">{tr("取消")}</span>
          </button>
        ) : (
          <button className="btn primary small" onClick={() => void run()} title={t('run')} data-testid="query-run">
            <Play size={12} /> <span className="btn-text">{t('run')}</span>
          </button>
        )}
      </div>

      <div className="toolbar query-actions">
        {isSql ? (
          <>
            <button className="btn small" onClick={saveSqlFile} title={tr("保存当前 SQL")}>
              <FileDown size={12} /> <span className="btn-text">{tr(" 保存 ")}</span></button>
            <button className="btn small" onClick={() => openTools('builder')} title={tr("打开可视化查询构建器")}>
              <Wrench size={12} /> <span className="btn-text">{tr(" 查询创建工具 ")}</span></button>
            <button className="btn small" onClick={format} title={tr("格式化")}>
              <AlignLeft size={12} /> <span className="btn-text">{tr(" 美化 SQL ")}</span></button>
            <button className="btn small" onClick={() => setResultTab('snippets')} title={tr("SQL 代码段")}>
              <Bookmark size={12} /> <span className="btn-text">{tr(" 代码段 ")}</span></button>
            <div className="sep" />
            <button className="btn small" onClick={() => void explain()} disabled={running} title={t('explain')}>
              <WandSparkles size={12} /> <span className="btn-text">{t('explain')}</span>
            </button>
            <button className="btn small ai" onClick={() => askCopilot('explain')} title={tr("AI 解释执行计划")}>
              <Sparkles size={12} /> <span className="btn-text">{tr(" AI 解释 ")}</span></button>
            <button className="btn small ai" onClick={() => askCopilot('optimize')} title={tr("AI 优化 SQL 与索引")}>
              <Gauge size={12} /> <span className="btn-text">{tr(" AI 优化 ")}</span></button>
          </>
        ) : (
          <span className="muted" style={{ fontSize: 11 }}>
            {conn && engineMeta(conn.engine).languages.includes('mql')
              ? tr("MongoDB：使用 JSON 结构化查询（collection / op / filter / pipeline）")
              : conn && engineMeta(conn.engine).languages.includes('aql')
                ? tr("ArangoDB：输入 AQL，例如 FOR d IN person LIMIT 100 RETURN d")
                : conn && engineMeta(conn.engine).languages.includes('cypher')
                ? tr("Neo4j：输入 Cypher，例如 MATCH (n) RETURN n LIMIT 100")
                : conn && engineMeta(conn.engine).model === 'vector'
                  ? tr("向量库：输入 JSON，例如 {\"collection\":\"docs\",\"vector\":[...],\"topK\":5}；scroll 可浏览全部点")
                  : conn && engineMeta(conn.engine).model === 'search'
                    ? tr("搜索：输入 JSON，例如 {\"index\":\"logs\",\"query\":{\"match_all\":{}},\"size\":20}")
                    : conn && engineMeta(conn.engine).model === 'widecolumn'
                      ? tr("Cassandra：输入 CQL，例如 SELECT * FROM ks.tbl LIMIT 100（不支持 JOIN）")
                      : tr("Redis：输入单条命令，例如 SCAN 0 COUNT 100 或 HGETALL user:1")}
          </span>
        )}
        <div className="spacer" />
        {canWriteDocuments ? (
          <button className="btn small ai" onClick={() => setWriteOpen(true)} title={tr(" 写入 JSON ")} data-testid="open-document-write">
            <FilePlus size={12} /> <span className="btn-text">{tr(" 写入 JSON ")}</span></button>
        ) : null}
        {canVector ? (
          <button className="btn small ai" onClick={() => setVectorOpen(true)} title={tr("向量检索")} data-testid="open-vector-search">
            <Sparkles size={12} /> <span className="btn-text">{tr(" 向量检索 ")}</span></button>
        ) : null}
        {conn && conn.engine === 'redis' && !conn.readonly ? (
          <button className="btn small ai" onClick={() => setKeyCreateOpen(true)} title={tr("新建键")} data-testid="open-key-create">
            <Plus size={12} /> <span className="btn-text">{tr(" 新建键 ")}</span></button>
        ) : null}
        {canLineProtocol && conn && !conn.readonly ? (
          <button className="btn small ai" onClick={() => setLineOpen(true)} title={tr("写入行协议")} data-testid="open-line-protocol">
            <FilePlus size={12} /> <span className="btn-text">{tr(" 写入行协议 ")}</span></button>
        ) : null}
        {canTransaction && conn && !conn.readonly ? (
          txSession ? (
            <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }} data-testid="tx-active">
              <span className="badge">{tr("事务中")}</span>
              <button className="btn small" onClick={() => void finishTx('commit')} title={tr("提交事务")} data-testid="tx-commit">
                <Check size={12} /> <span className="btn-text">{tr("提交")}</span></button>
              <button className="btn small danger" onClick={() => void finishTx('rollback')} title={tr("回滚事务")} data-testid="tx-rollback">
                <Undo2 size={12} /> <span className="btn-text">{tr("回滚")}</span></button>
            </span>
          ) : (
            <button className="btn small" onClick={() => void startTx()} title={tr("开始事务")} data-testid="tx-begin">
              <PlayCircle size={12} /> <span className="btn-text">{tr("开始事务")}</span></button>
          )
        ) : null}
        <Select
          className="select query-export-select"
          style={{ height: 23, fontSize: 10 }}
          value={queryExportFormat}
          onChange={(event) => setQueryExportFormat(event.target.value as typeof queryExportFormat)}
          title={tr("导出当前语句结果的格式")}
          data-testid="query-export-format"
        >
          <Option value="csv">CSV</Option>
          <Option value="json">JSON</Option>
          {isSql ? <Option value="sql">SQL</Option> : null}
          <Option value="xml">XML</Option>
          <Option value="xlsx">XLSX</Option>
        </Select>
        <button className="icon-btn" title={tr("导出当前语句结果")} onClick={() => void exportResult()} data-testid="query-export">
          <Download size={13} />
        </button>
        {isSql ? (
          <>
            <button className="icon-btn" title={tr("执行整个脚本（允许多语句）")} onClick={() => void runScript()} disabled={running}>
              <ListChecks size={13} />
            </button>
            <button className="icon-btn" title={tr("打开 SQL 文件")} onClick={() => fileInputRef.current?.click()}>
              <FileUp size={13} />
            </button>
            <input
              ref={fileInputRef}
              className="file-input"
              type="file"
              accept=".sql,text/plain"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void openSqlFile(file);
                e.target.value = '';
              }}
            />
          </>
        ) : null}
      </div>

      <div className="query-layout">
        <div className="editor-pane" style={{ flexBasis: `${editorPct}%` }}>
          <div className="editor-host" ref={hostRef} data-testid="query-editor" />
        </div>
        <div
          className="splitter"
          onMouseDown={(e) => {
            e.preventDefault();
            const startY = e.clientY;
            const start = editorPct;
            const move = (ev: MouseEvent) => setEditorPct(Math.min(75, Math.max(18, start + ((ev.clientY - startY) / window.innerHeight) * 100)));
            const up = () => {
              window.removeEventListener('mousemove', move);
              window.removeEventListener('mouseup', up);
            };
            window.addEventListener('mousemove', move);
            window.addEventListener('mouseup', up);
          }}
        />
        <div className="result-pane">
          <div className="result-tabs">
            {batch
              ? batch.sets.map((s, i) => (
                  <button key={i} className={`result-tab ${resultTab === 'results' && activeSet === i ? 'active' : ''}`} onClick={() => { setResultTab('results'); setActiveSet(i); }}>
                    <Table2 size={11} /> {tr("结果 {0}", [i + 1])}
                    <span className="muted">{s.columns.length ? s.rowCount : s.affected ?? 0}</span>
                  </button>
                ))
              : null}
            <button className={`result-tab ${resultTab === 'messages' ? 'active' : ''}`} onClick={() => setResultTab('messages')} data-testid="query-messages">
              {tr(" 消息 ")}{error ? <span style={{ color: 'var(--danger)' }}>!</span> : null}
            </button>
            {set && set.resultKind === 'graph' && set.graph ? (
              <>
                <button
                  className={`result-tab ${resultMode === 'table' ? 'active' : ''}`}
                  onClick={() => { setResultTab('results'); setResultMode('table'); }}
                  data-testid="result-mode-table"
                >
                  <Table2 size={11} /> {tr(" 表格 ")}</button>
                <button
                  className={`result-tab ${resultMode === 'graph' ? 'active' : ''}`}
                  onClick={() => { setResultTab('results'); setResultMode('graph'); }}
                  data-testid="result-mode-graph"
                >
                  <Network size={11} /> {tr(" 图 ")}</button>
              </>
            ) : null}
            {set && set.columns.length > 1 ? (
              <button className={`result-tab ${resultTab === 'chart' ? 'active' : ''}`} onClick={() => setResultTab('chart')} data-testid="query-chart">
                <BarChart3 size={11} /> {tr(" 图表 ")}</button>
            ) : null}
            <button className={`result-tab ${resultTab === 'history' ? 'active' : ''}`} onClick={() => setResultTab('history')} data-testid="query-history">
              <History size={11} /> {t('history')}
            </button>
            <button className={`result-tab ${resultTab === 'snippets' ? 'active' : ''}`} onClick={() => setResultTab('snippets')}>
              <Bookmark size={11} /> {tr(" 片段 ")}</button>
            <div className="spacer" />
            {set?.truncated ? <span className="badge write" data-testid="query-truncated">{tr("结果已截断")}</span> : null}
            {batch ? <span className="muted">{formatDuration(batch.durationMs)}</span> : null}
          </div>

          {resultTab === 'results' ? (
            set && set.columns.length ? (
              set.resultKind === 'graph' && set.graph && resultMode === 'graph' ? (
                <div style={{ padding: 10 }}>
                  <GraphView graph={set.graph} />
                </div>
              ) : (
                <DataGrid
                  columns={set.columns}
                  rows={set.rows}
                  testId="query-result-grid"
                  onRowActivate={
                    conn && conn.engine === 'redis' && set.resultKind === 'keys'
                      ? (rowIndex) => {
                          const value = set.rows[rowIndex]?.[0];
                          if (typeof value === 'string' && value) setKeyDialog(value);
                        }
                      : conn &&
                          canWriteDocuments &&
                          !conn.readonly &&
                          canEditRecords &&
                          (set.resultKind === 'documents' || set.resultKind === 'vectors' || conn.engine === 'arangodb')
                        ? (rowIndex) => {
                            const idIndex = set.columns.findIndex((column) => column.name === '_id' || column.name === 'id');
                            const rawId = idIndex >= 0 ? idOf(set.rows[rowIndex]?.[idIndex]) : '';
                            // ArangoDB 的 _id 是「集合/键」句柄，集合直接从它拆出来，不必解析 AQL。
                            const fromHandle = conn.engine === 'arangodb' ? rawId.split('/') : [];
                            const collection =
                              fromHandle.length === 2 ? fromHandle[0] : collectionOf(set.statement) ?? collectionOf(sql);
                            const id = fromHandle.length === 2 ? fromHandle[1] : rawId;
                            if (id && collection) setDocEdit({ collection, id });
                          }
                        : undefined
                  }
                />
              )
            ) : set ? (
              <div className="messages-panel">
                <div className="ok">{tr("执行成功")}</div>
                <div>{tr("影响 ")}{set.affected ?? 0}{tr(" 行")}</div>
                {set.lastInsertId !== undefined ? <div>lastInsertId: {String(set.lastInsertId)}</div> : null}
              </div>
            ) : (
              <div className="empty-state">
                <div>
                  <div className="icon">
                    <TerminalSquare size={20} />
                  </div>
                  <h3>{t('query')}</h3>
                  <p>{t('queryPlaceholder')}</p>
                </div>
              </div>
            )
          ) : null}

          {resultTab === 'chart' ? (
            <div className="query-chart-panel">
              {chartSpec ? (
                <>
                <div className="query-chart-bar" data-testid="chart-extra-columns">
                  {numericColumns.length > 1 ? (
                    <>
                      <span className="muted" style={{ fontSize: 11 }}>{tr("对比列")}</span>
                      {numericColumns
                        .filter((name) => name !== chartSpec.yLabel)
                        .map((name) => (
                          <button
                            key={name}
                            className={`btn small ${extraY.includes(name) ? 'active' : ''}`}
                            onClick={() => setExtraY((prev) => (prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]))}
                            data-testid={`chart-extra-${name}`}
                          >
                            {name}
                          </button>
                        ))}
                      {extraY.filter((name) => name !== chartSpec.yLabel).length === 1 && (chartType === 'bar' || chartType === 'stacked') ? (
                        <button
                          className={`btn small ${chartDual ? 'active' : ''}`}
                          onClick={() => {
                            setChartDual((value) => !value);
                            if (chartType === 'stacked') setChartType('bar');
                          }}
                          title={tr("附加列使用右侧独立刻度")}
                          data-testid="chart-dual"
                        >
                          {tr(" 双轴 ")}</button>
                      ) : null}
                    </>
                  ) : null}
                  <div className="spacer" />
                  <button className="btn small" onClick={() => void pinToDashboard()} title={tr("把这张图钉到当前库的仪表板")} data-testid="chart-pin-dashboard">
                    <Pin size={12} /> {tr(" 加入仪表板 ")}</button>
                </div>
                <ChartView
                  fill
                  chart={chartSpec}
                  typeOverride={chartType}
                  onTypeChange={changeChartType}
                  maxPoints={60}
                  columns={set?.columns.map((column) => column.name)}
                  x={chartX}
                  y={chartY}
                  onX={setChartX}
                  onY={setChartY}
                  onExportCsv={() => void exportChartCsv(chartSpec.sql)}
                  insightSource={chartSpec.sql ? { connectionId: tab.connectionId, database: tab.database || undefined, sql: chartSpec.sql, x: chartX || chartSpec.xLabel, y: chartY || chartSpec.yLabel } : undefined}
                />
                </>
              ) : (
                <div className="dash-empty">{tr("当前结果没有可绘制的数值列。")}</div>
              )}
            </div>
          ) : null}

          {resultTab === 'messages' ? (
            <div className="messages-panel">
              {error ? (
                <ErrorState
                  detail={error}
                  hint={/超时|timeout|timed?\s*out/i.test(error)
                    ? tr("查询超时：考虑给过滤/排序列加索引，或缩小扫描范围；下面可让 AI 直接给索引与改写建议。")
                    : tr("可让 AI 解释这段 SQL 的执行计划并给出索引与改写建议。")}
                  actions={[
                    { label: tr("AI 优化 SQL 与索引"), onClick: () => askCopilot('optimize'), primary: true, icon: <Gauge size={12} /> },
                    { label: tr("重新执行"), onClick: () => void run(), icon: <Play size={12} /> },
                  ]}
                />
              ) : null}
              {!error ? messages.length ? messages.map((m, i) => <div key={i} className="ok">{m}</div>) : <div className="muted">{tr("暂无消息")}</div> : null}
              {batch && !error ? <div className="muted" style={{ marginTop: 8 }}>{tr("总计 ")}{formatDuration(batch.durationMs)}</div> : null}
            </div>
          ) : null}

          {resultTab === 'snippets' ? (
            <div className="history-panel">
              <div className="tool-row" style={{ borderBottom: '1px solid var(--border-subtle)', padding: '6px 8px' }}>
                <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{tr("已保存 SQL 片段")}</span>
                <div className="spacer" />
                <button className="btn small primary" onClick={() => void saveSnippet()}><Plus size={11} /> {tr(" 保存当前 SQL")}</button>
              </div>
              {snippetsLoading ? <div className="loading-inline" style={{ padding: 12 }}><Spinner /> {t('loading')}</div> : null}
              {snippets.map((snippet) => (
                <div key={snippet.id} className="history-item">
                  <Bookmark size={12} style={{ color: 'var(--accent)', marginTop: 2 }} />
                  <div style={{ flex: 1, minWidth: 0 }} onClick={() => applyHistory(snippet.sql)}>
                    <div style={{ fontSize: 11.5, fontWeight: 600 }}>{snippet.name}</div>
                    <div className="sql">{snippet.sql.replace(/\s+/g, ' ')}</div>
                  </div>
                  <button className="icon-btn danger" onClick={async () => { await api.deleteSnippet(snippet.id); await loadSnippets(); }}>
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
              {!snippets.length && !snippetsLoading ? <div className="muted" style={{ padding: 12 }}>{tr("暂无片段。保存常用 SQL，点击即可插入编辑器。")}</div> : null}
            </div>
          ) : null}

          {resultTab === 'history' ? (
            <div className="history-panel">
              <div style={{ padding: 8, display: 'flex', gap: 8, alignItems: 'center' }}>
                <input
                  className="input"
                  placeholder={tr("搜索历史（SQL / 错误）")}
                  value={historyQuery}
                  onChange={(event) => setHistoryQuery(event.target.value)}
                  data-testid="history-search"
                />
                <button
                  className={`btn small ${favoriteOnly ? 'active' : ''}`}
                  title={tr("只看收藏")}
                  onClick={() => setFavoriteOnly((value) => !value)}
                  data-testid="history-favorite-only"
                >
                  <Star size={12} fill={favoriteOnly ? 'currentColor' : 'none'} /> {tr(" 收藏 ")}</button>
              </div>
              {historyLoading ? (
                <div className="loading-inline" style={{ padding: 14 }}>
                  <Spinner /> {t('loading')}
                </div>
              ) : historyMatched.length ? (
                historyMatched.map((item) => (
                  <div key={item.id} className="history-item" onClick={() => applyHistory(item.sql)} title={tr("点击插入编辑器")}>
                    <span className={`badge ${item.status === 'ok' ? 'read' : 'destructive'}`}>{item.status}</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="sql">{item.sql.replace(/\s+/g, ' ')}</div>
                      {item.error ? <div className="meta" style={{ color: 'var(--danger)' }}>{item.error}</div> : null}
                    </div>
                    <span className="meta">
                      {item.rowCount ?? 0}{tr(" 行 · ")}{formatDuration(item.durationMs)}
                    </span>
                    <button
                      className={`icon-btn ${item.favorite ? 'favorited' : ''}`}
                      title={item.favorite ? tr("取消收藏") : tr("收藏")}
                      onClick={async (event) => {
                        event.stopPropagation();
                        const next = !item.favorite;
                        await api.favoriteHistory(item.id, next);
                        setHistory((prev) => prev.map((entry) => (entry.id === item.id ? { ...entry, favorite: next } : entry)));
                      }}
                      data-testid={`history-favorite-${item.id}`}
                    >
                      <Star size={12} fill={item.favorite ? 'currentColor' : 'none'} />
                    </button>
                  </div>
                ))
              ) : (
                <div className="muted" style={{ padding: 14 }}>{history.length ? tr("没有匹配的历史") : tr("暂无历史")}</div>
              )}
            </div>
          ) : null}
        </div>
      </div>
      {vectorOpen && conn ? <VectorSearchPanel connection={conn} database={tab.database} onClose={() => setVectorOpen(false)} /> : null}
      {keyDialog && conn ? (
        <RedisKeyDialog connectionId={conn.id} database={tab.database} keyName={keyDialog} onClose={() => setKeyDialog(null)} />
      ) : null}
      {keyCreateOpen && conn ? (
        <RedisKeyCreateDialog
          connectionId={conn.id}
          database={tab.database}
          onCreated={() => void run()}
          onClose={() => setKeyCreateOpen(false)}
        />
      ) : null}
      {lineOpen && conn ? (
        <LineProtocolPanel
          connection={conn}
          database={tab.database}
          onDone={() => void run()}
          onClose={() => setLineOpen(false)}
        />
      ) : null}
      {docEdit && conn ? (
        <DocumentEditDialog
          connectionId={conn.id}
          database={tab.database}
          collection={docEdit.collection}
          docId={docEdit.id}
          onSaved={() => void run()}
          onClose={() => setDocEdit(null)}
        />
      ) : null}
      {writeOpen && conn ? (
        <DocumentWritePanel
          connection={conn}
          database={tab.database}
          onClose={() => setWriteOpen(false)}
          onDone={() => void run()}
        />
      ) : null}
    </div>
  );
}
