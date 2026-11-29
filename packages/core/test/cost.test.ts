import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LONG_CONTEXT_MIN_TOKENS,
  BUDGET_MESSAGES,
  budgetExceeded,
  budgetMessage,
  budgetRatio,
  budgetSummaryPatterns,
  currencySign,
  estimateTokenCost,
  formatTokenCost,
  formatTokensCompact,
  hasPricing,
  isBudgetStopReason,
  modelTraits,
} from '../src/agent/cost';
import type { ModelProfile } from '../src/types';

test('预算事由模板能被界面原样认回来', () => {
  const turn = budgetMessage('turn', 1_234, 1_000);
  assert.equal(turn, '本回合已用 1.2k tokens，超出单回合预算 1.0k。');
  // 界面用这些模式把 runtime 拼好的句子还原成 tr() 的键：模板改了措辞也要能对上
  const patterns = budgetSummaryPatterns();
  assert.equal(patterns.length, 4, '回合/会话 × 询问/停止 四种事由');
  for (const text of [turn, budgetMessage('session', 900, 500), `${turn}已按你的选择停止。`]) {
    assert.ok(patterns.some(([pattern]) => pattern.test(text)), `认不出：${text}`);
  }
  // 还原成 tr() 的键时，占位符那两段必须是捕获组：界面拿 exec(text).slice(1) 当变量，
  // 非捕获组会让变量为空，英文界面就渲染成「本回合已用 tokens，超出单回合预算 。」
  const turnPattern = patterns.find(([, key]) => key === BUDGET_MESSAGES.turn)?.[0];
  assert.deepEqual(turnPattern?.exec(turn)?.slice(1), ['1.2k', '1.0k'], '两个数字必须原样取回');
  // 停止后缀那条必须排在前面被命中，否则贪婪捕获会把「。已按你的选择停止」并进数字里。
  const stopped = `${turn}已按你的选择停止。`;
  const stoppedHit = patterns.find(([pattern]) => pattern.test(stopped));
  assert.equal(stoppedHit?.[1], `${BUDGET_MESSAGES.turn}已按你的选择停止。`, '停止事由要带后缀');
  assert.deepEqual(stoppedHit?.[0].exec(stopped)?.slice(1), ['1.2k', '1.0k'], '停止事由也要保住数字');
  assert.equal(isBudgetStopReason(`${turn}已按你的选择停止。`), true);
  assert.equal(isBudgetStopReason(budgetMessage('turn', 1, 1)), false, '只是超限提示，不是用户叫的停');
  assert.equal(isBudgetStopReason('用户中止'), false);
  assert.equal(isBudgetStopReason(undefined), false);
});

test('unknown pricing yields no cost instead of a fake zero', () => {
  // 验收②：没填单价就不能出现「¥0」这种读起来像免费的读数
  assert.equal(estimateTokenCost({ tokensIn: 1000, tokensOut: 500 }, undefined), undefined);
  assert.equal(estimateTokenCost({ tokensIn: 1000, tokensOut: 500 }, {}), undefined);
  assert.equal(formatTokenCost(undefined), '');
  assert.equal(hasPricing(undefined), false);
  assert.equal(hasPricing({}), false);
  assert.equal(hasPricing({ pricing: { inputPer1M: 3 } }), true);
});

test('a declared free model still costs zero and prints ¥0', () => {
  // 0 与「没填」是两件事：填 0 是声明不要钱，这里就该老老实实显示 0
  const cost = estimateTokenCost({ tokensIn: 1000, tokensOut: 500 }, { currency: 'CNY', inputPer1M: 0, outputPer1M: 0 });
  assert.ok(cost);
  assert.equal(cost.amount, 0);
  assert.equal(formatTokenCost(cost), '¥0');
});

test('cost sums input and output by their own unit prices', () => {
  const cost = estimateTokenCost({ tokensIn: 1_000_000, tokensOut: 500_000 }, { currency: 'USD', inputPer1M: 3, outputPer1M: 15 });
  assert.ok(cost);
  assert.equal(Number(cost.amount.toFixed(4)), 3 + 7.5);
  assert.equal(formatTokenCost(cost), '$10.50');
});

test('cache-hit tokens are billed at the cache read price', () => {
  const usage = { tokensIn: 1_000_000, tokensOut: 0, cacheHitTokens: 500_000 };
  const withCachePrice = estimateTokenCost(usage, { currency: 'USD', inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3 });
  assert.ok(withCachePrice);
  assert.equal(Number(withCachePrice.amount.toFixed(4)), 1.5 + 0.15);
  assert.equal(withCachePrice.cacheAtFullPrice, false);

  const withoutCachePrice = estimateTokenCost(usage, { currency: 'USD', inputPer1M: 3, outputPer1M: 15 });
  assert.ok(withoutCachePrice);
  // 没配缓存读单价：按输入单价算，数字偏高，靠 cacheAtFullPrice 让界面说明这一点
  assert.equal(Number(withoutCachePrice.amount.toFixed(4)), 3);
  assert.equal(withoutCachePrice.cacheAtFullPrice, true);
});

test('cache hit never exceeds the input tokens it claims to explain', () => {
  // 服务商报表不一致时（命中数大于输入数），多出来的部分不能变成负数成本
  const cost = estimateTokenCost({ tokensIn: 100, tokensOut: 0, cacheHitTokens: 900 }, { currency: 'USD', inputPer1M: 10 });
  assert.ok(cost);
  assert.equal(Number(cost.amount.toFixed(6)), 0.001);
});

test('negative or non-finite prices are ignored', () => {
  assert.equal(estimateTokenCost({ tokensIn: 1, tokensOut: 1 }, { inputPer1M: -5, outputPer1M: Number.NaN }), undefined);
  assert.equal(hasPricing({ pricing: { inputPer1M: -1 } }), false);
  // 一个坏数字不该毁掉整条账单：另一项仍然照算
  const cost = estimateTokenCost({ tokensIn: 1_000_000, tokensOut: 1_000_000 }, { inputPer1M: -1, outputPer1M: 2 });
  assert.ok(cost);
  assert.equal(Number(cost.amount.toFixed(4)), 2);
});

test('small amounts print as under one cent, never as zero', () => {
  const cost = estimateTokenCost({ tokensIn: 1_000, tokensOut: 0 }, { currency: 'USD', inputPer1M: 3 });
  assert.ok(cost);
  assert.equal(formatTokenCost(cost), '<$0.01');
  assert.equal(formatTokenCost({ amount: 1234.56, currency: 'USD', cacheAtFullPrice: false }), '$1,235');
});

test('currency sign falls back to the code, never to a dollar', () => {
  assert.equal(currencySign('usd'), '$');
  assert.equal(currencySign('CNY'), '¥');
  assert.equal(currencySign('SGD'), 'SGD ');
  assert.equal(currencySign(''), '');
  assert.equal(formatTokenCost({ amount: 1.5, currency: 'SGD', cacheAtFullPrice: false }), 'SGD 1.50');
});

test('budget with no limit never trips', () => {
  assert.equal(budgetExceeded(999_999, undefined), false);
  assert.equal(budgetExceeded(999_999, 0), false);
  assert.equal(budgetRatio(999_999, 0), undefined);
  assert.equal(budgetExceeded(100, 100), true);
  assert.equal(budgetExceeded(99, 100), false);
  assert.equal(budgetRatio(150, 100), 1.5);
});

test('long context is derived from the window, other traits are declared', () => {
  assert.deepEqual(modelTraits({ contextWindow: LONG_CONTEXT_MIN_TOKENS }), ['long_context']);
  assert.deepEqual(modelTraits({ contextWindow: 32_000 }), []);
  // 已声明 long_context 也只出现一次，且不与窗口推导结果打架
  assert.deepEqual(modelTraits({ contextWindow: 200_000, traits: ['long_context', 'code'] }), ['long_context', 'code']);
  assert.deepEqual(modelTraits({ contextWindow: 8_000, traits: ['fast_qa', 'code'] }), ['fast_qa', 'code']);
  // 窗口不够长时，光靠勾选不能冒充「适合长上下文」
  assert.deepEqual(modelTraits({ contextWindow: 8_000, traits: ['long_context'] }), []);
});

test('token compaction keeps one rounding rule across the UI', () => {
  assert.equal(formatTokensCompact(0), '0');
  assert.equal(formatTokensCompact(-5), '0');
  assert.equal(formatTokensCompact(999), '999');
  assert.equal(formatTokensCompact(1_234), '1.2k');
  assert.equal(formatTokensCompact(237_000_000), '237M');
  assert.equal(formatTokensCompact(12_345_000), '12M');
  assert.equal(formatTokensCompact(1_234_000), '1.2M');
});

test('a profile with a price renders traits and cost independently', () => {
  const profile: ModelProfile = { contextWindow: 200_000, traits: ['code'], pricing: { currency: 'CNY', inputPer1M: 2, outputPer1M: 8 } };
  assert.deepEqual(modelTraits(profile), ['long_context', 'code']);
  const cost = estimateTokenCost({ tokensIn: 1_000_000, tokensOut: 1_000_000 }, profile.pricing);
  assert.equal(formatTokenCost(cost), '¥10.00');
});
