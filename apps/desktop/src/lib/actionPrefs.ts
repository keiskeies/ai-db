/**
 * docs/28 B5 —— 命令面板的两条界面偏好：最近使用（≤5）与 ⌘K 首次使用提示。
 *
 * 都走 localStorage，但读写都包 try/catch 并在 import 时不触碰存储，
 * 因此 Node 测试可以直接 import 这些纯函数（见 test/actions.test.ts）。
 */

const RECENT_KEY = 'aidb.palette.recent';
const HINT_KEY = 'aidb.palette.cmdkHintShown';
export const MAX_RECENT = 5;

function readArray(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function writeArray(key: string, value: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 隐私模式写不进也不影响功能 */
  }
}

/** 记一次执行：去重、置顶、截断到 MAX_RECENT。纯函数版供测试。 */
export function pushRecent(existing: readonly string[], id: string, limit: number = MAX_RECENT): string[] {
  const next = [id, ...existing.filter((v) => v !== id)];
  return next.slice(0, limit);
}

export function recordRecent(id: string): string[] {
  const next = pushRecent(readArray(RECENT_KEY), id);
  writeArray(RECENT_KEY, next);
  return next;
}

export function loadRecent(): string[] {
  return readArray(RECENT_KEY).slice(0, MAX_RECENT);
}

/** 首次使用 ⌘K 时显示 3 秒提示；纯函数版：已显示过则返回 false。 */
export function isFirstPaletteUse(shown: boolean): boolean {
  return !shown;
}

export function hasSeenPaletteHint(): boolean {
  try {
    return localStorage.getItem(HINT_KEY) === '1';
  } catch {
    return false;
  }
}

export function markPaletteHintSeen(): void {
  try {
    localStorage.setItem(HINT_KEY, '1');
  } catch {
    /* 忽略 */
  }
}
