import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePreference, preferredLocale } from '../src/lib/localePreference';

test('语言偏好：默认与未知值都回落 follow-system', () => {
  assert.equal(normalizePreference(undefined), 'system');
  assert.equal(normalizePreference(null), 'system');
  assert.equal(normalizePreference('ja'), 'system', '旧版 20 语言时代的值回落到跟随系统');
  assert.equal(normalizePreference('zh-CN'), 'zh-CN');
  assert.equal(normalizePreference('en'), 'en');
});

test('跟随系统：中文系统 → 中文，其它 → 英文', () => {
  assert.equal(preferredLocale('system', 'zh-CN'), 'zh-CN');
  assert.equal(preferredLocale('system', 'zh-Hans-CN'), 'zh-CN');
  assert.equal(preferredLocale('system', 'zh_TW'), 'zh-CN');
  assert.equal(preferredLocale('system', 'en-US'), 'en');
  assert.equal(preferredLocale('system', 'fr-FR'), 'en');
  assert.equal(preferredLocale('system', null), 'en');
});

test('显式选择覆盖系统语言', () => {
  assert.equal(preferredLocale('en', 'zh-CN'), 'en');
  assert.equal(preferredLocale('zh-CN', 'en-US'), 'zh-CN');
});
