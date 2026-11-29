import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Bot,
  Braces,
  Database,
  FileChartColumn,
  History,
  Layout,
  LayoutDashboard,
  Search,
  Settings,
  TerminalSquare,
  Table2,
  Workflow,
} from 'lucide-react';
import { COMMANDS } from '@aidb/core';
import { useApp } from '../store';
import { t as tr } from '../i18n';
import {
  GLOBAL_ACTIONS,
  type ActionState,
  type GlobalAction,
  searchGlobalActions,
  toPaletteItem,
} from '../lib/actionRegistry';
import { runAction } from '../lib/actionRunner';
import { isFirstPaletteUse, loadRecent, markPaletteHintSeen, recordRecent, hasSeenPaletteHint } from '../lib/actionPrefs';

interface Item {
  key: string;
  /** 注册表动作 id；仅全局动作有，「最近使用」据此反查。AI / 连接条目没有。 */
  actionId?: string;
  group: string;
  title: string;
  subtitle?: string;
  hint?: string;
  reason?: string;
  disabled: boolean;
  run: () => void;
}

// 分组用「源文」做稳定键（图标查找与分组去重都不依赖当前语言），渲染时再 t() 翻译。
// 这些值是数据键，按 verify:i18n 约定用 // i18n-ignore 显式豁免。
const GROUPS = {
  recent: '最近使用', // i18n-ignore
  conn: '连接', // i18n-ignore
  ai: 'Agent 命令', // i18n-ignore
} as const;

const GROUP_ICON: Record<string, ReactNode> = {
  [GROUPS.recent]: <History size={14} />,
  连接: <Database size={14} />,
  对象: <Table2 size={14} />,
  查询: <TerminalSquare size={14} />,
  仪表板: <LayoutDashboard size={14} />,
  报告: <FileChartColumn size={14} />,
  数据流: <Workflow size={14} />,
  设置项: <Settings size={14} />,
  布局切换: <Layout size={14} />,
  [GROUPS.ai]: <Bot size={14} />,
};

export function CommandPalette() {
  const open = useApp((s) => s.paletteOpen);
  const setOpen = useApp((s) => s.setPaletteOpen);
  const t = useApp((s) => s.t);
  const theme = useApp((s) => s.settings.theme);
  const agentOpen = useApp((s) => s.agentOpen);
  const activeConnectionId = useApp((s) => s.activeConnectionId);
  const activeTabId = useApp((s) => s.activeTabId);
  const connections = useApp((s) => s.connections);
  const openQuery = useApp((s) => s.openQuery);
  const prefillAgent = useApp((s) => s.prefillAgent);

  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [showHint, setShowHint] = useState(false);
  const [recentIds, setRecentIds] = useState<string[]>(() => loadRecent());
  const inputRef = useRef<HTMLInputElement>(null);

  const state: ActionState = useMemo(
    () => ({ activeConnectionId, activeTabId, agentOpen, theme, connections }),
    [activeConnectionId, activeTabId, agentOpen, theme, connections],
  );

  // 全局动作：从注册表投影，标题 / 快捷键 / 不可用原因都来自注册表本身。
  const globalItems = useMemo(
    () =>
      GLOBAL_ACTIONS.map<Item>((a) => {
        const p = toPaletteItem(a, state, t);
        return {
          key: `g-${p.id}`,
          actionId: p.id,
          group: p.group,
          title: p.title,
          subtitle: p.subtitle,
          hint: p.hint,
          reason: p.reason,
          disabled: p.reason !== undefined,
          run: () => runAction(p.id),
        };
      }),
    [state, t],
  );

  // 「最近使用」：最多 5 条，仅在无搜索词时置顶。
  const recentItems = useMemo(
    () =>
      recentIds
        .map((id) => GLOBAL_ACTIONS.find((a) => a.id === id))
        .filter((a): a is GlobalAction => Boolean(a))
        .map<Item>((a) => {
          const p = toPaletteItem(a, state, t);
          return {
            key: `r-${p.id}`,
            actionId: p.id,
            group: GROUPS.recent,
            title: p.title,
            subtitle: p.subtitle,
            hint: p.hint,
            reason: p.reason,
            disabled: p.reason !== undefined,
            run: () => runAction(p.id),
          };
        }),
    [recentIds, state, t],
  );

  const aiItems = useMemo(
    () =>
      COMMANDS.filter((c) => c.id !== 'ask').map<Item>((c) => ({
        key: `ai-${c.id}`,
        group: GROUPS.ai,
        title: `${t(c.title.zh)} /${c.id}`,
        hint: GROUPS.ai,
        disabled: false,
        run: () => prefillAgent(`/${c.id} `),
      })),
    [t, prefillAgent],
  );

  const connItems = useMemo(
    () =>
      connections.map<Item>((conn) => ({
        key: `conn-${conn.id}`,
        group: GROUPS.conn,
        title: conn.name,
        hint: `${conn.engine} · ${conn.environment}`,
        disabled: false,
        run: () => openQuery(conn.id),
      })),
    [connections, openQuery],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [...(recentItems.length ? recentItems : []), ...globalItems, ...aiItems, ...connItems];
    const matchedGlobal = new Set(searchGlobalActions(query, GLOBAL_ACTIONS).map((a) => a.id));
    const inText = (i: Item) => i.title.toLowerCase().includes(q) || (i.hint ?? '').toLowerCase().includes(q);
    return [
      ...globalItems.filter((i) => i.actionId && matchedGlobal.has(i.actionId)),
      ...aiItems.filter(inText),
      ...connItems.filter(inText),
    ];
  }, [query, recentItems, globalItems, aiItems, connItems]);

  // 首次使用 ⌘K：显示 3 秒提示；计时结束后落库，之后不再出现。
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    const focus = setTimeout(() => inputRef.current?.focus(), 20);
    if (isFirstPaletteUse(hasSeenPaletteHint())) {
      setShowHint(true);
      const hide = setTimeout(() => {
        setShowHint(false);
        markPaletteHintSeen();
      }, 3000);
      return () => {
        clearTimeout(focus);
        clearTimeout(hide);
      };
    }
    return () => clearTimeout(focus);
  }, [open]);

  useEffect(() => setActive(0), [query]);

  if (!open) return null;

  const run = (item: Item) => {
    if (item.disabled) return;
    if (item.actionId) setRecentIds(recordRecent(item.actionId));
    setOpen(false);
    item.run();
  };

  let lastGroup = '';
  return (
    <div
      className="overlay"
      style={{ alignItems: 'flex-start', paddingTop: 0, background: 'var(--bg-overlay)' }}
      onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}
    >
      <div className="palette" role="dialog" aria-modal="true" style={{ position: 'relative', top: 0, left: 0, transform: 'none', marginTop: '12vh' }}>
        <div className="row" style={{ borderBottom: '1px solid var(--border-subtle)', paddingRight: 10 }}>
          <Search size={15} style={{ marginLeft: 14, color: 'var(--text-muted)' }} />
          <input
            ref={inputRef}
            className="palette-search"
            value={query}
            placeholder={t('typeCommand')}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActive((i) => Math.min(filtered.length - 1, i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActive((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter') {
                const item = filtered[active];
                if (item) run(item);
              } else if (e.key === 'Escape') {
                setOpen(false);
              }
            }}
          />
          <span className="kbd">ESC</span>
        </div>

        {showHint ? (
          <div
            className="muted"
            style={{ padding: '8px 14px', fontSize: 11.5, borderBottom: '1px solid var(--border-subtle)' }}
            data-testid="palette-cmdk-hint"
          >
            {tr('输入动作或对象名；↑↓ 选择，Enter 执行。')}
          </div>
        ) : null}

        <div className="palette-list">
          {filtered.map((item, index) => {
            const showHeader = item.group !== lastGroup;
            lastGroup = item.group;
            const isDisabled = item.disabled;
            const icon = GROUP_ICON[item.group] ?? <Braces size={14} />;
            return (
              <div key={item.key}>
                {showHeader ? (
                  <div className="palette-group" data-testid="palette-group">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--text-muted)' }}>
                      {icon} {t(item.group)}
                    </span>
                  </div>
                ) : null}
                <button
                  className={`palette-item ${index === active ? 'active' : ''}${isDisabled ? ' disabled' : ''}`}
                  style={isDisabled ? { opacity: 0.55, cursor: 'default' } : undefined}
                  aria-disabled={isDisabled}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => run(item)}
                >
                  <span style={{ color: index === active && !isDisabled ? 'var(--accent)' : 'var(--text-muted)' }}>{icon}</span>
                  <span className="label">
                    {item.title}
                    {item.subtitle ? <span className="muted" style={{ marginLeft: 8, fontSize: 11 }}>{item.subtitle}</span> : null}
                  </span>
                  {item.reason ? (
                    <span className="muted" style={{ fontSize: 11 }} data-testid="palette-unavailable-reason">
                      {item.reason}
                    </span>
                  ) : item.hint ? (
                    <span className="kbd">{item.hint}</span>
                  ) : null}
                </button>
              </div>
            );
          })}
          {!filtered.length ? <div className="muted" style={{ padding: 14, fontSize: 12 }}>{tr('没有匹配的命令')}</div> : null}
        </div>
      </div>
    </div>
  );
}
