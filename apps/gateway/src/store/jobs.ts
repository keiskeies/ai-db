import { randomUUID } from 'node:crypto';
import type {
  JobInfo,
  PipelineCredentialInfo,
  PipelineInfo,
  PipelineRunInfo,
  PipelineSpec,
} from '@aidb/core';
import { StoreDb, iso } from './db';
import type { PipelineCredentialSecret } from '../pipeline/types';

/** 与 jobs 能力契约（packages/core/src/capabilities/jobs.json）的 min 保持一致。 */
const MIN_JOB_INTERVAL_SECONDS = 30;
const JOB_TYPES = ['query', 'backup', 'pipeline'] as const;

/** 400 业务错误：与 routes 的 throw Object.assign(new Error(...), {code,status,field}) 约定一致。 */
function jobInputError(field: string, message: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_INPUT', status: 400, field });
}

function assertJobType(type: unknown): asserts type is JobInfo['type'] {
  if (!JOB_TYPES.includes(type as JobInfo['type'])) throw jobInputError('type', '类型只能是 query / backup / pipeline');
}

/** 间隔秒数必须是 ≥30 的有限数字；不做 Math.max 钳制，越界直接 400。 */
function assertJobInterval(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw jobInputError('intervalSeconds', '间隔秒数必须是数字');
  if (value < MIN_JOB_INTERVAL_SECONDS) throw jobInputError('intervalSeconds', `间隔秒数不能小于 ${MIN_JOB_INTERVAL_SECONDS}`);
  return value;
}

/** query 必须有 SQL；backup 不要求。pipeline 的载荷在 normalizeJobPayload 里处理。 */
function assertJobConsistency(type: JobInfo['type'], sql: string | undefined): void {
  if (type === 'query') {
    if (typeof sql !== 'string' || !sql.trim()) throw jobInputError('sql', 'SQL必填');
  }
}

export class JobsRepo {
  constructor(private db: StoreDb) {}

  // ---------- jobs ----------
  /**
   * pipeline 载荷的写入不变量：至少一条、逐条非空字符串、去空白去重，且必须指向已保存的流水线。
   * 只在运行时才发现「流水线已被删除」会让任务到点才失败并留下历史，所以在写入层就拒绝。
   */
  private normalizeJobPayload(type: JobInfo['type'], payload: JobInfo['payload'] | undefined): JobInfo['payload'] | undefined {
    if (type !== 'pipeline') return payload;
    const raw = payload && Array.isArray(payload.pipelineIds) ? payload.pipelineIds : [];
    const ids: string[] = [];
    for (const value of raw) {
      if (typeof value !== 'string' || !value.trim()) throw jobInputError('payload', '数据流任务至少要选一条流水线');
      const id = value.trim();
      if (!ids.includes(id)) ids.push(id);
    }
    if (!ids.length) throw jobInputError('payload', '数据流任务至少要选一条流水线');
    const missing = ids.filter((id) => !this.getPipeline(id));
    if (missing.length) throw jobInputError('payload', `所选的流水线不存在：${missing.join('、')}`);
    return { pipelineIds: ids };
  }

  private rowToJob(row: Record<string, any>): JobInfo {
    let payload: JobInfo['payload'];
    if (row.payload) {
      try {
        payload = JSON.parse(row.payload) as JobInfo['payload'];
      } catch {
        payload = undefined;
      }
    }
    return {
      id: row.id,
      name: row.name,
      connectionId: row.connection_id,
      database: row.database_name ?? undefined,
      type: row.type,
      sql: row.sql ?? undefined,
      payload,
      intervalSeconds: row.interval_seconds,
      enabled: Boolean(row.enabled),
      lastRunAt: row.last_run_at ?? undefined,
      lastStatus: row.last_status ?? undefined,
      lastError: row.last_error ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listJobs(): JobInfo[] {
    return this.db.all<Record<string, any>>('SELECT * FROM jobs ORDER BY created_at DESC').map((row) => this.rowToJob(row));
  }

  getJob(id: string): JobInfo | undefined {
    const row = this.db.one<Record<string, any>>('SELECT * FROM jobs WHERE id = ?', [id]);
    return row ? this.rowToJob(row) : undefined;
  }

  createJob(input: { name: string; connectionId: string; database?: string; type: 'query' | 'backup' | 'pipeline'; sql?: string; payload?: JobInfo['payload']; intervalSeconds: number; enabled?: boolean }): JobInfo {
    const id = randomUUID();
    const now = iso();
    // 不钳制（Math.max）——超出范围的入参必须显式失败，不能悄悄变成别的值。
    const intervalSeconds = assertJobInterval(input.intervalSeconds);
    assertJobType(input.type);
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw jobInputError('enabled', '启用必须是布尔值');
    assertJobConsistency(input.type, input.sql);
    const payload = this.normalizeJobPayload(input.type, input.payload);
    this.db.exec(
      'INSERT INTO jobs (id,name,connection_id,database_name,type,sql,payload,interval_seconds,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [id, input.name, input.connectionId, input.database ?? null, input.type, input.sql ?? null, payload ? JSON.stringify(payload) : null, intervalSeconds, input.enabled === false ? 0 : 1, now, now],
    );
    return this.getJob(id)!;
  }

  updateJob(id: string, patch: Partial<Pick<JobInfo, 'name' | 'database' | 'sql' | 'payload' | 'intervalSeconds' | 'enabled' | 'type'>>): JobInfo {
    const row = this.getJob(id);
    if (!row) throw new Error('任务不存在');
    const type = patch.type ?? row.type;
    assertJobType(type);
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw jobInputError('enabled', '启用必须是布尔值');
    const intervalSeconds = patch.intervalSeconds === undefined ? assertJobInterval(row.intervalSeconds) : assertJobInterval(patch.intervalSeconds);
    // 显式 null 是「清空」而不是「未提供」，不能用 ?? 合并；不兼容字段一律清掉，
    // 否则备份/数据流任务会残留旧 SQL，切回查询时又会悄悄沿用早已过期的语句。
    let sql = patch.sql !== undefined ? patch.sql : row.sql;
    let payload = patch.payload !== undefined ? patch.payload : row.payload;
    if (type !== 'query') sql = undefined;
    if (type !== 'pipeline') payload = undefined;
    assertJobConsistency(type, sql ?? undefined);
    payload = this.normalizeJobPayload(type, payload ?? undefined);
    this.db.exec(
      'UPDATE jobs SET name=?, database_name=?, type=?, sql=?, payload=?, interval_seconds=?, enabled=?, updated_at=? WHERE id=?',
      [
        patch.name ?? row.name,
        patch.database ?? row.database ?? null,
        type,
        sql ?? null,
        payload ? JSON.stringify(payload) : null,
        intervalSeconds,
        (patch.enabled ?? row.enabled) ? 1 : 0,
        iso(),
        id,
      ],
    );
    return this.getJob(id)!;
  }

  deleteJob(id: string): void {
    this.db.exec('DELETE FROM jobs WHERE id = ?', [id]);
  }

  markJobRun(id: string, status: 'ok' | 'error' | 'running', error?: string): void {
    this.db.exec('UPDATE jobs SET last_status=?, last_error=?, last_run_at=?, updated_at=? WHERE id=?', [
      status,
      error ?? null,
      iso(),
      iso(),
      id,
    ]);
  }

  // ---------- pipelines ----------
  private rowToPipeline(row: Record<string, any>): PipelineInfo {
    let spec: PipelineInfo['spec'];
    try {
      spec = JSON.parse(row.spec_json) as PipelineInfo['spec'];
    } catch {
      spec = { version: 1, steps: [] };
    }
    let state: Record<string, unknown> = {};
    try {
      state = row.state_json ? (JSON.parse(row.state_json) as Record<string, unknown>) : {};
    } catch {
      state = {};
    }
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? undefined,
      connectionId: row.connection_id ?? undefined,
      database: row.database_name ?? undefined,
      spec,
      state,
      enabled: Boolean(row.enabled),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastRunAt: row.last_run_at ?? undefined,
      lastStatus: row.last_status ?? undefined,
      lastError: row.last_error ?? undefined,
    };
  }

  listPipelines(): PipelineInfo[] {
    return this.db.all<Record<string, any>>('SELECT * FROM pipelines ORDER BY updated_at DESC').map((row) => this.rowToPipeline(row));
  }

  getPipeline(id: string): PipelineInfo | undefined {
    const row = this.db.one<Record<string, any>>('SELECT * FROM pipelines WHERE id = ?', [id]);
    return row ? this.rowToPipeline(row) : undefined;
  }

  createPipeline(input: { name: string; description?: string; connectionId?: string; database?: string; spec: PipelineSpec }): PipelineInfo {
    const id = randomUUID();
    const now = iso();
    this.db.exec(
      'INSERT INTO pipelines (id,name,description,connection_id,database_name,spec_json,state_json,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,1,?,?)',
      [id, input.name, input.description ?? null, input.connectionId ?? null, input.database ?? null, JSON.stringify(input.spec), '{}', now, now],
    );
    return this.getPipeline(id)!;
  }

  updatePipeline(
    id: string,
    patch: Partial<Pick<PipelineInfo, 'name' | 'description' | 'connectionId' | 'database' | 'spec' | 'enabled'>>,
  ): PipelineInfo {
    const row = this.getPipeline(id);
    if (!row) throw new Error('流水线不存在');
    this.db.exec('UPDATE pipelines SET name=?, description=?, connection_id=?, database_name=?, spec_json=?, enabled=?, updated_at=? WHERE id=?', [
      patch.name ?? row.name,
      patch.description ?? row.description ?? null,
      patch.connectionId ?? row.connectionId ?? null,
      patch.database ?? row.database ?? null,
      JSON.stringify(patch.spec ?? row.spec),
      (patch.enabled ?? row.enabled) ? 1 : 0,
      iso(),
      id,
    ]);
    return this.getPipeline(id)!;
  }

  deletePipeline(id: string): void {
    this.db.exec('DELETE FROM pipelines WHERE id = ?', [id]);
    this.db.exec('DELETE FROM pipeline_runs WHERE pipeline_id = ?', [id]);
  }

  /** 增量断点只在运行成功后回写，失败保留旧值，下次仍从同一水位继续。 */
  setPipelineState(id: string, state: Record<string, unknown>): void {
    this.db.exec('UPDATE pipelines SET state_json=?, updated_at=? WHERE id=?', [JSON.stringify(state ?? {}), iso(), id]);
  }

  resetPipelineState(id: string): void {
    this.setPipelineState(id, {});
  }

  markPipelineRun(id: string, status: 'ok' | 'error' | 'running', error?: string): void {
    this.db.exec('UPDATE pipelines SET last_status=?, last_error=?, last_run_at=?, updated_at=? WHERE id=?', [status, error ?? null, iso(), iso(), id]);
  }

  // ---------- pipeline runs ----------
  private rowToPipelineRun(row: Record<string, any>): PipelineRunInfo {
    let steps: PipelineRunInfo['steps'] = [];
    try {
      steps = row.steps_json ? (JSON.parse(row.steps_json) as PipelineRunInfo['steps']) : [];
    } catch {
      steps = [];
    }
    return {
      id: row.id,
      pipelineId: row.pipeline_id,
      trigger: row.trigger,
      status: row.status,
      batchAt: row.batch_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? undefined,
      durationMs: row.duration_ms ?? undefined,
      rowsIn: row.rows_in ?? undefined,
      rowsOut: row.rows_out ?? undefined,
      message: row.message ?? undefined,
      error: row.error ?? undefined,
      steps,
    };
  }

  recordPipelineRun(run: PipelineRunInfo): void {
    this.db.exec(
      `INSERT INTO pipeline_runs (id,pipeline_id,status,trigger,batch_at,steps_json,message,error,rows_in,rows_out,started_at,finished_at,duration_ms,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        run.id,
        run.pipelineId,
        run.status,
        run.trigger,
        run.batchAt,
        JSON.stringify(run.steps ?? []),
        run.message ?? null,
        run.error ?? null,
        run.rowsIn ?? null,
        run.rowsOut ?? null,
        run.startedAt,
        run.finishedAt ?? null,
        run.durationMs ?? null,
        run.finishedAt ?? iso(),
      ],
    );
    this.db.exec(
      `DELETE FROM pipeline_runs WHERE pipeline_id = ? AND id NOT IN (
         SELECT id FROM pipeline_runs WHERE pipeline_id = ? ORDER BY created_at DESC LIMIT 40
       )`,
      [run.pipelineId, run.pipelineId],
    );
  }

  listPipelineRuns(pipelineId: string, limit = 20): PipelineRunInfo[] {
    return this.db.all<Record<string, any>>('SELECT * FROM pipeline_runs WHERE pipeline_id = ? ORDER BY created_at DESC LIMIT ?', [pipelineId, limit]).map((row) => this.rowToPipelineRun(row));
  }

  getPipelineRun(id: string): PipelineRunInfo | undefined {
    const row = this.db.one<Record<string, any>>('SELECT * FROM pipeline_runs WHERE id = ?', [id]);
    return row ? this.rowToPipelineRun(row) : undefined;
  }

  // ---------- pipeline credentials ----------
  /** 凭证与流水线定义分库存储：spec 里只留 id，AI 生成或导出都不会带出密钥。 */
  listPipelineCredentials(): PipelineCredentialInfo[] {
    return this.db.all<Record<string, any>>('SELECT id,name,kind,summary,created_at,updated_at FROM pipeline_credentials ORDER BY name').map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      summary: row.summary ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  createPipelineCredential(input: { name: string; kind: PipelineCredentialInfo['kind']; secret: Record<string, unknown> }): PipelineCredentialInfo {
    const id = randomUUID();
    const now = iso();
    const summary = input.kind === 'basic' ? `Basic ${String(input.secret.username ?? '')}` : input.kind === 'bearer' ? 'Bearer ***' : `Header ${String(input.secret.header ?? input.secret.field ?? '')}`;
    this.db.exec('INSERT INTO pipeline_credentials (id,name,kind,summary,secret,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', [
      id,
      input.name,
      input.kind,
      summary,
      this.db.box.encrypt(input.secret),
      now,
      now,
    ]);
    const found = this.listPipelineCredentials().find((item) => item.id === id);
    if (!found) throw new Error('凭证保存失败');
    return found;
  }

  getPipelineCredentialSecret(id: string): PipelineCredentialSecret | null {
    const row = this.db.one<Record<string, any>>('SELECT secret FROM pipeline_credentials WHERE id = ?', [id]);
    if (!row) return null;
    return this.db.box.decrypt<PipelineCredentialSecret>(row.secret) ?? null;
  }

  deletePipelineCredential(id: string): void {
    this.db.exec('DELETE FROM pipeline_credentials WHERE id = ?', [id]);
  }
}
