import { looksLikeSecret, type MemoryCandidate } from '@aidb/core';
import { DbError } from '../drivers';
import { defineTool, ok } from './types';

export const updatePlanTool = defineTool('update_plan', async (call, ctx, s) => {
  const a = call.args;
  const started = s.started;
  return ok(started, '计划已更新', { items: a.items ?? [] });
});

export const memoryWriteTool = defineTool('memory_write', async (call, ctx, s) => {
  const a = call.args;
  const started = s.started;
  const conn = s.connectionIdOf(call, ctx) ? s.store.getConnection(s.connectionIdOf(call, ctx)!) : undefined;
  const title = String(a.title ?? '').trim();
  const content = String(a.content ?? '').trim();
  const kind = String(a.kind ?? 'fact') as MemoryCandidate['kind'];
  if (!title || !content) throw new DbError('title 与 content 不能为空');
  if (!['fact', 'preference', 'schema', 'procedural'].includes(kind)) throw new DbError('不支持的记忆类型');
  if (looksLikeSecret(`${title} ${content}`)) throw new DbError('疑似包含密钥或凭据，拒绝写入记忆', { code: 'SECRET_REJECTED' });
  const scopeType = ['global', 'connection', 'database', 'table'].includes(String(a.scopeType)) ? (String(a.scopeType) as MemoryCandidate['scopeType']) : undefined;
  let scopeKey = typeof a.scopeKey === 'string' ? a.scopeKey : undefined;
  if (scopeType === 'table' && scopeKey && conn && !scopeKey.includes('/')) scopeKey = `${conn.id}/${scopeKey}`;
  if (scopeType === 'database' && scopeKey && conn && !scopeKey.includes('/')) scopeKey = `${conn.id}/${scopeKey}`;
  const candidate: MemoryCandidate = {
    kind,
    title,
    content,
    tags: Array.isArray(a.tags) ? (a.tags as string[]).map(String) : undefined,
    importance: typeof a.importance === 'number' ? a.importance : 0.65,
    scopeType,
    scopeKey,
  };
  const { memory, merged } = s.store.upsertMemoryCandidate(candidate, {
    connectionId: conn?.id,
    database: s.databaseOf(call, conn ?? {}),
    sessionId: ctx.sessionId,
  });
  return ok(started, `已记住：${memory.title}（${merged ? '已合并相近记忆' : '新记忆'}）`, { memory, merged });
});

/**
 * 按调用 id 取回早先那条工具结果的完整内容（docs/32 C7）。
 *
 * 为什么要它：结果被截断或折叠时，旧指引只有「带 LIMIT 重查」——多花一次查询，还可能因
 * 数据变动查出另一套数，而完整内容本来就躺在 tool_runs 里。取回是尽力而为：结果记录受
 * 保留条数裁剪，取不到时如实说明并回落到重查，绝不返回半截东西让模型当成全量。
 *
 * 两道天花板都要如实说：落库那份按界面预算存（上限几十万字符），取回后发给模型时还要再
 * 按**当前**上下文预算裁一次。所以这里只说「结果存档」不说「完整结果」——窗口紧的时候
 * 回来的仍是带 rowRange 的一部分，序列化尾部会附「带 LIMIT/OFFSET 续查」的指引。
 */
export const fetchResultTool = defineTool('fetch_result', async (call, ctx, s) => {
  const a = call.args;
  const started = s.started;
  const callId = String(a.callId ?? '').trim();
  if (!callId) throw new DbError('callId 不能为空');
  const run = s.store.getToolRun(callId, ctx.sessionId);
  if (!run) {
    return ok(started, '这条结果已经取不回来了', {
      callId,
      found: false,
      recover: '结果记录已按保留策略清理，或这个 id 从未落库。请带明确的 LIMIT/OFFSET 或更窄的 WHERE 重新查询。',
    });
  }
  return ok(started, `取回 ${run.tool} 的结果存档（${run.status === 'ok' ? '成功' : '失败'}）`, {
    callId,
    found: true,
    tool: run.tool,
    status: run.status,
    args: run.args,
    result: run.result,
  });
});

export const memorySearchTool = defineTool('memory_search', async (call, ctx, s) => {
  const a = call.args;
  const started = s.started;
  const conn = s.connectionIdOf(call, ctx) ? s.store.getConnection(s.connectionIdOf(call, ctx)!) : undefined;
  const memories = s.store.searchMemories(String(a.query ?? ''), {
    connectionId: conn?.id,
    database: s.databaseOf(call, conn ?? {}),
    limit: Math.min(20, Number(a.limit) || 8),
  });
  return ok(started, `检索到 ${memories.length} 条记忆`, { memories });
});
