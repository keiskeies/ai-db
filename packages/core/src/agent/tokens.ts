import type { ProviderMessage } from './types';

/**
 * token 估算的唯一实现。
 *
 * 单独成模块而不是留在 prompt.ts 里，是因为 `providers/profile.ts` 也要用它把
 * 「system + 工具 schema 到底占多少」量出来（预算计算的唯一分母来源），而 prompt.ts
 * 本身已经依赖 profile.ts——放回去就是循环引用。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  return Math.ceil(cjk * 1.3 + (text.length - cjk) / 4);
}

export function estimateMessageTokens(message: ProviderMessage): number {
  const toolCalls = message.role === 'assistant' && message.toolCalls?.length
    ? estimateTokens(JSON.stringify(message.toolCalls))
    : 0;
  return 20 + estimateTokens(message.content) + toolCalls + (message.role === 'user' ? (message.images?.length ?? 0) * 1000 : 0);
}

export function estimateMessagesTokens(messages: ProviderMessage[]): number {
  return messages.reduce((total, message) => total + estimateMessageTokens(message), 0);
}

/** 工具定义的可估算形状：provider 请求里的 `tools` 与工具注册表共有 name/description/inputSchema。 */
type ToolShape = { name: string; description: string; inputSchema?: unknown };

/**
 * 每步请求里除历史消息之外的固定开销：system 段 + 工具 schema。
 *
 * 这两块不进 `messages`，压缩压不到它们，但确实占窗口。以前预算按固定 8000 预留，
 * 宽库（几十张表展开列）+ 能力目录 + 30 多个工具 schema 会吃穿它，于是历史预算被高估：
 * 压缩自认达标，请求仍顶穿窗口，最后由服务商硬报 context 超限。这里量真实值。
 */
export function promptTokensOf(system: string | undefined, tools: readonly ToolShape[] | undefined): number {
  const systemTokens = estimateTokens(system ?? '');
  const toolTokens = tools?.length
    ? estimateTokens(tools.map((tool) => `${tool.name}\n${tool.description}\n${JSON.stringify(tool.inputSchema ?? {})}`).join('\n'))
    : 0;
  // 每条工具调用还有少量协议开销（角色标记、JSON 骨架），按 8 token/条估。
  return systemTokens + toolTokens + (tools?.length ?? 0) * 8;
}
