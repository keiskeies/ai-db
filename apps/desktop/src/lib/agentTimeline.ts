import type { AgentCompactionStat, AgentMessageBlock, AgentPlanItem, CaliberNote, Clarification, ClarificationAnswer, Risk, ToolResult } from '@aidb/core';
import { t as tr } from '../i18n';

/**
 * 一条回合的渲染形状：按发生顺序排列的条目，图表也在它产生的位置上。
 *
 * 为什么要这个中间层：runtime 的事件流本来就是 思考→说话→工具→思考→说话→工具→结论，
 * 但界面以前按「类型」分堆——工具卡堆在折叠里、正文整段堆在折叠外，两边各自有序、
 * 合起来顺序没了。用户读到的就是「所有文字挤在下面，不知道上面在干什么，执行和解释
 * 都对应不上」。这里把两种来源（live 事件的 timeline / 落库的 blocks）归一成同一个序列，
 * 顺序由数据本身决定，渲染不再自己排。图表同理：它曾被单独抽出、堆在正文末尾，
 * 正文说「如下图」时图却在几屏之外；现在图表结果自成一体（kind: 'chart'），
 * 留在它被画出来的那一格，图文按真实顺序穿插。
 *
 * 单独成模块而不是留在 AgentPanel 里，是因为「顺序」这件事必须能被钉住：
 * 分堆的 bug 只在真实顺序上看得见，藏在组件里就没法测，下次改渲染又会溜回来。
 */

export interface TurnTool {
  callId: string;
  tool: string;
  args: unknown;
  risk?: Risk;
  status: 'running' | 'ok' | 'error' | 'awaiting';
  result?: ToolResult;
  summary?: string;
  live?: boolean;
}

export type TurnEntry =
  | { kind: 'thinking'; key: string; text: string; step?: number }
  | { kind: 'text'; key: string; text: string; step?: number }
  | { kind: 'tool'; key: string; call: TurnTool }
  | { kind: 'chart'; key: string; call: TurnTool }
  /**
   * 口径澄清卡（docs/28 C2）：它渲染在对话流里这一步该在的位置，
   * 而不是弹遮罩——问的是「这句人话怎么理解」，属于对话的一部分，不是系统告警。
   * 答完（answer 有值）卡片留在原地显示选定口径，历史里回看才知道那个数字按什么口径算的。
   */
  | { kind: 'clarify'; key: string; step?: number; clarification: Clarification; answer?: ClarificationAnswer; live?: boolean }
  /**
   * 压缩账（docs/32 C10）：折在这里就地显示一行，而不是混进正文的方括号句子。
   *
   * `layer: 'history'` 的那条来自开工前的还原层——它比模型的第 1 步还早，所以永远排在最前。
   */
  | { kind: 'compaction'; key: string; stat: AgentCompactionStat };

export interface TurnView {
  /** 按发生顺序排列的时间线条目。 */
  entries: TurnEntry[];
  plan?: AgentPlanItem[];
  toolCount: number;
  /** false = 这条消息来自分段块出现之前存的旧数据，走老版渲染。 */
  stepped: boolean;
  /** 旧数据那条整回合合并的 thinking（只在 stepped=false 时用）。 */
  legacyThinking?: string;
}

/**
 * 时间线上已经交付的一格（正在生成、还没到边界的挂在 live.stream，不在这份里）。
 *
 * 定义放在这里而不是 store：store 是生产者、渲染层是消费者，两边都要这个形状，
 * 让它住在数据形状这一侧，渲染层就不必为了一个类型反向依赖 store。
 */
export type TimelineItem =
  | { kind: 'thinking'; text: string; step?: number }
  | { kind: 'text'; text: string; step?: number }
  | { kind: 'tool'; callId: string }
  | { kind: 'clarify'; clarificationId: string }
  /** 压缩账自带数值，不需要另开一张表按下标找回。 */
  | { kind: 'compaction'; stat: AgentCompactionStat };

/** 正在跑的回合里挂着的澄清卡（答案到达前 answer 缺省）。 */
export interface LiveClarification {
  id: string;
  clarification: Clarification;
  answer?: ClarificationAnswer;
}

/** turnFromLive 需要的最小形状（避免为了类型反过来依赖 store）。 */
export interface LiveTurnLike {
  text: string;
  thinking: string;
  tools: Array<{
    callId: string;
    tool: string;
    args: unknown;
    risk?: Risk;
    status: TurnTool['status'];
    result?: ToolResult;
    summary?: string;
  }>;
  timeline: TimelineItem[];
  stream: string;
  streamThinking: string;
  plan: AgentPlanItem[];
  clarifications?: LiveClarification[];
}

export function isChartResult(result?: ToolResult): boolean {
  return Boolean((result?.data as Record<string, any> | undefined)?.chart);
}

/** 落库消息 → 时间线。blocks 数组的写入顺序就是事件顺序（见 gateway agentHost.wrappedEmit）。 */
export function turnFromBlocks(blocks: AgentMessageBlock[]): TurnView {
  const results = new Map<string, ToolResult>();
  for (const block of blocks) if (block.type === 'tool_result' && block.callId) results.set(block.callId, block.result as ToolResult);
  const entries: TurnEntry[] = [];
  let toolCount = 0;
  blocks.forEach((block, index) => {
    const key = `${block.type}_${index}`;
    if (block.type === 'text' && block.text) {
      entries.push({ kind: 'text', key, text: block.text, step: block.step });
      return;
    }
    if (block.type === 'thinking' && block.text) {
      // 不带 step 的是旧数据里整回合合并的那一坨，由 legacyThinking 走老渲染
      if (block.step === undefined) return;
      entries.push({ kind: 'thinking', key, text: block.text, step: block.step });
      return;
    }
    if (block.type === 'clarification' && block.clarification) {
      entries.push({ kind: 'clarify', key, clarification: block.clarification as Clarification, ...(block.answer ? { answer: block.answer as ClarificationAnswer } : {}) });
      return;
    }
    if (block.type === 'compaction' && block.compaction) {
      entries.push({ kind: 'compaction', key, stat: block.compaction as AgentCompactionStat });
      return;
    }
    if (block.type !== 'tool_call' || !block.callId) return;
    toolCount += 1;
    const result = results.get(block.callId);
    entries.push({
      // 图表结果不钻工具卡：它在这一格就地渲染，正文才能和图穿插着读
      kind: isChartResult(result) ? 'chart' : 'tool',
      key,
      call: {
        callId: block.callId,
        tool: block.tool ?? 'tool',
        args: block.args,
        risk: block.risk,
        // 没有对应结果的调用：回合被中止在半路，结果永远不会来了
        status: result ? (result.ok ? 'ok' : 'error') : 'error',
        result,
      },
    });
  });
  // 旧数据在步边界先正文后思考（旧 runtime 交付反序）；同步内正文→思考相邻是它的签名，纠正回先想后说。
  for (let i = 0; i + 1 < entries.length; i++) {
    const a = entries[i];
    const b = entries[i + 1];
    if (a.kind === 'text' && b.kind === 'thinking' && a.step !== undefined && a.step === b.step) {
      entries[i] = b;
      entries[i + 1] = a;
    }
  }
  const stepped = entries.some((entry) => entry.kind === 'text' || entry.kind === 'thinking' || entry.kind === 'clarify');
  const plan = [...blocks].reverse().find((block) => block.type === 'plan')?.items;
  return {
    entries,
    ...(plan ? { plan } : {}),
    toolCount,
    stepped,
    legacyThinking: blocks.find((block) => block.type === 'thinking' && block.step === undefined)?.text,
  };
}

/** 正在跑的回合 → 时间线。正在生成、还没到步骤边界的部分接在最后。 */
export function turnFromLive(live: LiveTurnLike): TurnView {
  const byId = new Map(live.tools.map((tool) => [tool.callId, tool]));
  const clarifies = new Map((live.clarifications ?? []).map((item) => [item.id, item]));
  const entries: TurnEntry[] = [];
  live.timeline.forEach((item, index) => {
    if (item.kind === 'clarify') {
      const pending = clarifies.get(item.clarificationId);
      if (!pending) return;
      clarifies.delete(item.clarificationId);
      entries.push({ kind: 'clarify', key: `clarify_${item.clarificationId}`, clarification: pending.clarification, ...(pending.answer ? { answer: pending.answer } : {}), live: true });
      return;
    }
    if (item.kind === 'tool') {
      const tool = byId.get(item.callId);
      if (!tool) return;
      entries.push({
        kind: isChartResult(tool.result) ? 'chart' : 'tool',
        key: `tool_${item.callId}`,
        call: { callId: tool.callId, tool: tool.tool, args: tool.args, risk: tool.risk, status: tool.status, result: tool.result, summary: tool.summary, live: true },
      });
      return;
    }
    if (item.kind === 'compaction') {
      entries.push({ kind: 'compaction', key: `compaction_${index}`, stat: item.stat });
      return;
    }
    // 计划不进时间线：计划卡单独渲染在时间线外面（它要一直看得见，不该跟着步骤滚走）
    entries.push({ kind: item.kind, key: `${item.kind}_${index}`, text: item.text, step: item.step });
  });
  // 回合被中止时 clarification_resolved 可能永远不会来：卡片留在回合里而不是凭空消失，
  // 否则用户看到的现象是「问了我一句然后什么都没发生」。
  for (const pending of clarifies.values()) {
    entries.push({ kind: 'clarify', key: `clarify_${pending.id}`, clarification: pending.clarification, ...(pending.answer ? { answer: pending.answer } : {}), live: true });
  }
  if (live.streamThinking) entries.push({ kind: 'thinking', key: 'thinking_live', text: live.streamThinking });
  if (live.stream) entries.push({ kind: 'text', key: 'text_live', text: live.stream });
  // 澄清卡也算「有分段」：模型一句话没说就直接要工具时，只有卡片是可点的这一格。
  // 若这里不算它，回合会退回旧版外壳——卡片被挪到「执行过程」之后渲染，且拿不到
  // onAnswer，用户看到一张点不动的卡而回合一直停在「等你选」。与 turnFromBlocks 同一条规则。
  const stepped = entries.some((entry) => entry.kind === 'text' || entry.kind === 'thinking' || entry.kind === 'clarify');
  return {
    entries,
    ...(live.plan.length ? { plan: live.plan } : {}),
    toolCount: live.tools.length,
    stepped,
    ...(live.thinking ? { legacyThinking: live.thinking } : {}),
  };
}

/** 时间线里连续的工具条目，折成一段执行过程。 */
export type TurnGroup =
  | { kind: 'entry'; entry: Exclude<TurnEntry, { kind: 'tool' }>; index: number }
  | { kind: 'tools'; start: number; calls: TurnTool[] };

/**
 * 分组只决定「谁可以被折起来」，不改变顺序：
 * 连续的工具卡合成一段可折叠的执行过程，正文、思考与图表各自独立、**不折**——
 * 被藏起来的该是 SQL 与结果表格那类细节，不是模型的解释（「偷偷摸摸就干完了」）。
 */
export function groupTools(entries: TurnEntry[]): TurnGroup[] {
  const groups: TurnGroup[] = [];
  entries.forEach((entry, index) => {
    if (entry.kind === 'tool') {
      const tail = groups.at(-1);
      if (tail && tail.kind === 'tools') {
        tail.calls.push(entry.call);
        return;
      }
      groups.push({ kind: 'tools', start: index, calls: [entry.call] });
      return;
    }
    groups.push({ kind: 'entry', entry, index });
  });
  return groups;
}

/**
 * 压缩账的界面读数（docs/32 C10 / C9）。
 *
 * 文案与详情都放这里而不是写在组件里，有两件事要钉住：
 * 时间线上那一行与输入框上方圆环的悬浮提示必须说同一套数——两边各写一遍迟早对不上；
 * 而且「压掉了什么」与「还能不能拿回来」是两件事，混成一句「已压缩」等于没报。
 */

/** 一行摘要：折了多少、保留了什么。 */
export function compactionLabel(stat: AgentCompactionStat): string {
  const head = stat.layer === 'history' ? tr("更早的会话已按上下文预算归档") : tr("上下文已压缩");
  const parts: string[] = [];
  if (stat.groups > 0) parts.push(tr("折叠 {0} 段往返", [stat.groups]));
  if (stat.downgraded > 0) parts.push(tr("{0} 条结果只留结论与 SQL", [stat.downgraded]));
  if (!parts.length && stat.droppedMessages > 0) parts.push(tr("少带 {0} 条历史", [stat.droppedMessages]));
  const kept = [head, ...parts].join('：');
  return `${kept}。${stat.recovered ? tr("口径与已执行写操作已保留，数据行可按指针取回。") : tr("口径与已执行写操作已保留，数据行需重新查询。")}`;
}

/** 悬浮详情：两笔账的口径、哪一手先起效（C9），以及腾出了多少。 */
export function compactionDetail(stat: AgentCompactionStat): string {
  const lines = [
    stat.layer === 'history'
      ? tr("还原历史时压缩：发生在模型开工之前，比第 1 步还早。")
      : tr("回合中途压缩：占用越过触发线后折叠最早的往返。"),
    tr("压缩线 {0} → 目标 {1} tokens，本次腾出 {2} tokens。", [stat.trigger.toLocaleString(), stat.target.toLocaleString(), stat.freedTokens.toLocaleString()]),
  ];
  if (stat.layer === 'history' && stat.keptFrom > 0) {
    lines.push(tr("从第 {0} 条起的历史仍在下发序列里。", [stat.keptFrom + 1]));
  }
  if (stat.limitedBy) {
    lines.push(
      stat.limitedBy === 'count-cap'
        ? tr("条数窗口先起效（按目标预算反推的上界）：调大阈值不会带更多历史，要换更大的窗口档案。")
        : stat.limitedBy === 'target-tokens'
          ? tr("生效的是预算算出来的条数：阈值与窗口档案都会改变它。")
          : tr("历史全量载入，条数没成为限制。"),
    );
  }
  return lines.join('\n');
}

