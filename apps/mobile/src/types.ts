import type { AgentAbortCause, AgentCompactionStat, AgentPlanItem, AgentStopReason, ApprovalPreview, Clarification, ClarificationAnswer, ProviderUsage, QueryBatchResult, QuestionSuggestion, Risk, ToolResult } from '@aidb/core';

export type TabKey = 'chat' | 'data' | 'tools' | 'me';

export interface LiveTool {
  callId: string;
  tool: string;
  args: unknown;
  risk: Risk;
  status: 'running' | 'ok' | 'error' | 'awaiting';
  summary?: string;
  result?: ToolResult;
}

/** 与桌面端 store.ts 的 TimelineItem 同一形状：顺序即发生顺序。 */
export type TimelineItem =
  | { kind: 'thinking'; text: string; step?: number }
  | { kind: 'text'; text: string; step?: number }
  | { kind: 'tool'; callId: string }
  | { kind: 'clarify'; clarificationId: string }
  /** 压缩账自带数值（docs/32 C10），不需要另开一张表按下标找回。 */
  | { kind: 'compaction'; stat: AgentCompactionStat };

/** 挂在回合里的口径澄清卡（docs/28 C2）：答案到达前 answer 缺省。 */
export interface LiveClarification {
  id: string;
  clarification: Clarification;
  answer?: ClarificationAnswer;
}

export interface LiveTurn extends ProviderUsage {
  sessionId: string;
  generation: number;
  turnId?: string;
  userText: string;
  userImages?: string[];
  text: string;
  thinking: string;
  tools: LiveTool[];
  timeline: TimelineItem[];
  /** 当前这一步还没交付的正文/思考（step_text / step_thinking 一到就清空并入 timeline）。 */
  stream: string;
  streamThinking: string;
  plan: AgentPlanItem[];
  status: 'streaming' | 'awaiting' | 'done' | 'aborted' | 'error';
  stop?: AgentStopReason;
  abortCause?: AgentAbortCause;
  /** 中止事由：连接停摆不是用户点的停止，不能一律显示「已中止」。 */
  abortReason?: string;
  pendingApprovalIds: string[];
  /** 口径澄清卡：待答的那张同时用 ClarificationSheet 问，答过的留在时间线原位显示口径。 */
  clarifications: LiveClarification[];
  suggestions: QuestionSuggestion[];
  steps: number;
  modelCalls: number;
  contextTokens: number;
  modelDurationMs: number;
  error?: string;
  startedAt: number;
  endedAt?: number;
  memories: Array<{ id: string; title: string; kind: string }>;
}

export interface AgentTurnContext {
  sessionId: string;
  generation: number;
  turnId?: string;
  status: LiveTurn['status'];
}

export interface AgentTurnRef {
  current?: AgentTurnContext;
}

export interface ApprovalState {
  approvalId: string;
  sessionId?: string;
  turnId?: string;
  generation?: number;
  tool: string;
  args: unknown;
  risk: Risk;
  summary: string;
  sql?: string;
  /** 写操作预演（docs/33 G4）：手机上只显示行数/上限与说明，diff 交给桌面端细看。 */
  preview?: ApprovalPreview;
}

export type SqlSet = QueryBatchResult['sets'][number];

export type PickerKind = 'sessions' | 'databases' | 'connections' | 'tables' | null;

export interface MemoryDraft {
  id?: string;
  kind: string;
  title: string;
  content: string;
}

export interface RenameTarget {
  id: string;
  title: string;
}

/** 与 react-native-safe-area-context 的 EdgeInsets 结构兼容，供 sheet props 使用。 */
export interface EdgeInsets {
  top: number;
  bottom: number;
  left: number;
  right: number;
}
