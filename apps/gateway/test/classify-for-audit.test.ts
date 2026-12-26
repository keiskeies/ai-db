import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyForAudit } from '../src/routes/shared';

// 回归：审计分级曾不传方言，MySQL 可执行注释里的写子句等方言相关语句会记错风险。
test('classifyForAudit 透传连接方言', () => {
  const executableComment = "SELECT * FROM t /*! INTO OUTFILE '/tmp/x' */";
  assert.equal(classifyForAudit(executableComment, 'mysql'), 'write');
  assert.equal(classifyForAudit(executableComment, 'postgresql'), 'read');
  assert.equal(classifyForAudit('WITH cte AS (SELECT 1) SELECT * INTO t FROM cte', 'sqlite'), 'write');
  assert.equal(classifyForAudit('SELECT 1'), 'read');
});
