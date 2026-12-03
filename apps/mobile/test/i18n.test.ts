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

// docs/33 G4：审批预演的短句来自服务端（中文），移动端逐条翻译后拼接
test('审批预演短句在英文目录里可解析', () => {
  setLocale('en');
  assert.equal(translate('预演：结构变更'), 'Preview: schema change');
  assert.equal(translate('预演：影响约 {0} 行', ['1,203']), 'Preview: about 1,203 rows affected');
  assert.equal(translate('预演：上限约 {0} 行', ['900']), 'Preview: at most about 900 rows');
  assert.equal(translate(' · {0} 处变化', [3]), '· 3 changes');
  assert.equal(translate('谓词未能拆出，数字是整表行数上限'), 'The predicate could not be extracted, so the number is an upper bound for the whole table');
  setLocale('zh-CN');
  assert.equal(translate('预演：结构变更'), '预演：结构变更');
});
