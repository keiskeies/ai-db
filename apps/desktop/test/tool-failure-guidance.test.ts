import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * 指引文案是中文源文（Chinese-source catalogs）：界面默认英文时 t() 会返回译文，
 * 断言必须先把 locale 钉回 zh-CN，否则测的就不是写下的那句话。
 */
const mem = new Map<string, string>();
globalThis.localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, String(v)),
  removeItem: (k: string) => void mem.delete(k),
} as unknown as Storage;
const i18n = await import('../src/i18n');
i18n.setI18nLocale('zh-CN');
const {
  buildToolEditRerunMessage,
  buildToolRetryMessage,
  buildToolSkipMessage,
  failureKindOf,
  toolFailureGuidance,
} = await import('../src/lib/toolFailureGuidance');

/**
 * C6：失败分类与下一步（docs/28）。
 * 分类错了，用户就会去查网络而问题其实在权限；文案兜底也不能编造原因。
 */

test('错误码映射到五类失败', () => {
  assert.equal(failureKindOf('PERMISSION_DENIED'), 'permission');
  assert.equal(failureKindOf('APPROVAL_DENIED'), 'permission');
  assert.equal(failureKindOf('TIMEOUT'), 'timeout');
  assert.equal(failureKindOf('ABORTED'), 'timeout');
  assert.equal(failureKindOf('NO_CONNECTION'), 'connection');
  assert.equal(failureKindOf('CONNECTION_NOT_FOUND'), 'connection');
  assert.equal(failureKindOf('INVALID_ARGS'), 'arguments');
  assert.equal(failureKindOf('MCP_PATH_DENIED'), 'tool_error');
  assert.equal(failureKindOf(undefined), 'tool_error');
});

test('每类失败给出可执行的下一步，未知错误不编造原因', () => {
  assert.match(toolFailureGuidance({ code: 'APPROVAL_DENIED' }), /权限|审批/);
  assert.match(toolFailureGuidance({ code: 'TIMEOUT' }), /超时/);
  assert.match(toolFailureGuidance({ code: 'CONNECTION_NOT_FOUND' }), /连接/);
  assert.match(toolFailureGuidance({ code: 'INVALID_ARGS' }), /参数/);
  // MCP 目录类错误有专属配置入口，指引必须指向它
  assert.match(toolFailureGuidance({ code: 'MCP_FS_NO_ROOTS' }), /允许目录/);
  // 未知错误：转述为「发给 Agent 或改参数重跑」，不许臆造具体原因
  const generic = toolFailureGuidance({ code: 'WETHING', message: 'no such table' });
  assert.match(generic, /重跑/);
  assert.ok(!generic.includes('no such table'), '不能把报错原文伪装成自己分析出的原因');
  assert.equal(toolFailureGuidance(undefined), '');
});

test('重跑/跳过/改参数三句话都点名工具并要求不循环重试', () => {
  const retry = buildToolRetryMessage('run_sql');
  assert.match(retry, /run_sql/);
  assert.match(retry, /不要反复重试/);
  const skip = buildToolSkipMessage('run_sql');
  assert.match(skip, /跳过/);
  assert.match(skip, /不要重试/);
  const edit = buildToolEditRerunMessage('run_sql', { sql: 'SELECT 1' });
  assert.match(edit, /run_sql/);
  assert.match(edit, /SELECT 1/, '原参数要一起带进输入框');
});
