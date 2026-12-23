import { Router } from 'express';
import { rmSync } from 'node:fs';
import {
  engineDefaultPort,
  engineUsesSchema,
  isEngine,
  type ConnectionConfig,
} from '@aidb/core';
import {
  ah,
  str,
  obj,
  connectionOptions,
  type ApiDeps,
} from './shared';

/** maskColumns 只接受字符串数组，去重去空；非法值一律丢弃，避免把脏数据落库。 */
function sanitizeMaskColumns(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out;
}

export function createConnectionsRouter(deps: ApiDeps): Router {
  const { store, manager, host, events } = deps;
  const router = Router();

  // ---------- connections ----------
  router.get('/connections', (_req, res) => res.json({ connections: store.listConnections() }));

  router.post(
    '/connections',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      if (!str(body.name)) throw Object.assign(new Error('连接名称不能为空'), { code: 'INVALID_INPUT', status: 400 });
      if (!isEngine(body.engine)) throw Object.assign(new Error('不支持的数据库类型'), { code: 'INVALID_ENGINE', status: 400 });
      const created = store.createConnection({
        name: String(body.name),
        engine: body.engine as ConnectionConfig['engine'],
        color: (str(body.color) as ConnectionConfig['color']) ?? 'blue',
        environment: (str(body.environment) as ConnectionConfig['environment']) ?? 'dev',
        groupName: str(body.groupName),
        host: str(body.host),
        port: body.port ? Number(body.port) : engineDefaultPort(body.engine as import('@aidb/core').Engine),
        database: str(body.database),
        username: str(body.username),
        password: str(body.password),
        sshPassword: str(body.sshPassword),
        sshPrivateKey: str(body.sshPrivateKey),
        ssl: Boolean(body.ssl),
        sslInsecure: Boolean(body.sslInsecure),
        authMode: body.authMode === 'apikey' ? 'apikey' : body.authMode === 'basic' ? 'basic' : undefined,
        options: connectionOptions(body.options),
        ssh: body.ssh as ConnectionConfig['ssh'],
        readonly: Boolean(body.readonly),
        note: str(body.note),
        maskColumns: sanitizeMaskColumns(body.maskColumns),
      });
      events.emitConnectionsChanged({ type: 'connections_changed', connectionId: created.id, change: 'created', at: new Date().toISOString() });
      // 隐私优先遥测：引擎/环境/是否导入/是否测试成功，不采 host/db 名。
      store.recordTelemetry('connection_created', {
        engine: created.engine,
        environment: created.environment,
        imported: body.imported === true,
        testSuccess: body.testSuccess === true,
      });
      res.status(201).json({ connection: created });
    }),
  );

  router.put(
    '/connections/:id',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      if (body.engine !== undefined && !isEngine(body.engine)) throw Object.assign(new Error('不支持的数据库类型'), { code: 'INVALID_ENGINE', status: 400 });
      const updated = store.updateConnection(req.params.id, {
        name: str(body.name),
        engine: str(body.engine) as ConnectionConfig['engine'] | undefined,
        color: str(body.color) as ConnectionConfig['color'] | undefined,
        environment: str(body.environment) as ConnectionConfig['environment'] | undefined,
        groupName: str(body.groupName),
        host: str(body.host),
        port: body.port === undefined ? undefined : Number(body.port),
        database: str(body.database),
        username: str(body.username),
        password: str(body.password),
        sshPassword: str(body.sshPassword),
        sshPrivateKey: str(body.sshPrivateKey),
        ssl: body.ssl === undefined ? undefined : Boolean(body.ssl),
        sslInsecure: body.sslInsecure === undefined ? undefined : Boolean(body.sslInsecure),
        authMode: body.authMode === 'apikey' ? 'apikey' : body.authMode === 'basic' ? 'basic' : body.authMode === undefined ? undefined : 'basic',
        options: body.options === undefined ? undefined : connectionOptions(body.options),
        ssh: body.ssh as ConnectionConfig['ssh'],
        readonly: body.readonly === undefined ? undefined : Boolean(body.readonly),
        note: str(body.note),
        maskColumns: body.maskColumns === undefined ? undefined : sanitizeMaskColumns(body.maskColumns),
      });
      await manager.close(req.params.id);
      manager.invalidate(req.params.id);
      events.emitConnectionsChanged({ type: 'connections_changed', connectionId: updated.id, change: 'updated', at: new Date().toISOString() });
      res.json({ connection: updated });
    }),
  );

  router.post(
    '/groups/rename',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const from = str(body.from);
      const to = str(body.to);
      if (!from || !to) throw Object.assign(new Error('from 与 to 必填'), { code: 'INVALID_INPUT', status: 400 });
      res.json({ renamed: store.renameGroup(from, to) });
    }),
  );

  router.post(
    '/groups/delete',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const name = str(body.name);
      if (!name) throw Object.assign(new Error('name 必填'), { code: 'INVALID_INPUT', status: 400 });
      res.json({ moved: store.deleteGroup(name) });
    }),
  );

  router.delete(
    '/connections/:id',
    ah(async (req, res) => {
      await manager.close(req.params.id);
      // brief 文件是连接自己的产物：先把路径收集出来，删完元数据再把磁盘文件一并清掉。
      const briefPaths = store.listDatabaseBriefs(req.params.id).map((brief) => brief.path);
      store.deleteConnection(req.params.id);
      for (const path of briefPaths) {
        try {
          rmSync(path, { force: true });
        } catch {
          /* 文件可能已被手工删除或路径不可写：删除连接本身不能因此失败 */
        }
      }
      events.emitConnectionsChanged({ type: 'connections_changed', connectionId: req.params.id, change: 'deleted', at: new Date().toISOString() });
      res.status(204).end();
    }),
  );

  router.post(
    '/connections/:id/test',
    ah(async (req, res) => {
      res.json({ result: await manager.testSaved(req.params.id) });
    }),
  );

  router.post(
    '/connections/test',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const now = new Date().toISOString();
      const conn: ConnectionConfig = {
        id: 'draft',
        name: str(body.name) ?? 'draft',
        engine: (str(body.engine) as ConnectionConfig['engine']) ?? 'sqlite',
        color: 'blue',
        environment: 'dev',
        groupName: '',
        host: str(body.host),
        port: body.port ? Number(body.port) : engineDefaultPort(body.engine as import('@aidb/core').Engine),
        database: str(body.database),
        username: str(body.username),
        ssl: Boolean(body.ssl),
        sslInsecure: Boolean(body.sslInsecure),
        authMode: body.authMode === 'apikey' ? 'apikey' : body.authMode === 'basic' ? 'basic' : undefined,
        options: connectionOptions(body.options),
        ssh: body.ssh as ConnectionConfig['ssh'],
        readonly: false,
        createdAt: now,
        updatedAt: now,
      };
      // 编辑已有连接时密钥框留空表示「沿用已存那份」：草稿测试也得回落到库里的 secret，
      // 否则「编辑 → 不动密码直接测试」会拿空密码去连，报一个表单里根本没体现的错。
      const savedId = str(body.id);
      const saved = savedId ? store.getConnectionSecret(savedId) : {};
      const result = await manager.testConfig(conn, {
        password: str(body.password) ?? saved.password,
        sshPassword: str(body.sshPassword) ?? (body.ssh as ConnectionConfig['ssh'])?.password ?? saved.sshPassword,
        sshPrivateKey: str(body.sshPrivateKey) ?? saved.sshPrivateKey,
        sshPassphrase: saved.sshPassphrase,
      });
      res.json({ result });
    }),
  );

  router.get(
    '/connections/:id/databases',
    ah(async (req, res) => {
      res.json({ databases: await manager.listDatabases(req.params.id) });
    }),
  );

  router.get(
    '/connections/:id/schema',
    ah(async (req, res) => {
      const schemas = await manager.schema(req.params.id, str(req.query.database), req.query.refresh === '1');
      res.json({ schemas });
    }),
  );

  router.get(
    '/connections/:id/tables',
    ah(async (req, res) => {
      const database = str(req.query.database);
      const schemas = await manager.schema(req.params.id, database);
      const conn = store.getConnection(req.params.id);
      const usesSchema = conn ? engineUsesSchema(conn.engine) : false;
      res.json({
        database: database ?? conn?.database,
        // 按 schema 分组的引擎把分组名回填到表上：/tables 是扁平列表，没有它
        // 前端无法区分 public.orders 与 sales.orders（多 schema 同名表选择/显示）。
        tables: schemas.flatMap((s) => s.tables.map((table) => (usesSchema && !table.schema ? { ...table, schema: s.name } : table))),
      });
    }),
  );

  router.post(
    '/connections/:id/refresh',
    ah(async (req, res) => {
      manager.invalidate(req.params.id);
      const schemas = await manager.schema(req.params.id, str((req.body as Record<string, unknown>)?.database), true);
      res.json({ schemas });
    }),
  );

  return router;
}
