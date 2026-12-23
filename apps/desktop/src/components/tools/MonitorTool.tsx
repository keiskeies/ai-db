import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Loader2, RefreshCw, Skull } from 'lucide-react';
import { applyCapabilityDefaults, CAPABILITIES, getCapability, type Capability } from '@aidb/core';
import { api } from '../../lib/api';
import { useApp } from '../../store';
import { askConfirm } from '../AskDialog';
import { CapabilityForm } from './CapabilityForm';
import { t as tr } from '../../i18n';

/**
 * 服务器监控 —— 表单迁移到能力契约（`capabilities/monitor.json`）。
 *
 * 契约里只有 `connectionId` 一个字段，所以这里走的是 **可编辑 connection 字段**路径
 * （不传 `connectionId` prop，由 `CapabilityForm` 渲染连接选择器）。
 * 「每 10s 自动刷新」「终止会话」是 UI 行为，不属于表单字段，保持手写。
 */
/** 自动轮询间隔：一次未返回前不发下一次，避免慢连接上请求堆积（审计 F-OPS-1/H9）。 */
const MONITOR_POLL_INTERVAL_MS = 10_000;

export function MonitorTool() {
  const activeConnectionId = useApp((s) => s.activeConnectionId);
  const connections = useApp((s) => s.connections);
  const notify = useApp((s) => s.notify);
  const capability = useMemo<Capability>(() => getCapability('monitor') ?? CAPABILITIES[0], []);

  const [values, setValues] = useState<Record<string, unknown>>(() =>
    applyCapabilityDefaults(capability, { connectionId: activeConnectionId ?? connections[0]?.id ?? '' }),
  );
  const [monitor, setMonitor] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [auto, setAuto] = useState(true);

  const connectionId = String(values.connectionId ?? '');
  // 终止请求结束时用它判断用户是否已切换连接：切走后不能再拿旧连接的 load 回写界面。
  const connectionRef = useRef(connectionId);
  connectionRef.current = connectionId;
  // 序列号守卫：切换连接后，在飞旧请求返回时不得覆盖新连接的数据/清除新连接的加载态。
  const loadSeq = useRef(0);
  // 同一时刻只保留一个监控请求：轮询到达时若上一次还没回来就跳过，慢连接不再堆积请求。
  // 手动刷新（force）则取消上一次在途请求后立即发起新请求。
  const loadInFlight = useRef(false);
  const loadAbort = useRef<AbortController | null>(null);

  const load = useCallback(async (force = false) => {
    if (!connectionId) return;
    if (loadInFlight.current && !force) return;
    const seq = ++loadSeq.current;
    loadAbort.current?.abort();
    const controller = new AbortController();
    loadAbort.current = controller;
    loadInFlight.current = true;
    setLoading(true);
    try {
      const { monitor: data } = await api.monitor(connectionId, controller.signal);
      if (seq !== loadSeq.current || controller.signal.aborted) return;
      setMonitor(data);
    } catch (err: any) {
      // 主动取消（切换连接/手动刷新）不是失败，不弹错误提示。
      if (seq === loadSeq.current && !controller.signal.aborted) notify('error', tr("监控失败"), err?.message);
    } finally {
      if (seq === loadSeq.current) {
        loadInFlight.current = false;
        if (loadAbort.current === controller) loadAbort.current = null;
        setLoading(false);
      }
    }
  }, [connectionId, notify]);

  useEffect(() => {
    void load();
    return () => {
      loadAbort.current?.abort();
      loadAbort.current = null;
      loadInFlight.current = false;
    };
  }, [load]);

  useEffect(() => {
    if (!auto) return;
    const timer = setInterval(() => void load(), MONITOR_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [auto, load]);

  // 终止请求可取消：卸载/切换连接后不再回写提示，也避免把已取消当成失败弹错（F-cross-2）。
  const killAbort = useRef<AbortController | null>(null);
  useEffect(() => () => {
    killAbort.current?.abort();
    killAbort.current = null;
  }, []);

  const kill = async (sessionId: string) => {
    if (!(await askConfirm({ message: tr("终止会话 {0}？", [sessionId]), detail: tr("该操作不可撤销，会话会被服务端强制断开。"), danger: true, confirmLabel: tr("终止") }))) return;
    killAbort.current?.abort();
    const controller = new AbortController();
    killAbort.current = controller;
    const targetConnection = connectionId;
    try {
      await api.killSession({ connectionId: targetConnection, sessionId }, controller.signal);
      if (controller.signal.aborted) return;
      notify('success', tr("会话已终止"));
      if (connectionRef.current === targetConnection) await load(true);
    } catch (err: any) {
      if (!controller.signal.aborted) notify('error', tr("终止失败"), err?.message);
    } finally {
      if (killAbort.current === controller) killAbort.current = null;
    }
  };

  return (
    <div className="tool-pane">
      <div className="tool-pane-head">
        <Activity size={15} /> {tr(" 服务器监控 ")}<span className="muted">{tr(capability.title.zh)}{tr(" · 指标 / 会话 / 终止")}</span>
      </div>
      <div className="tool-row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <div style={{ width: 240 }}>
          <CapabilityForm
            capability={capability}
            values={values}
            onChange={(key, value) => {
              setValues((current) => ({ ...current, [key]: value }));
              if (key === 'connectionId') setMonitor(null);
            }}
            testIdPrefix="monitor"
          />
        </div>
        <button className="btn" onClick={() => void load(true)}>
          {loading ? <Loader2 size={12} className="spin" style={{ animation: 'spin .8s linear infinite' }} /> : <RefreshCw size={12} />}{tr(" 刷新 ")}</button>
        <label className="checkbox"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> {tr(" 每 10s 自动刷新")}</label>
        <span className="spacer" />
        {monitor?.version ? <span className="badge">{monitor.version}</span> : null}
      </div>
      <div className="tool-scroll">
        {!monitor ? <div className="dash-empty">{tr("选择连接以读取指标。")}</div> : null}
        {monitor?.error ? <div className="risk-banner">{monitor.error}</div> : null}
        {monitor?.sessionsError ? <div className="risk-banner">{tr("会话列表读取失败：{0}", [monitor.sessionsError])}</div> : null}
        <div className="monitor-grid">
          {(monitor?.sections ?? []).map((section: any) => (
            <div key={section.title} className="panel">
              <div className="panel-head">{section.title}{section.error ? <span className="badge destructive">{tr("错误")}</span> : null}</div>
              <div className="monitor-items">
                {section.items.map((item: any) => (
                  <div key={item.label} className="monitor-item">
                    <span>{item.label}</span>
                    <strong>{String(item.value)}</strong>
                  </div>
                ))}
                {section.error ? <div className="dash-empty" style={{ padding: 6 }}>{section.error}</div> : null}
              </div>
            </div>
          ))}
        </div>
        {monitor?.sessions?.length ? (
          <div className="panel" style={{ marginTop: 8 }}>
            <div className="panel-head">{tr("会话 ")}<span className="badge">{monitor.sessions.length}</span></div>
            <div className="mini-table-wrap">
              <table className="tool-table">
                <thead><tr><th>ID</th><th>{tr("用户")}</th><th>{tr("库")}</th><th>{tr("状态")}</th><th>{tr("耗时")}</th><th>SQL</th><th /></tr></thead>
                <tbody>
                  {monitor.sessions.slice(0, 50).map((session: any) => (
                    <tr key={session.id}>
                      <td className="mono">{session.id}</td>
                      <td>{session.user}</td>
                      <td>{session.database}</td>
                      <td>{session.state}</td>
                      <td>{session.elapsed}</td>
                      <td title={session.query}>{String(session.query ?? '').slice(0, 90)}</td>
                      <td>
                        <button className="icon-btn danger" title={tr("终止会话")} onClick={() => void kill(session.id)}>
                          <Skull size={12} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
