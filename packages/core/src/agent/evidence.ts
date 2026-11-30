import type { AgentMessage, Engine } from '../types';
import type { ToolResult } from './types';
import { classifySql, extractTableRef, type SqlKind } from '../sql/classify';

/**
 * 一条可点回的证据：把回合里某次数据查询的 SQL、耗时、行数与是否核对过归一成
 * 一个纯数据形状，前端据此渲染「证据」折叠区。
 *
 * 为什么做成纯函数：证据来自落库的 blocks（tool_call / tool_result 按 callId 配对），
 * 不在 runtime 里塞副作用；同一份消息重算永远得到同一份证据，单测能钉死，桌面与
 * 移动端共用。解析不出 SQL 的调用直接不产出这一行——「假装有证据」比没有证据更伤信任。
 */
export interface QueryEvidence {
  /** 与 blocks 里的 callId 对齐，前端据此把「打开 SQL / 在网格中查看」指向具体那次调用。 */
  queryId: string;
  sql: string;
  kind: SqlKind;
  /** 涉及对象（表 / 集合），用于「q1/q2」标注与影响面。 */
  objects: string[];
  durationMs: number;
  rowCount: number;
  affected?: number;
  /** 该调用在结果里被截断。 */
  truncated?: boolean;
  /** 发起该查询的连接，供「在网格中查看」定位到正确连接。 */
  connectionId?: string;
  /** 该查询命中的库，供「在网格中查看」定位到正确库。 */
  database?: string;
  engine?: string;
  /** 该调用是否执行成功；失败的调用仍作为证据列出（标红），但不算「已核对」。 */
  ok: boolean;
  /** 写操作后是否在同一回合出现了针对同对象的只读核对查询。 */
  verified: boolean;
  /** 核对用的只读查询。 */
  verificationSql?: string;
  /** 核对查询执行过但失败了（「验证未通过」）：区别于从未核对（未验证）。 */
  verificationFailed?: boolean;
  /** 证据来源；回合内产出的都是 agent。 */
  source: 'agent';
}

/**
 * 一个助手回合的未验证写：写了数据却没有再跑核对查询。
 * 界面据此在结束标记旁挂「未验证」徽标，并计入指标「未验证结论占比」。
 */
export interface UnverifiedWrite {
  queryId: string;
  sql: string;
  objects: string[];
  kind: SqlKind;
}

interface ParsedCall {
  callId: string;
  tool: string;
  sql: string;
  kind: SqlKind;
  objects: string[];
  connectionId?: string;
  database?: string;
  isVerificationRead: boolean;
  result?: ToolResult;
}

const DATA_TOOLS = new Set(['run_sql', 'run_mql', 'run_redis', 'run_cypher', 'run_cql', 'run_aql']);

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 按工具取「这条调用跑的到底是哪段文本」。SQL 引擎用 args.sql，其余用各自的查询字段。 */
function sqlTextOf(tool: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  switch (tool) {
    case 'run_sql':
      return asText(a.sql);
    case 'run_mql':
      return [asText(a.collection), asText(a.op) || 'find'].filter(Boolean).join(' · ');
    case 'run_redis':
      return `${asText(a.command)} ${Array.isArray(a.args) ? a.args.map(String).join(' ') : ''}`.trim();
    case 'run_cypher':
    case 'run_cql':
    case 'run_aql':
      return asText(a.query);
    default:
      return '';
  }
}

/** 定位这条调用涉及的对象，用于核对时判断「同对象」。 */
function objectsOf(tool: string, sql: string, args: unknown): string[] {
  if (tool === 'run_sql') {
    const tables = sqlTables(sql);
    return dedupe(tables);
  }
  if (tool === 'run_mql') {
    return dedupe([asText(((args ?? {}) as Record<string, unknown>).collection)]);
  }
  return [];
}

/**
 * 跨语句类型抽取目标表：extractTableRef 只认 FROM，写类语句（UPDATE/INSERT/
 * TRUNCATE/DROP…）会抽不到，导致「同对象核对」永远判不成立。按动词补全。
 */
function sqlTables(sql: string): string[] {
  const out = new Set<string>();
  const read = extractTableRef(sql);
  if (read) out.add(read);
  const patterns: Array<RegExp> = [
    /\bUPDATE\s+(?:ONLY\s+)?([`"[\]\w.$:]+)/i,
    /\bINSERT\s+(?:INTO\s+)?(?:ONLY\s+)?([`"[\]\w.$:]+)/i,
    /\bTRUNCATE\s+(?:TABLE\s+)?([`"[\]\w.$:]+)/i,
    /\bDELETE\s+FROM\s+(?:ONLY\s+)?([`"[\]\w.$:]+)/i,
    /\bDROP\s+(?:TABLE|INDEX|VIEW|SCHEMA|SEQUENCE|DATABASE)\s+([`"[\]\w.$:]+)/i,
    /\bALTER\s+TABLE\s+([`"[\]\w.$:]+)/i,
  ];
  for (const re of patterns) {
    const m = sql.match(re);
    if (m && m[1]) out.add(m[1].replace(/[`"\[\]]/g, ''));
  }
  return [...out];
}

/** 只读数据工具：能当「核对查询」用的那些。redis 可能含写命令，保守不认。 */
function isVerificationReadOf(tool: string, kind: SqlKind): boolean {
  if (tool === 'run_sql') return kind === 'read';
  if (tool === 'run_redis') return false;
  return true;
}

function kindOf(tool: string, sql: string, args: unknown, engine?: Engine): SqlKind {
  if (tool === 'run_sql') return classifySql(sql, engine).kind;
  // 非 SQL：无分类器可判写不写，一律按读处理；redis 的写类命令降级为 unknown。
  if (tool === 'run_redis') {
    const head = sql.trim().split(/\s+/)[0]?.toUpperCase() ?? '';
    const write = /(SET|SETNX|SETEX|PSETEX|MSET|DEL|UNLINK|FLUSHDB|FLUSHALL|HSET|HDEL|HINCRBY|LPUSH|RPUSH|SADD|SREM|EXPIRE|RENAME|GETSET|INCR|DECR|LTRIM)$/i.test(head);
    return write ? 'unknown' : 'read';
  }
  void args;
  return 'read';
}

/** 把一个回合里所有数据查询解析成证据行（按 blocks 出现顺序）。 */
export function buildQueryEvidence(message: Pick<AgentMessage, 'blocks'>, engine?: Engine): QueryEvidence[] {
  const results = new Map<string, ToolResult>();
  for (const block of message.blocks) {
    if (block.type === 'tool_result' && block.callId) results.set(block.callId, block.result as ToolResult);
  }
  const calls: ParsedCall[] = [];
  for (const block of message.blocks) {
    if (block.type !== 'tool_call' || !block.callId) continue;
    const tool = block.tool ?? '';
    if (!DATA_TOOLS.has(tool)) continue;
    const sql = sqlTextOf(tool, block.args);
    if (!sql.trim()) continue; // 解析不出 SQL 的调用不产出证据
    const kind = kindOf(tool, sql, block.args, engine);
    calls.push({
      callId: block.callId,
      tool,
      sql,
      kind,
      objects: objectsOf(tool, sql, block.args),
      connectionId: asText(((block.args ?? {}) as Record<string, unknown>).connectionId) || undefined,
      database: asText(((block.args ?? {}) as Record<string, unknown>).database) || undefined,
      isVerificationRead: isVerificationReadOf(tool, kind),
      result: results.get(block.callId),
    });
  }
  if (!calls.length) return [];

  return calls.map((call, index) => {
    const data = call.result?.data as { rowCount?: number; affected?: number; durationMs?: number; truncated?: boolean } | undefined;
    let verified = false;
    let verificationFailed = false;
    let verificationSql: string | undefined;
    if (call.kind === 'write' || call.kind === 'destructive') {
      // 核对：这条写之后是否又出现一条针对同对象（或无法定位对象时）的只读查询。
      // 执行失败的核对查询不算「已核对」，但必须单独标记——「验证未通过」与「从未验证」
      // 是两种不同的信任状态：前者明示读者结论可能不对，后者只是没跑校验。
      const later = calls.slice(index + 1).find((n) => n.isVerificationRead && sameScope(call, n));
      if (later) {
        verificationSql = later.sql;
        if (isOk(later)) verified = true;
        else verificationFailed = true;
      }
    }
    return {
      queryId: call.callId,
      sql: call.sql,
      kind: call.kind,
      objects: call.objects,
      durationMs: data?.durationMs ?? call.result?.meta.durationMs ?? 0,
      rowCount: data?.rowCount ?? 0,
      affected: data?.affected,
      truncated: data?.truncated,
      connectionId: call.connectionId,
      database: call.database,
      engine,
      ok: isOk(call),
      verified,
      ...(verificationSql ? { verificationSql } : {}),
      ...(verificationFailed ? { verificationFailed } : {}),
      source: 'agent' as const,
    };
  });
}

/** 判定一个证据集合里是否存在未验证写（从未跑核对查询）。「验证未通过」不算未验证。 */
export function unverifiedWrites(evidence: QueryEvidence[]): UnverifiedWrite[] {
  return evidence
    .filter((row) => (row.kind === 'write' || row.kind === 'destructive') && !row.verified && !row.verificationFailed && row.ok)
    .map((row) => ({ queryId: row.queryId, sql: row.sql, objects: row.objects, kind: row.kind }));
}

/** 一个回合里是否存在验证未通过的写：核对查询跑过但失败了。 */
export function verificationFailedWrites(evidence: QueryEvidence[]): UnverifiedWrite[] {
  return evidence
    .filter((row) => (row.kind === 'write' || row.kind === 'destructive') && row.verificationFailed)
    .map((row) => ({ queryId: row.queryId, sql: row.sql, objects: row.objects, kind: row.kind }));
}

/** 一个回合里是否存在未验证写：供界面决定挂不挂「未验证」徽标。 */
export function hasUnverifiedWrite(message: Pick<AgentMessage, 'blocks'>, engine?: Engine): boolean {
  return unverifiedWrites(buildQueryEvidence(message, engine)).length > 0;
}

/** 一个回合里是否存在验证未通过的写：供界面挂「验证未通过」徽标。 */
export function hasVerificationFailed(message: Pick<AgentMessage, 'blocks'>, engine?: Engine): boolean {
  return verificationFailedWrites(buildQueryEvidence(message, engine)).length > 0;
}

function isOk(call: ParsedCall): boolean {
  return call.result?.ok ?? false;
}

function sameScope(a: ParsedCall, b: ParsedCall): boolean {
  // 无法定位对象时不假装核对过，要求同对象才算数。
  if (!a.objects.length || !b.objects.length) return false;
  return a.objects.some((o) => b.objects.includes(o));
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const v = raw.trim();
    if (v && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}
