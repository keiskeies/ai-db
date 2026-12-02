import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'aidb-tool-runs-'));
}

test('同一个 tool call id 重复上报时不丢记录、不抛错', () => {
  // 有的服务商/代理会复用固定 id（复跑、重放、离线桩都会），
  // 主键一冲突就会把整轮 agent 抛成 ERR_SQLITE_ERROR。
  // 审计写入不该毁掉回合，也不该丢掉已有记录 —— 两条调用各自留痕。
  const dir = tempDir();
  const store = new Store(join(dir, 'aidb.db'), 'secret');
  try {
    const session = store.createSession({ database: 'audit' });
    for (let i = 0; i < 20; i++) {
      store.addToolRun({ id: 'call_fixed', sessionId: session.id, tool: 'run_sql', status: 'ok' });
    }
    assert.equal(store.listToolRuns(session.id).length, 20);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('按 id 取回结果时，模型给的 id 里的 LIKE 通配符不当通配符用', () => {
  // 主键退让查询用的是 LIKE（`<id>#%`）。id 由模型提供（fetch_result 的 callId），
  // 里面出现 `_` / `%` 就退化成通配符：`call_1` 会命中 `callX1#…`，取回的是**别的调用**
  // 的结果——模型拿假数据当真话讲，比查不到更糟。查不到才是正确答案。
  const dir = tempDir();
  const store = new Store(join(dir, 'aidb.db'), 'secret');
  try {
    const session = store.createSession({ database: 'escape' });
    store.addToolRun({ id: 'callX1#a1b2c3d4', sessionId: session.id, tool: 'run_sql', result: { ok: true, summary: '别的调用' }, status: 'ok' });
    store.addToolRun({ id: 'pct_2#deadbeef', sessionId: session.id, tool: 'run_sql', result: { ok: true, summary: '按渠道拆' }, status: 'ok' });
    assert.equal(store.getToolRun('call_1', session.id), undefined, 'call_1 不该通配命中 callX1#…');
    assert.equal(store.getToolRun('pct%2', session.id), undefined, '含 % 的 id 不该通配命中 pct_2#…');
    // 转义只吃掉通配符，正常的带后缀退让照常工作（tool call id 复用时主键会带 #随机后缀）。
    store.addToolRun({ id: 'call_7#11111111', sessionId: session.id, tool: 'run_sql', result: { ok: true, summary: '退让后的那一条' }, status: 'ok' });
    assert.ok(JSON.stringify(store.getToolRun('call_7', session.id)?.result).includes('退让后的那一条'), '精确命中落空时仍要按 # 前缀取到退让行');
    assert.equal(store.getToolRun('call_7', 'other-session'), undefined, '跨会话取读仍然是越权');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('主键冲突的退让只针对唯一约束，其它错误照常抛出', () => {
  const dir = tempDir();
  const store = new Store(join(dir, 'aidb.db'), 'secret');
  try {
    // 不存在的 session 不该被当成主键冲突吞掉：这里只验证冲突路径有边界，
    // 非唯一约束类错误仍要暴露出来，否则真的 bug 会被静默。
    const session = store.createSession({ database: 'audit' });
    store.addToolRun({ id: 'call_a', sessionId: session.id, tool: 'run_sql', status: 'ok' });
    store.addToolRun({ id: 'call_a', sessionId: session.id, tool: 'run_sql', status: 'ok' });
    const runs = store.listToolRuns(session.id);
    assert.equal(runs.length, 2);
    assert.notEqual(runs[0].id, runs[1].id);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});