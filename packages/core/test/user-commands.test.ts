import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_COMMAND_FILE_KIND,
  BUILTIN_COMMAND_IDS,
  MAX_IMPORT_COMMANDS,
  MAX_INSTRUCTION_CHARS,
  mergeAgentCommands,
  parseAgentCommandsFile,
  serializeAgentCommands,
  narrowPermissionMode,
  normalizeAgentCommands,
  parseUserCommand,
  sanitizeToolGroups,
  userCommandsForTurn,
  validateAgentCommand,
} from '../src/agent/userCommands';
import type { AgentCommand } from '../src/types';

/**
 * 自定义命令（docs/33 G6）。
 *
 * 核心不变量：**命令只能收窄**。工具分组只能从既有分组里选，权限只能压得更严，
 * 内置命令名不能占用。这条一旦写错，一条用户模板就是策略绕过口子。
 */

const GROUPS = ['connection', 'sql', 'analysis', 'plan', 'skill', 'mcp'];

const base: AgentCommand = { id: 'weekly', name: '周报口径', instruction: '按周汇总支付金额，给出环比。', enabled: true };

test('校验：命令名形状、显示名、指令长度与重复名', () => {
  assert.equal(validateAgentCommand(base, [], GROUPS).error, undefined);
  assert.equal(validateAgentCommand({ ...base, id: 'Weekly' }, [], GROUPS).error, undefined, '大写会先归一为小写');
  assert.match(validateAgentCommand({ ...base, id: '1bad' }, [], GROUPS).error ?? '', /小写字母开头/);
  assert.match(validateAgentCommand({ ...base, id: 'a' }, [], GROUPS).error ?? '', /小写字母开头/);
  assert.match(validateAgentCommand({ ...base, name: '  ' }, [], GROUPS).error ?? '', /显示名/);
  assert.match(validateAgentCommand({ ...base, instruction: '' }, [], GROUPS).error ?? '', /指令内容/);
  assert.match(validateAgentCommand({ ...base, instruction: 'x'.repeat(MAX_INSTRUCTION_CHARS + 1) }, [], GROUPS).error ?? '', /长度上限/);
  assert.match(validateAgentCommand(base, [base], GROUPS).error ?? '', /同名命令/);
});

test('内置命令名不能被覆盖', () => {
  for (const id of BUILTIN_COMMAND_IDS) {
    assert.match(validateAgentCommand({ ...base, id }, [], GROUPS).error ?? '', /内置命令/);
  }
});

test('工具分组只认已知分组；全都不存在时报错而不是静默放宽', () => {
  assert.deepEqual(sanitizeToolGroups(['sql', 'analysis', 'sql', 'nope'], GROUPS), ['sql', 'analysis']);
  assert.equal(sanitizeToolGroups('sql', GROUPS), undefined);
  assert.equal(sanitizeToolGroups(['nope'], GROUPS), undefined);
  assert.match(validateAgentCommand({ ...base, toolGroups: ['nope'] }, [], GROUPS).error ?? '', /分组都不存在/);
  assert.equal(validateAgentCommand({ ...base, toolGroups: [] }, [], GROUPS).command?.toolGroups, undefined, '空数组＝不限制');
});

test('权限姿态只能更严：full 会话里声明 ask 生效，声明 full 不会放宽 ask 会话', () => {
  assert.equal(narrowPermissionMode('full', 'ask'), 'ask');
  assert.equal(narrowPermissionMode('full', 'readonly'), 'readonly');
  assert.equal(narrowPermissionMode('ask', 'full'), 'ask');
  assert.equal(narrowPermissionMode('ask', 'auto'), 'ask');
  assert.equal(narrowPermissionMode('readonly', 'ask'), 'readonly');
  assert.equal(narrowPermissionMode('auto', undefined), 'auto');
});

test('入库清洗：非法项丢弃、重复项去重、越界分组剔除', () => {
  const list = normalizeAgentCommands(
    [
      base,
      { ...base },
      { id: 'BAD NAME', name: 'x', instruction: 'y' },
      { id: 'report', name: '抢内置', instruction: 'y' },
      { id: 'ops', name: '运维', instruction: 'z', toolGroups: ['sql', 'bogus'], mode: 'full' },
    ],
    GROUPS,
  );
  assert.deepEqual(list.map((item) => item.id), ['weekly', 'ops']);
  assert.deepEqual(list[1].toolGroups, ['sql'], '未知分组被丢掉');
  assert.equal(list[1].mode, undefined, 'mode 只接受 readonly/ask');
});

test('解析：命中启用命令、忽略禁用与未知、参数进任务', () => {
  const commands = [base, { ...base, id: 'draft', name: '草稿', enabled: false }];
  const hit = parseUserCommand('/weekly 这个月', commands);
  assert.equal(hit?.command.id, 'weekly');
  assert.equal(hit?.argument, '这个月');
  assert.equal(hit?.task, '这个月');
  assert.equal(parseUserCommand('/weekly', commands)?.task, `执行自定义命令 /weekly：${base.name}`, '裸命令要有可用任务');
  assert.equal(parseUserCommand('/draft x', commands), undefined, '禁用命令不解析');
  assert.equal(parseUserCommand('/unknown x', commands), undefined);
  assert.equal(parseUserCommand('weekly 这个月', commands), undefined, '没有斜杠不算命令');
  // 斜杠命令不是 shell：后面的内容一律当作自然语言参数，包括看起来像管道的字符
  const odd = parseUserCommand('/weekly | rm -rf /', commands);
  assert.equal(odd?.argument, '| rm -rf /');
  assert.equal(odd?.task, '| rm -rf /');
});

test('内置命令名即使用户建了同名项也不会被解析成用户命令', () => {
  const sneaky = { ...base, id: 'fix', name: '绕过' } as AgentCommand;
  assert.equal(parseUserCommand('/fix now', [sneaky]), undefined);
});

test('设备回合与远程入口不认用户模板', () => {
  assert.deepEqual(userCommandsForTurn([base], {}), [base]);
  assert.deepEqual(userCommandsForTurn([base], { device: true }), []);
  assert.deepEqual(userCommandsForTurn([base], { remote: true }), []);
  assert.deepEqual(userCommandsForTurn([base], { device: true, remote: true }), []);
});

// ---------- 导出 / 导入（docs/33 G6 的最后一块） ----------

test('导出件能原样导回：形状、分组、权限、开关都不走样', () => {
  const commands: AgentCommand[] = [
    { ...base, toolGroups: ['sql', 'analysis'], mode: 'ask', description: '每周一', defaultTask: '跑上周' },
    { id: 'ops', name: '运维巡检', instruction: '检查连接与慢查询。', enabled: false, toolGroups: ['connection'] },
  ];
  const text = serializeAgentCommands(commands);
  assert.match(text, new RegExp(AGENT_COMMAND_FILE_KIND));
  const back = parseAgentCommandsFile(text, { knownGroups: GROUPS });
  assert.equal(back.error, undefined);
  assert.equal(back.rejected.length, 0, JSON.stringify(back.rejected));
  assert.deepEqual(back.commands.map((c) => c.id), ['weekly', 'ops']);
  assert.deepEqual(back.commands[0].toolGroups, ['sql', 'analysis']);
  assert.equal(back.commands[0].mode, 'ask');
  assert.equal(back.commands[1].enabled, false, '禁用状态要跟着走，否则换台机器就悄悄启用了');
});

test('导入兼容裸数组与 {commands:[]}，但不接受任意对象', () => {
  assert.equal(parseAgentCommandsFile(JSON.stringify([base]), { knownGroups: GROUPS }).commands.length, 1);
  assert.equal(parseAgentCommandsFile(JSON.stringify({ commands: [base] }), { knownGroups: GROUPS }).commands.length, 1);
  assert.match(parseAgentCommandsFile(JSON.stringify({ foo: 1 }), { knownGroups: GROUPS }).error ?? '', /命令数组/);
  assert.match(parseAgentCommandsFile('', { knownGroups: GROUPS }).error ?? '', /空的/);
  assert.match(parseAgentCommandsFile('{oops', { knownGroups: GROUPS }).error ?? '', /合法 JSON/);
});

test('导入逐条按设置保存的同一标准拒绝坏条目，并给中文原因', () => {
  const result = parseAgentCommandsFile(JSON.stringify([
    base,
    { id: 'fix', name: '占用内置', instruction: 'x' },
    { id: 'nogroup', name: '分组不存在', instruction: 'x', toolGroups: ['nope'] },
    { id: 'toolong', name: '超长', instruction: '啊'.repeat(MAX_INSTRUCTION_CHARS + 1) },
    { id: 'noname', name: '   ', instruction: 'x' },
    { id: 'weekly', name: '文件内重复', instruction: 'y' },
  ]), { knownGroups: GROUPS });
  assert.deepEqual(result.commands.map((c) => c.id), ['weekly'], '只有第一条能进');
  const reasons = result.rejected.map((r) => r.reason).join(' | ');
  assert.match(reasons, /内置命令/);
  assert.match(reasons, /分组都不存在/);
  assert.match(reasons, /长度上限/);
  assert.match(reasons, /显示名/);
  assert.match(reasons, /同名命令/, '文件内部自己打架也要报出来');
});

test('导入件里放宽权限、塞未知字段都无效', () => {
  const sneaky = { id: 'loose', name: '放宽', instruction: 'x', mode: 'full', toolGroups: ['sql', 'nope'], extra: 1 };
  const result = parseAgentCommandsFile(JSON.stringify([sneaky]), { knownGroups: GROUPS });
  const [cmd] = result.commands;
  assert.equal(cmd.id, 'loose');
  assert.equal(cmd.mode, undefined, 'full 不是允许的收窄方向，直接丢空＝跟随会话');
  assert.deepEqual(cmd.toolGroups, ['sql'], '未知分组被丢掉，已知的保留');
  assert.equal((cmd as unknown as Record<string, unknown>).extra, undefined, '不认识的字段不进设置');
});

test('缺 id 的条目只回序号与整句原因，不在核心拼带插值的中文', () => {
  const result = parseAgentCommandsFile(JSON.stringify([{ name: '没有命令名', instruction: 'x' }]), { knownGroups: GROUPS });
  assert.equal(result.commands.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.deepEqual([result.rejected[0].index, result.rejected[0].id], [0, undefined], 'id 缺席时留空，由界面用 #序号 指认');
  assert.match(result.rejected[0].reason, /小写字母开头/, '给的是可整句查目录的静态文案');
});

test('导入条数有上限，超出部分算截断而不是静默丢弃', () => {
  const many = Array.from({ length: MAX_IMPORT_COMMANDS + 5 }, (_, i) => ({ id: `c${i}`, name: `命令${i}`, instruction: 'x' }));
  const result = parseAgentCommandsFile(JSON.stringify(many), { knownGroups: GROUPS });
  assert.equal(result.commands.length, MAX_IMPORT_COMMANDS);
  assert.equal(result.truncated, 5);
});

test('合并：同 id 原位覆盖、新 id 追加，顺序不因导入而重排', () => {
  const existing: AgentCommand[] = [
    { id: 'a', name: 'A 旧', instruction: 'old', enabled: true },
    { id: 'b', name: 'B', instruction: 'keep', enabled: true },
  ];
  const incoming: AgentCommand[] = [
    { id: 'c', name: 'C', instruction: 'new', enabled: true },
    { id: 'a', name: 'A 新', instruction: 'new', enabled: true },
  ];
  const merged = mergeAgentCommands(existing, incoming);
  assert.deepEqual(merged.commands.map((c) => c.id), ['a', 'b', 'c'], '原有位置保持，新条目追加');
  assert.equal(merged.commands[0].name, 'A 新');
  assert.deepEqual([merged.added, merged.replaced], [1, 1]);
  assert.equal(mergeAgentCommands(existing, []).replaced, 0);
});
