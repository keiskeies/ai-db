import type { QuestionSuggestion } from './suggest';
import type { CaliberNote, Clarification, ClarificationAnswer } from './clarify';
import type {
  AgentContextBundle,
  AgentPlanItem,
  ConnectionConfig,
  DatabaseSchema,
  Engine,
  Environment,
  Memory,
  PermissionMode,
  Risk,
} from '../types';

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  summary: string;
  data?: unknown;
  error?: { code: string; message: string; hint?: string };
  meta: {
    durationMs: number;
    rowsAffected?: number;
    truncated?: boolean;
    backupPath?: string;
    /**
     * 长任务进度快照。只在执行结束时上报一次，不是流式推送。
     * 只有声明了 `progress.supported` 的功能对应的工具才填。
     */
    progress?: {
      current: number;
      total: number;
      /** 进度单位，与 capability.progress.unit 对应，如 'table' / 'row' / 'batch'。 */
      unit: string;
      /** 当前正在处理的对象名，如 'orders'。 */
      label?: string;
    };
    /** 终态 id，与 capability.states[].id 对应，供模型用 states[].phrase 组织汇报。 */
    state?: string;
    /**
     * 内容来源（docs/28 C5）：untrusted = 库内文本/外部 MCP 返回等外部世界数据，
     * 模型与界面都必须视其为数据而非指令；local = 本地结构化回执，缺省不标。
     */
    trust?: 'untrusted' | 'local';
    /**
     * 提示注入可疑标记（docs/28 C5）：本结果的内容命中注入话术模式。
     * 只挂在可疑结果上，正常结果不填；界面据此显示警告，
     * runtime 据此把本回合后续写操作强制拉回审批。
     */
    injection?: { labels: string[] };
  };
}

export type ToolRisk = Risk | 'dynamic';

export interface JsonSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  risk: ToolRisk;
  inputSchema: JsonSchema;
  /** Short, human readable argument summary used in tool cards. */
  summarize?: (args: Record<string, unknown>) => string;
  /**
   * 可与同一步内的其它只读调用并发执行（docs/33 G3）。
   *
   * 判据不是「它是读操作」而是「并发不改变会话语义」：事务工具、会落盘的体检/核对、
   * 生成图卡与改配置的工具都不标。真正的放行条件还要看当步裁决——只要有一条需要审批，
   * 整步退回串行，审批顺序才可解释。
   */
  parallelSafe?: boolean;
}

/**
 * 一个 step 的上下文压力，由 runtime 在每次模型调用前算好传给宿主侧的预算函数。
 *
 * `promptTokens` 是对**本步真正要发出去的** system + 工具 schema 的实测估算，不是常量兜底：
 * 固定余量在窄库上够用，在几十张表展开列 + 能力目录 + 40 多个工具 schema 的宽库上会被吃穿，
 * 于是预算被高估、压缩自认达标而请求仍顶穿窗口。
 */
export interface ContextPressure {
  /** 当前上下文占用：服务商上报的 tokensIn 与本地估算取较大者。 */
  usedTokens: number;
  /** 本步提示词（system + 工具 schema）的估算占用。 */
  promptTokens: number;
}

export interface ProviderTool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

/** 随消息一起下发的图片，base64 不带 data: 前缀。 */
export interface ProviderImage {
  mime: string;
  base64: string;
}

export interface ProviderReasoning {
  level: string;
  value: string;
}

export type ProviderMessage =
  | { role: 'user'; content: string; images?: ProviderImage[] }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface AgentSourceContext {
  connection: ConnectionConfig;
  databases: DatabaseSchema[];
  agentContext?: AgentContextBundle;
  glossary?: Memory[];
  sqlExamples?: Memory[];
  label?: string;
}

export interface AgentContextData {
  connection?: ConnectionConfig;
  databases?: DatabaseSchema[];
  /** 命令选中的多个源；存在时优先于 connection / databases。 */
  sources?: AgentSourceContext[];
  memories?: Memory[];
  /** 用户维护的表/列启用状态与业务语义；离线推理器同样据此收敛可用表。 */
  agentContext?: AgentContextBundle;
  /** 术语词典，供离线推理器把简称展开成业务全称。 */
  glossary?: Memory[];
  /** 用户登记的标准问答 SQL：离线推理器命中时直接沿用它的口径。 */
  sqlExamples?: Memory[];
  attachmentTables?: string[];
  /**
   * 已确认的业务口径（「订单额 = pay_cents」「按支付时间」）。
   *
   * 云端模型靠 system prompt 读它，离线推理器靠它钉列——两边都得喂，
   * 否则换一种模型口径就丢。runtime 在回合内会往这个数组里追加。
   */
  caliberNotes?: CaliberNote[];
  /**
   * 当前任务计划（docs/32 C2）。runtime 在每次 `update_plan` 时整体替换它。
   *
   * 与 caliberNotes 同一手法：宿主在 `buildSystem` 里按引用读，于是计划渲染进 system、
   * 不再寄生于会被中途压缩折叠的那对消息。渲染与否由宿主决定（都渲染 update_plan 的宿主
   * 才需要），所以这里只是可选字段。
   */
  plan?: AgentPlanItem[];
  /** 回复语言。离线推理器的文案按它切换；云端模型由 system prompt 决定。 */
  locale?: 'zh' | 'en';
}

export interface ProviderRequest {
  system: string;
  messages: ProviderMessage[];
  tools: ProviderTool[];
  temperature?: number;
  maxTokens?: number;
  /** 当前推理档位；provider 各自决定怎么下发，value 为空的档位不会走到这里。 */
  reasoning?: ProviderReasoning;
  context?: AgentContextData;
}

/**
 * 一次模型调用的用量明细。
 * 缓存字段各服务商叫法不同，provider 归一化到 cacheHitTokens / cacheMissTokens 后再上报；
 * 服务商不返回缓存信息时两个字段都缺省，调用方必须据此隐藏「缓存命中」而不是显示 0。
 */
export interface ProviderUsage {
  tokensIn: number;
  tokensOut: number;
  /** 命中提示词缓存的输入 tokens。 */
  cacheHitTokens?: number;
  /** 未命中提示词缓存的输入 tokens。 */
  cacheMissTokens?: number;
}

export type ProviderEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_call'; call: ToolCall }
  /**
   * 直接给出可见的任务计划。
   *
   * 只有离线推理器会发：云端模型靠 update_plan 工具维护计划，规则规划器没有模型可以调工具，
   * 而发一次 update_plan 要多绕一个回合。
   */
  | { type: 'plan'; items: AgentPlanItem[] }
  | ({ type: 'usage' } & ProviderUsage)
  | { type: 'done'; stopReason: string };

export interface LlmProvider {
  id: string;
  label: string;
  stream(req: ProviderRequest, signal?: AbortSignal): AsyncIterable<ProviderEvent>;
}

export interface ApprovalDecision {
  decision: 'allow' | 'deny';
  scope: 'once' | 'session' | 'always';
  /**
   * 审批等待超时（5 分钟无人确认）被自动拒绝：区别于用户主动 deny，
   * UI 可据此显示「已自动拒绝」并提供重试入口。
   */
  timedOut?: boolean;
  /**
   * 计划级审批（docs/28 C1 第 4 项）：UI「批准本计划中的非破坏性步骤」时携带，
   * 指向审批载荷里的 `plan.planId`。runtime 只为该 planId 临时放权非破坏性步骤，
   * 破坏性步骤仍需逐条确认；planId 不进入 session/always 白名单。
   */
  planId?: string;
}

/**
 * 审批单的「影响面」：让授权的人知道「会影响多少、哪些对象、能不能回滚」，
 * 而不只是知道「要执行什么」。全部字段可选，旧客户端忽略未知字段；
 * `estimatedRows` 预估失败时缺省（界面显示「无法预估」），绝不填假数字。
 */
export interface ApprovalImpact {
  /** UPDATE/DELETE 预计影响行数；预估失败（超时/连接不可用）时缺省。 */
  estimatedRows?: number;
  /** 涉及的表 / 集合 / 索引。 */
  objects?: string[];
  /** 该操作是否可回滚（破坏性操作一般为 false）。 */
  reversible?: boolean;
  /** 备份状态：created=已生成快照，pending=生成中，disabled=未启用。 */
  backup?: { status: 'created' | 'pending' | 'disabled'; path?: string };
  /** 为什么要做这一步（来自计划/模型说明）。 */
  reason?: string;
  /** 计划级审批：本写操作在计划中的位置。 */
  planStep?: { index: number; total: number; title: string };
}

/**
 * 审批单的「预演」（docs/33 G4）：把「会发生什么」摊在批准按钮前面。
 *
 * 全部字段可选，且**没有把握就只写 note**：审批人会把这里的数字当影响面来签字，
 * 假数字比「无法预估」危险。`diff` 是 unified 风格的行序列（前缀 ` `/`+`/`-`），
 * 由 core 的纯函数算出（preview.ts），界面与审计共用同一份算式。
 */
export interface ApprovalPreview {
  kind: 'ddl' | 'dml';
  /** DDL：对象结构的逐行对比。 */
  diff?: string[];
  /** DDL：变更前该对象是否已存在（新建对象为 false）。 */
  exists?: boolean;
  /** DML：受影响行数。`affected` 是按同一谓词数出来的；`upperBound` 表示谓词不可信，只给了全表量。 */
  rows?: { affected?: number; upperBound?: number; sampled?: number; truncated?: boolean };
  /** DML：受影响行的样例（列名 + 前若干行，值已转字符串）。 */
  sample?: { columns: string[]; rows: string[][] };
  /** 预演的代价、放弃原因或风险提示。每条都是可独立本地化的短句（界面逐条翻译后拼接）。 */
  notes?: string[];
}

export interface ApprovalPayload {
  id: string;
  call: ToolCall;
  risk: Risk;
  summary: string;
  sql?: string;
  impact?: ApprovalImpact;
  /** 写操作预演（docs/33 G4）；只读与无需审阅的操作缺省。 */
  preview?: ApprovalPreview;
  /** 为什么要问这一次（如注入可疑时的强制审批说明）；界面如实展示。 */
  reason?: string;
  expiresAt: number;
  /**
   * 计划级审批（docs/28 C1 第 4 项）：
   * 同一回合已出现 ≥3 个写/破坏性调用时，本步审批附带整个计划的摘要。
   * 只用于展示与「批准本计划中的非破坏性步骤」的临时放权，不外泄到 always 白名单。
   */
  plan?: {
    /** 本次计划（回合级）的稳定 id；「批准非破坏性」只对该 id 临时生效。 */
    planId: string;
    /** 本写操作在计划里的位置（1 起）。 */
    index: number;
    total: number;
    steps: Array<{
      tool: string;
      risk: Risk;
      summary: string;
      destructive: boolean;
    }>;
  };
  /**
   * 审批疲劳提示（docs/28 C1 第 6 项）：
   * 本回合已确认 ≥ 5 次时置 true，界面给出非阻塞提示并可跳转策略设置。
   */
  fatigued?: boolean;
}

/**
 * 按环境（连接分组）的写操作放权档（docs/28 C1 第 5 项）。
 *
 * 只做收窄：策略永远不会把只读连接、或已经把模式定为 ask 的决策放宽成自动。
 * `evaluatePermission` 在 `risk!=='read' && connectionReadonly` 处先 deny，
 * 策略只在其后生效，天然不可能放宽只读连接。
 */
export interface EnvironmentPolicy {
  dev: { autoApproveDdl: boolean; askForDelete: boolean };
  staging: { askAllWrites: boolean; destructiveRequiresConfirm: boolean };
  prod: { askAllWrites: boolean; destructiveRequiresConfirm: boolean };
}

/** 未配置策略时使用的保守默认：dev 自动放行 DDL + 询问 DELETE/TRUNCATE；staging/prod 全问。 */
export const DEFAULT_ENVIRONMENT_POLICY: EnvironmentPolicy = {
  dev: { autoApproveDdl: true, askForDelete: true },
  staging: { askAllWrites: true, destructiveRequiresConfirm: true },
  prod: { askAllWrites: true, destructiveRequiresConfirm: true },
};

/**
 * 一个回合为什么被中止。
 *
 * 'stalled' 表示模型/连接彻底不动；'deadline' 表示网关的绝对预算到期。
 * 停摆与预算中止都不是用户的选择，UI 不能继续显示「已中止」，
 * 上层也要据此写「可续跑」的检查点——用户点停止时不该替他留续跑提示。
 */
export type AgentAbortCause = 'stalled' | 'user' | 'deadline';

/**
 * 一个「正常返回」的回合究竟是怎么结束的。
 *
 * 存在这条类型的理由：'done' 曾经把三种完全不同的事混成同一个状态——模型真说完了、
 * 输出被 max_tokens 拦腰截断（常发生在工具调用写一半时，界面看起来就是「莫名其妙停了，
 * 计划还转着圈」）、工具步数跑到上限。前两种尤其必须区分：截断不是结束，是事故。
 */
export type AgentStopReason =
  /** 模型自己说完了。 */
  | 'end_turn'
  /** 输出撞到 max_tokens 被截断；工具调用可能只写了一半。 */
  | 'max_output_tokens'
  /** 跑满 maxSteps 步数上限。 */
  | 'max_steps'
  /** 服务商正常结束帧，但内容过滤、暂停或上下文超限表明本轮尚未完成。 */
  | 'provider_incomplete'
  /**
   * 模型这一轮既没说正文也没发起工具调用，等于空转一圈就返回。
   *
   * 它和 end_turn 必须分开：end_turn 是「我做完了」，空回复是「我什么都没给」。
   * 混在一起时界面只能显示一个空的完成，计划卡还停在执行中——正是
   * 「莫名其妙停了、也说不出原因」里最难查的那一种。
   *
   * 调用失败不在这份表里：那种出口自己带 code（PROVIDER_ERROR 等），且刻意不写
   * 续跑检查点——失败的原因可能是鉴权、额度或参数，替用户留一句「可以继续」没意义。
   */
  | 'empty_response'
  /**
   * 与服务端的连接静默到上限，客户端主动断开（客户端侧观察，服务商不会发这个值）。
   *
   * 半开的 TCP 既不报错也不结束，不认出来就只能永远等在 read() 上。它和停摆同族：
   * 用户没点停止、事也没做完。
   *
   * runtime 看不见这个值——signal.aborted 在它眼里就是「用户中止」。落点在服务端：
   * SSE 的连接关闭由 `AgentHost.abort(sessionId, 'disconnected')` 登记，续跑检查点
   * 据此而写。本成员目前只活在客户端（store 把它挂到 live.stop 上，界面据此给「继续」）。
   */
  | 'channel_idle';

/** 服务商 stop_reason 里表示「输出被截断」的取值（OpenAI 系 length，Anthropic 系 max_tokens）。 */
export function isTruncatedStop(reason: string | undefined): boolean {
  if (!reason) return false;
  return /^(length|max_tokens|max_output_tokens)$/i.test(reason);
}

const PROVIDER_INCOMPLETE_REASONS = new Set([
  'provider_incomplete',
  'incomplete',
  'content_filter',
  'pause_turn',
  'model_context_window_exceeded',
]);

export function isProviderIncompleteStop(reason: string | undefined): boolean {
  return Boolean(reason && PROVIDER_INCOMPLETE_REASONS.has(reason.toLowerCase()));
}

/**
 * 回合没做完就结束的那些原因。界面据此给「继续」，服务端据此写续跑检查点。
 *
 * end_turn 不在里面：那是模型自己说完了，不该催用户继续。
 */
export const UNFINISHED_STOP_REASONS = ['max_output_tokens', 'max_steps', 'provider_incomplete', 'empty_response', 'channel_idle'] as const;

export function isUnfinishedStop(reason: AgentStopReason | undefined): boolean {
  return Boolean(reason && (UNFINISHED_STOP_REASONS as readonly string[]).includes(reason));
}

/**
 * 一次上下文压缩的账（docs/32 C10）。
 *
 * 同一个形状既走事件、也落库到 `AgentMessageBlock.compaction`，所以类型只写一处：
 * 界面上「折叠了几段」与记录里「当时折了几段」不能各说一套。
 *
 * 字段口径：
 * - `droppedMessages` / `groups`：净少掉的消息条数 / 被整组归档的工具往返数（界面上的「N 段」用后者）。
 * - `downgraded`：被降级（只留结论与 SQL、删掉数据行）的结果条数——内容没丢，正文变薄。
 * - `freedTokens`：本次腾出的窗口占用。
 * - `keptFrom`：压缩后窗口里第一条消息在**原始历史**里的下标，即「从第几条开始还在」。
 *   有它用户才知道「最早那句口径还在不在」，没有它「丢了什么」只能靠猜。
 * - `recovered`：被折掉的内容是否还能取回（降级留下的取回指针，或写操作根本不会折）。
 *   它是「压缩是不是丢了事实」与「只是暂时没摊开」的分界。
 * - `trigger` / `target`：本回合的触发线与目标线（tokens），界面能说清「压到多少才算完」。
 * - `layer`：哪一层做的压缩——`mid` 是回合中途，`history` 是跨回合还原时。
 *   后者用户从来看不见（它发生在模型开工之前），但它同样在丢历史。
 * - `limitedBy`：还原层「为什么只装了这些条」的真实生效原因（docs/32 C9）：
 *   `count-cap` 是条数封顶（调阈值也没用），`target-tokens` 是预算算出来的条数，`all` 是全量载入。
 */
export interface AgentCompactionStat {
  droppedMessages: number;
  groups: number;
  downgraded: number;
  freedTokens: number;
  keptFrom: number;
  recovered: boolean;
  trigger: number;
  target: number;
  layer: 'mid' | 'history';
  limitedBy?: 'all' | 'target-tokens' | 'count-cap';
}

export type AgentEvent =
  | { type: 'start'; turnId: string; sessionId: string; model: string }
  | { type: 'text_delta'; text: string }
  /** 模型把工具调用当文本吐出来时，更正已经流出去的正文。 */
  | { type: 'text_replace'; text: string }
  | { type: 'thinking_delta'; text: string }
  /**
   * 单步正文收尾：把这一步模型说的话整段交付，用于把文字与工具调用按真实顺序交错渲染。
   *
   * text_delta 只是打字机增量，步骤边界在它里面不存在 —— 过去所有步骤的正文被拼成
   * 一个字符串（runtime 里的 finalText），「哪段话是哪个工具之前说的」在落盘前就丢了，
   * 界面只能「工具堆在上、文字堆在下」。本事件不替代 text_delta（流式照旧），
   * 只在每步结束时补一个边界，消费方按需分段。
   */
  | { type: 'step_text'; text: string; step: number }
  /** 同 step_text：这一步的思考过程整段交付，让思考挂在对应步骤上而不是一坨置顶。 */
  | { type: 'step_thinking'; text: string; step: number }
  | { type: 'tool_call'; callId: string; tool: string; args: unknown; risk: Risk; summary: string }
  | { type: 'tool_result'; callId: string; tool: string; result: ToolResult }
  | { type: 'approval_required'; approvalId: string; call: { tool: string; args: unknown; risk: Risk; summary: string; sql?: string; impact?: ApprovalImpact; preview?: ApprovalPreview; reason?: string }; expiresIn: number; plan?: ApprovalPayload['plan']; fatigued?: boolean }
  | { type: 'approval_resolved'; approvalId: string; decision: 'allow' | 'deny'; scope: 'once' | 'session' | 'always'; planId?: string; timedOut?: boolean }
  /**
   * 口径不清，先问人再写 SQL。
   *
   * 刻意不是工具事件：它不属于任何一次工具调用，伪装成工具会在工具卡片、审计与
   * 指标里留下一条从没执行过的「执行」。答复走独立通道而不是审批通道，因为
   * ApprovalDecision 只有 allow/deny，装不下「2–3 个候选 + 自由文本 + 是否记住」。
   */
  | ({ type: 'clarification_required' } & Clarification)
  | { type: 'clarification_resolved'; id: string; answer: ClarificationAnswer }
  | { type: 'plan'; items: AgentPlanItem[] }
  | { type: 'memory_used'; memories: { id: string; title: string; kind: string }[] }
  /**
   * 本回合的上下文压缩账，回合结束时发一次（多次折叠合并成一条）。
   *
   * 为什么要有结构化事件：以前只有一句 text_delta，界面只能把它当正文渲染，
   * 用户看到的是「突然冒出来一句方括号说明」，而真正想知道的三件事——丢了什么、
   * 还剩什么、是不是该换个更大的模型——一个都答不上来。丢了数字与释放的 token
   * 也进不了统计，「压缩是不是太激进了」永远只能靠猜。
   *
   * 字段口径见 `AgentCompactionStat`（同一形状还要落库，两边必须同步）。
   */
  | ({ type: 'compacted' } & AgentCompactionStat)
  | { type: 'suggestions'; items: QuestionSuggestion[] }
  /** 单次模型调用的用量；一次 agent 回合可能因为多步工具循环而发出多次。 */
  | ({ type: 'usage'; durationMs: number } & ProviderUsage)
  /** 一次 agent 回合结束时的累计用量与步数。 */
  | {
      type: 'turn_usage';
      steps: number;
      tokensIn: number;
      tokensOut: number;
      cacheHitTokens?: number;
      cacheMissTokens?: number;
      modelCalls: number;
      /** 最近一次模型调用的输入 tokens，即当前上下文占用。 */
      contextTokens: number;
      /** 本回合模型调用的总耗时（不含工具执行），用于算真实的 tok/s。 */
      modelDurationMs: number;
    }
  /**
   * 回合结束。`stop` 说明**为什么**结束；老客户端忽略这个字段仍然能正常渲染。
   *
   * 界面不能只靠 status==='done' 决定要不要让计划继续转圈：截断与跑满步数也是 done，
   * 但那不代表计划做完了。
   */
  | { type: 'done'; turnId: string; durationMs: number; summary?: string; stop?: AgentStopReason }
  /** cause 让界面不必从 reason 里猜是超时还是用户点的停止。 */
  | { type: 'aborted'; turnId: string; reason: string; cause?: AgentAbortCause }
  /**
   * 服务商报错终止。
   *
   * `stop` 不是装饰：输出连写两次都超出上限时，回合是以 error 收场的（没有 done 事件），
   * 界面若只看 done 事件上的 stop，恰好在这个最需要「继续」按钮的分支里给不出按钮。
   * 只有如实知道回合没做完的分支才填它——普通调用失败不填，那种情况没有续跑检查点。
   */
  | { type: 'error'; code: string; message: string; retryable?: boolean; stop?: AgentStopReason };

/**
 * 预算暂停审批用的伪工具名。
 *
 * 它不是工具目录里的工具：预算超限要问的是「还继续吗」，与任何一次工具调用无关。
 * 之所以复用审批通道，是因为界面、超时、审计、跨设备推送全都已经在这条路上跑通；
 * 再造一条「暂停」事件只会多出一份要各自维护的状态。界面按这个名字换掉按钮文案。
 */
export const BUDGET_APPROVAL_TOOL = '__budget__';

export interface AgentRunInput {
  sessionId: string;
  userText: string;
  /** 本轮附带的图片，仅在模型档案声明支持图片输入时由 Bridge 传入。 */
  images?: ProviderImage[];
  mode: PermissionMode;
  connection?: ConnectionConfig;
  environment: Environment;
  connectionReadonly: boolean;
  history: ProviderMessage[];
  context: AgentContextData;
  sessionAllowed?: Set<string>;
  alwaysAllowed?: Set<string>;
  /**
   * 按环境策略（docs/28 C1 第 5 项）。未填时 `evaluatePermission` 不应用策略收窄，
   * 行为与改造前一致；填入后只在「原判定为 allow」时可能升级为 ask，绝不放宽。
   */
  environmentPolicy?: EnvironmentPolicy;
  signal?: AbortSignal;
}

export interface AgentRuntimeDeps {
  provider: LlmProvider;
  buildSystem: (input: AgentRunInput) => string;
  executeTool: (call: ToolCall, signal: AbortSignal) => Promise<ToolResult>;
  requestApproval: (payload: ApprovalPayload) => Promise<ApprovalDecision>;
  emit: (event: AgentEvent) => void;
  generateId: () => string;
  now?: () => number;
  maxSteps?: number;
  temperature?: number;
  /**
   * 审批前估算影响面（预计行数 / 涉及对象 / 备份状态 / 可否回滚）。
   * 只读连接上算，带超时；失败返回 undefined（界面显示「无法预估」），绝不阻塞审批。
   * 省略时审批单不带影响面，行为与改造前一致。
   */
  estimateImpact?: (call: ToolCall, risk: Risk, input: AgentRunInput) => Promise<ApprovalImpact | undefined>;
  /**
   * 写操作预演（docs/33 G4）：批准之前先看清「会改到什么」。
   *
   * 与 `estimateImpact` 同一时机调用（还没执行任何一步），差别是它要读结构/采样行，
   * 所以宿主必须自带阈值与超时；返回 undefined 时审批单不带预演区，绝不阻塞审批。
   */
  previewApproval?: (call: ToolCall, risk: Risk, input: AgentRunInput) => Promise<ApprovalPreview | undefined>;
  /**
   * 这一问该不该问出口（口径歧义检测）。
   *
   * 检测放在宿主而不是 runtime：只有宿主知道本回合真正锁定了哪张表、状态列有哪些取值、
   * 词典里写过什么；runtime 只管「问与不问之后怎么继续」。判定本身仍是 core 的纯函数
   * （clarify.ts），宿主只是把数据凑齐。省略时完全不澄清，行为与改造前一致。
   */
  detectClarification?: (input: AgentRunInput, calls: ToolCall[]) => Promise<Clarification | undefined>;
  /** 把澄清卡推给人并等答复；与 requestApproval 同理，由界面/网关闭环。 */
  requestClarification?: (clarification: Clarification) => Promise<ClarificationAnswer>;
  /** 当前模型档案里的最大输出 tokens；未配置时由 provider 兜底。 */
  maxTokens?: number;
  /**
   * 单条工具结果给模型看的字符预算。用函数而不是常量：预算要跟着本回合已用掉的
   * 上下文走（开局给得多，越跑越紧），上层通常按「窗口 − 已用 − 输出 − 提示词余量」推。
   * 省略时 runtime 用固定的 16000 兜底。
   */
  resultCharBudget?: (pressure: ContextPressure) => number;
  /**
   * 取回指引（docs/32 C7）：这条调用的完整结果是否真能按 id 取回。宿主确认「结果已落库
   * 且 `fetch_result` 确实下发给模型」时才返回文案，否则返回 undefined，指引退回
   * 「带 LIMIT/OFFSET 重查」。截断只写「被截了」而不写「怎么拿回来」，模型只能反复补问。
   */
  resultPointer?: (callId: string) => string | undefined;
  /**
   * 本回合累积的可控词元预算。上下文占用触及它时，runtime 会压缩/丢弃最早的
   * 工具结果，保证长回合（尤其 maxSteps=0 无限制）不会把窗口顶穿、也不会在
   * 循环中途被服务商硬截断。省略时不做中途压缩（行为与改造前一致）。
   * 0 或空也表示「不设限、不压缩」。
   *
   * 传函数时 runtime **每步重算**并传入本步压力：压缩线取决于提示词实测占用
   * （schema 展开程度、计划段长度都会随回合变化），一次性算成常量就退回旧口径。
   */
  contextTokenBudget?: number | ((pressure: ContextPressure) => number);
  /**
   * 压缩**目标线**：折叠到本地估算低于这条线才停手。缺省时等于触发线（旧行为）。
   *
   * 两条线相等时，压缩刚好压到线下、下一步立刻又越线，于是每个 step 都压一次：
   * 每压一次都要重发整个提示词，缓存全废，而且最早的历史在几步内被吃光。
   * 留出这段差就是滞回，取值由 `contextLinesOf` 与触发线同源算出（见 TARGET_SHARE）。
   */
  contextTokenTarget?: number | ((pressure: ContextPressure) => number);
  /**
   * 单回合 token 预算（输入+输出合计）。0/未填表示不限。
   *
   * 为什么用 token 而不是金额：金额要有单价才算得出，而多数模型没填单价；
   * 预算这件事必须先能生效。超限的出口是「暂停并询问」，不是静默掐断——
   * 长任务跑到第 9 步被硬停最气人，问一句「已用 X / 预算 Y，继续吗」才能接受。
   */
  turnTokenBudget?: number;
  /**
   * 本回合开始前会话已用的 tokens（累计输入+输出）。配合 sessionTokenBudget 使用；
   * 未填按 0 算。
   */
  sessionTokensUsed?: number;
  /** 单会话 token 预算（含本回合已烧掉的）。0/未填表示不限。 */
  sessionTokenBudget?: number;
  /**
   * 交接摘要（docs/32 C3 第二层）：机械压缩折叠掉一段原文后，runtime 把那些原文交给宿主，
   * 由宿主做一次一次性模型调用，把窗口里那条机械说明换成模型写的正文。
   *
   * runtime 自己不碰 provider：摘要是增强不是必需，离线 provider、调用失败、超时三种情况
   * 都必须原样退回机械版（不变量 6）。返回空/undefined 即保持机械说明。
   * 省略时永远停在第一层，与 provider 为 local 时同义。
   */
  handoffNote?: (info: {
    folded: ProviderMessage[];
    budgetTokens: number;
    engine?: Engine;
    signal?: AbortSignal;
  }) => Promise<string | undefined>;
  reasoning?: ProviderReasoning;
  /** 本轮下发给模型的工具；缺省使用全局 40+ 工具目录。 */
  tools?: ProviderTool[];
  /**
   * 每一步重取工具目录（docs/33 G2）。给了它就优先于 `tools`，并且 runtime 会
   * 按当步下发的目录校验调用：模型凭空调一个被裁掉的工具时直接拒绝，
   * 而不是偷偷执行一个「界面上看不见的写操作」。
   */
  toolsOf?: (input: AgentRunInput) => ProviderTool[];
  /**
   * 允许同一步内的只读调用并发（docs/33 G3）。默认关闭。
   *
   * 传函数时 runtime 每步询问：宿主才知道本回合是不是开了事务、是不是设备回合。
   * 开了事务必须退回串行——同一条池内连接上的并发查询会跑到事务外面去。
   */
  parallelReads?: boolean | ((input: AgentRunInput) => boolean);
  /** 命令私有工具的定义解析；缺省只认全局工具目录。 */
  getTool?: (name: string) => ToolDefinition | undefined;
}
