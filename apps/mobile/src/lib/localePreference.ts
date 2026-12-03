/**
 * 语言偏好：三选项（跟随系统 / 中文 / English），纯函数便于单测。
 * 系统语言识别优先 Intl（Hermes 三端可用），退化到 Web navigator 与 RN 原生模块。
 */
export type LocalePreference = 'system' | 'zh-CN' | 'en';

const PREFERENCES: LocalePreference[] = ['system', 'zh-CN', 'en'];

/** 持久化值 → 偏好。旧版本可能存过其它语言代码，一律回落到「跟随系统」。 */
export function normalizePreference(stored: unknown): LocalePreference {
  return typeof stored === 'string' && (PREFERENCES as string[]).includes(stored) ? (stored as LocalePreference) : 'system';
}

/** 轻量中/英：系统是中文（任意 zh-*）就用中文，其它一律英文。 */
export function preferredLocale(preference: LocalePreference, systemTag: string | null | undefined): 'zh-CN' | 'en' {
  if (preference === 'zh-CN' || preference === 'en') return preference;
  return typeof systemTag === 'string' && /^zh([-_]|$)/i.test(systemTag.trim()) ? 'zh-CN' : 'en';
}

/** 读取系统语言标签：不依赖新增原生模块，三端都有可用来源。 */
export function systemLocaleTag(): string | null {
  try {
    const tag = Intl.DateTimeFormat().resolvedOptions().locale;
    if (typeof tag === 'string' && tag) return tag;
  } catch {
    /* 老引擎没有 Intl：继续退化 */
  }
  try {
    const nav = (globalThis as { navigator?: { language?: unknown } }).navigator;
    if (typeof nav?.language === 'string' && nav.language) return nav.language;
  } catch {
    /* web 之外没有 navigator */
  }
  return null;
}
