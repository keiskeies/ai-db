import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_SETTINGS,
  classifySql,
  compactMessages,
  contextLinesForModel,
  contextLinesOf,
  estimateMessagesTokens,
  fetchResultPointer,
  type AgentMessage,
  type AgentMessageBlock,
  type AppSettings,
  type CompactionCut,
  type ProviderMessage,
} from '@aidb/core';
import { compactProviderHistory, historyLoadWindow, providerHistory, summarizeHandoffNote } from '../src/agentHost';

/**
 * 还原层（宿主侧）的压缩回归（docs/32 C6 C7 C9 C10 + 不变量 2/4）。
 *
 * 机械压缩本体在 core，`compaction.test.ts` 已经逐档扫过；这里只管宿主加的那三件事：
 * 按当前预算复裁落库结果、写操作的风险判定、条数窗口。这三件都在 core 够不着的地方，
 * 出错的表现是「换了个更大的模型却还喊 context 超限」和「模型忘了自己写过哪张表」。
 */

const big = (n: number): string => 'x'.repeat(n);

let seq = 0;
function stored(role: AgentMessage['role'], content: string, blocks: AgentMessageBlock[] = []): AgentMessage {
  seq += 1;
  return { id: `m${seq}`, sessionId: 's1', seq, role, content, blocks, createdAt: '2026-12-02T00:00:00.000Z' };
}

/** 一条落库的往返：assistant 带上它的 tool_call 与 tool_result blocks。 */
function storedRound(prefix: string, calls: { id: string; tool?: string; sql: string; rows?: unknown[][] }[], payloadChars = 4000): AgentMessage {
  const blocks: AgentMessageBlock[] = [];
  for (const call of calls) {
    blocks.push({ type: 'tool_call', callId: call.id, tool: call.tool ?? 'run_sql', args: { sql: call.sql }, risk: classifySql(call.sql).risk });
    blocks.push({
      type: 'tool_result',
      callId: call.id,
      tool: call.tool ?? 'run_sql',
      status: 'ok',
      result: { ok: true, summary: `${prefix} 查到 42 行`, data: { columns: ['a', 'b'], rows: call.rows ?? [[`${prefix}-1`, big(payloadChars)]] } },
    });
  }
  return stored('assistant', `${prefix} 这一步做完了`, blocks);
}

test('C6：还原历史按当前预算复裁落库结果，不留上一回合那种巨块', async () => {
  const messages = [
    stored('user', '按支付时间算 3 月 GMV'),
    storedRound('第1步', [{ id: 'c1', sql: 'select sum(pay_cents) from orders' }]),
  ];
  const raw = await providerHistory(messages, 'missing-dir');
  const tool = raw[2] as { content: string };
  assert.ok(tool.content.includes(big(300)), '不给预算时按界面那份原样回灌');

  const capped = await providerHistory(messages, 'missing-dir', { resultCharBudget: 900 });
  const cut = capped[2] as { content: string };
  assert.ok(cut.content.length < tool.content.length, '复裁要真裁');
  assert.ok(cut.content.includes('查到 42 行'), '裁的是正文行数据，结论留给模型引用');
  const assistant = capped[1] as { toolCalls?: { args: unknown }[] };
  assert.ok(JSON.stringify(assistant.toolCalls?.[0]?.args).includes('sum(pay_cents)'), 'SQL 入参在宿主那一侧留着，否则模型会重查一遍');
  assert.ok(cut.content.includes('truncated'), '裁过的结果要标明是裁过的');
});

test('C7：只有宿主确认能取回时才写取回指针，且指针按 callId 给', async () => {
  const messages = [
    stored('user', '查一下'),
    storedRound('第1步', [{ id: 'c1', sql: 'select note from orders limit 50' }, { id: 'c2', sql: 'select city from users limit 50' }]),
  ];
  const asked: string[] = [];
  const withPointer = await providerHistory(messages, 'missing-dir', {
    resultCharBudget: 900,
    pointer: (callId) => {
      asked.push(callId);
      return fetchResultPointer(callId);
    },
  });
  assert.deepEqual(asked, ['c1', 'c2'], '每条被裁的结果都要单独问过宿主');
  const bodies = withPointer.filter((m) => m.role === 'tool').map((m) => String((m as { content: string }).content));
  assert.ok(bodies[0].includes('callId=c1') && bodies[1].includes('callId=c2'), '指针要指到各自那条结果');

  const without = await providerHistory(messages, 'missing-dir', { resultCharBudget: 900 });
  const plain = without.filter((m) => m.role === 'tool').map((m) => String((m as { content: string }).content));
  assert.ok(!plain[0].includes('fetch_result'), '没下发 fetch_result 时不能教模型去调一个不存在的工具');
  assert.ok(plain[0].includes('LIMIT'), '没指针时退回「带 LIMIT 重查」的指引');
});

/** 一段够长的历史：六只读往返 → 计划往返 → 写操作往返 → 破坏性往返 → memory_write → 当前提问。 */
function longHistory(): AgentMessage[] {
  const steps: AgentMessage[] = [stored('user', '最初目标：按支付时间算 3 月 GMV')];
  for (let i = 1; i <= 6; i++) steps.push(storedRound(`第${i}步`, [{ id: `c${i}`, sql: `select dt, sum(pay_cents) from orders_${i} group by dt` }]));
  steps.push(storedRound('计划', [{ id: 'p1', tool: 'update_plan', sql: '', rows: [[big(200)]] }], 200));
  steps.push(storedRound('写备注', [{ id: 'w1', sql: 'update orders set note = 1 where id = 7' }], 300));
  steps.push(storedRound('删除', [{ id: 'd1', sql: 'delete from tmp_cal where 1 = 1' }], 300));
  steps.push(storedRound('记忆', [{ id: 'm1', tool: 'memory_write', sql: 'x', rows: [[big(200)]] }], 200));
  steps.push(stored('user', '当前提问：再按渠道拆一下'));
  return steps;
}

/** 落库历史 → 下发序列，顺带把压缩那笔账捞出来。 */
async function restored(messages: AgentMessage[]): Promise<ProviderMessage[]> {
  return providerHistory(messages, 'missing-dir');
}

async function restore(history: ProviderMessage[], budget: number): Promise<{ out: ProviderMessage[]; cut?: CompactionCut }> {
  let cut: CompactionCut | undefined;
  const out = compactProviderHistory(history, budget, undefined, (value) => {
    cut = value;
  });
  return { out, cut };
}

test('不变量 4：还原层保住写操作、计划与记忆往返，被裁的是更早的只读结果', async () => {
  const history = await restored(longHistory());
  const full = estimateMessagesTokens(history);
  const { out, cut } = await restore(history, Math.floor(full * 0.1));
  assert.ok(cut && cut.groups > 0, '这一档应当真的删掉整组');
  const joined = JSON.stringify(out);
  assert.ok(joined.includes('update orders set note = 1'), '写操作被裁掉 = 模型下一轮可能重写一遍');
  assert.ok(joined.includes('delete from tmp_cal'), '破坏性语句同上');
  assert.ok(joined.includes('update_plan'), '计划往返必须活着（它是进度条的唯一依据）');
  assert.ok(joined.includes('memory_write'), 'memory_write 同上');
  assert.ok(joined.includes('最初目标'), '首条 user 是最初的目标，最先被 shift() 丢掉的正是它');
  assert.ok(joined.includes('当前提问'), '末条 user 不能动');
  assert.ok(!joined.includes('orders_1'), '被裁的应该是最早那些只读结果');
});

test('不变量 2：还原层不留孤儿 tool，也不留半截 tool_calls', async () => {
  const history = await restored(longHistory());
  const full = estimateMessagesTokens(history);
  for (let pct = 95; pct >= 1; pct -= 4) {
    const out = compactProviderHistory(history, Math.max(1, Math.floor((full * pct) / 100)));
    let hosts = new Set<string>();
    for (const message of out) {
      if (message.role === 'assistant') hosts = new Set((message.toolCalls ?? []).map((c) => c.id));
      else if (message.role === 'tool') {
        assert.ok(message.toolCallId && hosts.has(message.toolCallId), `${pct}%：出现无宿主的 tool 消息，服务商必 400`);
        hosts.delete(message.toolCallId);
      } else hosts = new Set();
      assert.ok(['user', 'assistant', 'tool'].includes(message.role), 'messages 里只能出现这三种角色，system 永远不进 messages');
    }
    // 留了宿主就必须留它全部结果：半截 tool_calls 同样必 400。
    for (let i = 0; i < out.length; i++) {
      const message = out[i];
      if (message.role !== 'assistant' || !message.toolCalls?.length) continue;
      let j = i + 1;
      const got = new Set<string>();
      while (j < out.length && out[j].role === 'tool') {
        got.add(String((out[j] as { toolCallId?: string }).toolCallId));
        j += 1;
      }
      for (const call of message.toolCalls) assert.ok(got.has(call.id), `${pct}%：${call.id} 的宿主活着但结果没了`);
    }
  }
});

test('不变量 4 的还原层补漏：不带 sql 的写工具靠落库 risk 保住，别让模型再导入一遍', async () => {
  // 事故形状（2026-12-02 回归核查）：还原层只按名字 + args.sql 判保护，`import_csv`
  // `upsert_document` `transfer_data` `manage_pipeline` `skill_write` 这类不带 sql 的写工具
  // 一律判「可丢」。它们被整组删掉后，下一回合模型看不见「已经导入过」，照原样再写一遍。
  // tool_call block 落库时带了当时 resolveRisk 算出的 risk，这里把它接回来用。
  const steps: AgentMessage[] = [stored('user', '把这份 CSV 导进去并按渠道拆分')];
  for (let i = 1; i <= 5; i++) steps.push(storedRound(`第${i}步`, [{ id: `r${i}`, sql: `select dt, sum(pay_cents) from orders_${i} group by dt` }]));
  steps.push(stored('assistant', '导入完成', [
    { type: 'tool_call', callId: 'imp1', tool: 'import_csv', args: { sourceId: 'src_7', targetTable: 't_import' }, risk: 'write' },
    { type: 'tool_result', callId: 'imp1', tool: 'import_csv', status: 'ok', result: { ok: true, summary: '导入完成', data: { columns: ['a'], rows: [['已写入 t_import 一万行：' + big(1200)]] } } },
  ]));
  steps.push(stored('user', '再按渠道拆一下'));
  const history = await restored(steps);
  const budget = Math.floor(estimateMessagesTokens(history) * 0.12);

  const unprotected = compactProviderHistory(history, budget);
  const marked = (list: ProviderMessage[]): string => JSON.stringify(list.filter((m) => m.role === 'tool').map((m) => m.content));

  const protectedOut = compactProviderHistory(history, budget, undefined, undefined, new Set(['imp1']));
  const joined = JSON.stringify(protectedOut);
  assert.ok(joined.includes('import_csv'), '标了 write 的写往返必须留在窗口里');
  assert.ok(marked(protectedOut).includes('已写入 t_import'), '写操作那一条结果不能被降级掉——它是「已经导入过」的唯一凭证');
  assert.ok(!marked(unprotected).includes('已写入 t_import'), '不传 writeCallIds 时这一组照样被降级：保护确实来自落库 risk，不是判定本身漏了');
  assert.ok(!joined.includes('orders_1'), '被牺牲的仍应是最早那些只读结果');
});

test('C10：还原层的账交给调用方，且说明不进还原层', async () => {
  const history = await restored(longHistory());
  const budget = Math.floor(estimateMessagesTokens(history) * 0.18);
  let seen: { dropped: number; groups: number } | undefined;
  const out = compactProviderHistory(history, budget, undefined, (cut) => {
    seen = { dropped: cut.dropped, groups: cut.groups };
  });
  assert.ok(seen && seen.groups > 0, '压了这一刀就必须有账');
  assert.equal(seen!.dropped, history.length - out.length, '报出去的条数要和实际条数对得上');
  // 还原层故意不插交接说明（结论与 SQL 都还在降级正文里），机械层同预算下会插：
  // 两边口径不同，这里钉住「还原层不带说明」，免得以后有人当同一个东西改。
  const mechanical = compactMessages(history, budget);
  assert.ok(mechanical?.note, '机械层这一档是会插说明的');
  assert.ok(!out.some((m) => typeof m.content === 'string' && m.content.startsWith('[context handoff]')), '还原层不占预算写「前面已归档」');
});

test('还原层兜底：结果不全的往返退回纯正文，不发出半截 tool_calls', async () => {
  const messages = [
    stored('user', '查两个数'),
    stored('assistant', '查了两个数', [
      { type: 'tool_call', callId: 'a', tool: 'run_sql', args: { sql: 'select 1' }, risk: 'read' },
      { type: 'tool_result', callId: 'a', tool: 'run_sql', status: 'ok', result: { ok: true, summary: '1' } },
      { type: 'tool_result', callId: 'ghost', tool: 'run_sql', status: 'ok', result: { ok: true, summary: 'x' } },
    ]),
    stored('user', '继续'),
  ];
  const history = await providerHistory(messages, 'missing-dir');
  assert.deepEqual(history.map((m) => m.role), ['user', 'assistant', 'tool', 'user'], '无宿主的 tool_result 在还原时就被丢掉');
  const out = compactProviderHistory(history, 1);
  assert.deepEqual(out.map((m) => m.role), ['user', 'assistant', 'tool', 'user'], '预算再狠也留住最近一组往返：丢掉它等于把这一回合刚查到的数全扔了');
  // 手工造一份「宿主 + 缺一个结果」的序列，验 dedupeProviderGroups 的兜底分支。
  const broken: ProviderMessage[] = [
    { role: 'assistant', content: '查了两个数', toolCalls: [{ id: 'a', name: 'run_sql', args: {} }, { id: 'b', name: 'run_sql', args: {} }] },
    { role: 'tool', toolCallId: 'a', name: 'run_sql', content: '1' },
  ];
  const healed = compactProviderHistory(broken, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(healed, [{ role: 'assistant', content: '查了两个数' }], '结果不齐就退回纯正文，正文比半截结构有用');
});

test('C9：条数窗口按目标预算反推，并把真实生效的那一手报出来', () => {
  const few = [stored('user', '一个问题'), stored('assistant', '一个回答')];
  assert.deepEqual(historyLoadWindow(few, 1_000_000), { count: 2, reason: 'all' }, '短会话行为与改造前的硬窗口一致');

  const fat: AgentMessage[] = [];
  for (let i = 0; i < 300; i++) fat.push(stored('assistant', `第 ${i} 步的结论`, [{ type: 'tool_result', callId: `c${i}`, tool: 'run_sql', status: 'ok', result: { ok: true, summary: big(3000) } }]));
  const roomy = historyLoadWindow(fat, 1_000_000_000);
  assert.equal(roomy.reason, 'count-cap', '预算大到够装全部时，先起效的是条数上界');
  assert.equal(roomy.count, 200);

  const tight = historyLoadWindow(fat, 1);
  assert.equal(tight.reason, 'target-tokens');
  assert.equal(tight.count, 24, '预算再小也保住 24 条的下界');

  const mid = historyLoadWindow(fat, 40000);
  assert.equal(mid.reason, 'target-tokens');
  assert.ok(mid.count > tight.count && mid.count <= 200, `窗口该随预算变宽：${mid.count}`);
  assert.ok(mid.count <= fat.length);

  // 阈值调大必须真的让窗口变宽，否则设置页那个百分比是装饰品（C9 的原始症状）。
  assert.ok(historyLoadWindow(fat, 200000).count >= mid.count);
});

test('不变量 5：宿主用的两条线在所有窗口/阈值/实测提示词组合下都不打架', () => {
  for (const window of [32768, 65536, 204800, 1048576]) {
    for (const percent of [10, 30, 70, 90, 100]) {
      for (const promptTokens of [undefined, 0, 8000, 60000, 200000]) {
        const history = contextLinesOf({ contextWindow: window, maxOutputTokens: 32768, percent, promptTokens });
        assert.ok(history.target < history.trigger, `${window} @${percent}% prompt=${promptTokens}：历史线必须严格低于中途触发线，实际 ${history.target}/${history.trigger}`);
        assert.ok(history.trigger - history.target >= 1);
        // 中途压缩用的是总占用口径（contextLinesForModel）：runtime 的比较值含提示词。
        const mid = contextLinesForModel({ contextWindow: window, maxOutputTokens: 32768, percent, promptTokens });
        assert.ok(mid.target < mid.trigger, `${window} @${percent}% prompt=${promptTokens}：总占用口径同样要有滞回`);
        // 关键回归（2026-12-02）：宽提示词下，runtime 拿 target − promptTokens 裁历史，
        // 那个差值必须等于历史口径的目标线——两边口径一致，提示词只扣一次。
        assert.equal(mid.target - mid.promptTokens, history.target, `${window}：runtime 的历史预算必须就是历史口径目标线`);
        assert.equal(mid.trigger - mid.promptTokens, history.trigger);
        // 小窗口/大提示词时两条线可以越过「窗口 − 输出」，这是地板的本意：房间不够时
        // 线只保证「压得动一轮」。真正要守住的是裁完还剩历史，而不是线本身有多大。
        assert.ok(history.target >= 4000, `${window} @${percent}%：历史目标线兜到 MIN_HISTORY_TOKENS，实际 ${history.target}`);
        assert.ok(history.trigger >= 8000, `${window} @${percent}%：历史触发线兜到 MIN_TRIGGER_TOKENS，实际 ${history.trigger}`);
      }
    }
  }
});

test('回归：提示词吃满窗口时，中途压缩的历史预算不再是 1 token', () => {
  // 事故形状（2026-12-02 回归核查）：256K 窗口 + 10 万 token 提示词（宽库 schema + 满工具目录）。
  // 改造前 runtime 把已在 room 里扣过提示词的线再减一次提示词，历史预算算成 1，
  // compactMessages 一刀就把整段历史删光——用户看到的是「聊着聊着全忘了」。
  const o = { contextWindow: 262144, maxOutputTokens: 32768, percent: 70, promptTokens: 100000 };
  const mid = contextLinesForModel(o);
  const historyBudget = Math.max(1, mid.target - mid.promptTokens);
  assert.ok(historyBudget >= 4000, `历史预算至少保住 MIN_HISTORY_TOKENS，实际 ${historyBudget}`);
  // 触发仍判得住，而且不早触发：提示词 10 万 + 历史 9.5 万 = 19.5 万要压（历史口径的
  // 触发线是 90563），提示词 + 历史 15 万则不该压——按历史的 70% 房间算，还剩得下。
  assert.ok(mid.trigger < 100000 + 95000, `触发线 ${mid.trigger} 应低于 19.5 万，让超载仍然可检`);
  assert.ok(mid.trigger > 100000 + 50000, `触发线 ${mid.trigger} 应高于 15 万，否则提示词一到位就白压一刀`);
});

test('不变量 6：摘要拿不到正文时如实返回 undefined，窗口保持机械版', async () => {
  const folded: ProviderMessage[] = [
    { role: 'assistant', content: '先算 3 月', toolCalls: [{ id: 'c1', name: 'run_sql', args: { sql: 'select sum(pay_cents) from orders' } }] },
    { role: 'tool', toolCallId: 'c1', name: 'run_sql', content: JSON.stringify({ ok: true, summary: '3 月 12 万' }) },
  ];
  const offline = DEFAULT_SETTINGS as AppSettings;
  assert.equal(offline.agent.provider, 'local', '夹具要拿离线档：真实服务商不该出现在这一档');
  assert.equal(await summarizeHandoffNote(offline, folded, { budgetTokens: 300 }), undefined, '离线 provider 直接停在第一层');
  const aborted = new AbortController();
  aborted.abort();
  const cloud = { ...offline, agent: { ...offline.agent, provider: 'openai' as const } } as AppSettings;
  assert.equal(await summarizeHandoffNote(cloud, folded, { budgetTokens: 300, signal: aborted.signal }), undefined, '中止即停');
  assert.equal(await summarizeHandoffNote(cloud, [], { budgetTokens: 300 }), undefined, '没素材就不该花钱');
});
