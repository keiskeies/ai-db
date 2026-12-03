import { engineMeta } from '../engines';
import { AGENT_TOOL_GROUPS } from './toolGroups';
import type { Engine, PermissionMode, QueryLanguage } from '../types';
import type { EngineMeta } from '../engines';

/**
 * 工具目录的作用域裁剪（docs/33 G2）。
 *
 * 为什么不按「意图分组」硬分表：意图猜错就等于把用户要的能力藏了，
 * 而引擎能力位是**事实**——`capabilities` 里没写的，驱动本来就不支持，
 * 下发工具只会让模型白跑一步再报错。两类裁剪都只做「去掉用不上的」，
 * 不去掉「可能用得上但这次没用」的。
 *
 * 口径：作用域里包含多个引擎时取并集（只要有一个连接支持就下发）。
 * 回合里新建连接后作用域会变——所以 runtime 每步重算，不在开局定死。
 */

export interface AgentToolScopeInput {
  /** 本回合可能触达的引擎：会话连接 + 已配置的其它连接。空/未填 = 不裁剪。 */
  engines?: Engine[];
  /** 会话权限姿态；`readonly` 只允许写类工具被裁掉。 */
  mode?: PermissionMode;
  /** 连接本身被标为只读：与 readonly 同等裁剪。 */
  connectionReadonly?: boolean;
  /**
   * 分组白名单（docs/33 G6）：自定义命令用它收窄本回合能用的工具组。
   * 只能收窄——分组之外的工具一律不下发，`plan` 组（计划/记忆/取回）永远保留，
   * 否则命令会把「让模型维护计划」的能力自己也关掉。
   */
  groups?: string[];
}

export interface DroppedTool {
  name: string;
  /** 给系统提示词的英文说明，模型据此向用户解释为什么不能调。 */
  reason: string;
}

const languagesOf = (meta: EngineMeta): QueryLanguage[] => meta.languages ?? [];
const hasLanguage = (meta: EngineMeta, language: QueryLanguage) => languagesOf(meta).includes(language);

/** 方言入口：只在引擎真的讲这门语言时下发。 */
const LANGUAGE_RULES: Record<string, QueryLanguage> = {
  run_sql: 'sql',
  run_mql: 'mql',
  run_cypher: 'cypher',
  run_aql: 'aql',
  run_cql: 'cql',
  run_redis: 'redis',
  search_index: 'search',
};

/** 能力位规则：工具名 → 判定。规则不成立即从目录里去掉。 */
const CAPABILITY_RULES: Record<string, (meta: EngineMeta) => boolean> = {
  explain_sql: (meta) => meta.capabilities.explain === true,
  write_line_protocol: (meta) => meta.capabilities.lineProtocolWrite === true,
  upsert_document: (meta) => meta.capabilities.documentWrite === true,
  import_documents: (meta) => meta.capabilities.documentWrite === true,
  delete_documents: (meta) => meta.capabilities.documentWrite === true,
  create_collection: (meta) => meta.capabilities.objectLifecycle === true,
  delete_collection: (meta) => meta.capabilities.objectLifecycle === true,
  // SQL 引擎的索引走 DDL 语句，`indexManage` 标的是集合类驱动的索引面板能力；
  // 只按后者裁会把 MySQL 的 manage_index 也藏掉。
  manage_index: (meta) => meta.capabilities.indexManage === true || meta.capabilities.ddl === true,
  create_table: (meta) => meta.capabilities.ddl === true,
  // Weaviate/ES 没有 ddl，但能用 alter_table 追加字段；只有 fieldAdd 时仍要保留。
  alter_table: (meta) => meta.capabilities.ddl === true || meta.capabilities.fieldAdd === true,
  drop_object: (meta) => meta.capabilities.ddl === true || meta.capabilities.objectLifecycle === true,
  begin_transaction: (meta) => meta.capabilities.transactions === true,
  commit_transaction: (meta) => meta.capabilities.transactions === true,
  rollback_transaction: (meta) => meta.capabilities.transactions === true,
  backup_database: (meta) => Boolean(meta.capabilities.backup) && meta.capabilities.backup !== 'none',
  schema_diff: (meta) => meta.capabilities.structureSync === true,
  recon_data: (meta) => meta.capabilities.dataCompare === true,
  transfer_data: (meta) => meta.capabilities.dataCompare === true || meta.capabilities.ddl === true,
  import_csv: (meta) => meta.capabilities.ddl === true || meta.capabilities.documentWrite === true,
  generate_data: (meta) => meta.capabilities.ddl === true || meta.capabilities.documentWrite === true,
};

/**
 * 只读姿态下不下发的写/结构类工具。
 *
 * 只列「一定会被策略 deny」的那些：`run_sql` 一类 dynamic 工具保留（读查询仍要能跑），
 * `create_connection` / 记忆 / Skill / MCP 也保留（它们不写业务库，
 * 「连接没配 → 先建连接」这条流程不能被权限姿态掐断）。
 */
const READONLY_DROPPED = new Set([
  'create_table',
  'alter_table',
  'drop_object',
  'manage_index',
  'import_csv',
  'generate_data',
  'transfer_data',
  'manage_pipeline',
  'begin_transaction',
  'commit_transaction',
  'rollback_transaction',
  'create_collection',
  'delete_collection',
  'upsert_document',
  'import_documents',
  'delete_documents',
  'write_line_protocol',
]);

/**
 * 可与同一步内其它只读调用并发的工具（docs/33 G3）。
 *
 * 标进去的条件比「它是读」更严：并发不能改变会话语义，也不能影响界面时间线。
 * 因此事务工具、会落盘的体检/核对（`check_data_quality`、`recon_data`）、
 * 出图与预测（图卡顺序要跟正文对上）、导出/备份/迁移、改配置或改文件的工具都不标。
 * 方言入口与结构探查是纯读取，跨连接并发没有共享状态，标上。
 */
export const PARALLEL_SAFE_TOOLS: ReadonlySet<string> = new Set([
  'list_connections',
  'probe_engine',
  'inspect_schema',
  'search_objects',
  'get_query_history',
  'fetch_result',
  'memory_search',
  'run_sql',
  'run_mql',
  'run_cypher',
  'run_aql',
  'run_cql',
  'run_redis',
  'explain_sql',
  'sample_rows',
  'profile_column',
  'vector_search',
  'search_index',
  'audit_database',
  'schema_diff',
  'skill_list',
  'skill_read',
  'skill_list_files',
  'mcp_list_servers',
  'mcp_list_tools',
]);

/** 并发资格：私有工具目录可以用 `parallelSafe` 自己声明，全局目录走上面的名单。 */
export function toolParallelSafe(tool: { name: string; parallelSafe?: boolean }): boolean {
  return tool.parallelSafe === true || PARALLEL_SAFE_TOOLS.has(tool.name);
}

/** 工具 → 分组 id；命令的分组白名单与设置界面共用这一份归属表。 */
const GROUP_OF_TOOL = new Map<string, string>(
  AGENT_TOOL_GROUPS.flatMap((group) => group.tools.map((name) => [name, group.id] as const)),
);

/** 命令分组里永远保留的组：计划、记忆与结果取回是回合自身的骨架，不能被模板关掉。 */
const ALWAYS_KEPT_GROUPS = new Set(['plan']);

/** 可选分组 id，供设置界面与校验共用（避免出现第二套分组名单）。 */
export const AGENT_TOOL_GROUP_IDS: readonly string[] = AGENT_TOOL_GROUPS.map((group) => group.id);

function ruleOf(name: string): ((meta: EngineMeta) => boolean) | undefined {  const language = LANGUAGE_RULES[name];
  if (language) return (meta) => hasLanguage(meta, language);
  return CAPABILITY_RULES[name];
}

/**
 * 返回裁剪后的工具与「被去掉的工具 + 原因」。
 * 原因不是给人看的日志，而是要进系统提示词：模型知道某个入口这次不可用，
 * 才会向用户解释「当前连接不支持」，而不是连续调不存在的工具撞错误。
 */
export function scopeAgentTools<T extends { name: string }>(
  tools: T[],
  input: AgentToolScopeInput,
): { tools: T[]; dropped: DroppedTool[] } {
  const engines = [...new Set((input.engines ?? []).filter(Boolean) as Engine[])];
  const groups = input.groups?.length ? new Set([...input.groups, ...ALWAYS_KEPT_GROUPS]) : undefined;
  // 引擎未知（没连接、或作用域没传）且没有分组限制时一律不裁剪：宁可多下发，不可藏能力。
  if (!engines.length && !input.mode && !input.connectionReadonly && !groups) return { tools, dropped: [] };
  const metas = engines.map((engine) => engineMeta(engine));
  const readonly = input.mode === 'readonly' || input.connectionReadonly === true;
  const dropped: DroppedTool[] = [];
  const kept = tools.filter((tool) => {
    const rule = ruleOf(tool.name);
    if (rule && metas.length && !metas.some(rule)) {
      dropped.push({ name: tool.name, reason: `not supported by the connected engine${engines.length > 1 ? 's' : ''} (${engines.join(', ')})` });
      return false;
    }
    if (readonly && READONLY_DROPPED.has(tool.name)) {
      dropped.push({ name: tool.name, reason: 'the session is in read-only mode' });
      return false;
    }
    if (groups) {
      const group = GROUP_OF_TOOL.get(tool.name);
      // 没登记分组的工具保守放行：新加工具忘了登记时，代价是多下发一条 schema，
      // 而不是让某个命令静默失去能力。
      if (group && !groups.has(group)) {
        dropped.push({ name: tool.name, reason: 'outside the tool groups allowed by this command' });
        return false;
      }
    }
    return true;
  });
  return { tools: kept, dropped };
}

/** 裁剪结果写进提示词的一行说明；没有裁剪时返回空串。 */
export function toolScopeNote(dropped: DroppedTool[]): string {
  if (!dropped.length) return '';
  const parts = dropped.map((d) => `${d.name} (${d.reason})`);
  return `## Tool scope\nNot available in this turn: ${parts.join(', ')}. Never call them; if the user needs one, explain the blocker or ask them to switch connection or permission mode.`;
}
