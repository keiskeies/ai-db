import { supportsTransactionalWrites } from '@aidb/core';
import type { GatewayConfig } from '../config';
import type { ToolExecutor } from '../executor';
import type { ConnectionManager } from '../manager';
import type { Store } from '../store';
import { dumpDatabase } from '../services';
import { evaluateContextGuard } from '../agentContextGuard';

export interface FixExecuteResult {
  artifactId: string;
  backupPath?: string;
  executed: number;
  failed: number;
  results: Array<{ sql: string; risk: string; ok: boolean; rows?: number; error?: string; durationMs: number }>;
  verification?: { ok: boolean; summary: string; findings: number };
  transaction?: 'committed' | 'rolled_back' | 'none';
  dryRun?: boolean;
}

export async function executeFixPlan(
  store: Store,
  manager: ConnectionManager,
  config: GatewayConfig,
  artifactId: string,
  opts: { confirm: string; backup: boolean; steps?: number[]; dryRun?: boolean; signal?: AbortSignal; executionId?: string },
  executor?: ToolExecutor,
): Promise<FixExecuteResult> {
  if (opts.confirm !== 'EXECUTE') {
    throw Object.assign(new Error('需要输入 EXECUTE 确认执行'), { code: 'CONFIRM_REQUIRED', status: 400 });
  }
  const artifact = store.getArtifact(artifactId);
  if (!artifact) throw Object.assign(new Error('产物不存在'), { code: 'ARTIFACT_NOT_FOUND', status: 404 });
  if (artifact.type !== 'fix') throw Object.assign(new Error('该产物不是修复单'), { code: 'INVALID_INPUT', status: 400 });
  const run = store.listArtifactRuns(artifactId, 1)[0];
  const result = run?.result as
    | {
        mode?: string;
        connection?: { connectionId: string; database?: string; label?: string };
        plan?: Array<{ sql: string; risk: string; requiresBackup?: boolean }>;
      }
    | undefined;
  const rawPlan = result?.plan ?? [];
  const plan = opts.steps?.length ? rawPlan.filter((_, index) => opts.steps!.includes(index)) : rawPlan;
  if (!plan.length) throw Object.assign(new Error('没有可执行的修复计划'), { code: 'FIX_PLAN_EMPTY', status: 400 });
  const connectionId = result?.connection?.connectionId;
  if (!connectionId) throw Object.assign(new Error('修复单缺少目标连接'), { code: 'SOURCE_UNAVAILABLE', status: 400 });
  const conn = store.getConnection(connectionId);
  if (!conn) throw Object.assign(new Error('目标连接不存在'), { code: 'SOURCE_UNAVAILABLE', status: 404 });
  if (conn.readonly) throw Object.assign(new Error('目标连接为只读，不能执行修复'), { code: 'SOURCE_READONLY', status: 403 });
  if (opts.signal?.aborted) throw Object.assign(new Error('修复执行已取消'), { code: 'ABORTED', status: 499 });
  const needsBackup = plan.some((step) => step.requiresBackup || step.risk === 'ddl' || step.risk === 'destructive');
  // 修复步骤直接走 manager.query，不走 executor；业务上下文（表/列禁用）必须在发 SQL 前自己兜住，
  // 否则计划生成后被禁用的对象仍能被修复步骤读改。判定与主 Agent 共用 evaluateContextGuard。
  const targetDatabase = result?.connection?.database ?? conn.database;
  const contextBundle = store.agentContextBundle(connectionId, targetDatabase);
  const guardOf = (sql: string) =>
    evaluateContextGuard(
      { id: `fix-step-${artifactId}`, name: 'run_sql', args: { connectionId, database: targetDatabase, sql } },
      contextBundle,
      true,
    ).blocked;
  if (opts.dryRun) {
    // 预览也要如实反映会被拦截的步骤，避免 dryRun 全绿、真正执行才 403。
    return {
      artifactId,
      executed: 0,
      failed: 0,
      results: plan.map((step) => {
        const blocked = guardOf(step.sql);
        return blocked
          ? { sql: step.sql, risk: step.risk, ok: false, error: blocked.error?.message ?? '引用了已被业务上下文禁用的对象', durationMs: 0 }
          : { sql: step.sql, risk: step.risk, ok: true, rows: 0, durationMs: 0 };
      }),
      dryRun: true,
    };
  }
  const blockedIndex = plan.findIndex((step) => Boolean(guardOf(step.sql)));
  if (blockedIndex >= 0) {
    const blocked = guardOf(plan[blockedIndex].sql)!;
    throw Object.assign(new Error(`修复计划第 ${blockedIndex + 1} 步被业务上下文拦截：${blocked.error?.message ?? '对象已禁用'}`), {
      code: blocked.error?.code ?? 'COLUMN_DISABLED',
      status: 403,
    });
  }
  if (needsBackup && !opts.backup) {
    throw Object.assign(new Error('该计划包含 DDL / 破坏性步骤，必须先备份目标库'), { code: 'BACKUP_REQUIRED', status: 400 });
  }

  let backupPath: string | undefined;
  if (opts.backup) {
    const backup = await dumpDatabase(store, manager, config, connectionId, result?.connection?.database, `fix:${artifact.title}`, opts.signal, opts.executionId);
    backupPath = backup.path;
  }

  const results: FixExecuteResult['results'] = [];
  let executed = 0;
  let failed = 0;
  // 修复步骤的内部原子执行：复用 MySQL / PostgreSQL 事务驱动的协议兼容别名也可在一个事务里跑完或回滚。
  const canTransact = supportsTransactionalWrites(conn.engine) && plan.every((step) => step.risk !== 'ddl' && step.risk !== 'destructive');
  const txSession = `fix:${artifactId}:${Date.now()}`;
  if (canTransact) {
    await manager.beginTransaction(txSession, connectionId, {
      database: result?.connection?.database,
      allowMulti: false,
      autoLimit: false,
      timeoutMs: store.getSettings().queryTimeoutMs,
      actor: 'user',
      atomicWrite: true,
      signal: opts.signal,
      executionId: opts.executionId,
    });
  }
  for (const step of plan) {
    const started = Date.now();
    try {
      const blocked = guardOf(step.sql);
      if (blocked) {
        throw Object.assign(new Error(blocked.error?.message ?? '引用了已被业务上下文禁用的对象'), { code: blocked.error?.code ?? 'COLUMN_DISABLED' });
      }
      const batch = await manager.query(connectionId, step.sql, {
        database: result?.connection?.database,
        allowMulti: false,
        autoLimit: false,
        timeoutMs: store.getSettings().queryTimeoutMs,
        actor: 'user',
        ...(canTransact ? { sessionId: txSession } : {}),
        signal: opts.signal,
        executionId: opts.executionId,
      });
      const rows = batch.sets.reduce((sum, set) => sum + (set.rowCount ?? 0), 0);
      results.push({ sql: step.sql, risk: step.risk, ok: true, rows, durationMs: Date.now() - started });
      executed++;
      store.addAudit({
        actor: 'user',
        connectionId,
        database: result?.connection?.database,
        tool: 'command.fix.execute',
        sql: step.sql,
        risk: step.risk as any,
        approval: 'manual',
        status: 'ok',
        durationMs: Date.now() - started,
        meta: { artifactId, runId: run?.id, backupPath },
      });
    } catch (err: any) {
      failed++;
      results.push({ sql: step.sql, risk: step.risk, ok: false, error: err?.message ?? '执行失败', durationMs: Date.now() - started });
      store.addAudit({
        actor: 'user',
        connectionId,
        database: result?.connection?.database,
        tool: 'command.fix.execute',
        sql: step.sql,
        risk: step.risk as any,
        approval: 'manual',
        status: 'error',
        durationMs: Date.now() - started,
        meta: { artifactId, runId: run?.id, backupPath, error: err?.message },
      });
      break;
    }
  }
  let transaction: FixExecuteResult['transaction'] = 'none';
  if (canTransact) {
    if (failed) {
      await manager.rollbackTransaction(txSession);
      transaction = 'rolled_back';
    } else {
      await manager.commitTransaction(txSession);
      transaction = 'committed';
    }
  }
  let verification: FixExecuteResult['verification'];
  if (executor && executed > 0 && !failed) {
    const verifyBundle = store.agentContextBundle(connectionId, targetDatabase);
    const audit = await executor.execute(
      { id: `fix-verify-${artifactId}`, name: 'audit_database', args: { connectionId, database: result?.connection?.database } },
      {
        sessionId: `fix:${artifactId}`,
        connectionId,
        database: result?.connection?.database,
        disabledTables: verifyBundle.disabledTables,
        disabledColumns: verifyBundle.disabledColumns,
        signal: opts.signal,
        executionId: opts.executionId,
      },
    );
    const findings = Array.isArray((audit.data as { findings?: unknown[] } | undefined)?.findings)
      ? (audit.data as { findings: unknown[] }).findings.length
      : 0;
    verification = { ok: audit.ok, summary: audit.summary, findings };
  }
  if (artifact.type === 'fix') store.updateArtifact(artifactId, { status: failed ? 'error' : 'ready' });
  return { artifactId, backupPath, executed, failed, results, verification, transaction };
}
