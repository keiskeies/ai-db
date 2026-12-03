import test from 'node:test';
import assert from 'node:assert/strict';
import { setLocale, translate } from '../src/i18n';

test('中英文切换：中文直接返回源文案，英文走目录', () => {
  setLocale('zh-CN');
  assert.equal(translate('设置'), '设置');
  setLocale('en');
  assert.equal(translate('设置'), 'Settings');
  assert.equal(translate('重新扫码配对'), 'Re-scan to pair');
  // 变量插值
  assert.equal(translate('（当前：{0}）', ['English']), ' (current: English)');
  // 目录里没有的文案回落到源文案，不抛错
  assert.equal(translate('不存在的文案'), '不存在的文案');
  setLocale('zh-CN');
});
