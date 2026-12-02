import { isUnfinishedStop } from '@aidb/core';
import type { AgentCompactionStat, AgentMessageBlock, AgentPlanItem, Clarification, ClarificationAnswer, Risk, ToolResult } from '@aidb/core';
import { translate } from '../../i18n';
import type { LiveClarification, LiveTool, LiveTurn } from '../../types';
import type { ChartShape } from '../chart/model';

export function chartOf(result?: ToolResult): ChartShape | undefined {
  const data = result?.data as Record<string, any> | undefined;
  return (data?.chart as ChartShape | undefined) ?? undefined;
}

/**
 * 一条回合的时间线（思考 / 正文 / 工具 / 图表，按发生顺序）。与桌面端 AgentPanel 的
 * TurnView 同一套结构，理由也一样：正文和工具分两堆渲染会把顺序抹掉，
 * 读的人不知道上面在干什么。
 */
export interface MobileTurnEntry {
  kind: 'thinking' | 'text' | 'tool' | 'chart' | 'clarify' | 'compaction';
  key: string;
  text?: string;
  /** 这一步属于第几步。桌面端用它把同一步的思考/解释/SQL 框进同一段，移动端同一套口径。 */
  step?: number;
  call?: { callId: string; tool: string; args: unknown; risk?: Risk; status: LiveTool['status']; result?: ToolResult; summary?: string };
  /** 口径澄清卡（docs/28 C2）：渲染在它被问出的那一格，答过的带着答案。 */
  clarification?: Clarification;
  clarificationAnswer?: ClarificationAnswer;
  /** 压缩账（docs/32 C10）：折在这一格就地说明压了什么、还能不能取回。 */
  compaction?: AgentCompactionStat;
}

/**
 * 压缩账的一行读数（docs/32 C10）。
 *
 * 与桌面端 apps/desktop/src/lib/agentTimeline.ts 的 compactionLabel 同一套说法：
 * 「压掉了什么」与「还能不能拿回来」是两件事，混成一句「已压缩」等于没报。
 * 两端的文案各自进自己的语料（桌面 t / 移动端 translate 的目录是分开的），改一处要记得改另一处。
 */
export function compactionLabelOf(stat: AgentCompactionStat): string {
  const head = stat.layer === 'history' ? translate('更早的会话已按上下文预算归档') : translate('上下文已压缩');
  const parts: string[] = [];
  if (stat.groups > 0) parts.push(translate('折叠 {0} 段往返', [stat.groups]));
  if (stat.downgraded > 0) parts.push(translate('{0} 条结果只留结论与 SQL', [stat.downgraded]));
  if (!parts.length && stat.droppedMessages > 0) parts.push(translate('少带 {0} 条历史', [stat.droppedMessages]));
  const kept = [head, ...parts].join('：');
  return `${kept}。${stat.recovered ? translate('口径与已执行写操作已保留，数据行可按指针取回。') : translate('口径与已执行写操作已保留，数据行需重新查询。')}`;
}

/** 展开后的账目明细：两手口径与腾出量，与桌面端 compactionDetail 同一套数。 */
export function compactionDetailOf(stat: AgentCompactionStat): string {
  const lines = [
    stat.layer === 'history'
      ? translate('还原历史时压缩：发生在模型开工之前，比第 1 步还早。')
      : translate('回合中途压缩：占用越过触发线后折叠最早的往返。'),
    translate('压缩线 {0} → 目标 {1} tokens，本次腾出 {2} tokens。', [stat.trigger.toLocaleString(), stat.target.toLocaleString(), stat.freedTokens.toLocaleString()]),
  ];
  if (stat.layer === 'history' && stat.keptFrom > 0) {
    lines.push(translate('从第 {0} 条起的历史仍在下发序列里。', [stat.keptFrom + 1]));
  }
  if (stat.limitedBy) {
    lines.push(
      stat.limitedBy === 'count-cap'
        ? translate('条数窗口先起效（按目标预算反推的上界）：调大阈值不会带更多历史，要换更大的窗口档案。')
        : stat.limitedBy === 'target-tokens'
          ? translate('生效的是预算算出来的条数：阈值与窗口档案都会改变它。')
          : translate('历史全量载入，条数没成为限制。'),
    );
  }
  return lines.join('\n');
}

export function mobileTurnFromBlocks(blocks: AgentMessageBlock[]): { entries: MobileTurnEntry[]; plan?: AgentPlanItem[]; toolCount: number; stepped: boolean; legacyThinking?: string } {
  const results = new Map<string, ToolResult>();
  for (const block of blocks) if (block.type === 'tool_result' && block.callId) results.set(block.callId, block.result as ToolResult);
  const entries: MobileTurnEntry[] = [];
  let toolCount = 0;
  blocks.forEach((block, index) => {
    const key = `${block.type}_${index}`;
    if (block.type === 'text' && block.text) {
      entries.push({ kind: 'text', key, text: block.text, step: block.step });
      return;
    }
    if (block.type === 'thinking' && block.text) {
      if (block.step === undefined) return;
      entries.push({ kind: 'thinking', key, text: block.text, step: block.step });
      return;
    }
    if (block.type === 'clarification' && block.clarification) {
      entries.push({ kind: 'clarify', key, clarification: block.clarification as Clarification, ...(block.answer ? { clarificationAnswer: block.answer as ClarificationAnswer } : {}) });
      return;
    }
    if (block.type === 'compaction' && block.compaction) {
      entries.push({ kind: 'compaction', key, compaction: block.compaction as AgentCompactionStat });
      return;
    }
    if (block.type !== 'tool_call' || !block.callId) return;
    toolCount += 1;
    const result = results.get(block.callId);
    entries.push({
      // 图表结果不钻工具卡：它在这一格就地渲染，正文才能和图穿插着读
      kind: chartOf(result) ? 'chart' : 'tool',
      key,
      call: { callId: block.callId, tool: block.tool ?? 'tool', args: block.args, risk: block.risk, status: result ? (result.ok ? 'ok' : 'error') : 'error', result },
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
  return {
    entries,
    toolCount,
    stepped: entries.some((entry) => entry.kind === 'text' || entry.kind === 'thinking' || entry.kind === 'clarify'),
    legacyThinking: blocks.find((block) => block.type === 'thinking' && block.step === undefined)?.text,
  };
}

export function mobileTurnFromLive(live: LiveTurn): { entries: MobileTurnEntry[]; toolCount: number; stepped: boolean } {
  const byId = new Map(live.tools.map((tool) => [tool.callId, tool]));
  const clarifies = new Map((live.clarifications ?? []).map((item) => [item.id, item]));
  const entries: MobileTurnEntry[] = [];
  live.timeline.forEach((item, index) => {
    if (item.kind === 'clarify') {
      const card: LiveClarification | undefined = clarifies.get(item.clarificationId);
      if (!card) return;
      clarifies.delete(item.clarificationId);
      entries.push({ kind: 'clarify', key: `clarify_${card.id}`, clarification: card.clarification, ...(card.answer ? { clarificationAnswer: card.answer } : {}) });
      return;
    }
    if (item.kind === 'tool') {
      const tool = byId.get(item.callId);
      if (!tool) return;
      entries.push({ kind: chartOf(tool.result) ? 'chart' : 'tool', key: `tool_${tool.callId}`, call: { ...tool } });
      return;
    }
    if (item.kind === 'compaction') {
      entries.push({ kind: 'compaction', key: `compaction_${index}`, compaction: item.stat });
      return;
    }
    entries.push({ kind: item.kind, key: `${item.kind}_${index}`, text: item.text, step: item.step });
  });
  // 回合被中止时 clarification_resolved 可能永远不会来：卡片留在回合里而不是凭空消失，
  // 否则用户看到的现象是「问了我一句然后什么都没发生」。
  for (const card of clarifies.values()) {
    entries.push({ kind: 'clarify', key: `clarify_${card.id}`, clarification: card.clarification, ...(card.answer ? { clarificationAnswer: card.answer } : {}) });
  }
  if (live.streamThinking) entries.push({ kind: 'thinking', key: 'thinking_live', text: live.streamThinking });
  if (live.stream) entries.push({ kind: 'text', key: 'text_live', text: live.stream });
  return { entries, toolCount: live.tools.length, stepped: entries.some((entry) => entry.kind === 'text' || entry.kind === 'thinking' || entry.kind === 'clarify') };
}

export function isLiveTurnRunning(live: Pick<LiveTurn, 'status'>): boolean {
  return live.status === 'streaming' || live.status === 'awaiting';
}

/**
 * 已答口径的展示文案：桌面端 ClarifyCard 同一套说法。
 *
 * 来源必须如实：只有用户在卡上勾了「记进术语词典」才写词典，
 * 否则一律「本会话内沿用」。写成「来自术语词典」会让人以为这个口径是团队定的。
 */
export function caliberAnswerOf(clarification: Clarification, answer?: ClarificationAnswer): { label?: string; fromGlossary: boolean } {
  if (answer?.kind === 'free_text') return { label: answer.text, fromGlossary: answer.remember === true };
  if (answer?.kind !== 'choice') return { label: undefined, fromGlossary: false };
  const chosen = clarification.options.find((option) => option.id === answer.optionId);
  return { label: chosen?.label, fromGlossary: answer.remember === true };
}

export function applyAgentEvent(live: LiveTurn, event: any): LiveTurn {
  if (!isLiveTurnRunning(live) && !['usage', 'turn_usage', 'suggestions'].includes(event.type)) return live;
  const next: LiveTurn = {
    ...live,
    tools: live.tools.map((tool) => ({ ...tool })),
    plan: [...live.plan],
    memories: [...live.memories],
    timeline: [...live.timeline],
    pendingApprovalIds: [...live.pendingApprovalIds],
    clarifications: live.clarifications ? live.clarifications.map((item) => ({ ...item })) : [],
    suggestions: [...live.suggestions],
  };
  const committedText = () => next.timeline.filter((item) => item.kind === 'text').map((item) => item.text).join('\n\n');
  switch (event.type) {
    case 'start':
      next.status = 'streaming';
      if (event.turnId) next.turnId = event.turnId;
      break;
    case 'text_delta':
      next.text += event.text;
      next.stream += event.text;
      break;
    case 'text_replace':
      next.stream = event.text;
      next.text = [committedText(), event.text].filter(Boolean).join('\n\n');
      break;
    case 'thinking_delta':
      next.thinking += event.text;
      next.streamThinking += event.text;
      break;
    case 'step_text':
      next.timeline.push({ kind: 'text', text: event.text, step: event.step });
      next.stream = '';
      break;
    case 'step_thinking':
      next.timeline.push({ kind: 'thinking', text: event.text, step: event.step });
      next.streamThinking = '';
      break;
    case 'compacted':
      // 压缩账自成时间线的一格（docs/32 C10）：它报的是窗口账，不是模型在讲答案。
      next.timeline.push({
        kind: 'compaction',
        stat: {
          layer: event.layer,
          droppedMessages: event.droppedMessages,
          groups: event.groups,
          downgraded: event.downgraded,
          freedTokens: event.freedTokens,
          keptFrom: event.keptFrom,
          recovered: event.recovered,
          trigger: event.trigger,
          target: event.target,
          ...(event.limitedBy ? { limitedBy: event.limitedBy } : {}),
        },
      });
      break;
    case 'tool_call':
      next.tools.push({ callId: event.callId, tool: event.tool, args: event.args, risk: event.risk, status: 'running', summary: event.summary });
      next.timeline.push({ kind: 'tool', callId: event.callId });
      break;
    case 'tool_result': {
      const tool = next.tools.find((item) => item.callId === event.callId);
      if (tool) {
        tool.status = event.result.ok ? 'ok' : 'error';
        tool.result = event.result;
      }
      next.status = 'streaming';
      break;
    }
    case 'approval_required':
      next.status = 'awaiting';
      next.tools = next.tools.map((tool) => tool.tool === event.call.tool && tool.status === 'running' ? { ...tool, status: 'awaiting' } : tool);
      if (!next.pendingApprovalIds.includes(event.approvalId)) next.pendingApprovalIds.push(event.approvalId);
      break;
    case 'approval_resolved':
      next.pendingApprovalIds = next.pendingApprovalIds.filter((id) => id !== event.approvalId);
      next.status = next.pendingApprovalIds.length || next.clarifications.some((item) => !item.answer) ? 'awaiting' : 'streaming';
      break;
    // 口径澄清（docs/28 C2）：非工具事件，不往 tools 里塞一条从未执行的调用，
    // 也不进 audit —— 它只是把「这句人话怎么理解」交回给人。
    case 'clarification_required':
      next.status = 'awaiting';
      if (!next.clarifications.some((item) => item.id === event.id)) {
        next.clarifications.push({ id: event.id, clarification: { id: event.id, kind: event.kind, key: event.key, term: event.term, question: event.question, options: event.options, allowFreeText: event.allowFreeText } });
        next.timeline.push({ kind: 'clarify', clarificationId: event.id });
      }
      break;
    case 'clarification_resolved': {
      // 幂等：本地点击已经先把答案写上（见 ClarificationSheet 的乐观落答），
      // 迟到的 SSE 只补同一张卡，不能重复计数或改坏状态。
      next.clarifications = next.clarifications.map((item) => (item.id === event.id ? { ...item, answer: event.answer } : item));
      next.status = next.pendingApprovalIds.length || next.clarifications.some((item) => !item.answer) ? 'awaiting' : 'streaming';
      break;
    }
    case 'plan':
      next.plan = event.items;
      break;
    case 'memory_used':
      next.memories = event.memories;
      break;
    case 'suggestions':
      next.suggestions = event.items;
      break;
    case 'user_images':
      if (Array.isArray(event.images)) next.userImages = [...new Set([...(next.userImages ?? []), ...event.images])];
      break;
    case 'usage':
      next.tokensIn += event.tokensIn;
      next.tokensOut += event.tokensOut;
      next.contextTokens = event.tokensIn;
      next.modelDurationMs += event.durationMs ?? 0;
      if (event.cacheHitTokens !== undefined) next.cacheHitTokens = (next.cacheHitTokens ?? 0) + event.cacheHitTokens;
      if (event.cacheMissTokens !== undefined) next.cacheMissTokens = (next.cacheMissTokens ?? 0) + event.cacheMissTokens;
      break;
    case 'turn_usage':
      next.steps = event.steps;
      next.modelCalls = event.modelCalls;
      next.tokensIn = event.tokensIn;
      next.tokensOut = event.tokensOut;
      next.contextTokens = event.contextTokens;
      next.modelDurationMs = event.modelDurationMs;
      if (event.cacheHitTokens !== undefined) next.cacheHitTokens = event.cacheHitTokens;
      if (event.cacheMissTokens !== undefined) next.cacheMissTokens = event.cacheMissTokens;
      break;
    case 'done':
      next.status = 'done';
      next.stop = event.stop ?? 'end_turn';
      next.endedAt = Date.now();
      next.pendingApprovalIds = [];
      break;
    case 'aborted':
      next.status = 'aborted';
      next.abortCause = event.cause ?? 'user';
      next.abortReason = event.reason;
      next.endedAt = Date.now();
      next.pendingApprovalIds = [];
      break;
    case 'error':
      next.status = 'error';
      next.error = event.message;
      if (event.stop) next.stop = event.stop;
      next.endedAt = Date.now();
      next.pendingApprovalIds = [];
      break;
    default:
      return live;
  }
  return next;
}

export function isUnfinishedLiveTurn(live: LiveTurn): boolean {
  if (live.status === 'aborted') return live.abortCause === 'stalled' || live.abortCause === 'deadline';
  return isUnfinishedStop(live.stop) || (live.status === 'done' && !live.text.trim() && !live.tools.length);
}

export function liveTurnEndLabel(live: LiveTurn): string {
  if (live.status === 'aborted') return live.abortCause === 'stalled' ? '连接中断' : live.abortCause === 'deadline' ? '未完成' : '已中止';
  if (isUnfinishedLiveTurn(live)) return '未完成';
  return live.status === 'error' ? '失败' : '已完成';
}
