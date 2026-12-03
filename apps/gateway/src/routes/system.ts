import { randomUUID } from 'node:crypto';
import { open, statfs, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Router } from 'express';
import {
  TOOLS,
  AGENT_TOOL_GROUP_IDS,
  normalizeAgentCommands,
  getCapability,
  listCapabilities,
  type AppSettings,
  type TelemetryEventType,
} from '@aidb/core';
import { unavailableEngines } from '../engineAvailability';
import { SqliteDriver } from '../drivers/sqlite';
import { auditCsv } from '../services';
import { probeSearchBackend, resetSearchHealth, runSearch, SEARCH_BACKENDS, searchHealth } from '../search';
import {
  ah,
  str,
  obj,
  num,
  type ApiDeps,
} from './shared';

export const MIN_BACKUP_FREE_BYTES = 64 * 1024 * 1024;

/** 事件类型白名单：未知类型直接丢弃（宁可少记，不记没把握的东西）。 */
const TELEMETRY_EVENT_TYPES = new Set([
  'app_launched', 'onboarding_step', 'connection_created', 'query_executed', 'agent_turn',
  'tool_called', 'approval', 'answer_feedback', 'artifact_saved', 'bench_run', 'update_checked', 'crash',
]);


export function hasBackupCapacity(stats: { bsize: number | bigint; bavail: number | bigint }): boolean {
  try {
    const blockSize = BigInt(stats.bsize);
    const availableBlocks = BigInt(stats.bavail);
    return blockSize > 0n && availableBlocks > 0n && availableBlocks * blockSize >= BigInt(MIN_BACKUP_FREE_BYTES);
  } catch {
    return false;
  }
}

export async function checkSqliteWritable(filePath: string): Promise<boolean> {
  let driver: SqliteDriver | undefined;
  try {
    driver = new SqliteDriver(filePath, false);
    const table = `aidb_health_${randomUUID().replaceAll('-', '')}`;
    await driver.execScript(`BEGIN IMMEDIATE; CREATE TABLE "${table}" (id INTEGER); ROLLBACK;`, undefined, { timeoutMs: 2_000 });
    return true;
  } catch {
    return false;
  } finally {
    await driver?.close().catch(() => undefined);
  }
}

export async function checkBackupStorage(directory: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  const probe = join(directory, `.aidb-health-${randomUUID()}`);
  try {
    if (!hasBackupCapacity(await statfs(directory))) return false;
    handle = await open(probe, 'wx', 0o600);
    await handle.write('x');
    await handle.sync();
    return true;
  } catch {
    return false;
  } finally {
    try {
      await handle?.close();
    } finally {
      await unlink(probe).catch(() => undefined);
    }
  }
}

export function createSystemRouter(deps: ApiDeps): Router {
  const { store, host, config } = deps;
  const router = Router();

  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      status: 'alive',
      version: config.version,
      platform: process.platform,
      arch: process.arch,
      demoReady: store.listConnections().some((c) => c.engine === 'sqlite'),
      unavailableEngines: unavailableEngines(),
      uptimeMs: Date.now() - deps.startedAt,
    });
  });

  router.get('/health/metrics', (req, res) => {
    const device = res.locals.device as { scope?: string } | undefined;
    if (device && device.scope !== 'admin') {
      res.status(403).json({ error: { code: 'SCOPE_DENIED', message: '只有管理员可以查看运维指标' } });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ metrics: deps.metrics.snapshot() });
  });

  router.get('/health/ready', ah(async (_req, res) => {
    const [sqliteWritable, backupsWritable] = await Promise.all([
      checkSqliteWritable(config.dbPath),
      checkBackupStorage(config.backupDir),
    ]);
    const checks = {
      sqlite: sqliteWritable ? 'ok' : 'error',
      backups: backupsWritable ? 'ok' : 'error',
    };
    const ok = sqliteWritable && backupsWritable;
    res.status(ok ? 200 : 503).json({
      ok,
      status: ok ? 'alive' : 'unavailable',
      checks,
      version: config.version,
      platform: process.platform,
      arch: process.arch,
      demoReady: store.listConnections().some((c) => c.engine === 'sqlite'),
      unavailableEngines: unavailableEngines(),
      uptimeMs: Date.now() - deps.startedAt,
      ...(!ok ? { error: { code: 'HEALTH_CHECK_FAILED', message: '服务不可用', correlationId: res.locals.correlationId } } : {}),
    });
  }));

  router.get('/bootstrap', (_req, res) => {
    // 隐私优先遥测：每次应用启动记一次 app_launched（只有版本/平台/架构，无身份）。
    store.recordTelemetry('app_launched', {
      version: config.version,
      platform: process.platform,
      arch: process.arch,
    });
    res.json({
      version: config.version,
      platform: process.platform,
      arch: process.arch,
      bridgeHost: config.host,
      bridgePort: config.port,
      connections: store.listConnections(),
      settings: store.publicSettings(),
      sessions: store.listSessions(),
      tools: TOOLS.map((t) => ({ name: t.name, description: t.description, risk: t.risk })),
      // 依赖预编译原生绑定、而本机恰好没有的引擎（当前是 macOS Intel 的 Oracle）：
      // 客户端据此把该引擎置灰，避免用户配完连接才发现连不上。
      unavailableEngines: unavailableEngines(),
      startedAt: deps.startedAt,
    });
  });

  router.get('/audit', (req, res) => {
    const entries = store.listAudit({ connectionId: str(req.query.connectionId), actor: str(req.query.actor), limit: num(req.query.limit, 200, 1, 1000) });
    if (req.query.format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="aidb-audit.csv"');
      res.send(auditCsv(entries as unknown as Array<Record<string, unknown>>));
      return;
    }
    res.json({ entries });
  });

  // ---------- settings ----------
  router.get('/search/backends', (_req, res) => {
    res.json({ backends: SEARCH_BACKENDS, health: searchHealth(), keyStatus: store.searchKeyStatus() });
  });

  router.post(
    '/search/query',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const query = String(body.query ?? '').trim();
      if (!query) throw Object.assign(new Error('query 必填'), { code: 'INVALID_INPUT', status: 400 });
      const overrides: Record<string, unknown> = {};
      if (typeof body.numResults === 'number') overrides.numResults = Math.min(20, Math.max(1, Math.trunc(body.numResults)));
      res.json(await runSearch(query, store, overrides as any));
    }),
  );

  router.post('/search/backends/reset', (_req, res) => {
    resetSearchHealth();
    res.json({ health: searchHealth() });
  });

  router.post(
    '/search/backends/:id/probe',
    ah(async (req, res) => {
      const id = SEARCH_BACKENDS.find((backend) => backend.id === req.params.id);
      if (!id) throw Object.assign(new Error('搜索后端不存在'), { code: 'NOT_FOUND', status: 404 });
      res.json({ health: await probeSearchBackend(id.id, store) });
    }),
  );

  router.get('/settings', (_req, res) => res.json({ settings: store.publicSettings() }));
  router.put(
    '/settings',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const current = store.getSettings();
      const agentBody = (body.agent ?? {}) as Partial<AppSettings['agent']>;
      const embeddingBody = (body.embedding ?? {}) as Partial<AppSettings['embedding']>;
      const searchBody = (body.search ?? {}) as Partial<AppSettings['search']>;
      // reasoningTier 显式传 null 表示「切回 Default（不下发推理参数）」：浅合并会把 null 留下，
      // 这里归一成未设置，避免库里存一个既不是档位也不是缺省的中间态。
      // 不传该字段时保持原值，不能被其它设置项的保存顺带清掉。
      const clearsTier = 'reasoningTier' in agentBody && agentBody.reasoningTier === null;
      if (clearsTier) delete (agentBody as Record<string, unknown>).reasoningTier;
      const merged: AppSettings = {
        ...current,
        ...body,
        // 自定义命令（docs/33 G6）在保存前统一清洗：越界的工具分组、比会话更宽的姿态、
        // 与内置命令重名的条目都进不了库里，运行期读到的每条都能直接用。
        commands: 'commands' in body ? normalizeAgentCommands(body.commands, AGENT_TOOL_GROUP_IDS) : current.commands,
        agent: {
          ...current.agent,
          ...agentBody,
          apiKey: agentBody.apiKey,
          ...(clearsTier ? { reasoningTier: undefined } : {}),
        },
        embedding: {
          ...current.embedding,
          ...embeddingBody,
          apiKey: embeddingBody.apiKey,
        },
        search: { ...current.search, ...searchBody },
      };
      store.saveSettings(merged);
      // 环境策略变更写审计（docs/28 C1 第 5 项）：「本次由 prod 策略要求确认」必须可回溯到
      // 何时把 prod 档改成了什么。只有策略实际变化才落一条，其它设置保存不扰动审计日志。
      const before = JSON.stringify(current.agent.environmentPolicy ?? null);
      const after = JSON.stringify(merged.agent.environmentPolicy ?? null);
      if (before !== after) {
        store.addAudit({
          actor: 'user',
          connectionId: undefined,
          tool: 'settings.agent.environmentPolicy',
          sql: undefined,
          risk: undefined,
          approval: undefined,
          status: 'ok',
          meta: { before: current.agent.environmentPolicy ?? null, after: merged.agent.environmentPolicy ?? null },
        });
      }
      res.json({ settings: store.publicSettings() });
    }),
  );

  // ---------- telemetry（隐私优先：本地优先、显式 opt-in）----------
  // 记录一个白名单事件。未知类型/超范围字段由 redact 收敛，绝不入库 SQL、库名、表名。
  router.post(
    '/telemetry/events',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const type = body.type;
      if (typeof type !== 'string' || !TELEMETRY_EVENT_TYPES.has(type)) {
        // 未知事件静默丢弃，返回 2xx 避免客户端重试上报敏感内容。
        res.status(204).end();
        return;
      }
      const recorded = store.recordTelemetry(type as TelemetryEventType, (body.fields ?? undefined) as Record<string, unknown> | undefined);
      res.json({ recorded });
    }),
  );

  // 查看本地事件与有效模式（设置页「遥测」面板）。off 强制下列表为空。
  router.get('/telemetry', (_req, res) => {
    const sessionCount = store.listSessions().length;
    res.json({
      mode: store.telemetryMode(),
      prefs: store.telemetryPrefs(),
      promptDue: store.telemetryPromptDue(sessionCount),
      events: store.listTelemetry(200),
      aggregate: store.telemetryAggregate(),
    });
  });

  // 用户同意/取消上报、标记 opt-in 说明已展示。off 强制下 consent 不生效。
  router.post(
    '/telemetry/prefs',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const patch: Record<string, boolean> = {};
      if (typeof body.consent === 'boolean') patch.consent = body.consent;
      if (typeof body.optInShown === 'boolean') patch.optInShown = body.optInShown;
      const prefs = store.setTelemetryPrefs(patch);
      res.json({ prefs, mode: store.telemetryMode() });
    }),
  );

  // 设置页「查看与清空」：清空本地环形缓冲。
  router.post(
    '/telemetry/clear',
    ah(async (_req, res) => {
      res.json({ cleared: store.clearTelemetry() });
    }),
  );

  // ---------- capabilities（功能能力契约）----------
  router.get('/capabilities', (_req, res) => {
    res.json({ capabilities: listCapabilities() });
  });

  router.get('/capabilities/:id', (req, res) => {
    const capability = getCapability(req.params.id);
    if (!capability) {
      res.status(404).json({ error: { code: 'CAPABILITY_NOT_FOUND', message: `功能不存在：${req.params.id}` } });
      return;
    }
    res.json({ capability });
  });

  return router;
}
