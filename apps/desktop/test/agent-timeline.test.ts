import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentCompactionStat, AgentMessageBlock } from '@aidb/core';
import {
  compactionDetail,
  compactionLabel,
  groupTools,
  turnFromBlocks,
  turnFromLive,
  type LiveTurnLike,
  type TimelineItem,
} from '../src/lib/agentTimeline';

/**
 * 时间线顺序的钉。
 *
 * 用户要读到的形状是他自己说的那句：「思考 - 输出 - sql - 思考 - 输出 - sql ... 结论」。
 * 此前的实现按类型分堆（工具卡在上面折叠、正文整段在下面），顺序只在单一来源里存在，
 * 合起来就丢了。这类 bug 肉眼只在真实数据里看得见，所以顺序必须由测试拿住：
 * 以后任何人调渲染，先得过这几条。
 */

const okResult = { ok: true as const, summary: 'ok', data: {}, meta: { durationMs: 1 } };
const chartResult = { ok: true as const, summary: 'chart', data: { chart: { type: 'bar', data: [] } }, meta: { durationMs: 1 } };

const text = (t: string, step: number): AgentMessageBlock => ({ type: 'text', text: t, step });
const thinking = (t: string, step?: number): AgentMessageBlock => ({ type: 'thinking', text: t, ...(step === undefined ? {} : { step }) });
const call = (callId: string, tool = 'run_sql'): AgentMessageBlock => ({ type: 'tool_call', callId, tool, args: { sql: 'select 1' } });
const result = (callId: string, tool = 'run_sql', res = okResult): AgentMessageBlock => ({ type: 'tool_result', callId, tool, result: res });

const kinds = (view: ReturnType<typeof turnFromBlocks>) => view.entries.map((entry) => entry.kind);

test('落库 blocks：思考/正文/工具按写入顺序交错，不按类型分堆', () => {
  const view = turnFromBlocks([
    thinking('先看清表结构', 1),
    text('我先按 status 分组统计。', 1),
    call('c1'),
    result('c1'),
    thinking('再画个图', 2),
    text('已完成 3 个状态。', 2),
    call('c2', 'generate_chart'),
    result('c2', 'generate_chart'),
    text('结论：pending 占一半。', 3),
  ]);
  assert.deepEqual(kinds(view), [
    'thinking',
    'text',
    'tool',
    'thinking',
    'text',
    'tool',
    'text',
  ]);
  assert.equal(view.stepped, true);
  // 每段文字仍带着它属于第几步，渲染才能把「这句话在哪个工具之前说」对上
  assert.deepEqual(
    view.entries.filter((e) => e.kind === 'text').map((e) => (e.kind === 'text' ? e.step : undefined)),
    [1, 2, 3],
  );
});

test('tool_result 不另占一格：一次调用在时间线上只出现一次', () => {
  const view = turnFromBlocks([text('先看', 1), call('c1'), result('c1')]);
  assert.deepEqual(kinds(view), ['text', 'tool']);
  assert.equal(view.toolCount, 1);
  const tool = view.entries[1];
  assert.equal(tool && tool.kind === 'tool' && tool.call.status, 'ok', '结果回填进调用那一格');
});

test('图表结果留在发生的位置：独立一格，不钻工具卡', () => {
  const view = turnFromBlocks([text('看图', 1), call('c1', 'generate_chart'), result('c1', 'generate_chart', chartResult)]);
  assert.deepEqual(kinds(view), ['text', 'chart'], '图表在时间线上自成一体，渲染才能把它放在正文中间');
  const chartEntry = view.entries[1];
  assert.ok(chartEntry && chartEntry.kind === 'chart' && chartEntry.call.result, '图表那一格带着完整结果');
  assert.equal(view.toolCount, 1, '图表也是一次工具调用，计数不减');
});

test('连续工具被图表打断：图表前后各自折一段，图表自己不折', () => {
  const view = turnFromBlocks([
    text('先查再画', 1),
    call('c1'),
    result('c1'),
    call('c2', 'render_chart'),
    result('c2', 'render_chart', chartResult),
    call('c3'),
    result('c3'),
    text('结论', 2),
  ]);
  const groups = groupTools(view.entries);
  assert.deepEqual(
    groups.map((group) => (group.kind === 'tools' ? `tools:${group.calls.length}` : group.entry.kind)),
    ['text', 'tools:1', 'chart', 'tools:1', 'text'],
    '图表不参与折叠，它两边的工具卡也不能隔着它合成一段',
  );
});

test('半路中止的调用：没有结果也要留在时间线上，并且标成失败', () => {
  const view = turnFromBlocks([text('我来建表', 1), call('c1', 'create_table')]);
  const tool = view.entries.at(-1);
  assert.equal(tool?.kind, 'tool');
  assert.equal(tool && tool.kind === 'tool' && tool.call.status, 'error', '结果永远不会来了，不能一直显示「运行中」');
});

test('旧数据（整回合一条 thinking、正文没有 step）仍走老渲染', () => {
  const view = turnFromBlocks([thinking('整回合的思考合并成一坨'), text('一整段正文', undefined as unknown as number)]);
  // 老那坨思考不进时间线（它不属于任何一步），由 legacyThinking 交给老渲染分支。
  // stepped 仍是 true：正文排得出位置（它就一格），时间线比把正文塞进折叠更贴近原样。
  assert.equal(view.stepped, true);
  assert.equal(view.legacyThinking, '整回合的思考合并成一坨', '老的那坨思考交给 legacy 通道，不混进时间线');
  assert.deepEqual(kinds(view), ['text']);
});

test('旧版反序落库（同一步内正文→思考相邻）纠正回先想后说', () => {
  const view = turnFromBlocks([
    text('一句话思路。', 1),
    thinking('先想清楚', 1),
    call('c1', 'render_chart'),
    result('c1', 'render_chart', chartResult),
    text('总结。', 2),
    thinking('收尾思考', 2),
  ]);
  assert.deepEqual(kinds(view), ['thinking', 'text', 'chart', 'thinking', 'text'], '旧 runtime 先交正文后交思考，落库反序；渲染前纠正回模型真实顺序');
});
test('计划块留在视图上，但不占时间线的一格', () => {
  const items = [{ id: 'p1', text: '读表结构', status: 'done' }];
  const view = turnFromBlocks([{ type: 'plan', items }, text('先看表', 1), call('c1')]);
  assert.deepEqual(view.plan, items);
  assert.deepEqual(kinds(view), ['text', 'tool'], '计划卡渲染在折叠外面，不该跟着步骤滚走');
});

const live = (over: Partial<LiveTurnLike> = {}): LiveTurnLike => ({
  text: '',
  thinking: '',
  tools: [],
  timeline: [] as TimelineItem[],
  stream: '',
  streamThinking: '',
  plan: [],
  ...over,
});

test('live 回合：时间线顺序 = 事件到达顺序，正在生成的接在最后', () => {
  const view = turnFromLive(
    live({
      tools: [
        { callId: 'c1', tool: 'run_sql', args: {}, status: 'ok', result: okResult },
        { callId: 'c2', tool: 'run_sql', args: {}, status: 'running' },
      ],
      timeline: [{ kind: 'thinking', text: '先看表', step: 1 }, { kind: 'text', text: '我按 status 分组', step: 1 }, { kind: 'tool', callId: 'c1' }, { kind: 'tool', callId: 'c2' }],
      streamThinking: '下一步画图',
      stream: '已经拿到 3 行',
    }),
  );
  assert.deepEqual(kinds(view), ['thinking', 'text', 'tool', 'tool', 'thinking', 'text']);
  const tail = view.entries.at(-1);
  assert.equal(tail && tail.kind === 'text' && tail.text, '已经拿到 3 行', '还没到边界的正文挂在末尾，带打字光标');
  assert.equal(view.entries.filter((e) => e.kind === 'tool').at(-1) && view.entries.filter((e) => e.kind === 'tool').at(-1)!.kind, 'tool');
  const running = view.entries.filter((e) => e.kind === 'tool').map((e) => (e.kind === 'tool' ? e.call.status : ''));
  assert.deepEqual(running, ['ok', 'running'], '运行中的工具卡要显示成运行中，不能跟着落库消息一起变成完成');
});

test('时间线引用了不存在的工具调用时跳过它，不渲染空气泡', () => {
  const view = turnFromLive(live({ tools: [], timeline: [{ kind: 'tool', callId: 'gone' }], stream: '还在说' }));
  assert.deepEqual(kinds(view), ['text']);
});

test('live 回合的图表同样留在事件到达的位置', () => {
  const view = turnFromLive(
    live({
      tools: [{ callId: 'c1', tool: 'render_chart', args: {}, status: 'ok', result: chartResult }],
      timeline: [{ kind: 'text', text: '画好了', step: 1 }, { kind: 'tool', callId: 'c1' }],
    }),
  );
  assert.deepEqual(kinds(view), ['text', 'chart']);
});

test('连续工具折成一段，正文与思考各自独立且不参与折叠', () => {
  const view = turnFromBlocks([
    thinking('想一下', 1),
    text('我先查 A', 1),
    call('c1'),
    result('c1'),
    call('c2', 'run_sql'),
    result('c2'),
    text('再查 B', 2),
    call('c3', 'run_sql'),
    result('c3'),
  ]);
  const groups = groupTools(view.entries);
  assert.deepEqual(
    groups.map((group) => (group.kind === 'tools' ? `tools:${group.calls.length}` : group.entry.kind)),
    ['thinking', 'text', 'tools:2', 'text', 'tools:1'],
  );
  // 折叠段的起始位置就是它在时间线上的位置：折起来是「就地收成一段」，不是搬到底下。
  // （tool_result 不占格，所以第二段正文在 index 4、它的工具卡在 index 5。）
  assert.deepEqual(groups.map((g) => (g.kind === 'tools' ? g.start : g.index)), [0, 1, 2, 4, 5]);
});

/**
 * 压缩账的界面读数（docs/32 C10 / C9）。
 *
 * 文案本身按当前语言走 i18n，所以这里断言的是「哪几笔账出现在哪一行」与两种口径的差别，
 * 而不是某一句中文的字面：数字丢了、还原层与中途混成一句、limitedBy 三种原因写成一格，
 * 都是肉眼在界面上看不出来的错。
 */

const stat = (over: Partial<AgentCompactionStat> = {}): AgentCompactionStat => ({
  layer: 'mid',
  droppedMessages: 4,
  groups: 2,
  downgraded: 3,
  freedTokens: 1234,
  keptFrom: 0,
  recovered: true,
  trigger: 160000,
  target: 125000,
  ...over,
});

const compaction = (s: AgentCompactionStat): AgentMessageBlock => ({ type: 'compaction', compaction: s });

test('压缩块自成时间线的一格，位置就是它发生的那一格', () => {
  const view = turnFromBlocks([
    thinking('先查结构', 1),
    text('我先按 status 分组。', 1),
    call('c1'),
    result('c1'),
    compaction(stat()),
    text('再按渠道拆。', 2),
  ]);
  assert.deepEqual(kinds(view), ['thinking', 'text', 'tool', 'compaction', 'text'], '压缩账不能挪到回合末尾，也不能被折进工具段');
  const entry = view.entries.find((item) => item.kind === 'compaction');
  assert.equal((entry as { stat: AgentCompactionStat }).stat.groups, 2, '账目原样带过去，界面不重算');
});

test('live 回合的压缩格同样按事件顺序落位', () => {
  const view = turnFromLive(
    live({
      tools: [{ callId: 'c1', tool: 'run_sql', args: {}, status: 'ok', result: okResult }],
      timeline: [
        { kind: 'text', text: '我先查一下', step: 1 },
        { kind: 'tool', callId: 'c1' },
        { kind: 'compaction', stat: stat({ layer: 'history' }) },
      ],
    }),
  );
  assert.deepEqual(kinds(view), ['text', 'tool', 'compaction']);
});

test('压缩读数分清「折了多少」与「还能不能拿回来」', () => {
  const label = compactionLabel(stat());
  assert.ok(label.includes('2'), '折叠段数要报出来：' + label);
  assert.ok(label.includes('3'), '降级条数要报出来：' + label);
  assert.notEqual(compactionLabel(stat({ recovered: true })), compactionLabel(stat({ recovered: false })), '可按指针取回 / 得重查，是两件事');
  // 只裁正文没删整组时（groups=0、downgraded>0），别报成「什么都没压」。
  const onlyDowngrade = compactionLabel(stat({ groups: 0, downgraded: 5 }));
  assert.ok(onlyDowngrade.includes('5'));
  // 条数窗口少掉的老消息没有组可报，只能按条数说。
  const onlyWindow = compactionLabel(stat({ groups: 0, downgraded: 0, droppedMessages: 7, layer: 'history' }));
  assert.ok(onlyWindow.includes('7'), '只剩条数可报时也要有数字：' + onlyWindow);
  assert.notEqual(compactionLabel(stat({ layer: 'mid' })), compactionLabel(stat({ layer: 'history' })), '还原层与回合中途是两种口径，不能共用一句');
});

test('压缩详情报出两条线与腾出的量，并说明哪一手先起效', () => {
  const lines = compactionDetail(stat({ layer: 'history', keptFrom: 6, limitedBy: 'count-cap' })).split('\n');
  const body = lines.join('\n');
  assert.ok(body.includes((160000).toLocaleString()), '触发线要写出来');
  assert.ok(body.includes((125000).toLocaleString()), '目标线要写出来');
  assert.ok(body.includes((1234).toLocaleString()), '腾出的 tokens 要写出来');
  assert.equal(lines.length, 4, '口径 + 两条线 + 保留起点 + 起效原因');
  assert.ok(lines[2].includes('7'), 'keptFrom=6 说的是「第 7 条起还在」（界面从 1 数起）');
  const reasons = (['count-cap', 'target-tokens', 'all'] as const).map((limitedBy) =>
    compactionDetail(stat({ layer: 'history', limitedBy })).split('\n').at(-1),
  );
  assert.equal(new Set(reasons).size, 3, '三种限制原因要能分开：调阈值没反应时答案在这一行');
  // 中途压缩没有 keptFrom 可说（下标空间不同），那一行不该出现。
  assert.equal(compactionDetail(stat({ layer: 'mid', keptFrom: 6 })).split('\n').length, 2);
});
