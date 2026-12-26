import { FileCode2, LayoutDashboard, Network, Plus, Table2, TerminalSquare, Wrench, X } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { useApp } from '../store';
import ErrorBoundary from './ErrorBoundary';
import { PaneSplitter } from './PaneSplitter';
import { PANE } from '../lib/layout';
import { Welcome } from './Welcome';
import { OnboardingStrip } from './OnboardingStrip';
import { t as tr } from '../i18n';

// 每种页签一个异步块：查询编辑器（CodeMirror ~440KB）和数据/图表视图只在切到该页签时取。
const AgentPanel = lazy(() => import('./AgentPanel').then((m) => ({ default: m.AgentPanel })));
const DashboardView = lazy(() => import('./DashboardView').then((m) => ({ default: m.DashboardView })));
const DataView = lazy(() => import('./DataView').then((m) => ({ default: m.DataView })));
const DesignView = lazy(() => import('./DesignView').then((m) => ({ default: m.DesignView })));
const QueryView = lazy(() => import('./QueryView').then((m) => ({ default: m.QueryView })));
const RelationsView = lazy(() => import('./RelationsView').then((m) => ({ default: m.RelationsView })));

function ViewFallback({ fill }: { fill?: boolean }) {
  return (
    <div className="loading-inline" style={fill ? { padding: '36px 0', justifyContent: 'center', width: '100%' } : { padding: '18px 12px' }}>
      <span className="spinner" aria-label="loading" />
    </div>
  );
}

function TabIcon({ kind }: { kind: string }) {
  if (kind === 'query') return <TerminalSquare size={12} />;
  if (kind === 'data') return <Table2 size={12} />;
  if (kind === 'design') return <Wrench size={12} />;
  if (kind === 'relations') return <Network size={12} />;
  if (kind === 'dashboard') return <LayoutDashboard size={12} />;
  return <FileCode2 size={12} />;
}

/**
 * viewportWidth / sidebarFlowWidth / agentWidth / agentMax 全部来自 App 的 computePaneLayout，
 * 这里不再自己推导宽度：之前本组件按 viewport 又算了一遍 agentMax，和 App 的预算对不上。
 */
export function Workspace({
  viewportWidth,
  sidebarFlowWidth,
  agentWidth,
  agentMax,
}: {
  viewportWidth: number;
  sidebarFlowWidth: number;
  agentWidth: number;
  agentMax: number;
}) {
  const tabs = useApp((s) => s.tabs);
  const activeTabId = useApp((s) => s.activeTabId);
  const setActiveTab = useApp((s) => s.setActiveTab);
  const closeTab = useApp((s) => s.closeTab);
  const openQuery = useApp((s) => s.openQuery);
  const agentOpen = useApp((s) => s.agentOpen);
  const setAgentWidth = useApp((s) => s.setAgentWidth);
  const openContextMenu = useApp((s) => s.openContextMenu);
  const t = useApp((s) => s.t);
  const txByConnection = useApp((s) => s.txByConnection);

  const active = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];

  return (
    <>
      <main className="workspace">
        <div className="tabs">
          {tabs.map((tab) => (
            // §8.2：标签外层改 div，切换/关闭各是真 button——原来 button 里套
            // span onClick，键盘既到不了关闭按钮也读不出它是按钮。e2e 依赖的
            // .tab/.tab-close/data-testid 类名全部原样保留在外层 div 上。
            <div
              key={tab.id}
              className={`tab ${tab.id === active?.id ? 'active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                const others = tabs.filter((item) => item.id !== tab.id).length;
                openContextMenu(e.clientX, e.clientY, [
                  { label: tr("关闭"), onClick: () => closeTab(tab.id) },
                  { label: tr("关闭其它"), disabled: others === 0, onClick: () => useApp.getState().closeOtherTabs(tab.id) },
                  { label: tr("关闭全部"), onClick: () => useApp.getState().closeAllTabs() },
                ]);
              }}
              title={tab.title}
              data-testid={`tab-${tab.kind}`}
            >
              <TabIcon kind={tab.kind} />
              {'connectionId' in tab && txByConnection[tab.connectionId] ? (
                <span
                  data-testid="tab-tx-indicator"
                  aria-label={tr("事务中")}
                  title={tr("事务中")}
                  style={{ display: 'inline-block', width: 6, height: 6, borderRadius: '50%', background: 'var(--warning, var(--accent))', flex: 'none' }}
                />
              ) : null}
              <button
                type="button"
                className="tab-label"
                // 点击冒泡到外层 div 统一 setActiveTab，这里只管焦点与键盘语义。
                aria-label={tab.title}
              >
                <span className="truncate" style={{ maxWidth: 150 }}>{tab.title}</span>
              </button>
              {tab.kind !== 'welcome' ? (
                <button
                  type="button"
                  className="tab-close"
                  // 关闭的是哪个标签要说出来——一排同名「关闭」按钮对读屏等于摆设。
                  aria-label={tr("关闭 {0}", { 0: tab.title })}
                  title={tr("关闭")}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(tab.id);
                  }}
                >
                  <X size={11} />
                </button>
              ) : null}
            </div>
          ))}
          <button className="tab-add" title={t('newQuery')} onClick={() => openQuery()}>
            <Plus size={14} />
          </button>
          <div className="tab-spacer" />
        </div>
        <OnboardingStrip />
        {/* docs/36 §4.1 U-4：每个标签页一层错误边界，崩的只是这一页。
            key 绑 tab id：崩溃后「重试」只重挂本页子树；切换标签页本身就是
            换边界实例，天然从上一页的崩溃态里出来。 */}
        <ErrorBoundary key={active?.id ?? 'none'} label={active?.title} onCloseTab={active && active.kind !== 'welcome' ? () => closeTab(active.id) : undefined}>
          <Suspense fallback={<ViewFallback fill />}>
            {active?.kind === 'welcome' || !active ? <Welcome /> : null}
            {active?.kind === 'data' ? <DataView tab={active} /> : null}
            {active?.kind === 'query' ? <QueryView tab={active} /> : null}
            {active?.kind === 'design' ? <DesignView tab={active} /> : null}
            {active?.kind === 'relations' ? <RelationsView tab={active} /> : null}
            {active?.kind === 'dashboard' ? <DashboardView tab={active} /> : null}
          </Suspense>
        </ErrorBoundary>
      </main>
      {agentOpen ? (
        <>
          <PaneSplitter
            side="right"
            width={agentWidth}
            min={PANE.agent.min}
            max={agentMax}
            onChange={(width) => setAgentWidth(width)}
            onCommit={(width) => setAgentWidth(width, true)}
            testId="splitter-agent"
          />
          <Suspense fallback={<ViewFallback />}>
            <AgentPanel />
          </Suspense>
        </>
      ) : null}
    </>
  );
}
