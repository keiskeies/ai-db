import { useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, Loader2, RefreshCw, Square } from 'lucide-react';
import { api, streamTransfer } from '../../lib/api';
import { useApp } from '../../store';
import { DatabaseSelect } from '../DatabaseSelect';
import { askConfirm } from '../AskDialog';
import { Select, Option } from '../ui';
import { t as tr } from '../../i18n';

/** 行键：多 schema 下同名表不能互相覆盖（F-CMP-2/F-CMP-9）。 */
function rowKey(row: { schema?: string; table: string }): string {
  return row.schema ? `${row.schema}.${row.table}` : row.table;
}

export function DataCompareTool() {
  const connections = useApp((s) => s.connections);
  const activeConnectionId = useApp((s) => s.activeConnectionId);
  const notify = useApp((s) => s.notify);
  const [sourceId, setSourceId] = useState(activeConnectionId ?? connections[0]?.id ?? '');
  const [targetId, setTargetId] = useState(connections.find((c) => c.id !== activeConnectionId)?.id ?? connections[0]?.id ?? '');
  const [sourceDb, setSourceDb] = useState('');
  const [targetDb, setTargetDb] = useState('');
  const [result, setResult] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const controllerRef = useRef<AbortController | null>(null);
  const compareControllerRef = useRef<AbortController | null>(null);

  // 组件卸载时中止在途的替换同步：否则网关继续写目标库而界面已消失。
  useEffect(() => () => {
    controllerRef.current?.abort();
    compareControllerRef.current?.abort();
  }, []);

  const compare = async () => {
    compareControllerRef.current?.abort();
    const controller = new AbortController();
    compareControllerRef.current = controller;
    setLoading(true);
    setResult(null);
    setSelected(new Set());
    try {
      const { result: compared } = await api.compareData(
        { sourceId, sourceDatabase: sourceDb || undefined, targetId, targetDatabase: targetDb || undefined },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setResult(compared);
      setSelected(new Set(compared.rows.filter((row: any) => row.status === 'different').map((row: any) => rowKey(row))));
    } catch (err: any) {
      if (controller.signal.aborted || err?.name === 'AbortError') {
        if (compareControllerRef.current === controller) notify('warning', tr("已取消数据对比"));
      } else notify('error', tr("数据对比失败"), err?.message);
    } finally {
      if (compareControllerRef.current === controller) {
        compareControllerRef.current = null;
        setLoading(false);
      }
    }
  };

  // T9（docs/38）：走 SSE 流式传输而非裸 POST——30s 默认超时曾把大表同步腰斩成
  // 「同步失败」而网关还在后台写；流式带来取消能力与真实终止态归因。
  const sync = async () => {
    // 多 schema 同名表必须带上 schema 限定名一起提交，否则传输端只能按裸名命中
    // 所有 schema 的同名表，替换同步会写错目标（F-CMP-2/F-CMP-9）。
    const selectedTables = (result?.rows ?? [])
      .filter((row: any) => selected.has(rowKey(row)))
      .map((row: any) => rowKey(row));
    if (!selectedTables.length) return;
    if (!(await askConfirm({ title: tr("替换目标数据"), message: tr("将用源数据替换目标中 {0} 张表。", [selectedTables.length]), detail: tr("目标表会先清空再写入，原数据不可恢复。"), danger: true, confirmLabel: tr("替换") }))) return;
    setLoading(true);
    const controller = new AbortController();
    controllerRef.current = controller;
    let done = false;
    let totalRows = 0;
    let failedTables = 0;
    try {
      await streamTransfer(
        { sourceId, sourceDatabase: sourceDb || undefined, targetId, targetDatabase: targetDb || undefined, tables: selectedTables, mode: 'replace', createMissing: true },
        (event) => {
          if (event.type === 'table-error') failedTables += 1;
          if (event.type === 'done') {
            done = true;
            totalRows = event.result.totalRows;
            failedTables = event.result.results.filter((item) => item.status === 'error').length;
          }
        },
        controller.signal,
      );
      if (done && failedTables) notify('warning', tr("部分失败"), tr("{0} 张表失败 · {1} 行已写入", [failedTables, totalRows]));
      else if (done) notify('success', tr("数据同步完成"), tr("{0} 行", [totalRows]));
      else if (controller.signal.aborted) notify('warning', tr("已取消数据传输"), tr("已写入的数据保留，未执行的表不再开始"));
      // 流自然结束但没收到 done 且没坏帧（如网关被硬杀）：结果不可信，明确报中断。
      else notify('error', tr("同步失败"), tr("连接已中断，传输结果可能不完整"));
    } catch (err: any) {
      if (controller.signal.aborted && !done) notify('warning', tr("已取消数据传输"), tr("已写入的数据保留，未执行的表不再开始"));
      else if (!done) notify('error', tr("同步失败"), err?.message);
      // done 之后才断开的异常不影响已完成的事实，下面照常刷新对比。
      else notify('success', tr("数据同步完成"), tr("{0} 行", [totalRows]));
    } finally {
      controllerRef.current = null;
      // done 后刷新对比看真实差异；compare 自己管 loading，别提前置 false 打架。
      if (done) await compare();
      else setLoading(false);
    }
  };

  return (
    <div className="tool-pane">
      <div className="tool-pane-head">
        <ArrowLeftRight size={15} /> {tr(" 数据对比 ")}<span className="muted">{tr("行数与表存在性对比；可直接替换同步")}</span>
      </div>
      <div className="tool-row">
        <div className="field" style={{ flex: 1, minWidth: 220 }}>
          <label>{tr("源连接 / 数据库")}</label>
          <div className="row gap-6">
            <Select className="select" style={{ flex: 1 }} value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
              {connections.map((conn) => <Option key={conn.id} value={conn.id}>{conn.name}</Option>)}
            </Select>
            <DatabaseSelect connectionId={sourceId} value={sourceDb} onChange={setSourceDb} testId="compare-source-db" />
          </div>
        </div>
        <div className="field" style={{ flex: 1, minWidth: 220 }}>
          <label>{tr("目标连接 / 数据库")}</label>
          <div className="row gap-6">
            <Select className="select" style={{ flex: 1 }} value={targetId} onChange={(e) => setTargetId(e.target.value)}>
              {connections.map((conn) => <Option key={conn.id} value={conn.id}>{conn.name}</Option>)}
            </Select>
            <DatabaseSelect connectionId={targetId} value={targetDb} onChange={setTargetDb} testId="compare-target-db" />
          </div>
        </div>
        <button className="btn primary" style={{ alignSelf: 'flex-end' }} onClick={() => void compare()} disabled={loading}>
          {loading ? <Loader2 size={12} className="spin" style={{ animation: 'spin .8s linear infinite' }} /> : <RefreshCw size={12} />}{tr(" 对比 ")}</button>
        {loading && compareControllerRef.current ? (
          <button className="btn ghost" data-testid="compare-cancel" style={{ alignSelf: 'flex-end' }} onClick={() => compareControllerRef.current?.abort()}>
            <Square size={10} /> {tr("取消对比")}
          </button>
        ) : null}
      </div>
      <div className="tool-scroll">
        {!result ? (
          <div className="dash-empty">{tr("选择源/目标连接后对比各表行数与存在性。差异表可勾选后使用“替换同步”（清空目标表并复制源数据）。")}</div>
        ) : (
          <>
            <div className="tool-summary">
              {result.source} → {result.target}{tr(" · 相同 ")}{result.same}{tr(" · 不同 ")}{result.different}{tr(" · 缺失 ")}{result.missing}
            </div>
            <div className="panel">
              <div className="panel-head">{tr("表 ")}<span className="badge">{result.rows.length}</span><div className="spacer" /><span className="muted">{tr("已选 ")}{selected.size}</span></div>
              <div className="transfer-list">
                {result.rows.map((row: any) => (
                  <label key={rowKey(row)} className="transfer-row">
                    <input
                      type="checkbox"
                      checked={selected.has(rowKey(row))}
                      onChange={(e) => {
                        const next = new Set(selected);
                        if (e.target.checked) next.add(rowKey(row));
                        else next.delete(rowKey(row));
                        setSelected(next);
                      }}
                      disabled={row.status === 'same' || row.status === 'missing'}
                    />
                    <span className={`badge ${row.status === 'same' ? 'read' : row.status === 'different' ? 'write' : row.status === 'missing' ? 'destructive' : ''}`}>{row.status}</span>
                    <span className="mono">{rowKey(row)}</span>
                    <span className="spacer" />
                    <span className="muted" style={{ fontSize: 10 }}>
                      {row.status === 'missing' ? tr("目标缺少表") : `${row.sourceRows.toLocaleString()} → ${row.targetRows?.toLocaleString?.() ?? '?'}`}
                      {row.error ? ` · ${row.error}` : ''}
                    </span>
                  </label>
                ))}
              </div>
            </div>
            <div className="row" style={{ justifyContent: 'flex-end', marginTop: 8 }}>
              {/* controllerRef 只在 sync 期间非空；对比中的取消按钮在顶部（compare-cancel）。 */}
              {loading && controllerRef.current ? (
                <button className="btn ghost" data-testid="compare-sync-cancel" onClick={() => controllerRef.current?.abort()}>
                  <Square size={10} /> {tr(" 取消 ")}
                </button>
              ) : null}
              <button className="btn primary" onClick={() => void sync()} disabled={!selected.size || loading}>
                <ArrowLeftRight size={12} /> {tr(" 替换同步所选（")}{selected.size}）
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
