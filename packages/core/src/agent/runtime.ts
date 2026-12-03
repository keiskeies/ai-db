import type { AgentPlanItem, Engine, Risk } from '../types';
import { BUDGET_STOP_SUFFIX, budgetExceeded, budgetMessage } from './cost';
import { caliberFromAnswer, caliberInstruction } from './clarify';
import type { CaliberNote, Clarification, ClarificationAnswer } from './clarify';
import { applyEnvironmentPolicy, describeCall, evaluatePermission, redactToolSecrets, resolveRisk, toolSignature } from './policy';
import { scanToolResultForInjection, toolTrust } from './injection';
import { FETCH_RESULT_TOOL, MAX_MODEL_RESULT_CHARS, serializeForModel } from './result';
import { compactMessages } from './compaction';
import { HANDOFF_NOTE_PREFIX } from './handoff';
import { estimateMessageTokens, estimateMessagesTokens } from './prompt';
import { promptTokensOf } from './tokens';
import { getTool, providerTools } from './tools';
import { toolParallelSafe } from './toolScope';
import { rescueXmlToolCalls } from './xmlTools';
import { PROVIDER_STALL_CODE } from './providers/common';
import type {
  AgentAbortCause,
  AgentEvent,
  AgentRunInput,
  AgentRuntimeDeps,
  AgentStopReason,
  ApprovalDecision,
  ProviderMessage,
  ToolCall,
  ToolResult,
} from './types';
import { BUDGET_APPROVAL_TOOL, isProviderIncompleteStop, isTruncatedStop } from './types';

export interface AgentRunResult {
  text: string;
  status: 'done' | 'aborted' | 'error';
  usage: {
    tokensIn: number;
    tokensOut: number;
    /** 命中提示词缓存的输入 tokens；服务商未返回缓存信息时缺省。 */
    cacheHitTokens?: number;
    cacheMissTokens?: number;
  };
  /** 本回合实际走过的模型步数（工具循环轮数），至少为 1。 */
  steps: number;
  /** 本回合发生的模型调用次数（含重试与多步工具循环）。 */
  modelCalls: number;
  /** 最近一次模型调用的输入 tokens，即本回合结束时的上下文占用。 */
  contextTokens: number;
  /** 本回合模型调用总耗时，用于计算真实的 tok/s。 */
  modelDurationMs: number;
  toolCalls: number;
  /** 本回合走并发通道执行的只读调用数（docs/33 G3）；0 表示全程串行。 */
  parallelCalls?: number;
  plan: AgentPlanItem[];
  /**
   * 回合结束的原因。status 为 'done' 时尤其要看它：空响应不代表模型把事做完了；
   * 截断、跑满步数与服务商未完成则以 error 收场并保留可继续的 stop。
   */
  stop?: AgentStopReason;
  /** 中止原因；只有 status 为 aborted 时才有值，上次调用方据此决定是否写续跑检查点。 */
  abortCause?: AgentAbortCause;
  /**
   * 中止事由原文；只有 runtime 自己叫停的回合（目前是 token 预算）才带。
   * 宿主把它作为一条 system 消息落库——弹窗关掉、live 被历史替换之后，
   * 记录里仍要看得见「是谁叫的停」，否则用户只看到一坨半截正文。
   */
  abortReason?: string;
  /**
   * 本回合的压缩账。`folded` 是被折叠那段的**原文**：界面上的计数（C10）与会话滚动
   * 摘要（C8）都要它，而消息里此时已经没有这些内容了，事后再想拼也拼不出来。
   */
  compaction?: {
    groups: number;
    downgraded: number;
    freedTokens: number;
    folded: ProviderMessage[];
  };
  error?: { code: string; message: string };
}

/**
 * 被 max_tokens 截断后自动续跑的次数。1 次足够覆盖「就差一口气」的多数情况；
 * 再多就是在替模型反复重写同一段回复，既烧 tokens 也看不出问题在哪，不如如实报错。
 */
const MAX_TRUNCATION_RESUMES = 1;
/**
 * 一个回合内最多问几次口径。2 次覆盖「度量 + 时间」两个都要定的常见问法；
 * 再多就是模型一直猜、人一直答，回合已经在替业务定义做决定了，不如让它带着已知口径往下走。
 */
const MAX_CLARIFY_RESUMES = 2;
const MAX_SQL_REPAIRS = 2;
/**
 * 瞬态故障（429/5xx/网络抖动）的重试上限与退避。2 次足够跨过绝大多数瞬态窗口；
 * 再多就是在替服务商反复撞同一堵墙，烧 tokens 也看不出问题在哪。
 */
const MAX_LLM_RETRIES = 2;
const LLM_RETRY_BACKOFF_MS = [1000, 3000];
/** Retry-After 可能给出小时级数值；尊重它但封顶，不能让一次限流把整个回合挂住。 */
const MAX_RETRY_AFTER_MS = 30_000;
/**
 * 单步并发上限（docs/33 G3）。4 条并发已经够把「多连接各查一次」压成一次往返的耗时，
 * 再高只是把用户的连接池当枪使，并且让审批与工具卡片的时间线更难读。
 */
const MAX_PARALLEL_TOOLS = 4;
const NON_REPAIRABLE = new Set([
  'PERMISSION_DENIED',
  'APPROVAL_DENIED',
  'READONLY',
  'UNKNOWN_TOOL',
  'TABLE_DISABLED',
  'TABLE_SCOPE_REQUIRED',
  'METADATA_BLOCKED',
]);
/** 提取 FROM / JOIN 后的表名；支持 `db.table` 与反引号包裹。 */
function referencedTables(sql: string): string[] {
  const out = new Set<string>();
  const re = /\b(?:from|join|update|into|table)\s+(?:`?([A-Za-z_][A-Za-z0-9_$]*)`?\.)?`?([A-Za-z_][A-Za-z0-9_$]*)`?/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(sql)) !== null) out.add(match[2].toLowerCase());
  return [...out];
}

const UNKNOWN_COLUMN_PATTERNS = [
  /Unknown column '([^']+)'/i,
  /Invalid column name '([^']+)'/i,
  /column "([^"]+)" does not exist/i,
  /no such column:?\s*([A-Za-z0-9_.]+)/i,
  /ORA-00904:\s*"([^"]+)"/i,
];
const UNKNOWN_TABLE_PATTERNS = [
  /Table '([^']+)' doesn't exist/i,
  /Invalid object name '([^']+)'/i,
  /relation "([^"]+)" does not exist/i,
  /no such table:?\s*([A-Za-z0-9_.]+)/i,
];

function parseMissingIdentifier(message: string): { kind: 'column' | 'table'; name: string } | undefined {
  for (const pattern of UNKNOWN_COLUMN_PATTERNS) {
    const match = message.match(pattern);
    if (match?.[1]) return { kind: 'column', name: match[1].split('.').pop() ?? match[1] };
  }
  for (const pattern of UNKNOWN_TABLE_PATTERNS) {
    const match = message.match(pattern);
    if (match?.[1]) return { kind: 'table', name: match[1].split('.').pop() ?? match[1] };
  }
  return undefined;
}

/** 只用于修复提示的轻量编辑距离，候选量很小。 */
function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  let prev = Array.from({ length: cols }, (_, i) => i);
  for (let i = 1; i < rows; i++) {
    const next = [i];
    for (let j = 1; j < cols; j++) {
      next[j] = Math.min(prev[j] + 1, next[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = next;
  }
  return prev[b.length];
}

function commonPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/** 退避等待必须能被用户中止打断：点停止后不该再干等几秒才响应。 */
function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

function suggestIdentifiers(
  missing: { kind: 'column' | 'table'; name: string },
  candidates: Array<{ name: string; table?: string }>,
): string[] {
  const target = missing.name.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!target) return [];
  const scored: Array<{ label: string; score: number }> = [];
  for (const candidate of candidates) {
    const value = candidate.name.toLowerCase();
    const normalized = value.replace(/[^a-z0-9]/g, '');
    if (!normalized || normalized === target) continue;
    const distance = editDistance(target, normalized);
    const prefix = commonPrefix(target, normalized);
    const threshold = Math.max(2, Math.floor(target.length * 0.34));
    if (distance > threshold && prefix < Math.max(4, Math.floor(Math.min(target.length, normalized.length) * 0.5))) continue;
    scored.push({
      label: `${candidate.name}${candidate.table ? ` (${candidate.table})` : ''}`,
      score: distance - prefix * 0.2,
    });
  }
  return [...new Set(scored.sort((a, b) => a.score - b.score).slice(0, 5).map((item) => item.label))];
}

/**
 * SQL 报错后把「错误 + 涉及表的真实列」回灌给模型。
 * 只给相关表，避免整库 schema 再次淹没上下文；列数有上限，防止提示本身过大。
 */
function buildRepairHint(
  sql: string,
  result: ToolResult,
  databases: AgentRunInput['context']['databases'],
  attempt: number,
): Record<string, unknown> {
  const error = result.error;
  if (attempt > MAX_SQL_REPAIRS) {
    return {
      attempt,
      exhausted: true,
      instruction: `自动修复已尝试 ${MAX_SQL_REPAIRS} 次仍未成功。不要再重复同一 SQL；向用户说明错误原因和下一步建议。`,
      ...(error ? { error: `${error.code}: ${error.message}` } : {}),
    };
  }
  const wanted = referencedTables(sql);
  const all = (databases ?? []).flatMap((schema) => (schema.tables ?? []).map((table) => ({ schema: schema.name, table })));
  let picked = all.filter((item) => wanted.includes(item.table.name.toLowerCase())).slice(0, 4);
  if (!picked.length && wanted.length) {
    picked = all
      .filter((item) => wanted.some((name) => item.table.name.toLowerCase().includes(name) || name.includes(item.table.name.toLowerCase())))
      .slice(0, 6);
  }
  const tables = picked.map(({ schema, table }) => {
    const columns = (table.columns ?? [])
      .slice(0, 40)
      .map((column) => `${column.name}:${column.type}${column.primaryKey ? ' PK' : ''}${column.comment ? ` // ${column.comment}` : ''}`)
      .join(', ');
    return `- ${schema ? `${schema}.` : ''}${table.name}${table.comment ? ` // ${table.comment}` : ''}: ${columns}`;
  });
  if (!tables.length && wanted.length) {
    const names = all.map((item) => item.table.name).filter((name) => wanted.some((w) => name.toLowerCase().includes(w))).slice(0, 8);
    if (names.length) tables.push(`可能想用的表：${names.join(', ')}`);
  }
  const missing = error ? parseMissingIdentifier(error.message) : undefined;
  let suggestions: string[] = [];
  if (missing?.kind === 'table') {
    suggestions = suggestIdentifiers(missing, all.map(({ table }) => ({ name: table.name })));
  } else if (missing?.kind === 'column') {
    const scope = picked.length ? picked : all.slice(0, 60);
    suggestions = suggestIdentifiers(
      missing,
      scope.flatMap(({ table }) => (table.columns ?? []).slice(0, 48).map((column) => ({ name: column.name, table: table.name }))),
    );
  }
  return {
    attempt,
    instruction:
      error?.code === 'SCRIPT_TOO_LARGE'
        ? '这段脚本的语句条数超过单次上限。请分批执行：每批控制在合理条数内，逐次调用 run_sql，确认上一批结果后再继续。'
        : (suggestions.length ? '优先使用 suggestions 中的真实标识符；' : '') +
          '上一条 SQL 执行失败。请根据错误与下面的真实列定义修正 SQL，然后重新调用 run_sql；不要重复原 SQL。仍不确定列名时先调用 inspect_schema。',
    ...(error ? { error: `${error.code}: ${error.message}` } : {}),
    ...(suggestions.length ? { suggestions } : {}),
    ...(tables.length ? { referenced: tables } : {}),
  };
}


function permissionDenied(mode: string, readonly: boolean): ToolResult {
  return {
    ok: false,
    summary: '权限被拒绝',
    error: {
      code: 'PERMISSION_DENIED',
      message: readonly ? '该连接为只读，写操作被服务端拒绝。' : `当前权限模式（${mode}）不允许执行该操作。`,
      hint: '可切换到 ask/auto/full 模式，或由用户在连接设置中取消只读。',
    },
    meta: { durationMs: 0 },
  };
}

function approvalDenied(): ToolResult {
  return {
    ok: false,
    summary: '用户拒绝了操作',
    error: { code: 'APPROVAL_DENIED', message: '用户拒绝执行该工具调用。', hint: '不要重试；询问用户希望如何调整。' },
    meta: { durationMs: 0 },
  };
}

function toolFailed(message: string, code = 'TOOL_ERROR'): ToolResult {
  return { ok: false, summary: '工具执行失败', error: { code, message }, meta: { durationMs: 0 } };
}

export class AgentRuntime {
  constructor(private deps: AgentRuntimeDeps) {}

  async run(input: AgentRunInput): Promise<AgentRunResult> {
    const deps = this.deps;
    const now = deps.now ?? Date.now;
    const started = now();
    const turnId = deps.generateId();
    const maxSteps = deps.maxSteps ?? 12;
    const connection = input.connection ?? input.context.connection;
    const signatureScope = { connectionId: connection?.id, database: connection?.database };
    let messages: ProviderMessage[] = [
      ...input.history,
      { role: 'user', content: input.userText, ...(input.images?.length ? { images: input.images } : {}) },
    ];
    let finalText = '';
    let tokensIn = 0;
    let tokensOut = 0;
    let cacheHitTokens = 0;
    let cacheMissTokens = 0;
    /** 服务商是否真的返回过缓存统计——没返回过就不能对外报 0%。 */
    let cacheReported = false;
    let modelCalls = 0;
    let steps = 0;
    /** 最近一次模型调用的输入 tokens，即当前上下文占用。 */
    let contextTokens = 0;
    /** 本回合模型调用的总耗时；tok/s 要用它而不是墙钟时间，否则工具执行会被算进生成速度。 */
    let modelDurationMs = 0;
    let toolCount = 0;
    /** 本回合走并发通道执行的只读调用数（docs/33 G3 的收益口径）。 */
    let parallelCalls = 0;
    let sqlRepairs = 0;
    /**
     * 本回合是否读到过疑似提示注入的内容（docs/28 C5）。
     * 一旦置位，后续写操作不再吃「始终允许」与 full 模式的免审；只收紧不放宽。
     */
    let injectionSuspect = false;
    let plan: AgentPlanItem[] = [];
    /**
     * 计划变更的唯一入口：除发到界面，还挂回 `input.context.plan`。
     *
     * 宿主在 `buildSystem` 里按引用读它，于是计划渲染进 system 段而不是寄生在
     * `update_plan` 那对可压缩消息里——中途压缩折叠最早几对之后，模型仍看得到
     * 当前条目，`[plan reminder]` 也不会再催它凭空编一批（docs/32 C2）。
     */
    const publishPlan = (items: AgentPlanItem[]): void => {
      plan = items;
      input.context.plan = plan;
    };
    let toolsSincePlan = 0;
    /** 本回合被 max_tokens 截断过几次；见循环里的截断续跑。 */
    let truncatedSteps = 0;
    /**
     * 预算超限提示已在本回合获放行的原因键。
     *
     * 为什么要有它：「继续」若只放行一个工具调用，超预算的长回合会在每一步再弹一次，
     * 等于把人按在键盘上点按钮。放行按「原因 + 本回合」记一次；跨回合的免问仍然走
     * 下面 sessionAllowed / alwaysAllowed 那两个集合（它们是跨回合复用的）。
     * 键带冒号，而工具签名恒为 `name:conn:db:digest`，不会互相冒充。
     */
    const budgetCleared = new Set<string>();

    /**
     * 计划级审批与审批疲劳（docs/28 C1 第 4、6 项）。
     *
     * writtenThisTurn 记录本回合出现过的非读调用（工具 + 风险 + 摘要），当累计 ≥ 3 时，
     * 下一次审批会附带整个计划的摘要（plan），并允许 UI「批准本计划中的非破坏性步骤」。
     * planApprovedOnce 记录已获「批准非破坏性」的 planId：该放权只对本回合、只对非破坏性
     * 步骤生效，破坏性步骤仍逐条 ask，且不进入 session/always 白名单。
     * approvalsThisTurn 只在本回合累计；达到 5 时后续审批标记 fatigued，UI 据此给疲劳提示。
     */
    const planApprovedOnce = new Set<string>();
    let approvalsThisTurn = 0;
    const writtenThisTurn: Array<{ tool: string; risk: Risk; summary: string }> = [];

    /**
     * 本回合已判定为非只读的调用 id。压缩层用它辨认「已执行的写操作」：那类往返是既成事实
     * （数据已经改了），降级或删组会让模型看不到自己动过什么，接着重复写一遍。
     * 风险只有 resolveRisk 判得准（要看 SQL 正文与方言），所以在这里记账、压缩时只查表。
     */
    const nonReadCalls = new Set<string>();

    /**
     * 口径澄清的回合内状态（docs/28 C2）。
     *
     * usedCalibers 引用宿主挂进 context 的同一个数组：离线 provider 的 buildSystem
     * 闭包按引用读它，换一个新数组就丢。askedKeys 让人点「取消」之后不会每一步再问
     * 同一个口径；clarifySkipped 在一次取消后关掉本回合余下的澄清；clarifyResumes
     * 封顶重写次数——模型一直猜错口径时不该无限问下去。
     */
    const usedCalibers: CaliberNote[] = input.context.caliberNotes ?? [];
    const askedKeys = new Set<string>(usedCalibers.map((note) => note.key));
    let clarifySkipped = false;
    let clarifyResumes = 0;

    /**
     * 最近一步提示词的实测 token 占用（system + 工具 schema）。
     *
     * 为什么不是常量：提示词里最重的两块——展开列的 schema 段与能力目录——随会话状态变化，
     * 而设置页/宿主算预算时必须知道它到底多大。固定 8000 的余量在宽库上会被吃穿，
     * 结果是压缩自认达标、请求却被服务商以 context 超限拒掉。
     */
    let promptTokens = 0;
    /** 当前上下文占用 = 服务商上报值与本地估算取较大者（见循环里的估算说明）。 */
    let usedTokensEstimate = 0;
    /** 宿主侧预算函数统一的入参。 */
    const pressure = () => ({ usedTokens: Math.max(contextTokens, usedTokensEstimate), promptTokens });
    /**
     * 本回合每次中途压缩的账。
     *
     * 事件在压缩发生的那一刻就地发（见循环里的 `compacted`），这里攒的是给宿主的账：
     * `AgentRunResult.compaction` 要拿被折叠的原文滚会话摘要（C8），回合结束时才知道总量。
     */
    const compactEvents: Array<{ dropped: number; groups: number; downgraded: number; freedTokens: number; keptFrom: number; recovered: boolean; trigger: number; target: number }> = [];
    /**
     * 本回合被折叠掉的原文，交给宿主做交接摘要（C3 第二层）与滚动会话摘要（C8）。
     *
     * 必须在机械层就收集：这些消息删掉之后窗口里再没有痕迹，事后无从重建。
     */
    const foldedMessages: ProviderMessage[] = [];

    const usageSummary = () => ({
      tokensIn,
      tokensOut,
      ...(cacheReported ? { cacheHitTokens, cacheMissTokens: cacheMissTokens || Math.max(0, tokensIn - cacheHitTokens) } : {}),
    });

    /**
     * 回合出口统一带上的压缩账。宿主靠它做两件事：把「压过」这件事落库（C10），
     * 以及用被折叠的原文滚出会话摘要（C8）。没压过就整个字段缺席，不要留一个空壳。
     */
    const compactionAccount = (): AgentRunResult['compaction'] | undefined => {
      if (!compactEvents.length) return undefined;
      return {
        groups: compactEvents.reduce((sum, item) => sum + item.groups, 0),
        downgraded: compactEvents.reduce((sum, item) => sum + item.downgraded, 0),
        freedTokens: compactEvents.reduce((sum, item) => sum + item.freedTokens, 0),
        folded: foldedMessages,
      };
    };

    /**
     * 单条工具结果的字符预算。每次调用都重新算：上下文占用随模型调用增长、提示词也会随
     * schema 展开与计划段变化，所以开局能给一大块、跑到后半程自动收窄，不会在第 10 步把窗口顶穿。
     */
    const resultBudget = () => {
      try {
        return deps.resultCharBudget?.(pressure()) ?? MAX_MODEL_RESULT_CHARS;
      } catch {
        return MAX_MODEL_RESULT_CHARS;
      }
    };

    deps.emit({ type: 'start', turnId, sessionId: input.sessionId, model: deps.provider.label });
    if (input.context.memories?.length) {
      deps.emit({
        type: 'memory_used',
        memories: input.context.memories.map((m) => ({ id: m.id, title: m.title, kind: m.kind })),
      });
    }

    /** 回合收尾统一发一次累计用量：状态条上的步数、缓存命中都靠这条事件定格。 */
    const emitTurnUsage = (): void => {
      deps.emit({
        type: 'turn_usage',
        steps,
        modelCalls,
        tokensIn,
        tokensOut,
        contextTokens,
        modelDurationMs,
        ...(cacheReported ? { cacheHitTokens, cacheMissTokens: cacheMissTokens || Math.max(0, tokensIn - cacheHitTokens) } : {}),
      });
    };

    /**
     * 本步的正文与思考。声明在回合层而不是循环体内：三条出口（正常推进、服务商报错、
     * 回合收尾）要读到同一份，声明在循环里就得复制三遍取法。
     */
    let stepText = '';
    let stepThinking = '';

    /**
     * 把这一步的正文/思考整段交付给消费方（step_text / step_thinking），然后清空。
     *
     * 为什么需要：finalText 会把所有步骤的正文拼成一坨，「哪段话在哪个工具之前说」当场消失，
     * 界面只能把工具堆上、文字堆下。这里补回边界，finalText 原样保留（搜索、导出、
     * 会话摘要都靠它，不能动）。
     *
     * 正文与思考分开发：中止可能发生在模型调用之后、工具执行之中——那时正文已经随
     * 步骤推进交付过，思考还留着。合并成一个函数会把残留思考用**上一步的步号**重发一遍，
     * 界面就会看到同一段思考挂错步骤。
     */
    const commitStepText = (): void => {
      // 正文在边界处入账，而不是在「模型没再调工具」那个分支里：中止与调用失败也走
      // 这里。过去半截正文只发过 text_delta——屏幕上看得见，result.text 里没有，
      // 于是落库与回灌给模型的上下文里那句话凭空消失，续跑时等于没说过。
      if (stepText.trim()) {
        finalText += (finalText ? '\n\n' : '') + stepText;
        deps.emit({ type: 'step_text', text: stepText.trim(), step: steps });
      }
      stepText = '';
    };
    const commitStepThinking = (): void => {
      if (stepThinking.trim()) deps.emit({ type: 'step_thinking', text: stepThinking.trim(), step: steps });
      stepThinking = '';
    };
    const commitStep = (): void => {
      // 思考先于正文：模型先想后说；反序交付会让思考块挂到正文后面，回合末尾凭空多一段思考。
      commitStepThinking();
      commitStepText();
    };

    const finish = (status: AgentRunResult['status'], error?: AgentRunResult['error'], stop: AgentStopReason = 'end_turn'): AgentRunResult => {
      commitStep();
      emitTurnUsage();
      if (status === 'done') {
        deps.emit({ type: 'done', turnId, durationMs: now() - started, summary: finalText.slice(0, 280), stop });
      }
      return { text: finalText.trim(), status, stop, usage: usageSummary(), steps, modelCalls, contextTokens, modelDurationMs, toolCalls: toolCount, parallelCalls, plan, error, compaction: compactionAccount() };
    };

    /**
     * 中止文案必须诚实：停摆不是用户的选择。
     */
    const abortReason = (cause: AgentAbortCause): string =>
      cause === 'stalled'
        ? '模型连接无响应（可继续）'
        : cause === 'deadline'
          ? '回合已到达绝对时间预算'
          : '用户中止';

    /**
     * runtime 区分模型停摆、用户停止与宿主绝对预算到期；预算与连接停摆是独立约束。
     * 停摆阈值由 provider 字节流判定，绝对预算由持久化回合 claim 的 deadline 约束。
     */
    const signaledAbortCause = (): AgentAbortCause =>
      (input.signal?.reason as { code?: unknown } | undefined)?.code === 'TURN_DEADLINE' ? 'deadline' : 'user';
    const aborted = (cause: AgentAbortCause = signaledAbortCause(), reason?: string): AgentRunResult => {
      commitStep();
      emitTurnUsage();
      deps.emit({ type: 'aborted', turnId, reason: reason ?? abortReason(cause), cause });
      return {
        text: finalText.trim(),
        status: 'aborted',
        usage: usageSummary(),
        steps,
        modelCalls,
        contextTokens,
        modelDurationMs,
        toolCalls: toolCount, parallelCalls,
        plan,
        abortCause: cause,
        // 「用户中止」这类事由界面本来就自己会说，不落库；只有预算这种带数字、
        // 且只有 runtime 知道的句子才要求持久化，避免每回手停都多一条系统消息。
        abortReason: reason,
        compaction: compactionAccount(),
      };
    };

    /**
     * 预算超限 → 问一次。返回 'allow' 表示放行本回合余下步骤，'stop' 表示用户叫停。
     *
     * 两个调用点共用它：回合开始时（会话已超额，一个 token 都还没花）与工具执行前
     * （本回合刚烧超）。放行按「原因 + 本回合」记一次，否则超预算的长回合会在每一步
     * 再弹一次，等于把人按在键盘上点按钮；跨回合免问仍走 sessionAllowed / alwaysAllowed。
     */
    const askBudget = async (over: { key: string; message: string; used: number; budget: number; scope: 'turn' | 'session' }): Promise<'allow' | 'stop'> => {
      if (budgetCleared.has(over.key) || input.sessionAllowed?.has(over.key) || input.alwaysAllowed?.has(over.key)) return 'allow';
      const approvalId = deps.generateId();
      const args = { budgetScope: over.scope, usedTokens: over.used, budgetTokens: over.budget };
      deps.emit({
        type: 'approval_required',
        approvalId,
        call: { tool: BUDGET_APPROVAL_TOOL, args, risk: 'read', summary: over.message },
        expiresIn: 5 * 60 * 1000,
      });
      let decision: ApprovalDecision;
      try {
        decision = await deps.requestApproval({
          id: approvalId,
          call: { id: approvalId, name: BUDGET_APPROVAL_TOOL, args },
          risk: 'read',
          summary: over.message,
          reason: over.message,
          expiresAt: now() + 5 * 60 * 1000,
        });
      } catch {
        decision = { decision: 'deny', scope: 'once' };
      }
      deps.emit({ type: 'approval_resolved', approvalId, decision: decision.decision, scope: decision.scope, ...(decision.timedOut ? { timedOut: true } : {}) });
      if (decision.decision === 'deny') return 'stop';
      budgetCleared.add(over.key);
      if (decision.scope === 'session') input.sessionAllowed?.add(over.key);
      if (decision.scope === 'always') input.alwaysAllowed?.add(over.key);
      return 'allow';
    };

    /**
     * 这里曾经有一个「时间预算快用完了」的软提醒，随回合级计时器一起删掉了。
     *
     * 它是计时器的同伙：提醒的存在只是因为「再不收敛就要被掐断」。没有掐断之后还留着它，
     * 等于让模型自己去做本来不该发生的提前收尾——用户看到的还是「跑一半就草草结论」，
     * 只是这次是模型听招呼，不是定时器动的手。长回合的收敛靠步数上限与上下文预算，
     * 两者都是「资源真的不够了」才说话，不是「时间到了」。
     */

    /**
     * 工具目录每步重取（docs/33 G2）。
     *
     * 回合里新建连接、或从只读切到询问，都会改变「这台引擎支持什么」。开局定死
     * 等于把刚出现的方言入口藏到回合结束，模型只能回答「不支持」；而能力位裁剪
     * 的结果本来就以连接列表为准，重算一次只是读内存里的连接配置。
     */
    const toolsFor: (run: AgentRunInput) => NonNullable<typeof deps.tools> =
      deps.toolsOf ?? (() => deps.tools ?? providerTools());

    /**
     * 只读并发（docs/33 G3）与串行路径共用的几条车道。
     *
     * 两条路径必须共用它们，否则同一批调用会在提示词里长得不一样：
     * 方言判定决定风险分类，权限裁决决定要不要问人，结果序列化决定模型看到什么。
     */

    /** 本步这条调用连到哪个连接：并发按连接分组，同一连接上永远串行。 */
    const connectionKeyOf = (call: ToolCall): string =>
      (typeof call.args.connectionId === 'string' && call.args.connectionId.trim()) || input.context.connection?.id || 'default';

    /**
     * 只有目标就是会话连接时才能复用其方言。跨连接/无会话连接时传 undefined，
     * 让分类器按保守方言拆句并取最高风险，避免用 PG 的注释规则审批一段实际发往
     * MySQL 的 SQL。explain_sql 在这种作用域不明时拒绝。
     */
    const engineOf = (call: ToolCall) => {
      const explicitConnectionId = typeof call.args.connectionId === 'string' ? call.args.connectionId.trim() : '';
      const activeConnection = input.context.connection;
      return activeConnection && (!explicitConnectionId || explicitConnectionId === activeConnection.id)
        ? activeConnection.engine
        : undefined;
    };

    const permissionScopeOf = (engine: Engine | undefined) => ({
      mode: input.mode,
      connectionReadonly: input.connectionReadonly,
      environment: input.environment,
      engine,
      ...signatureScope,
      sessionAllowed: input.sessionAllowed,
      alwaysAllowed: input.alwaysAllowed,
      policy: input.environmentPolicy,
    });

    /** 计划提醒只写一份文案，两条执行路径共用。 */
    const planReminderText = '\n\n[plan reminder] The visible task plan is stale. Call update_plan now with the same items: mark finished steps done, mark the current step doing, then continue. Do not replace the plan with a shorter one.';

    /**
     * 标注来源 → 扫高危话术 → 发结果事件，返回处理后的结果。
     *
     * 不可信输入（docs/28 C5）：trust 说明「这段文本是外部世界写的」，
     * injection 说明「它读起来像指令」。命中后（1）界面警告并落审计，
     * （2）本回合后续写操作拉回人工审批。并发路径每条结果同样要过这里——
     * 并发只改执行顺序，不改安全判定。
     */
    const deliverResult = (call: ToolCall, res: ToolResult): ToolResult => {
      const trust = toolTrust(call.name);
      let out = trust === 'untrusted' ? { ...res, meta: { ...res.meta, trust } } : res;
      const injection = scanToolResultForInjection(out);
      if (injection.suspicious) {
        injectionSuspect = true;
        out = { ...out, meta: { ...out.meta, injection: { labels: injection.matches.map((match) => match.label) } } };
      }
      deps.emit({ type: 'tool_result', callId: call.id, tool: call.name, result: out });
      return out;
    };

    /**
     * 工具结果 → 模型正文：单条预算、取回指针、SQL 修复提示、过期计划提醒都在这里。
     *
     * 副作用是刻意的：`sqlRepairs` 与 `toolsSincePlan` 按调用顺序推进，所以并发路径
     * 也要在**回填阶段**按原顺序逐条调用它，而不是在执行线程里各算各的。
     */
    const modelContentFor = (call: ToolCall, res: ToolResult, planFresh: boolean): string => {
      // repair / plan 提醒是往尾部追加的短句，这里先留出一点余量，
      // 免得拼完恰好越过预算。
      const budget = Math.max(1024, resultBudget() - 512);
      // resultRef 让被截断的结果能按 id 取回；指针文案由宿主判定（结果是否落库、
      // fetch_result 是否真下发），没落库的拦截类结果只能退回「带 LIMIT 重查」。
      // fetch_result 自己的结果**不给指针**：它按 id 取回的就是这条 run，指针会让模型
      // 再取一次同样的半截内容——取回套取回的死循环。截了就直说，让它带 LIMIT 重查源表。
      const pointer = call.name === FETCH_RESULT_TOOL ? undefined : deps.resultPointer?.(call.id);
      let modelContent = serializeForModel(res, { resultRef: call.id }, budget, pointer);
      if (call.name === 'run_sql' && !res.ok && typeof call.args.sql === 'string' && !NON_REPAIRABLE.has(res.error?.code ?? '')) {
        sqlRepairs += 1;
        modelContent = serializeForModel(res, {
          resultRef: call.id,
          repair: buildRepairHint(String(call.args.sql), res, input.context.databases, sqlRepairs),
        }, budget, pointer);
      }
      toolsSincePlan += 1;
      // 模型常常只在开头建一次计划就忘了更新：连续两个工具后仍停在旧状态时，
      // 在工具结果尾部追加一次提醒，让计划卡真的能走到 5/5。
      if (!planFresh && plan.length && toolsSincePlan >= 2 && plan.some((item) => item.status !== 'done')) {
        modelContent += planReminderText;
        toolsSincePlan = 0;
      }
      return modelContent;
    };

    type ParallelEntry = { call: ToolCall; risk: Risk; key: string; res: ToolResult | undefined };

    /**
     * 本步能不能并发。判据全部来自既有裁决，不另起一套：
     * - 工具必须在本步下发目录里（被裁掉的工具连读也不该跑）；
     * - 解析后的风险必须是 read（dynamic 工具按真实语句判，UPDATE 的 run_sql 直接出局）；
     * - 权限裁决必须是 allow（要问人的那步整步退回串行，审批顺序才可解释）；
     * - `update_plan` 是回合状态写入，按顺序处理才有意义。
     * 任何一条不满足 → 返回 undefined，本步走串行路径。
     */
    const planParallelStep = (stepCalls: ToolCall[], stepTools: { name: string }[]): ParallelEntry[] | undefined => {
      if (stepCalls.length < 2) return undefined;
      const enabled = typeof deps.parallelReads === 'function' ? deps.parallelReads(input) : deps.parallelReads;
      if (!enabled) return undefined;
      const entries: ParallelEntry[] = [];
      for (const call of stepCalls) {
        if (call.name === 'update_plan') return undefined;
        const tool = (deps.getTool ?? getTool)(call.name);
        if (!tool) return undefined;
        if (deps.toolsOf && !stepTools.some((item) => item.name === call.name)) return undefined;
        if (!toolParallelSafe(tool)) return undefined;
        const engine = engineOf(call);
        if (resolveRisk(call, tool, engine) !== 'read') return undefined;
        if (evaluatePermission('read', permissionScopeOf(engine), call, injectionSuspect ? { injectionSuspect: true } : undefined) !== 'allow') return undefined;
        entries.push({ call, risk: 'read', key: connectionKeyOf(call), res: undefined });
      }
      return entries;
    };

    /**
     * 并发执行这批只读调用：同连接串行、跨连接并行，全局上限 4。
     *
     * 同连接必须串行的原因不是性能而是语义：MySQL 会话变量、临时表、`SET`、池内固定连接
     * 上的事务都是按连接共享的，两条查询同时发就可能读到对方的会话状态。
     * 返回 false 表示过程中被中止，调用方按中止出口收尾。
     */
    const runParallelStep = async (entries: ParallelEntry[]): Promise<boolean> => {
      for (const entry of entries) {
        toolCount += 1;
        const described = describeCall(entry.call);
        deps.emit({ type: 'tool_call', callId: entry.call.id, tool: entry.call.name, args: redactToolSecrets(entry.call.args) as Record<string, unknown>, risk: entry.risk, summary: described.summary });
      }
      let stopped = false;
      let active = 0;
      const waiters: Array<() => void> = [];
      const acquire = async (): Promise<void> => {
        if (active >= MAX_PARALLEL_TOOLS) await new Promise<void>((resolve) => waiters.push(resolve));
        active += 1;
      };
      const release = (): void => {
        active -= 1;
        waiters.shift()?.();
      };
      const tail = new Map<string, Promise<void>>();
      await Promise.all(entries.map((entry) => {
        const prev = tail.get(entry.key) ?? Promise.resolve();
        const task = prev.then(async () => {
          if (input.signal?.aborted) { stopped = true; return; }
          await acquire();
          try {
            if (input.signal?.aborted) { stopped = true; return; }
            let res: ToolResult;
            try {
              res = await deps.executeTool(entry.call, input.signal ?? new AbortController().signal);
            } catch (err: any) {
              if (input.signal?.aborted || err?.name === 'AbortError') { stopped = true; return; }
              res = toolFailed(err?.message ?? '工具执行失败');
            }
            if (input.signal?.aborted) { stopped = true; return; }
            entry.res = deliverResult(entry.call, res);
          } finally {
            release();
          }
        });
        tail.set(entry.key, task);
        return task;
      }));
      if (stopped || input.signal?.aborted) return false;
      // 回填严格按模型给出的顺序：provider 要求 tool 消息与本条 assistant 的 toolCalls 对齐。
      for (const entry of entries) {
        parallelCalls += 1;
        messages.push({ role: 'tool', toolCallId: entry.call.id, name: entry.call.name, content: modelContentFor(entry.call, entry.res ?? toolFailed('并发执行未产出结果', 'TOOL_ABORTED'), false) });
      }
      return true;
    };

    // 会话预算在开口之前就问：累计已超限时，本回合一次模型调用都还没花，此时问一句
    // 成本最低。「继续本回合」只放行这一次回合，下一回合还会再问，除非选「本会话不再询问」。
    if (budgetExceeded(deps.sessionTokensUsed ?? 0, deps.sessionTokenBudget)) {
      const over = {
        key: 'budget:session',
        message: budgetMessage('session', deps.sessionTokensUsed ?? 0, deps.sessionTokenBudget ?? 0),
        used: deps.sessionTokensUsed ?? 0,
        budget: deps.sessionTokenBudget ?? 0,
        scope: 'session' as const,
      };
      if ((await askBudget(over)) === 'stop') return aborted('user', `${over.message}${BUDGET_STOP_SUFFIX}`);
    }

    // 0 表示「无步数上限」：一直跑到模型主动结束、用户中止、或预算压缩后仍超窗为止。
    // 无限制不代表失去约束——真正约束来自上下文 token 预算（contextTokenBudget，见下）：
    // 它顶不住时会压缩早期工具结果，而不是把整回合掐掉；绝对时间预算由宿主回合 claim 约束。
    for (let step = 0; maxSteps === 0 || step < maxSteps; step++) {
      if (input.signal?.aborted) return aborted();
      steps = step + 1;

      const request = {
        system: deps.buildSystem(input),
        messages,
        tools: toolsFor(input),
        temperature: deps.temperature,
        ...(deps.maxTokens ? { maxTokens: deps.maxTokens } : {}),
        ...(deps.reasoning ? { reasoning: deps.reasoning } : {}),
        context: input.context,
      };
      // 提示词占用在本步实测：schema 段、能力目录、计划段都随会话状态变，
      // 用固定余量算预算会把窗口高估，压缩自认达标而请求被服务商以 context 超限拒掉。
      promptTokens = promptTokensOf(request.system, request.tools);

      // 中途压缩：上下文占用越过触发线时，把最早的几段「assistant+工具结果」折叠成一行说明，
      // 而不是让它们把窗口顶穿到最后服务商硬报 context 超限。长回合（尤其无步数上限）真正
      // 靠这一手保命——单条结果预算（resultCharBudget）只放缓新数据进窗，不回收已进窗的旧数据。
      //
      // 占用取「服务商上报的 tokensIn」与「本地估算（提示词 + 消息）」的较大者。只看上报值
      // 有两个失效场景：网关不回 usage（contextTokens 一直是 0），以及提示词缓存命中把输入
      // 报小——两种情况下压缩自认没超载，直到服务商硬报 context 超限。
      usedTokensEstimate = promptTokens + estimateMessagesTokens(messages);
      const pressureNow = pressure();
      const lineOf = (value: number | ((p: { usedTokens: number; promptTokens: number }) => number) | undefined) =>
        (typeof value === 'function' ? value(pressureNow) : value ?? 0);
      const trigger = lineOf(deps.contextTokenBudget);
      if (trigger > 0 && pressureNow.usedTokens > trigger) {
        // 压到目标线，不是压到刚好低于触发线（见 contextTokenTarget 的滞回说明）。
        //
        // 口径（2026-12-02 回归修正）：宿主给的两条线是**总占用**口径（contextLinesForModel
        // 把 room 里扣掉的提示词加回来了），与这里的比较值 usedTokens = 提示词 + 历史 同边。
        // 这条预算作用在 messages 上，所以减掉提示词——只减这一次。改造前两条线直接来自
        // contextLinesOf（已在 room 里扣过提示词），这里又减一次，宽库 + 满工具目录时
        // 提示词十万 token 能把历史预算压成 1，一次压缩就把整段历史删光。
        const target = Math.min(trigger, lineOf(deps.contextTokenTarget) || trigger);
        const historyBudget = Math.max(1, target - promptTokens);
        const cut = compactMessages(messages, historyBudget, {
          protectedCall: (call) => nonReadCalls.has(call.id),
          // 降级后的 recover 指引按调用判定：这条结果落库了才给取回方式。
          pointer: (callId) => deps.resultPointer?.(callId),
        });
        if (cut && (cut.messages.length !== messages.length || cut.downgraded > 0)) {
          const before = messages.length;
          messages = cut.messages;
          request.messages = messages;
          usedTokensEstimate = promptTokens + estimateMessagesTokens(messages);
          compactEvents.push({ dropped: before - messages.length, groups: cut.groups, downgraded: cut.downgraded, freedTokens: cut.freedTokens, keptFrom: cut.keptFrom, recovered: cut.recovered, trigger, target });
          foldedMessages.push(...cut.folded);
          // 交接摘要（C3 第二层）：宿主拿被折叠的原文做一次一次性模型调用，把机械说明换成
          // 模型写的正文。这里等它，因为说明要在**下一次请求之前**换好——异步补就等于
          // 这一步照旧发机械版、下一步才发润色版，白丢一次缓存。失败/超时/离线一律
          // 不返回正文，窗口保持机械版原样（不变量 6：摘要只是增强，不是必需）。
          if (cut.note && deps.handoffNote && cut.folded.length) {
            const at = cut.note.index;
            const current = messages[at];
            if (current?.role === 'user' && typeof current.content === 'string' && current.content.startsWith(HANDOFF_NOTE_PREFIX)) {
              let polished = '';
              try {
                polished = (await deps.handoffNote({ folded: cut.folded, budgetTokens: cut.note.budgetTokens, engine: input.context.connection?.engine, signal: input.signal })) ?? '';
              } catch {
                polished = '';
              }
              if (polished) {
                // 润色只是换正文，不能顺手把窗口顶回预算线外：`fitHandoffTokens` 按节裁，
                // 而 CALIBER/WRITES 每节至少留一行，超长单行时裁不下去（机械版靠
                // compactMessages 里那次真实成本复核挡掉）。这里按同一口径复核：
                // 比窗口里那条机械说明更贵就整条不换，保持机械版。
                const swapped = { role: 'user' as const, content: polished };
                if (estimateMessageTokens(swapped) <= estimateMessageTokens(current)) {
                  messages = [...messages.slice(0, at), swapped, ...messages.slice(at + 1)];
                  request.messages = messages;
                  usedTokensEstimate = promptTokens + estimateMessagesTokens(messages);
                }
              }
            }
          }
          deps.emit({
            // 结构化事件（docs/32 C10）：就地发一条，位置就是压缩发生的那一格。
            // 以前这里是往正文里塞一句方括号说明——用户读到的是混在答案里的一行字，
            // 丢了哪几步、能不能拿回来一个都答不上来；界面只能把它当正文渲染。
            // 现在由 `compacted` 事件自带账目，正文保持干净（模型侧的说明是另一回事：
            // 那是 compactMessages 折进窗口的那条归档说明，不受这里影响）。
            type: 'compacted',
            layer: 'mid',
            droppedMessages: before - messages.length,
            groups: cut.groups,
            downgraded: cut.downgraded,
            freedTokens: cut.freedTokens,
            keptFrom: cut.keptFrom,
            recovered: cut.recovered,
            trigger,
            target,
          });
        }
      }
      const calls: ToolCall[] = [];
      // stepText / stepThinking 是回合层的变量（见 commitStep 注释）：上一步在出口处
      // 已经把它们交付并清空，这里直接复用，不能再声明一次把外层遮掉。
      let providerError: { code: string; message: string } | undefined;
      let providerRetryable = false;
      /** 服务商给的结束原因；'length'/'max_tokens' 意味着这一步是被拦腰截断的。 */
      let stepStopReason: string | undefined;

      // 瞬态故障重试：429/5xx/网络抖动最多再试 2 次（退避 1s/3s，429 尊重 Retry-After）。
      // 已经向用户吐过字节（正文/思考）就绝不重试——重发会让半截回复重复出现。
      let attempt = 0;
      for (;;) {
        modelCalls++;
        const callStarted = now();
        let emittedOutput = false;
        providerError = undefined;
        providerRetryable = false;
        stepStopReason = undefined;
        calls.length = 0;
        // 失败尝试可能已上报过 usage；重试前快照，重试时回滚，避免把半截用量算两遍
        const usageBefore: { tokensIn: number; tokensOut: number; cacheHitTokens: number; cacheMissTokens: number; cacheReported: boolean; contextTokens: number } =
          { tokensIn, tokensOut, cacheHitTokens, cacheMissTokens, cacheReported, contextTokens };
        try {
          for await (const ev of deps.provider.stream(request, input.signal)) {
            if (input.signal?.aborted) break;
            if (ev.type === 'done') stepStopReason = ev.stopReason;
            if (ev.type === 'text') {
              emittedOutput = true;
              stepText += ev.text;
              deps.emit({ type: 'text_delta', text: ev.text });
            } else if (ev.type === 'thinking') {
              emittedOutput = true;
              stepThinking += ev.text;
              deps.emit({ type: 'thinking_delta', text: ev.text });
            } else if (ev.type === 'plan') {
              // 离线推理器没有模型可以调 update_plan，计划由规划器直接给出。
              emittedOutput = true;
              publishPlan(ev.items.slice(0, 20));
              deps.emit({ type: 'plan', items: plan });
            } else if (ev.type === 'tool_call') {
              calls.push(ev.call);
            } else if (ev.type === 'usage') {
              tokensIn += ev.tokensIn;
              tokensOut += ev.tokensOut;
              // 单次调用的输入 tokens 就是这一刻的上下文占用
              contextTokens = ev.tokensIn;
              if (ev.cacheHitTokens !== undefined || ev.cacheMissTokens !== undefined) {
                cacheReported = true;
                cacheHitTokens += ev.cacheHitTokens ?? 0;
                cacheMissTokens += ev.cacheMissTokens ?? 0;
              }
              deps.emit({
                type: 'usage',
                tokensIn: ev.tokensIn,
                tokensOut: ev.tokensOut,
                durationMs: now() - callStarted,
                ...(ev.cacheHitTokens !== undefined ? { cacheHitTokens: ev.cacheHitTokens } : {}),
                ...(ev.cacheMissTokens !== undefined ? { cacheMissTokens: ev.cacheMissTokens } : {}),
              });
            }
          }
        } catch (err: any) {
          if (input.signal?.aborted || err?.name === 'AbortError') return aborted();
          // 字节流停摆：连接彻底不动了，多等一秒也不会变。它不是「调用失败」——
          // 报 error 会让界面显示红色失败并丢掉续跑检查点，而进度其实还在。
          if (err?.code === PROVIDER_STALL_CODE) return aborted('stalled');
          providerError = { code: err?.code ?? 'PROVIDER_ERROR', message: err?.message ?? '模型调用失败' };
          providerRetryable = err?.retryable === true;
          if (providerRetryable && !emittedOutput && attempt < MAX_LLM_RETRIES && !input.signal?.aborted) {
            const backoff = LLM_RETRY_BACKOFF_MS[attempt] ?? 3000;
            const delay = err?.status === 429 && typeof err?.retryAfterMs === 'number'
              ? Math.min(Math.max(err.retryAfterMs, backoff), MAX_RETRY_AFTER_MS)
              : backoff;
            attempt += 1;
            modelDurationMs += now() - callStarted;
            tokensIn = usageBefore.tokensIn;
            tokensOut = usageBefore.tokensOut;
            cacheHitTokens = usageBefore.cacheHitTokens;
            cacheMissTokens = usageBefore.cacheMissTokens;
            cacheReported = usageBefore.cacheReported;
            contextTokens = usageBefore.contextTokens;
            deps.emit({ type: 'text_delta', text: `\n[模型接口瞬态故障（${providerError.code}），${Math.round(delay / 1000)} 秒后自动重试（${attempt}/${MAX_LLM_RETRIES}）]\n` });
            await waitWithAbort(delay, input.signal);
            if (input.signal?.aborted) return aborted();
            continue;
          }
        }
        // 模型调用的耗时单独累计：tok/s 只该反映生成速度，不该被工具执行时间稀释
        modelDurationMs += now() - callStarted;
        break;
      }
      if (input.signal?.aborted) return aborted();
      if (providerError) {
        // 半截正文与思考也要交边界：调用方按 step_text/step_thinking 分段渲染，漏发会让
        // 界面里「这一步说过的话」凭空消失，而 text_delta 已经把它打在屏幕上了。
        commitStep();
        emitTurnUsage();
        deps.emit({
          type: 'error',
          code: providerError.code,
          message: providerError.message,
          retryable: providerRetryable,
          ...(providerRetryable ? { stop: 'provider_incomplete' as const } : {}),
        });
        return {
          text: finalText.trim(),
          status: 'error',
          ...(providerRetryable ? { stop: 'provider_incomplete' as const } : {}),
          usage: usageSummary(),
          steps,
          modelCalls,
          contextTokens,
          modelDurationMs,
          toolCalls: toolCount, parallelCalls,
          plan,
          error: providerError,
          compaction: compactionAccount(),
        };
      }

      if (!calls.length && stepText) {
        // 兜底：模型没走结构化 tool_calls，而是把 XML 调用写进了正文
        const rescued = rescueXmlToolCalls(stepText, (name) => Boolean((deps.getTool ?? getTool)(name)));
        if (rescued.calls.length) {
          calls.push(...rescued.calls);
          stepText = rescued.text;
          deps.emit({ type: 'text_replace', text: stepText });
        }
      }

      if (isProviderIncompleteStop(stepStopReason)) {
        commitStep();
        const message = `模型返回未完成状态（${stepStopReason}），本轮不能视为正常结束；回复「继续」可以接着处理。`;
        emitTurnUsage();
        deps.emit({ type: 'error', code: 'PROVIDER_INCOMPLETE', message, retryable: true, stop: 'provider_incomplete' });
        return {
          text: finalText.trim(),
          status: 'error',
          stop: 'provider_incomplete',
          usage: usageSummary(),
          steps,
          modelCalls,
          contextTokens,
          modelDurationMs,
          toolCalls: toolCount, parallelCalls,
          plan,
          error: { code: 'PROVIDER_INCOMPLETE', message },
        };
      }

      /**
       * 输出被 max_tokens 截断 —— 「莫名其妙就停了」的头号来源。
       *
       * 这一步的 calls 全部**不执行**：截断点通常就在工具参数里，provider 只能把残缺的
       * JSON 无法安全解析，tool_calls 不能照常执行，否则可能带着残缺参数发起操作。
       * 先自动续一次：把「你被截断了」明确回灌给它，并让它把剩下的拆小。多数情况一次就过。
       * 续一次仍然截断，说明不是「差一口气」而是这个回合的回复本身超限，再猜下去只是原地打转
       * ——这时如实报错，让上层留下可续跑的检查点。
       */
      if (isTruncatedStop(stepStopReason)) {
        truncatedSteps += 1;
        // commitStep 会清空 stepText，所以先把半截正文取出来入上下文：不带着它，
        // 模型下一轮看不到自己说到哪，会从头再说一遍，越续越长。
        const partial = stepText;
        commitStep();
        if (truncatedSteps <= MAX_TRUNCATION_RESUMES) {
          if (partial.trim()) messages.push({ role: 'assistant', content: partial });
          messages.push({
            role: 'user',
            content:
              '[系统] 你上一条回复超出了单次输出上限，在写完之前被截断了，刚才那一步没有执行。'
              + '请从被截断的地方接着做：把剩下的拆成更小的步骤，一次只发起一个工具调用，'
              + '长 SQL 与长文本尽量精简；不要重复已经说完的内容，也不要重新解释已完成的部分。',
          });
          stepText = '';
          deps.emit({
            type: 'text_delta',
            text: '\n\n[输出被截断，正在自动接着往下做]\n',
          });
          continue;
        }
        const message =
          `模型连续 ${truncatedSteps} 次把回复写到超出输出上限，仍未写完，这一步没有执行。`
          + '已完成的部分都算数；回复「继续」可以接着做，'
          + '或在 设置 → 模型能力 把「最大输出 token 数」调大一些。';
        deps.emit({ type: 'text_delta', text: `\n\n${message}\n` });
        emitTurnUsage();
        deps.emit({ type: 'error', code: 'OUTPUT_TRUNCATED', message, retryable: true, stop: 'max_output_tokens' });
        return {
          text: finalText.trim(),
          status: 'error',
          stop: 'max_output_tokens',
          usage: usageSummary(),
          steps,
          modelCalls,
          contextTokens,
          modelDurationMs,
          toolCalls: toolCount, parallelCalls,
          plan,
          error: { code: 'OUTPUT_TRUNCATED', message },
          compaction: compactionAccount(),
        };
      }

      // 正文入账交给 commitStepText（下面那一步边界），这里不再自己拼一次，否则
      // XML 兜底改写过的文本会在 finalText 里出现两遍。
      // 空响应要如实标出来：模型这一轮既没说正文也没发起工具调用，和「我说完了」不是一回事
      // ——界面拿它决定「这一步到底完成了没有」。
      if (!calls.length) return finish('done', undefined, stepText.trim() ? 'end_turn' : 'empty_response');

      // token 预算检查点：放在这里，而不是回合开头或结束时。
      // 开头还没烧 token，结束时事已做完、问也白问；只有「模型刚提出要动工具、
      // 而我们已经花超了」这一刻，问一句「还继续吗」才有意义——此时一个写操作都还没执行。
      const turnUsed = tokensIn + tokensOut;
      const turnOver = budgetExceeded(turnUsed, deps.turnTokenBudget);
      const sessionUsed = (deps.sessionTokensUsed ?? 0) + turnUsed;
      const sessionOver = budgetExceeded(sessionUsed, deps.sessionTokenBudget);
      const over =
        turnOver
          ? {
              key: 'budget:turn',
              message: budgetMessage('turn', turnUsed, deps.turnTokenBudget ?? 0),
              used: turnUsed,
              budget: deps.turnTokenBudget ?? 0,
              scope: 'turn' as const,
            }
          : sessionOver
            ? {
                key: 'budget:session',
                message: budgetMessage('session', sessionUsed, deps.sessionTokenBudget ?? 0),
                used: sessionUsed,
                budget: deps.sessionTokenBudget ?? 0,
                scope: 'session' as const,
              }
            : undefined;
      if (over) {
        if ((await askBudget(over)) === 'stop') {
          // 用户选择停：这就是用户中止（他确实点了一下），只是事由要说清是预算不是「点了停止键」。
          // 不写续跑检查点也不许诺「可以继续」——那是他自己叫的停。
          return aborted('user', `${over.message}${BUDGET_STOP_SUFFIX}`);
        }
      }

      /**
       * 口径澄清检查点（docs/28 C2）——与预算检查点同一个位置，因为判断依据相同：
       * 模型刚提出要查什么，而一个工具都还没执行。
       *
       * 为什么要问：「这个月支付金额」里的「支付金额」可能是 goods_amount_cents，
       * 也可能是 pay_cents；时间可能是 created_at 也可能是 paid_at。模型猜一个也能跑出数，
       * 但那个数未必是问的人要的数——先问一句比事后发现口径错了便宜得多。
       *
       * 得到口径后**不执行**这条提议的 SQL：它是猜着写的，带着口径重写一篇才是对的。
       * 这与截断续跑同一个套路——把那半截正文回灌，追加一条 [系统] 提示，continue。
       */
      if (deps.detectClarification && deps.requestClarification && !clarifySkipped && clarifyResumes < MAX_CLARIFY_RESUMES) {
        let detected: Clarification | undefined;
        try {
          detected = await deps.detectClarification(input, calls);
        } catch {
          detected = undefined;
        }
        const clarification = detected && !askedKeys.has(detected.key)
          ? { ...detected, id: detected.id || deps.generateId() }
          : undefined;
        if (clarification) {
          askedKeys.add(clarification.key);
          deps.emit({ type: 'clarification_required', ...clarification });
          let answer: ClarificationAnswer;
          try {
            answer = await deps.requestClarification(clarification);
          } catch {
            if (input.signal?.aborted) return aborted();
            // 宿主没能把问题送到界面上（或等答复期间连接断了）。这不是「用户拒答」，
            // 但也没有口径可用——按原意继续执行，比卡在这一步有用。
            answer = { kind: 'cancel' };
          }
          if (input.signal?.aborted) return aborted();
          deps.emit({ type: 'clarification_resolved', id: clarification.id, answer });
          const note = caliberFromAnswer(clarification, answer, clarification.options);
          if (!note) {
            // 取消，或自由输入是空的：什么都不改，照模型原意执行。取消不是失败。
            clarifySkipped = true;
          } else {
            clarifyResumes += 1;
            // 只 push 一次：usedCalibers 通常就是宿主挂进 context 的那个数组本身，
            // 再 push 一遍 context.caliberNotes 会往同一个数组塞两条同 key 口径
            // （提示词与离线钉列都会重复一遍）。没有挂上时才新建并回写。
            usedCalibers.push(note);
            if (input.context.caliberNotes !== usedCalibers) input.context.caliberNotes = usedCalibers;
            const partial = stepText;
            commitStep();
            if (partial.trim()) messages.push({ role: 'assistant', content: partial });
            messages.push({
              role: 'user',
              content:
                `[系统] 口径已由用户确认：${caliberInstruction(usedCalibers)}`
                + '刚才那一步没有执行，请按这个口径重写 SQL 并执行；不要重复询问已确认的口径。',
            });
            stepText = '';
            continue;
          }
        }
      }

      // 步骤边界：这一步的话说完了，下面就是它的工具。放在这里而不是循环末尾——
      // 工具执行期间也可能被中止，先把边界发出去，中止后界面里这段还在。
      // 思考一起交：否则它会一路累积到回合结束、整坨挂在最后一步上。
      // 先取正文再提交：commitStepText 会清空 stepText（它现在负责把正文入账到 finalText）。
      const assistantText = stepText;
      commitStep();
      messages.push({
        role: 'assistant',
        content: assistantText,
        toolCalls: calls.map((call) => ({ ...call, args: redactToolSecrets(call.args) as Record<string, unknown> })),
      });

      let planUpdatedThisStep = false;
      /**
       * 只读并发通道（docs/33 G3）：整步都是「已下发 + 只读 + 并发安全 + 直接放行」时
       * 并发跑，否则整步退回串行。并发只省等待时间，不改变任何一条调用的语义——
       * 审批、写保护、注入扫描、结果预算走的还是同一条车道。
       */
      const parallelEntries = planParallelStep(calls, request.tools);
      if (parallelEntries) {
        if (!(await runParallelStep(parallelEntries))) return aborted();
        continue;
      }
      for (const call of calls) {
        if (input.signal?.aborted) return aborted();
        toolCount++;
        const tool = (deps.getTool ?? getTool)(call.name);
        if (!tool) {
          const res = toolFailed(`未知工具：${call.name}`, 'UNKNOWN_TOOL');
          deps.emit({ type: 'tool_result', callId: call.id, tool: call.name, result: res });
          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: serializeForModel(res, undefined, resultBudget()) });
          continue;
        }
        /**
         * 目录即权限（docs/33 G2）：宿主按步重取工具目录时，被裁掉的工具不能因为模型
         * 凭空写出名字就执行。「看不见但能跑」等于把界面审计里不存在的一次写操作
         * 塞进生产库；这里如实拒绝，并告诉模型不要重复尝试。
         */
        if (deps.toolsOf && !request.tools.some((t) => t.name === call.name)) {
          const res = toolFailed(`工具 ${call.name} 不在本回合的工具目录里（当前连接引擎或权限模式不支持），不要重复调用。`, 'TOOL_NOT_AVAILABLE');
          deps.emit({ type: 'tool_result', callId: call.id, tool: call.name, result: res });
          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: serializeForModel(res, undefined, resultBudget()) });
          continue;
        }
        const engine = engineOf(call);
        const risk = resolveRisk(call, tool, engine);
        if (risk !== 'read') nonReadCalls.add(call.id);
        const described = describeCall(call);
        const summary = tool.summarize?.(call.args) ?? described.summary;
        deps.emit({ type: 'tool_call', callId: call.id, tool: call.name, args: redactToolSecrets(call.args) as Record<string, unknown>, risk, summary });

        if (call.name === 'update_plan') {
          const raw = Array.isArray(call.args.items) ? (call.args.items as Array<Record<string, unknown>>) : [];
          publishPlan(raw.slice(0, 20).map((it, i) => ({
            id: `p${i + 1}`,
            text: String(it.text ?? ''),
            status: it.status === 'done' || it.status === 'doing' ? it.status : 'todo',
          })));
          deps.emit({ type: 'plan', items: plan });
          toolsSincePlan = 0;
          planUpdatedThisStep = true;
          const res: ToolResult = { ok: true, summary: `计划已更新（${plan.length} 项）`, data: { items: plan }, meta: { durationMs: 0 } };
          deps.emit({ type: 'tool_result', callId: call.id, tool: call.name, result: res });
          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: serializeForModel(res, undefined, resultBudget()) });
          continue;
        }

        const verdict = evaluatePermission(
          risk,
          permissionScopeOf(engine),
          call,
          injectionSuspect ? { injectionSuspect: true } : undefined,
        );
        // 按环境策略收窄的动因（docs/28 C1 第 5 项）：exposed so the dialog can show
        // 「本次由 prod 策略要求确认」. 同步调用 applyEnvironmentPolicy 无需重复判断风险。
        const policyNarrowed = verdict === 'ask' && !injectionSuspect
          ? applyEnvironmentPolicy(risk, permissionScopeOf(engine), call)
          : { narrowed: false };

        if (verdict === 'deny') {
          const res = permissionDenied(input.mode, input.connectionReadonly);
          deps.emit({ type: 'tool_result', callId: call.id, tool: call.name, result: res });
          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: serializeForModel(res, undefined, resultBudget()) });
          continue;
        }

        if (verdict === 'ask') {
          const approvalId = deps.generateId();
          // 影响面只在需要审批（且非只读）时才算：读操作不估算，避免额外开销；
          // 预估失败返回 undefined，审批单显示「无法预估」，绝不阻塞审批。
          const impact = deps.estimateImpact && !input.connectionReadonly
            ? await deps.estimateImpact(call, risk, input)
            : undefined;
          /**
           * 写操作预演（docs/33 G4）：只在真要问人的那一刻算——此时一个写操作都还没执行，
           * 而审批人马上要签字。读结构与采样行都由宿主带阈值和超时，算不出来就不带预演区，
           * 绝不因为预演失败而卡住审批。
           */
          const preview = deps.previewApproval && risk !== 'read'
            ? await deps.previewApproval(call, risk, input).catch(() => undefined)
            : undefined;
          const approvalReason = injectionSuspect
            ? '本回合读取到的内容疑似包含提示注入指令，写操作已取消免审并改为逐次确认。'
            : policyNarrowed.policyReason
              ? `本次由${policyNarrowed.policyReason}`
              : undefined;

          // 计划级审批（docs/28 C1 第 4 项）：本回合写/破坏性调用累计 ≥ 3 时，
          // 从这一步开始附带计划摘要。只影响展示与「批准非破坏性」的临时放权。
          if (risk !== 'read') {
            const known = writtenThisTurn.some((w) => w.tool === call.name && w.summary === summary && w.risk === risk);
            if (!known) writtenThisTurn.push({ tool: call.name, risk, summary });
          }
          const plan = writtenThisTurn.length >= 3
            ? {
                planId: `plan:${turnId}`,
                index: writtenThisTurn.length,
                total: writtenThisTurn.length,
                steps: writtenThisTurn.map((w) => ({ tool: w.tool, risk: w.risk, destructive: w.risk === 'destructive', summary: w.summary })),
              }
            : undefined;

          // 审批疲劳（docs/28 C1 第 6 项）：本回合已确认 ≥5 次后，后续审批带疲劳标记，
          // UI 给出非阻塞提示并可跳转策略设置；只提示，不强制。
          const fatigued = approvalsThisTurn >= 5;

          const planNonDestructiveApproved = plan && planApprovedOnce.has(plan.planId) && risk !== 'destructive';
          if (planNonDestructiveApproved) {
            // 计划级「批准非破坏性」已放权：本步非破坏性直接执行，不弹窗。
            // 与 session/always 免审同级，但只对本回合、只对非破坏性生效；
            // 不推 approval_required 就不会闪「等待授权」状态。破坏性步骤继续走 else 的 ask。
            // 用户只确认过计划一次，本步不再占用疲劳计数。
          } else {
            deps.emit({
              type: 'approval_required',
              approvalId,
              call: { tool: call.name, args: redactToolSecrets(call.args) as Record<string, unknown>, risk, summary: described.summary, sql: described.sql, ...(impact ? { impact } : {}), ...(preview ? { preview } : {}), ...(approvalReason ? { reason: approvalReason } : {}) },
              expiresIn: 5 * 60 * 1000,
              ...(plan ? { plan } : {}),
              ...(fatigued ? { fatigued } : {}),
            });
            let decision: ApprovalDecision;
            try {
              decision = await deps.requestApproval({
                id: approvalId,
                call: { ...call, args: redactToolSecrets(call.args) as Record<string, unknown> },
                risk,
                summary: described.summary,
                sql: described.sql,
                ...(impact ? { impact } : {}),
                ...(preview ? { preview } : {}),
                ...(approvalReason ? { reason: approvalReason } : {}),
                ...(plan ? { plan } : {}),
                ...(fatigued ? { fatigued } : {}),
                expiresAt: now() + 5 * 60 * 1000,
              });
            } catch {
              if (input.signal?.aborted) return aborted();
              decision = { decision: 'deny', scope: 'once' };
            }
            if (input.signal?.aborted) return aborted();
            deps.emit({ type: 'approval_resolved', approvalId, decision: decision.decision, scope: decision.scope, ...(decision.planId ? { planId: decision.planId } : {}), ...(decision.timedOut ? { timedOut: true } : {}) });
            approvalsThisTurn += 1;
            if (decision.decision === 'deny') {
              const res = approvalDenied();
              deps.emit({ type: 'tool_result', callId: call.id, tool: call.name, result: res });
              messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: serializeForModel(res, undefined, resultBudget()) });
              continue;
            }
            // 「批准本计划中的非破坏性步骤」：只对本回合、只对非破坏性生效。
            if (decision.planId && plan && decision.planId === plan.planId) planApprovedOnce.add(plan.planId);
            const sig = toolSignature(call, signatureScope);
            if (decision.scope === 'session') input.sessionAllowed?.add(sig);
            if (decision.scope === 'always') input.alwaysAllowed?.add(sig);
          }
        }

        let res: ToolResult;
        try {
          res = await deps.executeTool(call, input.signal ?? new AbortController().signal);
        } catch (err: any) {
          if (input.signal?.aborted || err?.name === 'AbortError') return aborted();
          res = toolFailed(err?.message ?? '工具执行失败');
        }
        if (input.signal?.aborted) return aborted();
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: modelContentFor(call, deliverResult(call, res), planUpdatedThisStep) });
      }
    }

    if (!finalText) {
      finalText = maxSteps === 0 ? '本回合已结束。' : '已达到本次最大工具步数（' + maxSteps + '），工具结果尚未由模型收尾。可以回复「继续」接着处理。';
      deps.emit({ type: 'text_delta', text: finalText });
    }
    const error = {
      code: 'MAX_STEPS',
      message: `已达到本次最大工具步数（${maxSteps}），最后一步的工具结果尚未由模型消费。`,
    };
    emitTurnUsage();
    deps.emit({ type: 'error', ...error, retryable: false, stop: 'max_steps' });
    return {
      text: finalText.trim(),
      status: 'error',
      stop: 'max_steps',
      usage: usageSummary(),
      steps,
      modelCalls,
      contextTokens,
      modelDurationMs,
      toolCalls: toolCount, parallelCalls,
      plan,
      error,
      compaction: compactionAccount(),
    };
  }
}

export type { AgentEvent, Risk };
