import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * 「报告问题 → 待评测 → 评测题」（docs/28 C9）的三条验收在界面层的落点：
 *
 * ① 反馈在 2 次点击内完成：打开弹层 + 点分类即提交。任何把分类做成「先选中再确认」
 *    的改动都会把这条变成 3 步。
 * ② 默认不附带任何数据：勾选框默认关闭，提交时 attach 为 false；勾上后必须把将要
 *    留下的内容逐条摊开——一句「附带相关信息」不算交代清楚。
 * ③ 反馈可转为评测题，且保留来源会话链接：清单里必须同时有「转为评测题」与「打开
 *    来源会话」两个动作，后者真的走 loadAgentSession。
 */

const here = dirname(fileURLToPath(import.meta.url));
// test/ → desktop/ → apps/ → 仓库根
const root = resolve(here, '../../..');
const source = (rel: string) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n'); // autocrlf 工作区是 CRLF，源码断言按 LF 写

const popover = source('apps/desktop/src/components/ReportIssuePopover.tsx');
const panel = source('apps/desktop/src/components/tools/AccuracyBenchPanel.tsx');
const agentPanel = source('apps/desktop/src/components/AgentPanel.tsx');
const helper = source('apps/desktop/src/lib/answerFeedback.ts');
const apiClient = source('apps/desktop/src/lib/api.ts');
const styles = source('apps/desktop/src/styles/app.css');

/** 取 pick 函数体：它在 JSX 之前，用「到下一个顶层 const」截断比找 `return (` 稳。 */
const pickBlock = () => {
  const start = popover.indexOf('const pick = ');
  const end = popover.indexOf('\n  return (', start);
  assert.ok(start >= 0 && end > start, 'pick 函数定位失败');
  return popover.slice(start, end);
};

test('验收①：点分类即提交，没有第二段确认', () => {
  assert.match(popover, /data-testid=\{`fb-kind-\$\{kind\}`\}/, '六类原因是六个可直接点的按钮');
  const pick = pickBlock();
  assert.match(pick, /onSubmit\(\{ kind/, '点下去就是提交');
  assert.ok(!/setPending|confirmKind/.test(pick), '不该有「先选中再确认」的第二段');
});

test('验收②：附带内容默认关闭，且没得附带时不提供假选项', () => {
  assert.match(popover, /const \[attach, setAttach\] = useState\(false\)/);
  const pick = pickBlock();
  assert.match(pick, /attach: attach && canAttach/, '没勾或没内容时提交的是 false');
  assert.match(popover, /const canAttach = Boolean\(attachment\?\.sql\.trim\(\)\)/, '没有本次 SQL 就不让勾');
  assert.match(popover, /disabled=\{!canAttach\}/, '假选项要置灰，而不是勾了交一条空 SQL');
});

test('验收②续：勾上之后逐条列出将发送什么', () => {
  assert.match(popover, /describeFeedbackAttachment\(attachment\)/, '清单出自 core，与入库同一算法');
  assert.match(popover, /data-testid="fb-preview"/, '清单要有可断言的结构而不是文案');
  assert.match(popover, /数据字面值已替换为 \?/, '必须说明 SQL 已脱敏');
  assert.match(popover, /字段清单：\{0\}/, 'schema 片段说清是哪几张表几张列');
  assert.match(popover, /仅存本机、不自动上传/, '隐私边界写在弹层里');
});

test('验收③续：入口只挂在已落库的回答上，live 回合不提供', () => {
  // live 回答没有 messageId：反馈一旦记在这里就查不到来源，而且回合交还历史时
  // 整个子树会被卸载，正开着的弹层随之消失（e2e 里表现为勾选时元素被 detach）。
  assert.match(agentPanel, /const canReport = Boolean\(activeConnectionId\)[^\n]*messageId !== undefined/, '报告入口要求回答已有消息 id');
  const liveCopy = agentPanel.slice(agentPanel.indexOf('{!busy && live.text ? <AnswerActions'), agentPanel.indexOf('{!busy && live.text ? <AnswerActions') + 160);
  assert.ok(!/messageId=/.test(liveCopy), 'live 那份不该带 messageId：没有 id 就不能报告');
  assert.match(agentPanel, /blocks\.messageId|messageId=\{message\.id\}/, '历史回答才把 message.id 传进去');
});

test('提交走 feedbackAdd，默认不带 attachment 字段', () => {
  const submit = agentPanel.slice(agentPanel.indexOf('const submitReport = '), agentPanel.indexOf('return (\n    <div className="answer-actions"'));
  assert.match(submit, /const preview = input\.attach \? feedbackPreview\(\) : null/, '没勾就不构造附带内容');
  assert.match(submit, /\.\.\.\(preview \? \{ attach: true, attachment: preview \} : \{\}\)/, '未勾选时连 attachment 键都不发');
  assert.match(submit, /sessionId: agentSessionId/, '提交时带上来源会话');
});

test('「本次 SQL」取最后一条数据查询，包含失败的那条', () => {
  assert.match(helper, /reverse\(\)\.find\(\(row\) => row\.sql\.trim\(\)\.length > 0\)/, '报告 SQL 报错时不能指向另一条跑通的 SQL');
  assert.ok(!/\.ok &&/.test(helper.slice(helper.indexOf('export function turnSqlForFeedback'), helper.indexOf('export function schemaSnippetFor'))), '不按 ok 过滤');
});

test('schema 片段只取 SQL 涉及的表，且不泄露行值', () => {
  const fn = helper.slice(helper.indexOf('export function schemaSnippetFor'), helper.indexOf('export function isSqlEngineForFeedback'));
  assert.match(fn, /column\.name\} \$\{column\.type/, '只给列名与类型');
  assert.match(fn, /wanted\.has\(lower\(table\.name\)\)/, '表名要命中才进片段');
  assert.match(fn, /wantedBare\.has\(bare\(table\.name\)\)/, '裸名与 schema 限定名要互相命中');
  assert.ok(!/rows|cells|values/.test(fn), '片段里没有查询结果');
});

test('验收③：待评测清单同时给「转为评测题」与「打开来源会话」', () => {
  assert.match(panel, /data-testid=\{`fb-convert-\$\{row\.id\}\`\}/, '一键转评测题');
  assert.match(panel, /api\.feedbackConvert\(\{ \.\.\.scope, id: row\.id \}\)/, '转换走服务端，题干与来源标记由服务端写');
  assert.match(panel, /data-testid=\{`fb-session-\$\{row\.id\}\`\}/, '来源会话是可见入口');
  assert.match(panel, /loadAgentSession\(row\.sessionId!\)/, '点了真的会切到那条会话');
  assert.match(panel, /来源会话已不存在/, '会话被清理时说实话');
  assert.match(panel, /已转为评测题/, '转过的反馈收掉按钮，避免同一反馈转出两道题');
});

test('待评测附带内容展开后与提交时是同一份清单', () => {
  assert.match(panel, /describeFeedbackAttachment\(row\.attachment\)/, '清单复用 core 的算法');
  assert.match(panel, /data-testid=\{`fb-preview-list-\$\{row\.id\}\`\}/, '展开区可断言');
});

test('清空评测区连带清掉待评测：不留转不出去的孤儿反馈', () => {
  const reset = panel.slice(panel.indexOf('const reset = '), panel.indexOf('const convertFeedback'));
  assert.match(reset, /askConfirm\(\{/, '清空仍是破坏性操作');
  assert.match(reset, /setFeedbackRows\(\[\]\)/, '清空后界面不再显示旧反馈');
  assert.match(apiClient, /benchReset[\s\S]{0,200}questions: number; runs: number; feedback: number/, '返回体包含清理条数');
});

test('反馈接口客户端不发多余的猜测字段', () => {
  assert.match(apiClient, /feedbackList[\s\S]{0,400}value === true \? '1' : String\(value\)/, 'unconverted 用 1 而不是 true');
  assert.match(apiClient, /feedback: AnswerFeedback\[\]; limit: number; unconverted: number/, '清单同时返回上限与待转数');
});

test('清单用到的类名都在样式表里', () => {
  const used = new Set<string>();
  for (const m of panel.matchAll(/className=/g)) {
    const start = m.index + 'className='.length;
    const open = panel[start];
    if (open === '"') {
      const end = panel.indexOf('"', start + 1);
      if (end > start) for (const t of panel.slice(start + 1, end).matchAll(/\b(fb-[a-z-]+)/g)) used.add(t[1]);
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
      for (const t of panel.slice(start, end).matchAll(/\b(fb-[a-z-]+)/g)) used.add(t[1]);
    }
  }
  assert.ok(used.size >= 6, `类名提取异常，只找到 ${used.size} 个：${[...used].join(',')}`);
  for (const cls of used) {
    assert.match(styles, new RegExp(`\\.${cls}[\\s,{.:]`), `缺少 .${cls}：新加的结构会裸奔`);
  }
});
