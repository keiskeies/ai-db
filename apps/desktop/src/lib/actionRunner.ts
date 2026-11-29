/**
 * docs/28 B5 —— 动作执行器：把注册表里的 command id 落到 store。
 *
 * 这是注册表唯一依赖 store 的地方，界面（命令面板）只需 `runAction(id)`，
 * 原生菜单 / Ribbon 也都能复用同一入口，避免「同一动作三处各写一遍 onClick」。
 * 与 lib/appMenu.ts 的 runMenuCommand 同一套路：菜单 / 面板只发 id，动作走 store。
 */
import { useApp } from '../store';
import { ACTIONS_BY_ID } from './actionRegistry';

export function runAction(id: string): void {
  const action = ACTIONS_BY_ID.get(id);
  if (!action) return;
  const s = useApp.getState();
  const command = action.command ?? id;

  switch (command) {
    case 'file.newConnection':
      s.openConnectionEditor('new');
      return;

    // 与 Ribbon「表」完全一致：没有连接先建，否则选连并展开对象树。
    case 'view.tables': {
      const target = s.activeConnectionId ?? s.connections[0]?.id;
      if (!target) {
        s.openConnectionEditor('new');
        return;
      }
      s.selectConnection(target);
      if (!s.expandedConnections[target]) s.toggleConnection(target);
      return;
    }

    case 'view.relations':
      s.openRelations();
      return;

    case 'view.dashboard':
      s.openDashboard();
      return;

    case 'file.newQuery':
      s.openQuery();
      return;

    // 与 App.tsx 的 F5 / ⌘R 同一条路径：优先刷新当前连接，没有就全刷。
    case 'file.refresh':
      if (s.activeConnectionId) void s.loadSchema(s.activeConnectionId, true);
      else void s.refreshAllSchemas();
      return;

    case 'file.closeTab': {
      const tab = s.activeTabId;
      if (tab && tab !== 'welcome') s.closeTab(tab);
      return;
    }

    // tools.* 统一开工具箱并定位到对应面板；hub 不带 id（记住上次）。
    case 'tools.hub':
      s.openTools();
      return;
    case 'tools.objects':
      s.openTools('objects');
      return;
    case 'tools.functions':
      s.openTools('objects');
      return;
    case 'tools.users':
      s.openTools('users');
      return;
    case 'tools.jobs':
      s.openTools('jobs');
      return;
    case 'tools.reports':
      s.openTools('reports');
      return;
    case 'tools.datacompare':
      s.openTools('datacompare');
      return;
    case 'tools.pipelines':
      s.openTools('pipelines');
      return;

    case 'tools.settings':
      s.setSettingsOpen(true);
      return;
    case 'tools.backup':
      void s.openBackup();
      return;
    case 'tools.memory':
      s.openMemory();
      return;

    case 'view.theme':
      void s.saveSettings({ theme: s.settings.theme === 'dark' ? 'light' : 'dark' });
      return;

    case 'view.agent':
      s.setAgentOpen(!s.agentOpen);
      return;

    case 'view.sidebar':
      s.toggleSidebar();
      return;

    default:
      // 未知 command 静默忽略，和原生菜单的 default 分支一致，避免弹错。
      return;
  }
}
