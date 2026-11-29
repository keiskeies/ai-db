/**
 * docs/28 B5 —— 动作注册表（单一事实来源）。
 *
 * 命令面板、原生菜单、Ribbon、默认右键菜单过去各自硬编码同一批动作，
 * 「Ribbon 的动作能不能在命令面板搜到」只能靠人眼核对。这里把动作抽成一份
 * 纯数据注册表：界面用它渲染（标题 / 快捷键 / 分组 / 不可用原因），
 * 覆盖校验脚本直接拿这份表断言「三个面儿的动作 100% 落在注册表里」。
 *
 * 本文件刻意保持「纯」：只描述动作，不 import store / 不碰 DOM，
 * 因此可以在 Node 测试里直接 import（见 test/actions.test.ts）。
 * 真正的执行器见 actionRunner.ts（那里才依赖 store）。
 *
 * 注意：下面每个动作的 title / subtitle / group 都是「中文源文」，是数据键，
 * 由命令面板在渲染时用 i18n 翻译。它们不是 UI 直译，故带 // i18n-ignore
 * 显式豁免（同 verify:i18n 对分组名等数据键的处理）。
 */

/** 分组：命令面板里的可见分组，顺序即面板里从上到下的顺序。 */
export const ACTION_GROUPS = ['连接', '对象', '查询', '仪表板', '报告', '数据流', '设置项', '布局切换'] as const; // i18n-ignore
export type ActionGroup = (typeof ACTION_GROUPS)[number];

/**
 * 判定「动作当前是否可用」所需的最小状态切片。
 * 用切片而不是整个 store：注册表保持 Node 可测，执行时由调用方把真实 store 状态投影进来。
 */
export interface ActionState {
  activeConnectionId?: string;
  activeTabId?: string;
  agentOpen: boolean;
  theme: 'light' | 'dark' | 'system';
  /** 每个连接的只读标记；判定「当前连接只读」时用到。 */
  connections: ReadonlyArray<{ id: string; readonly: boolean }>;
}

/** 一条可被命令面板搜到的动作。标题写中文源文，界面在渲染边界翻译。 */
export interface GlobalAction {
  /** 稳定 id：覆盖校验、最近使用、快捷键都以它为键。 */
  id: string;
  /** 分组，决定面板里的可见位置。 */
  group: ActionGroup;
  /** 标题的中文源文（走 i18n，禁止硬编码在组件里）。 */
  title: string;
  /** 面板里左侧的小说明（可选，同样是中文源文）。 */
  subtitle?: string;
  /** 展示给用户的快捷键（如「⌘T」）。 */
  shortcuts?: readonly string[];
  /** 额外搜索词（引擎、英文别名），让搜「dashboard」也能命中「仪表板」。 */
  keywords?: readonly string[];
  /**
   * 执行器路由用的命令 id。执行逻辑集中在 actionRunner.runAction(command)。
   * 默认与 id 相同，显式声明是为了让「同一动作在不同面儿上叫不同名」也能复用同一个执行器。
   */
  command?: string;
  /**
   * 判定动作在给定状态下是否可用；返回 undefined 表示可用，返回字符串表示「不可用的原因」。
   * 关键约定：**不可用要显示原因，而不是从面板里静默消失**（docs/28 B5 验收）。
   */
  available?: (state: ActionState) => string | undefined;
}

const READONLY_REASON = '当前连接为只读'; // i18n-ignore

function currentReadonly(state: ActionState): boolean | undefined {
  if (!state.activeConnectionId) return undefined;
  return state.connections.find((c) => c.id === state.activeConnectionId)?.readonly;
}

/** 需要「可写连接」的动作：只读连接时给出原因，而不是隐藏。没有连接时不拦截。 */
function requiresWritable(state: ActionState): string | undefined {
  return currentReadonly(state) ? READONLY_REASON : undefined;
}

export const GLOBAL_ACTIONS: readonly GlobalAction[] = [
  // —— 连接 ——
  {
    id: 'new-connection',
    group: '连接', // i18n-ignore
    title: '新建连接', // i18n-ignore
    shortcuts: ['⌘N', 'Ctrl+N'],
    keywords: ['connection', 'connect'],
    command: 'file.newConnection',
  },

  // —— 对象（表 / 视图 / 函数 / 用户 / 模型）——
  {
    id: 'tables',
    group: '对象', // i18n-ignore
    title: '表', // i18n-ignore
    subtitle: '展开当前连接的对象树', // i18n-ignore
    keywords: ['tables', 'objects'],
    command: 'view.tables',
    available: requiresWritable,
  },
  {
    id: 'views',
    group: '对象', // i18n-ignore
    title: '视图', // i18n-ignore
    keywords: ['views', 'objects'],
    command: 'tools.objects',
  },
  {
    id: 'functions',
    group: '对象', // i18n-ignore
    title: '函数', // i18n-ignore
    keywords: ['functions', 'procedures'],
    command: 'tools.functions',
  },
  {
    id: 'users',
    group: '对象', // i18n-ignore
    title: '用户与权限', // i18n-ignore
    keywords: ['users', 'permissions'],
    command: 'tools.users',
  },
  {
    id: 'other-objects',
    group: '对象', // i18n-ignore
    title: '其它', // i18n-ignore
    subtitle: '触发器 / 序列 / 其它对象', // i18n-ignore
    keywords: ['objects', 'triggers', 'sequences'],
    command: 'tools.objects',
  },
  {
    id: 'model',
    group: '对象', // i18n-ignore
    title: '模型', // i18n-ignore
    subtitle: 'ER / 关系图', // i18n-ignore
    keywords: ['relations', 'er', 'model'],
    command: 'view.relations',
  },

  // —— 查询 ——
  {
    id: 'new-query',
    group: '查询', // i18n-ignore
    title: '新建查询', // i18n-ignore
    shortcuts: ['⌘T', 'Ctrl+T'],
    keywords: ['query', 'sql'],
    command: 'file.newQuery',
  },
  {
    id: 'query-history',
    group: '查询', // i18n-ignore
    title: '查询', // i18n-ignore
    subtitle: '历史查询', // i18n-ignore
    keywords: ['history', 'query'],
    command: 'file.newQuery',
  },
  {
    id: 'refresh',
    group: '查询', // i18n-ignore
    title: '刷新对象树', // i18n-ignore
    shortcuts: ['F5', '⌘R', 'Ctrl+R'],
    keywords: ['refresh', 'schema'],
    command: 'file.refresh',
    available: (state) => (state.connections.length === 0 ? '还没有连接' : undefined), // i18n-ignore
  },

  // —— 仪表板 ——
  {
    id: 'dashboard',
    group: '仪表板', // i18n-ignore
    title: '仪表板', // i18n-ignore
    keywords: ['dashboard', 'board'],
    command: 'view.dashboard',
    available: (state) => (state.activeConnectionId ? undefined : '先选择一个连接'), // i18n-ignore
  },

  // —— 报告 ——
  {
    id: 'reports',
    group: '报告', // i18n-ignore
    title: '报告', // i18n-ignore
    subtitle: '结论先行 · 可导出 Excel / PPT', // i18n-ignore
    keywords: ['report', 'export'],
    command: 'tools.reports',
  },

  // —— 数据流 ——
  {
    id: 'pipelines',
    group: '数据流', // i18n-ignore
    title: '数据流处理', // i18n-ignore
    subtitle: '接口 / 库取数 → 加工 → 写出', // i18n-ignore
    keywords: ['pipeline', 'dataflow', 'etl'],
    command: 'tools.pipelines',
    available: requiresWritable,
  },
  {
    id: 'data-compare',
    group: '数据流', // i18n-ignore
    title: '数据对比', // i18n-ignore
    keywords: ['compare', 'reconcile', 'diff'],
    command: 'tools.datacompare',
  },
  {
    id: 'jobs',
    group: '数据流', // i18n-ignore
    title: '自动化任务', // i18n-ignore
    subtitle: '定时查询、备份与数据流', // i18n-ignore
    keywords: ['jobs', 'scheduler', 'automation'],
    command: 'tools.jobs',
  },

  // —— 设置项 ——
  {
    id: 'settings',
    group: '设置项', // i18n-ignore
    title: '设置', // i18n-ignore
    shortcuts: ['⌘,', 'Ctrl+,'],
    keywords: ['settings', 'preferences'],
    command: 'tools.settings',
  },
  {
    id: 'backup',
    group: '设置项', // i18n-ignore
    title: '数据备份', // i18n-ignore
    keywords: ['backup', 'restore'],
    command: 'tools.backup',
  },
  {
    id: 'memory',
    group: '设置项', // i18n-ignore
    title: '记忆', // i18n-ignore
    subtitle: 'Agent 记忆库', // i18n-ignore
    keywords: ['memory', 'knowledge'],
    command: 'tools.memory',
  },
  {
    id: 'theme',
    group: '设置项', // i18n-ignore
    title: '切换明暗主题', // i18n-ignore
    keywords: ['theme', 'dark', 'light'],
    command: 'view.theme',
  },
  {
    id: 'tools',
    group: '设置项', // i18n-ignore
    title: '工具箱', // i18n-ignore
    subtitle: '搜索 / 对比 / 传输 / 监控 / 调度', // i18n-ignore
    keywords: ['tools', 'toolbox'],
    command: 'tools.hub',
  },

  // —— 布局切换 ——
  {
    id: 'agent',
    group: '布局切换', // i18n-ignore
    title: 'AI 助手', // i18n-ignore
    subtitle: '显示 / 隐藏 AI 助手', // i18n-ignore
    shortcuts: ['⇧⌘A', 'Shift+Ctrl+A'],
    keywords: ['agent', 'ai', 'assistant'],
    command: 'view.agent',
  },
  {
    id: 'sidebar',
    group: '布局切换', // i18n-ignore
    title: '连接栏', // i18n-ignore
    subtitle: '显示 / 隐藏侧栏', // i18n-ignore
    shortcuts: ['⌘B', 'Ctrl+B'],
    keywords: ['sidebar', 'panel'],
    command: 'view.sidebar',
  },
  {
    id: 'close-tab',
    group: '布局切换', // i18n-ignore
    title: '关闭标签页', // i18n-ignore
    shortcuts: ['⌘W', 'Ctrl+W'],
    keywords: ['close', 'tab'],
    command: 'file.closeTab',
    available: (state) => (state.activeTabId && state.activeTabId !== 'welcome' ? undefined : '当前没有可关闭的标签页'), // i18n-ignore
  },
];

/** 按 id 索引：执行器与「最近使用」反查都走这里。 */
export const ACTIONS_BY_ID: ReadonlyMap<string, GlobalAction> = new Map(GLOBAL_ACTIONS.map((a) => [a.id, a]));

/**
 * 三个「静态面儿」各自声明的动作 id（已人工核对，对应 App.tsx Ribbon、
 * App.tsx buildDefaultMenu、CommandPalette.tsx）。覆盖测试断言：
 *   每个面儿的 id ⊆ GLOBAL_ACTIONS，且 GLOBAL_ACTIONS ⊆ 三个面儿 ∪ AI 命令 ∪ 连接。
 * 这样新增一个 Ribbon 动作而没进注册表，测试立刻红。
 */
export const RIBBON_ACTION_IDS: readonly string[] = [
  'new-connection', // 连接
  'new-query', // 新建查询
  'tables', // 表
  'views', // 视图
  'functions', // 函数
  'users', // 用户
  'other-objects', // 其它
  'query-history', // 查询（历史）
  'backup', // 备份
  'jobs', // 自动运行（→ 自动化任务，App.tsx 走 openTools('jobs')）
  'model', // 模型
  'dashboard', // 仪表板
];

/** 默认右键菜单的「应用级」动作（剪贴板原语复制/剪切/粘贴/全选不算应用动作）。 */
export const DEFAULT_MENU_ACTION_IDS: readonly string[] = ['refresh', 'new-query', 'agent'];

/** 命令面板静态条目（不含动态的连接组与 AI 命令组）。 */
export const PALETTE_ACTION_IDS: readonly string[] = [
  'new-connection',
  'new-query',
  'refresh',
  'agent',
  'tools',
  'memory',
  'settings',
  'theme',
];

export const ALL_SURFACE_ACTION_IDS: readonly string[] = [
  ...RIBBON_ACTION_IDS,
  ...DEFAULT_MENU_ACTION_IDS,
  ...PALETTE_ACTION_IDS,
];

/**
 * 纯搜索：命令面板的过滤逻辑唯一实现，测试直接复用它证明「每个面儿的动作都能搜到」。
 * 命中范围 = 标题 + 分组 + 说明 + 关键词，全部大小写无关。
 */
export function searchGlobalActions(query: string, actions: readonly GlobalAction[] = GLOBAL_ACTIONS): GlobalAction[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...actions];
  return actions.filter((a) =>
    [a.title, a.group, a.subtitle ?? '', ...a.keywords ?? []].some((field) => field.toLowerCase().includes(q)),
  );
}

/** 面板里一个动作的可显示形态：标题 / 分组 / 快捷键提示 / 不可用原因。 */
export interface PaletteItem {
  id: string;
  title: string;
  group: ActionGroup;
  subtitle?: string;
  hint?: string;
  reason?: string;
}

/**
 * 把一条注册表动作投影成命令面板条目。`state` 决定快捷键提示还是不可用原因：
 * 可用时 hint 显示快捷键，不可用时 reason 显示「为什么点不了」，两者互斥且都有值——
 * 这就是 B5 的「不可用命令有原因，不静默隐藏」。
 */
export function toPaletteItem(action: GlobalAction, state: ActionState, i18n: (s: string) => string): PaletteItem {
  const reason = action.available?.(state);
  const item: PaletteItem = {
    id: action.id,
    title: i18n(action.title),
    group: action.group,
    subtitle: action.subtitle ? i18n(action.subtitle) : undefined,
  };
  if (reason !== undefined) item.reason = i18n(reason);
  else if (action.shortcuts?.length) item.hint = action.shortcuts[0];
  return item;
}
