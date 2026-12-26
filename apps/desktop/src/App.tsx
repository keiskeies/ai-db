import { useEffect, useState, useRef, lazy, Suspense, type ReactNode } from 'react';
import type { ContextMenuItem } from './store';
import { desktopBridge, type OpenTablePayload } from './lib/desktop';
import { installAppMenu, runMenuCommand } from './lib/appMenu';
import { FOCUS_CREATE, FOCUS_MORE, runLayoutEntry, type LayoutEntry } from './layout/entries';
import { PANE, computePaneLayout } from './lib/layout';
import {
  Archive,
  Bot,
  Boxes,
  Clipboard,
  Copy,
  ChevronDown,
  PanelLeft,
  Scissors,
  Braces,
  Cable,
  Clock,
  Eye,
  History,
  Layout,
  LayoutDashboard,
  Moon,
  MoreHorizontal,
  Network,
  Plus,
  Settings,
  Sun,
  Table2,
  TerminalSquare,
  Users,
  X,
} from 'lucide-react';
import { bridgeStatusView, flushAllSqlDrafts, flushPersistTabs, isTabDirty, pendingApprovalCount, useApp } from './store';
import { AskHost } from './components/AskDialog';
import { ContextMenuHost } from './components/ContextMenu';
import { PaneSplitter } from './components/PaneSplitter';
import { Sidebar } from './components/Sidebar';
import { ApprovalNotice } from './components/ApprovalNotice';
import { Toasts } from './components/ui';
import { Workspace } from './components/Workspace';
import { t as tr } from './i18n';

/**
 * 系统是否已经替我们画了窗口 chrome。
 * 与 electron/main.cjs 的 `titleBarStyle: darwin ? 'hiddenInset' : 'default'` 同源：Windows / Linux
 * 走默认边框，原生标题栏本身就带图标和「AiDB Studio」，应用内再画一遍 logo 加名称属于同屏重复；
 * macOS 用 hiddenInset，应用内这条标题栏是唯一的，品牌块必须保留。网页预览没有原生 chrome，同样保留。
 */
const nativeWindowChrome = !!desktopBridge && desktopBridge.platform !== 'darwin';

/** 缓存连接行的色点与环境徽章：与 Sidebar 的连接树同款色板，boot 时只是占位、不渲染整棵侧栏。 */
const BOOT_COLORS: Record<string, string> = {
  blue: '#5b93ff',
  green: '#46c46b',
  orange: '#e0a155',
  red: '#f16b62',
  purple: '#a78bfa',
  cyan: '#38bdf8',
  gray: '#7d8b9a',
};
const BOOT_ENV_LABEL: Record<string, string> = { dev: 'DEV', staging: 'STG', prod: 'PROD' };

/**
 * macOS 用 hiddenInset：原生标题栏不可见，但三个交通灯仍浮在 web 内容之上（约 x=20–72）。
 * 这条类的唯一作用就是让标题栏左侧让出这段宽度，见 app.css 的 .app.platform-darwin。
 */
const macHiddenInset = !!desktopBridge && desktopBridge.platform === 'darwin';

// 弹层各自成块：只在真正打开时取代码，首屏不必背设置面板和工具箱。
const CommandPalette = lazy(() => import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette })));
const ConnectionModal = lazy(() => import('./components/ConnectionModal').then((m) => ({ default: m.ConnectionModal })));
const MemoryDrawer = lazy(() => import('./components/MemoryDrawer').then((m) => ({ default: m.MemoryDrawer })));
const SettingsModal = lazy(() => import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal })));
const ToolsHub = lazy(() => import('./components/tools/ToolsHub').then((m) => ({ default: m.ToolsHub })));

/** 图标描边渐变：lucide 图标是单色 stroke，用 userSpaceOnUse 保证整枚图标共用一条 0→24 的渐变。 */
const RIBBON_TONES: Record<string, [string, string]> = {
  teal: ['#5eead4', '#14b8a6'],
  sky: ['#93c5fd', '#3b82f6'],
  emerald: ['#86efac', '#22c55e'],
  violet: ['#c4b5fd', '#7c3aed'],
  amber: ['#fde68a', '#f59e0b'],
  rose: ['#fecdd3', '#f43f5e'],
  orange: ['#fdba74', '#f97316'],
  indigo: ['#c7d2fe', '#6366f1'],
  lime: ['#d9f99d', '#84cc16'],
  cyan: ['#a5f3fc', '#0ea5e9'],
  fuchsia: ['#f5d0fe', '#d946ef'],
};

function RibbonGradients() {
  return (
    <svg className="ribbon-defs" width="0" height="0" aria-hidden="true" focusable="false">
      <defs>
        {Object.entries(RIBBON_TONES).map(([tone, [from, to]]) => (
          <linearGradient key={tone} id={`rb-${tone}`} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="24">
            <stop offset="0" stopColor={from} />
            <stop offset="1" stopColor={to} />
          </linearGradient>
        ))}
      </defs>
    </svg>
  );
}

function RibbonButton({
  icon,
  label,
  onClick,
  active,
  testId,
  tone,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  active?: boolean;
  testId?: string;
  tone?: keyof typeof RIBBON_TONES;
}) {
  return (
    <button className={`ribbon-btn ${active ? 'active' : ''}`} onClick={onClick} title={label} data-testid={testId} data-tone={tone}>
      <span className="ribbon-icon">{icon}</span>
      <span className="ribbon-label">{label}</span>
    </button>
  );
}

/**
 * 专注布局的意图菜单（docs/28 B3）：「＋新建」「⋯更多」两个入口。
 * 自包含的下拉——点击按钮展开，点外部 / Esc 关闭；条目走注册表 runLayoutEntry。
 */
function IntentMenu({
  trigger,
  triggerTestId,
  entries,
  menuTestId,
  label,
}: {
  trigger: ReactNode;
  triggerTestId: string;
  entries: readonly LayoutEntry[];
  menuTestId: string;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (hostRef.current && !hostRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="intent-menu" ref={hostRef} data-testid={menuTestId}>
      <button
        className="intent-trigger"
        data-testid={triggerTestId}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {trigger}
        <span className="intent-trigger-label">{label}</span>
        <ChevronDown size={13} className={`intent-caret ${open ? 'open' : ''}`} />
      </button>
      {open ? (
        <div className="intent-pop" role="menu">
          {entries.map((entry) => (
            <button
              key={entry.id}
              className="intent-item"
              role="menuitem"
              data-testid={`intent-${entry.id}`}
              onClick={() => {
                runLayoutEntry(entry.id);
                setOpen(false);
              }}
            >
              {tr(entry.label)}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

async function pasteInto(editable: HTMLElement): Promise<void> {
  try {
    const text = await navigator.clipboard.readText();
    if (!text) return;
    editable.focus();
    if (editable instanceof HTMLInputElement || editable instanceof HTMLTextAreaElement) {
      const start = editable.selectionStart ?? editable.value.length;
      const end = editable.selectionEnd ?? start;
      const proto = editable instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
      setter.call(editable, editable.value.slice(0, start) + text + editable.value.slice(end));
      editable.dispatchEvent(new Event('input', { bubbles: true }));
      editable.setSelectionRange(start + text.length, start + text.length);
      return;
    }
    document.execCommand('insertText', false, text);
  } catch {
    /* 剪贴板拒绝读取时保持原样 */
  }
}

/** 没有专门菜单的区域走这套默认项，保证任何地方右键都有反应 */
function buildDefaultMenu(target: HTMLElement): ContextMenuItem[] {
  const state = useApp.getState();
  const items: ContextMenuItem[] = [];
  const selection = window.getSelection()?.toString().trim() ?? '';
  const editable = target.closest('input, textarea, [contenteditable="true"]') as HTMLElement | null;

  if (selection) items.push({ label: tr("复制所选"), icon: <Copy size={12} />, onClick: () => void navigator.clipboard.writeText(selection).catch(() => undefined) });
  if (editable) {
    if (items.length) items.push({ sep: true });
    items.push({ label: tr("剪切"), icon: <Scissors size={12} />, onClick: () => document.execCommand('cut') });
    items.push({ label: tr("复制"), icon: <Copy size={12} />, onClick: () => document.execCommand('copy') });
    items.push({ label: tr("粘贴"), icon: <Clipboard size={12} />, onClick: () => void pasteInto(editable) });
    items.push({
      label: tr("全选"),
      onClick: () => {
        if (editable instanceof HTMLInputElement || editable instanceof HTMLTextAreaElement) {
          editable.select();
          return;
        }
        const range = document.createRange();
        range.selectNodeContents(editable);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      },
    });
  }
  items.push({ sep: true });
  items.push({ label: tr("刷新结构"), onClick: () => { const id = state.activeConnectionId; if (id) void state.loadSchema(id, true); } });
  items.push({ label: tr("新建查询"), onClick: () => state.openQuery() });
  items.push({ label: state.agentOpen ? tr("隐藏 AI 助手") : tr("显示 AI 助手"), onClick: () => state.setAgentOpen(!state.agentOpen) });
  return items;
}

export default function App() {
  const boot = useApp((s) => s.boot);
  const booted = useApp((s) => s.booted);
  const connectionsCacheActive = useApp((s) => s.connectionsCacheActive);
  const [pendingOpenTable, setPendingOpenTable] = useState<OpenTablePayload | null>(null);

  useEffect(() => desktopBridge?.onOpenTable((payload) => setPendingOpenTable(payload)), []);

  useEffect(() => {
    if (!booted || !pendingOpenTable?.table) return;
    const state = useApp.getState();
    const connectionId = pendingOpenTable.connectionId ?? state.activeConnectionId ?? state.connections[0]?.id;
    if (connectionId) state.openData(connectionId, pendingOpenTable.table, pendingOpenTable.database);
    setPendingOpenTable(null);
  }, [booted, pendingOpenTable]);
  const bootError = useApp((s) => s.bootError);
  const settings = useApp((s) => s.settings);
  const t = useApp((s) => s.t);
  const connections = useApp((s) => s.connections);
  const activeConnectionId = useApp((s) => s.activeConnectionId);
  const activeTabId = useApp((s) => s.activeTabId);
  const tabs = useApp((s) => s.tabs);
  const agentDatabase = useApp((s) => s.agentDatabase);
  const agentOpen = useApp((s) => s.agentOpen);
  const setAgentOpen = useApp((s) => s.setAgentOpen);
  const sidebarOpen = useApp((s) => s.sidebarOpen);
  const toggleSidebar = useApp((s) => s.toggleSidebar);
  const density = useApp((s) => s.density);
  const topLayout = useApp((s) => s.layout);
  const setTopLayout = useApp((s) => s.setLayout);
  const setLayoutChosen = useApp((s) => s.setLayoutChosen);
  const layoutChosen = useApp((s) => s.layoutChosen);
  const sidebarWidth = useApp((s) => s.sidebarWidth);
  const setSidebarWidth = useApp((s) => s.setSidebarWidth);
  const agentWidth = useApp((s) => s.agentWidth);
  const agentFullscreen = useApp((s) => s.agentFullscreen);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const setSettingsOpen = useApp((s) => s.setSettingsOpen);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);
  const openTools = useApp((s) => s.openTools);
  const settingsOpen = useApp((s) => s.settingsOpen);
  const toolsOpen = useApp((s) => s.toolsOpen);
  const memoryOpen = useApp((s) => s.memoryOpen);
  const connectionEditor = useApp((s) => s.connectionEditor);
  const paletteOpen = useApp((s) => s.paletteOpen);
  const openQuery = useApp((s) => s.openQuery);
  const openRelations = useApp((s) => s.openRelations);
  const openDashboard = useApp((s) => s.openDashboard);
  const openConnectionEditor = useApp((s) => s.openConnectionEditor);
  const selectConnection = useApp((s) => s.selectConnection);
  const toggleConnection = useApp((s) => s.toggleConnection);
  const saveSettings = useApp((s) => s.saveSettings);
  const loadSchema = useApp((s) => s.loadSchema);
  // U-5：选原始状态对象（引用稳定），文案映射放在渲染体内做——
  // 直接把 bridgeStatusView 写进选择器会每次返回新对象，触发 zustand 的快照抖动。
  const bridgeConnection = useApp((s) => s.bridgeConnection);
  const retryBridgeConnection = useApp((s) => s.retryBridgeConnection);
  // U-0：待审批数取派生数字做选择器：Object.is 比较稳定，不引发多余渲染。
  const pendingApprovals = useApp((s) => pendingApprovalCount(s));
  const bridgeView = bridgeStatusView(bridgeConnection);
  useEffect(() => {
    void boot();
  }, [boot]);

  useEffect(() => {
    // ≤720px 侧栏是抽屉：进入窄屏先收起，避免默认遮住主内容；跨断点时同样收起。
    let wasNarrow = window.innerWidth <= 720;
    if (wasNarrow && useApp.getState().sidebarOpen) useApp.getState().toggleSidebar();
    const onResize = () => {
      const next = window.innerWidth;
      setViewportWidth(next);
      const isNarrow = next <= 720;
      if (isNarrow && !wasNarrow && useApp.getState().sidebarOpen) useApp.getState().toggleSidebar();
      wasNarrow = isNarrow;
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const dark = settings.theme === 'dark' || (settings.theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }, [settings.theme]);

  useEffect(() => {
    document.documentElement.dataset.density = density;
  }, [density]);

  useEffect(() => {
    // 原生菜单（macOS 走屏幕顶部，Windows / Linux 排在标题栏下方）。文案由 tr() 生成，
    // 所以语言切换后重建一次，菜单与界面不会出现两种语言。
    if (!booted) return;
    void installAppMenu();
  }, [booted, settings.locale]);

  useEffect(() => {
    // 菜单只发命令 id，动作统一走 runMenuCommand → store，与命令面板共用同一批行为。
    return desktopBridge?.onMenuCommand?.(runMenuCommand);
  }, []);

  useEffect(() => {
    // 接管全局右键：组件自己开菜单时会 preventDefault，这里只兜底
    const onContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      const target = event.target as HTMLElement;
      useApp.getState().openContextMenu(event.clientX, event.clientY, buildDefaultMenu(target));
    };
    window.addEventListener('contextmenu', onContextMenu);
    return () => window.removeEventListener('contextmenu', onContextMenu);
  }, []);

  useEffect(() => {
    // Windows / Linux 上菜单快捷键「只显示不注册」，按键仍然落到这里；两个平台共用同一套动作。
    const refreshObjects = () => {
      const id = useApp.getState().activeConnectionId;
      if (id) void loadSchema(id, true);
      else void useApp.getState().refreshAllSchemas();
    };
    const handler = (event: KeyboardEvent) => {
      // P2-2：onboarding/审批/确认框等 aria-modal 弹层打开时，窗口级快捷键不得穿透到后面的界面。
      if (document.querySelector('[aria-modal="true"]')) return;
      const mod = event.metaKey || event.ctrlKey;
      const typing = !!(event.target as HTMLElement)?.closest?.('input,textarea,select,[contenteditable="true"]');
      if (!mod) {
        if (event.key === 'F5' && !typing) {
          event.preventDefault();
          refreshObjects();
        }
        return;
      }
      const key = event.key.toLowerCase();
      if (key === 'n') {
        event.preventDefault();
        openConnectionEditor('new');
      } else if (key === 'r') {
        event.preventDefault();
        refreshObjects();
      } else if (key === 'k') {
        event.preventDefault();
        setPaletteOpen(true);
      } else if (key === 'a' && event.shiftKey) {
        event.preventDefault();
        setAgentOpen(!useApp.getState().agentOpen);
      } else if (key === 'l' && event.shiftKey) {
        event.preventDefault();
        setAgentOpen(true);
        setTimeout(() => (document.querySelector('[data-testid="agent-input"]') as HTMLTextAreaElement | null)?.focus(), 40);
      } else if (key === 'b') {
        event.preventDefault();
        useApp.getState().toggleSidebar();
      } else if (key === 't') {
        event.preventDefault();
        openQuery();
      } else if (key === 'w') {
        event.preventDefault();
        const id = useApp.getState().activeTabId;
        if (id !== 'welcome') useApp.getState().closeTab(id);
      } else if (key === ',') {
        event.preventDefault();
        setSettingsOpen(true);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [loadSchema, openQuery, openConnectionEditor, setAgentOpen, setPaletteOpen, setSettingsOpen]);

  useEffect(() => {
    // P1-3/P1-4：Electron/浏览器关闭窗口前，先落盘防抖中的 SQL 草稿与标签页，
    // 有未保存更改时让浏览器弹出原生确认，避免静默丢失。
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      flushAllSqlDrafts();
      flushPersistTabs();
      if (useApp.getState().tabs.some(isTabDirty)) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  if (!booted) {
    return (
      <div className="boot-screen">
        <div className="boot-card">
          <img className="brand-mark" src="/logo-mark.svg" alt="" style={{ width: 46, height: 46, margin: '0 auto' }} />
          <h1>AiDB Studio</h1>
          {bootError ? (
            <>
              <p style={{ color: 'var(--danger)' }}>{bootError}</p>
              <p className="hint">{t('tokenHint')}</p>
              <button className="btn primary" style={{ marginTop: 12 }} onClick={() => void boot()}>
                {t('retry')}
              </button>
            </>
          ) : (
            <>
              <p>{tr("正在连接 Bridge 并装载元数据…")}</p>
              <div className="spinner" style={{ marginTop: 16 }} />
              {/* D1-②：gateway 冷启动期间，先渲染侧栏缓存的连接占位行与骨架，不必等白屏。 */}
              {connectionsCacheActive ? (
                <div className="boot-cache" data-testid="boot-cache">
                  {connections.map((conn) => (
                    <div key={conn.id} className="boot-cache-row">
                      <span className="boot-cache-dot" style={{ background: BOOT_COLORS[conn.color as string] ?? BOOT_COLORS.blue }} />
                      <span className="boot-cache-name">{conn.name}</span>
                      {conn.environment ? <span className="env-badge">{BOOT_ENV_LABEL[conn.environment as string] ?? conn.environment}</span> : null}
                      <span className="boot-cache-meta">{conn.engine}{conn.database ? ` · ${conn.database}` : ''} · {tr("缓存")}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="boot-cache skeleton" data-testid="boot-skeleton">
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="boot-cache-row">
                      <span className="boot-cache-dot" />
                      <span className="skeleton-line" style={{ width: `${72 - i * 10}%` }} />
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  const activeConn = connections.find((c) => c.id === activeConnectionId);
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  // 面包屑的「连接 › 库」以当前页签为准：页签自带连接/库时优先用它，
  // 其次才是 Agent 选库和连接配置里的默认库（默认库只在编辑连接时变，不能代表当前库）。
  const crumbTabConn = activeTab && 'connectionId' in activeTab ? connections.find((c) => c.id === activeTab.connectionId) : undefined;
  const crumbConn = crumbTabConn ?? activeConn;
  const crumbDatabase = (activeTab && 'database' in activeTab && activeTab.database) || agentDatabase || crumbConn?.database || '';
  const dark = settings.theme === 'dark' || (settings.theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);

  // 三栏宽度只在这里算一次：比例、中间地板、拖拽上限都在 lib/layout.ts 里（满屏是浮层，不参与三栏），
  // 组件只消费结果，避免 App / Workspace / CSS 各算一套互相打架。
  const layout = computePaneLayout({
    viewport: viewportWidth,
    sidebarOpen,
    agentOpen: agentOpen && !agentFullscreen,
    sidebarWanted: sidebarWidth,
    agentWanted: agentWidth,
  });
  const effectiveSidebar = layout.sidebar;
  const effectiveAgent = layout.agent;
  const sidebarInFlow = layout.sidebarInFlow;
  const agentInFlow = layout.agentInFlow;

  // 环境徽章与窗口工具按钮在两处复用：macOS / 网页走独立标题栏，
  // Windows / Linux 有原生标题栏，这两组并进 ribbon 右侧，少占一行。
  const envPill = activeConn ? (
    <span className={`env-pill ${activeConn.environment}`}>
      <span className="conn-color" style={{ background: 'currentColor' }} />
      {activeConn.environment.toUpperCase()} · {activeConn.engine}
    </span>
  ) : null;

  const windowTools = (
    <>
      <button className="cmd-hint" onClick={() => setPaletteOpen(true)}>
        <span>{tr("搜索或执行命令…")}</span>
        <span className="kbd">⌘K</span>
      </button>
      <button
        data-testid="toggle-sidebar"
        className="icon-btn"
        title={sidebarOpen ? tr("隐藏连接栏 (⌘B)") : tr("显示连接栏 (⌘B)")}
        onClick={toggleSidebar}
        style={sidebarOpen ? undefined : { color: 'var(--text-muted)' }}
      >
        <PanelLeft size={15} />
      </button>
      <button
        data-testid="agent-toggle"
        className="icon-btn agent-toggle"
        title={t('agent')}
        // 有积压时给读屏用户一条完整说明；title 保留作视觉提示，aria-label 覆盖其简写作无障碍名。
        aria-label={pendingApprovals > 0 ? tr("AI 助手（{0} 项待审批）", [pendingApprovals]) : undefined}
        onClick={() => setAgentOpen(!agentOpen)}
        style={agentOpen ? { color: 'var(--agent)', background: 'var(--agent-soft)' } : undefined}
      >
        <Bot size={15} />
        {pendingApprovals > 0 ? <span className="agent-badge" aria-hidden="true">{pendingApprovals > 9 ? '9+' : pendingApprovals}</span> : null}
      </button>
      <button data-testid="theme-toggle" className="icon-btn" title={tr("切换主题")} onClick={() => void saveSettings({ theme: dark ? 'light' : 'dark' })}>
        {dark ? <Sun size={15} /> : <Moon size={15} />}
      </button>
      <button data-testid="open-settings" className="icon-btn" title={t('settings')} onClick={() => setSettingsOpen(true)}>
        <Settings size={15} />
      </button>
    </>
  );

  return (
    <div className={`app${nativeWindowChrome ? ' native-chrome' : ''}${macHiddenInset ? ' platform-darwin' : ''}`} data-testid="app-root">
      {nativeWindowChrome ? null : (
        <div className="titlebar">
          <div className="brand">
            <img className="brand-mark" src="/logo-mark.svg" alt="" />
            <div>
              <div className="brand-name">AiDB Studio</div>
              <div className="brand-sub">AI-native database workbench</div>
            </div>
          </div>
          {envPill}
          <div className="spacer" />
          {windowTools}
        </div>
      )}

      <div className={`ribbon-shell${topLayout === 'focus' ? ' layout-focus' : ' layout-classic'}`}>
        {topLayout === 'focus' ? (
          <div className="ribbon focus-ribbon" data-testid="focus-ribbon">
            <RibbonGradients />
            <IntentMenu
              trigger={<Plus size={15} />}
              triggerTestId="focus-new"
              menuTestId="focus-new-menu"
              label={tr("新建")}
              entries={FOCUS_CREATE}
            />
            <IntentMenu
              trigger={<MoreHorizontal size={15} />}
              triggerTestId="focus-more"
              menuTestId="focus-more-menu"
              label={tr("更多")}
              entries={FOCUS_MORE}
            />
            <div className="spacer" />
            <button
              className="icon-btn focus-layout-toggle"
              data-testid="focus-classic-toggle"
              title={tr("切换到经典布局")}
              onClick={() => setTopLayout('classic')}
            >
              <Layout size={15} />
            </button>
          </div>
        ) : (
        <div className="ribbon" data-testid="ribbon">
          <RibbonGradients />
          <RibbonButton icon={<Cable size={20} />} label={tr("连接")} tone="teal" onClick={() => openConnectionEditor('new')} />
          <div className="ribbon-sep" />
          <RibbonButton icon={<TerminalSquare size={20} />} label={tr("新建查询")} tone="sky" onClick={() => openQuery()} testId="ribbon-new-query" />
          <RibbonButton
            icon={<Table2 size={20} />}
            label={tr("表")}
            tone="emerald"
            active={activeTab?.kind === 'data'}
            onClick={() => {
              const id = activeConnectionId ?? connections[0]?.id;
              if (!id) {
                openConnectionEditor('new');
                return;
              }
              selectConnection(id);
              if (!useApp.getState().expandedConnections[id]) toggleConnection(id);
            }}
          />
          <RibbonButton icon={<Eye size={20} />} label={tr("视图")} tone="violet" onClick={() => openTools('objects')} />
          <RibbonButton icon={<Braces size={20} />} label={tr("函数")} tone="amber" onClick={() => openTools('objects')} />
          <div className="ribbon-sep" />
          <RibbonButton icon={<Users size={20} />} label={tr("用户")} tone="rose" onClick={() => openTools('users')} />
          <RibbonButton icon={<Boxes size={20} />} label={tr("其它")} tone="orange" onClick={() => openTools('objects')} />
          <div className="ribbon-sep" />
          <RibbonButton icon={<History size={20} />} label={tr("查询")} tone="indigo" onClick={() => openQuery()} />
          <RibbonButton icon={<Archive size={20} />} label={tr("备份")} tone="lime" onClick={() => setSettingsOpen(true)} />
          <div className="ribbon-sep" />
          <RibbonButton icon={<Clock size={20} />} label={tr("自动运行")} tone="cyan" onClick={() => openTools('jobs')} />
          <RibbonButton icon={<Network size={20} />} label={tr("模型")} tone="fuchsia" onClick={() => openRelations()} />
          <RibbonButton
            icon={<LayoutDashboard size={20} />}
            label={tr("仪表板")}
            tone="rose"
            active={activeTab?.kind === 'dashboard'}
            onClick={() => openDashboard()}
            testId="ribbon-dashboard"
          />
          <div className="spacer" />
          <button
            className="icon-btn focus-layout-toggle"
            data-testid="classic-focus-toggle"
            title={tr("切换到专注布局")}
            onClick={() => setTopLayout('focus')}
          >
            <Layout size={15} />
          </button>
        </div>
        )}
        {nativeWindowChrome ? (
          <div className="ribbon-tools">
            {windowTools}
          </div>
        ) : null}
      </div>

      {layoutChosen ? null : connections.length === 0 ? (
        <div className="layout-chooser" data-testid="layout-chooser" role="note" aria-label={tr("选择顶栏布局")}>
          <span className="layout-chooser-lead">{tr("首次使用：选择顶栏布局")}</span>
          <button
            className="layout-chooser-opt"
            data-testid="layout-chooser-focus"
            onClick={() => setTopLayout('focus')}
          >
            <Layout size={13} /> {tr("专注")} · {tr("意图入口 + 命令面板")}
          </button>
          <button
            className="layout-chooser-opt"
            data-testid="layout-chooser-classic"
            onClick={() => setTopLayout('classic')}
          >
            <Layout size={13} /> {tr("经典")} · {tr("完整 Ribbon")}
          </button>
          <button className="icon-btn layout-chooser-skip" title={tr("跳过")} aria-label={tr("跳过")} onClick={setLayoutChosen}>
            <X size={12} />
          </button>
        </div>
      ) : null}

      <div className="shell" style={{ ['--sidebar-w' as string]: `${effectiveSidebar}px`, ['--agent-w' as string]: `${effectiveAgent}px` }}>
        {sidebarOpen ? (
          <>
            <Sidebar />
            <PaneSplitter
              side="left"
              width={effectiveSidebar}
              min={PANE.sidebar.min}
              max={layout.sidebarMax}
              onChange={(width) => setSidebarWidth(width)}
              onCommit={(width) => setSidebarWidth(width, true)}
              testId="splitter-sidebar"
            />
          </>
        ) : null}
        <Workspace
          viewportWidth={viewportWidth}
          sidebarFlowWidth={sidebarInFlow ? effectiveSidebar : 0}
          agentWidth={effectiveAgent}
          agentMax={layout.agentMax}
        />
      </div>

      <div className="statusbar">
        {bridgeView.canRetry ? (
          <button
            type="button"
            className="item bridge-status"
            data-testid="bridge-status"
            title={t('retry')}
            onClick={retryBridgeConnection}
          >
            <span className={bridgeView.dotClass ? `dot ${bridgeView.dotClass}` : 'dot'} /> {bridgeView.label}
          </button>
        ) : (
          <span className="item">
            <span className={bridgeView.dotClass ? `dot ${bridgeView.dotClass}` : 'dot'} /> {bridgeView.label}
          </span>
        )}
        <span className="sep" />
        <span className="item">
          <Network size={10} /> {crumbConn?.name ?? tr("未选择连接")}
        </span>
        {crumbConn && crumbDatabase ? <span className="item path">{crumbDatabase}</span> : null}
        <span className="sep" />
        <span className="item">{activeTab?.title ?? ''}</span>
        <div className="spacer" />
        <span className="item model">{tr("AI: {0}", [settings.agent.provider === 'local' ? tr("离线演示模型") : settings.agent.model])}</span>
        <span className="item count">{useApp.getState().connections.length} {tr("连接")}</span>
        <span className="item version">v{__APP_VERSION__}</span>
      </div>

      <Suspense fallback={null}>
        {memoryOpen ? <MemoryDrawer /> : null}
        {settingsOpen ? <SettingsModal /> : null}
        {toolsOpen ? <ToolsHub /> : null}
        {connectionEditor ? <ConnectionModal /> : null}
        {paletteOpen ? <CommandPalette /> : null}
      </Suspense>
      <ContextMenuHost />
      <AskHost />
      <ApprovalNotice />
      <Toasts />
    </div>
  );
}
