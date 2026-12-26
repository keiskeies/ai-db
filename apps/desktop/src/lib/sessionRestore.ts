// docs/36 §8.1 标签页恢复的纯函数。单独成 lib 有两个原因：
// 1) store.ts 顶层有 localStorage/subscribe 副作用，node 单测无法 import（全仓无先例），
//    纯校验逻辑放这里才测得到；2) 校验规则是安全边界（磁盘数据不可信），值得独立存在。
import type { Tab } from '../store';

/**
 * §8.1 可持久化的标签种类。welcome 不存（重启恒有）；settings 是瞬态浮层
 * （openSettings 每次现造），持久化只会造成「幽灵页签」。
 */
const PERSISTED_TAB_KINDS = new Set(['data', 'query', 'design', 'relations', 'dashboard']);

/**
 * 把持久化的 tabs 按当前存活连接过滤。返回值 null=压根没有可恢复的标签
 * （全新启动或旧版数据），[] 但 skipped>0 = 标签全因连接被删而失效。
 * 逐字段校验而不是信任磁盘：localStorage 可被手改、格式可能来自未来版本，
 * 任何一条不合格就整条丢弃，绝不让坏数据把启动搞崩。
 */
export function sanitizeRestoredTabs(stored: unknown, liveConnectionIds: Set<string>): { tabs: Tab[]; skipped: number } | null {
  if (!Array.isArray(stored)) return null;
  const tabs: Tab[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const raw of stored) {
    if (!raw || typeof raw !== 'object') { skipped += 1; continue; }
    const t = raw as Record<string, unknown>;
    if (typeof t.id !== 'string' || typeof t.title !== 'string' || typeof t.kind !== 'string') { skipped += 1; continue; }
    // welcome/settings 是设计上不持久化的种类：静默丢弃。若计入「失效」，
    // 用户「关闭所有标签」后重启会莫名其妙收到一条失效提示。
    if (t.kind === 'welcome' || t.kind === 'settings') continue;
    if (!PERSISTED_TAB_KINDS.has(t.kind)) { skipped += 1; continue; }
    // 连接没了就整条跳过：恢复一个必然报错的标签比少一个标签伤害大得多。
    if (typeof t.connectionId !== 'string' || !liveConnectionIds.has(t.connectionId)) { skipped += 1; continue; }
    if (t.kind === 'data' && typeof t.table !== 'string') { skipped += 1; continue; }
    if (t.kind === 'query' && typeof t.sql !== 'string') { skipped += 1; continue; }
    if (typeof t.database !== 'string' && t.database !== undefined) { skipped += 1; continue; }
    if (seen.has(t.id)) { skipped += 1; continue; } // 重复 id 会让 activeTabId/关闭语义全乱
    seen.add(t.id);
    const base = { id: t.id, title: t.title, connectionId: t.connectionId, ...(typeof t.database === 'string' ? { database: t.database } : {}) };
    // 判别联合按 kind 逐支构造，TS 才能确认每支的必填字段（table/sql）齐了。
    tabs.push(
      t.kind === 'data' ? { ...base, kind: 'data', table: t.table as string }
        : t.kind === 'query'
          // P1-4：savedSql 是「已保存基线」，只有字符串才带回内存；旧存档没有这个字段就由 boot 用 sql 补齐。
          ? { ...base, kind: 'query', sql: t.sql as string, ...(typeof t.savedSql === 'string' ? { savedSql: t.savedSql } : {}) }
        : t.kind === 'design' ? { ...base, kind: 'design', ...(typeof t.table === 'string' ? { table: t.table as string } : {}) }
        : t.kind === 'relations' ? { ...base, kind: 'relations' }
        : { ...base, kind: 'dashboard' },
    );
  }
  return { tabs, skipped };
}
