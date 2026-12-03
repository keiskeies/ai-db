import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  AnthropicProvider,
  buildAnthropicBody,
  isCacheControlRejection,
  markAnthropicCacheBreakpoint,
  resolveAnthropicCacheMode,
} from '../src/agent/providers/anthropic';
import type { ProviderEvent, ProviderRequest } from '../src/agent/types';

/**
 * Prompt cache 断点回归（docs/33 G1）。
 *
 * 断点只在真实请求里生效，靠联调验证既贵又不可重复，所以这里把「请求体形状」与
 * 「被拒后的降级」都用假 fetch 钉死：官方端点发断点、兼容端不发、400 只重发一次
 * 且第二次一定不带断点。
 */

const req = (over: Partial<ProviderRequest> = {}): ProviderRequest => ({
  system: 'You are AiDB Agent. Rules: never invent schema.',
  messages: [{ role: 'user', content: '这个月支付金额多少' }],
  tools: [
    { name: 'run_sql', description: 'Run SQL', inputSchema: { type: 'object', properties: { sql: { type: 'string' } } } },
    { name: 'inspect_schema', description: 'Inspect schema', inputSchema: { type: 'object', properties: {} } },
  ],
  ...over,
});

function sse(frames: string): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({ start(controller) { controller.enqueue(encoder.encode(frames)); controller.close(); } }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

const okStream = (text = 'Hi'): string => [
  'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"cache_read_input_tokens":4096,"output_tokens":0}}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
  `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":${JSON.stringify(text)}}}\n\n`,
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join('');

async function collect(iterable: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

/** 记录每次 fetch 的请求体，便于断言「第几次发/不发断点」。 */
const originalFetch = globalThis.fetch;
afterEach(() => { (globalThis as any).fetch = originalFetch; });

function mockFetch(responses: Array<() => Response>): { bodies: any[]; calls: number } {
  const state = { bodies: [] as any[], calls: 0 };
  (globalThis as any).fetch = async (_url: string, init: any) => {
    state.calls += 1;
    state.bodies.push(JSON.parse(init.body));
    const next = responses[Math.min(state.calls - 1, responses.length - 1)];
    return next();
  };
  return state;
}

const provider = (baseUrl: string, extra: Record<string, unknown> = {}) =>
  new AnthropicProvider({ apiKey: 'k', baseUrl, model: 'claude-sonnet-4', ...extra });

test('能力位：官方域发断点，其它端点交给服务端自己缓存', () => {
  assert.equal(resolveAnthropicCacheMode('https://api.anthropic.com'), 'anthropic');
  assert.equal(resolveAnthropicCacheMode('https://api.anthropic.com/v1'), 'anthropic');
  assert.equal(resolveAnthropicCacheMode('https://my-proxy.example.com/anthropic'), 'auto');
  assert.equal(resolveAnthropicCacheMode('https://api.openai.com/v1'), 'auto');
  assert.equal(resolveAnthropicCacheMode(undefined), 'anthropic');
  assert.equal(resolveAnthropicCacheMode('not a url'), 'auto');
  // 显式覆盖永远优先于域名判定
  assert.equal(resolveAnthropicCacheMode('https://api.anthropic.com', 'none'), 'none');
  assert.equal(resolveAnthropicCacheMode('https://gateway.internal/v1', 'anthropic'), 'anthropic');
});

test('请求体：开断点时 tools 末枚 / system / 消息尾部各一处，关断点时一处都不留', () => {
  const on = buildAnthropicBody(req(), { model: 'm', maxTokens: 1024, temperature: 0.2, cache: true });
  const onJson = JSON.stringify(on);
  assert.equal((on.system as any[]).length, 1);
  assert.equal((on.system as any[])[0].cache_control.type, 'ephemeral');
  const tools = on.tools as any[];
  assert.equal(tools[0].cache_control, undefined);
  assert.equal(tools[tools.length - 1].cache_control.type, 'ephemeral');
  const messages = on.messages as any[];
  const tail = messages[messages.length - 1].content;
  assert.equal(Array.isArray(tail) ? tail[tail.length - 1].cache_control?.type : undefined, 'ephemeral');
  // 只有三处断点：多余的断点会把写入费按块叠上去
  assert.equal(onJson.split('"cache_control"').length - 1, 3);

  const off = JSON.stringify(buildAnthropicBody(req(), { model: 'm', maxTokens: 1024, temperature: 0.2, cache: false }));
  assert.equal(off.includes('cache_control'), false);
  const offSystem = buildAnthropicBody(req(), { model: 'm', maxTokens: 1024, temperature: 0.2, cache: false }).system;
  assert.equal(typeof offSystem, 'string', '不发断点时保持原来的字符串形状');
});

test('尾部断点：多轮消息只标最后一条，空正文不产生内容块', () => {
  const body = buildAnthropicBody(
    req({ messages: [{ role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'q2' }] }),
    { model: 'm', maxTokens: 1024, temperature: 0.2, cache: true },
  );
  const messages = body.messages as any[];
  const marked = messages.filter((m) => typeof m.content === 'string' ? false : m.content.some((b: any) => b.cache_control));
  assert.equal(marked.length, 1);
  assert.equal(marked[0].content[0].text, 'q2');

  const empty = [{ role: 'assistant', content: '' } as any];
  markAnthropicCacheBreakpoint(empty);
  assert.equal(typeof empty[0].content, 'string', '空正文不能被包成空 text 块，服务商按 400 处理');
});

test('官方端点：请求带断点，且缓存统计照常上报', async () => {
  const calls = mockFetch([() => sse(okStream())]);
  const events = await collect(provider('https://api.anthropic.com').stream(req()));
  assert.equal(calls.calls, 1);
  assert.equal(JSON.stringify(calls.bodies[0]).includes('cache_control'), true);
  assert.equal(events.some((e) => e.type === 'text' && e.text === 'Hi'), true);
  const usage = events.find((e) => e.type === 'usage') as any;
  assert.equal(usage.cacheHitTokens, 4096, '命中量必须继续进账，否则设置页的命中率永远是 0');
});

test('兼容网关：一处断点都不发，行为与改造前一致', async () => {
  const calls = mockFetch([() => sse(okStream())]);
  await collect(provider('https://gateway.internal/v1').stream(req()));
  assert.equal(calls.calls, 1);
  assert.equal(JSON.stringify(calls.bodies[0]).includes('cache_control'), false);
});

test('断点被拒：关掉能力位重发一次，后续回合不再尝试', async () => {
  const reject = () => new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'system.0.cache_control: extra fields not permitted' } }), { status: 400, headers: { 'content-type': 'application/json' } });
  const calls = mockFetch([reject, () => sse(okStream('ok'))]);
  const p = provider('https://api.anthropic.com');
  const events = await collect(p.stream(req()));
  assert.equal(calls.calls, 2, '只允许重发一次');
  assert.equal(JSON.stringify(calls.bodies[0]).includes('cache_control'), true);
  assert.equal(JSON.stringify(calls.bodies[1]).includes('cache_control'), false);
  assert.equal(events.some((e) => e.type === 'text' && e.text === 'ok'), true);

  // 能力位已被记住：下一条消息不必再撞一次 400
  const more = mockFetch([() => sse(okStream('again'))]);
  await collect(p.stream(req()));
  assert.equal(more.calls, 1);
  assert.equal(JSON.stringify(more.bodies[0]).includes('cache_control'), false);
});

test('其它 400 不触发降级重发', async () => {
  const calls = mockFetch([() => new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'model not found' } }), { status: 400, headers: { 'content-type': 'application/json' } })]);
  await assert.rejects(() => collect(provider('https://api.anthropic.com').stream(req())), /400/);
  assert.equal(calls.calls, 1);
});

test('降级判定只认 400/422 且文案提到 cache_control', () => {
  assert.equal(isCacheControlRejection(Object.assign(new Error('x.0.cache_control: not allowed'), { status: 400 })), true);
  assert.equal(isCacheControlRejection(Object.assign(new Error('prompt caching is not available'), { status: 422 })), true);
  assert.equal(isCacheControlRejection(Object.assign(new Error('cache_control unsupported'), { status: 500 })), false);
  assert.equal(isCacheControlRejection(Object.assign(new Error('model not found'), { status: 400 })), false);
});

test('请求体：带 thinking 时 max_tokens 抬到预算之上，且断点与它互不干扰', () => {
  const plain = buildAnthropicBody(req(), { model: 'm', maxTokens: 4096, temperature: 0.2, cache: false });
  assert.equal(plain.thinking, undefined, '没给推理预算就不该出现 thinking 字段');
  assert.equal(plain.max_tokens, 4096);
  assert.equal(plain.temperature, 0.2);
  assert.equal(typeof plain.system, 'string', '关断点时 system 仍是纯字符串，请求体与改造前逐字一致');

  const think = buildAnthropicBody(req(), { model: 'm', maxTokens: 4096, temperature: 0.2, thinking: 2048, cache: true });
  assert.deepEqual(think.thinking, { type: 'enabled', budget_tokens: 2048 });
  assert.ok(Number(think.max_tokens) >= 2048 + 1024, 'Anthropic 要求 max_tokens 大于 budget_tokens');
  assert.equal(think.temperature, 0.2, 'buildAnthropicBody 只负责装配：温度锁定在调用方，流式用例里验');
  const system = think.system as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(system) && system.at(-1)?.cache_control, 'thinking 与缓存断点可以共存');
});

test('流式：推理预算与断点同时下发，且只发一次请求', async () => {
  const state = mockFetch([() => sse(okStream('好的'))]);
  await collect(provider('https://api.anthropic.com').stream(req({ maxTokens: 1024, reasoning: { level: 'high', value: '3072' } })));
  assert.equal(state.calls, 1);
  const body = state.bodies[0];
  assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 3072 });
  assert.ok(body.max_tokens >= 3072 + 1024);
  assert.ok(body.tools.at(-1).cache_control, 'thinking 回合仍然要打工具断点');
  assert.equal(body.temperature, 1, '开 thinking 时温度锁到 1（Anthropic 硬约束）');
});
