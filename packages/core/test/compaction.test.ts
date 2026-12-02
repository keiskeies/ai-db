import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MIN_COMPACT_PROGRESS, PROTECTED_TOOLS, compactMessages, downgradeToolContent } from '../src/agent/compaction';
import { mechanicalHandoff, buildHandoffNote, foldedHandoffNote, polishHandoffNote, HANDOFF_NOTE_PREFIX } from '../src/agent/handoff';
import { estimateMessagesTokens, estimateTokens } from '../src/agent/tokens';
import type { ProviderMessage, ToolCall } from '../src/agent/types';

/**
 * 机械压缩层的不变量回归（docs/32 §不变量）。
 *
 * 这一层是摘要失败后的兜底档，所以它必须**自己就正确**：切点落在整组边界、
 * 首末 user 与硬保留往返必然存活、压完不留孤儿 tool。这些形状错误肉眼看不出来，
 * 只在服务商返回 400 或模型答非所问时才炸，因此逐条钉在这里。
 */

const big = (n: number): string => 'x'.repeat(n);

/** 造一段工具往返：assistant(工具调用) + 每条调用一个 tool 结果。 */
function roundTrip(prefix: string, calls: ToolCall[], payloadChars = 2000): ProviderMessage[] {
  const messages: ProviderMessage[] = [
    { role: 'assistant', content: `${prefix} 这一步我做完了`, toolCalls: calls },
  ];
  for (const call of calls) {
    messages.push({
      role: 'tool',
      toolCallId: call.id,
      name: call.name,
      content: JSON.stringify({ ok: true, summary: `${prefix} 查到 42 行`, data: { columns: ['a', 'b'], rows: [[`${prefix}-1`, big(payloadChars)]] } }, null, 2),
    });
  }
  return messages;
}

const call = (id: string, name = 'run_sql', args: Record<string, unknown> = { sql: `select ${id} from orders` }): ToolCall => ({ id, name, args });

/** 孤儿 tool：任何 tool 消息都必须紧跟在声明了这个 callId 的 assistant 之后。 */
function assertNoOrphans(list: ProviderMessage[], where: string): void {
  let hosts = new Set<string>();
  for (const message of list) {
    if (message.role === 'assistant') hosts = new Set((message.toolCalls ?? []).map((c) => c.id));
    else if (message.role === 'tool') {
      assert.ok(message.toolCallId && hosts.has(message.toolCallId), `${where}：第 ${list.indexOf(message)} 条是无宿主的 tool 消息，服务商必 400`);
      hosts.delete(message.toolCallId);
    } else hosts = new Set();
  }
}

/** 切点必须落在整组边界：不允许「留了宿主却没留它某个结果」或反之。 */
function assertGroupBoundaries(list: ProviderMessage[], where: string): void {
  for (let i = 0; i < list.length; i++) {
    const message = list[i];
    if (message.role !== 'assistant' || !message.toolCalls?.length) continue;
    const want = new Set(message.toolCalls.map((c) => c.id));
    let j = i + 1;
    const got = new Set<string>();
    while (j < list.length && list[j].role === 'tool') {
      got.add(String((list[j] as { toolCallId?: string }).toolCallId));
      j++;
    }
    // 结果要么全在（整组保留），要么全不在（整组删除）；半组 = 切点切进了往返中间。
    const all = [...want].every((id) => got.has(id));
    const none = [...want].every((id) => !got.has(id));
    assert.ok(all || none, `${where}：第 ${i} 步的 ${want.size} 个结果只留下 ${got.size} 个，切点切进了往返中间`);
  }
}

/** 一条典型长会话：最初目标 → 若干只读往返 → 计划往返 → 写操作往返 → 当前提问。 */
function longSession(): ProviderMessage[] {
  const out: ProviderMessage[] = [{ role: 'user', content: '按支付时间算 3 月的含税 GMV，并和 2 月比一比' }];
  out.push(...roundTrip('第1步', [call('c1')]));
  out.push(...roundTrip('第2步', [call('c2')]));
  out.push(...roundTrip('计划', [call('p1', 'update_plan', { items: ['定口径', '查 3 月', '对比 2 月'] })], 200));
  out.push(...roundTrip('写备注', [call('w1', 'run_sql', { sql: 'update orders set note = 1 where id = 7' })], 300));
  out.push(...roundTrip('第5步', [call('c5')]));
  out.push(...roundTrip('记忆', [call('m1', 'memory_write', { key: 'caliber', value: '含税 GMV' })], 200));
  out.push({ role: 'user', content: '再按渠道拆一下' });
  return out;
}

test('不变量 2/3：压缩后既没有孤儿 tool，切点也只落在整组边界', () => {
  const messages = longSession();
  // 从「只松到略小于原始大小」一路压到「几乎压光」，扫一整段预算：
  // 只测一档容易恰好落在整组边界上，把中间档的错误放过去。
  const full = estimateMessagesTokens(messages);
  for (let pct = 95; pct >= 2; pct -= 3) {
    const budget = Math.floor((full * pct) / 100);
    const cut = compactMessages(messages, budget);
    if (!cut) continue;
    const where = `预算 ${budget}（${pct}%）`;
    assertNoOrphans(cut.messages, where);
    assertGroupBoundaries(cut.messages, where);
    assert.ok(cut.messages.length <= messages.length, `${where}：压缩不该让消息变多`);
  }
});

test('不变量 2/3：一步多工具调用不会被拆成半组', () => {
  // 一次调用两个工具是最容易切坏的一步：只删到第一条 tool 就正好制造孤儿。
  const messages: ProviderMessage[] = [
    { role: 'user', content: '看看两个月的销售' },
    ...roundTrip('A', [call('a1'), call('a2'), call('a3')]),
    ...roundTrip('B', [call('b1'), call('b2')]),
    ...roundTrip('C', [call('c1')]),
    { role: 'user', content: '给结论' },
  ];
  const full = estimateMessagesTokens(messages);
  for (let pct = 92; pct >= 3; pct -= 5) {
    const cut = compactMessages(messages, Math.floor((full * pct) / 100));
    if (!cut) continue;
    assertNoOrphans(cut.messages, `${pct}%`);
    assertGroupBoundaries(cut.messages, `${pct}%`);
  }
});

test('不变量 4：首末 user、计划往返、写操作往返、memory_write 在任何预算下都活着', () => {
  const messages = longSession();
  const full = estimateMessagesTokens(messages);
  // 写操作的保护是宿主给的（runtime 传 nonReadCalls、gateway 按 classifySql 的 risk 判）：
  // 机械层自己只认 PROTECTED_TOOLS，run_sql 里那句 UPDATE 对它而言只是普通工具名。
  // 这里按宿主同一套口径传进来，验的是「宿主给了保护之后确实保得住」。
  const opts = { protectedCall: (call: ToolCall): boolean => call.id === 'w1' };
  for (let pct = 90; pct >= 1; pct -= 2) {
    const budget = Math.floor((full * pct) / 100);
    const cut = compactMessages(messages, budget, opts);
    const kept = cut ? cut.messages : messages;
    const where = `预算 ${budget}（${pct}%）`;
    const users = kept.filter((m) => m.role === 'user' && !m.content.startsWith(HANDOFF_NOTE_PREFIX));
    assert.equal(users[0]?.content, messages[0].content, `${where}：第一条 user（最初目标）被丢了`);
    assert.equal(users.at(-1)?.content, messages.at(-1)!.content, `${where}：最后一条 user（当前提问）被丢了`);
    const survived = (id: string): boolean =>
      kept.some((m) => m.role === 'assistant' && m.toolCalls?.some((c) => c.id === id));
    assert.ok(survived('p1'), `${where}：update_plan 往返必须存活（计划是后续步骤的依据）`);
    assert.ok(survived('m1'), `${where}：memory_write 往返必须存活`);
    assert.ok(survived('w1'), `${where}：写操作往返必须存活（否则模型会重跑一遍已执行的写）`);
    // 类型已经排除了 system，这里查的是更有意义的一条：压缩只做删除与改写，不新增角色。
    const rolesIn = new Set(messages.map((m) => m.role));
    assert.equal(kept.every((m) => rolesIn.has(m.role)), true, `${where}：压缩不该引入输入里没有的角色`);
  }
});

test('不变量 4 的边界：核心只认硬保留清单，写操作要靠宿主的 protectedCall', () => {
  // 钉住职责边界，免得以后有人以为机械层自己认识写操作：同一个会话、同一个预算，
  // 不给 protectedCall 时那句 UPDATE 是可以被整组删掉的（删掉时它会进交接说明的 WRITES）。
  const messages = longSession();
  const full = estimateMessagesTokens(messages);
  const budget = Math.floor(full * 0.28);
  const unprotected = compactMessages(messages, budget);
  const survived = (list: ProviderMessage[], id: string): boolean =>
    list.some((m) => m.role === 'assistant' && m.toolCalls?.some((c) => c.id === id));
  assert.equal(survived(unprotected!.messages, 'w1'), false, '不给保护时 UPDATE 应当可以被删（说明它确实归宿主判）');
  assert.ok(survived(compactMessages(messages, budget, { protectedCall: (call) => call.id === 'w1' })!.messages, 'w1'), '给了保护就必须留住');
});

test('不变量 4：只有一段往返时删无可删就停手，不抹掉当前提问所在的那一段', () => {
  // 以前这一档会退化成「删掉最老的任意非 user 消息」：唯一一段往返的宿主被删，
  // 它的 tool 结果变孤儿一起丢掉，等于把刚查到的数据与当前提问一起抹了。
  const messages: ProviderMessage[] = [
    { role: 'user', content: '查 3 月 GMV' },
    ...roundTrip('唯一一步', [call('only')]),
    { role: 'user', content: '再按渠道拆' },
  ];
  const cut = compactMessages(messages, 1);
  const kept = cut ? cut.messages : messages;
  const users = kept.filter((m) => m.role === 'user');
  assert.equal(users.length, 2, '两句提问都要在');
  assert.ok(kept.some((m) => m.role === 'assistant' && m.toolCalls?.[0]?.id === 'only'), '唯一一段往返不能被拆掉');
  assertNoOrphans(kept, '只有一段往返');
});

test('不变量 4：极端超预算时保的是当前提问，不是数组末尾那条工具结果', () => {
  // 回合中途数组末尾是 tool 结果。旧实现保 kept.slice(-1)，于是「当前这句提问」
  // 连同它前面的往返一起被丢掉——发出去的请求里根本没有要回答的问题。
  const messages: ProviderMessage[] = [
    { role: 'user', content: '最初的目标是什么' },
    ...roundTrip('中间步', [call('mid')]),
    { role: 'user', content: '当前这句提问必须留下' },
    ...roundTrip('刚跑完的一步', [call('last')]),
  ];
  const cut = compactMessages(messages, 1);
  assert.ok(cut, '极端超预算必须给出结果（宁可难看也要发得出去）');
  const users = cut!.messages.filter((m) => m.role === 'user' && !m.content.startsWith(HANDOFF_NOTE_PREFIX));
  assert.equal(users.at(-1)?.content, '当前这句提问必须留下', '极端分支必须锚住最后一条 user');
  assert.equal(users[0]?.content, '最初的目标是什么', '历史起点也要锚住');
  assertNoOrphans(cut!.messages, '极端分支');
});

test('不变量 6：机械层就留下交接素材，摘要失败时窗口内容与机械版逐字节一致', () => {
  const messages = longSession();
  const budget = Math.floor(estimateMessagesTokens(messages) * 0.35);
  const cut = compactMessages(messages, budget);
  assert.ok(cut, '压到 35% 应当动手');
  assert.ok(cut!.folded.length > 0, '被折掉的原文必须原样交出去，否则摘要无米下锅');
  assert.ok(cut!.note, '整组删过就要插说明');

  // 摘要没参与（modelText 缺席 = provider 离线/失败/超时）与显式走机械兜底，输出必须一致。
  const noteBudget = cut!.note!.budgetTokens;
  const mechanical = buildHandoffNote(cut!.folded, { budgetTokens: noteBudget });
  const forced = buildHandoffNote(cut!.folded, { budgetTokens: noteBudget, modelText: '' });
  assert.equal(mechanical.mechanical, true, '没有模型正文时如实标 mechanical');
  assert.equal(mechanical.text, forced.text, '摘要缺席与机械兜底必须逐字节一致');
  assert.equal(mechanical.text, mechanicalHandoff(cut!.folded), '统一出口与机械兜底同一个实现');

  // 摘要只是增强：给了模型正文也只换正文，窗口里那条说明的位置与前缀不由摘要决定。
  const polished = buildHandoffNote(cut!.folded, { budgetTokens: noteBudget, modelText: 'GOAL\n- 算 3 月含税 GMV' });
  assert.equal(polished.mechanical, false);
  assert.notEqual(polished.text, mechanical.text, '模型正文进来就该改写正文，否则这次调用白花');
});

test('不变量 6：折进窗口的说明带确定性事实，不是「丢了 N 段」这种空播报', () => {
  const messages = longSession();
  // 28% 这一档既会整组删（含那句 UPDATE），剩余空间又够放说明：说明必须把已执行的写
  // 复述出来，否则下一轮模型会重跑一遍。不给 protectedCall 正是要看这个场景——
  // 写操作被删时，说明是它唯一的痕迹。
  const cut = compactMessages(messages, Math.floor(estimateMessagesTokens(messages) * 0.28));
  assert.ok(cut?.note, '这一档应当折出说明');
  const note = cut!.messages[cut!.note!.index].content;
  assert.ok(note.startsWith(HANDOFF_NOTE_PREFIX), '说明要能被界面与后续压缩按前缀认出来');
  assert.ok(/orders/.test(note), '查过的表要写进说明（代码算出来的事实，不靠模型转述）');
  assert.ok(/update orders set note/i.test(note), '已执行的写操作要写进说明，否则下一轮会重跑');
  assert.equal(/\[truncated\][^\n]*\.rows/.test(note), false, '说明不该把结果行抄进来');
});

test('说明自身的开销由预算出：任何预算下插了说明都不会把窗口顶回预算线外', () => {
  // 这条钉的是账目：说明是插进「已经压完」的序列里的，早期实现按剩余空间给额度、
  // 却没算这条消息自己的开销与标题行，于是「压完刚好达标，加一句说明又超线」——
  // 那一档发出去照样被服务商拒，比少说一句严重得多。逐档扫预算才测得到边界。
  const messages = longSession();
  const full = estimateMessagesTokens(messages);
  let notes = 0;
  for (let pct = 60; pct >= 1; pct -= 1) {
    const budget = Math.floor((full * pct) / 100);
    const cut = compactMessages(messages, budget);
    if (!cut?.note) continue;
    notes++;
    const after = estimateMessagesTokens(cut.messages);
    assert.ok(after <= budget, `预算 ${budget}（${pct}%）：插了说明之后占用 ${after} 反而超线`);
    assert.ok(cut.messages[cut.note.index].content.includes('CALIBER'), '说明正文要有代码算出的事实，不能只剩标题');
  }
  assert.ok(notes > 0, '整组删过且有余量时就要写说明，一个都没写等于说明这条路没通');
});

test('摘要润色版与机械版同口径：额度是整条说明的钱，标题也要扣', () => {
  // runtime 拿 `cut.note.budgetTokens` 请宿主润色，替换的是同一条消息，所以两边必须
  // 同口径（整条说明 = 标题 + 正文，正文按「额度 − 标题」裁）。早期 polish 版按整个额度
  // 裁正文再拼标题，润色一次就比机械版贵一句标题钱。
  const lines = Array.from({ length: 40 }, (_, i) => `  - 第 ${i} 条口径与数字，尽量写得长一点好让裁剪有事可做`).join('\n');
  const budget = 200;
  const polished = polishHandoffNote(`CALIBER\n${lines}\nWRITES\n  - update orders set note = 1 where id = 7`, budget);
  assert.ok(polished.startsWith(HANDOFF_NOTE_PREFIX), '前缀与引导句保持机械版那一份（缓存前缀不动）');
  assert.ok(estimateTokens(polished) <= budget, `润色版 ${estimateTokens(polished)} 超出整条说明的额度 ${budget}`);
  assert.ok(polished.includes('update orders set note'), '丢段落时 WRITES 要留到最后（与机械版同一淘汰顺序）');
});

test('C5：回收不足 minimum_progress 时撤回这次改写，保住前缀缓存', () => {
  const messages: ProviderMessage[] = [
    { role: 'user', content: '就一句话的事' },
    ...roundTrip('小结果', [call('tiny')], 24),
    { role: 'user', content: '好' },
  ];
  const before = estimateMessagesTokens(messages);
  // 预算卡在「只超一点点」：压得动，但回收不到一成就发出去不划算。
  const cut = compactMessages(messages, before - 1);
  assert.equal(cut, undefined, `回收不足 ${MIN_COMPACT_PROGRESS * 100}% 时本次不该动手`);
});

test('C5：压完仍超预算时绝不撤回，哪怕回收很少', () => {
  const messages: ProviderMessage[] = [
    { role: 'user', content: big(4000) },
    ...roundTrip('小结果', [call('tiny')], 300),
    { role: 'user', content: '继续' },
  ];
  const before = estimateMessagesTokens(messages);
  // 预算只比原文少 5%：能动的只有那条结果，回收 3% 左右、压完仍超线。
  // 这一档必须如实给出结果——撤回等于明知发不出去还照发原样，白等一次服务商报错。
  const cut = compactMessages(messages, before - Math.ceil(before * 0.05));
  assert.ok(cut, '压不动也要如实给出结果，否则必然被服务商拒');
  assert.ok(cut!.freedTokens < before * MIN_COMPACT_PROGRESS, '这条夹具应当只回收一点点，才测得到「回收不足」这一档');
  assert.ok(estimateMessagesTokens(cut!.messages) > before - Math.ceil(before * 0.05), '压完仍超预算（正是这一档的处境）');
  assertNoOrphans(cut!.messages, '压不动这一档');
});

test('C7：降级留下取回指针时 recovered=true，没指针时如实为 false', () => {
  const messages = longSession();
  const budget = Math.floor(estimateMessagesTokens(messages) * 0.6);
  const withPointer = compactMessages(messages, budget, { pointer: (id) => `fetch_result(${id})` });
  const withoutPointer = compactMessages(messages, budget);
  assert.ok(withPointer && withoutPointer, '同一预算两边都该动手');
  assert.equal(withPointer!.recovered, true, '留下取回指针 = 只是暂时没摊开');
  assert.equal(withoutPointer!.recovered, false, '没有指针就只能重查，不能含糊说「已归档」');
  const downgradedBody = withPointer!.messages.find((m) => m.role === 'tool' && m.content.includes('resultRef'))?.content ?? '';
  assert.ok(/fetch_result\(/.test(downgradedBody), '指针要写进模型可见的降级正文里');
  assert.ok(/select .* from orders/.test(downgradedBody), 'SQL 要留着，否则模型会重查一遍同样的东西');
});

test('fetch_result 自己的结果不留指向自己的指针（取回套取回的死循环）', () => {
  // 事故形状（2026-12-02 回归核查）：降级把指针挂在 fetch_result 这条结果上，等于告诉
  // 模型「再 fetch_result 一次这条」。取回的还是同样半截内容，模型便反复取回同一份。
  const messages: ProviderMessage[] = [
    { role: 'user', content: '把第 3 步那批行拿回来' },
    ...roundTrip('取回', [call('f1', 'fetch_result', { callId: 'c3' })], 4000),
    ...roundTrip('第7步', [call('c7')], 4000),
    { role: 'user', content: '继续' },
  ];
  const cut = compactMessages(messages, 600, { pointer: (id) => `fetch_result，callId=${id}` });
  assert.ok(cut, '这一档应当动手压缩');
  const bodies = cut!.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
  assert.ok(bodies.some((body) => body.includes('"tool":"fetch_result"')), '夹具里要有 fetch_result 降级后的结果正文');
  assert.ok(!bodies.some((body) => body.includes('callId=f1')), 'fetch_result 的结果不能留 callId=f1 这种自指指针');
  // 别的结果照常留指针，别把这个修复做成一刀切。
  assert.ok(bodies.some((body) => body.includes('callId=c7')), '其它被降级的结果仍要留各自取回指针');
});

test('C6/C7：降级只删正文，结论/入参/行数仍在；省不出空间时不改写', () => {
  const wide = JSON.stringify({ ok: true, summary: '查到 42 行', data: { columns: ['a'], rows: [[big(3000)]] } }, null, 2);
  const lighter = downgradeToolContent(wide, call('d1', 'run_sql', { sql: 'select sum(pay_cents) from orders' }), 'fetch_result(d1)');
  assert.ok(lighter);
  assert.ok(lighter!.length < wide.length, '降级要真省出空间');
  assert.ok(lighter!.includes('查到 42 行'), '结论是答案要引用的那一句，必须留');
  assert.ok(lighter!.includes('sum(pay_cents)'));
  assert.ok(!lighter!.includes(big(300)), '正文行数据要删掉');
  const tiny = JSON.stringify({ ok: true, summary: 'ok', data: {} });
  assert.equal(downgradeToolContent(tiny, call('d2')), undefined, '省不出 MIN_DOWNGRADE_SAVING_CHARS 就别改前缀');
});

test('C10：账目自洽——keptFrom 对着入参下标，freed/dropped 与结果一致', () => {
  const messages = longSession();
  const before = estimateMessagesTokens(messages);
  const cut = compactMessages(messages, Math.floor(before * 0.4));
  assert.ok(cut);
  assert.equal(cut!.dropped, messages.length - cut!.messages.length, '少的条数要与报出去的账一致');
  assert.ok(cut!.freedTokens > 0 && cut!.freedTokens < before, '腾出的量是个正数且不超过总占用');
  // 机械层发的是浅拷贝（不能改调用方传进来的数组），所以按内容比而不是按对象身份比。
  assert.deepEqual(messages[cut!.keptFrom], cut!.messages[0], 'keptFrom 必须是这条消息在入参数组里的下标');
  assert.ok(cut!.groups >= 0 && cut!.downgraded >= 0);
  assert.ok(cut!.folded.length >= cut!.groups, '每折一组都要留下原文做摘要素材');
});

test('PROTECTED_TOOLS 是硬保留清单的唯一来源（宿主按它 + 风险判定扩展）', () => {
  assert.ok(PROTECTED_TOOLS.has('update_plan'));
  assert.ok(PROTECTED_TOOLS.has('memory_write'));
  // run_sql 不在清单里：它是靠「风险不是 read」被保护的，两处判定不能糊成一坨。
  assert.equal(PROTECTED_TOOLS.has('run_sql'), false);
});

test('foldedHandoffNote 在无素材时返回空串，让调用方如实按「未压缩」处理', () => {
  assert.equal(foldedHandoffNote([], { budgetTokens: 300 }), '');
});
