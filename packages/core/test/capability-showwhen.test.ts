import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertCapabilities,
  fieldVisible,
  getCapability,
  TOOLS,
  validateCapabilityPatch,
  type Capability,
} from '../src/index';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** 最小契约：只放一个 showWhen 字段，字段 key 可换。 */
function capabilityWithShowWhen(equals: unknown, extra: Partial<Capability['fields'][number]> = {}): Capability {
  return {
    id: 'probe',
    title: { zh: '探针', en: 'Probe' },
    description: '测试用',
    whenToUse: '仅测试',
    flow: ['一步'],
    fields: [
      {
        key: 'action',
        type: 'enum',
        label: { zh: '动作', en: 'Action' },
        options: [
          { value: 'create', label: { zh: '创建', en: 'Create' } },
          { value: 'drop', label: { zh: '删除', en: 'Drop' } },
          { value: 'list', label: { zh: '列表', en: 'List' } },
        ],
      },
      {
        key: 'owner',
        type: 'text',
        label: { zh: '拥有者', en: 'Owner' },
        required: true,
        showWhen: { field: 'action', equals: equals as any },
        ...extra,
      },
    ],
    states: [{ id: 'ok', label: { zh: '完成', en: 'Done' }, terminal: true, phrase: '完成 {message}' }],
    tools: [],
    maxRisk: 'write',
  };
}

// ---------- showWhen equals: 数组 / __any ----------

test('fieldVisible：equals 为数组时任一元素严格相等即可见', () => {
  const field = { key: 'name', type: 'text' as const, label: { zh: '名称', en: 'Name' }, showWhen: { field: 'action', equals: ['create', 'drop'] } };
  assert.equal(fieldVisible(field, { action: 'create' }), true);
  assert.equal(fieldVisible(field, { action: 'drop' }), true);
  assert.equal(fieldVisible(field, { action: 'list' }), false);
  assert.equal(fieldVisible(field, {}), false, '依赖字段缺失时数组 equals 不应命中');
  assert.equal(fieldVisible(field, { action: 'create', extra: 1 }), true);
});

test('fieldVisible：equals === __any 时依赖字段 trim 后非空即可见', () => {
  const field = { key: 'name', type: 'text' as const, label: { zh: '名称', en: 'Name' }, showWhen: { field: 'action', equals: '__any' } };
  assert.equal(fieldVisible(field, { action: 'create' }), true);
  assert.equal(fieldVisible(field, { action: '  create  ' }), true);
  assert.equal(fieldVisible(field, { action: '   ' }), false);
  assert.equal(fieldVisible(field, { action: '' }), false);
  assert.equal(fieldVisible(field, {}), false);
  assert.equal(fieldVisible(field, { action: null }), false);
});

test('fieldVisible：标量 equals 为严格相等，不做类型强转', () => {
  const field = { key: 'x', type: 'text' as const, label: { zh: 'X', en: 'X' }, showWhen: { field: 'type', equals: 'query' } };
  assert.equal(fieldVisible(field, { type: 'query' }), true);
  assert.equal(fieldVisible(field, { type: 'backup' }), false);
  assert.equal(fieldVisible(field, { type: 1 }), false);
  const numField = { key: 'x', type: 'text' as const, label: { zh: 'X', en: 'X' }, showWhen: { field: 'level', equals: 2 } };
  assert.equal(fieldVisible(numField, { level: 2 }), true);
  assert.equal(fieldVisible(numField, { level: '2' }), false);
});

test('assertCapabilities：数组 equals 的混合标量与 __any 合法', () => {
  const mixed = capabilityWithShowWhen(['create', 'drop', 1, true]);
  assert.doesNotThrow(() => assertCapabilities([mixed], TOOLS));
  assert.doesNotThrow(() => assertCapabilities([capabilityWithShowWhen('__any')], TOOLS));
  assert.doesNotThrow(() => assertCapabilities([capabilityWithShowWhen('create')], TOOLS));
  assert.doesNotThrow(() => assertCapabilities([capabilityWithShowWhen(true)], TOOLS));
});

test('assertCapabilities：非法 equals 形状（空数组 / 对象 / null / 数组含对象）启动即失败', () => {
  for (const bad of [[], {}, null, [['create']], [null], Number.NaN]) {
    assert.throws(() => assertCapabilities([capabilityWithShowWhen(bad)], TOOLS), /showWhen\.equals 必须是非空数组或字符串\/数字\/布尔值/, JSON.stringify(String(bad)));
  }
});

// ---------- validateCapabilityPatch ----------

const jobs = getCapability('jobs')!;
const queryJob = { id: 'j1', name: '每小时统计', connectionId: 'c1', type: 'query', sql: 'SELECT 1', intervalSeconds: 3600, enabled: true };

test('patch：只传 name 时未传的必填字段不报错，也不补默认值', () => {
  const result = validateCapabilityPatch(jobs, { name: '改名' }, queryJob);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { name: '改名' });
});

test('patch：未出现的字段不返回（不把 current 原样打包回去）', () => {
  const result = validateCapabilityPatch(jobs, { enabled: false }, queryJob);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { enabled: false });
});

test('patch：body 不是对象时直接失败且 field=$', () => {
  for (const bad of [null, undefined, [], 'x', 1]) {
    const result = validateCapabilityPatch(jobs, bad, queryJob);
    assert.equal(result.ok, false);
    assert.equal(result.errors?.[0].field, '$');
  }
});

test('patch：未声明的字段被忽略', () => {
  const result = validateCapabilityPatch(jobs, { name: 'x', extra: 1 }, queryJob);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { name: 'x' });
});

test('patch：query → backup 时不再要求 SQL（showWhen 按合并后的 type 判断）', () => {
  const backup = { ...queryJob, type: 'query' };
  const result = validateCapabilityPatch(jobs, { type: 'backup' }, backup);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { type: 'backup' });
});

test('patch：query → pipeline 但 current 无 payload 时报 payload 必填', () => {
  const result = validateCapabilityPatch(jobs, { type: 'pipeline' }, queryJob);
  assert.equal(result.ok, false);
  assert.equal(result.errors?.[0].field, 'payload');
  assert.equal(result.errors?.[0].message, '数据流任务至少要选一条流水线');
});

test('patch：pipeline → query 但 current 无 sql 时报 SQL必填', () => {
  const pipelineJob = { id: 'j2', name: '夜间数据流', connectionId: 'c1', type: 'pipeline', payload: { pipelineIds: ['p-1'] }, intervalSeconds: 3600, enabled: true };
  const result = validateCapabilityPatch(jobs, { type: 'query' }, pipelineJob);
  assert.equal(result.ok, false);
  assert.equal(result.errors?.[0].field, 'sql');
  assert.equal(result.errors?.[0].message, 'SQL必填');
});

test('patch：pipeline 的 payload.pipelineIds 必须是非空字符串数组', () => {
  for (const payload of [{}, { pipelineIds: [] }, { pipelineIds: [''] }, { pipelineIds: [1] }, { pipelineIds: ['  '] }]) {
    const result = validateCapabilityPatch(jobs, { type: 'pipeline', payload }, queryJob);
    assert.equal(result.ok, false, JSON.stringify(payload));
    assert.equal(result.errors?.[0].field, 'payload');
  }
  // 显式 null = 未提供，不能把 type 改成 pipeline 后悄悄沿用 current 的空 payload
  const nullPayload = validateCapabilityPatch(jobs, { type: 'pipeline', payload: null }, queryJob);
  assert.equal(nullPayload.ok, false);
  assert.equal(nullPayload.errors?.[0].field, 'payload');
});

test('patch：pipeline 合法 payload 会被 trim 归一；current 已有合法 payload 时只改 type 即可', () => {
  const a = validateCapabilityPatch(jobs, { type: 'pipeline', payload: { pipelineIds: [' p-1 ', 'p-2'] } }, queryJob);
  assert.equal(a.ok, true);
  assert.deepEqual(a.value, { type: 'pipeline', payload: { pipelineIds: ['p-1', 'p-2'] } });

  const pipelineJob = { ...queryJob, type: 'pipeline', payload: { pipelineIds: ['p-1'] } };
  const b = validateCapabilityPatch(jobs, { name: '只改名' }, pipelineJob);
  assert.equal(b.ok, true);
  assert.deepEqual(b.value, { name: '只改名' });
});

test('patch：pipeline 只改 name 时 current payload 非法仍报错（合并结果不合法）', () => {
  const badPipeline = { ...queryJob, type: 'pipeline', payload: { pipelineIds: [] } };
  const result = validateCapabilityPatch(jobs, { name: 'x' }, badPipeline);
  assert.equal(result.ok, false);
  assert.equal(result.errors?.[0].field, 'payload');
});

test('patch：enabled 必须是布尔值，"false" 字符串被拒', () => {
  const result = validateCapabilityPatch(jobs, { enabled: 'false' }, queryJob);
  assert.equal(result.ok, false);
  assert.equal(result.errors?.[0].field, 'enabled');
  assert.match(result.errors?.[0].message ?? '', /必须是布尔值/);
});

test('patch：intervalSeconds 必须有限且 ≥30（不再 Math.max 钳制）', () => {
  for (const bad of ['1e400', Number.NaN, Number.POSITIVE_INFINITY, 5, -1]) {
    const result = validateCapabilityPatch(jobs, { intervalSeconds: bad }, queryJob);
    assert.equal(result.ok, false, String(bad));
    assert.equal(result.errors?.[0].field, 'intervalSeconds');
  }
  assert.equal(validateCapabilityPatch(jobs, { intervalSeconds: 5 }, queryJob).errors?.[0].message, '间隔秒数不能小于 30');
  assert.equal(validateCapabilityPatch(jobs, { intervalSeconds: '1e400' }, queryJob).errors?.[0].message, '间隔秒数必须是数字');
  assert.deepEqual(validateCapabilityPatch(jobs, { intervalSeconds: '60' }, queryJob).value, { intervalSeconds: 60 });
  assert.equal(validateCapabilityPatch(jobs, { intervalSeconds: 30 }, queryJob).ok, true);
});

test('patch：显式 undefined / null / 空白串视为未提供，沿用 current 且不返回该字段', () => {
  for (const patch of [{ name: undefined }, { name: null }, { sql: '   ' }, { type: null }]) {
    const result = validateCapabilityPatch(jobs, patch, queryJob);
    assert.equal(result.ok, true, JSON.stringify(patch));
    assert.deepEqual(result.value, {});
  }
});

test('patch：不修改入参 current 与 patch', () => {
  const current = clone(queryJob);
  const patch = { name: 'x', intervalSeconds: '60' };
  validateCapabilityPatch(jobs, patch, current);
  assert.deepEqual(current, queryJob);
  assert.deepEqual(patch, { name: 'x', intervalSeconds: '60' });
});

test('patch：showWhen 用合并后的值判断——type 未传时沿用 current 的 query，sql 仍校验', () => {
  const result = validateCapabilityPatch(jobs, { sql: 12 }, queryJob);
  assert.equal(result.ok, false);
  assert.equal(result.errors?.[0].field, 'sql');
});

test('patch：改 type=backup 时显式传的 sql 非法也被忽略（字段已隐藏）', () => {
  const result = validateCapabilityPatch(jobs, { type: 'backup', sql: 12 }, queryJob);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { type: 'backup' });
});

test('patch：一次多个错误都返回（errors 顺序按字段声明）', () => {
  const result = validateCapabilityPatch(jobs, { name: 12, intervalSeconds: 5 }, queryJob);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors?.map((e) => e.field), ['name', 'intervalSeconds']);
});

test('patch：jobs 契约的数组 showWhen（users）用 current 值判定可见性', () => {
  const users = getCapability('users')!;
  const nameField = users.fields.find((f) => f.key === 'name')!;
  assert.equal(fieldVisible(nameField, { action: 'create' }), true);
  assert.equal(fieldVisible(nameField, { action: 'drop' }), true);
  assert.equal(fieldVisible(nameField, { action: 'grant' }), true);
  assert.equal(fieldVisible(nameField, { action: 'list' }), false);
});
