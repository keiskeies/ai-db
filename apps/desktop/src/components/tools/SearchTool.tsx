import { useEffect, useMemo, useRef, useState } from 'react';
import { FileSearch, Loader2, Search, Square } from 'lucide-react';
import { applyCapabilityDefaults, CAPABILITIES, getCapability, type Capability } from '@aidb/core';
import { api } from '../../lib/api';
import { useApp } from '../../store';
import { CapabilityForm } from './CapabilityForm';
import { t as tr } from '../../i18n';

interface ObjectMatch {
  kind: string;
  table: string;
  column?: string;
  detail?: string;
}
interface DataMatch {
  table: string;
  columns: string[];
  rows: unknown[][];
}
interface SearchFailure {
  table: string;
  message: string;
}
interface SearchResponse {
  objects: ObjectMatch[];
  data: DataMatch[];
  scannedTables: number;
  truncated?: boolean;
  candidateTables?: number;
  skippedTables?: number;
  failedTables?: SearchFailure[];
  objectsTruncated?: boolean;
  budgetExhausted?: boolean;
  rowLimitTables?: string[];
  columnLimitTables?: string[];
}

export function SearchTool() {
  const activeConnectionId = useApp((s) => s.activeConnectionId);
  const connections = useApp((s) => s.connections);
  const openData = useApp((s) => s.openData);
  const closeTools = useApp((s) => s.closeTools);
  const notify = useApp((s) => s.notify);
  const capability = useMemo<Capability>(() => getCapability('search') ?? CAPABILITIES[0], []);
  const [values, setValues] = useState<Record<string, unknown>>(() => applyCapabilityDefaults(capability));
  const query = String(values.query ?? '');
  const database = String(values.database ?? '');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SearchResponse | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const conn = connections.find((c) => c.id === activeConnectionId);

  // 组件卸载时中止在途搜索：否则网关还会把剩余表扫完。
  useEffect(() => () => controllerRef.current?.abort(), []);

  const run = async () => {
    if (!activeConnectionId) {
      notify('warning', tr("请先选择连接"));
      return;
    }
    if (!query.trim()) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    try {
      const res = await api.searchDatabase({
        connectionId: activeConnectionId,
        database: database || undefined,
        query,
        scope: (values.scope as 'all' | 'objects' | 'data') ?? 'all',
      }, controller.signal);
      if (controller.signal.aborted) return;
      setResult(res);
    } catch (err: any) {
      if (controller.signal.aborted) return;
      notify('error', tr("搜索失败"), err?.message);
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setLoading(false);
      }
    }
  };

  const cancel = () => controllerRef.current?.abort();

  return (
    <div className="tool-pane">
      <div className="tool-pane-head">
        <FileSearch size={15} /> {tr(" 数据库搜索 ")}<span className="muted">{tr("对象名称、注释与文本列内容")}</span>
      </div>
      <div className="tool-row">
        <div className="search-box" style={{ flex: 1 }}>
          <Search size={13} />
          <input value={query} onChange={(e) => setValues((current) => ({ ...current, query: e.target.value }))} onKeyDown={(e) => e.key === 'Enter' && void run()} placeholder={tr("表名、列名或任意文本…")} autoFocus />
        </div>
        <CapabilityForm
          capability={capability}
          values={values}
          onChange={(key, value) => setValues((current) => ({ ...current, [key]: value }))}
          connectionId={activeConnectionId ?? undefined}
          disabled={loading}
          testIdPrefix="search"
          // 关键词由上面的 search-box 承载，这里只渲染「库 / 范围」两个下拉
          omit={['query']}
        />
        <button className="btn primary" onClick={() => void run()} disabled={loading}>
          {loading ? <Loader2 size={12} className="spin" style={{ animation: 'spin .8s linear infinite' }} /> : <Search size={12} />}{tr(" 搜索 ")}</button>
        {loading ? (
          <button className="btn" onClick={cancel}>
            <Square size={10} /> {tr(" 取消搜索 ")}
          </button>
        ) : null}
      </div>
      <div className="tool-scroll">
        {result ? (
          <>
            <div className="tool-summary">
              {tr("已扫描 {0} / {1} 张表 · 对象 {2} · 数据命中 {3}", [result.scannedTables, result.candidateTables ?? result.scannedTables, result.objects.length, result.data.length])}
            </div>
            {result.truncated ? (
              <div className="setting-card" style={{ marginBottom: 8, borderColor: 'var(--warning)' }}>
                {result.skippedTables ? (
                  <div className="hint" style={{ color: 'var(--warning)' }}>
                    {tr("结果不完整：有 {0} 张表未扫描（已达 25 张表上限或时间预算耗尽）。", [result.skippedTables])}
                  </div>
                ) : null}
                {result.budgetExhausted ? (
                  <div className="hint" style={{ color: 'var(--warning)' }}>
                    {tr("搜索已达到 25 秒总预算，结果可能不完整。")}
                  </div>
                ) : null}
                {result.objectsTruncated ? (
                  <div className="hint" style={{ color: 'var(--warning)' }}>
                    {tr("对象命中超过 200 条，只显示前 200 条。")}
                  </div>
                ) : null}
                {result.rowLimitTables?.length ? (
                  <div className="hint" style={{ color: 'var(--warning)' }}>
                    {tr("有 {0} 张表命中达到 5 行上限，可能还有更多结果：{1}", [result.rowLimitTables.length, result.rowLimitTables.slice(0, 8).join("、")])}
                  </div>
                ) : null}
                {result.columnLimitTables?.length ? (
                  <div className="hint" style={{ color: 'var(--warning)' }}>
                    {tr("有 {0} 张表的文本列超过 6 列，只搜索了前 6 列：{1}", [result.columnLimitTables.length, result.columnLimitTables.slice(0, 8).join("、")])}
                  </div>
                ) : null}
                {result.failedTables?.length ? (
                  <>
                    <div className="hint" style={{ color: 'var(--danger)' }}>{tr("有 {0} 张表搜索失败：", [result.failedTables.length])}</div>
                    {result.failedTables.map((failure, index) => (
                      <div key={index} className="hint" style={{ color: 'var(--danger)' }}>
                        <span className="mono">{failure.table}</span>: {failure.message}
                      </div>
                    ))}
                  </>
                ) : null}
              </div>
            ) : null}
            {result.objects.length ? (
              <div className="tool-section">
                <div className="tool-section-title">{tr("对象")}</div>
                {result.objects.map((item, index) => (
                  <button
                    key={`${item.table}_${item.column ?? ''}_${index}`}
                    className="result-row"
                    onClick={() => {
                      openData(activeConnectionId!, item.table, database || conn?.database);
                      closeTools();
                    }}
                  >
                    <span className={`badge ${item.kind === 'column' ? 'ddl' : 'read'}`}>{item.kind}</span>
                    <span className="mono">{item.table}</span>
                    {item.column ? <span className="mono muted">.{item.column}</span> : null}
                    <span className="spacer" />
                    <span className="muted" style={{ fontSize: 10 }}>{item.detail ?? ''}</span>
                  </button>
                ))}
              </div>
            ) : null}
            {result.data.length ? (
              <div className="tool-section">
                <div className="tool-section-title">{tr("数据命中")}</div>
                {result.data.map((match) => (
                  <div key={match.table} className="data-match">
                    <div className="tool-row" style={{ marginBottom: 4 }}>
                      <span className="badge agent">rows</span>
                      <strong className="mono">{match.table}</strong>
                      <span className="muted" style={{ fontSize: 10 }}>{match.rows.length}{tr(" 行")}</span>
                      <span className="spacer" />
                      <button className="btn ghost small" onClick={() => { openData(activeConnectionId!, match.table, database || conn?.database); closeTools(); }}>
                        {tr(" 打开表 ")}</button>
                    </div>
                    <div className="mini-table-wrap">
                      <table className="tool-table">
                        <thead><tr>{match.columns.map((column) => <th key={column}>{column}</th>)}</tr></thead>
                        <tbody>
                          {match.rows.map((row, rowIndex) => (
                            <tr key={rowIndex}>
                              {row.map((value, index) => (
                                <td key={index} title={String(value)}>{value === null ? 'NULL' : typeof value === 'object' ? JSON.stringify(value) : String(value).slice(0, 80)}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            {!result.objects.length && !result.data.length ? <div className="dash-empty">{tr("没有匹配结果。")}</div> : null}
          </>
        ) : (
          <div className="dash-empty">{tr("输入关键词，跨表搜索表名、列名、注释与文本内容（总预算 25 秒，最多扫描 25 张表 × 6 个文本列 × 5 行）。")}</div>
        )}
      </div>
    </div>
  );
}
