import type { ModelPricing, ModelProfile, ModelTrait } from '../types';

/**
 * 用量里能拿来算钱的部分。
 *
 * 只统计数量，不碰内容：token 文本自始至终不进这个函数，也不进任何事件负载
 * （docs/28 C7 验收第 3 条）。
 */
export interface TokenUsageLike {
  tokensIn: number;
  tokensOut: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
}

export interface TokenCost {
  amount: number;
  /** 用户在模型档案里填的币种代码；留空时为空串，格式化时不硬加符号。 */
  currency: string;
  /**
   * 缓存命中的 token 被按输入单价计了——即没配「缓存读单价」。
   * 这个数字因此偏高，界面必须在提示里说明，不能让它看起来像精确账单。
   */
  cacheAtFullPrice: boolean;
}

/** 归一化后的单价：缺失项补 0，字段类型不再带 undefined，算账处不必到处兜底。 */
interface NormalizedPricing {
  currency: string;
  inputPer1M: number;
  outputPer1M: number;
  cacheReadPer1M?: number;
}

function finiteOrNull(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** 档案里的单价：负数与非有限值一律当作没填，避免一个坏数字毁掉整条账单。 */
export function pricingOf(profile: ModelProfile | undefined): NormalizedPricing | undefined {
  const pricing = profile?.pricing;
  if (!pricing) return undefined;
  const input = finiteOrNull(pricing.inputPer1M);
  const output = finiteOrNull(pricing.outputPer1M);
  if (input === undefined && output === undefined) return undefined;
  return {
    currency: typeof pricing.currency === 'string' ? pricing.currency.trim() : '',
    inputPer1M: input ?? 0,
    outputPer1M: output ?? 0,
    cacheReadPer1M: finiteOrNull(pricing.cacheReadPer1M),
  };
}

/** 是否贵到要显示成本：一个单价都没填就没得算，界面这一格直接不出现。 */
export function hasPricing(profile: ModelProfile | undefined): boolean {
  return pricingOf(profile) !== undefined;
}

/**
 * 按用量估一次成本；没填单价时返回 undefined（而不是 0）。
 *
 * 返回 undefined 是这条链路上唯一的诚实出口：0 会被读成「这次没花钱」，
 * 而真实原因往往是没人填过单价。调用方（状态条、设置页）都按「缺省即不显示」处理。
 */
export function estimateTokenCost(usage: TokenUsageLike, pricing: ModelPricing | undefined): TokenCost | undefined {
  const price = pricingOf({ pricing });
  if (!price) return undefined;
  const tokensIn = Math.max(0, usage.tokensIn || 0);
  const tokensOut = Math.max(0, usage.tokensOut || 0);
  // 只有服务商真报过缓存统计才按命中拆价；没报过时全部按输入单价算。
  const cacheHit = Math.min(tokensIn, Math.max(0, usage.cacheHitTokens ?? 0));
  const cacheRead = price.cacheReadPer1M;
  const inputAmount =
    ((tokensIn - cacheHit) * price.inputPer1M + cacheHit * (cacheRead ?? price.inputPer1M)) / 1_000_000;
  const outputAmount = (tokensOut * price.outputPer1M) / 1_000_000;
  return {
    amount: inputAmount + outputAmount,
    currency: price.currency,
    cacheAtFullPrice: cacheHit > 0 && cacheRead === undefined,
  };
}

const CURRENCY_SIGNS: Record<string, string> = {
  USD: '$',
  CNY: '¥',
  RMB: '¥',
  EUR: '€',
  JPY: '¥',
  GBP: '£',
  HKD: 'HK$',
  TWD: 'NT$',
};

export function currencySign(currency: string): string {
  if (!currency) return '';
  const key = currency.trim().toUpperCase();
  return CURRENCY_SIGNS[key] ?? `${key} `;
}

/**
 * 账单文案。小额永远不显示成 `¥0.00`——那读起来就是「免费」，
 * 于是不足一分钱的回合统一写成 `<¥0.01`。
 */
export function formatTokenCost(cost: TokenCost | undefined): string {
  if (!cost) return '';
  const sign = currencySign(cost.currency);
  const amount = cost.amount;
  if (amount <= 0) return `${sign}0`;
  if (amount < 0.01) return `<${sign}0.01`;
  if (amount < 100) return `${sign}${amount.toFixed(2)}`;
  return `${sign}${Math.round(amount).toLocaleString('en-US')}`;
}

/** 预算是否已用满。没设预算（0/未填）永远为假——关闭的开关不该拦截任何东西。 */
export function budgetExceeded(used: number, budget: number | undefined): boolean {
  const limit = finiteOrNull(budget);
  return limit !== undefined && limit > 0 && used >= limit;
}

/**
 * 预算事由的中文模板。runtime 用它拼事件，界面用它当 tr() 的键——
 * 两边共用一份，才不会 runtime 改了措辞、英文界面从此匹配不上模式。
 */
export const BUDGET_MESSAGES = {
  turn: '本回合已用 {0} tokens，超出单回合预算 {1}。',
  session: '本会话累计已用 {0} tokens，超出单会话预算 {1}。',
} as const;

/** 用户选择「停止本回合」时追加的事由后缀。 */
export const BUDGET_STOP_SUFFIX = '已按你的选择停止。';

/**
 * 把带占位符的模板变成整句匹配器：占位符处允许任意已填内容，整句必须严丝合缝。
 *
 * 占位符那一段必须用**捕获组**连起来：界面拿 `exec(text).slice(1)` 当 tr() 的变量，
 * 非捕获组会让每组都是空，插值时数字被换成空串，英文界面就渲染成
 * 「本回合已用 tokens，超出单回合预算 。」——两个数字凭空消失。
 * 这里刻意用贪婪的 `(.+)` 而不是懒惰版：token 数里会出现 `.`（如 `1.0k`），
 * 懒惰匹配会在第一个点就截断，把 `1.0k` 拆成 `1` 和 `0k`。数字里不含中文标点，
 * 贪婪分词正好落在真正的分隔处。
 */
function templateMatcher(template: string): RegExp {
  const body = template
    .split(/\{\d\}/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('(.+)');
  return new RegExp(`^${body}$`);
}

export function budgetMessage(scope: keyof typeof BUDGET_MESSAGES, used: number, budget: number): string {
  return BUDGET_MESSAGES[scope]
    .replace('{0}', formatTokensCompact(used))
    .replace('{1}', formatTokensCompact(budget));
}

/**
 * runtime 拼出来的预算事由 → 带占位符的模板键，界面拿去 tr()。
 * 单独导出是因为中止横幅要在弹窗关掉之后仍然说清「是预算停的，不是模型断了」。
 */
export function budgetSummaryPatterns(): Array<[RegExp, string]> {
  const out: Array<[RegExp, string]> = [];
  for (const template of Object.values(BUDGET_MESSAGES)) {
    // 先长后短：捕获组是贪婪的，「…预算 1.0k。已按你的选择停止。」也会被不带后缀的
    // 模式整句收下（那一组顺手吞掉「1.0k。已按你的选择停止」）。短模式排前面，
    // 停止事由会被还原成不带后缀的那句，「是你叫的停」这半句就地消失。
    out.push([templateMatcher(template + BUDGET_STOP_SUFFIX), template + BUDGET_STOP_SUFFIX]);
    out.push([templateMatcher(template), template]);
  }
  return out;
}

/** 只有「停止」事由算数：超限本身只是弹了个询问，用户选继续时回合并没有中断。 */
export function isBudgetStopReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return Object.values(BUDGET_MESSAGES).some((template) => templateMatcher(`${template}${BUDGET_STOP_SUFFIX}`).test(reason));
}

/** 预算进度（0-1，可超过 1）；没设预算返回 undefined。 */
export function budgetRatio(used: number, budget: number | undefined): number | undefined {
  const limit = finiteOrNull(budget);
  if (limit === undefined || limit <= 0) return undefined;
  return used / limit;
}

/**
 * 模型选择器上的能力标签。
 *
 * 「适合快速问答」「适合代码」是人在设置里声明的——模型自己不会说；
 * 「适合长上下文」从已填的上下文窗口推导，免得同一个事实要用户再勾一遍、
 * 然后和窗口数字互相打脸。
 */
export const LONG_CONTEXT_MIN_TOKENS = 128_000;

export function modelTraits(profile: ModelProfile | undefined): ModelTrait[] {
  const traits: ModelTrait[] = [];
  if ((profile?.contextWindow ?? 0) >= LONG_CONTEXT_MIN_TOKENS) traits.push('long_context');
  for (const trait of profile?.traits ?? []) {
    if (trait !== 'long_context' && !traits.includes(trait)) traits.push(trait);
  }
  return traits;
}

/** 与界面同口径的 token 缩写（1.2k / 237M），预算提示与状态条共用一个取整规则。 */
export function formatTokensCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)}M`;
}
