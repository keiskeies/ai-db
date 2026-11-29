import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { estimateTokenCost, formatTokenCost, formatTokensCompact, modelTraits } from '@aidb/core';

/**
 * 成本与预算的界面不变量（docs/28 C7）：
 *
 * 1) 成本是「算出来的派生值」，不落库。单价改了成本立刻跟着变，也就不存在
 *    「库里那份旧金额」与账单互相打脸的问题。没有单价时这一格必须整块消失。
 * 2) 预算以 token 计而不是金额：单价可能压根没填，而预算要在填单价之前就能拦。
 * 3) 超限是暂停不是掐断：走审批通道，按钮写成「停止本回合 / 继续本回合」，
 *    并且不展示 SQL 与 args JSON——那既不是工具入参，也只会让人误判成要执行什么。
 * 4) 只统计数量：预算负载里只能是数字，不能顺路把问题文本、SQL 塞进事件里。
 */

const here = dirname(fileURLToPath(import.meta.url));
// test/ → desktop/ → apps/ → 仓库根
const root = resolve(here, '../../..');
const source = (rel: string) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n'); // autocrlf 工作区是 CRLF，源码断言按 LF 写

const panel = source('apps/desktop/src/components/AgentPanel.tsx');
const settings = source('apps/desktop/src/components/SettingsModal.tsx');
const host = source('apps/gateway/src/agentHost.ts');
const runtime = source('packages/core/src/agent/runtime.ts');
const styles = source('apps/desktop/src/styles/app.css');

const statsBlock = panel.slice(panel.indexOf('function ComposerStats('), panel.indexOf('function MiniTable('));

test('成本读数按会话累计口径现算，开关与缺价都让它整块消失', () => {
  assert.match(statsBlock, /estimateTokenCost\(\{ tokensIn, tokensOut, cacheHitTokens: cacheHit \}, pricing\)/, '成本必须按「会话累计 + 运行中回合」这一份口径算');
  assert.match(statsBlock, /showCost === false \? undefined : estimateTokenCost/, '设置里关掉就完全不算（而不是算完再藏起来）');
  assert.match(statsBlock, /costText \? \(/, '没有单价 → 空串 → 这一格不渲染，绝不显示 ¥0');
  assert.match(panel, /pricing=\{profile\?\.pricing\}/, '单价取当前模型的档案，不写死任何服务商报价');
  assert.ok(!/costAmount|totalCost =/.test(host), '网关不存金额字段：成本不落库，避免与改价后的账单对不上');
});

test('未配缓存读单价时说明成本偏高', () => {
  assert.match(statsBlock, /cacheAtFullPrice/, '缓存命中按输入单价计时要如实说明');
  const cost = estimateTokenCost({ tokensIn: 1_000_000, tokensOut: 0, cacheHitTokens: 500_000 }, { currency: 'CNY', inputPer1M: 2, outputPer1M: 8 });
  assert.equal(cost?.cacheAtFullPrice, true);
  assert.equal(formatTokenCost(cost), '¥2.00');
  const cheaper = estimateTokenCost({ tokensIn: 1_000_000, tokensOut: 0, cacheHitTokens: 500_000 }, { currency: 'CNY', inputPer1M: 2, outputPer1M: 8, cacheReadPer1M: 0.4 });
  assert.equal(formatTokenCost(cheaper), '¥1.20');
});

test('本回合与累计分两格读数：回合那格只在真有量时才出现', () => {
  // 「本回合预计成本」和「本会话累计成本」是两件事：session 存的是累计，
  // 回合成本只能用回合自己的量算，否则一个空回合会显示整段会话的金额。
  // 运行中取 live、收尾后取定格值：live 随回合收尾清掉，单次调用的回合里
  // 那格数字若只挂 live 就只存在一帧，等于没有这个功能。
  assert.match(statsBlock, /const turnUsage = running \? live : lastTurnUsage;/);
  assert.match(statsBlock, /const turnTotal = \(turnUsage\?\.tokensIn \?\? 0\) \+ \(turnUsage\?\.tokensOut \?\? 0\);/);
  assert.match(statsBlock, /estimateTokenCost\(\{ tokensIn: turnUsage\?\.tokensIn \?\? 0, tokensOut: turnUsage\?\.tokensOut \?\? 0, cacheHitTokens: turnUsage\?\.cacheHitTokens \?\? 0 \}, pricing\)/);
  assert.match(statsBlock, /const turnCostText = turnTotal > 0 \? formatTokenCost\(turnCost\) : '';/, '空回合不显示成本，避免把累计值当回合值');
  assert.match(statsBlock, /turnCostText \? \(/, '没有单价 → 空串 → 回合那格也不渲染');
  assert.match(statsBlock, /data-testid="composer-turn-cost"/);
  assert.match(statsBlock, /data-testid="composer-cost"/);
  assert.match(panel, /turnTokenBudget=\{settings\.agent\.turnTokenBudget\}/, '回合预算要真接到状态条，不然设置里的输入框是摆设');
  // 定格值按会话归属：切到别的会话不能把上一会话的「上一回合」带过来
  assert.match(panel, /s\.agentLastTurnUsage\?\.sessionId === s\.agentSessionId/, '定格用量只在同一会话内生效');
  const turnUsageCase = source('apps/desktop/src/store.ts');
  assert.match(turnUsageCase, /case 'turn_usage':[\s\S]{0,900}agentLastTurnUsage: \{/, 'turn_usage 事件要顺手定格回合用量');
});

test('预算格只在填了预算时出现，用满后转超限态', () => {
  assert.match(statsBlock, /const budgetRatio = \(sessionTokenBudget \?\? 0\) > 0 && total > 0/, '未设预算（0/未填）不画进度，避免一个假的 0%');
  assert.match(statsBlock, /data-testid="composer-budget"/);
  assert.match(statsBlock, /const turnBudgetRatio = \(turnTokenBudget \?\? 0\) > 0 && turnTotal > 0/, '回合预算同样不给假的 0%');
  assert.match(statsBlock, /data-testid="composer-turn-budget"/);
  assert.match(statsBlock, /budgetRatio >= 1 \? 'over' : ''/, '用满要有可见的超限态');
  assert.match(statsBlock, /turnBudgetRatio >= 1 \? 'over' : ''/);
  assert.match(styles, /\.composer-stats \.stat-budget\.over \{ color: var\(--danger\); \}/, '超限态要有颜色，不能只靠 tooltip');
  assert.equal(formatTokensCompact(1_234), '1.2k', '状态条与预算提示共用一个取整规则');
});

test('命中率偏低才提示复用上下文，且不是每回合都念', () => {
  assert.match(panel, /const LOW_CACHE_HIT_RATIO = 0\.3;/);
  assert.match(panel, /const LOW_CACHE_HINT_MIN_TOKENS = 4000;/, '刚开场没有可复用前缀，别提示');
  assert.match(statsBlock, /cacheTotal >= LOW_CACHE_HINT_MIN_TOKENS && cacheRatio < LOW_CACHE_HIT_RATIO/);
  assert.match(statsBlock, /data-testid="composer-cache-hint"/);
});

test('预算暂停用审批通道，按钮文案是停止/继续而不是允许工具', () => {
  assert.match(panel, /const isBudgetApproval = approval\.tool === BUDGET_APPROVAL_TOOL;/);
  assert.match(panel, /tr\("停止本回合"\)/);
  assert.match(panel, /tr\("继续本回合"\)/);
  assert.match(panel, /data-testid="approval-budget-session"/);
  // 预算弹窗不讲风险徽标、不 dump args：它问的是「还继续吗」，与任何一次工具调用无关
  const modal = panel.slice(panel.indexOf('const isBudgetApproval = approval.tool'), panel.indexOf('data-testid="approval-budget-session"'));
  assert.match(modal, /\{isBudgetApproval \? null : \(\s*<div className="approval-risk">/, '预算弹窗不显示工具名与风险徽标');
  assert.match(modal, /<BudgetBlock args=/, '预算弹窗用读数条代替 args JSON');
  assert.match(panel, /data-testid="approval-budget"/);
  assert.match(panel, /预算只统计 token 数量，不读取你的问题与查询结果/, '弹窗要把「不采集内容」写在脸上');
});

test('预算负载只带数字，网关基准不重复计入本回合', () => {
  // 验收③：只统计数量。审批 args 的三个字段都是数，SQL 与问题文本一个都不进
  assert.match(host, /sessionTokensUsed: \(session\.tokensIn \?\? 0\) \+ \(session\.tokensOut \?\? 0\)/, '基准取回合开始时会话已存累计');
  assert.match(host, /turnTokenBudget: settings\.agent\.turnTokenBudget/);
  assert.match(host, /sessionTokenBudget: settings\.agent\.sessionTokenBudget/);
  const runtime = source('packages/core/src/agent/runtime.ts');
  assert.match(runtime, /const args = \{ budgetScope: over\.scope, usedTokens: over\.used, budgetTokens: over\.budget \};/, '审批 args 只有作用域与两个数量');
  assert.ok(!/budget.*userText|userText.*budget/.test(runtime), '预算判定不读用户问题文本');
});

test('设置里能填预算、开关成本、录单价与能力标签', () => {
  assert.match(settings, /setAgent\(\{ turnTokenBudget: Math\.max\(0, Math\.floor\(Number\(e\.target\.value\) \|\| 0\)\) \}\)/, '预算写进 agent 设置（浅合并即可持久化）');
  assert.match(settings, /setAgent\(\{ sessionTokenBudget: /);
  assert.match(settings, /setAgent\(\{ showCost: e\.target\.checked \}\)/);
  assert.match(settings, /data-testid="settings-turn-budget"/);
  assert.match(settings, /data-testid="settings-session-budget"/);
  assert.match(settings, /data-testid="settings-show-cost"/);
  assert.match(settings, /data-testid="model-pricing-input"/);
  assert.match(settings, /data-testid="model-pricing-cache"/);
  assert.match(settings, /程序不抓价目表/, '要说明单价是用户自填的声明值：抓页面会随改版悄悄失真');
});

test('预算停止在弹窗关掉后仍留在回合记录里', () => {
  // 中止横幅走的是同一套 core 模板：界面不重抄措辞，runtime 改了文案也不会漏出半句中文
  assert.match(panel, /\.\.\.budgetSummaryPatterns\(\)/, '预算事由的翻译模式来自 core，不在界面复制一份');
  assert.match(panel, /isBudgetStopReason\(live\.abortReason\)/, '停止事由要认得出是预算，不能只说「已中止」');
  const notice = panel.slice(panel.indexOf('function TurnStopNotice('), panel.indexOf('function SessionResumeNotice('));
  assert.match(notice, /localizeSummary\(live\.abortReason\)/);
  assert.ok(!/abortCause === 'budget'/.test(notice), '预算不是新的中止原因：用户点的停止仍是 user，才不会有假的「继续」入口');
  // 弹窗一关、live 被服务端历史替换，上面那条横幅就跟着消失了。事由得落库，
  // 否则刷新之后记录里只剩一坨半截正文，看不出这回合是被谁停的。
  assert.match(runtime, /abortReason\?: string/, 'runtime 把事由随结果一起交出去');
  assert.match(host, /isBudgetStopReason\(result\.abortReason\)/);
  assert.match(host, /role: 'system', content: result\.abortReason!/, '事由以 system 消息落库');
  const persisted = panel.slice(panel.indexOf('const renderPersisted ='), panel.indexOf('return (\n    <aside'));
  assert.match(persisted, /message\.role === 'system'/, '历史渲染要认得 system，否则它会被当成模型的回答套上外壳');
  assert.match(persisted, /data-testid="transcript-system-notice"/);
});

test('能力标签：长上下文由窗口推导，另两项由用户声明', () => {
  assert.match(panel, /traits: modelTraits\(profiles\[entry\.id\]\)/, '选择器上的标签与设置里的档案同源');
  assert.match(panel, /data-testid="agent-model-traits"/);
  assert.match(settings, /（上下文窗口 ≥ 128k 自动标记）/);
  assert.match(settings, /checked=\{longContext\} disabled/, '推导出来的标签不给手勾');
  assert.deepEqual(modelTraits({ contextWindow: 200_000, traits: ['code'] }), ['long_context', 'code']);
  assert.deepEqual(modelTraits({ contextWindow: 8_000, traits: ['long_context'] }), [], '窗口不够长时勾了也不算');
});
