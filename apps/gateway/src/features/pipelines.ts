import { randomUUID } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  PIPELINE_STEP_KINDS,
  encodeSse,
  pipelineStepKind,
  sseHeaders,
  validatePipelineSpec,
  type PipelineCredentialInfo,
  type PipelineEvent,
  type PipelineInfo,
  type PipelineRunInfo,
  type PipelineSpec,
  type PipelineStepRun,
  type PipelineStepType,
} from '@aidb/core';
import type { GatewayConfig } from '../config';
import type { ConnectionManager } from '../manager';
import type { Store } from '../store';
import { runPipeline } from '../pipeline/runner';
import { checkPython } from '../pipeline/script';
import { PipelineAbortedError, PipelineError } from '../pipeline/types';
import { requestExecution, sseWrite } from '../routes/shared';

/**
 * 数据流处理的 REST 层。
 *
 * 运行有三条入口：界面「运行」（SSE）、界面「试运行到第 N 步」（JSON，目标端只
 * 渲染不执行）、调度器经进程内回调（见 server.ts 的 setPipelineRunner，调用
 * runPipelineAndRecord → runner）。三条路共用同一个 runner，行为不会漂。
 */

const ah =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res).catch(next);
  };

function badRequest(message: string, code = 'PIPELINE_INVALID', hint?: string): Error {
  return Object.assign(new Error(message), { code, status: 400, hint });
}

function notFound(message: string, code: string): Error {
  return Object.assign(new Error(message), { code, status: 404 });
}

function readSpec(store: Store, value: unknown, fallbackConnectionId?: string): PipelineSpec {
  if (!value || typeof value !== 'object') throw badRequest('缺少流水线定义 spec');
  const spec = value as PipelineSpec;
  // db.query 的只读分类要按步骤所连连接的方言做（PG 美元引用 / MySQL 反斜杠字符串）。
  const issues = validatePipelineSpec(spec, {
    engineFor: (connectionId) => store.getConnection(connectionId)?.engine,
    engine: fallbackConnectionId ? store.getConnection(fallbackConnectionId)?.engine : undefined,
  });
  if (issues.length) throw badRequest(`流水线定义有问题：${issues.map((issue) => issue.message).join('；')}`, 'PIPELINE_SPEC_INVALID', issues[0]?.message);
  return spec;
}

export interface PipelinesDeps {
  store: Store;
  manager: ConnectionManager;
  config: GatewayConfig;
}

export interface ExecuteOptions {
  trigger: 'manual' | 'scheduled' | 'trial';
  params?: Record<string, unknown>;
  previewOnly?: boolean;
  uptoIndex?: number;
  onEvent?: (event: PipelineEvent) => void;
  shouldAbort?: () => boolean;
  signal?: AbortSignal;
  executionId?: string;
  /** 定时任务用调度时刻作为批次时间，同一批次重跑得到同样的窗口。 */
  batchAt?: string;
  /** 试运行/预览只在内存里跑，不落历史、不回写断点，也不记写入审计。 */
  record?: boolean;
}

type ActiveSlot = { aborted: boolean; controller: AbortController };
/**
 * 正在运行的流水线（按 pipeline.id 的全进程互斥表）。
 *
 * 之前这张表是 HTTP 路由闭包里的局部变量，调度器直接调 runPipelineAndRecord 完全绕过，
 * 同一条流水线可以同时被定时任务和界面 /stream 跑，replace 的 TRUNCATE 与另一份的 INSERT
 * 交错。现在把互斥与取消信号下沉到 runPipelineAndRecord，HTTP 与调度器（以及 Agent）共用同一份。
 */
const ACTIVE = new Map<string, ActiveSlot>();

export function createPipelinesRouter(deps: PipelinesDeps): Router {
  const { store, manager, config } = deps;
  const router = Router();

  const requireEnabled = () => {
    if (store.getSettings().features.pipelines !== true) throw badRequest('数据流处理功能已在设置里关闭', 'PIPELINE_FEATURE_DISABLED');
  };

  const execute = async (pipeline: PipelineInfo, options: ExecuteOptions): Promise<PipelineRunInfo> => {
    // 互斥检查与占位 now 在 runPipelineAndRecord 里完成；这里只负责执行 id 的生命周期。
    const executionId = options.executionId ?? randomUUID();
    try {
      return await runPipelineAndRecord(deps, pipeline, { ...options, executionId });
    } finally {
      manager.releaseExecution(executionId);
    }
  };

  router.get('/', (_req, res) => {
    res.json({ pipelines: store.listPipelines() });
  });

  router.get('/meta', ah(async (_req, res) => {
    const settings = store.getSettings();
    res.json({
      steps: PIPELINE_STEP_KINDS,
      python: await checkPython(),
      enabled: settings.features.pipelines === true,
      scriptsEnabled: settings.features.pipelineScripts === true,
    });
  }));

  router.post('/validate', (req, res) => {
    const connectionId = typeof req.body?.connectionId === 'string' ? req.body.connectionId : undefined;
    res.json({
      issues: validatePipelineSpec(req.body?.spec ?? { version: 1, steps: [] }, {
        engineFor: (id) => store.getConnection(id)?.engine,
        engine: connectionId ? store.getConnection(connectionId)?.engine : undefined,
      }),
    });
  });

  router.get('/credentials', (_req, res) => {
    res.json({ credentials: store.listPipelineCredentials() });
  });

  router.post('/credentials', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const kind = String(body.kind ?? '');
    if (!name) throw badRequest('凭证需要名称');
    if (!['bearer', 'basic', 'apikey', 'header'].includes(kind)) throw badRequest('凭证类型不支持');
    const secret = (body.secret ?? {}) as Record<string, unknown>;
    if (kind === 'bearer' && !String(secret.token ?? '').trim()) throw badRequest('Bearer 凭证缺少 token');
    if (kind === 'basic' && !String(secret.username ?? '').trim()) throw badRequest('Basic 凭证缺少用户名');
    if ((kind === 'apikey' || kind === 'header') && !String(secret.value ?? '').trim()) throw badRequest('API Key 凭证缺少密钥值');
    const credential = store.createPipelineCredential({ name, kind: kind as PipelineCredentialInfo['kind'], secret });
    res.status(201).json({ credential });
  });

  router.delete('/credentials/:id', (req, res) => {
    store.deletePipelineCredential(req.params.id);
    res.status(204).end();
  });

  router.get('/runs/:runId', (req, res) => {
    const run = store.getPipelineRun(req.params.runId);
    if (!run) throw notFound('运行记录不存在', 'PIPELINE_RUN_NOT_FOUND');
    res.json({ run });
  });

  router.post('/', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) throw badRequest('流水线需要名称');
    const pipeline = store.createPipeline({
      name,
      description: typeof body.description === 'string' ? body.description : undefined,
      connectionId: typeof body.connectionId === 'string' ? body.connectionId : undefined,
      database: typeof body.database === 'string' ? body.database : undefined,
      spec: readSpec(store, body.spec, typeof body.connectionId === 'string' ? body.connectionId : undefined),
    });
    res.status(201).json({ pipeline });
  });

  const mustGet = (id: string): PipelineInfo => {
    const pipeline = store.getPipeline(id);
    if (!pipeline) throw notFound('流水线不存在', 'PIPELINE_NOT_FOUND');
    return pipeline;
  };

  router.put('/:id', (req, res) => {
    const existing = mustGet(req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const pipeline = store.updatePipeline(req.params.id, {
      name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : existing.name,
      description: typeof body.description === 'string' ? body.description : existing.description,
      connectionId: typeof body.connectionId === 'string' ? body.connectionId : existing.connectionId,
      database: typeof body.database === 'string' ? body.database : existing.database,
      spec:
        body.spec === undefined
          ? existing.spec
          : readSpec(store, body.spec, typeof body.connectionId === 'string' ? body.connectionId : existing.connectionId),
      enabled: body.enabled === undefined ? existing.enabled : Boolean(body.enabled),
    });
    res.json({ pipeline });
  });

  router.delete('/:id', (req, res) => {
    store.deletePipeline(req.params.id);
    res.status(204).end();
  });

  router.get('/:id/runs', (req, res) => {
    mustGet(req.params.id);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 20) || 20));
    res.json({ runs: store.listPipelineRuns(req.params.id, limit) });
  });

  router.post('/:id/state/reset', (req, res) => {
    mustGet(req.params.id);
    store.resetPipelineState(req.params.id);
    res.json({ pipeline: store.getPipeline(req.params.id) });
  });

  /** 试运行：跑到第 index 步（含），默认目标端只渲染不执行。 */
  router.post('/:id/trial', ah(async (req, res) => {
    requireEnabled();
    const pipeline = mustGet(req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const execution = requestExecution(manager, res);
    try {
      const run = await execute(pipeline, {
        trigger: 'trial',
        previewOnly: body.execute !== true,
        uptoIndex: body.index === undefined ? undefined : Math.max(0, Number(body.index) || 0),
        params: (body.params as Record<string, unknown>) ?? undefined,
        signal: execution.signal,
        executionId: execution.executionId,
      });
      if (!res.destroyed && !res.writableEnded) res.json({ run });
    } finally {
      execution.release();
    }
  }));

  router.post('/:id/run', ah(async (req, res) => {
    requireEnabled();
    const pipeline = mustGet(req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const execution = requestExecution(manager, res);
    try {
      const run = await execute(pipeline, {
        trigger: 'manual',
        params: (body.params as Record<string, unknown>) ?? undefined,
        signal: execution.signal,
        executionId: execution.executionId,
      });
      if (!res.destroyed && !res.writableEnded) res.json({ run });
    } finally {
      execution.release();
    }
  }));

  router.post('/:id/stream', ah(async (req, res) => {
    requireEnabled();
    const pipeline = mustGet(req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (ACTIVE.has(pipeline.id)) throw Object.assign(new Error('这条流水线正在运行'), { code: 'PIPELINE_BUSY', status: 409 });
    res.writeHead(200, sseHeaders());
    res.flushHeaders?.();
    let closed = false;
    let finished = false;
    const controller = new AbortController();
    const heartbeat = setInterval(() => {
      if (!finished && !closed && !res.writableEnded) sseWrite(res, ': ping\n\n');
    }, 15000);
    res.on('close', () => {
      if (!res.writableEnded) {
        closed = true;
        controller.abort();
      }
    });
    // sseWrite 护栏（docs/38 T7 同型）：慢客户端积压 >1MB 时 destroy；destroy 触发的 close
    // 置 closed 并 abort，走既有 shouldAbort 收敛，不新增清理路径。
    const send = (event: PipelineEvent) => {
      if (finished || closed || res.writableEnded) return;
      sseWrite(res, encodeSse(event));
    };
    try {
      await execute(pipeline, {
        trigger: 'manual',
        previewOnly: body.previewOnly === true,
        uptoIndex: body.uptoIndex === undefined ? undefined : Number(body.uptoIndex),
        params: (body.params as Record<string, unknown>) ?? undefined,
        onEvent: send,
        shouldAbort: () => closed,
        signal: controller.signal,
      });
      if (!closed && !res.writableEnded) res.end();
    } catch (err: any) {
      const message = err instanceof PipelineError || err instanceof PipelineAbortedError ? err.message : String(err?.message ?? '运行失败');
      if (!closed && !res.writableEnded) {
        send({ type: 'error', code: err?.code ?? 'PIPELINE_ERROR', message });
        res.end();
      }
    } finally {
      finished = true;
      clearInterval(heartbeat);
    }
  }));

  router.post('/:id/cancel', (req, res) => {
    const slot = ACTIVE.get(req.params.id);
    if (slot) {
      slot.aborted = true;
      slot.controller.abort();
    }
    res.json({ ok: Boolean(slot) });
  });

  return router;
}

/**
 * 预检失败（定义不合格或功能开关关闭）时补一个与 runner 同形的失败运行：
 * 历史、审计、SSE 终态事件都照常落，界面不会只剩一条没有终态的 error 事件。
 */
function preflightFailureRun(pipeline: PipelineInfo, options: ExecuteOptions, err: PipelineError, started: number): PipelineRunInfo {
  const raw = (pipeline.spec as unknown as { steps?: unknown } | undefined)?.steps;
  const source: unknown[] = Array.isArray(raw) ? raw : [];
  const batchAt = options.batchAt ?? new Date().toISOString();
  const startedAt = new Date(started).toISOString();
  const finishedAt = new Date().toISOString();
  const steps: PipelineStepRun[] = source.map((entry, index): PipelineStepRun => {
    const step = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
    const id = typeof step.id === 'string' && step.id ? step.id : `step-${index + 1}`;
    // 坏数据里的未知类型按原样记下来，不假装它是某个合法步骤。
    const type = (typeof step.type === 'string' ? step.type : 'map') as PipelineStepType;
    return {
      id,
      type,
      label: typeof step.label === 'string' && step.label.trim() ? step.label.trim() : id,
      role: pipelineStepKind(type)?.role ?? 'transform',
      status: 'pending',
    };
  });
  return {
    id: randomUUID(),
    pipelineId: pipeline.id,
    pipelineName: pipeline.name,
    trigger: options.trigger,
    status: 'error',
    batchAt,
    startedAt,
    finishedAt,
    durationMs: new Date(finishedAt).getTime() - started,
    rowsIn: 0,
    rowsOut: 0,
    error: err.message,
    message: err.message,
    steps,
  };
}

/**
 * 跑一条流水线并落库：历史、断点、审计都集中在这里，REST 与调度器共用，
 * 避免两条路径的记录方式漂开。断点只在成功时前进，失败保留旧水位。
 */
export async function runPipelineAndRecord(deps: PipelinesDeps, pipeline: PipelineInfo, options: ExecuteOptions): Promise<PipelineRunInfo> {
  const { store, manager, config } = deps;
  // 同一 pipeline 全进程互斥：HTTP /stream、/run、/trial 与调度器（server.ts → 本函数）共用。
  // busy 检查必须在任何 await 之前，占位必须同步完成，否则两个并发请求都能通过检查。
  if (ACTIVE.has(pipeline.id)) throw Object.assign(new Error('这条流水线正在运行'), { code: 'PIPELINE_BUSY', status: 409 });
  const slot: ActiveSlot = { aborted: false, controller: new AbortController() };
  ACTIVE.set(pipeline.id, slot);
  const generatedExecutionId = options.executionId ? undefined : randomUUID();
  const executionId = options.executionId ?? generatedExecutionId!;
  const signal = options.signal ? AbortSignal.any([options.signal, slot.controller.signal]) : slot.controller.signal;
  // signal 一 abort（断连 / 超时 / /cancel）就点名取消当前执行，让驱动层的看门狗与断连逻辑真正停下。
  // 与 requestExecution / server.ts 的既有监听是幂等的（cancelExecution 只是 Set.add + 标记）。
  const onAbort = () => manager.cancelExecution(executionId);
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  const started = Date.now();
  let outcome: Awaited<ReturnType<typeof runPipeline>>;
  try {
    outcome = await runPipeline({ store, manager, config }, {
      pipeline,
      trigger: options.trigger,
      params: options.params,
      previewOnly: options.previewOnly,
      batchAt: options.batchAt,
      uptoIndex: options.uptoIndex,
      onEvent: options.onEvent,
      shouldAbort: () => slot.aborted || options.shouldAbort?.() === true,
      signal,
      executionId,
    });
  } catch (err) {
    if (!(err instanceof PipelineError) || (err.code !== 'PIPELINE_SPEC_INVALID' && err.code !== 'PIPELINE_FEATURE_DISABLED')) throw err;
    // 预检失败（旧库里的坏 spec / 功能开关被关掉）发生在 runner 建 run 之前，以前直接抛给路由：
    // /stream 只剩一条 error 事件、没有 done，rest 返回 500，历史与审计也留不下痕迹。
    // 这里把预检失败补成一次「已失败的运行」：发出标准事件、落历史与审计，再照常返回 run。
    const failed = preflightFailureRun(pipeline, options, err, started);
    const emit = async (event: PipelineEvent) => {
      options.onEvent?.(event);
      if (options.onEvent) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    await emit({
      type: 'run-start',
      runId: failed.id,
      pipelineId: pipeline.id,
      batchAt: failed.batchAt,
      steps: failed.steps.map((step) => ({ id: step.id, label: step.label, type: step.type })),
    });
    await emit({ type: 'done', run: failed, durationMs: failed.durationMs ?? 0 });
    outcome = { run: failed, state: {} };
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (ACTIVE.get(pipeline.id) === slot) ACTIVE.delete(pipeline.id);
    if (generatedExecutionId) manager.releaseExecution(generatedExecutionId);
  }
  const run = outcome.run;
  // 只有「预览/试运行」跳过记录；trial 传 execute:true 是真实写入，必须像 /run 一样
  // 记历史、推进状态、写审计，否则执行过的写操作事后无法追溯。
  if (options.record === false || options.previewOnly === true) return run;
  store.recordPipelineRun(run);
  if (run.status === 'ok') {
    store.setPipelineState(pipeline.id, outcome.state);
    store.markPipelineRun(pipeline.id, 'ok');
  } else {
    store.markPipelineRun(pipeline.id, 'error', run.error);
  }
  store.addAudit({
    actor: 'user',
    connectionId: pipeline.connectionId,
    database: pipeline.database,
    tool: `pipeline.${options.trigger}`,
    risk: options.previewOnly ? 'read' : 'write',
    approval: options.trigger === 'scheduled' ? 'scheduled' : 'manual',
    status: run.status === 'ok' ? 'ok' : 'error',
    durationMs: Date.now() - started,
    meta: { pipeline: pipeline.name, pipelineId: pipeline.id, runId: run.id, steps: run.steps.length, rows: run.rowsOut, error: run.error },
  });
  return run;
}
