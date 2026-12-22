// docs/38 T3：withQueryTimeout 的取消语义回归——看门狗只赢得竞态，不取消 work 本身；
// onTimeout 必须在超时错误抛出之后恰好触发一次（供调用方销毁连接/终结服务端语句）。
// 纯逻辑测试，不依赖真实引擎；Oracle callTimeout 缺省值与 DM 池语义属外部引擎门控
// 场景（docs/38 回归清单 3），此处只锁 timeout.ts 这一层共享契约。
import test from 'node:test';
import assert from 'node:assert/strict';
import { withQueryTimeout } from '../src/drivers/timeout';
import { DbError } from '../src/drivers/types';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('超时以 *_TIMEOUT/504 的 DbError 拒绝，onTimeout 在拒绝之后恰好调用一次', async () => {
  let onTimeoutCalls = 0;
  let sawOnTimeoutBeforeRejection = false;
  const started = Date.now();
  await assert.rejects(
    withQueryTimeout(delay(500), 60, {
      code: 'FAKE_TIMEOUT',
      label: '假驱动查询',
      onTimeout: () => {
        onTimeoutCalls += 1;
      },
    }),
    (err: any) => {
      // 拒绝发生在 setTimeout 回调内、onTimeout（setTimeout 0）之前。
      sawOnTimeoutBeforeRejection = onTimeoutCalls > 0;
      assert.ok(err instanceof DbError);
      assert.equal(err.code, 'FAKE_TIMEOUT');
      assert.equal(err.status, 504);
      assert.match(err.message, /假驱动查询超时（60ms）/);
      return true;
    },
  );
  assert.ok(Date.now() - started < 450, '看门狗应在 timeoutMs 附近就绪，而不是等 work 完成');
  // 先让超时错误赢得竞态，再断连接：拒绝观察到的瞬间 onTimeout 还没跑。
  assert.equal(sawOnTimeoutBeforeRejection, false);
  await delay(50); // 跨过 setTimeout(0) 宏任务
  assert.equal(onTimeoutCalls, 1);
});

test('work 正常完成时不触发 onTimeout（定时器已清理）', async () => {
  let onTimeoutCalls = 0;
  const value = await withQueryTimeout(Promise.resolve('ok'), 1000, {
    code: 'FAKE_TIMEOUT',
    label: '假驱动查询',
    onTimeout: () => { onTimeoutCalls += 1; },
  });
  assert.equal(value, 'ok');
  await delay(1200);
  assert.equal(onTimeoutCalls, 0);
});

test('work 先失败时透出原始错误，不伪装成超时', async () => {
  let onTimeoutCalls = 0;
  const boom = new Error('底层炸了');
  await assert.rejects(
    withQueryTimeout(Promise.reject(boom), 1000, {
      code: 'FAKE_TIMEOUT',
      label: '假驱动查询',
      onTimeout: () => { onTimeoutCalls += 1; },
    }),
    (err: any) => err === boom,
  );
  await delay(1200);
  assert.equal(onTimeoutCalls, 0);
});

test('省略或非法 timeoutMs 回落缺省 30s：短任务正常完成（缺省不可被测试强制触发）', async () => {
  // 缺省 30s 无法在单测里等满；这里锁「回落不缺省、不误伤」的行为面。
  // 缺省值本身的执行路径由 Oracle callTimeout / DM 原生超时在外部引擎门控 e2e 覆盖（docs/38 回归清单 3）。
  assert.equal(await withQueryTimeout(delay(10), undefined, { code: 'FAKE_TIMEOUT', label: '假驱动查询' }), undefined);
  assert.equal(await withQueryTimeout(Promise.resolve(7), 0, { code: 'FAKE_TIMEOUT', label: '假驱动查询' }), 7);
  assert.equal(await withQueryTimeout(Promise.resolve(8), -5, { code: 'FAKE_TIMEOUT', label: '假驱动查询' }), 8);
});

test('超时后 work 仍在跑不会造成未处理拒绝（结果被静默丢弃）', async () => {
  // T3 文档语义的机读面：调用方不提供 onTimeout 时，work 继续推进且无人消费。
  let workFinished = false;
  const work = delay(80).then(() => { workFinished = true; return 'late'; });
  await assert.rejects(
    withQueryTimeout(work, 20, { code: 'FAKE_TIMEOUT', label: '假驱动查询' }),
    (err: any) => err?.code === 'FAKE_TIMEOUT',
  );
  await delay(150);
  assert.equal(workFinished, true, '看门狗不取消 work 本身——这正是必须传 onTimeout 的原因');
});