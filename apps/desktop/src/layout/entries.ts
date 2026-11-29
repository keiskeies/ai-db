/**
 * docs/28 B3 —— 顶栏布局共用动作定义。
 *
 * 「专注」布局把 12 模块 Ribbon 收成「＋新建 / ⋯更多」两个意图入口，动作本身
 * 全部走 actionRegistry 的 id，由 runAction 统一执行；经典布局则仍渲染完整
 * Ribbon。两个布局共用同一份 id，保证「每个 Ribbon 动作在命令面板/菜单里
 * 搜得到」的不变量不因两套顶栏而漂移（与 B5 的覆盖校验同源）。
 *
 * label 是「中文源文」数据键，由顶栏在渲染边界用 tr() 翻译，故按 verify:i18n
 * 约定逐条 // i18n-ignore 显式豁免（与 lib/actionRegistry 的标题键同一处理）。
 */
import { runAction } from '../lib/actionRunner';

export interface LayoutEntry {
  /** 注册表动作 id，执行统一走 runAction。 */
  id: string;
  /** 条目显示名（中文源文，界面在渲染边界 i18n 翻译）。 */
  label: string;
}

/** 「＋新建」：高频创建入口（docs/28 B3 线框）。 */
export const FOCUS_CREATE: readonly LayoutEntry[] = [
  { id: 'new-query', label: '新建查询' }, // i18n-ignore
  { id: 'tables', label: '表' }, // i18n-ignore
  { id: 'new-connection', label: '连接' }, // i18n-ignore
  { id: 'dashboard', label: '仪表板' }, // i18n-ignore
  { id: 'reports', label: '报告' }, // i18n-ignore
  { id: 'pipelines', label: '数据流' }, // i18n-ignore
];

/** 「⋯更多」：低频入口，收进次级菜单（备份/自动运行/用户/模型/工具箱等）。 */
export const FOCUS_MORE: readonly LayoutEntry[] = [
  { id: 'backup', label: '备份' }, // i18n-ignore
  { id: 'jobs', label: '自动运行' }, // i18n-ignore
  { id: 'users', label: '用户' }, // i18n-ignore
  { id: 'model', label: '模型' }, // i18n-ignore
  { id: 'views', label: '视图' }, // i18n-ignore
  { id: 'functions', label: '函数' }, // i18n-ignore
  { id: 'other-objects', label: '其它' }, // i18n-ignore
  { id: 'tools', label: '工具箱' }, // i18n-ignore
];

/** 顶栏里每个意图入口点击后统一走注册表执行，避免两套顶栏各写 onClick。 */
export function runLayoutEntry(id: string): void {
  runAction(id);
}
