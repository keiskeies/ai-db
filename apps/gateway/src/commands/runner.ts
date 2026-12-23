import { getCommand,
  validateCommandInput,
  classifySql,
  type ArtifactType,
  type CommandDefinition,
  type CommandId,
  type CommandRunEvent,
  type CommandRunEventInput,
  type CommandRunInfo,
  type CommandRunInput,
  type CommandStepInfo,
} from '@aidb/core';
import type { ToolExecutor } from '../executor';
import type { ConnectionManager } from '../manager';
import type { Store } from '../store';
import type { CommandEventReplay } from '../store/runtime';
import { currentCorrelationId, logGateway, type GatewayLogger, type GatewayMetrics } from '../observability';
import { DbError } from '../drivers';
import { compareValues } from '../features/compare';
import { reconcileData, type ReconLevel, type ReconMapping } from '../features/reconcile';
import { generateReport } from '../features/report';
import { exportArtifact } from './export';
import { generateAgentReport } from './reportAgent';
import { compareSchemas } from '../features/schemaCompare';
import { throwIfAborted } from '../drivers/timeout';

interface RunState {
  info: CommandRunInfo;
  artifactId: string;
  artifactRunId: string;
  events: CommandRunEvent[];
  listeners: Set<(event: CommandRunEvent) => void>;
  controller: AbortController;
  seq: number;
  finished: boolean;
  cancellationRequested: boolean;
  executionStarted: boolean;
  waiters: Array<() => void>;
  /** 真正的 execute promise；终态 waiter 必须等它退出后才能结算。 */
  execution: Promise<void>;
}

/**
 * 一次命令运行**没有任何时长上限**（曾有，已删）。
 *
 * 这里曾经是整次运行的总时长上限：report 15 分钟、compare/fix 10 分钟、其余 120 秒，
 * 到点直接 cancel。一份 Agent 报告要跑 20~40 步、每步实测十几秒，慢服务商下超过 15 分钟完全正常，
 * 于是读者看到的就是「报告生成到一半被取消了」，原因还写成 COMMAND_TIMEOUT。
 * 命令自身不设这种总时长上限；Agent 报告路径另受宿主持久化回合的绝对预算约束。
 * 跑得久正是它还需要跑的信号，时长本身不是停止的理由。
 *
 * 中途也考虑过换成「静默判定」——连续 N 秒没有任何事件就算卡死。看着对，实际会误杀：
 * diff / fix 这类确定性步骤就是一整段没有可播报进度的计算（compareSchemas 一次读两侧全部表结构），
 * 忙但安静 ≠ 死了。所以这里连静默阈值也不留。真正需要边界的都在下一层，而且是有界的 I/O：
 *   - 每条查询的 queryTimeoutMs（默认 30 秒，各驱动都吃）与驱动连接超时；
 *   - 模型调用由 provider 的字节级看门狗兜底（AIDB_PROVIDER_STALL_MS，见 providers/common.ts）；
 *   - 技能子进程、HTTP 管道、MCP 各自带自己的超时。
 * 万一还是有一条运行永远挂着（多半是代码 bug），它留在 running 状态，用户可以按取消；
 * 宁可这样，也不要一刀切把健康运行丢掉。
 *
 * 该看得见「它还活着」的地方靠真实进度，不靠计时器：Agent 每步的 tool_call 经 onProgress
 * 上抛成 step_progress（report / compare 两条路径），确定性步骤按数据源逐段报进展。
 */

export interface StartCommandOptions {
  title?: string;
  originSessionId?: string;
  /** 在已有产物上追加一次运行，而不是新建产物。 */
  artifactId?: string;
}

interface StepResult {
  summary: string;
  result?: unknown;
}

const DIFF_STEP = 'schema-diff';

/**
 * 终态 run 在内存里的保留窗口：实时订阅依赖内存态；持久结果与有界事件日志
 * 落在 artifact_runs / artifact_run_events，窗口过后回放仍可用。
 */
const RUN_RETENTION_MS = 10 * 60 * 1000;

function defaultTitle(command: CommandDefinition, input: CommandRunInput): string {
  // 报告/对比用主题当标题：产物列表里「生成报告 · <连接 id>」对读者毫无意义。
  const subject = command.id === 'report' ? String(input.topic ?? '').trim() : command.id === 'compare' ? String(input.metric ?? '').trim() : '';
  if (subject) {
    // 报告按天保留：同名报告在同一天重跑还能区分「哪份是刚生成的」。
    const stamp = new Date().toLocaleDateString('zh-CN');
    return command.id === 'report' ? `${subject} · ${stamp}` : subject;
  }
  const labels = (input.sources ?? []).map((source) => source.label || source.connectionId).filter(Boolean);
  return `${command.title.zh}${labels.length ? ` · ${labels.join(' ↔ ')}` : ''}`;
}

export class CommandRunner {
  private runs = new Map<string, RunState>();
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(
    private readonly store: Store,
    private readonly manager: ConnectionManager,
    private readonly executor?: ToolExecutor,
    /** AIDB_HOME；用于在 Agent 报告里读取 AI_DB.md 的业务口径。 */
    private readonly home?: string,
    /** 导出目录；表单选择 Excel / PPT 时，运行成功后直接把文件落盘。 */
    private readonly exportDir?: string,
    private readonly metrics?: GatewayMetrics,
    private readonly logger: GatewayLogger = logGateway,
  ) {
    // 周期清扫兜底：终态超过保留窗口的条目即使漏挂延迟删除也会被回收
    this.sweeper = setInterval(() => this.sweepRuns(), 5 * 60 * 1000);
    this.sweeper.unref?.();
  }

  private sweepRuns(): void {
    const now = Date.now();
    for (const [runId, state] of this.runs) {
      if (!state.finished || !state.info.finishedAt) continue;
      if (now - new Date(state.info.finishedAt).getTime() > RUN_RETENTION_MS) this.runs.delete(runId);
    }
  }

  private scheduleEviction(state: RunState): void {
    const timer = setTimeout(() => {
      // 只删自己这条：同 id 不可能复用，但防御性地确认 map 里仍是同一份状态
      if (state.finished && this.runs.get(state.info.id) === state) this.runs.delete(state.info.id);
    }, RUN_RETENTION_MS);
    timer.unref?.();
  }

  start(commandId: string, input: CommandRunInput, options: StartCommandOptions = {}): CommandRunInfo {
    const command = getCommand(commandId);
    if (!command) throw Object.assign(new Error('命令不存在'), { code: 'COMMAND_NOT_FOUND', status: 404 });
    if (command.id === 'ask') throw Object.assign(new Error('自由提问请使用 Agent 会话'), { code: 'COMMAND_NOT_FOUND', status: 400 });
    const validation = validateCommandInput(command, input);
    if (!validation.ok) {
      throw Object.assign(new Error(validation.message), { code: 'INVALID_INPUT', status: 400, field: validation.field });
    }
    for (const source of input.sources ?? []) {
      if (!this.store.getConnection(source.connectionId)) {
        throw Object.assign(new Error(`连接不存在：${source.connectionId}`), { code: 'SOURCE_UNAVAILABLE', status: 404 });
      }
    }
    if (!command.artifact) throw Object.assign(new Error('该命令不产出产物'), { code: 'COMMAND_NOT_FOUND', status: 400 });

    const title = options.title?.trim() || defaultTitle(command, input);
    const steps = this.stepPlan(command);
    const artifact = options.artifactId
      ? this.store.getArtifact(options.artifactId)
      : this.store.createArtifact({
          type: command.artifact,
          title,
          spec: {
            version: 1,
            type: command.artifact,
            title,
            command: command.id,
            sources: input.sources ?? [],
            input,
          },
          originSessionId: options.originSessionId,
        });
    if (!artifact) throw Object.assign(new Error('产物不存在'), { code: 'ARTIFACT_NOT_FOUND', status: 404 });
    if (artifact.type !== command.artifact) {
      throw Object.assign(new Error('产物类型与命令不匹配'), { code: 'INVALID_INPUT', status: 400 });
    }
    this.store.updateArtifact(artifact.id, { status: 'running' });
    const run = this.store.addArtifactRun({
      artifactId: artifact.id,
      status: 'queued',
      input,
      steps: steps.map((step) => ({ ...step })),
    });
    const info: CommandRunInfo = {
      id: run.id,
      command: command.id,
      title,
      status: 'queued',
      input,
      steps,
      artifactId: artifact.id,
      createdAt: run.startedAt,
    };
    const state: RunState = {
      info,
      artifactId: artifact.id,
      artifactRunId: run.id,
      events: [],
      listeners: new Set(),
      controller: new AbortController(),
      seq: 0,
      finished: false,
      cancellationRequested: false,
      executionStarted: false,
      waiters: [],
      execution: Promise.resolve(),
    };
    state.execution = Promise.resolve().then(() => this.execute(command, state));
    void state.execution.catch(() => undefined);
    this.runs.set(run.id, state);
    this.emit(state, { type: 'run_started', runId: run.id, command: command.id, startedAt: new Date().toISOString() });
    this.metrics?.inc('aidb_command_runs_total', { command: command.id, status: 'started' });
    this.metrics?.gauge('aidb_command_runs_active', [...this.runs.values()].filter((item) => !item.finished).length);
    this.logger('info', 'command_run_started', { correlationId: currentCorrelationId(), runId: run.id, artifactId: artifact.id, command: command.id });
    return { ...info, steps: info.steps.map((step) => ({ ...step })) };
  }

  private storedRun(runId: string): CommandRunInfo | undefined {
    const run = this.store.getArtifactRun(runId);
    if (!run) return undefined;
    const artifact = this.store.getArtifact(run.artifactId);
    const spec = artifact?.spec as Record<string, unknown> | undefined;
    return {
      id: run.id,
      command: (typeof spec?.command === 'string' ? spec.command : artifact?.type ?? 'report') as CommandRunInfo['command'],
      title: artifact?.title ?? '命令运行',
      status: run.status,
      input: (run.input ?? {}) as CommandRunInput,
      steps: (run.steps ?? []) as CommandStepInfo[],
      artifactId: run.artifactId,
      ...(run.error ? { error: { code: 'COMMAND_FAILED', message: run.error } } : {}),
      createdAt: run.startedAt,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs: run.durationMs,
    };
  }

  get(runId: string): CommandRunInfo | undefined {
    const state = this.runs.get(runId);
    const info = state ? { ...state.info, steps: state.info.steps.map((step) => ({ ...step })) } : this.storedRun(runId);
    return info;
  }

  events(runId: string, after = 0): CommandRunEvent[] {
    return this.eventReplay(runId, after).events.map((item) => item.event);
  }

  eventReplay(runId: string, after = 0): CommandEventReplay {
    const state = this.runs.get(runId);
    if (!state) return this.store.commandEventReplay(runId, after);
    const events = state.events.filter((event) => event.seq > after).map((event) => ({ seq: event.seq, event }));
    const firstSeq = state.events[0]?.seq;
    return {
      events,
      firstSeq,
      lastSeq: state.seq,
      truncated: firstSeq !== undefined && after < firstSeq - 1,
    };
  }

  subscribe(runId: string, listener: (event: CommandRunEvent) => void): () => void {
    const state = this.runs.get(runId);
    if (!state) return () => undefined;
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  }

  isFinished(runId: string): boolean {
    const state = this.runs.get(runId);
    if (state) return state.finished;
    const status = this.store.getArtifactRun(runId)?.status;
    return !status || !['queued', 'running', 'waiting_approval'].includes(status);
  }

  /** 等待底层 execute 真正退出；即使调用方提前停止等待，也可用它排空后台工作。 */
  waitForExecution(runId: string): Promise<void> {
    return this.runs.get(runId)?.execution ?? Promise.resolve();
  }

  /**
   * 契约 K2：可选超时。超时选择 reject（而非 resolve undefined）：消费方 server.ts 的
   * artifactRunner 用 catch 把 reject 转成 { ok:false, message }，scheduler 据此记失败并
   * 释放 running 槽；resolve undefined 只会得到含糊的「未完成」，reject 能带上超时原因。
   * 不传 timeoutMs 时行为与旧版一致（一直等到终态）。
   */
  waitForRun(runId: string, timeoutMs?: number): Promise<CommandRunInfo | undefined> {
    const state = this.runs.get(runId);
    if (!state) return Promise.resolve(this.storedRun(runId));
    const snapshot = (): CommandRunInfo => ({ ...state.info, steps: state.info.steps.map((step) => ({ ...step })) });
    if (state.finished) return Promise.resolve(snapshot());
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = (): void => {
        if (timer) clearTimeout(timer);
        resolve(snapshot());
      };
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          // 摘掉 waiter，避免终态到来时再 resolve 一个已被拒绝的 Promise（也防 waiters 泄漏）
          const index = state.waiters.indexOf(waiter);
          if (index >= 0) state.waiters.splice(index, 1);
          reject(Object.assign(new Error(`等待命令运行结束超时（${Math.round(timeoutMs / 1000)} 秒）：${runId}`), { code: 'COMMAND_WAIT_TIMEOUT' }));
        }, timeoutMs);
        timer.unref?.();
      }
      state.waiters.push(waiter);
    });
  }

  startArtifact(artifactId: string): CommandRunInfo {
    const artifact = this.store.getArtifact(artifactId);
    if (!artifact) throw Object.assign(new Error('产物不存在'), { code: 'ARTIFACT_NOT_FOUND', status: 404 });
    const spec = artifact.spec as Record<string, unknown>;
    const command = (typeof spec.command === 'string' ? spec.command : artifact.type) as CommandId;
    const input = (spec.input && typeof spec.input === 'object' ? spec.input : { sources: spec.sources }) as CommandRunInput;
    return this.start(command, input, { artifactId: artifact.id, title: artifact.title });
  }

  cancel(runId: string): boolean {
    const state = this.runs.get(runId);
    if (!state || state.finished) return false;
    if (state.cancellationRequested) return true;
    state.cancellationRequested = true;
    state.controller.abort(new DbError('命令运行已取消', { code: 'ABORTED' }));
    // 只有 execute 尚未开始才能证明没有任何底层工作；此时可立即落终态。
    // 已开始的运行由 execute 的 finally 在 executeStep/导出/清理退出后结算。
    if (!state.executionStarted) this.finishCanceled(state);
    return true;
  }

  private finishCanceled(state: RunState): void {
    if (state.finished) return;
    state.info.status = 'canceled';
    state.info.finishedAt = new Date().toISOString();
    state.info.durationMs = state.info.startedAt ? Date.now() - new Date(state.info.startedAt).getTime() : undefined;
    for (const step of state.info.steps) {
      if (step.status === 'running') {
        step.status = 'canceled';
        step.finishedAt = state.info.finishedAt;
      }
    }
    try {
      this.store.updateArtifactRun(state.artifactRunId, {
        status: 'canceled',
        steps: state.info.steps,
        result: null,
        finishedAt: state.info.finishedAt,
        durationMs: state.info.durationMs,
      });
    } catch (err) {
      this.logger('error', 'command_cancel_persist_failed', {
        correlationId: currentCorrelationId(), runId: state.info.id,
        error: { name: (err as Error)?.name, message: (err as Error)?.message },
      });
    }
    try {
      this.store.updateArtifact(state.artifactId, { status: 'ready' });
    } catch (err) {
      this.logger('error', 'command_cancel_artifact_persist_failed', {
        correlationId: currentCorrelationId(), runId: state.info.id,
        error: { name: (err as Error)?.name, message: (err as Error)?.message },
      });
    }
    this.finish(state, 'canceled');
  }

  private stepPlan(command: CommandDefinition): CommandStepInfo[] {
    switch (command.id) {
      case 'diff':
        return [{ id: DIFF_STEP, label: '结构差异', kind: 'deterministic', status: 'pending' }];
      case 'recon':
        return [{ id: 'recon', label: '数据对账', kind: 'deterministic', status: 'pending' }];
      case 'report':
        return [{ id: 'report', label: '生成报告', kind: 'deterministic', status: 'pending' }];
      case 'compare':
        return [{ id: 'compare', label: '分析对比', kind: 'agent', status: 'pending' }];
      case 'fix':
        return [{ id: 'fix', label: '体检与修复计划', kind: 'deterministic', status: 'pending' }];
      default:
        return [{ id: 'run', label: command.title.zh, kind: command.execution === 'deterministic' ? 'deterministic' : 'agent', status: 'pending' }];
    }
  }

  private async execute(command: CommandDefinition, state: RunState): Promise<void> {
    try {
      throwIfAborted(state.controller.signal);
      state.executionStarted = true;
      state.info.status = 'running';
      state.info.startedAt = new Date().toISOString();
      this.store.updateArtifactRun(state.artifactRunId, { status: 'running' });
      const step = state.info.steps[0];
      step.status = 'running';
      step.startedAt = new Date().toISOString();
      this.emit(state, { type: 'step_started', runId: state.info.id, stepId: step.id, label: step.label, kind: step.kind });
      throwIfAborted(state.controller.signal);
      const result = await this.executeStep(command, state, step);
      throwIfAborted(state.controller.signal);
      step.status = 'ok';
      step.summary = result.summary;
      step.finishedAt = new Date().toISOString();
      step.durationMs = step.startedAt ? Date.now() - new Date(step.startedAt).getTime() : 0;
      // 导出依赖最新 run.result，但成功终态必须等导出及其清理结束后再落盘。
      // 取消发生在导出期间时，持久状态仍是 running，不会闪现 succeeded。
      this.store.updateArtifactRun(state.artifactRunId, {
        status: 'running',
        steps: state.info.steps,
        result: result.result,
      });
      // 表单里选了文件格式，就应该真的拿到文件；导出失败只记录，不改变报告本身的结果。
      const file = await this.exportIfRequested(command, state).catch((err: any) => `导出失败：${err?.message ?? '未知错误'}`);
      throwIfAborted(state.controller.signal);
      if (file) step.summary = `${step.summary} · ${file}`;
      state.info.status = 'succeeded';
      state.info.finishedAt = new Date().toISOString();
      state.info.durationMs = state.info.startedAt ? Date.now() - new Date(state.info.startedAt).getTime() : 0;
      this.store.updateArtifactRun(state.artifactRunId, {
        status: 'succeeded',
        steps: state.info.steps,
        result: result.result,
        finishedAt: state.info.finishedAt,
        durationMs: state.info.durationMs,
      });
      throwIfAborted(state.controller.signal);
      this.emit(state, {
        type: 'step_succeeded',
        runId: state.info.id,
        stepId: step.id,
        summary: step.summary,
        durationMs: step.durationMs,
      });
      this.store.updateArtifact(state.artifactId, { status: 'ready' });
      this.emit(state, {
        type: 'artifact_ready',
        runId: state.info.id,
        artifactId: state.artifactId,
        artifactType: command.artifact as ArtifactType,
        title: state.info.title,
      });
      this.finish(state, 'succeeded');
    } catch (err: any) {
      if (state.controller.signal.aborted) return;
      const step = state.info.steps[0];
      step.status = 'error';
      step.error = { code: err?.code ?? 'COMMAND_FAILED', message: err?.message ?? '命令执行失败' };
      step.finishedAt = new Date().toISOString();
      step.durationMs = step.startedAt ? Date.now() - new Date(step.startedAt).getTime() : 0;
      this.emit(state, {
        type: 'step_failed',
        runId: state.info.id,
        stepId: step.id,
        error: step.error,
      });
      state.info.status = 'failed';
      state.info.error = step.error;
      state.info.finishedAt = new Date().toISOString();
      state.info.durationMs = state.info.startedAt ? Date.now() - new Date(state.info.startedAt).getTime() : 0;
      this.store.updateArtifactRun(state.artifactRunId, {
        status: 'failed',
        steps: state.info.steps,
        error: step.error.message,
        finishedAt: state.info.finishedAt,
        durationMs: state.info.durationMs,
        // 查询失败的报告保留已算出的部分结果（质量提示/降级原因随 spec 落盘），
        // 但终态是 failed：读取方可以展示，不能当作完整成功。
        ...(err?.reportResult !== undefined ? { result: err.reportResult } : {}),
      });
      this.store.updateArtifact(state.artifactId, { status: 'error' });
      this.emit(state, { type: 'error', runId: state.info.id, code: step.error.code, message: step.error.message });
      this.finish(state, 'failed');
    } finally {
      // 取消只表示“请求停止”；底层步骤和导出彻底退出后才允许发布 canceled 终态。
      if (state.cancellationRequested) this.finishCanceled(state);
    }
  }

  private async exportIfRequested(command: CommandDefinition, state: RunState): Promise<string | undefined> {
    if (command.id !== 'report' || !this.exportDir) return undefined;
    const format = state.info.input.format;
    if (format !== 'xlsx' && format !== 'pptx') return undefined;
    const exported = await exportArtifact(this.store, { exportDir: this.exportDir }, state.artifactId, format, state.controller.signal);
    throwIfAborted(state.controller.signal);
    return `已导出 ${format.toUpperCase()}：${exported.path}`;
  }

  /**
   * 把一次进度上报变成 step_progress 事件。
   *
   * 计时器被去掉之后，「它还在跑」只能靠这个让人看见：Agent 每走一步（tool_call）
   * 都会经 onProgress 上抛到这里，界面上的运行日志也就有了中间内容
   * （原本只有首尾两条，读者盯着一个不动的进度条等十几分钟）。
   */
  private reportProgress(state: RunState, step: CommandStepInfo, message: string, current?: number, total?: number): void {
    if (state.finished) return;
    this.emit(state, { type: 'step_progress', runId: state.info.id, stepId: step.id, message, current, total });
  }

  private async executeStep(command: CommandDefinition, state: RunState, step: CommandStepInfo): Promise<StepResult> {
    throwIfAborted(state.controller.signal);
    switch (command.id) {
      case 'diff': {
        const [left, right] = state.info.input.sources ?? [];
        const started = Date.now();
        const diff = await compareSchemas(
          this.store,
          this.manager,
          left.connectionId,
          left.database,
          right.connectionId,
          right.database,
          {
            includeDrops: state.info.input.includeDrops === true,
            tables: Array.isArray(state.info.input.tables) ? (state.info.input.tables as string[]) : undefined,
            signal: state.controller.signal,
          },
        );
        throwIfAborted(state.controller.signal);
        this.store.addAudit({
          actor: 'user',
          connectionId: left.connectionId,
          database: left.database,
          tool: 'command.diff',
          risk: 'read',
          approval: 'none',
          status: 'ok',
          durationMs: Date.now() - started,
          meta: {
            runId: state.info.id,
            artifactId: state.artifactId,
            sourceId: left.connectionId,
            targetId: right.connectionId,
            tables: state.info.input.tables ?? null,
          },
        });
        return {
          summary: `${diff.tables.length} 张表 · ${diff.summary.statements} 条语句${
            diff.tables.some((table) => table.changes.some((change) => change.destructive)) ? ' · 含破坏性变更' : ''
          }`,
          result: diff,
        };
      }
      case 'recon': {
        const input = state.info.input as Record<string, unknown>;
        const mapping = input.mapping as ReconMapping | undefined;
        if (!mapping || typeof mapping !== 'object') {
          throw Object.assign(new Error('需要键与字段映射'), { code: 'RECON_MAPPING_REQUIRED', status: 400 });
        }
        if (!mapping.mode || !mapping.left?.connectionId || !mapping.right?.connectionId) {
          throw Object.assign(new Error('对账映射缺少 mode / 左右数据源连接，请重新选择两侧数据源'), { code: 'INVALID_INPUT', status: 400 });
        }
        const started = Date.now();
        const level = (input.level === 'keys' || input.level === 'fields' ? input.level : 'counts') as ReconLevel;
        const result = await reconcileData(
          this.store,
          this.manager,
          { ...mapping, maxKeys: Number(input.maxKeys) || mapping.maxKeys },
          level,
          state.controller.signal,
        );
        throwIfAborted(state.controller.signal);
        this.store.addAudit({
          actor: 'user',
          connectionId: mapping.left?.connectionId,
          database: mapping.left?.database,
          tool: 'command.recon',
          risk: 'read',
          approval: 'none',
          status: 'ok',
          durationMs: Date.now() - started,
          meta: {
            runId: state.info.id,
            artifactId: state.artifactId,
            left: mapping.left,
            right: mapping.right,
            level,
            comparedKeys: result.summary.comparedKeys,
            truncated: result.summary.truncated,
          },
        });
        const parts = [
          `${result.summary.comparedKeys} 键`,
          `${result.summary.missingInRight} 缺失`,
          `${result.summary.extraInRight} 多余`,
          `${result.summary.valueChanged} 改值`,
        ];
        if (result.summary.typeDrift) parts.push(`${result.summary.typeDrift} 类型漂移`);
        return { summary: parts.join(' · '), result };
      }
      case 'report': {
        const input = state.info.input as Record<string, unknown>;
        const sources = (input.sources ?? []) as Array<{ connectionId: string; database?: string; label?: string }>;
        const started = Date.now();
        const topic = String(input.topic ?? '数据概览');
        const tables = Array.isArray(input.tables) ? (input.tables as string[]) : undefined;
        const period = input.period;
        const audience = ['executive', 'business', 'technical'].includes(String(input.audience))
          ? (String(input.audience) as 'executive' | 'business' | 'technical')
          : undefined;
        // 读者给的目标值：环比与同比回答不了「离计划还差多少」。
        const target = typeof input.target === 'string' && input.target.trim() ? input.target.trim() : undefined;
        const settings = this.store.getSettings();
        let spec;
        if (settings.agent.provider !== 'local' && this.executor) {
          try {
            spec = await generateAgentReport(
              this.store,
              this.manager,
              this.executor,
              { sources, topic, tables, period, audience, target, home: this.home },
              state.controller.signal,
              (message, current, total) => this.reportProgress(state, step, message, current, total),
            );
            spec.meta.notes = [...(spec.meta.notes ?? []), '报告由 Agent 查数并生成；数字经过工具结果来源校验。'];
          } catch (err: any) {
            throwIfAborted(state.controller.signal);
            spec = await generateReport(this.store, this.manager, { sources, topic, tables, period, audience, target }, state.controller.signal);
            const reason = `Agent 报告未生成，已回退确定性统计：${err?.message ?? '未知错误'}`;
            spec.meta.notes = [...(spec.meta.notes ?? []), reason];
            // 降级必须让读者看得见：确定性报告只有规模盘点与固定口径指标，
            // 如果它在界面上和 Agent 报告长得一模一样，用户会把它当成分析结论。
            spec.meta.degraded = spec.meta.degraded ? `${reason}；${spec.meta.degraded}` : reason;
          }
        } else {
          spec = await generateReport(this.store, this.manager, { sources, topic, tables, period, audience, target }, state.controller.signal);
        }
        throwIfAborted(state.controller.signal);
        const queryIssues = spec.meta.queryErrors ?? [];
        if (queryIssues.length) {
          // 查询失败不是「没数据」：报告仍保留已算出的部分，但运行不能标 succeeded，
          // 否则读者/调度器会把不完整统计当完整结论。
          const message = `报告统计不完整：${queryIssues.length} 项查询失败`;
          this.store.addAudit({
            actor: 'user',
            connectionId: sources[0]?.connectionId,
            database: sources[0]?.database,
            tool: 'command.report',
            risk: 'read',
            approval: 'none',
            status: 'error',
            durationMs: Date.now() - started,
            meta: {
              runId: state.info.id,
              artifactId: state.artifactId,
              sources: sources.map((source) => source.connectionId),
              queryErrors: queryIssues.length,
              stages: [...new Set(queryIssues.map((issue) => issue.stage))],
            },
          });
          throw Object.assign(new Error(message), { code: 'REPORT_INCOMPLETE', reportResult: spec });
        }
        this.store.addAudit({
          actor: 'user',
          connectionId: sources[0]?.connectionId,
          database: sources[0]?.database,
          tool: 'command.report',
          risk: 'read',
          approval: 'none',
          status: 'ok',
          durationMs: Date.now() - started,
          meta: {
            runId: state.info.id,
            artifactId: state.artifactId,
            sources: sources.map((source) => source.connectionId),
            layout: spec.layout,
            sections: spec.sections.length,
            charts: spec.sections.flatMap((section) =>
              section.blocks.filter((block) => block.kind === 'chart').map((block) => block.chartType ?? 'bar'),
            ),
          },
        });
        return { summary: `${spec.sections.length} 个章节 · ${spec.layout}`, result: spec };
      }
      case 'compare': {
        const input = state.info.input as Record<string, unknown>;
        const sources = (input.sources ?? []) as Array<{ connectionId: string; database?: string; label?: string }>;
        const started = Date.now();
        const metric = String(input.metric ?? '指标');
        const leftLabel = String(input.leftLabel ?? 'A');
        const rightLabel = String(input.rightLabel ?? 'B');
        const queryA = typeof input.queryA === 'string' ? input.queryA : undefined;
        const queryB = typeof input.queryB === 'string' ? input.queryB : undefined;
        const settings = this.store.getSettings();
        let spec;
        if (settings.agent.provider !== 'local' && this.executor) {
          try {
            spec = await generateAgentReport(this.store, this.manager, this.executor, {
              sources,
              topic: metric,
              mode: 'compare',
              leftLabel,
              rightLabel,
              queryA,
              queryB,
            }, state.controller.signal, (message, current, total) => this.reportProgress(state, step, message, current, total));
            spec.meta.notes = [...(spec.meta.notes ?? []), '对比由 Agent 查数并生成；数字经过工具结果来源校验。'];
          } catch (err: any) {
            throwIfAborted(state.controller.signal);
            spec = await compareValues(this.store, this.manager, { sources, metric, leftLabel, rightLabel, queryA, queryB });
            spec.meta.notes = [...(spec.meta.notes ?? []), `Agent 对比未生成，已回退确定性对比：${err?.message ?? '未知错误'}`];
          }
        } else {
          spec = await compareValues(this.store, this.manager, { sources, metric, leftLabel, rightLabel, queryA, queryB });
        }
        throwIfAborted(state.controller.signal);
        this.store.addAudit({
          actor: 'user',
          connectionId: sources[0]?.connectionId,
          database: sources[0]?.database,
          tool: 'command.compare',
          risk: 'read',
          approval: 'none',
          status: 'ok',
          durationMs: Date.now() - started,
          meta: {
            runId: state.info.id,
            artifactId: state.artifactId,
            sources: sources.map((source) => source.connectionId),
            metric,
          },
        });
        return { summary: `对比 ${sources.length} 个源 · ${spec.layout}`, result: spec };
      }
      case 'fix': {
        const input = state.info.input as Record<string, unknown>;
        const sources = (input.sources ?? []) as Array<{ connectionId: string; database?: string; label?: string }>;
        const source = sources[0];
        if (!source) throw Object.assign(new Error('缺少连接'), { code: 'INVALID_INPUT', status: 400 });
        if (!this.executor) throw Object.assign(new Error('执行器未初始化'), { code: 'COMMAND_FAILED', status: 500 });
        const started = Date.now();
        // 修复体检也是 AI 工具调用：与主 Agent 同一套业务上下文（表/列禁用）守卫，
        // 否则被禁用的表或列会从体检发现里回显，甚至出现在修复计划里。
        const fixDatabase = source.database ?? this.store.getConnection(source.connectionId)?.database;
        const fixBundle = this.store.agentContextBundle(source.connectionId, fixDatabase);
        const fixCall = { id: `fix-${state.info.id}`, name: 'audit_database', args: { connectionId: source.connectionId, database: source.database } };
        const audit = await this.executor.execute(fixCall, {
          sessionId: `command:${state.info.id}`,
          connectionId: source.connectionId,
          database: source.database,
          disabledTables: fixBundle.disabledTables,
          disabledColumns: fixBundle.disabledColumns,
          signal: state.controller.signal,
        });
        throwIfAborted(state.controller.signal);
        if (!audit.ok) {
          throw Object.assign(new Error(audit.error?.message ?? '体检失败'), { code: audit.error?.code ?? 'FIX_FAILED', status: 400 });
        }
        const data = (audit.data ?? {}) as {
          findings?: Array<{ severity: string; code: string; title: string; table?: string; detail: string; suggestedSql?: string }>;
          summary?: Record<string, number>;
        };
        const findings = (data.findings ?? []).map((finding) => {
          let risk: 'read' | 'write' | 'ddl' | 'destructive' = 'read';
          if (finding.suggestedSql) {
            try {
              risk = classifySql(finding.suggestedSql).risk;
            } catch {
              risk = 'ddl';
            }
          }
          return {
            ...finding,
            risk,
            requiresBackup: risk === 'ddl' || risk === 'destructive',
            sql: finding.suggestedSql,
          };
        });
        const mode = input.mode === 'repair' ? 'repair' : 'check';
        const plan = mode === 'repair'
          ? findings.filter((finding) => Boolean(finding.sql)).map((finding) => ({
              finding: finding.code,
              table: finding.table,
              title: finding.title,
              sql: finding.sql,
              risk: finding.risk,
              requiresBackup: finding.requiresBackup,
            }))
          : [];
        this.store.addAudit({
          actor: 'user',
          connectionId: source.connectionId,
          database: source.database,
          tool: mode === 'repair' ? 'command.fix.plan' : 'command.fix.check',
          risk: 'read',
          approval: 'none',
          status: 'ok',
          durationMs: Date.now() - started,
          meta: {
            runId: state.info.id,
            artifactId: state.artifactId,
            findings: findings.length,
            plan: plan.length,
          },
        });
        const summary = data.summary ?? {};
        return {
          summary: `${summary.tablesChecked ?? 0} 张表 · ${findings.length} 项发现${plan.length ? ` · ${plan.length} 条计划` : ''}`,
          result: {
            mode,
            connection: source,
            summary,
            findings,
            plan,
            note: mode === 'repair'
              ? '修复计划已生成；v1 不自动执行，执行前必须备份并逐条审批。'
              : '当前为只检查模式，未生成写操作。',
          },
        };
      }
      default:
        throw Object.assign(new Error(`命令 ${command.id} 尚未实现`), { code: 'COMMAND_NOT_IMPLEMENTED', status: 501 });
    }
  }

  private recordFinished(state: RunState, status: 'succeeded' | 'failed' | 'canceled'): void {
    this.metrics?.inc('aidb_command_runs_total', { command: state.info.command, status });
    this.metrics?.observe('aidb_command_run_duration_ms', state.info.durationMs ?? 0, { command: state.info.command, status });
    this.metrics?.gauge('aidb_command_runs_active', [...this.runs.values()].filter((item) => !item.finished).length);
    this.logger(status === 'failed' ? 'error' : 'info', 'command_run_finished', {
      correlationId: currentCorrelationId(), runId: state.info.id, artifactId: state.artifactId,
      command: state.info.command, status, durationMs: state.info.durationMs, errorCode: state.info.error?.code,
    });
  }

  private finish(state: RunState, status: 'succeeded' | 'failed' | 'canceled'): void {
    if (state.finished) return;
    if (state.cancellationRequested && status !== 'canceled') {
      this.finishCanceled(state);
      return;
    }
    state.info.status = status;
    state.finished = true;
    this.emit(state, {
      type: 'run_finished',
      runId: state.info.id,
      status,
      durationMs: state.info.durationMs ?? 0,
    });
    state.listeners.clear();
    for (const resolve of state.waiters.splice(0)) resolve();
    this.recordFinished(state, status);
    this.scheduleEviction(state);
  }

  private emit(state: RunState, event: CommandRunEventInput): void {
    const full = { ...event, seq: ++state.seq } as CommandRunEvent;
    state.events.push(full);
    if (state.events.length > 500) state.events.shift();
    try {
      this.store.appendCommandEvent(state.artifactRunId, full.seq, full);
    } catch (err) {
      this.logger('error', 'command_event_persist_failed', {
        correlationId: currentCorrelationId(), runId: state.info.id, seq: full.seq,
        error: { name: (err as Error)?.name, message: (err as Error)?.message },
      });
    }
    for (const listener of state.listeners) listener(full);
  }
}
