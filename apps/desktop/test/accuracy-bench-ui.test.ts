import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * 「准确率」页的三条不变量（docs/28 C4）——都是界面自己会悄悄撒谎的地方：
 *
 * 1) 「相比上次」的差值必须由 core 的 compareBenchRuns 现算。它只按两次都跑过的题算，
 *    所以加两道新题不会伪装成模型退步；改成直接显示服务端某个数字，回归门就失去意义。
 * 2) 只读承诺写在界面上，就不能只有文案：清空必须走危险二次确认，运行不碰审批组件。
 * 3) 同库已有评测在跑时（409 / BENCH_RUNNING），界面要转入轮询而不是报「无法开始评测」。
 *    错误信封只带 code，运行 id 靠历史接口拿——这里钉住「重新拉 runs」这一步。
 */

const here = dirname(fileURLToPath(import.meta.url));
// test/ → desktop/ → apps/ → 仓库根
const root = resolve(here, '../../..');
const source = (rel: string) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n'); // autocrlf 工作区是 CRLF，源码断言按 LF 写

const panel = source('apps/desktop/src/components/tools/AccuracyBenchPanel.tsx');
const agentPanel = source('apps/desktop/src/components/AgentPanel.tsx');
const styles = source('apps/desktop/src/styles/tools.css');

test('与上次运行的对比用 core 的比较函数，且只在两次都成功时算', () => {
  assert.match(panel, /compareBenchRuns\(prevRun\.items, run\.items\)/, '对比必须走 core 的共同题目口径');
  assert.match(panel, /run\.status === 'succeeded' && prevRun\.status === 'succeeded'/, '半途而废的运行不能当对比基线');
  assert.ok(!/diff\.passRateDelta\s*=\s*run\./.test(panel), '差值不是服务端塞过来的现成数字');
});

test('回归单独报出来：通过率持平也可能是换了题', () => {
  assert.match(panel, /data-testid="bench-regressed"/, '回归题数要有独立可见的提示');
  assert.match(panel, /diff\.regressed\.length/, '回归提示跟着 regressed 列表走');
});

test('只读承诺既是文案也是行为：清空走危险确认，运行不引入审批', () => {
  assert.match(panel, /评测以只读模式运行：不会写库、不触发审批/, '界面必须说明评测只读且不打扰审批');
  const resetBlock = panel.slice(panel.indexOf('const reset = '), panel.indexOf('const openSql'));
  assert.match(resetBlock, /askConfirm\(\{/, '清空题集是破坏性操作，必须二次确认');
  assert.match(resetBlock, /danger: true/, '确认框要按破坏性样式渲染');
  assert.ok(!/requestApproval|approval-/.test(panel), '评测面板自己不该发起审批');
});

test('同库互斥时转入轮询而不是报错', () => {
  const runBlock = panel.slice(panel.indexOf('const startRun = '), panel.indexOf('const cancelRun'));
  assert.match(runBlock, /err\?\.code === 'BENCH_RUNNING'/, '要区分互斥拒绝与真实失败');
  assert.match(runBlock, /await loadRuns\(\)/, '被拒后靠历史接口拿到在跑的运行，界面继续显示进度');
  assert.ok(!/setRunning\(err\?\.run/.test(runBlock), '错误信封里没有 run 字段，别指望它');
});

test('跑批过程中不画假的 0% 通过率', () => {
  const reportBlock = panel.slice(panel.indexOf('{run ? ('), panel.indexOf('{runs.length > 1'));
  assert.ok(reportBlock.length > 200, '报告区块定位失败');
  // 通过率条只能读 summary.passRate；读 summary?.passRate ?? 0 会在跑批时显示 0%
  assert.ok(!/summary\?\.passRate\s*\?\?/.test(reportBlock), '还没有判定时不要画 0% 通过率');
  assert.match(reportBlock, /data-testid="bench-rate-pending"/, '跑批中要显示进度而不是通过率');
  assert.match(panel, /data-testid="bench-status-badge"/, '工具栏在跑批时显示「评测进行中 x/y」');
  // 工具栏徽标也不能在跑批时提前亮通过率
  const badgeBlock = panel.slice(panel.indexOf('data-testid="bench-count"'), panel.indexOf('<span className="spacer" />'));
  assert.match(badgeBlock, /run\?\.status === 'running'[\s\S]*bench-pass-rate/, '通过率徽标要让位在进行中徽标');
});

test('外部改了题集后能刷新，且旧体检结论不会套在新题上', () => {
  assert.match(panel, /data-testid="bench-refresh"/, '题集可能在别的入口被改，要给刷新入口');
  const refreshBlock = panel.slice(panel.indexOf('const refreshQuestions'), panel.indexOf('return ('));
  assert.match(refreshBlock, /setValidation\(null\)/, '换题集必须清掉旧徽标，否则新题看起来像「没漂移」');
  assert.match(refreshBlock, /loadQuestions\(\)/, '刷新要真的重新拉题集');
});

test('会话里的问题可以一键变成题目', () => {
  assert.match(agentPanel, /data-testid="answer-add-bench"/, '回答下方要有「加入评测集」入口');
  assert.match(panel, /还没有题目[\s\S]{0,120}加入评测集/, '空态要指向这个入口，而不是只让导 JSON');
});

test('面板用到的类名都在样式表里', () => {
  // 只取 className 属性值里的 bench-* 类名（data-testid 也用同一前缀，但那些不需要样式）。
  const used = new Set<string>();
  for (const m of panel.matchAll(/className=/g)) {
    const start = m.index + 'className='.length;
    const open = panel[start];
    if (open === '"') {
      const end = panel.indexOf('"', start + 1);
      if (end > start) for (const t of panel.slice(start + 1, end).matchAll(/\b(bench-[a-z-]+)/g)) used.add(t[1]);
    } else if (open === '{') {
      let depth = 0;
      let end = start;
      for (; end < panel.length; end += 1) {
        if (panel[end] === '{') depth += 1;
        else if (panel[end] === '}') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      for (const t of panel.slice(start, end).matchAll(/\b(bench-[a-z-]+)/g)) used.add(t[1]);
    }
  }
  assert.ok(used.size >= 12, `类名提取异常，只找到 ${used.size} 个：${[...used].join(',')}`);
  for (const cls of used) {
    assert.match(styles, new RegExp(`\\.${cls}[\\s,{.:]`), `缺少 .${cls}：新加的结构会裸奔`);
  }
});
