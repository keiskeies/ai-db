import { Router } from 'express';
import {
  TOOLS,
  classifySql,
  encodeSse,
  getTool,
  isAgentContextActive,
  listProviderModels,
  MCP_PERSISTENT_SIDE_EFFECT_TOOLS,
  MCP_WRITE_TOOLS,
  modelOrigin,
  resolveRisk,
  sseHeaders,
  suggestQuestions,
  tablesFromSql,
  type MemoryCandidate,
  type PermissionMode,
  type ProviderKind,
  type ToolCall,
} from '@aidb/core';
import { readAttachment, saveAttachment } from '../attachments';
import type { AgentHost } from '../agentHost';
import { evaluateContextGuard, filterDisabledObjects } from '../agentContextGuard';
import { safeFetch } from '../egress';
import {
  ah,
  sseWrite,
  str,
  obj,
  num,
  requestExecution,
  type ApiDeps,
} from './shared';

/** The outbound MCP bridge is for database reads; never expose the local MCP proxy (filesystem/web). */
const MCP_BRIDGE_EXCLUDED = new Set(['mcp_list_servers', 'mcp_list_tools', 'mcp_call', 'fetch_result']);

/**
 * 出站只读桥的工具白名单。不能只靠 tool.risk：memory_write / update_plan /
 * backup_database 等被（错误地）标成 risk='read'，但会写持久状态或落盘。
 * 这里只列真正「读数据、无副作用」的工具，作为 mcp:readonly 凭据的硬边界。
 * render/analyze/forecast_chart 与 backup_database 虽被静态标成 read，前者会执行
 * 调用方 SQL、后者会落盘，均不能靠 risk 字段放行。
 */
const MCP_READONLY_TOOLS = new Set([
  'list_connections',
  'inspect_schema',
  'search_objects',
  'run_sql',            // 桥上仍由 resolveRisk 判定为 read 才放行
  'explain_sql',
  'sample_rows',
  'profile_column',
  'get_query_history',
  'schema_diff',
  'recon_data',
  'memory_search',
  'vector_search',
  'search_index',
  'run_mql',
  'run_redis',
  'run_cypher',
  'run_cql',
  'run_aql',
]);

export function createAgentRouter(deps: ApiDeps): Router {
  const { store, manager, host, config, executor } = deps;
  const router = Router();

  // 设备凭据只按「连接 ACL」过滤记忆（P1-13）：global 是产品约定的共享作用域，
  // 其余 scopeKey 必须归属已授权连接；不属于则视为不可见/不可改。
  const memoryAllowedForDevice = (access: { connectionIds: string[] }, memory: { scopeType: string; scopeKey: string }): boolean => {
    if (memory.scopeType === 'global') return true;
    if (memory.scopeType === 'connection') return access.connectionIds.includes(memory.scopeKey);
    if (memory.scopeType === 'database' || memory.scopeType === 'table') {
      return access.connectionIds.some((id) => memory.scopeKey.startsWith(`${id}/`));
    }
    return false;
  };

  // ---------- agent ----------
  router.get('/agent/tools', (req, res) => {
    // 受限凭据永远只看到出站桥的工具目录，不能借省略 for=mcp 枚举全部 52 个工具。
    const forMcp = str(req.query.for) === 'mcp' || res.locals.mcpReadonly === true || res.locals.mcpWrite === true;
    if (forMcp && !store.getSettings().features.mcp) {
      res.status(403).json({ error: { code: 'FEATURE_DISABLED', message: 'MCP 已在设置中关闭' } });
      return;
    }
    // 只读凭据：白名单只读工具；写凭据：只读工具 ∪ 受控写工具（均排除持久副作用类）。
    const allowed = res.locals.mcpReadonly === true
      ? MCP_READONLY_TOOLS
      : res.locals.mcpWrite === true
        ? new Set([...MCP_READONLY_TOOLS, ...MCP_WRITE_TOOLS])
        : null;
    const tools = allowed
      ? TOOLS.filter((tool) => allowed.has(tool.name) && !MCP_BRIDGE_EXCLUDED.has(tool.name) && !MCP_PERSISTENT_SIDE_EFFECT_TOOLS.has(tool.name))
      : forMcp
        ? TOOLS.filter((tool) => !MCP_BRIDGE_EXCLUDED.has(tool.name))
        : TOOLS;
    res.json({ tools });
  });

  router.post(
    '/agent/tools/:name',
    ah(async (req, res) => {
      if (!store.getSettings().features.mcp) {
        res.status(403).json({ error: { code: 'FEATURE_DISABLED', message: 'MCP 已在设置中关闭' } });
        return;
      }
      const name = req.params.name;
      if (MCP_BRIDGE_EXCLUDED.has(name)) {
        res.status(403).json({ error: { code: 'TOOL_NOT_EXPOSED', message: `出站 MCP 桥不暴露 ${name}` } });
        return;
      }
      const tool = getTool(name);
      if (!tool) {
        res.status(404).json({ error: { code: 'TOOL_NOT_FOUND', message: `工具不存在：${name}` } });
        return;
      }
      const actor = res.locals.mcpWrite === true ? 'mcp-write' : 'mcp';
      const deviceId = res.locals.device?.id ?? '';
      // 每个出站 MCP 调用都落审计（docs/28 D4 L940），含被拒的——白名单拒绝也要留下记录，
      // 不然安全事件的第二只鞋永远不见。status: 'denied' 在审计里可过滤。
      const auditMcp = (status: 'ok' | 'denied' | 'error', risk: import('@aidb/core').Risk | undefined, sql: string | undefined, meta: Record<string, unknown>) => {
        store.addAudit({
          actor,
          tool: name,
          sql,
          risk,
          approval: 'mcp-bridge',
          status,
          meta: { ...meta, deviceId },
        });
      };
      // mcp:write 白名单 = 只读工具 ∪ 受控写工具；两者都排除持久副作用类（risk 字段不可信）。
      const restricted = res.locals.mcpReadonly === true || res.locals.mcpWrite === true;
      const bridgeAllowed = res.locals.mcpReadonly === true
        ? MCP_READONLY_TOOLS
        : res.locals.mcpWrite === true
          ? new Set([...MCP_READONLY_TOOLS, ...MCP_WRITE_TOOLS])
          : null;
      if (restricted) {
        if (!bridgeAllowed!.has(name) || MCP_PERSISTENT_SIDE_EFFECT_TOOLS.has(name)) {
          auditMcp('denied', undefined, undefined, { reason: 'tool_not_allowed' });
          res.status(403).json({ error: { code: 'TOOL_NOT_EXPOSED', message: `出站 MCP 凭据不允许调用 ${name}` } });
          return;
        }
      }
      const body = obj(req.body, 'body');
      const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : {};
      const call = { id: `http-${Date.now()}`, name, args };
      const riskConnId = typeof args.connectionId === 'string' ? args.connectionId
        : typeof body.connectionId === 'string' && body.connectionId ? body.connectionId : undefined;
      const riskConn = riskConnId ? store.getConnection(riskConnId) : undefined;
      const riskEngine = riskConn?.engine;
      const risk = resolveRisk(call, tool, riskEngine);
      const sqlClassification = typeof args.sql === 'string' ? classifySql(args.sql, riskEngine) : undefined;
      // explain_sql 等静态 read 工具同样携带调用方 SQL；出站 MCP 桥必须在执行器
      // 之前逐条判定。session 的聚合 risk 也是 read，但不能靠聚合结果混进只读桥。
      const hasNonReadSql = sqlClassification &&
        (!sqlClassification.statements.length || sqlClassification.statements.some((statement) => statement.kind !== 'read'));
      const isReadOnlyTool = MCP_READONLY_TOOLS.has(name);
      // 普通凭据的出站桥同样受只读边界约束：session 类（BEGIN/USE 等）不能靠聚合
      // risk 为 read 混进来（docs/28 测试断言）。写 scope 的只读工具保持同一判定。
      if (risk !== 'read' || hasNonReadSql) {
        if (!restricted) {
          auditMcp('denied', risk, typeof args.sql === 'string' ? args.sql : undefined, { reason: 'readonly_violation' });
          res.status(403).json({ error: { code: 'TOOL_READ_ONLY', message: `出站 MCP 桥不允许执行 ${name}（风险 ${risk}或包含非只读 SQL）` } });
          return;
        }
      }
      if (res.locals.mcpReadonly === true) {
        if (risk !== 'read' || hasNonReadSql) {
          auditMcp('denied', risk, typeof args.sql === 'string' ? args.sql : undefined, { reason: 'readonly_violation' });
          res.status(403).json({ error: { code: 'TOOL_READ_ONLY', message: `MCP 只读桥不允许执行 ${name}（风险 ${risk}或包含非只读 SQL）` } });
          return;
        }
      } else if (res.locals.mcpWrite === true) {
        // 写 scope 的受控写：非交互客户端无法弹审批，prod 环境/破坏性调用恒拒（docs/28 D4）。
        // 只读工具保持与只读桥一致的 SQL 只读校验；写工具按连接环境强制拒绝 prod。
        if (isReadOnlyTool) {
          if (risk !== 'read' || hasNonReadSql) {
            auditMcp('denied', risk, typeof args.sql === 'string' ? args.sql : undefined, { reason: 'readonly_violation' });
            res.status(403).json({ error: { code: 'TOOL_READ_ONLY', message: `MCP 写桥的只读工具不接受写操作（${name} 风险 ${risk}或包含非只读 SQL）` } });
            return;
          }
        } else {
          if (risk === 'destructive') {
            auditMcp('denied', risk, typeof args.sql === 'string' ? args.sql : undefined, { reason: 'destructive_denied' });
            res.status(403).json({ error: { code: 'TOOL_DESTRUCTIVE_DENIED', message: `MCP 写 scope 不接受破坏性操作：${name}` } });
            return;
          }
          if (riskConn?.environment === 'prod') {
            auditMcp('denied', risk, typeof args.sql === 'string' ? args.sql : undefined, { reason: 'prod_write_denied' });
            res.status(403).json({ error: { code: 'TOOL_PROD_WRITE_DENIED', message: `MCP 写 scope 不允许在 prod 连接上执行 ${name}（非交互客户端无法审批）` } });
            return;
          }
        }
      }
      // 业务上下文（表/列禁用）与主 Agent 回合共用同一守卫：MCP 桥不能绕过禁用表/列。
      const contextBundle = riskConn ? store.agentContextBundle(riskConn.id, riskConn.database) : undefined;
      const contextDb = riskConn?.database?.toLowerCase() ?? '';
      const guardDb = String(args.database ?? body.database ?? riskConn?.database ?? '').toLowerCase();
      const guardScoped = !contextDb || !guardDb || guardDb === contextDb;
      const guard = evaluateContextGuard(call as ToolCall, contextBundle, guardScoped);
      if (guard.blocked) {
        auditMcp('error', risk, typeof args.sql === 'string' ? args.sql : undefined, {
          connectionId: riskConnId,
          error: guard.blocked.error?.code,
          summary: guard.blocked.summary,
        });
        // 顶层 error 与 result.error 同源：桌面 request() 只读顶层 error。
        res.status(400).json({ result: guard.blocked, error: guard.blocked.error });
        return;
      }
      const execution = requestExecution(manager, res);
      let result: Awaited<ReturnType<typeof executor.execute>>;
      try {
        result = filterDisabledObjects(call as ToolCall, await executor.execute(call, {
          sessionId: typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : 'mcp',
          connectionId: typeof body.connectionId === 'string' ? body.connectionId : undefined,
          database: typeof body.database === 'string' ? body.database : undefined,
          disabledTables: guard.disabledTables,
          disabledColumns: guard.disabledColumns,
          signal: execution.signal,
          executionId: execution.executionId,
        }), guard.disabledTables, guard.disabledColumns);
      } finally {
        execution.release();
      }
      auditMcp(result.ok ? 'ok' : 'error', risk, typeof args.sql === 'string' ? args.sql : undefined, {
        connectionId: riskConnId,
        error: result.error?.code,
        summary: result.summary,
      });
      res.status(result.ok ? 200 : 400).json({ result });
    }),
  );

  /**
   * 图表卡一键解读/预测：合成 ToolCall 走执行器，统计与外推全部复用 analyze_chart / forecast_chart。
   * 不经过模型（零 token），审计、只读强制、500 行护栏与 Agent 工具调用完全一致。
   */
  router.post(
    '/agent/chart-insight',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const connectionId = str(body.connectionId);
      const sql = str(body.sql);
      const mode = str(body.mode) ?? 'analyze';
      if (!connectionId || !sql) throw Object.assign(new Error('connectionId 与 sql 必填'), { code: 'INVALID_INPUT', status: 400 });
      if (mode !== 'analyze' && mode !== 'forecast') throw Object.assign(new Error('mode 只能是 analyze 或 forecast'), { code: 'INVALID_INPUT', status: 400 });
      const args: Record<string, unknown> = { sql };
      const x = str(body.x);
      const y = str(body.y);
      if (x) args.x = x;
      if (y) args.y = y;
      if (mode === 'forecast') {
        if (body.periods !== undefined) {
          const periods = Number(body.periods);
          if (!Number.isInteger(periods) || periods < 1 || periods > 12) throw Object.assign(new Error('periods 必须是 1..12 的整数'), { code: 'INVALID_INPUT', status: 400 });
          args.periods = periods;
        }
        if (body.method !== undefined) {
          const method = String(body.method);
          if (!['linear', 'moving_average', 'auto'].includes(method)) throw Object.assign(new Error('method 只能是 linear、moving_average 或 auto'), { code: 'INVALID_INPUT', status: 400 });
          args.method = method;
        }
      }
      const call = { id: `insight-${Date.now()}`, name: mode === 'analyze' ? 'analyze_chart' : 'forecast_chart', args };
      const insightConn = store.getConnection(connectionId);
      const insightBundle = insightConn ? store.agentContextBundle(insightConn.id, insightConn.database) : undefined;
      const insightDb = str(body.database) ?? insightConn?.database ?? '';
      const insightScoped = !insightConn?.database || !insightDb || insightDb.toLowerCase() === insightConn.database.toLowerCase();
      const insightGuard = evaluateContextGuard(call as ToolCall, insightBundle, insightScoped);
      if (insightGuard.blocked) {
        res.status(400).json({ result: insightGuard.blocked, error: insightGuard.blocked.error });
        return;
      }
      const insightExecution = requestExecution(manager, res);
      let rawResult: Awaited<ReturnType<typeof executor.execute>>;
      try {
        rawResult = await executor.execute(call, {
          sessionId: 'chart-insight', connectionId, database: str(body.database),
          disabledTables: insightGuard.disabledTables, disabledColumns: insightGuard.disabledColumns,
          signal: insightExecution.signal, executionId: insightExecution.executionId,
        });
      } finally {
        insightExecution.release();
      }
      const result = filterDisabledObjects(call as ToolCall, rawResult, insightGuard.disabledTables, insightGuard.disabledColumns);
      // 失败时顶层 error 与 result.error 同源：桌面 request() 只读顶层 error，人话提示不能丢。
      res.status(result.ok ? 200 : 400).json(result.ok ? { result } : { result, error: result.error });
    }),
  );

  router.post(
    '/agent/models',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const kind = String(body.kind ?? '') as ProviderKind;
      if (!['local', 'anthropic', 'openai', 'ollama'].includes(kind)) {
        throw Object.assign(new Error('未知的模型协议'), { code: 'INVALID_INPUT', status: 400 });
      }
      const stored = store.getSettings().agent;
      const configId = str(body.modelConfigId);
      const modelConfig = configId ? stored.modelConfigs?.find((item) => item.id === configId) : undefined;
      if (configId && !modelConfig) throw Object.assign(new Error('模型配置不存在'), { code: 'MODEL_CONFIG_NOT_FOUND', status: 404 });
      if (modelConfig && modelConfig.provider !== kind) {
        throw Object.assign(new Error('模型配置的协议与当前请求不一致'), { code: 'MODEL_KEY_PROVIDER_MISMATCH', status: 400 });
      }
      const baseUrl = str(body.baseUrl) ?? modelConfig?.baseUrl ?? stored.baseUrl;
      const requestedOrigin = modelOrigin(baseUrl);
      const suppliedKey = str(body.apiKey)?.trim() || undefined;
      const storedKey = modelConfig
        ? store.getModelApiKey(modelConfig.id)
        : kind === stored.provider ? stored.apiKey : undefined;
      const sameOrigin = Boolean(
        requestedOrigin
        && (modelConfig ? modelOrigin(modelConfig.baseUrl) === requestedOrigin : kind === stored.provider && modelOrigin(stored.baseUrl) === requestedOrigin),
      );
      if (storedKey && !sameOrigin && !suppliedKey) {
        throw Object.assign(new Error('已存模型密钥不能用于其他 origin；自定义 origin 必须重新提供 API Key'), { code: 'MODEL_KEY_ORIGIN_MISMATCH', status: 400 });
      }
      const reuseStoredKey = Boolean(storedKey && sameOrigin && !suppliedKey);
      const apiKey = suppliedKey ?? (reuseStoredKey ? storedKey : undefined);
      const keyOrigin = apiKey
        ? (reuseStoredKey ? (modelConfig?.baseUrl ?? stored.baseUrl) : baseUrl)
        : undefined;
      const keyProvider = apiKey ? (reuseStoredKey ? (modelConfig?.provider ?? stored.provider) : kind) : undefined;
      try {
        const secureFetch = (url: string | URL, init?: RequestInit) => safeFetch(url, { ...init, redirect: 'manual' }, {
          allowPrivateOrigins: [...(config.allowedPrivateOrigins ?? []), ...(requestedOrigin ? [requestedOrigin] : [])],
          sameOriginOnly: true,
          followRedirects: false,
          timeoutMs: 8000,
          maxBytes: 2 * 1024 * 1024,
        });
        res.json(await listProviderModels({ kind, baseUrl, apiKey, keyOrigin, keyProvider }, { fetchImpl: secureFetch as typeof fetch }));
      } catch (err: any) {
        throw Object.assign(err, { status: Number(err?.status) || 400 });
      }
    }),
  );

  router.post(
    '/agent/attachments',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const attachment = await saveAttachment(config.attachmentDir, { mime: str(body.mime), base64: str(body.base64) });
      res.status(201).json({ attachment });
    }),
  );

  router.get(
    '/agent/attachments/:id',
    ah(async (req, res) => {
      const file = await readAttachment(config.attachmentDir, req.params.id);
      if (!file) {
        res.status(404).json({ error: { code: 'ATTACHMENT_NOT_FOUND', message: '图片附件不存在或已被清理' } });
        return;
      }
      res.setHeader('cache-control', 'private, max-age=86400');
      res.contentType(file.mime);
      res.send(file.buffer);
    }),
  );

  // 不传参数时与旧行为完全一致（全量），前端按库过滤时带 connectionId / database
  router.get('/agent/sessions', (req, res) =>
    res.json({
      sessions: store.listSessions({
        connectionId: typeof req.query.connectionId === 'string' ? req.query.connectionId : undefined,
        database: typeof req.query.database === 'string' ? req.query.database : undefined,
        archived: req.query.archived === '1',
      }),
    }),
  );
  router.post(
    '/agent/sessions',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const session = store.createSession({
        connectionId: str(body.connectionId),
        database: str(body.database),
        title: str(body.title),
        model: str(body.model),
        permissionMode: str(body.permissionMode) as PermissionMode | undefined,
      });
      res.status(201).json({ session });
    }),
  );

  router.get(
    '/agent/sessions/:id',
    ah(async (req, res) => {
      const session = store.getSession(req.params.id);
      if (!session) throw Object.assign(new Error('会话不存在'), { code: 'SESSION_NOT_FOUND', status: 404 });
      res.json({ session, messages: store.listMessages(session.id), toolRuns: store.listToolRuns(session.id) });
    }),
  );

  router.patch(
    '/agent/sessions/:id',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const session = store.updateSession(req.params.id, {
        title: str(body.title),
        connectionId: body.connectionId === null ? undefined : str(body.connectionId),
        database: str(body.database),
        permissionMode: str(body.permissionMode) as PermissionMode | undefined,
        archived: body.archived === undefined ? undefined : Boolean(body.archived),
      });
      res.json({ session });
    }),
  );

  router.delete('/agent/sessions/:id', ah(async (req, res) => {
    await host.deleteSession(req.params.id);
    res.status(204).end();
  }));

  router.get('/agent/sessions/:id/turns', (req, res) => {
    if (!store.getSession(req.params.id)) throw Object.assign(new Error('会话不存在'), { code: 'SESSION_NOT_FOUND', status: 404 });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ turns: store.listTurns(req.params.id, num(req.query.limit, 20, 1, 100)) });
  });

  router.get('/agent/sessions/:id/turns/:turnId/events', (req, res) => {
    const sessionId = req.params.id;
    if (!store.getSession(sessionId)) throw Object.assign(new Error('会话不存在'), { code: 'SESSION_NOT_FOUND', status: 404 });
    const turn = store.getTurn(req.params.turnId);
    if (!turn || turn.sessionId !== sessionId) throw Object.assign(new Error('回合不存在'), { code: 'TURN_NOT_FOUND', status: 404 });
    const rawAfter = Number(req.query.after ?? 0);
    const after = Number.isFinite(rawAfter) ? Math.max(0, Math.floor(rawAfter)) : 0;
    const replay = store.agentEvents(turn.id, after, num(req.query.limit, 1000, 1, 1000));
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      turn,
      events: replay.events,
      firstSeq: replay.firstSeq,
      lastSeq: replay.lastSeq,
      nextAfter: replay.events.at(-1)?.seq ?? after,
      truncated: replay.firstSeq !== undefined && after < replay.firstSeq - 1,
    });
  });

  router.post(
    '/agent/sessions/:id/turns',
    ah(async (req, res) => {
      const sessionId = req.params.id;
      const session = store.getSession(sessionId);
      if (!session) throw Object.assign(new Error('会话不存在'), { code: 'SESSION_NOT_FOUND', status: 404 });
      if (host.isRunning(sessionId)) throw Object.assign(new Error('会话正在运行'), { code: 'SESSION_BUSY', status: 409 });
      const body = obj(req.body, 'body');
      res.writeHead(200, sseHeaders());
      res.flushHeaders?.();
      let finished = false;
      let ownedTurnId: string | undefined;
      const heartbeat = setInterval(() => {
        if (!finished) sseWrite(res, ': ping\n\n');
      }, 15000);
      res.on('close', () => {
        if (!res.writableEnded) {
          finished = true;
          clearInterval(heartbeat);
          // 走到这里说明流是被**对端**掐的：客户端的静默上限、用户关页面、或半开连接。
          // 用户一次停止都没点过，所以记成 disconnected 而不是 user——回合结束时
          // 据此落续跑检查点（见 AgentHost.abortCauses）。只能取消本请求注册的代次，
          // 迟到 close 不能命中同会话已经启动的替代回合。
          if (ownedTurnId) host.abort(sessionId, 'disconnected', ownedTurnId);
        }
      });
      try {
        const previousTurnId = host.getTurnId(sessionId);
        const running = host.startTurn(
          sessionId,
          {
            text: String(body.text ?? ''),
            mode: str(body.mode) as Parameters<AgentHost['startTurn']>[1]['mode'],
            attachments: Array.isArray(body.attachments) ? (body.attachments as string[]) : undefined,
            images: Array.isArray(body.images) ? (body.images as string[]).map(String).slice(0, 4) : undefined,
            connectionId: str(body.connectionId),
            database: str(body.database),
            idempotencyKey: str(body.idempotencyKey),
          },
          (event) => {
            if (!finished && !res.writableEnded) sseWrite(res, encodeSse(event));
          },
        );
        // startTurn 在首个 await 前同步注册 active；此时捕获的 id 才属于本请求。
        // 若并发请求遇到 SESSION_BUSY，不能把上一位请求的 active 误认成自己的取消目标。
        const turnId = host.getTurnId(sessionId);
        if (turnId && turnId !== previousTurnId) ownedTurnId = turnId;
        await running;
      } catch (err: any) {
        if (!res.writableEnded) {
          sseWrite(res, encodeSse({ type: 'error', code: err?.code ?? 'AGENT_ERROR', message: err?.message ?? 'Agent 运行失败' }));
        }
      } finally {
        finished = true;
        clearInterval(heartbeat);
        if (!res.writableEnded) res.end();
      }
    }),
  );

  router.post('/agent/sessions/:id/abort', (req, res) => {
    const ok = host.abort(req.params.id);
    res.json({ ok });
  });

  router.post('/agent/approvals/:id', (req, res) => {
    const body = obj(req.body, 'body');
    const decision = body.decision === 'allow' ? 'allow' : 'deny';
    const scope = ['once', 'session', 'always'].includes(String(body.scope)) ? (String(body.scope) as 'once' | 'session' | 'always') : 'once';
    // 计划级审批（docs/28 C1 第 4 项）：UI「批准本计划中的非破坏性步骤」时携带。
    const planId = typeof body.planId === 'string' && body.planId ? String(body.planId) : undefined;
    const ok = host.resolveApproval(req.params.id, decision, scope, planId);
    res.status(ok ? 200 : 404).json({ ok });
  });

  /**
   * 口径澄清答复（docs/28 C2）。optionId / text 都不给 = 取消。
   * 不与 /agent/approvals/:id 合并：审批装不下多候选与自由文本，硬塞等于把枚举当字符串编码。
   */
  router.post('/agent/clarifications/:id', (req, res) => {
    const body = obj(req.body, 'body');
    const remember = body.remember === true;
    let answer: import('@aidb/core').ClarificationAnswer;
    if (typeof body.optionId === 'string' && body.optionId) {
      answer = { kind: 'choice', optionId: body.optionId, remember };
    } else if (typeof body.text === 'string' && body.text.trim()) {
      answer = { kind: 'free_text', text: body.text.trim().slice(0, 200), remember };
    } else {
      answer = { kind: 'cancel' };
    }
    const ok = host.resolveClarification(req.params.id, answer);
    res.status(ok ? 200 : 404).json({ ok });
  });

  /** 同义词清洗：trim/去重/限长；坏条目丢弃而不是让整条记忆写入失败。 */
  const cleanSynonyms = (value: unknown): string[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
      if (typeof item !== 'string') continue;
      const text = item.trim().slice(0, 40);
      if (!text || seen.has(text.toLowerCase())) continue;
      seen.add(text.toLowerCase());
      out.push(text);
      if (out.length >= 12) break;
    }
    return out;
  };

  router.get('/agent/memories', (req, res) => {
    const access = res.locals.agentAccess as { connectionIds: string[] } | undefined;
    res.json({
      memories: store.listMemories({
        q: str(req.query.q),
        kind: str(req.query.kind),
        scopeType: str(req.query.scopeType),
        includeArchived: req.query.includeArchived === '1',
        limit: num(req.query.limit, 200, 1, 500),
        ...(access ? { connectionIds: access.connectionIds } : {}),
      }),
    });
  });

  router.post(
    '/agent/memories',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const title = str(body.title);
      const content = str(body.content);
      if (!title || !content) throw Object.assign(new Error('title 与 content 必填'), { code: 'INVALID_INPUT', status: 400 });
      const connectionId = str(body.connectionId);
      const access = res.locals.agentAccess as { connectionIds: string[] } | undefined;
      const database = str(body.database);
      const requestedScopeType = str(body.scopeType);
      const requestedScopeKey = str(body.scopeKey);
      if (access) {
        // 不能只校验 body.connectionId：scopeType/scopeKey 可由调用方直传，必须校验最终落库的作用域。
        const effectiveScopeType = requestedScopeType || (database ? 'database' : connectionId ? 'connection' : 'global');
        const effectiveScopeKey = requestedScopeKey
          || (effectiveScopeType === 'connection' && connectionId
            ? connectionId
            : effectiveScopeType === 'database' && connectionId && database
              ? `${connectionId}/${database}`
              : '*');
        if (!memoryAllowedForDevice(access, { scopeType: effectiveScopeType, scopeKey: effectiveScopeKey })) {
          res.status(403).json({ error: { code: 'CONNECTION_FORBIDDEN', message: '设备无权访问该连接' } });
          return;
        }
      }
      const candidate: MemoryCandidate = {
        kind: (str(body.kind) as MemoryCandidate['kind']) ?? 'fact',
        title,
        content,
        tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
        synonyms: cleanSynonyms(body.synonyms),
        importance: typeof body.importance === 'number' ? body.importance : 0.6,
        scopeType: str(body.scopeType) as MemoryCandidate['scopeType'],
        scopeKey: str(body.scopeKey),
      };
      const result = store.upsertMemoryCandidate(candidate, { connectionId, database });
      res.status(201).json(result);
    }),
  );

  router.put(
    '/agent/memories/:id',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const access = res.locals.agentAccess as { connectionIds: string[] } | undefined;
      const existing = store.getMemory(req.params.id);
      if (!existing) {
        res.status(404).json({ error: { code: 'MEMORY_NOT_FOUND', message: '记忆不存在' } });
        return;
      }
      if (access && !memoryAllowedForDevice(access, existing)) {
        res.status(403).json({ error: { code: 'CONNECTION_FORBIDDEN', message: '设备无权访问该连接' } });
        return;
      }
      const memory = store.updateMemory(req.params.id, {
        title: str(body.title),
        content: str(body.content),
        kind: str(body.kind) as MemoryCandidate['kind'],
        importance: typeof body.importance === 'number' ? body.importance : undefined,
        pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
        archived: typeof body.archived === 'boolean' ? body.archived : undefined,
        tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
        synonyms: cleanSynonyms(body.synonyms),
      });
      res.json({ memory });
    }),
  );

  router.delete('/agent/memories/:id', (req, res) => {
    const access = res.locals.agentAccess as { connectionIds: string[] } | undefined;
    const existing = store.getMemory(req.params.id);
    if (!existing) {
      res.status(404).json({ error: { code: 'MEMORY_NOT_FOUND', message: '记忆不存在' } });
      return;
    }
    if (access && !memoryAllowedForDevice(access, existing)) {
      res.status(403).json({ error: { code: 'CONNECTION_FORBIDDEN', message: '设备无权访问该连接' } });
      return;
    }
    store.deleteMemory(req.params.id);
    res.status(204).end();
  });

  /** 猜你想问：纯本地规则，不查库、不调模型，离线模式同样可用。 */
  router.get(
    '/agent/suggest',
    ah(async (req, res) => {
      const connectionId = str(req.query.connectionId);
      if (!connectionId) throw Object.assign(new Error('connectionId 必填'), { code: 'INVALID_INPUT', status: 400 });
      const database = str(req.query.database);
      const limit = num(req.query.limit, 6, 1, 12);
      const locale = /^zh/i.test(String(req.query.locale ?? '')) ? 'zh' : 'en';
      const sessionId = str(req.query.sessionId);
      // 换一换：客户端累积传入已展示过的 prompt（可重复参数），上限 60 条防滥用。
      const excludeRaw = req.query.exclude;
      const exclude = (Array.isArray(excludeRaw) ? excludeRaw : excludeRaw ? [excludeRaw] : [])
        .map((v) => String(v).slice(0, 200))
        .filter(Boolean)
        .slice(0, 60);
      // 最近会话里真实问过的问题进入推荐问；排除当前会话，避免把刚问完的问题又推回来。
      let recentQuestions: string[] = [];
      try {
        recentQuestions = store
          .listSessions({ connectionId, limit: 8 })
          .filter((s) => s.id !== sessionId)
          .flatMap((s) => store.listMessages(s.id))
          .filter((m) => m.role === 'user' && m.content.trim())
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 30)
          .map((m) => m.content);
      } catch {
        recentQuestions = [];
      }
      // 建议只是锦上添花：连接还没选库（MySQL 常见）或库不可达时，返回空建议而不是 400，
      // 否则每次打开查询页都会在控制台留下一个失败请求。历史问题不依赖 schema，仍可推荐。
      let schemas: Awaited<ReturnType<typeof manager.schema>> = [];
      try {
        schemas = await manager.schema(connectionId, database);
      } catch {
        res.json({ suggestions: suggestQuestions([], { limit, recentQuestions, locale, exclude }) });
        return;
      }
      const history = store.listHistory({ connectionId, limit: 50 }).flatMap((h) => tablesFromSql(h.sql));
      res.json({
        suggestions: suggestQuestions(schemas, { limit, history, bundle: store.agentContextBundle(connectionId, database), locale, recentQuestions, exclude }),
      });
    }),
  );

  // ---------- agent business context ----------
  router.get('/agent/context', (req, res) => {
    const connectionId = str(req.query.connectionId);
    if (!connectionId) throw Object.assign(new Error('connectionId 必填'), { code: 'INVALID_INPUT', status: 400 });
    const database = str(req.query.database) ?? '';
    const entries = store.listAgentContext(connectionId, database);
    const bundle = store.agentContextBundle(connectionId, database);
    res.json({ entries, bundle, active: isAgentContextActive(bundle) });
  });

  router.put('/agent/context/entry', (req, res) => {
    const body = obj(req.body, 'body');
    const connectionId = str(body.connectionId);
    const table = str(body.table);
    const kindRaw = str(body.kind) ?? 'table';
    if (!connectionId || !table) throw Object.assign(new Error('connectionId 与 table 必填'), { code: 'INVALID_INPUT', status: 400 });
    if (kindRaw !== 'table' && kindRaw !== 'column') throw Object.assign(new Error('kind 只能是 table 或 column'), { code: 'INVALID_INPUT', status: 400 });
    const entry = store.upsertAgentContextEntry({
      connectionId,
      database: str(body.database) ?? '',
      kind: kindRaw,
      table,
      column: str(body.column),
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      alias: body.alias === null ? null : str(body.alias),
      description: body.description === null ? null : str(body.description),
    });
    res.json({ entry });
  });

  router.put('/agent/context/relation', (req, res) => {
    const body = obj(req.body, 'body');
    const connectionId = str(body.connectionId);
    const table = str(body.table);
    const column = str(body.column);
    const refTable = str(body.refTable);
    const refColumn = str(body.refColumn);
    if (!connectionId || !table || !column || !refTable || !refColumn) {
      throw Object.assign(new Error('connectionId、table、column、refTable、refColumn 均必填'), { code: 'INVALID_INPUT', status: 400 });
    }
    const entry = store.upsertAgentRelation({
      connectionId,
      database: str(body.database) ?? '',
      table,
      column,
      refTable,
      refColumn,
      // F-CTX-4：关系级开关可单独关闭（关闭后 bundleAgentContext 不再把该关系给模型）。
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      description: body.description === null ? null : str(body.description),
    });
    res.json({ entry });
  });

  router.post('/agent/context/bulk', (req, res) => {
    const body = obj(req.body, 'body');
    const connectionId = str(body.connectionId);
    if (!connectionId || !Array.isArray(body.tables)) {
      throw Object.assign(new Error('connectionId 与 tables[] 必填'), { code: 'INVALID_INPUT', status: 400 });
    }
    const tables = (body.tables as unknown[]).map(String).slice(0, 2000);
    const touched = store.bulkSetAgentContextTables({
      connectionId,
      database: str(body.database) ?? '',
      tables,
      enabled: body.enabled !== false,
    });
    res.json({ touched });
  });

  router.delete('/agent/context/entry/:id', (req, res) => {
    store.deleteAgentContext(req.params.id);
    res.status(204).end();
  });

  /** 清空某个连接（可选某个库）的全部业务上下文配置，回到「未配置」的默认行为。 */
  router.delete('/agent/context', (req, res) => {
    const connectionId = str(req.query.connectionId);
    if (!connectionId) throw Object.assign(new Error('connectionId 必填'), { code: 'INVALID_INPUT', status: 400 });
    const removed = store.clearAgentContext(connectionId, str(req.query.database));
    res.json({ removed });
  });

  return router;
}
