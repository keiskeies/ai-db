import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeftRight, Loader2, Play } from 'lucide-react';
import { api } from '../../lib/api';
import { useApp } from '../../store';
import { DatabaseSelect } from '../DatabaseSelect';
import { askConfirm } from '../AskDialog';
import { Select, Option } from '../ui';
import { t as tr } from '../../i18n';

interface DiffChange {
  kind: string;
  table: string;
  schema?: string;
  column?: string;
  detail: string;
  sql?: string;
  destructive?: boolean;
  manual?: boolean;
}
interface DiffTable {
  name: string;
  schema?: string;
  status: 'added' | 'removed' | 'changed' | 'unchanged';
  changes: DiffChange[];
  sql: string[];
}

function tableLabel(table: { schema?: string; name: string }): string {
  return table.schema ? `${table.schema}.${table.name}` : table.name;
}

export function SchemaCompareTool() {
  const connections = useApp((s) => s.connections);
  const activeConnectionId = useApp((s) => s.activeConnectionId);
  const loadSchema = useApp((s) => s.loadSchema);
  const notify = useApp((s) => s.notify);
  const [sourceId, setSourceId] = useState(activeConnectionId ?? connections[0]?.id ?? '');
  const [targetId, setTargetId] = useState(connections.find((c) => c.id !== activeConnectionId)?.id ?? connections[0]?.id ?? '');
  const [sourceDatabase, setSourceDatabase] = useState('');
  const [targetDatabase, setTargetDatabase] = useState('');
  const [diff, setDiff] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  // F-CMP-8：是否生成 DROP（默认与 /diff 约定一致：不删除），以及表范围过滤、只生成 SQL。
  const [includeDrops, setIncludeDrops] = useState(false);
  const [tableFilter, setTableFilter] = useState('');
  const [sqlOnly, setSqlOnly] = useState(false);
  const compareControllerRef = useRef<AbortController | null>(null);

  useEffect(() => () => compareControllerRef.current?.abort(), []);

  const parseTableFilter = (): string[] | undefined => {
    const items = tableFilter.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean);
    return items.length ? items : undefined;
  };

  const compare = async () => {
    if (!sourceId || !targetId) return;
    compareControllerRef.current?.abort();
    const controller = new AbortController();
    compareControllerRef.current = controller;
    setLoading(true);
    setDiff(null);
    try {
      const result = await api.compareSchemas(
        {
          sourceId,
          sourceDatabase: sourceDatabase || undefined,
          targetId,
          targetDatabase: targetDatabase || undefined,
          includeDrops,
          tables: parseTableFilter(),
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setDiff(result.diff);
    } catch (err: any) {
      if (controller.signal.aborted || err?.name === 'AbortError') notify('warning', tr("已取消结构对比"));
      else notify('error', tr("结构对比失败"), err?.message);
    } finally {
      if (compareControllerRef.current === controller) {
        compareControllerRef.current = null;
        setLoading(false);
      }
    }
  };

  const sync = async () => {
    if (!diff?.sql?.length || sqlOnly) return;
    const destructiveChanges: DiffChange[] = diff.tables.flatMap((table: DiffTable) =>
      table.changes.filter((change) => change.destructive && change.sql),
    );
    const manualChanges: DiffChange[] = diff.tables.flatMap((table: DiffTable) => table.changes.filter((change) => change.manual));
    const destructive = destructiveChanges.length > 0;
    const detailLines = [
      ...(destructive ? [tr("建议先备份目标库。"), ...destructiveChanges.map((change) => `• ${change.detail}`)] : []),
      ...(manualChanges.length ? [tr("另有 {0} 项变更无法自动生成 SQL，需手工处理。", [manualChanges.length])] : []),
    ].join('\n');
    const ok = await askConfirm({
      title: tr("同步结构到目标库"),
      message: destructive
        ? tr("共 {0} 条语句，其中 {1} 条为破坏性变更（会删除目标表/列/索引/外键）。", [diff.sql.length, destructiveChanges.length])
        : tr("将执行 {0} 条变更语句到目标库。", [diff.sql.length]),
      detail: detailLines || undefined,
      danger: destructive,
      confirmLabel: tr("同步"),
    });
    if (!ok) return;
    setSyncing(true);
    try {
      await api.syncSchema({ connectionId: targetId, database: targetDatabase || undefined, statements: diff.sql });
      notify('success', tr("结构同步完成"), tr("{0} 条语句", [diff.sql.length]));
      await loadSchema(targetId, true);
      await compare();
    } catch (err: any) {
      notify('error', tr("同步失败"), err?.message);
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="tool-pane">
      <div className="tool-pane-head">
        <ArrowLeftRight size={15} /> {tr(" 结构对比与同步 ")}<span className="muted">{tr("生成目标方言 DDL，执行前确认")}</span>
      </div>
      <div className="tool-row" style={{ flexWrap: 'wrap' }}>
        <div className="field" style={{ flex: 1, minWidth: 150 }}>
          <label>{tr("源连接")}</label>
          <Select className="select" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
            {connections.map((conn) => <Option key={conn.id} value={conn.id}>{conn.name} · {conn.engine}</Option>)}
          </Select>
        </div>
        <div className="field" style={{ flex: 1, minWidth: 150 }}>
          <label>{tr("源数据库")}</label>
          <DatabaseSelect connectionId={sourceId} value={sourceDatabase} onChange={setSourceDatabase} testId="schema-compare-source-db" />
        </div>
        <div className="field" style={{ flex: 1, minWidth: 150 }}>
          <label>{tr("目标连接")}</label>
          <Select className="select" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
            {connections.map((conn) => <Option key={conn.id} value={conn.id}>{conn.name} · {conn.engine}</Option>)}
          </Select>
        </div>
        <div className="field" style={{ flex: 1, minWidth: 150 }}>
          <label>{tr("目标数据库")}</label>
          <DatabaseSelect connectionId={targetId} value={targetDatabase} onChange={setTargetDatabase} testId="schema-compare-target-db" />
        </div>
        <button className="btn primary" style={{ alignSelf: 'flex-end' }} onClick={() => void compare()} disabled={loading || !sourceId || !targetId}>
          {loading ? <Loader2 size={12} className="spin" style={{ animation: 'spin .8s linear infinite' }} /> : <ArrowLeftRight size={12} />}{tr(" 对比 ")}</button>
        {loading ? (
          <button className="btn ghost" data-testid="schema-compare-cancel" style={{ alignSelf: 'flex-end' }} onClick={() => compareControllerRef.current?.abort()}>
            {tr("取消对比")}
          </button>
        ) : null}
      </div>

      <div className="tool-row" style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <div className="field" style={{ flex: 1, minWidth: 240 }}>
          <label>{tr("表范围（可选）")}</label>
          <input
            className="input mono"
            value={tableFilter}
            onChange={(e) => setTableFilter(e.target.value)}
            placeholder={tr("留空对比全部表；可填表名或 schema.table，逗号分隔")}
          />
        </div>
        <label className="checkbox" style={{ alignSelf: 'center' }}>
          <input type="checkbox" checked={includeDrops} onChange={(e) => setIncludeDrops(e.target.checked)} />
          {tr("包含删除（DROP）")}
        </label>
        <label className="checkbox" style={{ alignSelf: 'center' }}>
          <input type="checkbox" checked={sqlOnly} onChange={(e) => setSqlOnly(e.target.checked)} />
          {tr("仅生成 SQL，不同步")}
        </label>
      </div>

      <div className="tool-scroll">
        {!diff ? (
          <div className="dash-empty">{tr("选择源与目标连接后开始对比。将识别新增/删除表、列变更与索引差异，并按目标引擎生成 DDL。")}</div>
        ) : (
          <>
            <div className="tool-summary">
              {tr(" 源 ")}{diff.sourceTables}{tr(" 表 → 目标 ")}{diff.targetTables}{tr(" 表 · 新增 ")}{diff.summary.added}{tr(" / 删除 ")}{diff.summary.removed}{tr(" / 变更 ")}{diff.summary.changed} · {diff.summary.statements}{tr(" 条语句 ")}{diff.source.engine !== diff.target.engine ? <span className="badge write" style={{ marginLeft: 8 }}>{tr("跨引擎：请检查类型映射")}</span> : null}
            </div>
            <div className="diff-list">
              {diff.tables.filter((table: DiffTable) => table.status !== 'unchanged').map((table: DiffTable) => (
                <div key={tableLabel(table)} className="diff-item">
                  <div className="diff-head">
                    <span className={`badge ${table.status === 'added' ? 'read' : table.status === 'removed' ? 'destructive' : 'write'}`}>{table.status.toUpperCase()}</span>
                    <strong className="mono">{tableLabel(table)}</strong>
                    <span className="muted" style={{ fontSize: 10 }}>{table.changes.length}{tr(" 项变更")}</span>
                    {table.changes.some((change) => change.destructive) ? <AlertTriangle size={11} style={{ color: 'var(--warning)' }} /> : null}
                  </div>
                  {table.changes.map((change, index) => (
                    <div key={index} className="diff-change">
                      <span className="muted">{change.destructive ? '⚠' : '·'} {change.detail}</span>
                      {change.manual ? <span className="badge write" style={{ marginLeft: 6 }}>{tr("需手工处理")}</span> : null}
                      {change.sql ? <pre className="sql-block" style={{ marginTop: 3 }}>{change.sql}</pre> : null}
                    </div>
                  ))}
                </div>
              ))}
              {!diff.tables.some((table: DiffTable) => table.status !== 'unchanged') ? <div className="dash-empty">{tr("两个结构完全一致。")}</div> : null}
            </div>
            {diff.sql.length ? (
              <div className="tool-section">
                <div className="tool-section-title">{tr("同步 SQL")}</div>
                <pre className="sql-block" style={{ maxHeight: 240, overflow: 'auto' }}>{diff.sql.join('\n\n')}</pre>
                <div className="row" style={{ justifyContent: 'flex-end', marginTop: 6 }}>
                  {sqlOnly ? <span className="muted">{tr("已开启仅生成 SQL：不会同步到目标。")}</span> : null}
                  <button className="btn primary" onClick={() => void sync()} disabled={syncing || sqlOnly}>
                    {syncing ? <Loader2 size={12} className="spin" style={{ animation: 'spin .8s linear infinite' }} /> : <Play size={12} />}{tr(" 同步到目标 ")}</button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
