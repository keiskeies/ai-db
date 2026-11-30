import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTION_GROUPS,
  ACTIONS_BY_ID,
  ALL_SURFACE_ACTION_IDS,
  DEFAULT_MENU_ACTION_IDS,
  GLOBAL_ACTIONS,
  PALETTE_ACTION_IDS,
  RIBBON_ACTION_IDS,
  searchGlobalActions,
  toPaletteItem,
  type ActionState,
} from '../src/lib/actionRegistry';
import { isFirstPaletteUse, MAX_RECENT, pushRecent } from '../src/lib/actionPrefs';

/**
 * docs/28 B5 —— 命令面板「100% 覆盖」的机器校验。
 *
 * 过去三个面儿（Ribbon / 原生菜单 / 命令面板）各硬编码同一批动作，
 * 「Ribbon 的动作能不能在命令面板搜到」只能靠人眼。这里把它变成可回归的断言：
 *   ① 每个面儿声明的动作 id 都真实存在于注册表；
 *   ② 每条注册表动作能被「它自己的标题」搜到（即可发现性）；
 *   ③ 不可用的动作带原因、不被静默隐藏；
 *   ④ 命令只引用执行器认识到的 command，避免「搜得到、点了没反应」。
 * 新增一个 Ribbon 动作却忘了进注册表时，① 立刻红。
 */

// 与 lib/actionRunner.ts 的 switch 分支一一对应；注册表若引用了这里没有的 command 就红。
const KNOWN_COMMANDS = new Set([
  'file.newConnection',
  'view.tables',
  'view.relations',
  'view.dashboard',
  'file.newQuery',
  'file.refresh',
  'file.closeTab',
  'tools.hub',
  'tools.objects',
  'tools.functions',
  'tools.users',
  'tools.jobs',
  'tools.reports',
  'tools.datacompare',
  'tools.pipelines',
  'tools.settings',
  'tools.backup',
  'tools.memory',
  'view.theme',
  'view.agent',
  'view.sidebar',
]);

test('每个面儿声明的动作 id 都真实存在于注册表（无悬空引用）', () => {
  for (const id of ALL_SURFACE_ACTION_IDS) {
    assert.ok(ACTIONS_BY_ID.has(id), `面儿引用了注册表没有的动作：${id}`);
  }
});

test('注册表动作 id 唯一、分组合法、标题非空', () => {
  const seen = new Set<string>();
  for (const action of GLOBAL_ACTIONS) {
    assert.ok(!seen.has(action.id), `重复的动作 id：${action.id}`);
    seen.add(action.id);
    assert.ok((ACTION_GROUPS as readonly string[]).includes(action.group), `${action.id} 的分组不在 ACTION_GROUPS：${action.group}`);
    assert.ok(action.title.trim().length > 0, `${action.id} 缺标题`);
  }
});

test('每条动作都能被「自己的标题」搜到（命令面板可发现性）', () => {
  const idOf = (s: string) => searchGlobalActions(s).map((a) => a.id);
  for (const action of GLOBAL_ACTIONS) {
    assert.ok(idOf(action.title).includes(action.id), `搜「${action.title}」搜不到 ${action.id}`);
  }
  // 搜索必须是全集的子集，且空查询返回全部
  assert.equal(searchGlobalActions('').length, GLOBAL_ACTIONS.length);
  assert.ok(searchGlobalActions('dashboard').length <= GLOBAL_ACTIONS.length);
});

test('三个面儿各自声明的 id 都在注册表内（子集关系）', () => {
  for (const id of [...RIBBON_ACTION_IDS, ...DEFAULT_MENU_ACTION_IDS, ...PALETTE_ACTION_IDS]) {
    assert.ok(ACTIONS_BY_ID.has(id), `面儿动作 ${id} 没进注册表`);
  }
});

test('动作只引用执行器认识到的 command（不会点了没反应）', () => {
  for (const action of GLOBAL_ACTIONS) {
    const command = action.command ?? action.id;
    assert.ok(KNOWN_COMMANDS.has(command), `${action.id} 引用了未知 command：${command}`);
  }
});

test('不可用动作带原因、不被静默隐藏（B5 验收）', () => {
  const i18n = (s: string) => s;
  const active = (id: string, readonly = false, all = 0): ActionState => ({
    activeConnectionId: id,
    agentOpen: false,
    theme: 'dark',
    connections: all ? Array.from({ length: all }, (_, i) => ({ id: `c${i}`, readonly })) : [{ id, readonly }],
  });

  // 只读连接：需要写连接的动作必须给出原因，而不是从面板里消失
  const tables = toPaletteItem(ACTIONS_BY_ID.get('tables')!, active('c1', true), i18n);
  assert.equal(tables.reason, '当前连接为只读');
  assert.equal(tables.hint, undefined);

  // 可写连接：同一条动作就可用（hint 显示快捷键或空）
  const tablesOk = toPaletteItem(ACTIONS_BY_ID.get('tables')!, active('c1', false), i18n);
  assert.equal(tablesOk.reason, undefined);

  // 没有连接时 refresh 给「还没有连接」
  const refresh = toPaletteItem(ACTIONS_BY_ID.get('refresh')!, { ...active('c1'), activeConnectionId: undefined, connections: [] }, i18n);
  assert.equal(refresh.reason, '还没有连接');

  // 当前没有可关闭标签页时 close-tab 给原因
  const closeTab = toPaletteItem(ACTIONS_BY_ID.get('close-tab')!, { ...active('c1'), activeTabId: 'welcome' }, i18n);
  assert.equal(closeTab.reason, '当前没有可关闭的标签页');
});

test('⌘K / 主要快捷键映射存在（B5：每个命令显示快捷键）', () => {
  const withShortcut = (id: string, needle: string) => {
    const action = ACTIONS_BY_ID.get(id)!;
    assert.ok(action.shortcuts?.some((s) => s.toLowerCase().includes(needle.toLowerCase())), `${id} 应含快捷键 ${needle}`);
  };
  withShortcut('new-query', 'T');
  withShortcut('settings', ',');
  withShortcut('agent', 'A');
  withShortcut('refresh', 'F5');
  withShortcut('new-connection', 'N');
});

test('「最近使用」去重、置顶并截断到 5 条', () => {
  assert.equal(MAX_RECENT, 5);
  // 重复只保留一次并置顶
  assert.deepEqual(pushRecent(['a', 'b'], 'a'), ['a', 'b']);
  // 超 5 条截断
  assert.deepEqual(pushRecent(['a', 'b', 'c', 'd', 'e'], 'f'), ['f', 'a', 'b', 'c', 'd']);
  // 新项置顶
  assert.deepEqual(pushRecent(['a', 'b'], 'z'), ['z', 'a', 'b']);
});

test('⌘K 首次提示只在没看过时出现', () => {
  assert.equal(isFirstPaletteUse(false), true);
  assert.equal(isFirstPaletteUse(true), false);
});

test('1000 条命令规模下搜索不卡顿（B5：搜索性能预算）', () => {
  // 命令面板的过滤核心是 searchGlobalActions；这里把规模放大到 1000 条
  // （连接 + AI 命令 + 注册表动作的现实上限远低于此），断言单次搜索在
  // 宽松预算内完成。CI 里用次数与总量而非单次时钟，避免机器噪声误报。
  const big = Array.from({ length: 1000 }, (_, i) => ({
    id: `bulk-${i}`,
    group: '查询' as const,
    title: `批量动作 ${i} NewsQuery DashboardExport pipeline run`,
    keywords: ['x' + i],
  }));
  const queries = ['news', 'dashboard', 'pipeline', '查询', 'export', 'zzz-not-found'];
  const started = Date.now();
  let hit = 0;
  for (let round = 0; round < 50; round += 1) {
    for (const query of queries) hit += searchGlobalActions(query, big as any).length;
  }
  const elapsed = Date.now() - started;
  assert.ok(hit > 0, '搜索应命中数据');
  // 300 次搜索（50 轮 × 6 查询）总耗时上限：单次远低于 100ms 预算，
  // 同时留足 CI 机器波动余量。
  assert.ok(elapsed < 3000, `300 次 1000 条规模搜索耗时 ${elapsed}ms，超出预算`);
});
