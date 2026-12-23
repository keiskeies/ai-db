import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteLiteral, sanitizeDefaultLiteral } from '../src/sql/ident';
import { hasUnsafeSqlSyntax, splitStatements } from '../src/sql/classify';
import { getCapability, type CapabilityField } from '../src/index';

// 审计 F-USERS-1：MySQL 默认把反斜杠当转义符。未转义的反斜杠会吞掉后面的单引号，
// 让 `\'; SELECT 1; -- ` 这类值从字面量里逃出来。
const PAYLOAD = "\\';SELECT 1;-- ";

test('quoteLiteral: MySQL 先转义反斜杠再双写单引号', () => {
  const literal = quoteLiteral(PAYLOAD, 'mysql');
  assert.equal(literal, "'\\\\'';SELECT 1;-- '");
  // 反斜杠被双写后，紧随其后的 '' 才是真正的引号转义。
  assert.equal(literal.slice(1, -1), PAYLOAD.replace(/\\/g, '\\\\').replace(/'/g, "''"));
});

test('quoteLiteral: mysql 方言别名（mariadb）同样转义反斜杠', () => {
  assert.equal(quoteLiteral(PAYLOAD, 'mariadb'), quoteLiteral(PAYLOAD, 'mysql'));
});

test('quoteLiteral: 标准 SQL 方言不把反斜杠当转义符', () => {
  assert.equal(quoteLiteral(PAYLOAD, 'postgresql'), `'${PAYLOAD.replace(/'/g, "''")}'`);
  assert.equal(quoteLiteral(PAYLOAD, 'sqlite'), `'${PAYLOAD.replace(/'/g, "''")}'`);
  assert.equal(quoteLiteral(PAYLOAD, 'oracle'), `'${PAYLOAD.replace(/'/g, "''")}'`);
  assert.ok(quoteLiteral(PAYLOAD, 'postgresql').includes("\\'';"), 'PG 保留单反斜杠');
});

test('quoteLiteral: 省略 engine 时保持历史标准 SQL 行为（向后兼容）', () => {
  assert.equal(quoteLiteral("O'Reilly"), "'O''Reilly'");
  assert.equal(quoteLiteral(PAYLOAD), `'${PAYLOAD.replace(/'/g, "''")}'`);
});

test('quoteLiteral: 常见值往返不变', () => {
  assert.equal(quoteLiteral('plain', 'mysql'), "'plain'");
  assert.equal(quoteLiteral('', 'mysql'), "''");
  assert.equal(quoteLiteral("O'Reilly", 'mysql'), "'O''Reilly'");
  // 已是双写的单引号不会再次被转成四写。
  assert.equal(quoteLiteral("O''Reilly", 'mysql'), "'O''''Reilly'");
});

test('MySQL 注入载荷的引号字面量是单条可解析语句（不逃逸）', () => {
  const sql = `CREATE USER ${quoteLiteral(PAYLOAD, 'mysql')}@'%' IDENTIFIED BY 'pass1234'`;
  assert.equal(hasUnsafeSqlSyntax(sql, 'mysql'), false);
  assert.equal(splitStatements(sql, 'mysql').length, 1);
  // 旧行为（未转义反斜杠）会把后面的语句切出来。
  assert.ok(splitStatements(`SELECT ${quoteLiteral(PAYLOAD, 'postgresql')}`, 'mysql').length !== 1);
});

test('sanitizeDefaultLiteral 把 engine 透传给 quoteLiteral', () => {
  assert.equal(sanitizeDefaultLiteral("a'b", 'mysql'), "'a''b'");
  // sanitizeDefaultLiteral 会先 trim，再交给 quoteLiteral。
  assert.equal(sanitizeDefaultLiteral(PAYLOAD, 'mysql'), quoteLiteral(PAYLOAD.trim(), 'mysql'));
  // 已带引号的默认值原样保留。
  assert.equal(sanitizeDefaultLiteral("'x'", 'mysql'), "'x'");
  assert.equal(sanitizeDefaultLiteral('42', 'mysql'), '42');
  assert.equal(sanitizeDefaultLiteral('CURRENT_TIMESTAMP', 'mysql'), 'CURRENT_TIMESTAMP');
});

test('users 契约：name/host 在 create/drop/grant 时都显示（等值数组）', () => {
  const users = getCapability('users');
  assert.ok(users);
  for (const key of ['name', 'host']) {
    const field: CapabilityField | undefined = users!.fields.find((item) => item.key === key);
    assert.ok(field, `字段 ${key} 存在`);
    assert.deepEqual(field!.showWhen, { field: 'action', equals: ['create', 'drop', 'grant'] });
  }
});
