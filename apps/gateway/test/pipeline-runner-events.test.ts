import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SETTINGS, type PipelineEvent, type PipelineInfo } from '@aidb/core';
import { ConnectionManager } from '../src/manager';
import { Store } from '../src/store';
import { runPipeline } from '../src/pipeline/runner';
import { runPipelineAndRecord } from '../src/features/pipelines';

// F-PL-4：步骤失败也必须发 done 终态，SSE 消费方才能拿到错误状态与错误原因。
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-pipeline-runner-'));
  for (const name of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(dir, name), { recursive: true });
  const file = join(dir, 'data.db');
  const seed = new DatabaseSync(file);
  seed.exec('CREATE TABLE existing_t (id INTEGER PRIMARY KEY)');
  seed.close();
  const config = {
    version: '0', home: dir, dbPath: join(dir, 'aidb.db'), host: '127.0.0.1', port: 0,
    token: 't', secret: 'secret', demoDir: join(dir, 'demo'), exportDir: join(dir, 'exports'),
    importDir: join(dir, 'imports'), backupDir: join(dir, 'backups'), attachmentDir: join(dir, 'attachments'),
    staticDir: join(dir, 'static'), production: false,
  };
  const store = new Store(config.dbPath, config.secret);
  const manager = new ConnectionManager(store, config, () => DEFAULT_SETTINGS);
  const conn = store.createConnection({ name: 'runner', engine: 'sqlite', database: file });
  return {
    dir, store, manager, conn, config,
    cleanup: async () => {
      await manager.closeAll();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('步骤失败也发 done 且 run.status=error / message 非空', async () => {
  const s = await setup();
  try {
    const settings = s.store.getSettings();
    s.store.saveSettings({ ...settings, features: { ...settings.features, pipelines: true } });
    const pipeline = s.store.createPipeline({
      name: '会失败的流水线',
      spec: {
        version: 1,
        steps: [
          { id: 'fetch', type: 'db.query', with: { connectionId: s.conn.id, sql: 'SELECT * FROM table_that_does_not_exist' } },
        ],
      } as any,
    }) as PipelineInfo;
    const events: PipelineEvent[] = [];
    const outcome = await runPipeline(
      { store: s.store, manager: s.manager, config: s.config as any },
      { pipeline, trigger: 'manual', onEvent: (event) => events.push(event) },
    );
    assert.equal(outcome.run.status, 'error');
    assert.ok(outcome.run.message && outcome.run.message.length > 0, '失败也要有可读 message');
    const last = events[events.length - 1];
    assert.equal(last?.type, 'done', '最后一个事件必须是 done 终态');
    if (last?.type === 'done') {
      assert.equal(last.run.status, 'error');
      assert.ok(last.run.error);
    }
    assert.equal(events.some((event) => event.type === 'step-error'), true);
  } finally {
    await s.cleanup();
  }
});
// P2-3：预检失败（坏 spec / 功能开关关闭）以前直接抛给路由，不留历史审计、SSE 没有 done。
// 现在必须补成一次已失败的运行：有历史、有审计、有终态事件，但不能假装成功。
async function withPipelineEnabled<T>(s: Awaited<ReturnType<typeof setup>>, fn: () => Promise<T>): Promise<T> {
  const settings = s.store.getSettings();
  s.store.saveSettings({ ...settings, features: { ...settings.features, pipelines: true } });
  return fn();
}

test('预检失败：坏 spec 落历史/审计并补发 done 终态，不再直接抛', async () => {
  const s = await setup();
  try {
    await withPipelineEnabled(s, async () => {
      const pipeline = s.store.createPipeline({ name: '坏 spec', spec: { version: 1, steps: [] } as any });
      const events: PipelineEvent[] = [];
      const run = await runPipelineAndRecord({ store: s.store, manager: s.manager, config: s.config as any }, pipeline, {
        trigger: 'manual',
        onEvent: (event) => events.push(event),
      });
      assert.equal(run.status, 'error');
      assert.match(String(run.error), /至少需要一个步骤/);
      assert.equal(run.message, run.error);
      assert.equal(run.trigger, 'manual');
      assert.ok(run.finishedAt);
      assert.deepEqual(run.steps, []);
      const last = events[events.length - 1];
      assert.equal(last?.type, 'done', '必须有 done 终态，SSE 才不会停在运行中');
      if (last?.type === 'done') {
        assert.equal(last.run.id, run.id);
        assert.equal(last.run.status, 'error');
      }
      assert.equal(events[0]?.type, 'run-start');
      const history = s.store.listPipelineRuns(pipeline.id, 20);
      assert.equal(history.length, 1);
      assert.equal(history[0].id, run.id);
      assert.equal(history[0].status, 'error');
      assert.equal(s.store.getPipeline(pipeline.id)?.lastStatus, 'error');
      assert.match(String(s.store.getPipeline(pipeline.id)?.lastError), /至少需要一个步骤/);
      const audit = s.store.listAudit({ limit: 50 }).find((item) => item.tool === 'pipeline.manual');
      assert.ok(audit, '预检失败也必须写审计');
      assert.equal(audit.status, 'error');
      assert.equal(audit.risk, 'write');
    });
  } finally {
    await s.cleanup();
  }
});

test('预检失败：功能开关关闭也落历史/审计并补发 done', async () => {
  const s = await setup();
  try {
    const settings = s.store.getSettings();
    s.store.saveSettings({ ...settings, features: { ...settings.features, pipelines: false } });
    const pipeline = s.store.createPipeline({
      name: '功能关闭',
      spec: { version: 1, steps: [{ id: 'fetch', type: 'db.query', with: { connectionId: s.conn.id, sql: 'SELECT 1 AS ok' } }] } as any,
    });
    const events: PipelineEvent[] = [];
    const run = await runPipelineAndRecord({ store: s.store, manager: s.manager, config: s.config as any }, pipeline, {
      trigger: 'manual',
      onEvent: (event) => events.push(event),
    });
    assert.equal(run.status, 'error');
    assert.match(String(run.error), /已在设置里关闭/);
    assert.equal(run.steps.length, 1);
    assert.equal(run.steps[0].status, 'pending', '预检失败时没有任何步骤真正执行');
    assert.equal(events[events.length - 1]?.type, 'done');
    assert.equal(s.store.listPipelineRuns(pipeline.id, 20).length, 1);
    assert.equal(s.store.getPipeline(pipeline.id)?.lastStatus, 'error');
    assert.ok(s.store.listAudit({ limit: 50 }).some((item) => item.tool === 'pipeline.manual' && item.status === 'error'));
  } finally {
    await s.cleanup();
  }
});

test('预检失败：预览/不记录调用不落历史、不写审计', async () => {
  const s = await setup();
  try {
    await withPipelineEnabled(s, async () => {
      const pipeline = s.store.createPipeline({ name: '仅预览', spec: { version: 1, steps: [] } as any });
      const preview = await runPipelineAndRecord({ store: s.store, manager: s.manager, config: s.config as any }, pipeline, {
        trigger: 'trial',
        previewOnly: true,
      });
      assert.equal(preview.status, 'error');
      const silent = await runPipelineAndRecord({ store: s.store, manager: s.manager, config: s.config as any }, pipeline, {
        trigger: 'manual',
        record: false,
      });
      assert.equal(silent.status, 'error');
      assert.equal(s.store.listPipelineRuns(pipeline.id, 20).length, 0);
      assert.equal(s.store.getPipeline(pipeline.id)?.lastStatus, undefined);
      assert.equal(s.store.listAudit({ limit: 50 }).some((item) => item.tool?.startsWith('pipeline.')), false);
    });
  } finally {
    await s.cleanup();
  }
});

test('预检失败：畸形 spec（steps 非数组、步骤非对象）也能安全生成失败运行', async () => {
  const s = await setup();
  try {
    await withPipelineEnabled(s, async () => {
      const pipeline = s.store.createPipeline({ name: '畸形', spec: { version: 1, steps: 'oops' } as any });
      const events: PipelineEvent[] = [];
      const run = await runPipelineAndRecord({ store: s.store, manager: s.manager, config: s.config as any }, pipeline, {
        trigger: 'manual',
        onEvent: (event) => events.push(event),
      });
      assert.equal(run.status, 'error');
      assert.deepEqual(run.steps, []);
      assert.equal(events[events.length - 1]?.type, 'done');

      const odd = s.store.createPipeline({ name: '怪步骤', spec: { version: 1, steps: [null, { type: 'nope' }, { id: 'x' }] } as any });
      const oddRun = await runPipelineAndRecord({ store: s.store, manager: s.manager, config: s.config as any }, odd, { trigger: 'manual' });
      assert.equal(oddRun.status, 'error');
      assert.equal(oddRun.steps.length, 3);
      assert.deepEqual(oddRun.steps.map((step) => step.id), ['step-1', 'step-2', 'x']);
      assert.equal(oddRun.steps[1].type, 'nope');
      assert.equal(oddRun.steps[2].label, 'x');
      assert.ok(oddRun.steps.every((step) => step.status === 'pending'));
    });
  } finally {
    await s.cleanup();
  }
});
