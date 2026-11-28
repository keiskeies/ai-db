import { useEffect, useState } from 'react';
import { Loader2, ShieldCheck, Trash2 } from 'lucide-react';
import { t as tr } from '../i18n';
import { api } from '../lib/api';

type Mode = 'off' | 'local' | 'upload';

interface TelemetryView {
  mode: Mode;
  prefs: { consent: boolean; optInShown: boolean };
  promptDue: boolean;
  events: Array<{ type: string; ts: string }>;
  aggregate: { totalEvents: number; byType: Record<string, number>; approval: { total: number; rejectionRate: number }; toolFailureRate: number } | null;
}

/**
 * 隐私优先遥测面板（docs/28 §2.3 / A6）。默认只写本地环形缓冲；上报是显式 opt-in，
 * 且只发聚合值（不含 SQL、库名、表名、host、参数）。设置页可查看与清空。
 * off 是硬关闭（环境变量 AIDB_TELEMETRY=off 或企业策略），用户在此看不到可开启的上报。
 */
export function TelemetryCard() {
  const [view, setView] = useState<TelemetryView | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => void api.telemetry().then(setView).catch(() => setView(null));
  useEffect(load, []);

  const setPrefs = (patch: { consent?: boolean; optInShown?: boolean }) =>
    void api.telemetrySetPrefs(patch).then((r) => setView((v) => (v ? { ...v, mode: r.mode, prefs: r.prefs, promptDue: false } : v)));
  const clear = () => api.telemetryClear().then(() => load());

  if (!view) {
    return (
      <div className="telemetry-card" data-testid="telemetry-card">
        <div className="telemetry-card-head">
          <ShieldCheck size={14} />
          <span>{tr('匿名使用数据')}</span>
        </div>
        <p className="hint">{tr('正在读取遥测设置…')}</p>
      </div>
    );
  }

  const off = view.mode === 'off';
  const byType = view.aggregate?.byType ?? {};
  const top = Object.entries(byType).sort((a, b) => b[1] - a[1]).slice(0, 5);

  return (
    <div className="telemetry-card" data-testid="telemetry-card">
      <div className="telemetry-card-head">
        <ShieldCheck size={14} />
        <span>{tr('匿名使用数据')}</span>
        <span className="badge">{off ? tr('已强制关闭') : view.prefs.consent ? tr('上报已开启') : tr('仅本地记录')}</span>
      </div>

      <p className="desc">
        {tr('默认只在本地环形缓冲里记录匿名事件（不含 SQL、库名、表名、host 或参数）。开启上报后也只发送聚合统计，不发送任何可识别你或你数据的内容。')}
      </p>

      {view.promptDue && !view.prefs.consent ? (
        <div className="telemetry-optin" data-testid="telemetry-optin">
          <p>{tr('要不要帮我们改进 AiDB Studio？开启后会在你使用功能时收集匿名聚合统计（如查询耗时区间、工具失败率），帮助我们判断哪些优化真正有效。')}</p>
          <div className="row gap-6">
            <button className="btn small primary" data-testid="telemetry-consent-yes" onClick={() => setPrefs({ consent: true, optInShown: true })}>
              {tr('允许匿名统计')}
            </button>
            <button className="btn small" data-testid="telemetry-consent-no" onClick={() => setPrefs({ optInShown: true })}>
              {tr('仅本地，不上传')}
            </button>
          </div>
        </div>
      ) : null}

      {!view.prefs.consent ? (
        <button className="btn small ghost" data-testid="telemetry-enable" onClick={() => setPrefs({ consent: true })}>
          {tr('开启匿名上报')}
        </button>
      ) : (
        <button className="btn small ghost" data-testid="telemetry-disable" onClick={() => setPrefs({ consent: false })}>
          {tr('停止匿名上报')}
        </button>
      )}

      {off ? (
        <p className="hint">{tr('由环境变量 AIDB_TELEMETRY=off 或企业策略强制关闭，个人无法开启。')}</p>
      ) : null}

      <div className="telemetry-stats">
        <div className="telemetry-stat">
          <span className="telemetry-stat-num">{view.aggregate?.totalEvents ?? 0}</span>
          <span>{tr('本地事件')}</span>
        </div>
        <div className="telemetry-stat">
          <span className="telemetry-stat-num">{Math.round((view.aggregate?.approval?.rejectionRate ?? 0) * 100)}%</span>
          <span>{tr('审批驳回率')}</span>
        </div>
        {top.map(([type, count]) => (
          <div className="telemetry-stat" key={type}>
            <span className="telemetry-stat-num">{count}</span>
            <span className="telemetry-stat-type">{type}</span>
          </div>
        ))}
      </div>

      <button className="btn small ghost danger" data-testid="telemetry-clear" onClick={() => { setBusy(true); void clear().finally(() => setBusy(false)); }}>
        {busy ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />} {tr('清空本地事件')}
      </button>
    </div>
  );
}
