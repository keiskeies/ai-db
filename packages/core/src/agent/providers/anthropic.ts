import type { JsonSchema, LlmProvider, ProviderEvent, ProviderMessage, ProviderRequest, ToolCall } from '../types';
import { joinUrl, mapHttpError, normalizeCacheUsage, parseToolArguments, ProviderError, providerStreamError, readResponseText, readSse, resolveStallMs, watchRequestStall } from './common';
import { DEFAULT_MAX_OUTPUT_TOKENS } from './profile';

/**
 * Prompt cache 能力位。
 * - `anthropic`：官方端点，主动下发 `cache_control` 断点（官方不会自动缓存前缀，不下发就永远 0 命中）。
 * - `auto`：兼容网关/第三方中转，服务端可能自带隐式缓存，这里不猜、不发断点。
 * - `none`：显式关闭。
 */
export type AnthropicCacheMode = 'anthropic' | 'auto' | 'none';

export interface AnthropicConfig {
  apiKey?: string;
  baseUrl: string;
  model: string;
  maxTokens?: number;
  /** 流式停摆阈值（毫秒）；0 关闭。 */
  stallMs?: number;
  /** 显式覆盖缓存能力；不填按 baseUrl 域名判定。 */
  promptCache?: AnthropicCacheMode;
}

/**
 * 只有官方域才默认下发断点：兼容网关对未知字段可能直接 400，
 * 而且不少中转会把 `cache_control` 静默丢掉——静默丢掉只是没收益，400 却是整条回合失败。
 */
export function resolveAnthropicCacheMode(baseUrl: string | undefined, override?: AnthropicCacheMode): AnthropicCacheMode {
  if (override) return override;
  try {
    const host = new URL(baseUrl || 'https://api.anthropic.com').hostname.toLowerCase();
    return host === 'api.anthropic.com' || host.endsWith('.anthropic.com') || host === 'anthropic.com' ? 'anthropic' : 'auto';
  } catch {
    return 'auto';
  }
}

/** 服务商明确拒绝 `cache_control` 字段：这是能力问题，不是请求问题，降级重发一次即可。 */
export function isCacheControlRejection(err: unknown): boolean {
  const status = (err as { status?: number } | undefined)?.status;
  if (status !== 400 && status !== 422) return false;
  return /cache_control|cache_control\.|prompt caching|invalid `?cache/i.test(String((err as Error | undefined)?.message ?? ''));
}

/** 官方只认 `{"type":"ephemeral"}`（5 分钟 TTL）；1 小时 TTL 需要额外权限位，这里不用。 */
interface AnthropicCacheControl {
  type: 'ephemeral';
}

type AnthropicBlock =
  | { type: 'text'; text: string; cache_control?: AnthropicCacheControl }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string }; cache_control?: AnthropicCacheControl }
  | { type: 'tool_use'; id: string; name: string; input: unknown; cache_control?: AnthropicCacheControl }
  | { type: 'tool_result'; tool_use_id: string; content: string; cache_control?: AnthropicCacheControl };

interface AnthropicTool {
  name: string;
  description: string;
  input_schema: JsonSchema;
  cache_control?: AnthropicCacheControl;
}

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicBlock[];
}

export function toAnthropicMessages(messages: ProviderMessage[]): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      if (msg.images?.length) {
        const blocks: AnthropicBlock[] = msg.images.map((image) => ({
          type: 'image' as const,
          source: { type: 'base64' as const, media_type: image.mime, data: image.base64 },
        }));
        if (msg.content) blocks.push({ type: 'text', text: msg.content });
        out.push({ role: 'user', content: blocks });
        continue;
      }
      const last = out[out.length - 1];
      if (last && last.role === 'user' && typeof last.content === 'string') {
        last.content = `${last.content}\n\n${msg.content}`;
      } else {
        out.push({ role: 'user', content: msg.content });
      }
      continue;
    }
    if (msg.role === 'assistant') {
      const blocks: AnthropicBlock[] = [];
      if (msg.content) blocks.push({ type: 'text', text: msg.content });
      for (const call of msg.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
      }
      out.push({ role: 'assistant', content: blocks.length ? blocks : msg.content });
      continue;
    }
    const block: AnthropicBlock = { type: 'tool_result', tool_use_id: msg.toolCallId, content: msg.content };
    const last = out[out.length - 1];
    if (last && last.role === 'user' && Array.isArray(last.content) && last.content.every((b) => b.type === 'tool_result')) {
      last.content.push(block);
    } else {
      out.push({ role: 'user', content: [block] });
    }
  }
  return out;
}

const EPHEMERAL = { type: 'ephemeral' } as const;

/**
 * 给消息序列的最后一个内容块打缓存断点。
 *
 * 只打一处、且打在尾部：回合内消息是追加式的，尾部断点让下一步能按 0.1x 读回上一步的
 * 全部前缀。打在中间（例如每条 user 上）会让缓存写入跟着正文一起涨。
 */
export function markAnthropicCacheBreakpoint(messages: AnthropicMessage[]): void {
  const last = messages[messages.length - 1];
  if (!last) return;
  if (typeof last.content === 'string') {
    // 空正文不允许写成内容块（服务商 400），也无需缓存。
    if (last.content) last.content = [{ type: 'text', text: last.content, cache_control: EPHEMERAL }];
    return;
  }
  const at = last.content.length - 1;
  if (at < 0) return;
  last.content[at] = { ...last.content[at], cache_control: EPHEMERAL };
}

/** 请求体组装单独成函数：缓存断点的形状要能被单测钉死，不能只在联网时才被验证。 */
export function buildAnthropicBody(
  req: ProviderRequest,
  opts: { model: string; maxTokens: number; temperature: number; thinking?: number; cache: boolean },
): Record<string, unknown> {
  const tools: AnthropicTool[] = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
  // 工具目录的断点打在最后一枚：缓存前缀是 tools → system → messages 的顺序。
  if (opts.cache && tools.length) tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: EPHEMERAL };
  const messages = toAnthropicMessages(req.messages);
  if (opts.cache) markAnthropicCacheBreakpoint(messages);
  return {
    model: opts.model,
    max_tokens: opts.maxTokens,
    temperature: opts.temperature,
    ...(opts.thinking ? { thinking: { type: 'enabled', budget_tokens: opts.thinking } } : {}),
    system: opts.cache && req.system ? [{ type: 'text', text: req.system, cache_control: EPHEMERAL }] : req.system,
    messages,
    ...(tools.length ? { tools } : {}),
    stream: true,
  };
}

export class AnthropicProvider implements LlmProvider {
  id = 'anthropic';
  label = 'Anthropic';
  /** 断点被服务商拒绝后置位：本实例后续请求不再下发，避免每条消息都先撞一次 400。 */
  private cacheBroken = false;
  constructor(private cfg: AnthropicConfig) {}

  async *stream(req: ProviderRequest, signal?: AbortSignal): AsyncGenerator<ProviderEvent> {
    if (!this.cfg.apiKey) throw new ProviderError('缺少 Anthropic API Key', { code: 'NO_API_KEY' });
    const budget = req.reasoning ? Number(req.reasoning.value) : NaN;
    const thinking = Number.isFinite(budget) && budget >= 1024 ? Math.floor(budget) : undefined;
    // 兜底值 = 设置页写着的那个默认档位，不再另有一个界面上看不见的 4096。
    const requested = req.maxTokens ?? this.cfg.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    const stallMs = resolveStallMs(this.cfg.stallMs);
    const cacheCapable = resolveAnthropicCacheMode(this.cfg.baseUrl, this.cfg.promptCache) === 'anthropic' && !this.cacheBroken;
    // 只看响应头阶段的静默；拿到头之后交给 readSse 逐块判定
    let requestWatch = watchRequestStall(signal, stallMs);
    try {
      let res!: Response;
      for (let attempt = 0; ; attempt++) {
        const withCache = cacheCapable && attempt === 0;
        const watch = requestWatch;
        res = await fetch(joinUrl(this.cfg.baseUrl, '/v1/messages'), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': this.cfg.apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(buildAnthropicBody(req, {
            model: this.cfg.model,
            // 开启 thinking 时 max_tokens 必须大于 budget_tokens，且不接受 temperature 调整。
            maxTokens: thinking ? Math.max(requested, thinking + 1024) : requested,
            temperature: thinking ? 1 : (req.temperature ?? 0.2),
            ...(thinking ? { thinking } : {}),
            cache: withCache,
          })),
          signal: watch.signal,
        }).catch((err) => {
          // 停摆阈值是被 abort(reason) 触发的，err 可能只是 AbortError，真因在 signal.reason 上
          const reason = watch.signal?.reason;
          if (reason instanceof ProviderError) throw reason;
          if (err?.name === 'AbortError') throw err;
          throw new ProviderError(`无法连接模型接口：${err.message}`, { code: 'PROVIDER_NETWORK', retryable: true });
        });
        if (res.ok) break;
        const body = res.body ? await readResponseText(res.body, { signal: watch.signal, stallMs }) : '';
        const err = mapHttpError(res.status, body, res.headers.get('retry-after'));
        // 断点被拒：关掉能力位，用同一条请求不带断点重发一次。400 不计费，重发不会双倍扣钱。
        if (withCache && isCacheControlRejection(err)) {
          this.cacheBroken = true;
          watch.dispose();
          if (signal?.aborted) throw err;
          requestWatch = watchRequestStall(signal, stallMs);
          continue;
        }
        throw err;
      }
      requestWatch.clear();
      if (!res.body) throw providerStreamError('模型接口未返回流式响应');

      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let stopReason: string | undefined;
      let terminated = false;
      const pending = new Map<number, { id: string; name: string; json: string; input: unknown }>();

      /**
       * Anthropic 的 input_tokens 不含缓存部分：
       * 真实输入 = input_tokens + cache_read_input_tokens（命中）+ cache_creation_input_tokens（写入，按未命中计）。
       * 只取 input_tokens 会让输入 token 严重偏低，上下文占比和成本都会失真。
       */
      const absorbUsage = (usage: any): void => {
        if (!usage || typeof usage !== 'object') return;
        if (typeof usage.input_tokens === 'number') inputTokens = usage.input_tokens;
        if (typeof usage.output_tokens === 'number') outputTokens = usage.output_tokens;
        if (typeof usage.cache_read_input_tokens === 'number') cacheReadTokens = usage.cache_read_input_tokens;
        if (typeof usage.cache_creation_input_tokens === 'number') cacheWriteTokens = usage.cache_creation_input_tokens;
      };

      for await (const frame of readSse(res.body, { stallMs })) {
        if (!frame.data || frame.data === '[DONE]') continue;
        let evt: any;
        try {
          evt = JSON.parse(frame.data);
        } catch {
          throw providerStreamError('模型接口返回了无效的 SSE JSON');
        }
        if (!evt || typeof evt !== 'object' || Array.isArray(evt)) throw providerStreamError('模型接口返回了无效的 SSE 事件');
        switch (evt.type) {
          case 'message_start':
            absorbUsage(evt.message?.usage);
            break;
          case 'content_block_start':
            if (evt.content_block?.type === 'tool_use') {
              if (pending.has(evt.index)) throw providerStreamError('Anthropic 工具块在闭合前重复开始');
              pending.set(evt.index, { id: evt.content_block.id, name: evt.content_block.name, json: '', input: evt.content_block.input ?? {} });
            } else if (evt.content_block?.type === 'text' && evt.content_block.text) {
              yield { type: 'text', text: evt.content_block.text };
            }
            break;
          case 'content_block_delta': {
            const delta = evt.delta;
            if (delta?.type === 'text_delta' && delta.text) yield { type: 'text', text: delta.text };
            else if (delta?.type === 'thinking_delta' && delta.thinking) yield { type: 'thinking', text: delta.thinking };
            else if (delta?.type === 'input_json_delta') {
              const slot = pending.get(evt.index);
              if (!slot) throw providerStreamError('Anthropic 在工具块外返回了工具参数增量');
              slot.json += delta.partial_json ?? '';
            }
            break;
          }
          case 'content_block_stop': {
            const slot = pending.get(evt.index);
            if (slot) {
              const args = slot.json.trim()
                ? parseToolArguments(slot.json, 'Anthropic', slot.name)
                : slot.input;
              if (!args || typeof args !== 'object' || Array.isArray(args)) {
                throw providerStreamError(`Anthropic 返回的工具 ${slot.name} 参数必须是 JSON 对象`);
              }
              yield { type: 'tool_call', call: { id: slot.id, name: slot.name, args: args as Record<string, unknown> } };
              pending.delete(evt.index);
            }
            break;
          }
          case 'message_delta':
            // message_delta 的 usage 是累计输出，同时可能补充缓存统计
            absorbUsage(evt.usage);
            if (evt.delta?.stop_reason) stopReason = evt.delta.stop_reason;
            break;
          case 'message_stop':
            if (pending.size) throw providerStreamError('Anthropic 在 message_stop 前仍有未闭合的工具 JSON');
            if (!stopReason) throw providerStreamError('Anthropic 流缺少 stop_reason');
            terminated = true;
            break;
          case 'error':
            throw new ProviderError(evt.error?.message ?? '模型错误', { code: 'PROVIDER_STREAM', retryable: true });
          default:
            break;
        }
        if (terminated) break;
      }
      if (!terminated) throw providerStreamError('模型流意外 EOF，缺少 message_stop 终止事件');
      // 输入总量要把缓存命中/写入都算进来，缓存字段仅在服务商真的返回时才上报
      const totalIn = inputTokens + cacheReadTokens + cacheWriteTokens;
      const cache =
        cacheReadTokens > 0 || cacheWriteTokens > 0
          ? normalizeCacheUsage(totalIn, cacheReadTokens, inputTokens + cacheWriteTokens)
          : {};
      yield { type: 'usage', tokensIn: totalIn, tokensOut: outputTokens, ...cache };
      yield { type: 'done', stopReason: stopReason! };
    } catch (err) {
      const reason = requestWatch.signal?.reason;
      if (reason instanceof ProviderError) throw reason;
      throw err;
    } finally {
      requestWatch.dispose();
    }
  }
}

export function __test_toAnthropicMessages(messages: ProviderMessage[]): AnthropicMessage[] {
  return toAnthropicMessages(messages);
}

export function __test_toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, name, args };
}
