import test from 'node:test';
import assert from 'node:assert/strict';

import { formatSql } from '../src/lib/sqlFormat';

// docs/36 §5.2 U-2 重写回归：字符串字面量与注释逐字符保留，多字短语不丢词，
// 逗号/点号/运算符/括号按排版定稿断言；e2e 红线（SELECT 1 AS n）一并覆盖。

test('顶层关键字大写换行；多字短语两词齐全且一起大写', () => {
  assert.equal(formatSql('select a from t group by a'), 'SELECT a\nFROM t\nGROUP BY a\n');
  assert.equal(formatSql('select 1 union all select 2'), 'SELECT 1\nUNION ALL\nSELECT 2\n');
});

test('X JOIN 短语两个词一起大写；ON 作为连接条件时保持同行', () => {
  const out = formatSql('select a from a left join b on a.id = b.id');
  assert.ok(out.includes('LEFT JOIN b'), out);
  assert.ok(out.includes('ON a.id=b.id'), out);
});

test('逗号：顶层换行+两格缩进且不重复输出；括号内单空格', () => {
  assert.equal(formatSql('select a,b from t'), 'SELECT a,\n  b\nFROM t\n');
  assert.equal(formatSql('select count(a,b) from t'), 'SELECT COUNT(a, b)\nFROM t\n');
});

test('点号两侧紧连；运算符两侧紧连；e2e 红线 SELECT 1 AS n 保留', () => {
  const out = formatSql('select 1 as n from aidb_tx.tx_ui');
  assert.ok(out.includes('SELECT 1 AS n'), out);
  assert.ok(out.includes('aidb_tx.tx_ui'), out);
  assert.equal(formatSql('select a-b from t where a>=1'), 'SELECT a-b\nFROM t\nWHERE a>=1\n');
});

test('字符串字面量逐字符保留，其中关键字词不被大写化', () => {
  const a = formatSql("select name from t where city = 'shanghai and beijing' limit 10");
  assert.ok(a.includes("'shanghai and beijing'"), a);
  assert.ok(a.includes('LIMIT 10'), a);
  const b = formatSql("select 'count me' from t");
  assert.ok(b.includes("'count me'"), b);
  const c = formatSql("select 'as soon as possible' from t");
  assert.ok(c.includes("'as soon as possible'"), c);
});

test('括号：函数调用括号紧连，关键字后的括号保留空格', () => {
  assert.equal(formatSql('select count(*) from t where id in (1,2)'),
    'SELECT COUNT(*)\nFROM t\nWHERE id IN (1, 2)\n');
});

test('注释原位保留：行注释后 token 另起一行，块注释原样', () => {
  assert.equal(formatSql('select 1 -- hi\nfrom t'), 'SELECT 1 -- hi\nFROM t\n');
  assert.equal(formatSql('select /* keep me */ 1 from t'), 'SELECT /* keep me */ 1\nFROM t\n');
});

test('分号紧连；空白输入返回空串；非空输出末尾补换行', () => {
  assert.equal(formatSql('select 1;'), 'SELECT 1;\n');
  assert.equal(formatSql(''), '');
  assert.equal(formatSql('   \n '), '');
});
