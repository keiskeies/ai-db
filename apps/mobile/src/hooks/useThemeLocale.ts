import { useEffect, useState } from 'react';
import { useColorScheme, Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { normalizeLocale } from '@aidb/core';
import { setLocale, type Locale } from '../i18n';
import {
  normalizePreference,
  preferredLocale,
  systemLocaleTag,
  type LocalePreference,
} from '../lib/localePreference';
import { applyTheme } from '../styles';
import type { ThemeResolved } from '../theme';

const LOCALE_KEY = 'aidb.mobile.locale';
const THEME_KEY = 'aidb.mobile.theme';

async function readStored(key: string): Promise<string | null> {
  if (Platform.OS === 'web') {
    try {
      return (globalThis as { localStorage?: Storage }).localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }
  try {
    return await SecureStore.getItemAsync(key);
  } catch {
    return null;
  }
}

async function writeStored(key: string, value: string): Promise<void> {
  if (Platform.OS === 'web') {
    try {
      (globalThis as { localStorage?: Storage }).localStorage?.setItem(key, value);
    } catch {
      /* 隐私模式禁用 Storage：本次会话内仍生效 */
    }
    return;
  }
  try {
    await SecureStore.setItemAsync(key, value);
  } catch {
    /* 安全存储不可用时保持本次会话生效，不阻塞界面 */
  }
}

/**
 * 主题 + 语言偏好。语言默认「跟随系统」，三端持久化（web 用 localStorage，
 * 原生用 SecureStore——之前只写 localStorage，真机上等于每次都重置）。
 */
export function useThemeLocale() {
  const scheme = useColorScheme();
  const [themeMode, setThemeModeState] = useState<'dark' | 'light' | 'system'>('system');
  const [preference, setPreferenceState] = useState<LocalePreference>('system');

  useEffect(() => {
    let alive = true;
    void (async () => {
      const storedTheme = await readStored(THEME_KEY);
      if (alive && (storedTheme === 'dark' || storedTheme === 'light' || storedTheme === 'system')) {
        setThemeModeState(storedTheme);
      }
      const storedLocale = await readStored(LOCALE_KEY);
      if (alive) setPreferenceState(normalizePreference(storedLocale));
    })();
    return () => {
      alive = false;
    };
  }, []);

  const resolvedTheme: ThemeResolved = themeMode === 'system' ? (scheme === 'light' ? 'light' : 'dark') : themeMode;
  applyTheme(resolvedTheme);

  const locale: Locale = normalizeLocale(preferredLocale(preference, systemLocaleTag()));
  setLocale(locale);

  const setThemeMode = (mode: 'dark' | 'light' | 'system') => {
    setThemeModeState(mode);
    void writeStored(THEME_KEY, mode);
  };
  const setLocalePreference = (next: LocalePreference) => {
    setPreferenceState(next);
    void writeStored(LOCALE_KEY, next);
  };

  return {
    themeMode,
    setThemeMode,
    resolvedTheme,
    locale,
    localePreference: preference,
    setLocalePreference,
  };
}
