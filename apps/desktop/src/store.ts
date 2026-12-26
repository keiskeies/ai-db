import { create } from 'zustand';
import type { ReactNode } from 'react';
import type {
  AgentEvent,
  AgentCompactionStat,
  AgentMessage,
  AgentPlanItem,
  AgentSessionMeta,
  AgentStopReason,
  AppSettings,
  ApprovalImpact,
  ApprovalPayload,
  ApprovalPreview,
  CaliberNote,
  Clarification,
  ClarificationAnswer,
  ConnectionConfig,
  DatabaseSchema,
  DeviceInfo,
  Memory,
  PermissionMode,
  QuestionSuggestion,
  Risk,
  ToolResult,
} from '@aidb/core';
import { DEFAULT_SETTINGS, engineMeta, normalizeLocale } from '@aidb/core';
import { ApiError, api, streamTurn, type BootstrapData, type UnavailableEngine } from './lib/api';
import { NO_APPROVAL, enqueueApproval, settleApproval } from './lib/approvalQueue';
import { reportApprovalAttention } from './components/approval/approvalAttention';
import type { LiveClarification, TimelineItem } from './lib/agentTimeline';
import { startSchemaEvents, type BridgeLinkEvent, type BridgeLinkStatus, type ConnectionsChangedEvent, type SchemaEventsHandle } from './lib/schemaEvents';
import { getI18nLocale, setI18nLocale, translate, type I18nKey, type I18nVars } from './i18n';
import { t as tr } from './i18n';
import { sanitizeRestoredTabs } from './lib/sessionRestore';
export type Tab =
  | { id: string; kind: 'welcome'; title: string }
  | { id: string; kind: 'data'; title: string; connectionId: string; database?: string; table: string }
 | { id: string; kind: 'query'; title: string; connectionId: string; database?: string; sql: string; savedSql?: string }
 | { id: string; kind: 'design'; title: string; connectionId: string; database?: string; table?: string; dirty?: boolean }
  | { id: string; kind: 'relations'; title: string; connectionId: string; database?: string }
  | { id: string; kind: 'dashboard'; title: string; connectionId: string; database?: string };

/**
 * 标签页是否有未保存的更改（关闭前守卫与 beforeunload 的唯一判据）。
 * query 的 savedSql 是「上次执行/载入/保存时的 SQL 基线」，工具栏打字只改 sql；
 * design 的 dirty 由 DesignView 把本地表单推导结果同步到 tab（只存在内存里，不恢复）。
 */
export function isTabDirty(tab: Tab): boolean {
  if (tab.kind === 'query') return typeof tab.savedSql === 'string' && tab.sql !== tab.savedSql;
  if (tab.kind === 'design') return tab.dirty === true;
  return false;
}

/** P1-5：事务会话按连接保存在 store，切标签/切组件不再丢；同一连接的所有查询页可见。 */
export interface TransactionSession {
  sessionId: string;
  connectionId: string;
  database?: string;
  startedAt: number;
}

/** 设置页签；composer 等入口可指定打开位置。 */
export type SettingsTab = 'appearance' | 'query' | 'agent' | 'skills' | 'mcp' | 'capabilities' | 'search' | 'notify' | 'bridge' | 'data' | 'about';

export interface LiveTool {
  callId: string;
  tool: string;
  args: unknown;
  risk: Risk;
  status: 'running' | 'ok' | 'error' | 'awaiting';
  summary?: string;
  result?: ToolResult;
}

/**
 * 一条回合时间线上的项目。顺序就是发生顺序——这是「思考-输出-sql-思考-输出-sql-结论」
 * 能渲染出来的唯一前提。
 *
 * 曾经没有这个数组：正文一条道累积到回合结束（live.text），工具另存一条（live.tools），
 * 界面只能把工具堆上、文字堆下，「哪句话在哪个工具之前说」当场丢了。
 * 用户原话：所有文字都挤在下面，也不知道上面在干什么，执行和解释都对应不上。
 *
 * 类型定义在 lib/agentTimeline（渲染侧也要它，那边不该反向依赖 store），这里只是 re-export。
 */
export type { TimelineItem } from './lib/agentTimeline';

export interface LiveTurn {
  generation: number;
  turnId?: string;
  userText: string;
  text: string;
  thinking: string;
  tools: LiveTool[];
  /** 已交付的时间线（思考/正文/工具/计划，按发生顺序）。 */
  timeline: TimelineItem[];
  /** 当前这一步还没交付的正文；step_text 一到就清空并入 timeline。 */
  stream: string;
  /** 当前这一步还没交付的思考；step_thinking 一到就清空并入 timeline。 */
  streamThinking: string;
  plan: AgentPlanItem[];
  status: 'streaming' | 'awaiting' | 'done' | 'aborted' | 'error';
  /** 中止原因：连接停摆不是用户点的停止，界面不能都说成「已中止」。 */
  abortCause?: 'stalled' | 'user' | 'deadline';
  /** 服务端给出的具体中止事由，界面不把预算到期或停摆改写成用户停止。 */
  abortReason?: string;
  /**
   * 回合结束的原因。'done' 不足以说明「做完了」：截断与跑满步数同样是 done，
   * 界面据此决定计划卡该不该继续转圈、要不要给「继续」。
   */
  stop?: AgentStopReason;
  /**
   * 最后一个事件到达的时刻。运行中的回合用它算「已经多久没动静」：
   * 一次大查询本来就可能几分钟不出事件，所以界面只报告等了多久，
   * 不擅自判定失败——但不能再什么都不说，那是「莫名其妙停止」最难查的一部分。
   */
  lastEventAt: number;
  error?: string;
  startedAt: number;
  /** 回合结束时间；流式期间缺省，状态条的 tok/s 用它定格。 */
  endedAt?: number;
  tokensIn: number;
  tokensOut: number;
  /** 本轮已走过的模型步数。 */
  steps: number;
  /** 本轮发生的模型调用次数。 */
  modelCalls: number;
  /** 本轮命中缓存的输入 tokens；服务商不返回缓存统计时缺省。 */
  cacheHitTokens?: number;
  /** 本轮未命中缓存的输入 tokens。 */
  cacheMissTokens?: number;
  /** 最近一次模型调用的输入 tokens，即当前上下文占用。 */
  contextTokens: number;
  /** 本轮模型调用累计耗时（不含工具执行），tok/s 的分母。 */
  modelDurationMs: number;
  memories: Array<{ id: string; title: string; kind: string }>;
  /**
   * 本轮挂在时间线上的口径澄清卡（docs/28 C2），按事件顺序排列。
   * 答案到达后卡片不删，只把 answer 填上——回答里的「口径：X」必须能在上面找到出处。
   */
  clarifications: LiveClarification[];
  /** 本轮附带的图片附件 id，用于流式期间的用户气泡回显。 */
  userImages?: string[];
}

export interface ApprovalState {
  approvalId: string;
  tool: string;
  args: unknown;
  risk: Risk;
  summary: string;
  sql?: string;
  impact?: ApprovalImpact;
  /** 写操作预演（docs/33 G4）：DDL diff / DML 行数与样例行。缺省表示未预演。 */
  preview?: ApprovalPreview;
  /** 为什么要问这一次（如注入可疑时 runtime 会写明强制审批的原因）。 */
  reason?: string;
  /** 计划级审批：本回合已 ≥3 写时附带计划摘要（docs/28 C1 第 4 项）。 */
  plan?: ApprovalPayload['plan'];
  /** 审批疲劳：本回合已确认 ≥5 次（docs/28 C1 第 6 项）。 */
  fatigued?: boolean;
}

export interface Toast {
  id: string;
  kind: 'info' | 'success' | 'error' | 'warning';
  message: string;
  detail?: string;
  /** 同文案合并计数（成功类去重：1.5s 窗口内合并显示 ×N） */
  count?: number;
  /** 可选的次级动作（docs/28 B4.2 撤销）：随 toast 一起显示，点击后自动关闭本条 */
  action?: { label: string; onClick: () => void; testId?: string };
}

export interface ConnectionEditorState {
  mode: 'new' | 'edit';
  connection?: ConnectionConfig;
}

export type ContextMenuItem =
  | { sep: true; label?: string; icon?: ReactNode; danger?: boolean; disabled?: boolean; onClick?: () => void }
  | { sep?: false; label: string; icon?: ReactNode; danger?: boolean; disabled?: boolean; onClick?: () => void; testId?: string };

export interface ContextMenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
}

const UI_KEY = 'aidb.ui';

interface UiPrefs {
  sidebarOpen?: boolean;
  sidebarWidth?: number;
  agentWidth?: number;
  groupOrder?: string[];
  connectionOrder?: string[];
  hiddenColumns?: Record<string, string[]>;
  /** 按表记忆的数据网格列宽（docs/28 B4.4）：key 同 hiddenColumns，值为 列名→像素宽。 */
  columnWidths?: Record<string, Record<string, number>>;
  collapsedGroups?: string[];
  /** 上次使用的连接与每个连接各自记住的数据库 */
  activeConnectionId?: string;
  agentDatabaseByConnection?: Record<string, string>;
  /** 首页（当前库的家）按连接记住上次看的库；与 agentDatabaseByConnection 分开存，
      否则旧数据会把两个字段又绑回一起 */
  homeDatabaseByConnection?: Record<string, string>;
  /** 仪表板的时间范围视角按「连接/库」记住，切回来不用重新选 */
  dashboardRange?: Record<string, string>;
  /** 侧栏展开状态也跨刷新保留，不再每次自动展开连接默认库 */
  expandedConnections?: Record<string, boolean>;
  expandedSchemas?: Record<string, boolean>;
  /** 数据页签的筛选草稿：切标签/重启后保留输入中的 WHERE（与排序/分页持久化一致） */
  filterStates?: Record<string, { draft: string; applied: string }>;
  /** 显示密度（docs/28 B6）：compact 保留默认紧凑，comfortable 放大行高；纯本机外观偏好 */
  density?: 'compact' | 'comfortable';
  /** 顶栏布局（docs/28 B3）：focus=专注（意图入口），classic=经典（12 模块 Ribbon）；首次未选默认 classic */
  layout?: 'focus' | 'classic';
  /** 布局是否已被用户选定（首次启动选一次后即可跳过，之后在设置里切换） */
  layoutChosen?: boolean;
  /** 首次运行 3 步引导（docs/28 A2）：只落本地，不上服务端；dismissed 一键关闭，completed 记录已完成的步骤 */
  onboarding?: { dismissed?: boolean; completed?: number[] };
  /**
   * 打开的标签页与激活页（docs/36 §8.1）。docs/28 F1 曾「有意不持久化标签」，
   * docs/36 复核后翻案：开着六七个查询重启一次全部归零，是商用软件最扎眼的硬伤，
   * 而持久化通道、版本容错（JSON.parse 兜底 + sanitizeRestoredTabs 逐字段校验）、
   * 删连接清理（syncConnectionsFromEvent）全都现成，只差把这两个字段写进去。
   * 恢复保持既有「不自动查询」语义：标签页只是视图描述，数据一律重新加载。
   */
  tabs?: Tab[];
  activeTabId?: string;
}

function readUiPrefs(): UiPrefs {
  try {
    return JSON.parse(localStorage.getItem(UI_KEY) ?? '{}');
  } catch {
    return {};
  }
}

/**
 * tabs 持久化节流（沿用既有「首写+尾写」模式，同 §9.5(c) homeDatabase 的
 * LAST_WRITE_THROTTLE_MS 的理由：纯防抖在连续操作下永远不落地，
 * 崩溃就白丢；纯直写则每次按键都打 localStorage）。5s 是权衡值：
 * 打字中途最多丢最后 5 秒内的标签结构变化，而 SQL 正文本来就在 query 标签里。
 */
const TABS_PERSIST_THROTTLE_MS = 5_000;
let tabsPersistFirstAt = 0;
let tabsPersistTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePersistTabs(tabs: Tab[], activeTabId: string): void {
  const now = Date.now();
  const fire = () => {
    tabsPersistFirstAt = Date.now();
    if (tabsPersistTimer) { clearTimeout(tabsPersistTimer); tabsPersistTimer = null; }
    // welcome 不落盘（重启恒有）；全 welcome 时落一条空数组，语义即「没有业务标签」。
    saveUiPrefs({ tabs: tabs.filter((tab) => 'connectionId' in tab), activeTabId });
  };
  if (now - tabsPersistFirstAt >= TABS_PERSIST_THROTTLE_MS) { fire(); return; }
  // 尾沿合并：窗口内已有一次排队就不再顺延，保证最后一次改动最终一定落盘。
  if (!tabsPersistTimer) {
    tabsPersistTimer = setTimeout(() => { tabsPersistTimer = null; fire(); }, TABS_PERSIST_THROTTLE_MS - (now - tabsPersistFirstAt));
  }
}

/** P1-4/beforeunload：节流窗口内立即把标签页与 SQL 草稿落盘，不等下次尾写。 */
export function flushPersistTabs(): void {
  if (tabsPersistTimer) { clearTimeout(tabsPersistTimer); tabsPersistTimer = null; }
  tabsPersistFirstAt = Date.now();
  const { tabs, activeTabId } = useApp.getState();
  saveUiPrefs({ tabs: tabs.filter((tab) => 'connectionId' in tab), activeTabId });
}

/**
 * P1-4：SQL 草稿防抖写回 tab（查询 tab 的 sql 本身就是持久化字段）。
 * 编辑器每次按键都改 store 会让整棵树跟着重渲染，所以攒 400ms；
 * 换标签/卸载/关闭前用 flushSqlDraft 兜底，beforeunload 用 flushAllSqlDrafts。
 */
const SQL_DRAFT_DEBOUNCE_MS = 400;
const sqlDraftTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingSqlDrafts = new Map<string, string>();

export function scheduleSqlDraft(tabId: string, sql: string): void {
  pendingSqlDrafts.set(tabId, sql);
  const existing = sqlDraftTimers.get(tabId);
  if (existing) clearTimeout(existing);
  sqlDraftTimers.set(tabId, setTimeout(() => {
    sqlDraftTimers.delete(tabId);
    const value = pendingSqlDrafts.get(tabId);
    pendingSqlDrafts.delete(tabId);
    if (value === undefined) return;
    const state = useApp.getState();
    const tab = state.tabs.find((item) => item.id === tabId);
    if (tab?.kind === 'query' && tab.sql !== value) state.updateTab(tabId, { sql: value });
  }, SQL_DRAFT_DEBOUNCE_MS));
}

/** 立刻把某标签页尚未落盘的 SQL 草稿写回 store（换标签、卸载、关闭前）。 */
export function flushSqlDraft(tabId: string): void {
  const timer = sqlDraftTimers.get(tabId);
  if (timer) { clearTimeout(timer); sqlDraftTimers.delete(tabId); }
  const value = pendingSqlDrafts.get(tabId);
  pendingSqlDrafts.delete(tabId);
  if (value === undefined) return;
  const state = useApp.getState();
  const tab = state.tabs.find((item) => item.id === tabId);
  if (tab?.kind === 'query' && tab.sql !== value) state.updateTab(tabId, { sql: value });
}

export function flushAllSqlDrafts(): void {
  for (const tabId of [...pendingSqlDrafts.keys()]) flushSqlDraft(tabId);
}

/** 丢弃某标签页待写的旧草稿（执行/改 SQL 时立刻以传入文本为准）。 */
export function cancelSqlDraft(tabId: string): void {
  const timer = sqlDraftTimers.get(tabId);
  if (timer) { clearTimeout(timer); sqlDraftTimers.delete(tabId); }
  pendingSqlDrafts.delete(tabId);
}

/** 首次运行引导在什么状态下该自动展开：没被手动关闭、且三步没全完成。 */
function onboardingShouldAutoOpen(): boolean {
  const prefs = readUiPrefs();
  if (prefs.onboarding?.dismissed) return false;
  const done = prefs.onboarding?.completed ?? [];
  return ![1, 2, 3].every((n) => done.includes(n));
}

function saveUiPrefs(patch: UiPrefs): void {
  try {
    localStorage.setItem(UI_KEY, JSON.stringify({ ...readUiPrefs(), ...patch }));
  } catch {
    /* 隐私模式写不进去也不影响使用 */
  }
}

function rememberedAgentDatabase(connectionId?: string): string {
  if (!connectionId) return '';
  return readUiPrefs().agentDatabaseByConnection?.[connectionId] ?? '';
}

interface AppStore {
  booted: boolean;
  bootError?: string;
  connections: ConnectionConfig[];
  /** D1-②：连接列表是否来自主进程缓存（gateway 尚未就绪）。骨架期不允许打开数据等需要网关的操作。 */
  connectionsCacheActive: boolean;
  /** U-5：Bridge 实时链路（WS）对用户的投影。默认「正在连接」是诚实的——boot 后才拨第一条 WS。 */
  bridgeConnection: BridgeConnection;
  /** 本机缺原生绑定、不可能连通的引擎；用于在建连接时置灰。 */
  unavailableEngines: UnavailableEngine[];
  settings: AppSettings;
  tools: BootstrapData['tools'];
  sessions: AgentSessionMeta[];
  schemas: Record<string, DatabaseSchema[]>;
  loadedDatabases: Record<string, string[]>;
  schemaLoading: Record<string, boolean>;
  expandedConnections: Record<string, boolean>;
  /** 外部事件展开的连接：只展开节点，不触发 schema 懒加载或默认库展开。 */
  eventExpandedConnections: Record<string, boolean>;
  expandedSchemas: Record<string, boolean>;
  activeConnectionId?: string;
  tabs: Tab[];
  activeTabId: string;
  /** P1-5：未结束的事务会话按连接保存在 store（进程内，不落盘）。 */
  txByConnection: Record<string, TransactionSession>;
  beginTransaction: (connectionId: string, database?: string) => Promise<void>;
  finishTransaction: (connectionId: string, mode: 'commit' | 'rollback') => Promise<void>;
  agentOpen: boolean;
  agentFullscreen: boolean;
  sidebarOpen: boolean;
  sidebarWidth: number;
  agentWidth: number;
  groupOrder: string[];
  setGroupOrder: (order: string[]) => void;
  connectionOrder: string[];
  setConnectionOrder: (order: string[]) => void;
  hiddenColumns: Record<string, string[]>;
  /** 按表记忆的数据网格列宽（docs/28 B4.4）：key 同 hiddenColumns，值为 列名→像素宽。 */
  columnWidths: Record<string, Record<string, number>>;
  dashboardRange: Record<string, string>;
  setHiddenColumns: (key: string, columns: string[]) => void;
  setColumnWidths: (key: string, widths: Record<string, number>) => void;
  /** 恢复某张表的默认列布局：清空隐藏列与列宽（docs/28 B4.4）。 */
  resetColumnLayout: (key: string) => void;
  collapsedGroups: string[];
  setCollapsedGroups: (groups: string[]) => void;
  /** 数据页签筛选草稿（draft/applied）的持久化，切回标签页时恢复 */
  filterStates: Record<string, { draft: string; applied: string }>;
  setFilterState: (key: string, state: { draft: string; applied: string }) => void;
  /** 首次运行 3 步引导（docs/28 A2）：1 连接 2 提问 3 存产物；本地持久化，可重放 */
  onboardingDismissed: boolean;
  onboardingCompleted: number[];
  onboardingOpen: boolean;
  dismissOnboarding: () => void;
  replayOnboarding: () => void;
  /** 标记某一步已完成（1/2/3），由 store 内部与产物保存处调用 */
  completeOnboardingStep: (step: number) => void;
  contextMenu?: ContextMenuState;
  agentSessionId?: string;
  agentSessionMeta?: AgentSessionMeta;
  agentMessages: AgentMessage[];
  /**
   * 追问建议独立于 live 存放：回合结束后 live 会被持久化消息替换掉，
   * 挂在 live 上的建议会随之消失，用户根本来不及点。
   */
  agentFollowUps: QuestionSuggestion[];
  agentMode: PermissionMode;
  /**
   * Agent 当前瞄准的库。连接不再填库名之后，这个值决定 schema、业务上下文
   * 和工具默认库；空串表示交给后端按会话/连接默认库兜底。
   */
  agentDatabase: string;
  /** 首页正在展示的库。与 agentDatabase 解耦，只由侧栏点库 / 首页库下拉写。 */
  homeDatabase: string;
  live?: LiveTurn;
  /**
   * 上一回合的 token 用量定格。live 随回合收尾一起清掉，但「本回合」的读数
   * （预计成本、预算进度）不能跟着蒸发——单次调用的回合里那格数字只存在
   * 一帧，用户根本看不到。带 sessionId：切会话后不能把别处的上一回合带来。
   */
  agentLastTurnUsage?: { sessionId: string; tokensIn: number; tokensOut: number; cacheHitTokens?: number };
  /**
   * 最近一次压缩的账（docs/32 C9）。上下文圆环的悬浮提示要说「这次真的腾出了多少、
   * 是被条数还是预算卡住的」，而 live 随回合收尾清掉、落库消息又要等下一轮才读得到，
   * 所以这里单独定格一份。带 sessionId：切会话后不能把别处的账带来。
   */
  agentLastCompaction?: { sessionId: string; stat: AgentCompactionStat };
  agentStarting: boolean;
  agentStartingGeneration?: number;
  /** 本地已断流，但服务端是否结束尚未确认；确认前禁止换会话或作用域。 */
  agentStopUnconfirmed: boolean;
  /** 新建/加载会话的请求在飞；期间scope 与发送都必须等它原子落地。 */
  agentSessionSwitching: boolean;
  approval?: ApprovalState;
  /**
   * 当前回合里排在 approval 后面的审批请求。一个回合可以连着要求多次审批
   * （建 5 张表 = 5 次 DDL），弹窗槽位却只有一个；把「最后一个事件」当成当前弹窗，
   * 就会在结算前一个时顺手抹掉后一个。队列显式建模，入队出队都按 approvalId 走。
   * 规则与单测在 lib/approvalQueue.ts。
   */
  approvalQueue: ApprovalState[];
  agentPrefill?: string;
  sessionsOpen: boolean;
  memoryOpen: boolean;
  memoryQuery: string;
  memories: Memory[];
  settingsOpen: boolean;
  /** 打开设置时定位的页签；空表示默认页。 */
  settingsTab?: SettingsTab;
  /** 从 MCP 目录错误跳转到设置时，预填到文件系统卡片的目录。 */
  mcpPathHint?: string;
  paletteOpen: boolean;
  toolsOpen: boolean;
  toolsActive: string;
  openTools: (tool?: string) => void;
  closeTools: () => void;
  connectionEditor?: ConnectionEditorState;
  toasts: Toast[];
  pairing?: { code: string; expiresIn: number; host: string; port: number; url?: string; qrPayload?: string; createdAt: number };
  cliPairing?: { code: string; expiresIn: number; host: string; port: number; url?: string; createdAt: number };
  devices: DeviceInfo[];

  boot: () => Promise<void>;
  t: (key: I18nKey | string, vars?: I18nVars) => string;
  notify: (kind: Toast['kind'], message: string, detail?: string, action?: Toast['action']) => void;
  dismissToast: (id: string) => void;

  loadSchema: (connectionId: string, refresh?: boolean, database?: string) => Promise<void>;
  selectConnection: (id: string) => void;
  /** 只影响首页显示哪个库，绝不碰 Agent 的目标库。 */
  setHomeDatabase: (database: string) => void;
  setActiveConnection: (id?: string) => void;
  toggleConnection: (id: string) => void;
  syncConnectionsFromEvent: (event?: ConnectionsChangedEvent) => Promise<void>;
  toggleSchema: (key: string) => void;

  openData: (connectionId: string, table: string, database?: string) => void;
  printRequested: boolean;
  requestPrint: () => void;
  consumePrint: () => void;
  openQuery: (connectionId?: string, sql?: string, title?: string, database?: string) => void;
  openDesign: (connectionId?: string, table?: string, database?: string) => void;
  openRelations: (connectionId?: string, database?: string) => void;
  openDashboard: (connectionId?: string, database?: string) => void;
  closeTab: (id: string) => void;
  closeOtherTabs: (id: string) => void;
  closeAllTabs: () => void;
  setActiveTab: (id: string) => void;
  updateTab: (id: string, patch: Partial<Tab>) => void;
  setDashboardRange: (scopeKey: string, value: string) => void;

  openConnectionEditor: (mode: 'new' | 'edit', connection?: ConnectionConfig) => void;
  closeConnectionEditor: () => void;
  saveConnection: (body: Record<string, unknown>) => Promise<ConnectionConfig | undefined>;
  deleteConnection: (id: string) => Promise<void>;

  /** U-5：用户手动重拨 WS——重置退避，绕开「已经放弃重试」的终态。 */
  retryBridgeConnection: () => void;
  setAgentOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setSidebarWidth: (width: number, persist?: boolean) => void;
  /** 显示密度（docs/28 B6）：compact / comfortable，本机持久化并同步到 <html data-density> */
  density: 'compact' | 'comfortable';
  setDensity: (density: 'compact' | 'comfortable') => void;
  /** 顶栏布局（docs/28 B3）：focus=专注，classic=经典 Ribbon */
  layout: 'focus' | 'classic';
  setLayout: (layout: 'focus' | 'classic') => void;
  /** 布局是否已被用户选定（首次选一次后跳过引导卡） */
  layoutChosen: boolean;
  setLayoutChosen: () => void;
  setAgentWidth: (width: number, persist?: boolean) => void;
  openContextMenu: (x: number, y: number, items: ContextMenuItem[]) => void;
  closeContextMenu: () => void;
  setAgentFullscreen: (fullscreen: boolean) => void;
  setAgentMode: (mode: PermissionMode) => void;
  setAgentDatabase: (database: string) => Promise<void>;
  restoreSessionForScope: () => Promise<void>;
  /** 返回 false 表示被运行态拒绝（已弹提示）。 */
  requestAgentTask: (prompt: string) => Promise<boolean>;
  setSessionsOpen: (open: boolean) => void;
  newAgentSession: () => Promise<boolean>;
  /** keepMode=true 时不采用会话里存的权限档位，保留用户当前的选择（自动恢复走这条）。 */
  loadAgentSession: (id: string, opts?: { keepMode?: boolean }) => Promise<boolean>;
  deleteAgentSession: (id: string) => Promise<boolean>;
  refreshSessions: () => Promise<void>;
  sessionsForScope: (connectionId?: string, database?: string) => AgentSessionMeta[];
  renameAgentSession: (id: string, title: string) => Promise<void>;
  sendAgent: (text: string, mode?: PermissionMode, images?: string[], onAccepted?: () => void, signal?: AbortSignal) => Promise<boolean>;
  /** true 表示已确认服务端结束；false 表示创建中或停止结果仍不确定。 */
  abortAgent: () => Promise<boolean>;
  resolveApproval: (decision: 'allow' | 'deny', scope: 'once' | 'session' | 'always', planId?: string) => Promise<void>;
  /**
   * 回答口径澄清（docs/28 C2）。answer.kind='cancel' 表示用户不选：
   * 不改任何口径、按模型原意继续，不是失败，所以不给错误提示。
   */
  resolveClarification: (clarificationId: string, answer: ClarificationAnswer) => Promise<void>;
  prefillAgent: (text: string) => void;
  clearPrefill: () => void;
  handleAgentEvent: (event: AgentEvent) => void;

  openMemory: () => void;
  closeMemory: () => void;
  loadMemories: (q?: string) => Promise<void>;
  addMemory: (body: Record<string, unknown>) => Promise<void>;
  saveMemory: (id: string, patch: Record<string, unknown>) => Promise<void>;
  removeMemory: (id: string) => Promise<void>;

  setSettingsOpen: (open: boolean, tab?: SettingsTab) => void;
  setMcpPathHint: (path?: string) => void;
  setPaletteOpen: (open: boolean) => void;
  saveSettings: (patch: Record<string, unknown>) => Promise<void>;
  startPairing: () => Promise<void>;
  startCliPairing: () => Promise<void>;
  loadDevices: () => Promise<void>;
  revokeDevice: (id: string) => Promise<void>;

  openBackup: () => Promise<void>;
  refreshAllSchemas: () => Promise<void>;
  applySchemaChange: (connectionId: string) => void;
  flushSchemaChanges: () => Promise<void>;
}

/**
 * U-5：Bridge 实时链路状态在 UI 里的形态。与传输层事件同源，多出的 everConnected
 * 用来区分「还没连上过」与「断了」：两种情形文案必须不同，否则冷启动时满屏
 * 「断线重连」是在吓唬用户，永远连不上和暂时连不上也分不清。
 */
export interface BridgeConnection {
  status: BridgeLinkStatus;
  /** 终态原因：auth=令牌被服务端拒绝（4401）；no-token=本页没有令牌。 */
  reason?: BridgeLinkEvent['reason'];
  everConnected: boolean;
}

export interface BridgeStatusView {
  /** 状态栏色点类名：''=绿（在线或首次握手中）、warn=黄、off=灰。 */
  dotClass: '' | 'warn' | 'off';
  label: string;
  /** 是否把重试交给用户：只有链路自己不会马上自愈（或已停止重试）时才允许点。 */
  canRetry: boolean;
}

/**
 * 状态栏文案的纯映射：不碰 React，单测直接喂状态断言文案与色点。
 * 文案都从这里出，App 里不再散落桥状态分支。
 */
export function bridgeStatusView(b: BridgeConnection): BridgeStatusView {
  if (b.status === 'online') return { dotClass: '', label: tr(" Bridge 已连接 "), canRetry: false };
  if (b.status === 'reconnecting') {
    // 首连还没成功过：说「正在连接」而不是「已断线」——还没有东西断掉。
    if (!b.everConnected) return { dotClass: '', label: tr("正在连接…"), canRetry: false };
    // 曾在线又掉线：黄点 + 既有离线文案。退避虽会自愈，但把「立刻重连」也交给用户——
    // 长退避期间干等的体验很差，手动重试会把下一次拨号提前到当下。
    return { dotClass: 'warn', label: tr('offlineNotice'), canRetry: true };
  }
  // 以下是 unreachable 的两种终态：重试引擎已经停了，把手动重试交还给用户。
  if (b.reason === 'auth') return { dotClass: 'off', label: tr("令牌无效，请重新配对"), canRetry: true };
  return { dotClass: 'off', label: tr("缺少访问令牌"), canRetry: true };
}

/**
 * U-0：等待用户审批的操作总数 = 弹窗槽位（0/1）+ 队列。
 * Agent 面板角标、切换按钮徽标与 ApprovalNotice 共用这一个口径，三处必须一致。
 */
export function pendingApprovalCount(s: { approval?: ApprovalState; approvalQueue: ApprovalState[] }): number {
  return (s.approval ? 1 : 0) + s.approvalQueue.length;
}

/**
 * 自动恢复的代次号。restoreSessionForScope 有 await，用户可能在它跑完之前
 * 又切了一次库：先发的那次不能覆盖后发的，否则界面会停在用户已经离开的库上。
 * 每发起一次自增，回来时只有代次仍是自己才落地。
 *
 * 注：loadAgentSession 用的是原始 set()，不会回调 setAgentDatabase，
 * 所以「手动点会话 → 再次触发恢复」这条路径本就不存在，不需要另设抑制标记。
 */
let restoreSeq = 0;
let sessionsRefreshSeq = 0;
let sessionSwitchSeq = 0;

const WELCOME: Tab = { id: 'welcome', kind: 'welcome', title: tr("欢迎") };
/** P1-5：同一连接开启事务的请求在飞时避免重复点击发两次 begin。 */
const txBeginPending = new Set<string>();

/** P1-3：关闭前若含未保存更改，先让用户确认放弃（不静默丢弃）。 */
async function confirmCloseDirty(tabs: Tab[], title: string): Promise<boolean> {
  const { askConfirm } = await import('./components/AskDialog');
  return askConfirm({
    title,
    message: tr("有未保存的变更"),
    detail: tabs.map((tab) => tab.title).join(', '),
    confirmLabel: tr(" 放弃修改 "),
    cancelLabel: tr(" 保留我的修改 "),
    danger: true,
  });
}

/** closeTab 的无确认落点（与原实现一致，仅从 get() 重新取快照）。 */
function finalizeCloseTab(id: string): void {
  const { tabs, activeTabId } = useApp.getState();
  const index = tabs.findIndex((t) => t.id === id);
  if (index < 0) return;
  const next = tabs.filter((t) => t.id !== id);
  if (!next.length) {
    useApp.setState({ tabs: [WELCOME], activeTabId: 'welcome' });
    return;
  }
  useApp.setState({ tabs: next, activeTabId: activeTabId === id ? next[Math.max(0, index - 1)]?.id ?? next[0].id : activeTabId });
}

let tabSeq = 1;
let turnSeq = 0;
const TURN_SETTLE_GRACE_MS = 320;
interface AgentTurn {
  generation: number;
  sessionId?: string;
  controller?: AbortController;
  phase: 'creating' | 'streaming' | 'settling';
  cancelled: boolean;
  abortRequested: boolean;
  abortConfirmed?: boolean;
  abortConfirmation?: Promise<void>;
}
let currentTurn: AgentTurn | undefined;
let currentAbort: AbortController | undefined;
const toastTimers = new Map<string, ReturnType<typeof setTimeout>>();
const dedupeKey = (message: string, detail?: string) => `${message}\u0000${detail ?? ''}`;
/** 去重窗口：成功 1.5s、错误 5s；窗口结束只解除去重，不负责 toast 消失。 */
const toastDedupe = new Map<string, { id: string; count: number; windowTimer: ReturnType<typeof setTimeout>; action?: Toast['action'] }>();
const SUCCESS_TOAST_MS = 4200;
const SUCCESS_DEDUPE_MS = 1500;
const ERROR_DEDUPE_MS = 5000;

function isCurrentTurn(turn: AgentTurn): boolean {
  return currentTurn === turn && !turn.cancelled;
}

function ownsTurnSession(turn: AgentTurn): boolean {
  return isCurrentTurn(turn) && (!turn.sessionId || useApp.getState().agentSessionId === turn.sessionId);
}

function ownsLive(turn: AgentTurn): boolean {
  const state = useApp.getState();
  return ownsTurnSession(turn) && Boolean(turn.sessionId) && state.agentSessionId === turn.sessionId && state.live?.generation === turn.generation;
}

function invalidateTurn(turn = currentTurn): void {
  if (!turn) return;
  turn.cancelled = true;
  if (currentTurn === turn) {
    currentTurn = undefined;
    useApp.setState({ agentStopUnconfirmed: false });
    if (useApp.getState().agentStartingGeneration === turn.generation) useApp.setState({ agentStarting: false, agentStartingGeneration: undefined });
  }
  if (turn.controller && currentAbort === turn.controller) currentAbort = undefined;
}

function agentScopeLocked(): boolean {
  const state = useApp.getState();
  return state.agentStarting || state.agentSessionSwitching || state.agentStopUnconfirmed || state.live?.status === 'streaming' || state.live?.status === 'awaiting';
}

/** 所有会改 Agent 作用域的用户入口共用；拒绝时必须有可见提示。 */
function allowAgentScopeChange(): boolean {
  if (!agentScopeLocked()) {
    sessionSwitchSeq += 1;
    restoreSeq += 1;
    return true;
  }
  useApp.getState().notify('warning', tr("Agent 正在运行，请先停止"), tr("停止确认后才能切换连接或数据库。"));
  return false;
}

/** 新建/加载会话前先停旧回合。创建中或 abort 未确认时绝不换走当前会话。 */
async function prepareAgentSessionSwitch(): Promise<boolean> {
  const turn = currentTurn;
  if (!turn) return true;
  if (turn.phase === 'creating' || useApp.getState().agentStarting) {
    useApp.getState().notify('warning', tr("Agent 正在创建会话"), tr("请等创建完成或停止后再切换会话。"));
    return false;
  }
  const live = useApp.getState().live;
  if ((live && (live.status === 'streaming' || live.status === 'awaiting')) || (turn.abortRequested && turn.abortConfirmed !== true)) {
    const confirmed = await useApp.getState().abortAgent();
    if (!confirmed || turn.abortConfirmed !== true) return false;
  }
  if (turn.abortConfirmed === false) return false;
  if (currentTurn === turn) invalidateTurn(turn);
  return true;
}

function canCommitSessionSwitch(seq: number, scope: { connectionId?: string; database: string }): boolean {
  const state = useApp.getState();
  return seq === sessionSwitchSeq
    && state.activeConnectionId === scope.connectionId
    && state.agentDatabase === scope.database
    && !currentTurn
    && !state.agentStarting
    && !state.agentStopUnconfirmed
    && state.live?.status !== 'streaming'
    && state.live?.status !== 'awaiting';
}

/**
 * 流式正文/思考 delta 的节流合并器。
 *
 * 模型每个 token 都发一帧 text_delta，若每帧都 set 一次 store，长回答会把整棵
 * Agent 树（含所有历史消息）每秒重渲染几十次。这里把 delta 攒起来，每 50ms 才
 * flush 一次到 handleAgentEvent；其它事件（工具/步骤边界/done…）先把攒着的 delta
 * 落地再立即转发，保证时间线顺序不乱。
 *
 * 节流放在 sendAgent 的派发层而不是 handleAgentEvent 内部：handleAgentEvent 保持
 * 同步语义（现有时间线单测直接调它并立即断言 stream），真实流式才走这条批量通道。
 */
const DELTA_FLUSH_MS = 50;
function createEventBatcher(handle: (event: AgentEvent) => void, isActive: () => boolean) {
  let text = '';
  let thinking = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    if (!isActive()) {
      text = '';
      thinking = '';
    }
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (text) {
      const chunk = text;
      text = '';
      handle({ type: 'text_delta', text: chunk });
    }
    if (thinking) {
      const chunk = thinking;
      thinking = '';
      handle({ type: 'thinking_delta', text: chunk });
    }
  };
  const schedule = () => {
    if (!timer) timer = setTimeout(flush, DELTA_FLUSH_MS);
  };
  return {
    dispatch(event: AgentEvent) {
      if (!isActive()) return;
      if (event.type === 'text_delta') {
        text += event.text;
        schedule();
        return;
      }
      if (event.type === 'thinking_delta') {
        thinking += event.text;
        schedule();
        return;
      }
      flush();
      if (isActive()) handle(event);
    },
    flush,
    reset() {
      if (timer) clearTimeout(timer);
      timer = undefined;
      text = '';
      thinking = '';
    },
  };
}

// 结构变更合并用的模块级状态。放 state 里会让每次事件都触发订阅者重渲染，
// 而这些值只被下面几个函数读。
const schemaPending = new Map<string, true>();
const schemaInFlight = new Set<string>();
const schemaLastRefresh = new Map<string, number>();
const schemaThrottle = new Map<string, ReturnType<typeof setTimeout>>();
// loadSchema 按「连接 + 数据库」记代次：同连接的不同库可以并行内省，
// 各自的 loading 也由自己的请求收尾，不能因为旁边库的请求变成永久转圈。
const schemaReloadSeq = new Map<string, number>();
const schemaLoadingOwner = new Map<string, number>();
let schemaRequestSeq = 0;
const SCHEMA_THROTTLE_MS = 1000;

function schemaLoadKey(connectionId: string, database?: string): string {
  return database ? `${connectionId}:${database}` : connectionId;
}

function invalidateSchemaLoads(connectionId: string): void {
  for (const key of schemaReloadSeq.keys()) {
    if (key === connectionId || key.startsWith(`${connectionId}:`)) {
      schemaReloadSeq.set(key, (schemaReloadSeq.get(key) ?? 0) + 1);
    }
  }
  // 状态清理会删掉 loading 位；这里同时删owner，迟到的 finally 不会把位加回来。
  for (const key of schemaLoadingOwner.keys()) {
    if (key === connectionId || key.startsWith(`${connectionId}:`)) schemaLoadingOwner.delete(key);
  }
}
// 手动刷新后这个窗口内到达的事件跳过：用户自己刚刷过，事件是回声。
const SCHEMA_ECHO_WINDOW_MS = 1500;
// 事件驱动的重拉不应该给 echo 窗口续期：否则重拉一开始就给自己开了一个
// 1.5s 的"丢事件"窗口，期间真到达的变更会被当成回声丢掉且永不纠正。
let schemaReloadByEvent = false;
let schemaEventsHandle: SchemaEventsHandle | undefined;
let connectionsEventSeq = 0;

function requestSchemaReload(connectionId: string, immediate = false): void {
  const run = () => {
    schemaThrottle.delete(connectionId);
    if (schemaInFlight.has(connectionId)) {
      // 在飞请求可能早于 invalidate 发出，回来的是旧结构。丢掉这次事件就永久丢了，
      // 所以只记账，等它结束后补跑一次。
      schemaPending.set(connectionId, true);
      return;
    }
    schemaInFlight.add(connectionId);
    // 标记这次 loadSchema 是事件驱动的，别让它写 echo 时间戳（见 loadSchema 里那行）。
    schemaReloadByEvent = true;
    void useApp
      .getState()
      .loadSchema(connectionId, true)
      .catch(() => undefined)
      .finally(() => {
        schemaReloadByEvent = false;
        schemaInFlight.delete(connectionId);
        if (schemaPending.get(connectionId)) {
          schemaPending.delete(connectionId);
          requestSchemaReload(connectionId, true);
        }
      });
  };

  if (immediate) {
    const timer = schemaThrottle.get(connectionId);
    if (timer) clearTimeout(timer);
    run();
    return;
  }
  // 尾沿合并：窗口内已有一次排队就不再加。这是节流不是防抖——
  // Agent 每 2 秒改一张表时，防抖会一直往后推、永远不刷。
  if (schemaThrottle.has(connectionId)) return;
  schemaThrottle.set(connectionId, setTimeout(run, SCHEMA_THROTTLE_MS));
}

function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

function tabId(prefix: string): string {
  tabSeq += 1;
  return `${prefix}_${Date.now().toString(36)}_${tabSeq}`;
}

export const useApp = create<AppStore>((set, get) => ({
  booted: false,
  connections: [],
  connectionsCacheActive: false,
  bridgeConnection: { status: 'reconnecting', everConnected: false },
  unavailableEngines: [],
  settings: { ...DEFAULT_SETTINGS, agent: { ...DEFAULT_SETTINGS.agent, hasApiKey: false } },
  tools: [],
  sessions: [],
  schemas: {},
  loadedDatabases: {},
  schemaLoading: {},
  expandedConnections: readUiPrefs().expandedConnections ?? {},
  eventExpandedConnections: {},
  expandedSchemas: readUiPrefs().expandedSchemas ?? {},
  tabs: [WELCOME],
  activeTabId: 'welcome',
  txByConnection: {},
  printRequested: false,
  agentOpen: true,
  agentFullscreen: false,
  sidebarOpen: readUiPrefs().sidebarOpen ?? true,
  sidebarWidth: readUiPrefs().sidebarWidth ?? 244,
  density: readUiPrefs().density ?? 'compact',
  layout: readUiPrefs().layout ?? 'classic',
  layoutChosen: readUiPrefs().layoutChosen ?? false,
  groupOrder: readUiPrefs().groupOrder ?? [],
  connectionOrder: readUiPrefs().connectionOrder ?? [],
  hiddenColumns: readUiPrefs().hiddenColumns ?? {},
  columnWidths: readUiPrefs().columnWidths ?? {},
  dashboardRange: readUiPrefs().dashboardRange ?? {},
  collapsedGroups: readUiPrefs().collapsedGroups ?? [],
  filterStates: readUiPrefs().filterStates ?? {},
  onboardingDismissed: readUiPrefs().onboarding?.dismissed ?? false,
  onboardingCompleted: readUiPrefs().onboarding?.completed ?? [],
  onboardingOpen: onboardingShouldAutoOpen(),
  agentWidth: readUiPrefs().agentWidth ?? 384,
  agentMessages: [],
  agentFollowUps: [],
  agentStarting: false,
  agentStopUnconfirmed: false,
  agentSessionSwitching: false,
  approvalQueue: [],
  agentMode: 'ask',
  agentDatabase: '',
  homeDatabase: readUiPrefs().homeDatabaseByConnection?.[readUiPrefs().activeConnectionId ?? ''] ?? '',
  sessionsOpen: false,
  memoryOpen: false,
  memoryQuery: '',
  memories: [],
  settingsOpen: false,
  paletteOpen: false,
  toolsOpen: false,
  toolsActive: 'search',
  toasts: [],
  devices: [],

  t: (key, vars) => translate(get().settings.locale, key, vars),

  notify: (kind, message, detail, action) => {
    const key = dedupeKey(message, detail);
    const existing = toastDedupe.get(key);
    // 去重表按 id 索引 toasts：toast 被手动关闭或超过 3 条被挤掉后，条目可能已经不在列表里。
    // 这种残留条目必须作废并重新弹一条，否则这句话永远出不来。
    if (existing && get().toasts.some((toast) => toast.id === existing.id)) {
      // 同一操作连续成功合并计数（错误不叠加行数，只保证窗口内不重复）
      const nextCount = kind === 'error' ? existing.count : existing.count + 1;
      clearTimeout(existing.windowTimer);
      const windowTimer = setTimeout(() => toastDedupe.delete(key), kind === 'error' ? ERROR_DEDUPE_MS : SUCCESS_DEDUPE_MS);
      // 合并时刷新动作（撤销要指向最新一次改动），未提供则保留原动作
      const mergedAction = action ?? existing.action;
      toastDedupe.set(key, { ...existing, count: nextCount, windowTimer, action: mergedAction });
      set((s) => ({
        toasts: s.toasts.map((t) => (t.id === existing.id ? { ...t, count: nextCount, action: mergedAction } : t)),
      }));
      return;
    }
    if (existing) {
      clearTimeout(existing.windowTimer);
      toastDedupe.delete(key);
    }
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    set((s) => {
      // 最多显示 3 条非错误 toast，超出时最早的自动收起；错误 toast 需要用户确认，永不自动消失。
      const next = [...s.toasts, { id, kind, message, detail, count: 1, action }];
      if (kind === 'error') return { toasts: next };
      const nonErrors = next.filter((toast) => toast.kind !== 'error');
      return { toasts: nonErrors.length > 3 ? [...next.filter((toast) => toast.kind === 'error'), ...nonErrors.slice(nonErrors.length - 3)] : next };
    });
    const windowTimer = setTimeout(() => toastDedupe.delete(key), kind === 'error' ? ERROR_DEDUPE_MS : SUCCESS_DEDUPE_MS);
    toastDedupe.set(key, { id, count: 1, windowTimer, action });
    // 错误 toast 不自动消失，需手动关闭；成功/信息按固定时长收起
    if (kind !== 'error') {
      const timer = setTimeout(() => get().dismissToast(id), SUCCESS_TOAST_MS);
      toastTimers.set(id, timer);
    }
  },

  dismissToast: (id) => {
    const timer = toastTimers.get(id);
    if (timer) clearTimeout(timer);
    toastTimers.delete(id);
    for (const [key, entry] of toastDedupe) {
      if (entry.id === id) {
        clearTimeout(entry.windowTimer);
        toastDedupe.delete(key);
      }
    }
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },

  boot: async () => {
    try {
      // D1-②：先尝试从主进程取上一轮落盘的脱敏连接缓存，让骨架与侧栏在 gateway
      // 冷启动期间即可渲染；/bootstrap 返回后再用真实连接覆盖。
      const cached = await api.readConnectionsCache();
      if (cached?.connections?.length) {
        set({
          connections: cached.connections as unknown as ConnectionConfig[],
          connectionsCacheActive: true,
        });
      }
      const data = await api.bootstrap();
      const settings: AppSettings = { ...data.settings, locale: normalizeLocale(data.settings.locale) };
      // 模块级文案在 import 时按缓存语言定稿：与设置不一致就重载一次，避免中英混排。
      const cachedLocale = getI18nLocale();
      setI18nLocale(settings.locale);
      if (settings.locale !== cachedLocale) {
        window.location.reload();
        return;
      }
      set({
        booted: true,
        bootError: undefined,
        connections: data.connections,
        connectionsCacheActive: false,
        unavailableEngines: data.unavailableEngines ?? [],
        settings,
        sessions: data.sessions,
        tools: data.tools,
        agentMode: (data.sessions[0]?.permissionMode as PermissionMode) ?? 'ask',
      });
      if (data.connections.length) {
        const prefs = readUiPrefs();
        const preferred = prefs.activeConnectionId ? data.connections.find((c) => c.id === prefs.activeConnectionId) : undefined;
        const target = preferred ?? data.connections.find((c) => c.name.startsWith('Demo')) ?? data.connections[0];
        set({
          activeConnectionId: target.id,
          agentDatabase: rememberedAgentDatabase(target.id),
          // 重启后首页要停在关闭前看的那个库（§9.5(c)），不能退回连接默认库
          homeDatabase: prefs.homeDatabaseByConnection?.[target.id] ?? '',
        });
        // §8.1 恢复上次会话的标签页。放在连接校验之后：只恢复连接仍存活的标签，
        // 失效的整条丢弃并计数告知（数据可能已随连接删除，恢复一个必错的标签更糟）。
        const restored = sanitizeRestoredTabs(prefs.tabs, new Set(data.connections.map((c) => c.id)));
        if (restored && restored.tabs.length) {
          // 欢迎页不持久化但重启恒在（与旧行为一致：关掉它重启会回来），业务标签排其后。
          // 旧存档没有 savedSql：把恢复出来的 sql 当作已保存基线，否则一打开就误报 dirty。
          const restoredTabs: Tab[] = [WELCOME, ...restored.tabs.map((tab) => (tab.kind === 'query' ? { ...tab, savedSql: tab.savedSql ?? tab.sql } : tab))];
          const keepActive = restoredTabs.some((tab) => tab.id === prefs.activeTabId) ? (prefs.activeTabId as string) : restoredTabs[0].id;
          const activeTab = restoredTabs.find((tab) => tab.id === keepActive);
          set({
            tabs: restoredTabs,
            activeTabId: keepActive,
            ...(activeTab && 'connectionId' in activeTab ? { activeConnectionId: activeTab.connectionId, agentDatabase: rememberedAgentDatabase(activeTab.connectionId) } : {}),
          });
          if (activeTab && 'connectionId' in activeTab && !get().schemas[activeTab.connectionId]) void get().loadSchema(activeTab.connectionId);
        }
        if (restored && restored.skipped > 0) {
          get().notify('info', tr("已跳过 {0} 个失效标签页", { 0: restored.skipped }), tr("它们的连接已被删除或配置失效"));
        }
        await get().loadSchema(target.id);
        // A2：重启时用户已有连接（哪怕是示例库），第 1 步直接判完成，不逼着重复建。
        get().completeOnboardingStep(1);
      }

      if (!schemaEventsHandle) {
        schemaEventsHandle = startSchemaEvents({
          onChange: (event) => get().applySchemaChange(event.connectionId),
          onConnectionsChange: (event) => { void get().syncConnectionsFromEvent(event); },
          // 断线期间的事件不会补发，重连后对已知连接各刷一次。
          onReconnect: () => {
            void get().syncConnectionsFromEvent().then(() => {
              for (const conn of get().connections) requestSchemaReload(conn.id, true);
              // 文案说「已刷新」：放在补偿真的做完之后，不空头承诺。
              get().notify('success', tr("连接已恢复，已刷新元数据"));
            });
          },
          // U-5：链路层状态直通 store；连上一次就把 everConnected 钉死为 true，
          // 之后掉线才配得上「断线重连」的措辞。
          onStatus: (event) => {
            set((s) => ({
              bridgeConnection: {
                status: event.status,
                reason: event.reason,
                everConnected: event.status === 'online' ? true : s.bridgeConnection.everConnected,
              },
            }));
          },
        });
      }
    } catch (err) {
      set({ booted: false, bootError: errorText(err) });
    }
  },

  loadSchema: async (connectionId, refresh = false, database) => {
    // 记在拉取开始而不是结束：用户点刷新到数据回来之间的这段时间到达的事件，
    // 也算"用户刚刷过"，不该再触发一次。
    // 但事件驱动的重拉不能记：那会让重拉给自己开一个丢事件窗口，
    // 期间到达的真变更被当回声丢掉，而且没有后续事件来纠正。
    const key = schemaLoadKey(connectionId, database);
    const seq = (schemaReloadSeq.get(key) ?? 0) + 1;
    const requestSeq = ++schemaRequestSeq;
    schemaReloadSeq.set(key, seq);
    schemaLoadingOwner.set(key, requestSeq);
    const clearLoading = () => {
      // 同 key 有更新请求时，旧请求不能把新请求的 loading 位清掉。
      if (schemaLoadingOwner.get(key) !== requestSeq) return;
      schemaLoadingOwner.delete(key);
      set((s) => s.schemaLoading[key] ? { schemaLoading: { ...s.schemaLoading, [key]: false } } : {});
    };
    if (refresh && !schemaReloadByEvent) schemaLastRefresh.set(connectionId, Date.now());
    const conn = get().connections.find((c) => c.id === connectionId);
    if (database) {
      set((s) => ({ schemaLoading: { ...s.schemaLoading, [key]: true } }));
      try {
        const { schemas } = await api.getSchema(connectionId, refresh, database);
        if (schemaReloadSeq.get(key) !== seq) {
          // 过期的请求不写结构；loading 由 finally 按 key 的安全owner清理。
          return;
        }
        set((s) => {
          const entry = schemas.find((item) => item.name === database) ?? { name: database, tables: schemas.flatMap((item) => item.tables) };
          const list = s.schemas[connectionId] ?? [];
          const loaded = s.loadedDatabases[connectionId] ?? [];
          return {
            schemas: {
              ...s.schemas,
              [connectionId]: list.some((item) => item.name === entry.name)
                ? list.map((item) => (item.name === entry.name ? entry : item))
                : [...list, entry],
            },
            loadedDatabases: { ...s.loadedDatabases, [connectionId]: loaded.includes(entry.name) ? loaded : [...loaded, entry.name] },
          };
        });
      } catch (err) {
        if (schemaReloadSeq.get(key) === seq) get().notify('error', get().t('error'), errorText(err));
      } finally {
        clearLoading();
      }
      return;
    }
    try {
      // conn 不在本地列表时不能直接发不带 database 的 /schema：
      // engineMeta 对未知引擎回落到 sqlite，于是这条请求对 MySQL/PG 这类
      // 「合法地没有默认库」的连接只能回 400 NO_DATABASE。先补拉一次连接列表再判引擎。
      // 事件驱动的重拉连本地快照也不能信：连接可能刚被外部（API/其他客户端）删掉，
      // 本地列表尚未更新，拿旧快照发 /schema 必 404，所以一律补拉列表确认仍在。
      const resolved = conn && !schemaReloadByEvent ? conn : (await api.connections()).connections.find((c) => c.id === connectionId);
      if (!resolved) {
        // 补拉一次连接列表仍没有它 = 已被删除（调用方拿的是删除前的快照）。
        // 静默返回：deleteConnection 已经把这条连接的 tab/schema 一起清了，
        // 没有任何东西需要刷新，弹一条错只会为一个用户已经做完的操作报错。
        return;
      }
      if (!engineMeta(resolved.engine).fileBased) {
        const { databases } = await api.databases(connectionId);
        if (schemaReloadSeq.get(key) !== seq) return;
        const previouslyLoaded = (get().loadedDatabases[connectionId] ?? []).filter((name) => databases.includes(name));
        const keep = refresh ? [] : previouslyLoaded;
        const byName = new Map((get().schemas[connectionId] ?? []).map((item) => [item.name, item]));
        const list = databases.map((name) => (keep.includes(name) ? byName.get(name) ?? { name, tables: [] } : { name, tables: [] }));
        set((s) => ({
          schemas: { ...s.schemas, [connectionId]: list },
          loadedDatabases: { ...s.loadedDatabases, [connectionId]: keep },
        }));
        // 单库引擎（ES/Redis/Mongo 等）没有可匹配的默认库时，直接预取唯一的库，
        // 否则用户从查询页选中连接只会看到一个未加载的空壳库节点。
        const single = databases.length === 1 ? databases : [];
        const targets = refresh
          ? previouslyLoaded.length
            ? previouslyLoaded
            : single
          : resolved.database && databases.includes(resolved.database)
            ? [resolved.database]
            : single;
        // 只预取默认库的表，不再自动展开它；展开状态由用户的点击决定并持久化
        for (const name of targets) void get().loadSchema(connectionId, refresh, name);
        return;
      }
      const { schemas } = await api.getSchema(connectionId, refresh);
      if (schemaReloadSeq.get(key) !== seq) return;
      set((s) => ({
        schemas: { ...s.schemas, [connectionId]: schemas },
        loadedDatabases: { ...s.loadedDatabases, [connectionId]: schemas.map((item) => item.name) },
      }));
    } catch (err) {
      if (schemaReloadSeq.get(key) === seq) get().notify('error', get().t('error'), errorText(err));
    } finally {
      clearLoading();
    }
  },

  selectConnection: (id) => {
    const eventExpandedConnections = { ...get().eventExpandedConnections };
    delete eventExpandedConnections[id];
    const previous = get().activeConnectionId;
    if (previous === id) {
      set({ eventExpandedConnections });
      if (!get().schemas[id]) void get().loadSchema(id);
      return;
    }
    if (!allowAgentScopeChange()) return;
    // 换连接时首页库走回落链：该连接上次看的库 → 空（由首页再退到连接默认库/第一个库）
    const rememberedHome = readUiPrefs().homeDatabaseByConnection?.[id] ?? '';
    set({
      activeConnectionId: id,
      eventExpandedConnections,
      agentDatabase: rememberedAgentDatabase(id),
      homeDatabase: rememberedHome,
    });
    if (!get().schemas[id]) void get().loadSchema(id);
  },

  setHomeDatabase: (database) => {
    const connId = get().activeConnectionId;
    if (connId) {
      const homeDatabaseByConnection = { ...(readUiPrefs().homeDatabaseByConnection ?? {}) };
      if (database) homeDatabaseByConnection[connId] = database;
      else delete homeDatabaseByConnection[connId];
      saveUiPrefs({ homeDatabaseByConnection });
    }
    set({ homeDatabase: database });
  },

  setActiveConnection: (id) => {
    const previous = get().activeConnectionId;
    if (previous === id) return;
    if (!allowAgentScopeChange()) return;
    set({ activeConnectionId: id, agentDatabase: rememberedAgentDatabase(id) });
  },

  toggleConnection: (id) => {
    const open = !get().expandedConnections[id];
    const expandedConnections = { ...get().expandedConnections, [id]: open };
    const eventExpandedConnections = { ...get().eventExpandedConnections };
    delete eventExpandedConnections[id];
    const previous = get().activeConnectionId;
    const canSelect = previous === id || allowAgentScopeChange();
    set({
      expandedConnections,
      eventExpandedConnections,
      ...(canSelect ? { activeConnectionId: id, ...(previous === id ? {} : { agentDatabase: rememberedAgentDatabase(id) }) } : {}),
    });
    saveUiPrefs({ expandedConnections });
    if (open && !get().schemas[id]) void get().loadSchema(id);
  },

  syncConnectionsFromEvent: async (event) => {
    const seq = ++connectionsEventSeq;
    try {
      const fetched = await api.connections();
      // 迟到响应只放弃“列表快照”，事件清理仍必须执行：例如删除 A 慢、创建 B 快时，
      // B 的快照已移除 A，但 A 的 tab/schema 不能因为 A 的响应过期而永久残留。
      const connections = seq === connectionsEventSeq ? fetched.connections : get().connections;
      const liveIds = new Set(connections.map((item) => item.id));
      const removedIds = get().connections.filter((item) => !liveIds.has(item.id)).map((item) => item.id);
      const invalidatedIds = new Set(removedIds);
      const deletedEventIsStale = event?.change === 'deleted' && liveIds.has(event.connectionId);
      if (event?.change === 'updated' || (event?.change === 'deleted' && !deletedEventIsStale)) invalidatedIds.add(event.connectionId);
      const removedTabIds = new Set(removedIds);
      if (event?.change === 'deleted' && !deletedEventIsStale) removedTabIds.add(event.connectionId);

      const expandedConnections = { ...get().expandedConnections };
      const eventExpandedConnections = { ...get().eventExpandedConnections };
      const schemas = { ...get().schemas };
      const loadedDatabases = { ...get().loadedDatabases };
      const schemaLoading = { ...get().schemaLoading };
      const expandedSchemas = { ...get().expandedSchemas };
      if (event?.change === 'created' && liveIds.has(event.connectionId)) {
        expandedConnections[event.connectionId] = true;
        eventExpandedConnections[event.connectionId] = true;
      }
      for (const id of invalidatedIds) {
        invalidateSchemaLoads(id);
        delete schemas[id];
        delete loadedDatabases[id];
        delete eventExpandedConnections[id];
        for (const key of Object.keys(schemaLoading)) if (key.startsWith(`${id}:`)) delete schemaLoading[key];
        for (const key of Object.keys(expandedSchemas)) if (key.startsWith(`${id}:`)) delete expandedSchemas[key];
      }
      for (const id of removedTabIds) delete expandedConnections[id];
      let tabs = get().tabs.filter((tab) => !('connectionId' in tab && removedTabIds.has(tab.connectionId)));
      if (!tabs.length) tabs = [WELCOME];
      const reloadSchema = event?.change === 'updated' && get().activeConnectionId === event.connectionId && Boolean(get().schemas[event.connectionId]);
      const activeConnectionId = get().activeConnectionId;
      const activeRemoved = activeConnectionId !== undefined && removedTabIds.has(activeConnectionId);
      set({
        connections,
        expandedConnections,
        eventExpandedConnections,
        schemas,
        loadedDatabases,
        schemaLoading,
        expandedSchemas,
        tabs,
        activeTabId: tabs.some((tab) => tab.id === get().activeTabId) ? get().activeTabId : tabs[0]?.id ?? 'welcome',
        // P1-5：连接被删或配置失效时，对应的未结束事务不能再指向旧会话（该连接已不可用）。
        txByConnection: Object.fromEntries(Object.entries(get().txByConnection).filter(([id]) => !invalidatedIds.has(id))),
        ...(activeRemoved ? { activeConnectionId: connections[0]?.id, agentDatabase: '' } : {}),
      });
      saveUiPrefs({ expandedConnections });
      if (reloadSchema) void get().loadSchema(event.connectionId);
    } catch (err) {
      if (seq === connectionsEventSeq) get().notify('error', get().t('error'), errorText(err));
    }
  },

  toggleSchema: (key) => {
    const expandedSchemas = { ...get().expandedSchemas, [key]: !get().expandedSchemas[key] };
    set({ expandedSchemas });
    saveUiPrefs({ expandedSchemas });
  },

  requestPrint: () => set({ printRequested: true }),
  consumePrint: () => set({ printRequested: false }),
  openData: (connectionId, table, database) => {
    if (connectionId !== get().activeConnectionId && !allowAgentScopeChange()) return;
    const conn = get().connections.find((c) => c.id === connectionId);
    const model = conn ? engineMeta(conn.engine).model : 'relational';
    if (model === 'document' || model === 'keyvalue' || model === 'graph' || model === 'vector' || model === 'search' || model === 'widecolumn') {
      const sql =
        model === 'document'
          ? JSON.stringify({ collection: table, op: 'find', filter: {}, limit: 100 }, null, 2)
          : conn && engineMeta(conn.engine).languages.includes('aql')
            ? `FOR d IN ${table} LIMIT 100 RETURN d`
            : model === 'graph'
            ? 'MATCH (n) RETURN n LIMIT 100'
            : model === 'vector'
              ? JSON.stringify({ collection: table, op: 'scroll', topK: 20 }, null, 2)
              : model === 'search'
                ? JSON.stringify({ index: table, query: { match_all: {} }, size: 100 }, null, 2)
                : model === 'widecolumn'
                  ? `SELECT * FROM ${database ? `"${database}".` : ''}"${table}" LIMIT 100;`
                  : 'SCAN 0 COUNT 100';
      get().openQuery(connectionId, sql, table, database);
      return;
    }
    const id = `data:${connectionId}:${database ?? ''}:${table}`;
    const existing = get().tabs.find((tab) => tab.id === id);
    if (existing) {
      set({ activeTabId: id, activeConnectionId: connectionId });
      return;
    }
    const tab: Tab = { id, kind: 'data', title: table, connectionId, database, table };
    set((s) => ({ tabs: [...s.tabs.filter((t) => t.id !== 'welcome'), tab], activeTabId: id, activeConnectionId: connectionId }));
    if (!get().schemas[connectionId]) void get().loadSchema(connectionId);
    else if (database && !(get().loadedDatabases[connectionId] ?? []).includes(database)) void get().loadSchema(connectionId, false, database);
  },

  openQuery: (connectionId, sql, title, database) => {
    const connId = connectionId ?? get().activeConnectionId ?? get().connections[0]?.id;
    if (!connId) {
      get().openConnectionEditor('new');
      return;
    }
    if (connId !== get().activeConnectionId && !allowAgentScopeChange()) return;
    const conn = get().connections.find((c) => c.id === connId);
    // 库跟随左侧树选中：当前连接用实时 homeDatabase，其它连接用按连接记忆的首页库，再退到连接默认库
    const selectedDatabase =
      connId === get().activeConnectionId ? get().homeDatabase : readUiPrefs().homeDatabaseByConnection?.[connId];
    const id = tabId('query');
    const count = get().tabs.filter((t) => t.kind === 'query').length + 1;
    const tab: Tab = {
      id,
      kind: 'query',
      title: title ?? tr("查询 {0}", [count]),
      connectionId: connId,
      database: database ?? (selectedDatabase || conn?.database),
      sql: sql ?? '',
      savedSql: sql ?? '',
    };
    set((s) => ({ tabs: [...s.tabs.filter((t) => t.id !== 'welcome'), tab], activeTabId: id, activeConnectionId: connId }));
  },

  openDesign: (connectionId, table, database) => {
    const connId = connectionId ?? get().activeConnectionId;
    if (!connId) {
      get().openConnectionEditor('new');
      return;
    }
    const id = table ? `design:${connId}:${database ?? ''}:${table}` : tabId('design');
    const existing = get().tabs.find((t) => t.id === id);
    if (existing) {
      set({ activeTabId: id });
      return;
    }
    const conn = get().connections.find((c) => c.id === connId);
    const meta = conn ? engineMeta(conn.engine) : undefined;
    if (meta && !meta.capabilities.ddl) {
      get().notify('warning', tr("该引擎不支持可视化建表"), tr("{0} 请直接执行 DDL", [meta.label]));
      return;
    }
    const tab: Tab = {
      id,
      kind: 'design',
      title: table ? tr("设计 · {0}", [table]) : get().t('newTable'),
      connectionId: connId,
      database,
      table,
    };
    set((s) => ({ tabs: [...s.tabs.filter((t) => t.id !== 'welcome'), tab], activeTabId: id }));
    if (!get().schemas[connId]) void get().loadSchema(connId);
    else if (database && !(get().loadedDatabases[connId] ?? []).includes(database)) void get().loadSchema(connId, false, database);
  },

  openRelations: (connectionId, database) => {
    const connId = connectionId ?? get().activeConnectionId;
    if (!connId) {
      get().openConnectionEditor('new');
      return;
    }
    if (connId !== get().activeConnectionId && !allowAgentScopeChange()) return;
    const conn = get().connections.find((c) => c.id === connId);
    if (conn && engineMeta(conn.engine).model !== 'relational') {
      get().notify('warning', tr("该引擎没有关系图"), engineMeta(conn.engine).label);
      return;
    }
    const id = `relations:${connId}:${database ?? ''}`;
    const existing = get().tabs.find((tab) => tab.id === id);
    if (existing) {
      set({ activeTabId: id });
      return;
    }
    const tab: Tab = { id, kind: 'relations', title: tr("关系图"), connectionId: connId, database };
    set((s) => ({ tabs: [...s.tabs.filter((t) => t.id !== 'welcome'), tab], activeTabId: id, activeConnectionId: connId }));
    if (!get().schemas[connId]) void get().loadSchema(connId);
    else if (database && !(get().loadedDatabases[connId] ?? []).includes(database)) void get().loadSchema(connId, false, database);
  },

  openDashboard: (connectionId, database) => {
    const connId = connectionId ?? get().activeConnectionId;
    if (!connId) {
      get().openConnectionEditor('new');
      return;
    }
    if (connId !== get().activeConnectionId && !allowAgentScopeChange()) return;
    const conn = get().connections.find((c) => c.id === connId);
    if (conn && !engineMeta(conn.engine).languages.includes('sql')) {
      get().notify('warning', tr("该引擎没有仪表板"), tr("{0} 的查询结果不是表格图表，放不进卡片", [engineMeta(conn.engine).label]));
      return;
    }
    const db = database ?? conn?.database;
    const id = `dashboard:${connId}:${db ?? ''}`;
    if (get().tabs.find((tab) => tab.id === id)) {
      set({ activeTabId: id, activeConnectionId: connId });
      return;
    }
    const tab: Tab = { id, kind: 'dashboard', title: tr("仪表板"), connectionId: connId, database: db };
    set((s) => ({ tabs: [...s.tabs.filter((t) => t.id !== 'welcome'), tab], activeTabId: id, activeConnectionId: connId }));
    if (!get().schemas[connId]) void get().loadSchema(connId);
  },

  closeTab: (id) => {
    flushSqlDraft(id);
    const tab = get().tabs.find((t) => t.id === id);
    if (!tab) return;
    if (!isTabDirty(tab)) { finalizeCloseTab(id); return; }
    void confirmCloseDirty([tab], tr("关闭标签页")).then((discard) => { if (discard) finalizeCloseTab(id); });
  },

  closeOtherTabs: (id) => {
    flushAllSqlDrafts();
    const tabs = get().tabs;
    const keep = tabs.find((tab) => tab.id === id) ?? WELCOME;
    const dirty = tabs.filter((tab) => tab.id !== keep.id && isTabDirty(tab));
    const commit = () => {
      const still = get().tabs.find((tab) => tab.id === keep.id) ?? WELCOME;
      set({ tabs: [still], activeTabId: still.id });
    };
    if (!dirty.length) { commit(); return; }
    void confirmCloseDirty(dirty, tr("关闭其它")).then((discard) => { if (discard) commit(); });
  },

  closeAllTabs: () => {
    flushAllSqlDrafts();
    const dirty = get().tabs.filter(isTabDirty);
    const commit = () => set({ tabs: [WELCOME], activeTabId: 'welcome' });
    if (!dirty.length) { commit(); return; }
    void confirmCloseDirty(dirty, tr("关闭全部")).then((discard) => { if (discard) commit(); });
  },

  beginTransaction: async (connectionId, database) => {
    if (get().txByConnection[connectionId] || txBeginPending.has(connectionId)) return;
    txBeginPending.add(connectionId);
    const sessionId = `${connectionId}:${Date.now()}`;
    try {
      await api.beginTransaction({ connectionId, sessionId, database });
      set((s) => ({ txByConnection: { ...s.txByConnection, [connectionId]: { sessionId, connectionId, database, startedAt: Date.now() } } }));
      get().notify('info', tr("事务已开启"), tr("提交前数据不会落库"));
    } catch (err: any) {
      get().notify('error', tr("开启事务失败"), err?.message);
    } finally {
      txBeginPending.delete(connectionId);
    }
  },

  finishTransaction: async (connectionId, mode) => {
    const tx = get().txByConnection[connectionId];
    if (!tx) return;
    try {
      if (mode === 'commit') await api.commitTransaction({ sessionId: tx.sessionId });
      else await api.rollbackTransaction({ sessionId: tx.sessionId });
      set((s) => {
        const txByConnection = { ...s.txByConnection };
        delete txByConnection[connectionId];
        return { txByConnection };
      });
      get().notify('success', mode === 'commit' ? tr("事务已提交") : tr("事务已回滚"), '');
      void get().loadSchema(connectionId, true, tx.database).catch(() => undefined);
    } catch (err: any) {
      get().notify('error', mode === 'commit' ? tr("提交失败") : tr("回滚失败"), err?.message);
    }
  },

  setActiveTab: (id) => {
    const tab = get().tabs.find((t) => t.id === id);
    if (tab && 'connectionId' in tab && tab.connectionId !== get().activeConnectionId && !allowAgentScopeChange()) return;
    set({ activeTabId: id, ...(tab && 'connectionId' in tab ? { activeConnectionId: tab.connectionId } : {}) });
  },

  updateTab: (id, patch) => {
    set((s) => ({ tabs: s.tabs.map((tab) => (tab.id === id ? ({ ...tab, ...patch } as Tab) : tab)) }));
  },

  setDashboardRange: (scopeKey, value) => {
    const next = { ...get().dashboardRange, [scopeKey]: value };
    set({ dashboardRange: next });
    saveUiPrefs({ dashboardRange: next });
  },

  openConnectionEditor: (mode, connection) => set({ connectionEditor: { mode, connection } }),
  closeConnectionEditor: () => set({ connectionEditor: undefined }),

  saveConnection: async (body) => {
    try {
      const current = get().connectionEditor;
      const creating = !(current?.mode === 'edit' && current.connection);
      const result = current?.mode === 'edit' && current.connection ? await api.updateConnection(current.connection.id, body) : await api.createConnection(body);
      const seq = ++connectionsEventSeq;
      const fetched = await api.connections();
      const currentConnections = get().connections;
      const connections = seq === connectionsEventSeq
        ? fetched.connections
        : currentConnections.some((item) => item.id === result.connection.id)
          ? currentConnections.map((item) => item.id === result.connection.id ? result.connection : item)
          : [...currentConnections, result.connection];
      const previousActive = get().activeConnectionId;
      const canActivate = previousActive === result.connection.id || allowAgentScopeChange();
      const expandedConnections = { ...get().expandedConnections, [result.connection.id]: true };
      const eventExpandedConnections = { ...get().eventExpandedConnections };
      delete eventExpandedConnections[result.connection.id];
      set({
        connections,
        connectionEditor: undefined,
        ...(canActivate ? { activeConnectionId: result.connection.id } : {}),
        expandedConnections,
        eventExpandedConnections,
        schemas: { ...get().schemas, [result.connection.id]: get().schemas[result.connection.id] ?? [] },
        ...(canActivate && previousActive !== result.connection.id ? { agentDatabase: '' } : {}),
      });
      saveUiPrefs({ expandedConnections });
      get().notify('success', get().t('saved'));
      // A2 引导第 1 步：建好/存好一条连接就算「连接一个数据库」，示例库同理。
      get().completeOnboardingStep(1);
      void get().loadSchema(result.connection.id).then(() => {
        // 只对新建连接打开一次它的默认库，方便看到表；已有连接仍尊重用户手动展开/收起
        const database = creating ? result.connection.database : undefined;
        if (!database) return;
        const key = `${result.connection.id}:${database}`;
        const expandedSchemas = { ...get().expandedSchemas, [key]: true };
        set({ expandedSchemas });
        saveUiPrefs({ expandedSchemas });
      });
      return result.connection;
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
      return undefined;
    }
  },

  deleteConnection: async (id) => {
    try {
      await api.deleteConnection(id);
      await get().syncConnectionsFromEvent({ type: 'connections_changed', connectionId: id, change: 'deleted', at: new Date().toISOString() });
      get().notify('success', get().t('saved'));
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
    }
  },

  retryBridgeConnection: () => {
    // boot 前没有链路可重试：点空就完了，不假装忙。
    if (!schemaEventsHandle) return;
    // 先乐观报「正在重试」给即时反馈，再拨号；拨号若同步失败（如无令牌）
    // 会经 onStatus 立刻覆盖成 unreachable——顺序反过来会把失败态吃掉。
    set((s) => ({ bridgeConnection: { status: 'reconnecting', everConnected: s.bridgeConnection.everConnected } }));
    schemaEventsHandle.retry();
  },
  setAgentOpen: (open) => set({ agentOpen: open }),
  setAgentFullscreen: (fullscreen) => set({ agentFullscreen: fullscreen }),
  toggleSidebar: () => {
    const sidebarOpen = !get().sidebarOpen;
    set({ sidebarOpen });
    saveUiPrefs({ sidebarOpen });
  },

  setSidebarWidth: (width, persist) => {
    set({ sidebarWidth: width });
    if (persist) saveUiPrefs({ sidebarWidth: width });
  },

  setDensity: (density) => {
    set({ density });
    document.documentElement.dataset.density = density;
    saveUiPrefs({ density });
  },

  setLayout: (layout) => {
    set({ layout, layoutChosen: true });
    document.documentElement.dataset.layout = layout;
    saveUiPrefs({ layout, layoutChosen: true });
  },

  setLayoutChosen: () => {
    set({ layoutChosen: true });
    saveUiPrefs({ layoutChosen: true });
  },

  setAgentWidth: (width, persist) => {
    set({ agentWidth: width });
    if (persist) saveUiPrefs({ agentWidth: width });
  },
  setGroupOrder: (order) => {
    set({ groupOrder: order });
    saveUiPrefs({ groupOrder: order });
  },
  setConnectionOrder: (order) => {
    set({ connectionOrder: order });
    saveUiPrefs({ connectionOrder: order });
  },
  setHiddenColumns: (key, columns) => {
    const next = { ...get().hiddenColumns, [key]: columns };
    set({ hiddenColumns: next });
    saveUiPrefs({ hiddenColumns: next });
  },
  setColumnWidths: (key, widths) => {
    const next = { ...get().columnWidths, [key]: widths };
    set({ columnWidths: next });
    saveUiPrefs({ columnWidths: next });
  },
  resetColumnLayout: (key) => {
    // 恢复默认列（docs/28 B4.4）：同时清掉这张表记忆的隐藏列与列宽，回到引擎默认布局。
    const hidden = { ...get().hiddenColumns };
    delete hidden[key];
    const widths = { ...get().columnWidths };
    delete widths[key];
    set({ hiddenColumns: hidden, columnWidths: widths });
    saveUiPrefs({ hiddenColumns: hidden, columnWidths: widths });
  },
  setFilterState: (key, state) => {
    const next = { ...get().filterStates, [key]: state };
    set({ filterStates: next });
    saveUiPrefs({ filterStates: next });
  },
  // 首次运行引导（docs/28 A2）：只落本地 UiPrefs，不上服务端。
  // completeOnboardingStep 是幂等的：同一步已记过就不再写；三步全齐时自动折叠，
  // 之后仅在「帮助」里可重放，不再打扰首屏。
  completeOnboardingStep: (step) => {
    const completed = get().onboardingCompleted;
    if (completed.includes(step)) return;
    const next = [...completed, step].sort((a, b) => a - b);
    set({ onboardingCompleted: next });
    saveUiPrefs({ onboarding: { ...readUiPrefs().onboarding, completed: next } });
    if ([1, 2, 3].every((n) => next.includes(n))) set({ onboardingOpen: false });
  },
  dismissOnboarding: () => {
    set({ onboardingDismissed: true, onboardingOpen: false });
    saveUiPrefs({ onboarding: { ...readUiPrefs().onboarding, dismissed: true } });
  },
  replayOnboarding: () => {
    // 重放是「再看一遍」，不是清空完成态；关闭仍走 dismissOnboarding。
    set({ onboardingOpen: true });
  },
  setCollapsedGroups: (groups) => {
    set({ collapsedGroups: groups });
    saveUiPrefs({ collapsedGroups: groups });
  },

  openContextMenu: (x, y, items) => set({ contextMenu: { x, y, items } }),

  closeContextMenu: () => set((s) => (s.contextMenu ? { contextMenu: undefined } : {})),

  setAgentMode: (mode) => set({ agentMode: mode }),

  setAgentDatabase: async (database) => {
    const previous = get().agentDatabase;
    if (previous === database) return;
    if (!allowAgentScopeChange()) return;
    set({ agentDatabase: database });
    // 选完就落库：否则重开会话会退回连接默认库，历史对话和实际执行对不上
    const id = get().agentSessionId;
    if (id) void api.updateSession(id, { database }).catch(() => undefined);
    // 换库 → 自动接上该库最近的那条会话
    await get().restoreSessionForScope();
  },

  /**
   * 首页等「外部入口」触发 Agent 的唯一通道。
   * 先判运行态：正在回答时直接拒绝，连库都不切 —— 否则会出现
   * 「目标库变了但会话没换」的半截状态，下一次提问就落到错库上。
   */
  requestAgentTask: async (prompt) => {
    if (agentScopeLocked()) {
      get().notify('warning', tr("Agent 正在回答，请等这一轮结束再操作"));
      return false;
    }
    // 先把目标库对齐、等会话真的换过去，再填词：否则用户可能在旧会话里
    // 敲下回车，而库已经是新的，这一问就落到错库上。
    const target = get().homeDatabase;
    if (target && target !== get().agentDatabase) await get().setAgentDatabase(target);
    set({ agentOpen: true });
    get().prefillAgent(prompt);
    return true;
  },

  /**
   * 把界面切到「当前库最近一条会话」。触发方只有 setAgentDatabase。
   * 从 refresh 到详情回包都占住 sessionSwitchSeq / agentSessionSwitching，
   * 发送与其它切换不能插进来；提交前再核对作用域和回合归属。
   */
  restoreSessionForScope: async () => {
    if (agentScopeLocked()) return;
    const seq = ++sessionSwitchSeq;
    restoreSeq += 1;
    set({ agentSessionSwitching: true });
    try {
      if (!await prepareAgentSessionSwitch() || seq !== sessionSwitchSeq) return;
      const scope = { connectionId: get().activeConnectionId, database: get().agentDatabase };
      await get().refreshSessions();
      if (!canCommitSessionSwitch(seq, scope)) return;
      const recent = get().sessionsForScope(scope.connectionId, scope.database || undefined)[0];
      if (recent) {
        const detail = await api.getSession(recent.id);
        if (!canCommitSessionSwitch(seq, scope)) return;
        set({
          agentSessionId: recent.id,
          agentSessionMeta: detail.session,
          agentMessages: detail.messages,
          agentFollowUps: [],
          live: undefined,
          agentStopUnconfirmed: false,
          ...NO_APPROVAL,
          agentOpen: true,
          sessionsOpen: false,
          agentDatabase: detail.session.database ?? '',
          activeConnectionId: detail.session.connectionId ?? scope.connectionId,
        });
        if (detail.session.connectionId && !get().schemas[detail.session.connectionId]) void get().loadSchema(detail.session.connectionId);
        return;
      }
      // 该库还没有会话：清成空白，但不建后端会话（首条消息时才创建，
      // 否则切几次库就堆几个空会话）。
      set({
        agentSessionId: undefined,
        agentSessionMeta: undefined,
        agentMessages: [],
        agentFollowUps: [],
        live: undefined,
        ...NO_APPROVAL,
        agentDatabase: scope.database,
      });
    } catch (err) {
      if (seq === sessionSwitchSeq) get().notify('error', get().t('error'), errorText(err));
    } finally {
      if (seq === sessionSwitchSeq) set({ agentSessionSwitching: false });
    }
  },
  setSessionsOpen: (open) => set({ sessionsOpen: open }),

  refreshSessions: async () => {
    const seq = ++sessionsRefreshSeq;
    try {
      const { sessions } = await api.sessions();
      if (seq === sessionsRefreshSeq) set({ sessions });
    } catch {
      /* ignore */
    }
  },

  /**
   * 当前作用域内的会话。过滤只在这一层做，refreshSessions 始终拉全量 ——
   * 否则全局 sessions 会被写成某个库的子集，切回别的库就变成空列表。
   * connectionId / database 为空的历史会话一律放行：藏起来会被当成丢数据。
   * 比较不做大小写归一（MySQL 在 Linux 上库名大小写敏感）。
   */
  sessionsForScope: (connectionId, database) =>
    get().sessions.filter(
      (s) =>
        (!connectionId || !s.connectionId || s.connectionId === connectionId) &&
        (!database || !s.database || s.database === database),
    ),

  renameAgentSession: async (id, title) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    try {
      const { session } = await api.updateSession(id, { title: trimmed });
      // 本地同步：列表行与当前会话头都要跟着改，否则得等下一次 refresh 才看得到
      set((prev) => ({
        sessions: prev.sessions.map((item) => (item.id === id ? session : item)),
        agentSessionMeta: prev.agentSessionMeta?.id === id ? session : prev.agentSessionMeta,
      }));
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
    }
  },

  newAgentSession: async () => {
    const seq = ++sessionSwitchSeq;
    restoreSeq += 1;
    set({ agentSessionSwitching: true });
    try {
      if (!await prepareAgentSessionSwitch() || seq !== sessionSwitchSeq) return false;
      // abort 确认后才取作用域快照；请求在飞时 scope/发送均被锁住，回包只做一次提交。
      const snapshot = {
        connectionId: get().activeConnectionId,
        database: get().agentDatabase || undefined,
        permissionMode: get().agentMode,
      };
      const { session } = await api.createSession(snapshot);
      if (seq !== sessionSwitchSeq) return false;
      set({
        agentSessionId: session.id,
        agentSessionMeta: session,
        agentDatabase: session.database ?? snapshot.database ?? '',
        agentMessages: [],
        agentFollowUps: [],
        live: undefined,
        agentStopUnconfirmed: false,
        ...NO_APPROVAL,
        agentOpen: true,
        sessionsOpen: false,
      });
      await get().refreshSessions();
      return true;
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
      return false;
    } finally {
      if (seq === sessionSwitchSeq) set({ agentSessionSwitching: false });
    }
  },

  loadAgentSession: async (id, opts) => {
    const seq = ++sessionSwitchSeq;
    restoreSeq += 1;
    set({ agentSessionSwitching: true });
    try {
      if (!await prepareAgentSessionSwitch() || seq !== sessionSwitchSeq) return false;
      const detail = await api.getSession(id);
      if (seq !== sessionSwitchSeq) return false;
      set({
        agentSessionId: id,
        agentSessionMeta: detail.session,
        agentMessages: detail.messages,
        agentFollowUps: [],
        live: undefined,
        agentStopUnconfirmed: false,
        ...NO_APPROVAL,
        agentOpen: true,
        sessionsOpen: false,
        // 权限档位是「当前的安全意图」，不是会话的内容属性。
        // 自动恢复换会话时不能连档位一起搬 —— 否则用户没做任何操作，
        // 权限就被一条历史 full 会话悄悄提到了全自动写入。
        ...(opts?.keepMode ? {} : { agentMode: detail.session.permissionMode }),
        agentDatabase: detail.session.database ?? '',
        activeConnectionId: detail.session.connectionId ?? get().activeConnectionId,
      });
      if (detail.session.connectionId && !get().schemas[detail.session.connectionId]) void get().loadSchema(detail.session.connectionId);
      return true;
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
      return false;
    } finally {
      if (seq === sessionSwitchSeq) set({ agentSessionSwitching: false });
    }
  },

  deleteAgentSession: async (id) => {
    const seq = ++sessionSwitchSeq;
    restoreSeq += 1;
    set({ agentSessionSwitching: true });
    try {
      if (!await prepareAgentSessionSwitch() || seq !== sessionSwitchSeq) return false;
      await api.deleteSession(id);
      if (seq !== sessionSwitchSeq) return false;
      if (get().agentSessionId === id) set({ agentSessionId: undefined, agentSessionMeta: undefined, agentMessages: [], agentFollowUps: [], live: undefined, agentStopUnconfirmed: false, ...NO_APPROVAL });
      await get().refreshSessions();
      return true;
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
      return false;
    } finally {
      if (seq === sessionSwitchSeq) set({ agentSessionSwitching: false });
    }
  },

  handleAgentEvent: (event) => {
    set((prev) => {
      if (!prev.live) return {};
      // done/aborted/error 之后不再接受迟到的事件，避免把已收尾的 live 又改回运行态。
      // 但 suggestions 是服务端在 done 之后才补发的元数据，不属于回合展示状态，
      // 必须放行，否则追问建议会被这条守卫静默吞掉。
      if (
        (prev.live.status === 'done' || prev.live.status === 'aborted' || prev.live.status === 'error') &&
        event.type !== 'suggestions'
      ) {
        return {};
      }
      if (event.type === 'start') {
        if (event.sessionId !== prev.agentSessionId) return {};
        if (prev.live.turnId && prev.live.turnId !== event.turnId) return {};
      } else if ((event.type === 'done' || event.type === 'aborted') && prev.live.turnId && prev.live.turnId !== event.turnId) {
        return {};
      }
      // 只浅拷 live 本身；tools/plan/timeline/memories 仅在对应事件真正改动时才换新引用，
      // 没变就沿用旧引用——这样流式期间 memo 化的工具卡/计划卡/历史消息不会被无谓重渲染。
      const live = { ...prev.live };
      // 每个事件都刷新「最后一次有动静」的时刻：静默多久是界面判断「该说句话了」的唯一依据。
      live.lastEventAt = Date.now();
      /** 已入账的正文，用于把 live.text 保持成「整回合」而不是「当前这一步」。 */
      const committedText = () => live.timeline.filter((item) => item.kind === 'text').map((item) => item.text).join('\n\n');
      switch (event.type) {
        case 'start':
          live.turnId = event.turnId;
          live.status = 'streaming';
          break;
        case 'text_delta':
          live.text += event.text;
          live.stream += event.text;
          break;
        case 'text_replace':
          // XML 兜底改写的是**当前这一步**的正文。以前这里直接 live.text = event.text，
          // 于是第二步触发兜底时会把第一步说过的话从屏幕上抹掉。
          live.stream = event.text;
          live.text = [committedText(), event.text].filter(Boolean).join('\n\n');
          break;
        case 'thinking_delta':
          live.thinking += event.text;
          live.streamThinking += event.text;
          break;
        // 步骤边界：这一步的正文/思考说完了，下面接它的工具。顺序即渲染顺序。
        case 'step_text':
          live.timeline = [...live.timeline, { kind: 'text', text: event.text, step: event.step }];
          live.stream = '';
          break;
        case 'step_thinking':
          live.timeline = [...live.timeline, { kind: 'thinking', text: event.text, step: event.step }];
          live.streamThinking = '';
          break;
        case 'compacted': {
          // 压缩账自成时间线的一格（docs/32 C10）：以前它是一句混进正文的方括号说明，
          // 读起来像模型在讲答案，其实是在报窗口账。还原层那条比第 1 步还早，也在这一格。
          const stat: AgentCompactionStat = { layer: event.layer, droppedMessages: event.droppedMessages, groups: event.groups, downgraded: event.downgraded, freedTokens: event.freedTokens, keptFrom: event.keptFrom, recovered: event.recovered, trigger: event.trigger, target: event.target, ...(event.limitedBy ? { limitedBy: event.limitedBy } : {}) };
          live.timeline = [...live.timeline, { kind: 'compaction', stat }];
          // 同一份账也定格一份给上下文圆环（C9）：回合收尾会清掉 live，
          // 「上一次压缩」的读数不能跟着蒸发。
          return { live, ...(prev.agentSessionId ? { agentLastCompaction: { sessionId: prev.agentSessionId, stat } } : {}) };
        }
        case 'tool_call':
          live.tools = [
            ...live.tools,
            {
              callId: event.callId,
              tool: event.tool,
              args: event.args,
              risk: event.risk,
              status: 'running',
              summary: event.summary,
            },
          ];
          live.timeline = [...live.timeline, { kind: 'tool', callId: event.callId }];
          break;
        case 'tool_result': {
          // 只换被回填的那一个工具对象，其余工具引用保持不变。
          live.tools = live.tools.map((t) => (t.callId === event.callId ? { ...t, status: event.result.ok ? 'ok' : 'error', result: event.result } : t));
          live.status = 'streaming';
          break;
        }
        case 'approval_required':
          live.status = 'awaiting';
          live.tools = live.tools.map((t) => (t.tool === event.call.tool && t.status === 'running' ? { ...t, status: 'awaiting' } : t));
          return {
            live,
            ...enqueueApproval(prev, {
              approvalId: event.approvalId,
              tool: event.call.tool,
              args: event.call.args,
              risk: event.call.risk,
              summary: event.call.summary,
              sql: event.call.sql,
              impact: event.call.impact,
              preview: event.call.preview,
              reason: event.call.reason,
              ...(event.plan ? { plan: event.plan } : {}),
              ...(event.fatigued ? { fatigued: event.fatigued } : {}),
            }),
          };
        case 'approval_resolved': {
          // 按 id 出队而不是整槽清空：SSE 与用户点击是两条通道，
          // 谁先把槽位改成下一条 approval 不确定，无差别清空会连带抹掉正在显示的那条
          // （它会挂到 Bridge 的 5 分钟超时被自动拒绝 = 「后面的弹窗弹不出来」）。
          const settled = settleApproval(prev, event.approvalId);
          // 提上来下一个就还是「等用户」，不能闪回 streaming，否则状态条在
          // 连续审批之间会一路乱跳。settleApproval 只有动过槽位才带 approval 键。
          const stillPending = 'approval' in settled ? settled.approval : prev.approval;
          live.status = stillPending ? 'awaiting' : 'streaming';
          if (event.timedOut && !stillPending) {
            // 文档 C8 验 3：超时被自动拒绝要有明确文案与重试入口。找最近一条用户提问重发。
            const lastUser = [...prev.agentMessages].reverse().find((m) => m.role === 'user');
            const retryText = lastUser && typeof lastUser.content === 'string' ? lastUser.content : '';
            get().notify('error', tr("审批已超时自动拒绝"), tr("5 分钟未确认，本回合已停止；可重试同一条提问。"), retryText ? { label: tr("重试"), onClick: () => void get().sendAgent(retryText) } : undefined);
          }
          return { live, ...settled };
        }
        case 'clarification_required': {
          // 与审批同理：回合停在「等用户」。区别是这条不折进工具卡——
          // 它问的是业务口径，不是要不要执行，界面要对齐的是提问而不是执行确认。
          live.status = 'awaiting';
          live.clarifications = [
            ...live.clarifications,
            { id: event.id, clarification: { id: event.id, kind: event.kind, key: event.key, term: event.term, question: event.question, options: event.options, allowFreeText: event.allowFreeText } },
          ];
          live.timeline = [...live.timeline, { kind: 'clarify', clarificationId: event.id }];
          break;
        }
        case 'clarification_resolved': {
          const known = live.clarifications.some((item) => item.id === event.id);
          if (known) live.clarifications = live.clarifications.map((item) => (item.id === event.id ? { ...item, answer: event.answer } : item));
          // 还有没答完的卡（一次回合可以连着问两处口径）或压着审批时保持「等用户」，
          // 否则状态条会在两张卡之间闪一下「运行中」。
          const stillWaiting = live.clarifications.some((item) => !item.answer) || Boolean(prev.approval);
          if (!stillWaiting) live.status = 'streaming';
          break;
        }
        case 'plan':
          live.plan = event.items;
          break;
        case 'memory_used':
          live.memories = event.memories;
          break;
        case 'suggestions':
          return { live, agentFollowUps: event.items };
        case 'usage':
          live.tokensIn += event.tokensIn;
          live.tokensOut += event.tokensOut;
          live.contextTokens = event.tokensIn;
          live.modelDurationMs += event.durationMs ?? 0;
          if (event.cacheHitTokens !== undefined) live.cacheHitTokens = (live.cacheHitTokens ?? 0) + event.cacheHitTokens;
          if (event.cacheMissTokens !== undefined) live.cacheMissTokens = (live.cacheMissTokens ?? 0) + event.cacheMissTokens;
          break;
        case 'turn_usage':
          live.steps = event.steps;
          live.modelCalls = event.modelCalls;
          live.tokensIn = event.tokensIn;
          live.tokensOut = event.tokensOut;
          live.contextTokens = event.contextTokens;
          live.modelDurationMs = event.modelDurationMs;
          if (event.cacheHitTokens !== undefined) live.cacheHitTokens = event.cacheHitTokens;
          if (event.cacheMissTokens !== undefined) live.cacheMissTokens = event.cacheMissTokens;
          // 定格这一回合的量：runtime 保证 turn_usage 紧跟在 done/aborted/error 之前发出，
          // 所以这里拿到的就是该回合的最终值。回合收尾会清掉 live，「本回合」的读数
          // 若只挂在 live 上，单次调用的回合里那格数字只存在一帧。
          return {
            live,
            ...(prev.agentSessionId
              ? {
                  agentLastTurnUsage: {
                    sessionId: prev.agentSessionId,
                    tokensIn: event.tokensIn,
                    tokensOut: event.tokensOut,
                    ...(event.cacheHitTokens !== undefined ? { cacheHitTokens: event.cacheHitTokens } : {}),
                  },
                }
              : {}),
          };
        case 'done':
          live.status = 'done';
          live.stop = event.stop ?? 'end_turn';
          live.endedAt = Date.now();
          return { live, ...NO_APPROVAL };
        case 'aborted':
          live.status = 'aborted';
          live.abortCause = event.cause ?? 'user';
          live.abortReason = event.reason;
          live.endedAt = Date.now();
          return { live, ...NO_APPROVAL };
        case 'error':
          live.status = 'error';
          live.error = event.message;
          // 截断这类错误是「没做完」而不是「做错了」：stop 一路带过来，
          // 界面才知道这里该给「继续」，而不是只给一句红色的失败。
          if (event.stop) live.stop = event.stop;
          live.endedAt = Date.now();
          return { live, ...NO_APPROVAL };
        default:
          break;
      }
      return { live };
    });
    if (event.type === 'error') get().notify('error', get().t('agentError'), event.message);
  },

  sendAgent: async (text, mode, images, onAccepted, signal) => {
    const trimmed = text.trim();
    if (!trimmed || signal?.aborted) return false;
    if (agentScopeLocked() || currentTurn?.phase === 'creating' || (currentTurn?.abortRequested && currentTurn.abortConfirmed !== true)) {
      get().notify('warning', tr("Agent 正在运行，请先停止"));
      return false;
    }
    const connectionId = get().activeConnectionId;
    const database = get().agentDatabase || undefined;
    const controller = new AbortController();
    const turn: AgentTurn = { generation: ++turnSeq, phase: 'creating', cancelled: false, abortRequested: false, controller };
    const cancelRequest = () => {
      controller.abort();
      if (!isCurrentTurn(turn)) return;
      if (turn.phase === 'creating') invalidateTurn(turn);
      else if (!turn.abortRequested) void get().abortAgent();
    };
    signal?.addEventListener('abort', cancelRequest, { once: true });
    currentTurn = turn;
    currentAbort = controller;
    if (signal?.aborted) cancelRequest();
    if (!isCurrentTurn(turn)) {
      signal?.removeEventListener('abort', cancelRequest);
      return false;
    }
    let sessionId = get().agentSessionId;
    let accepted = false;
    const previousLive = get().live;
    const batcher = createEventBatcher((event) => get().handleAgentEvent(event), () => ownsLive(turn));
    set({ agentStarting: true, agentStartingGeneration: turn.generation, agentStopUnconfirmed: false });
    try {
      if (!sessionId) {
        const { session } = await api.createSession({ connectionId, database, permissionMode: mode ?? get().agentMode }, controller.signal);
        if (!isCurrentTurn(turn) || get().activeConnectionId !== connectionId || (get().agentDatabase || undefined) !== database) return false;
        sessionId = session.id;
        turn.sessionId = sessionId;
        set({ agentSessionId: session.id, agentSessionMeta: session, agentMessages: [] });
      } else {
        turn.sessionId = sessionId;
      }
      if (!isCurrentTurn(turn) || get().agentSessionId !== sessionId) return false;
      const permission = mode ?? get().agentMode;
      turn.phase = 'streaming';
      set({
        agentMode: permission,
        agentStarting: false,
        agentStartingGeneration: undefined,
        ...NO_APPROVAL,
        agentFollowUps: [],
        live: {
          generation: turn.generation,
          userText: trimmed,
          text: '',
          thinking: '',
          tools: [],
          timeline: [],
          clarifications: [],
          stream: '',
          streamThinking: '',
          plan: [],
          status: 'streaming',
          startedAt: Date.now(),
          lastEventAt: Date.now(),
          tokensIn: 0,
          tokensOut: 0,
          steps: 0,
          modelCalls: 0,
          contextTokens: 0,
          modelDurationMs: 0,
          memories: [],
          ...(images?.length ? { userImages: images } : {}),
        },
      });
      const attachments = [...new Set([...trimmed.matchAll(/@([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]))];
      await streamTurn(
        sessionId,
        { text: trimmed, mode: permission, attachments, ...(images?.length ? { images } : {}), connectionId, database },
        (event) => {
          if (!accepted && event.type !== 'error' && ownsLive(turn)) {
            accepted = true;
            onAccepted?.();
          }
          batcher.dispatch(event);
        },
        controller.signal,
      );
      if (!accepted && !turn.abortRequested && ownsLive(turn)) set({ live: previousLive });
      return accepted;
    } catch (err) {
      if (turn.abortConfirmation) await turn.abortConfirmation;
      if ((err as Error)?.name !== 'AbortError' && ownsTurnSession(turn)) {
        get().notify('error', get().t('agentError'), errorText(err));
        if (accepted && ownsLive(turn)) {
          const channelIdle = (err as { code?: string })?.code === 'TURN_CHANNEL_IDLE';
          set((prev) => prev.live && (prev.live.status === 'streaming' || prev.live.status === 'awaiting')
            ? { live: { ...prev.live, status: 'error', error: errorText(err), endedAt: Date.now(), ...(channelIdle ? { stop: 'channel_idle' as const } : {}) }, ...NO_APPROVAL }
            : {},
          );
        } else if (!accepted && ownsLive(turn)) {
          set({ live: previousLive });
        }
      }
      return accepted;
    } finally {
      if (turn.abortConfirmation) await turn.abortConfirmation;
      turn.phase = 'settling';
      batcher.flush();
      if (turn.controller && currentAbort === turn.controller) currentAbort = undefined;
      const startedAt = ownsLive(turn) ? get().live?.startedAt : undefined;
      if (accepted && sessionId && ownsLive(turn) && (!turn.abortRequested || turn.abortConfirmed)) {
        try {
          let detail = await api.getSession(sessionId, controller.signal);
          // SSE 干净 EOF 只说明通道关了，不代表服务端回合已结束。第一次详情仍是
          // running 就保留 live/停止入口，320ms 后重新 GET，绝不用等待前的快照收尾。
          if (detail.session.status === 'running' && !turn.abortRequested && ownsLive(turn)) {
            await new Promise((resolve) => setTimeout(resolve, TURN_SETTLE_GRACE_MS));
            if (!turn.abortRequested && ownsLive(turn)) detail = await api.getSession(sessionId, controller.signal);
          }
          // 等待期间用户点了停止但确认失败时，不能拿旧详情把错误态和重试入口清掉。
          if (ownsLive(turn) && !(turn.abortRequested && turn.abortConfirmed !== true)) {
            if (detail.session.status === 'running' && !turn.abortRequested) {
              // 本地流已断而服务端仍明确在跑：继续锁住作用域，并保留重试停止入口。
              set({ agentStopUnconfirmed: true });
            } else {
              const remaining = startedAt ? Math.max(0, TURN_SETTLE_GRACE_MS - (Date.now() - startedAt)) : 0;
              if (remaining) await new Promise((resolve) => setTimeout(resolve, remaining));
              if (ownsLive(turn)) set({ agentSessionMeta: detail.session, agentMessages: detail.messages, live: undefined });
              // A2 引导第 2 步：一个 Agent 回合真正跑完（非 abort、非 error）就算「问了并看到结果」。
              get().completeOnboardingStep(2);
            }
          }
        } catch {
          if (ownsLive(turn)) {
            const live = get().live;
            if (live && (live.status === 'streaming' || live.status === 'awaiting')) {
              set({
                live: {
                  ...live,
                  status: 'error',
                  endedAt: Date.now(),
                  error: live.error ?? tr("本轮已结束，但历史读取失败（网络或网关异常），这里显示的是本地缓存的进度，可能与实际不完全一致。"),
                },
              });
            }
          }
        }
      }
      if (currentTurn === turn) {
        const abortUnconfirmed = turn.abortRequested && turn.abortConfirmed !== true;
        if (!abortUnconfirmed) {
          currentTurn = undefined;
          await get().refreshSessions();
          await get().flushSchemaChanges();
        }
        if (get().agentStartingGeneration === turn.generation) set({ agentStarting: false, agentStartingGeneration: undefined });
      }
      signal?.removeEventListener('abort', cancelRequest);
    }
  },

  abortAgent: async () => {
    let turn = currentTurn;
    if (!turn) {
      const state = get();
      if (!state.agentStopUnconfirmed || !state.agentSessionId || !state.live) return true;
      turn = {
        generation: state.live.generation,
        sessionId: state.agentSessionId,
        phase: 'settling',
        cancelled: false,
        abortRequested: true,
        abortConfirmed: false,
      };
      currentTurn = turn;
    }
    if (turn.phase === 'creating') {
      invalidateTurn(turn);
      turn.controller?.abort();
      return false;
    }
    if (!turn.sessionId || !ownsLive(turn)) return false;
    const retryUnconfirmed = turn.abortRequested && turn.abortConfirmed === false;
    const live = get().live;
    if (!retryUnconfirmed && live && (live.status === 'done' || live.status === 'aborted' || live.status === 'error')) {
      turn.controller?.abort();
      set({ ...NO_APPROVAL, agentStopUnconfirmed: false });
      return true;
    }
    if (!retryUnconfirmed && turn.abortRequested) {
      if (turn.abortConfirmation) await turn.abortConfirmation;
      return turn.abortConfirmed === true;
    }
    const sessionId = turn.sessionId;
    turn.abortRequested = true;
    turn.abortConfirmation = (async () => {
      try {
        await api.abort(sessionId);
        turn.abortConfirmed = true;
        const wasUnconfirmed = get().agentStopUnconfirmed;
        set((prev) => ({
          agentStopUnconfirmed: false,
          live: prev.live && (prev.live.status === 'streaming' || prev.live.status === 'awaiting' || wasUnconfirmed)
            ? { ...prev.live, status: 'aborted', abortCause: 'user', error: undefined, endedAt: Date.now() }
            : prev.live,
          ...NO_APPROVAL,
        }));
      } catch (err) {
        const current = get().live;
        const alreadySettled = ownsLive(turn) && current && (
          current.status === 'done' || current.status === 'aborted' || (current.status === 'error' && !get().agentStopUnconfirmed)
        );
        if (alreadySettled) {
          turn.abortConfirmed = true;
          set({ ...NO_APPROVAL, agentStopUnconfirmed: false });
          return;
        }
        turn.abortConfirmed = false;
        const message = tr("本地连接已停止，但未能确认服务端是否结束；请稍后重试停止。");
        if (ownsLive(turn)) {
          set((prev) => ({
            agentStopUnconfirmed: true,
            live: prev.live ? { ...prev.live, status: 'error', error: message, endedAt: Date.now() } : prev.live,
            ...NO_APPROVAL,
          }));
        } else {
          set({ agentStopUnconfirmed: true });
        }
        get().notify('error', tr("停止请求未确认"), `${message} ${errorText(err)}`);
      }
    })();
    turn.controller?.abort();
    await turn.abortConfirmation;
    const confirmed = turn.abortConfirmed === true;
    if (confirmed && turn.phase === 'settling') {
      invalidateTurn(turn);
      void get().refreshSessions();
      void get().flushSchemaChanges();
    }
    return confirmed;
  },

  resolveApproval: async (decision, scope, planId?: string) => {
    const approval = get().approval;
    if (!approval) return;
    const approvalId = approval.approvalId;
    const generation = get().live?.generation;
    const sessionId = get().agentSessionId;
    try {
      await api.approve(approvalId, decision, scope, planId);
    } catch (err) {
      // 404 = Bridge 那边已经没有这个 pending 了（超时自动拒绝 / 用户中止 / 回合收尾）。
      // 弹窗继续挂着只会让人多点一次没反应的按钮，按已结算处理并放下一个进来。
      if ((err as { status?: number })?.status !== 404) {
        get().notify('error', get().t('error'), errorText(err));
        return;
      }
    }
    // 结算必须按 id 生效：POST 在飞的这段时间里 SSE 可能已经推进到下一个 approval
    // 并在弹窗显示，无差别清空会把那一个一起抹掉——它会挂到 5 分钟超时被自动拒绝，
    // 表现为「后面的提问弹窗弹不出来」。
    set((prev) => {
      if (prev.agentSessionId !== sessionId || prev.live?.generation !== generation) return {};
      const settled = settleApproval(prev, approvalId);
      // 槽位里还压着下一条（刚从队列提上来，或本来就是别的 id 挂在屏上）时，
      // 状态仍是「等用户」，不能闪回 streaming —— 与 SSE 的 approval_resolved 同一条规则，
      // 否则这里会在弹窗还开着的时候把状态条改成「运行中」。
      const stillPending = 'approval' in settled ? settled.approval : prev.approval;
      return {
        ...settled,
        live: prev.live && prev.live.status === 'awaiting' && !stillPending ? { ...prev.live, status: 'streaming' } : prev.live,
      };
    });
  },

  resolveClarification: async (clarificationId, answer) => {
    const live = get().live;
    if (!live) return;
    const generation = live.generation;
    const sessionId = get().agentSessionId;
    const write = (value: ClarificationAnswer | null) => (prev: AppStore) => {
      if (!prev.live || prev.live.generation !== generation || (sessionId && prev.agentSessionId !== sessionId)) return {};
      const card = prev.live.clarifications.find((item) => item.id === clarificationId);
      if (!card) return {};
      // 撤销只在卡上还挂着本次乐观写入时执行：POST 在飞的这段时间里同一会话的
      // 另一端（手机）可能已经答过，那时不能把别人的选择抹掉。
      if (value === null && JSON.stringify(card.answer ?? null) !== JSON.stringify(answer)) return {};
      // 回合已收尾就不必再动了：请求是徒劳的，把 done 改回「等用户」更糟。
      if (value === null && (prev.live.status === 'done' || prev.live.status === 'error')) return {};
      const clarifications = prev.live.clarifications.map((item) =>
        item.id === clarificationId ? { id: item.id, clarification: item.clarification, ...(value ? { answer: value } : {}) } : item,
      );
      const stillWaiting = clarifications.some((item) => !item.answer) || Boolean(prev.approval);
      return {
        live: {
          ...prev.live,
          clarifications,
          // 还有卡没答 → 等用户；撤销后也要退回等用户（卡片看着可点、状态条却是运行中会误导）。
          // 已经收尾（done/error）的回合不能被这里改回运行中。
          status: stillWaiting ? ('awaiting' as const) : prev.live.status === 'awaiting' ? ('streaming' as const) : prev.live.status,
        },
      };
    };
    // 先本地落答案再发请求：点击要有即时反馈，而 SSE 的 clarification_resolved
    // 可能在 POST 之后才到——那时再改会出现「点了没反应，过一会才变」。
    set(write(answer));
    try {
      await api.resolveClarification(
        clarificationId,
        answer.kind === 'choice'
          ? { optionId: answer.optionId, remember: answer.remember }
          : answer.kind === 'free_text'
            ? { text: answer.text, remember: answer.remember }
            : {},
      );
    } catch (err) {
      // 404 = 服务端已经没有这张卡（超时/中止/回合收尾）。答案已经按已结算显示，
      // 不再回滚：卡片本来就点不动了，回滚只会让人对着一张死卡反复点。
      if ((err as { status?: number })?.status === 404) return;
      // 其它失败必须撤销乐观答案：卡上留着「口径：支付时间」而服务端根本没收到，
      // 之后每个数字都顶着这个口径，用户却无从知道它没生效。
      set(write(null));
      get().notify('error', get().t('error'), errorText(err));
    }
  },

  prefillAgent: (text) => set({ agentOpen: true, agentPrefill: text }),  clearPrefill: () => set({ agentPrefill: undefined }),

  openMemory: () => {
    set({ memoryOpen: true });
    void get().loadMemories();
  },
  closeMemory: () => set({ memoryOpen: false }),
  loadMemories: async (q) => {
    try {
      const { memories } = await api.memories({ q: q ?? get().memoryQuery });
      set({ memories, memoryQuery: q ?? get().memoryQuery });
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
    }
  },
  addMemory: async (body) => {
    try {
      await api.createMemory(body);
      await get().loadMemories();
      get().notify('success', get().t('memoryAdded'));
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
    }
  },
  saveMemory: async (id, patch) => {
    try {
      await api.updateMemory(id, patch);
      await get().loadMemories();
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
    }
  },
  removeMemory: async (id) => {
    try {
      await api.deleteMemory(id);
      await get().loadMemories();
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
    }
  },

  setSettingsOpen: (open, tab) => set({ settingsOpen: open, settingsTab: open ? tab : undefined }),
  setMcpPathHint: (path) => set({ mcpPathHint: path }),
  setPaletteOpen: (open) => set({ paletteOpen: open }),
  openTools: (tool) => set({ toolsOpen: true, toolsActive: tool ?? get().toolsActive }),
  closeTools: () => set({ toolsOpen: false }),

  saveSettings: async (patch) => {
    try {
      const { settings } = await api.updateSettings(patch);
      const normalized: AppSettings = { ...settings, locale: normalizeLocale(settings.locale) };
      setI18nLocale(normalized.locale);
      set({ settings: normalized });
      get().notify('success', get().t('savedSettings'));
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
    }
  },

  startPairing: async () => {
    try {
      const connectionIds = get().connections.map((connection) => connection.id);
      const pairing = await api.pairStart(connectionIds);
      set({ pairing: { ...pairing, createdAt: Date.now() } });
      await get().loadDevices();
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
    }
  },

  startCliPairing: async () => {
    try {
      const cliPairing = await api.pairCliStart();
      set({ cliPairing: { ...cliPairing, createdAt: Date.now() } });
      await get().loadDevices();
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
    }
  },

  loadDevices: async () => {
    try {
      const { devices } = await api.devices();
      set({ devices });
    } catch {
      /* ignore */
    }
  },

  revokeDevice: async (id) => {
    try {
      await api.revokeDevice(id);
      await get().loadDevices();
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
    }
  },

  openBackup: async () => {
    const conn = get().activeConnectionId;
    if (!conn) return;
    try {
      const { backup } = await api.createBackup({ connectionId: conn });
      get().notify('success', tr("备份完成"), backup.path);
    } catch (err) {
      get().notify('error', get().t('error'), errorText(err));
    }
  },

  refreshAllSchemas: async () => {
    const conns = get().connections;
    for (const conn of conns) await get().loadSchema(conn.id, true);
    get().notify('success', get().t('refresh'));
  },

  applySchemaChange: (connectionId) => {
    // 本客户端正在跑 Agent 回合：先记账，等回合收尾一次性刷新。
    // 否则 Agent 每改一张表就全量 describe 一次，一回合改 5 张就是 5 次。
    // 这条要排在 echo 判断之前：回合内的事件一律记账，不能因为用户刚手动
    // 刷过就把它丢掉——回合结束时那次 flush 才是它的归宿。
    const live = get().live;
    if (live?.status === 'streaming' || live?.status === 'awaiting') {
      schemaPending.set(connectionId, true);
      return;
    }

    // 有拉取在飞时同样只记账：在飞请求可能早于这次 invalidate 发出，
    // 回来的是旧结构；丢弃事件等于永久丢变更，而 pending 会在结束后补跑。
    // 这条也必须在 echo 判断之前，否则一次"用户刚刷新过"就会把它变成永久丢失。
    if (schemaInFlight.has(connectionId)) {
      schemaPending.set(connectionId, true);
      return;
    }

    // 只有在没有任何拉取在飞的情况下，才把"用户刚刚手动刷过"当作回声跳过。
    const last = schemaLastRefresh.get(connectionId) ?? 0;
    if (Date.now() - last < SCHEMA_ECHO_WINDOW_MS) return;

    requestSchemaReload(connectionId);
  },

  flushSchemaChanges: async () => {
    const ids = [...schemaPending.keys()];
    schemaPending.clear();
    for (const connectionId of ids) requestSchemaReload(connectionId, true);
  },
}));

// U-0（docs/36 §6.1）：待审批总数变化就上报主进程，由它结合真实窗口焦点决定
// 任务栏闪烁与徽标计数。订阅放在 store 而不是面板组件里：面板收起时整棵树不
// 渲染（AgentPanel 的 if (!agentOpen) return null），审批恰恰常在收起期间到达。
useApp.subscribe((state, previous) => {
  const next = pendingApprovalCount(state);
  if (next !== pendingApprovalCount(previous)) reportApprovalAttention(next);
});
// §8.1 标签页持久化（docs/36 翻案 docs/28 F1）：tabs 引用变化即节流落盘。
// 走订阅而不是逐个 open*/close* 手动写：删连接清理（syncConnectionsFromEvent）等
// 所有改 tabs 的路径自动被覆盖，不会漏。
useApp.subscribe((state, previous) => {
  if (state.tabs !== previous.tabs || state.activeTabId !== previous.activeTabId) {
    schedulePersistTabs(state.tabs, state.activeTabId);
  }
});
// 连接和库选择属于会话外的 UI 状态：跨刷新记住，避免每次都退回连接默认库。
useApp.subscribe((state, previous) => {
  if (state.activeConnectionId !== previous.activeConnectionId) {
    saveUiPrefs({ activeConnectionId: state.activeConnectionId });
  }
  if (state.agentDatabase !== previous.agentDatabase && state.activeConnectionId) {
    const prefs = readUiPrefs();
    const agentDatabaseByConnection = { ...(prefs.agentDatabaseByConnection ?? {}) };
    if (state.agentDatabase) agentDatabaseByConnection[state.activeConnectionId] = state.agentDatabase;
    else delete agentDatabaseByConnection[state.activeConnectionId];
    saveUiPrefs({ agentDatabaseByConnection });
  }
});
