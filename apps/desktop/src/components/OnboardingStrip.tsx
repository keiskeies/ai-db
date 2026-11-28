import { Check, ChevronRight, Database, Sparkles, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useApp } from '../store';
import { t as tr } from '../i18n';

/**
 * 首次运行 3 步引导（docs/28 §A2）。
 *
 * 一条贴在工作区顶部的轻量清单：不弹全屏遮罩、不做聚光灯巡游，只在对应区域
 * 给 11px 提示。三步各对应一个真实动作（连接 / 提问 / 存产物），完成即打勾；
 * 三步全齐自动折叠；可一键关闭（不再自动出现），也可在「帮助/关于」里重放。
 * 状态只落本地（UiPrefs），不上服务端。
 */
export function OnboardingStrip() {
  const open = useApp((s) => s.onboardingOpen);
  const completed = useApp((s) => s.onboardingCompleted);
  const dismissOnboarding = useApp((s) => s.dismissOnboarding);
  const openConnectionEditor = useApp((s) => s.openConnectionEditor);
  const setAgentOpen = useApp((s) => s.setAgentOpen);
  const openDashboard = useApp((s) => s.openDashboard);
  const openQuery = useApp((s) => s.openQuery);

  // onboardingOpen 是「现在就显示」的开关：首次运行由 store 自动置 true，
  // 关闭后置 false（且不再自动置 true），重放则显式再置 true。dismissed 只管自动展开，
  // 不影响「手动重放」——所以这里只看 open。
  if (!open) return null;

  const done = (step: number) => completed.includes(step);
  const allDone = done(1) && done(2) && done(3);

  const step1 = () => openConnectionEditor('new');
  const step2 = () => { setAgentOpen(true); openQuery(); };
  const step3 = () => openDashboard();

  const items: Array<{ n: number; icon: ReactNode; label: string; act: () => void; testid: string }> = [
    { n: 1, icon: <Database size={11} />, label: tr("连接一个数据库（或先用示例库）"), act: step1, testid: 'onboarding-step-1' },
    { n: 2, icon: <Sparkles size={11} />, label: tr("问一个问题，看到 SQL 与结果"), act: step2, testid: 'onboarding-step-2' },
    { n: 3, icon: <Check size={11} />, label: tr("把结果存成图表 / 仪表板 / 报告"), act: step3, testid: 'onboarding-step-3' },
  ];

  return (
    <div className="onboarding-strip" data-testid="onboarding-strip" role="note" aria-label={tr("首次使用引导")}>
      <span className="onboarding-lead">
        <Sparkles size={11} /> {tr(" 三步跑通 ")}
      </span>
      <div className="onboarding-steps">
        {items.map((item) => (
          <button
            key={item.n}
            className={`onboarding-step ${done(item.n) ? 'done' : ''}`}
            onClick={() => (done(item.n) ? undefined : item.act())}
            disabled={done(item.n)}
            data-testid={item.testid}
          >
            {done(item.n) ? <Check size={10} /> : item.icon}
            <span className="onboarding-step-n">{item.n}</span>
            <span className="onboarding-step-label">{item.label}</span>
            {done(item.n) ? null : <ChevronRight size={10} />}
          </button>
        ))}
      </div>
      <button className="icon-btn" title={tr("关闭")} aria-label={tr("关闭")} onClick={dismissOnboarding} data-testid="onboarding-dismiss">
        <X size={11} />
      </button>
      {allDone ? (
        <span className="onboarding-done-hint" data-testid="onboarding-done">{tr(" 全部完成 ")} <ChevronRight size={10} /></span>
      ) : null}
    </div>
  );
}
