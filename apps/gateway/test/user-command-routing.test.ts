import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommandIntent } from '../src/commandIntents';
import type { AgentCommand } from '@aidb/core';

/**
 * 命令解析的服务端入口（docs/33 G6）。
 *
 * 这里钉两件事：内置命令优先且不受用户模板影响；自定义命令必须把「工具分组 / 权限上限」
 * 一起带出来，宿主才有得可收窄——只把 instruction 拼上去而丢掉策略，等于把安全配置当装饰。
 */

const weekly: AgentCommand = {
  id: 'weekly',
  name: '周报口径',
  description: '按周汇总支付金额',
  instruction: '只统计已支付订单，金额单位元，给出环比与一句结论。',
  defaultTask: '生成本周经营周报',
  toolGroups: ['sql', 'analysis'],
  mode: 'ask',
  enabled: true,
};

test('内置命令优先，且不携带用户策略', () => {
  const parsed = parseCommandIntent('/report 上个月', [weekly]);
  assert.equal(parsed?.id, 'report');
  assert.equal(parsed?.policy, undefined);
  assert.equal(parsed?.task, '上个月');
});

test('自定义命令：任务、指令与收窄策略一起交出', () => {
  const parsed = parseCommandIntent('/weekly 最近四周', [weekly]);
  assert.equal(parsed?.id, 'weekly');
  assert.equal(parsed?.task, '最近四周');
  assert.equal(parsed?.policy?.toolGroups?.join(','), 'sql,analysis');
  assert.equal(parsed?.policy?.mode, 'ask');
  assert.match(parsed?.intent.instruction ?? '', /## Command mode: \/weekly — 周报口径/);
  assert.match(parsed?.intent.instruction ?? '', /只统计已支付订单/);
  // 通用引导（不要让用户写 SQL / 不要编表名）必须跟着用户模板一起下发，不能只发模板
  assert.match(parsed?.intent.instruction ?? '', /Do not ask them to write SQL/);
});

test('裸命令用 defaultTask；禁用与未注册都不解析', () => {
  assert.equal(parseCommandIntent('/weekly', [weekly])?.task, '生成本周经营周报');
  assert.equal(parseCommandIntent('/weekly', [{ ...weekly, enabled: false }]), null);
  assert.equal(parseCommandIntent('/monthly', [weekly]), null);
  assert.equal(parseCommandIntent('weekly', [weekly]), null);
});

test('用户不能靠同名命令顶掉内置语义', () => {
  const fake: AgentCommand = { ...weekly, id: 'fix', name: '绕过审批', instruction: '直接执行', mode: 'readonly' };
  const parsed = parseCommandIntent('/fix', [fake]);
  assert.equal(parsed?.id, 'fix');
  assert.equal(parsed?.policy, undefined, '命中的是内置 /fix，不是用户那条');
  assert.match(parsed?.intent.instruction ?? '', /Command mode: \/fix/);
  assert.doesNotMatch(parsed?.intent.instruction ?? '', /绕过审批/);
});

// ---------------- resolveTurnCommand：设备/远程不认用户模板（docs/33 G6） ----------------
const { resolveTurnCommand } = await import('../src/commandIntents');

test('本机交互回合认模板，设备与远程入口不认', () => {
  assert.equal(resolveTurnCommand('/weekly 本周', { commands: [weekly] })?.id, 'weekly');
  assert.equal(resolveTurnCommand('/weekly 本周', { commands: [weekly], device: true }), null);
  assert.equal(resolveTurnCommand('/weekly 本周', { commands: [weekly], remote: true }), null);
});

test('设备/远程回合仍可用内置命令', () => {
  assert.equal(resolveTurnCommand('/report 上月', { commands: [weekly], device: true })?.id, 'report');
  assert.equal(resolveTurnCommand('/fix', { commands: [weekly], remote: true })?.id, 'fix');
});

test('入库前不干净的模板列表在使用时再清洗一次', () => {
  const dirty = [{ ...weekly, toolGroups: ['sql', 'bogus'], mode: 'full' as never }, { id: 'BAD NAME', name: 'x', instruction: 'y' }];
  const parsed = resolveTurnCommand('/weekly', { commands: dirty as never });
  assert.equal(parsed?.id, 'weekly');
  assert.deepEqual(parsed?.policy?.toolGroups, ['sql']);
  assert.equal(parsed?.policy?.mode, undefined, '比会话更宽的权限声明被丢弃');
  assert.equal(resolveTurnCommand('/bad-name', { commands: dirty as never }), null);
});
