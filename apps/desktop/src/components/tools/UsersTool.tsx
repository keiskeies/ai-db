import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyRound, Loader2, Plus, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { useApp } from '../../store';
import { askConfirm } from '../AskDialog';
import { SecretInput, Select, Option } from '../ui';
import { t as tr } from '../../i18n';

export function UsersTool() {
  const connections = useApp((s) => s.connections);
  const activeConnectionId = useApp((s) => s.activeConnectionId);
  const notify = useApp((s) => s.notify);
  const [connectionId, setConnectionId] = useState(activeConnectionId ?? connections[0]?.id ?? '');
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  // 与 users.json 的 action 默认值（list）对齐：打开面板先看账户列表，不默认落在有副作用的创建上。
  const [form, setForm] = useState({ action: 'list', name: '', host: '%', password: '', privileges: 'SELECT', scope: '*.*', role: '' });
  const conn = connections.find((item) => item.id === connectionId);
  // 序列号守卫 + 可取消：切换连接/卸载后在飞旧请求不得回写新连接的账户列表或误报失败（F-cross-2）。
  const connectionRef = useRef(connectionId);
  connectionRef.current = connectionId;
  const loadSeq = useRef(0);
  const loadAbort = useRef<AbortController | null>(null);
  const actionAbort = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    if (!connectionId) return;
    const seq = ++loadSeq.current;
    loadAbort.current?.abort();
    const controller = new AbortController();
    loadAbort.current = controller;
    setLoading(true);
    try {
      const result = await api.users(connectionId, controller.signal);
      if (seq !== loadSeq.current || controller.signal.aborted) return;
      setData(result);
    } catch (err: any) {
      if (seq === loadSeq.current && !controller.signal.aborted) notify('error', tr("加载用户失败"), err?.message);
    } finally {
      if (seq === loadSeq.current) {
        setLoading(false);
        if (loadAbort.current === controller) loadAbort.current = null;
      }
    }
  }, [connectionId, notify]);

  useEffect(() => {
    setData(null);
    if (connectionId) void load();
    return () => {
      loadAbort.current?.abort();
      loadAbort.current = null;
      loadSeq.current++;
      actionAbort.current?.abort();
      actionAbort.current = null;
    };
  }, [connectionId, load]);

  const runAction = async (body: Record<string, unknown>, okText: string, failText: string): Promise<boolean> => {
    actionAbort.current?.abort();
    const controller = new AbortController();
    actionAbort.current = controller;
    const targetConnection = connectionId;
    try {
      await api.userAction({ connectionId: targetConnection, ...body }, controller.signal);
      if (controller.signal.aborted) return false;
      notify('success', okText);
      return true;
    } catch (err: any) {
      if (!controller.signal.aborted) notify('error', failText, err?.message);
      return false;
    } finally {
      if (actionAbort.current === controller) actionAbort.current = null;
    }
  };

  const submit = async () => {
    if (form.action === 'list') {
      await load();
      return;
    }
    if (!form.name) return;
    if (form.action === 'create' && !form.password) {
      notify('warning', tr("创建用户需要密码"));
      return;
    }
    if (form.action === 'drop') {
      if (!(await askConfirm({ message: tr("删除账户 {0}？", [form.name]), detail: tr("会执行 DROP USER，该操作不可撤销。"), danger: true, confirmLabel: tr("删除") }))) return;
    }
    if (await runAction({ ...form }, tr("操作已执行"), tr("操作失败"))) {
      setForm((current) => ({ ...current, name: '', password: '' }));
      if (connectionRef.current === connectionId) await load();
    }
  };

  return (
    <div className="tool-pane">
      <div className="tool-pane-head">
        <KeyRound size={15} /> {tr(" 用户与权限 ")}<span className="muted">{tr("账号、角色与授权（需要数据库管理员权限）")}</span>
      </div>
      <div className="tool-row">
        <Select className="select" value={connectionId} onChange={(e) => setConnectionId(e.target.value)} style={{ width: 240 }}>
          {connections.map((item) => <Option key={item.id} value={item.id}>{item.name} · {item.engine}</Option>)}
        </Select>
        <button className="btn" onClick={() => void load()} disabled={loading}>
          {loading ? <Loader2 size={12} className="spin" style={{ animation: 'spin .8s linear infinite' }} /> : <RefreshCw size={12} />}{tr(" 刷新 ")}</button>
        <span className="spacer" />
        {data?.supported ? <span className="badge">{data.users.length}{tr(" 个账户")}</span> : null}
      </div>

      {data?.supported === false ? (
        <div className="risk-banner"><ShieldAlert size={12} /> {data.note ?? tr("该引擎不支持用户管理")}</div>
      ) : (
        <div className="users-grid">
          <div className="panel">
            <div className="panel-head">{tr("操作 ")}<div className="spacer" />
              <button className="btn primary small" onClick={() => void submit()}><Plus size={11} /> {tr(" 执行")}</button>
            </div>
            <div className="tool-row" style={{ flexWrap: 'wrap', padding: 8 }}>
              <div className="field" style={{ width: 130 }}>
                <label>{tr("动作")}</label>
                <Select className="select" value={form.action} onChange={(e) => setForm({ ...form, action: e.target.value })}>
                  <Option value="list">{tr("列出账户")}</Option>
                  <Option value="create">{tr("创建")}</Option>
                  <Option value="grant">{tr("授权")}</Option>
                  <Option value="drop">{tr("删除")}</Option>
                </Select>
              </div>
              {form.action !== 'list' ? <div className="field" style={{ flex: 1, minWidth: 120 }}>
                <label>{tr("用户名")}</label>
                <input
                  className="input mono"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="app_user"
                  autoComplete="off"
                  name="aidb-db-user-name"
                  data-form-type="other"
                />
              </div> : null}
              {form.action !== 'list' && (conn?.engine === 'mysql' || conn?.engine === 'mariadb') ? (
                <div className="field" style={{ width: 120 }}>
                  <label>Host</label>
                  <input className="input mono" value={form.host} onChange={(e) => setForm({ ...form, host: e.target.value })} />
                </div>
              ) : null}
              {form.action === 'create' ? (
                <div className="field" style={{ flex: 1, minWidth: 140 }}>
                  <label>{tr("密码")}</label>
                  <SecretInput value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} name="aidb-db-user-password" />
                </div>
              ) : form.action === 'grant' ? (
                <div className="field" style={{ flex: 1, minWidth: 140 }}>
                  <label>{tr("角色 / 权限")}</label>
                  <input className="input mono" value={form.role || form.privileges} onChange={(e) => setForm({ ...form, role: e.target.value, privileges: e.target.value })} />
                </div>
              ) : null}
              {form.action === 'grant' && (conn?.engine === 'mysql' || conn?.engine === 'mariadb') ? (
                <div className="field" style={{ flex: 1, minWidth: 140 }}>
                  <label>{tr("作用域")}</label>
                  <input className="input mono" value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })} />
                </div>
              ) : null}
            </div>
            <div className="hint" style={{ padding: '0 10px 8px' }}>
              {tr(" 示例：MySQL 授权 `SELECT ON shop.*`；PostgreSQL 授予角色 `readonly`；其他引擎按 CREATE USER / GRANT 语法执行。所有操作写入审计。 ")}</div>
          </div>
          <div className="panel">
            <div className="panel-head">{tr("账户列表 ")}<span className="badge">{data?.users?.length ?? 0}</span></div>
            <div className="transfer-list" style={{ maxHeight: 360 }}>
              {(data?.users ?? []).map((user: any) => (
                <div key={`${user.name}_${user.host ?? ''}`} className="transfer-row">
                  <span className="status-led ok" />
                  <span className="mono">{user.name}{user.host ? `@${user.host}` : ''}</span>
                  <span className="muted" style={{ fontSize: 10 }}>{user.attributes?.join(' · ')}</span>
                  {user.superuser ? <span className="badge destructive">SUPER</span> : null}
                  {user.disabled ? <span className="badge write">DISABLED</span> : null}
                  <span className="spacer" />
                  <button
                    className="icon-btn danger"
                    title={tr("删除用户")}
                    onClick={async () => {
                      if (!(await askConfirm({ message: tr("删除账户 {0}？", [user.name]), detail: tr("会执行 DROP USER，该操作不可撤销。"), danger: true, confirmLabel: tr("删除") }))) return;
                      if (await runAction({ action: 'drop', name: user.name, host: user.host }, tr("账户已删除"), tr("删除失败"))) {
                        await load();
                      }
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
              {!data?.users?.length ? <div className="dash-empty">{tr("没有账户数据。")}</div> : null}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
