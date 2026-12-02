import type { AgentSettings, ModelInputModality, ModelProfile, ModelReasoningTier } from '../../types';

/** 界面可选的推理档位标识；服务商自定义档位（如 deepseek 的 xhigh）也允许直接填。 */
export const TIER_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;

/** 新建一个支持推理的模型时的默认档位表；value 为空即「关闭思考」（不发送该参数）。 */
export const DEFAULT_REASONING_TIERS: ModelReasoningTier[] = [
  { level: 'off', value: '' },
  { level: 'low', value: 'low' },
  { level: 'medium', value: 'medium' },
  { level: 'high', value: 'high' },
];

/**
 * 上下文窗口扣除输出与系统提示词后，留给历史消息的估算余量。
 *
 * 这里的值是**兜底**：能实测到 system + 工具 schema 的真实 token 时（见 `promptTokensOf`），
 * 一律用实测值。固定 8000 在窄库上够用，在几十张表展开列 + 能力目录 + 30 多个工具 schema
 * 的宽库上会被吃穿，于是历史预算被高估、压缩自认达标而请求仍顶穿窗口。
 */
const PROMPT_RESERVE_TOKENS = 8000;
const MIN_HISTORY_TOKENS = 4000;

/** 实测占用只在「是个正数」时才顶掉兜底值；undefined / 0 / NaN 一律退回固定余量。 */
function promptReserveOf(measured: number | undefined): number {
  return Number.isFinite(measured) && (measured as number) > 0 ? Math.floor(measured as number) : PROMPT_RESERVE_TOKENS;
}

/**
 * 没填模型档案时的默认档位。这两个数**同时是**设置页输入框的占位文案与预填值
 * （`SettingsModal` 用它们做 `defaultValue`）：界面上写出来的数，就是实际参与计算的数。
 *
 * 「显示一个值、实际用另一个值」这种分裂本身是坑：以前这里是「没声明窗口 = 不设限」，
 * 各处退回互不相同的死值（结果预算 16000 字符、输出 4096、压缩线 48000），而设置页的
 * `256K` 只是提示文字、不参与任何计算。结果是最常见的状态——接了个不自报窗口的网关、
 * 没人手填档案——恰好拿不到中途压缩（`midContextTokenBudget` 返回 0 = 关闭），
 * 长回合只能一路顶到服务商硬报超限。
 *
 * 自检：改这两个数时，设置页的占位文案与预填值由它们算出，会自动跟着变；
 * `packages/core/src/agent/providers/models.ts` 里**探测到的**值优先于这里。
 */
export const DEFAULT_CONTEXT_WINDOW = 256 * 1024; // 262144，与设置页的 256K 一致
export const DEFAULT_MAX_OUTPUT_TOKENS = 32 * 1024; // 32768，与设置页的 32K 一致

/** 接受 262144 / "256K" / "1M" 三种写法，无法解析时返回 undefined。 */
export function parseTokenSize(input: string | number | undefined): number | undefined {
  if (typeof input === 'number') return Number.isFinite(input) && input > 0 ? Math.floor(input) : undefined;
  const text = (input ?? '').toString().trim().replace(/[,\s]/g, '');
  if (!text) return undefined;
  const matched = text.match(/^(\d+(?:\.\d+)?)([km])?$/i);
  if (!matched) return undefined;
  const value = Number(matched[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const unit = matched[2]?.toLowerCase();
  const factor = unit === 'k' ? 1024 : unit === 'm' ? 1024 * 1024 : 1;
  return Math.floor(value * factor);
}

export function formatTokenSize(tokens: number | undefined): string {
  if (!tokens || !Number.isFinite(tokens)) return '';
  if (tokens % (1024 * 1024) === 0) return `${tokens / (1024 * 1024)}M`;
  if (tokens % 1024 === 0) return `${tokens / 1024}K`;
  if (tokens >= 1024 * 1024) return `${(tokens / (1024 * 1024)).toFixed(1)}M`;
  return `${tokens}`;
}

export function getModelProfile(agent: AgentSettings, model = agent.model): ModelProfile | undefined {
  if (!model) return undefined;
  return agent.modelProfiles?.[model];
}

/** 返回新的 settings（不可变更新，供界面直接塞进 form state）。 */
export function withModelProfile(agent: AgentSettings, model: string, profile: ModelProfile): AgentSettings {
  const next = { ...(agent.modelProfiles ?? {}) };
  if (model) next[model] = profile;
  return { ...agent, modelProfiles: next };
}

export function withoutModelProfile(agent: AgentSettings, model: string): AgentSettings {
  const next = { ...(agent.modelProfiles ?? {}) };
  delete next[model];
  return { ...agent, modelProfiles: next, reasoningTier: undefined };
}

export function inputsOf(profile?: ModelProfile): ModelInputModality[] {
  return profile?.inputs?.length ? profile.inputs : ['text'];
}

export function supportsInput(profile: ModelProfile | undefined, modality: ModelInputModality): boolean {
  return inputsOf(profile).includes(modality);
}

/** 当前选中的档位；未配置推理、选了 off 或 value 为空时返回 undefined，表示不下发任何推理参数。 */
export function activeReasoningTier(agent: AgentSettings, profile = getModelProfile(agent)): ModelReasoningTier | undefined {
  if (!profile?.reasoning || !profile.reasoningTiers?.length) return undefined;
  const level = agent.reasoningTier;
  if (!level || level === 'off') return undefined;
  const tier = profile.reasoningTiers.find((item) => item.level === level);
  return tier?.value?.trim() ? tier : undefined;
}

/**
 * 实际下发给服务商的 max_tokens：模型档案优先，没填就是设置页写着的那个默认值。
 * 这里不返回 undefined——返回 undefined 等于「由 provider 兜底」，而 provider 的兜底
 * 是另一个数，界面上看不见。一个数只在一个地方定义。
 */
export function maxOutputTokensOf(agent: AgentSettings, profile = getModelProfile(agent)): number {
  const value = profile?.maxOutputTokens;
  return value && value > 0 ? Math.floor(value) : DEFAULT_MAX_OUTPUT_TOKENS;
}

/** 生效的上下文窗口：档案声明优先，没填按默认档位算（= 设置页预填的 256K）。 */
export function contextWindowOf(profile: ModelProfile | undefined): number {
  const value = profile?.contextWindow;
  return value && value > 0 ? Math.floor(value) : DEFAULT_CONTEXT_WINDOW;
}

/**
 * 压缩阈值的默认百分比，也是设置页那个输入框的预填值。导出去给界面当默认值用，
 * 界面与预算计算共用同一个数。
 */
export const DEFAULT_COMPACTION_PERCENT = 70;

/**
 * 触发线占「窗口 − 输出 − 提示词」的比例。1.0 = 阈值就是触发线：设置页写 80%、
 * 200K 窗口，那么历史吃到约 160K 时动手，与用户在界面上读到的那句话字面一致。
 */
const TRIGGER_SHARE = 1.0;
/**
 * 目标线占触发线的比例，也就是**滞回**：压到触发线的 78% 才算完，而不是压到刚好低于
 * 触发线。两边相等的实现（业界也有这么做的）会在下一轮立刻再次越线，压缩事件连成一片，
 * 每次都要重新提交整个提示词，缓存全废。
 */
const TARGET_SHARE = 0.78;
/** 触发线的地板（历史口径）：小窗口上也要留出「压得动一轮」的空间，见 contextBudgetCore 的注释。 */
const MIN_TRIGGER_TOKENS = MIN_HISTORY_TOKENS * 2;

/** 生效的压缩阈值百分比：没填或填了非正数按默认档。 */
export function compactionPercentOf(agent: AgentSettings): number {
  const percent = agent.compactionThreshold;
  return Number.isFinite(percent) && percent > 0 ? Math.min(100, percent) : DEFAULT_COMPACTION_PERCENT;
}

/**
 * 两条压缩线唯一的计算处。
 *
 * `trigger` 是**触发线**：当前上下文（提示词 + 历史）超过它就动手压缩，中途压缩与
 * 跨轮压缩共用这一条。`target` 是**目标线**：压完之后历史要落在这条线以下，
 * 于是 `historyTokenBudget < midContextTokenBudget` 是结构保证，不是巧合。
 *
 * 以前两条线各算各的——跨轮按百分比、中途写死 0.9——阈值调到 86%（200K 窗口）时
 * 目标线反超触发线，压缩自己追不上自己，每轮都压但每轮都还超。
 *
 * 地板 `MIN_TRIGGER_TOKENS` 是给极小窗口的：窗口扣完输出与提示词只剩几千时，
 * 按百分比算出的触发线会低于历史地板（4000），历史永远「已达标」而中途永远「已超载」。
 * 这种窗口本来跑不动长回合，这里的取值只保证两条线不打架、且压缩仍会动手。
 */
export function contextLinesOf(options: {
  contextWindow?: number;
  maxOutputTokens?: number;
  percent?: number;
  promptTokens?: number;
}): { room: number; percent: number; trigger: number; target: number } {
  const window = contextWindowOf(options);
  const output = options.maxOutputTokens && options.maxOutputTokens > 0 ? Math.floor(options.maxOutputTokens) : DEFAULT_MAX_OUTPUT_TOKENS;
  const room = Math.max(0, window - output - promptReserveOf(options.promptTokens));
  const percent = Number.isFinite(options.percent) && (options.percent as number) > 0
    ? Math.min(100, options.percent as number)
    : DEFAULT_COMPACTION_PERCENT;
  const trigger = Math.max(MIN_TRIGGER_TOKENS, Math.floor(room * TRIGGER_SHARE * (percent / 100)));
  const target = Math.min(
    Math.max(MIN_HISTORY_TOKENS, Math.floor(trigger * TARGET_SHARE)),
    Math.max(MIN_HISTORY_TOKENS, trigger - MIN_HISTORY_TOKENS),
  );
  return { room, percent, trigger, target };
}

/**
 * 中途压缩用的三条数：提示词占用、触发线、目标线，全部换算到**总占用**口径。
 *
 * `contextLinesOf` 的两条线建立在 `room = 窗口 − 输出 − 提示词` 上，量的是历史；而
 * runtime 每次模型调用真正发出去的是「提示词 + 历史」。把带提示词的占用拿去比历史线，
 * 等于把提示词罚了两次：一次在 room 里、一次在比较值里。宽库 + 满工具目录时提示词
 * 能到 10 万 token，256K 窗口 70% 阈值下历史预算被算成 1 token，一次压缩就把整段历史
 * 删光（2026-12-02 回归核查查出）。这里把两条线各自加回同一个提示词，两边口径一致：
 *
 *  - 比较：`used = prompt + 历史` 越过 `trigger`；
 *  - 目标：历史裁到 `target − prompt`，即 `contextLinesOf().target` 本身。
 *
 * 地板也一并说明：`contextLinesOf` 的 `MIN_TRIGGER_TOKENS` 地板是给历史的，加回提示词后
 * 触发线仍是「提示词 + 至少 8000 历史」，不会出现「第一条历史还没落窗就喊超载」。
 *
 * 加回的是 `room` 实际扣掉的那个数（`promptReserveOf`：实测值，或没实测时的 8000 兜底），
 * 不是另一个来源的估计——两边用不同的数就等于把口径错位换个地方重新引入。
 */
export function contextLinesForModel(options: {
  contextWindow?: number;
  maxOutputTokens?: number;
  percent?: number;
  promptTokens?: number;
}): { promptTokens: number; room: number; percent: number; trigger: number; target: number } {
  const lines = contextLinesOf(options);
  const prompt = promptReserveOf(options.promptTokens);
  return {
    promptTokens: prompt,
    room: lines.room,
    percent: lines.percent,
    // 地板（MIN_TRIGGER_TOKENS）在小窗口上会顶到「窗口 − 输出 − 提示词」之上，这是故意的：
    // 房间不够时两条线只是「压得动一轮」的兜底，不是承诺能发出去的负载。
    trigger: lines.trigger + prompt,
    target: lines.target + prompt,
  };
}

/**
 * 历史消息的 token 预算 = 目标线。
 *
 * 「压缩阈值」按「占上下文窗口的百分比」解释（compactionThreshold 存 0-100，默认 70）：
 * 随窗口自动缩放——32K 模型约 8K，1M 模型约 566K，同一次设置跨模型有效，
 * 不再为每个模型手调一个写死的 token 数。窗口没填时用 DEFAULT_CONTEXT_WINDOW，
 * 口径和声明了窗口完全一致。
 *
 * `promptTokens` 传实测的 system + 工具 schema 占用（`promptTokensOf`），窗口才不会
 * 被高估；不传则退回固定余量。
 */
export function historyTokenBudget(agent: AgentSettings, profile = getModelProfile(agent), promptTokens?: number): number {
  return contextLinesOf({
    contextWindow: contextWindowOf(profile),
    maxOutputTokens: maxOutputTokensOf(agent, profile),
    percent: compactionPercentOf(agent),
    promptTokens,
  }).target;
}

/**
 * schema 段在「窗口 − 输出 − 提示词余量」里允许占的比例。
 *
 * 这里是提示词侧唯一的「schema 多大」策略：分档决定哪些表值得展开，这个比例只当
 * 天花板。留 0.35 是因为 system 段还要装历史、业务上下文、记忆与 brief，全给 schema
 * 会把 historyTokenBudget 的空间吃光（两者共用同一个窗口）。
 */
const SCHEMA_ROOM_SHARE = 0.35;
/** 极小窗口的下限：再挤也要装得下若干表名，否则模型完全看不见这个库。 */
const MIN_SCHEMA_TOKENS = 1200;

/**
 * schema 段的 token 上限。窗口/输出没填时按默认档位算——不再有「0 = 不设限」这一档，
 * 因为「不设限」在提示词侧等于「按旧的固定档办」，而固定档不认识 256K 这个默认值。
 * 与 historyTokenBudget / midContextTokenBudget 共用同一套余量常量，避免两处口径不一致。
 */
export function schemaTokenBudget(options: { contextWindow?: number; maxOutputTokens?: number; promptTokens?: number }): number {
  const room = contextLinesOf(options).room;
  if (room <= 0) return MIN_SCHEMA_TOKENS;
  return Math.max(MIN_SCHEMA_TOKENS, Math.floor(room * SCHEMA_ROOM_SHARE));
}

/**
 * 单条工具结果预算的参数：占剩余空间的份额 + 上下限 + token→字符折算率。
 * 预算本身见下面的 modelResultCharBudget。
 */
const RESULT_SHARE = 0.3;
/** 下限：再挤也要给够一次像样的取样，否则小窗口模型完全读不到数据。 */
const MIN_RESULT_CHARS = 6000;
/** 上限：单条结果再大模型也读不进去，而且序列化本身会拖慢回合。 */
const MAX_RESULT_CHARS = 200000;
/** token→字符的折算率，取保守值（中英混排 + JSON 语法字符）。 */
const CHARS_PER_TOKEN = 3;

/**
 * 单条工具结果的字符预算。
 *
 * 之前是写死的 16000 字符：200K 窗口的模型也只喂 16K，一次 JOIN 出来的宽表被砍掉大半，
 * 模型只能反复补问；128K 的本地小模型用同一个值又偏大，几步就把窗口挤爆。
 * 现在按「窗口 − 输出 − 提示词 − 历史已用」算出剩余空间，取其中一部分给单条结果：
 * 开局宽松，越跑越紧，天然和上下文占用联动。窗口没填按 DEFAULT_CONTEXT_WINDOW 算——
 * 这也是「填了 256K 档案」和「什么都没填」必须得到同一个预算的原因，否则设置页上
 * 写着的数字就只是装饰。
 *
 * 口径：`usedTokens` 是 runtime 的**总占用**（提示词 + 历史，见 ContextPressure），
 * 而 `room` 里已经扣过提示词，所以这里要先把提示词那份从 used 里退出来再减——否则
 * 同一笔钱扣两遍。256K 窗口 + 10 万 token 提示词（宽库 + 满工具目录）下，双扣会把
 * 剩余额度直接算成负数，整回合每条结果都只给 MIN_RESULT_CHARS，表现为「明明窗口很空
 * 却动不动截断」（2026-12-02 回归核查查出，与中途压缩那条是同一个洞）。
 */
export function modelResultCharBudget(options: { contextWindow?: number; usedTokens?: number; maxOutputTokens?: number; promptTokens?: number }): number {
  const used = Number.isFinite(options.usedTokens) ? Math.max(0, options.usedTokens ?? 0) : 0;
  const room = contextLinesOf(options).room;
  const left = room - Math.max(0, used - promptReserveOf(options.promptTokens));
  if (left <= 0) return MIN_RESULT_CHARS;
  return Math.min(MAX_RESULT_CHARS, Math.max(MIN_RESULT_CHARS, Math.floor(left * RESULT_SHARE * CHARS_PER_TOKEN)));
}

/**
 * 长工具回合的中途压缩触发线 = **历史**口径的 `contextLinesOf().trigger`。
 *
 * 宿主别用它：runtime 比较的是「提示词 + 历史」，要的是**总占用**口径，用这条会双扣
 * 提示词（见 contextLinesForModel）。这里保留是为了「线程有多高」这个历史口径本身，
 * 以及下面那条「没填档案也总开着」的断言。
 * runtime 在「真实 tokensIn 与本地估算取较大者」超过它时压缩最早的工具往返。
 *
 * 窗口没填按 DEFAULT_CONTEXT_WINDOW 算，于是这一手**总是开着**。以前它把「没声明窗口」
 * 当成 0 = 关闭，而没声明恰恰是最常见的配置，于是长回合唯一的自保机制在最需要它的
 * 配置下失效，只能等服务商硬报 context 超限。
 *
 * 比例来自 `compactionThreshold`（以前这里写死 0.9，与设置页无关），目标线由同一个
 * 百分比推出并严格低于它，因此跨轮与中途两条路径不会互相追不上。
 */
export function midContextTokenBudget(contextWindow: number | undefined, maxOutputTokens?: number, options?: { percent?: number; promptTokens?: number }): number {
  return contextLinesOf({ contextWindow, maxOutputTokens, ...options }).trigger;
}

