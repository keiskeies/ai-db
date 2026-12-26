import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  AlertTriangle,
  AtSign,
  BarChart3,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleSlash,
  Clock,
  Copy,
  Database,
  Download,
  Gauge,
  History,
  ImagePlus,
  ListChecks,
  Loader2,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  PanelRightClose,
  Pencil,
  Plus,
  Plug,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  Target,
  TerminalSquare,
  Trash2,
  Wand2,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import type { AgentMessage, AgentMessageBlock, AgentCompactionStat, AgentPlanItem, PermissionMode, QuestionSuggestion, Risk, TableInfo, ToolResult, QueryEvidence, ApprovalImpact, ApprovalPreview, AnswerFeedbackKind, FeedbackAttachment, ModelPricing, ModelTrait, Clarification, ClarificationAnswer } from '@aidb/core';
import { COMMANDS, engineMeta, normalizeSuggestionPrompt, suggestionLabel, buildFeedbackAttachment } from '@aidb/core';
import { getI18nLocale } from '../i18n';
import { BUDGET_APPROVAL_TOOL, budgetSummaryPatterns, contextWindowOf, estimateTokenCost, formatTokenCost, formatTokensCompact, getModelProfile, isBudgetStopReason, isUnfinishedStop, modelTraits, supportsInput, buildQueryEvidence, hasUnverifiedWrite, hasVerificationFailed } from '@aidb/core';
import { api, attachmentObjectUrl, type StoredAttachment } from '../lib/api';
import { deliverExport } from '../lib/exportDelivery';
import { desktopBridge, desktopDialogUi } from '../lib/desktop';
import { formatBytes, formatCell, formatDuration, formatRelative } from '../lib/format';
import {
  buildToolEditRerunMessage,
  buildToolRetryMessage,
  buildToolSkipMessage,
  toolFailureGuidance,
} from '../lib/toolFailureGuidance';
import { ReportIssuePopover } from './ReportIssuePopover';
import { schemaSnippetFor, turnSqlForFeedback } from '../lib/answerFeedback';
import {
  compactionDetail,
  compactionLabel,
  groupTools,
  turnFromBlocks,
  turnFromLive,
  type TurnGroup,
  type TurnTool,
  type TurnView,
} from '../lib/agentTimeline';
import { useApp, type LiveTool, type LiveTurn } from '../store';
import { askConfirm } from './AskDialog';
import { ChartView, type ChartSpec } from './ChartView';
import { DatabaseSelect } from './DatabaseSelect';
import { CopyButton, Markdown, Option, RiskBadge, Select } from './ui';
import { t as tr } from '../i18n';

/**
 * §6.5：每项带一行「切过去会发生什么」的副标题，写具体后果而不是照抄模式名。
 * 措辞对齐 policy.ts 的实际判定顺序（连接/模式只读 deny → 环境策略收窄 → 模式默认）：
 * 网关运行时恒注入环境策略，生产库的写与破坏性连「全自动」也会确认，
 * 被这一档真正放松的是生产库的结构变更——不写清楚，用户就会对最要紧的差别一无所知。
 */
const MODE_OPTIONS: Array<{ value: PermissionMode; zh: string; en: string; hint: string }> = [
  { value: 'readonly', zh: tr("只读"), en: 'Read-only', hint: tr("写与结构变更一律拒绝") },
  { value: 'ask', zh: tr("询问"), en: 'Ask', hint: tr("写 / DDL / 破坏性都逐次确认") },
  { value: 'auto', zh: tr("自动"), en: 'Auto', hint: tr("仅破坏性操作需确认，写入与 DDL 放行") },
  { value: 'full', zh: tr("全自动"), en: 'Full auto', hint: tr("生产库结构变更也不再询问；写与破坏性仍会被拦") },
];

/** 与 Bridge 每轮最多 4 张的限制保持一致。 */
const MAX_IMAGES = 4;

/** AI 回答里的图表统一高度：切换图表类型时卡片不跳动。 */
const CHART_BODY_HEIGHT = 300;

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? '').split(',')[1] ?? '');
    reader.onerror = () => resolve('');
    reader.readAsDataURL(file);
  });
}

type SlashOption = { key: string; label: string; kind: 'command' | 'preset'; commandId?: string };

const SLASH: Array<{ key: string; label: string; prompt: string | ((tables: TableInfo[]) => string) }> = [
  { key: '/init', label: tr("初始化库文档（生成 AI_DB.md）"), prompt: '' },
  { key: '/schema', label: tr("梳理库结构"), prompt: tr("生成当前库的结构摘要：主要表、关系、字段含义与可疑点。") },
  { key: '/audit', label: tr("数据库体检"), prompt: tr("对当前数据库做一次体检：缺少主键、外键缺索引、重复索引与空表，并给出修复 SQL。") },
  { key: '/quality', label: tr("数据质量"), prompt: (tables) => (tables[0] ? tr("检查 {0} 的空值、空串和重复主键，并给出排查 SQL。", [tables[0].name]) : tr("检查当前表的空值、空串和重复主键，并给出排查 SQL。")) },
  { key: '/chart', label: tr("画图分析"), prompt: (tables) => {
      const target = tables.find((t) => (t.columns ?? []).some((c) => /(status|state|type|category|level)/i.test(c.name))) ?? tables[0];
      if (!target) return tr("按第一个分组列统计并画柱状图。");
      const dimension = (target.columns ?? []).find((c) => /(status|state|type|category|level)/i.test(c.name));
      return dimension
        ? tr("按 {0} 统计 {1} 的记录数并画柱状图。", [dimension.name, target.name])
        : tr("统计 {0} 近 12 个月的记录数趋势并画折线图。", [target.name]);
    } },
  { key: '/explain', label: tr("解释执行计划"), prompt: tr("解释最近一次查询的执行计划，指出瓶颈并给出优化建议。") },
  { key: '/optimize', label: tr("优化 SQL"), prompt: tr("优化当前 SQL，并给出索引建议和改写后的语句。") },
  { key: '/backup', label: tr("备份数据库"), prompt: tr("备份当前数据库。") },
  { key: '/memory', label: tr("打开记忆"), prompt: '' },
  { key: '/clear', label: tr("清空上下文（新会话）"), prompt: '' },
];

function statusIcon(status: LiveTool['status']) {
  if (status === 'running') return <Loader2 size={11} className="spin" style={{ animation: 'spin .8s linear infinite' }} />;
  if (status === 'ok') return <Check size={11} style={{ color: 'var(--success)' }} />;
  if (status === 'awaiting') return <Clock size={11} style={{ color: 'var(--warning)' }} />;
  return <X size={11} style={{ color: 'var(--danger)' }} />;
}

/** 工具名的中文短标签，只在状态条和授权提示里用。 */
const TOOL_LABELS: Record<string, string> = {
  run_sql: tr("SQL 执行"),
  run_mql: tr("MongoDB 查询"),
  run_redis: tr("Redis 命令"),
  run_cypher: tr("Cypher 查询"),
  run_cql: tr("CQL 查询"),
  run_aql: tr("AQL 查询"),
  inspect_schema: tr("查看表结构"),
  search_objects: tr("搜索对象"),
  sample_rows: tr("抽样数据"),
  profile_column: tr("字段画像"),
  create_table: tr("新建表"),
  alter_table: tr("修改表结构"),
  drop_object: tr("删除对象"),
  manage_index: tr("索引调整"),
  export_result: tr("导出结果"),
  import_csv: tr("导入 CSV"),
  backup_database: tr("数据库备份"),
  audit_database: tr("数据库巡检"),
  check_data_quality: tr("数据质量检查"),
  generate_data: tr("生成测试数据"),
  transfer_data: tr("数据迁移"),
  render_chart: tr("绘制图表"),
  analyze_chart: tr("统计分析"),
  forecast_chart: tr("趋势预测"),
  schema_diff: tr("结构对比"),
  recon_data: tr("数据核对"),
  memory_search: tr("检索记忆"),
  fetch_result: tr("取回完整结果"),
  memory_write: tr("写入记忆"),
  skill_run: tr("运行技能"),
  skill_worker_run: tr("技能进程"),
  mcp_call: tr("MCP 调用"),
  mcp_list_tools: tr("MCP 工具列表"),
  update_plan: tr("更新计划"),
};

function toolLabel(name?: string) {
  if (!name) return tr("操作");
  return TOOL_LABELS[name] ?? name;
}

// 服务端把工具摘要拼成中文（例如「更新计划（5 项）」），在英文界面里要按同一套
// 占位符模板翻译回来；静态文案走精确查表，拼装文案走模式匹配。
// 第二个元素是 tr() 的键、不是文案，翻译发生在 localizeSummary 里（要等到
// 语言切换后才知道翻成哪种），所以这里不能提前 tr(字面量)——逐行豁免扫描。
const SUMMARY_PATTERNS: Array<[RegExp, string]> = [
  [/^更新计划（(\d+) 项）$/, '更新计划（{0} 项）'], // i18n-ignore
  [/^取回结果 (.+)$/, '取回结果 {0}'], // i18n-ignore
  [/^查看结构 (.+)$/, '查看结构 {0}'], // i18n-ignore
  [/^执行计划：(.+)$/, '执行计划：{0}'], // i18n-ignore
  [/^样例数据 (.+)$/, '样例数据 {0}'], // i18n-ignore
  [/^创建表 (.+)$/, '创建表 {0}'], // i18n-ignore
  [/^数据质量检查 (.+)$/, '数据质量检查 {0}'], // i18n-ignore
  [/^生成 (\d+) 行测试数据 → (.+)$/, '生成 {0} 行测试数据 → {1}'], // i18n-ignore
  [/^统计分析（(.+)…）$/, '统计分析（{0}…）'], // i18n-ignore
  [/^预测未来 (\d+) 期$/, '预测未来 {0} 期'], // i18n-ignore
  [/^试探 (.+):(\d+) 的数据库类型$/, '试探 {0}:{1} 的数据库类型'], // i18n-ignore
  [/^探测 (.+):(\d+) 的数据库类型$/, '探测 {0}:{1} 的数据库类型'], // i18n-ignore
  [/^创建连接 (.+)（(.+) (.+):(\d+)）$/, '创建连接 {0}（{1} {2}:{3}）'], // i18n-ignore
  [/^(.+) 可连接，识别为 (.+)（(.+)）$/, '{0} 可连接，识别为 {1}（{2}）'], // i18n-ignore
  [/^(.+) 可连接，识别为 (.+)$/, '{0} 可连接，识别为 {1}'], // i18n-ignore
  [/^(.+) 协议已识别为 (.+)，但认证失败$/, '{0} 协议已识别为 {1}，但认证失败'], // i18n-ignore
  [/^(.+) 未能识别数据库类型$/, '{0} 未能识别数据库类型'], // i18n-ignore
  [/^已创建连接 (.+)（(.+) (.+):(\d+)）$/, '已创建连接 {0}（{1} {2}:{3}）'], // i18n-ignore
  [/^已创建连接 (.+)（(.+) (.+):(\d+)）；未保存密码，请在连接编辑器中补充$/, '已创建连接 {0}（{1} {2}:{3}）；未保存密码，请在连接编辑器中补充'], // i18n-ignore
  [/^已创建连接 (.+)（(.+) (.+):(\d+)）；按用户要求跳过了连通性测试$/, '已创建连接 {0}（{1} {2}:{3}）；按用户要求跳过了连通性测试'], // i18n-ignore
  [/^连接已存在$/, '连接已存在'], // i18n-ignore
  // 预算超限的事由由 runtime 拼装（它才知道用了多少）。模板从 core 取，不在这里重抄一遍：
  // 否则改了 runtime 的措辞，界面这里的模式就悄悄匹配不上，英文界面会漏出整句中文。
  ...budgetSummaryPatterns(),
];

function localizeSummary(text?: string): string | undefined {
  if (!text) return text;
  if (!/[\u4e00-\u9fff]/.test(text)) return text;
  for (const [pattern, key] of SUMMARY_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return tr(key, match.slice(1));
  }
  return tr(text);
}

// 审批事由（approval.reason）由 runtime 拼成中文（「本次由 dev 策略要求确认」）。
// 界面按同一模板翻回当前语言；没匹配上就原样显示，不猜。
const REASON_TEMPLATES: Array<[RegExp, string]> = [
  [/^本次由(dev 策略要求确认)$/, '本次由{0}'], // i18n-ignore
  [/^本次由(dev 策略：DELETE\/TRUNCATE 需要确认)$/, '本次由{0}'], // i18n-ignore
  [/^本次由(staging 策略要求确认)$/, '本次由{0}'], // i18n-ignore
  [/^本次由(staging 策略：写操作需要确认)$/, '本次由{0}'], // i18n-ignore
  [/^本次由(prod 策略：破坏性操作强制确认)$/, '本次由{0}'], // i18n-ignore
  [/^本次由(prod 策略：写操作需要确认)$/, '本次由{0}'], // i18n-ignore
];

function localizeReason(text?: string): string | undefined {
  if (!text) return text;
  if (!/[\u4e00-\u9fff]/.test(text)) return text;
  for (const [pattern, key] of REASON_TEMPLATES) {
    const match = pattern.exec(text);
    if (match) return tr(key, match.slice(1));
  }
  return tr(text);
}

/** 从 SQL 里粗略取表名，仅用于状态文案，不参与任何执行逻辑。 */
function sqlTable(sql: string): string | undefined {
  const match = /\b(?:from|join|into|update|table)\s+[`"[\]]?([\w.$-]+)/i.exec(sql);
  if (!match) return undefined;
  return match[1].replace(/[`"[\]]/g, '').split('.').pop();
}

type ActivityTone = 'think' | 'tool' | 'answer' | 'wait';
interface ActivityState {
  icon: ReactNode;
  label: string;
  tone: ActivityTone;
}

function describeTool(tool: LiveTool): ActivityState {
  const args = (tool.args ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  const sql = text(args.sql);
  const table = text(args.table) ?? (sql ? sqlTable(sql) : undefined);
  const collection = text(args.collection);
  const mention = (label: string, icon: ReactNode = <Wrench size={11} />): ActivityState => ({ icon, label, tone: 'tool' });

  switch (tool.tool) {
    case 'run_sql': {
      const verb = sql?.trim().split(/\s+/)[0]?.toLowerCase();
      if (!verb) return mention(tr("正在准备 SQL"));
      if (['select', 'with', 'show', 'describe', 'desc', 'explain'].includes(verb)) {
        return mention(table ? tr("正在查询 {0} 的数据", [table]) : tr("正在执行查询"), <Search size={11} />);
      }
      if (['insert', 'update', 'delete', 'merge', 'replace'].includes(verb)) {
        return mention(table ? tr("正在更新 {0} 的数据", [table]) : tr("正在写入数据"));
      }
      if (['create', 'alter', 'drop', 'truncate', 'rename'].includes(verb)) {
        return mention(table ? tr("正在调整 {0} 的结构", [table]) : tr("正在调整数据库结构"));
      }
      return mention(tr("正在执行 SQL"), <Search size={11} />);
    }
    case 'run_mql':
      return mention(collection ? tr("正在查询集合 {0}", [collection]) : tr("正在执行 MongoDB 查询"), <Search size={11} />);
    case 'run_redis':
      return mention(tr("正在执行 Redis 命令"), <Search size={11} />);
    case 'inspect_schema':
      return mention(table ? tr("正在查看 {0} 的表结构", [table]) : tr("正在查看数据库结构"), <Database size={11} />);
    case 'search_objects':
      return mention(text(args.query) ? tr("正在搜索「{0}」", [text(args.query)]) : tr("正在搜索数据库对象"), <Search size={11} />);
    case 'sample_rows':
      return mention(table ? tr("正在抽取 {0} 的样例数据", [table]) : tr("正在抽样查看数据"), <Database size={11} />);
    case 'profile_column':
      return mention(table && text(args.column) ? tr("正在分析 {0}.{1} 的分布", [table, text(args.column)]) : tr("正在分析字段分布"), <Search size={11} />);
    case 'explain_sql':
      return mention(tr("正在解读执行计划"), <Search size={11} />);
    case 'render_chart':
      return {
        icon: <BarChart3 size={11} />,
        label: text(args.title) ? tr("正在绘制「{0}」图表", [text(args.title)]) : tr("正在绘制图表"),
        tone: 'tool',
      };
    case 'analyze_chart':
      return mention(tr("正在计算统计指标"), <BarChart3 size={11} />);
    case 'forecast_chart':
      return mention(tr("正在预测趋势走向"), <BarChart3 size={11} />);
    case 'audit_database':
      return mention(tr("正在巡检数据库健康度"), <ShieldAlert size={11} />);
    case 'check_data_quality':
      return mention(table ? tr("正在检查 {0} 的数据质量", [table]) : tr("正在检查数据质量"), <ShieldAlert size={11} />);
    case 'backup_database':
      return mention(tr("正在备份数据库"));
    case 'export_result':
      return mention(tr("正在导出查询结果"), <Download size={11} />);
    case 'import_csv':
      return mention(table ? tr("正在导入 {0} 的数据", [table]) : tr("正在导入数据"));
    case 'transfer_data':
      return mention(tr("正在迁移数据"));
    case 'memory_search':
      return mention(tr("正在检索相关记忆"), <Brain size={11} />);
    case 'fetch_result':
      return mention(text(args.callId) ? tr("正在取回 {0} 的完整结果", [text(args.callId)]) : tr("正在取回完整结果"), <Brain size={11} />);
    case 'memory_write':
      return mention(tr("正在记录长期记忆"), <Brain size={11} />);
    case 'skill_run':
    case 'skill_worker_run':
      return mention(text(args.skill) ? tr("正在运行技能 {0}", [text(args.skill)]) : tr("正在运行技能"), <Zap size={11} />);
    case 'mcp_list_tools':
    case 'mcp_call':
      return mention(text(args.server) ? tr("正在调用 MCP · {0}", [text(args.server)]) : tr("正在调用 MCP 工具"), <Zap size={11} />);
    case 'update_plan':
      return mention(tr("正在调整执行计划"));
    case 'begin_transaction':
    case 'commit_transaction':
    case 'rollback_transaction':
      return mention(tr("正在处理事务"));
    case 'generate_data':
      return mention(tr("正在生成测试数据"));
    case 'schema_diff':
      return mention(tr("正在对比数据库结构"));
    case 'recon_data':
      return mention(tr("正在核对数据一致性"));
    case 'list_connections':
      return mention(tr("正在读取连接信息"));
    case 'get_query_history':
      return mention(tr("正在查看查询历史"));
    case 'create_table':
      return mention(tr("正在创建数据表"));
    case 'alter_table':
      return mention(table ? tr("正在修改 {0} 的表结构", [table]) : tr("正在修改表结构"));
    case 'drop_object':
      return mention(tr("正在删除数据库对象"));
    case 'manage_index':
      return mention(table ? tr("正在调整 {0} 的索引", [table]) : tr("正在调整索引"));
    case 'vector_search':
      return mention(tr("正在执行向量检索"));
    case 'search_index':
      return mention(tr("正在检索索引"));
    case 'upsert_document':
    case 'delete_documents':
    case 'import_documents':
      return mention(tr("正在写入文档数据"));
    default:
      return mention(tr("正在执行 {0}", [toolLabel(tool.tool)]));
  }
}

/** 当前这一秒 AI 正在做什么：运行中工具优先，其次思考/写作阶段。 */
function agentActivity(live: LiveTurn): ActivityState {
  if (live.status === 'done') {
    return { icon: <Check size={11} />, label: tr("已完成，正在整理结果"), tone: 'answer' };
  }
  if (live.status === 'awaiting') {
    const waiting = live.tools.find((tool) => tool.status === 'awaiting');
    return { icon: <ShieldAlert size={11} />, label: tr("等待你确认「{0}」操作", [toolLabel(waiting?.tool)]), tone: 'wait' };
  }
  const running = [...live.tools].reverse().find((tool) => tool.status === 'running');
  if (running) return describeTool(running);
  // 看的是「当前这一步」还没交付的 stream，不是整回合累计的 text/thinking：
  // 那两个只会越加越长，第二步开始思考时状态条还挂着「正在撰写回答」。
  if (live.stream) {
    return {
      icon: <Sparkles size={11} />,
      label: live.tools.length ? tr("正在梳理查询结果，撰写回答") : tr("正在组织语言，撰写回答"),
      tone: 'answer',
    };
  }
  if (live.streamThinking) {
    return {
      icon: <Brain size={11} />,
      label: live.tools.length ? tr("正在阅读执行结果，思考下一步") : tr("正在理解你的问题，梳理思路"),
      tone: 'think',
    };
  }
  if (live.plan.length) return { icon: <ListChecks size={11} />, label: tr("正在拆解任务，规划步骤"), tone: 'think' };
  if (live.tools.length) return { icon: <Sparkles size={11} />, label: tr("正在核对执行结果，准备下一步"), tone: 'think' };
  return { icon: <Brain size={11} />, label: tr("正在理解你的问题"), tone: 'think' };
}

/**
 * 运行中但很久没事件时的一句说明。
 *
 * 「莫名其妙停了」有一半其实是「还在等，只是界面什么都不说」：一次全表扫描、
 * 一条几百万行的导出，中间几分钟可以一个事件都不发，用户只能盯着转圈的图标猜。
 * 这里只报告**已经等了多久**，绝不替用户判定失败——健康长回合被界面提前喊成出错，
 * 比安静更糟（原来会自己好的回合被人为掐掉）。满 3 分钟才补一句可以中止。
 */
function quietTurnNotice(live: LiveTurn, now: number): string | null {
  if (live.status !== 'streaming' && live.status !== 'awaiting') return null;
  // 没有 lastEventAt 就什么都别说。退回 startedAt 会把「一直在出事件、只是这回合很长」
  // 报成「已经很久没动静」——那正是这次要修掉的那类谎话。
  if (!live.lastEventAt) return null;
  const quiet = Math.floor((now - live.lastEventAt) / 1000);
  if (quiet < 30) return null;
  const running = [...live.tools].reverse().find((tool) => tool.status === 'running');
  const base = running
    ? tr("「{0}」已经执行 {1}s 没有新进展", [toolLabel(running.tool), String(quiet)])
    : tr("模型已经 {0}s 没有新输出，仍在等待回应", [String(quiet)]);
  return quiet >= 180
    ? `${base}。${tr("大表查询确实可能要几分钟；不想再等可以点下方停止，已完成的部分不会丢。")}`
    : `${base}。`;
}

/**
 * 计划固定在输入框上方的状态条里：回答正文会不断把计划卡顶出视野，
 * 这里始终显示当前步骤，点开再看完整清单。
 */
function LiveActivity({ live }: { live: LiveTurn }) {
  const activity = agentActivity(live);
  const [now, setNow] = useState(() => Date.now());
  const [planOpen, setPlanOpen] = useState(false);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live.startedAt]);
  const seconds = Math.max(0, Math.floor((now - live.startedAt) / 1000));
  const plan = live.plan;
  const done = plan.filter((item) => item.status === 'done').length;
  const current = plan.find((item) => item.status === 'doing');
  const planLabel = current?.text ?? (plan.length && done === plan.length ? tr("计划已完成") : tr("正在准备下一步"));
  const label = plan.length ? planLabel : activity.label;
  const quiet = quietTurnNotice(live, now);
  return (
    <div
      className={`agent-activity tone-${activity.tone}${plan.length ? ' has-plan' : ''}`}
      data-testid="agent-activity"
      data-quiet={quiet ? 'true' : undefined}
      role="status"
      aria-live="polite"
    >
      <span className="activity-orb" aria-hidden="true">{activity.icon}</span>
      <div className="activity-main">
        <div className="activity-plan-line">
          {plan.length ? <span className="activity-plan-count">{done}/{plan.length}</span> : null}
          <span className="activity-label" key={label}>{label}</span>
          <span className="activity-dots" aria-hidden="true"><i /><i /><i /></span>
        </div>
        {plan.length ? <div className="activity-sub" key={activity.label}>{activity.label}</div> : null}
        {quiet ? (
          <div className="activity-sub activity-quiet" data-testid="agent-quiet-notice">
            {quiet}
          </div>
        ) : null}
      </div>
      {seconds >= 1 ? <span className="activity-elapsed">{seconds}s</span> : null}
      {plan.length ? (
        <button
          type="button"
          className="activity-plan-toggle"
          aria-expanded={planOpen}
          aria-label={planOpen ? tr("收起计划步骤") : tr("展开计划步骤")}
          title={planOpen ? tr("收起计划步骤") : tr("展开计划步骤")}
          onClick={() => setPlanOpen((open) => !open)}
          data-testid="agent-plan-toggle"
        >
          <ChevronDown size={11} />
        </button>
      ) : null}
      {plan.length && planOpen ? (
        <div className="activity-plan-pop" data-testid="agent-plan-pop">
          {plan.map((item) => (
            <div key={item.id} className={`plan-item ${item.status}`}>
              <span className="plan-icon">{item.status === 'done' ? '✓' : ''}</span>
              <span>{item.text}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

interface ComposerStatsInput {
  live?: LiveTurn;
  session?: { turns: number; steps: number; tokensIn: number; tokensOut: number; cacheHitTokens: number; cacheMissTokens: number; contextTokens: number };
  contextWindow?: number;
  /** 当前模型的单价档案；没填单价时整格成本读数都不出现。 */
  pricing?: ModelPricing;
  /** 设置里的成本显示开关；关闭后即使有单价也不算。 */
  showCost?: boolean;
  /** 单会话 token 预算（输入+输出）；0/未填表示不限。 */
  sessionTokenBudget?: number;
  /** 单回合 token 预算（输入+输出）；0/未填表示不限。 */
  turnTokenBudget?: number;
  /**
   * 上一个已结束回合定格的用量。回合收尾会把 live 清掉，「本回合」的读数若只挂
   * 在 live 上，单次调用的回合里那格数字只存在一帧，等于没有这个功能。
   */
  lastTurnUsage?: { tokensIn: number; tokensOut: number; cacheHitTokens?: number };
  /**
   * 最近一次压缩的账（docs/32 C9）。圆环只说「占了 80%」是不够的：同一格占用，
   * 可能是条数窗口先截断（调阈值没用，得换窗口档案），也可能是预算截断（阈值会改变它）。
   */
  lastCompaction?: AgentCompactionStat;
  /** 右侧风险提示文案；由调用方按当前语言传入。 */
  disclaimer: string;
}

/** 缓存命中低于这个比例才提示，免得每回合都念一句「你可以复用上下文」。 */
const LOW_CACHE_HIT_RATIO = 0.3;
/** 命中量太小不提示：刚开场的回合本来就没有可复用的前缀。 */
const LOW_CACHE_HINT_MIN_TOKENS = 4000;

/** 选型标签文案：按渲染时取词，切换语言后不必重开面板。 */
function modelTraitLabel(trait: ModelTrait): string {
  if (trait === 'long_context') return tr("适合长上下文");
  if (trait === 'fast_qa') return tr("适合快速问答");
  return tr("适合代码");
}

/**
 * 预算暂停弹窗的读数。runtime 用 BUDGET_APPROVAL_TOOL 走审批通道（复用超时、审计、跨设备推送），
 * args 里带的是 scope/used/budget 三个数，不是工具入参——照工具那样 dump JSON 只会让人先去猜字段。
 */
function BudgetBlock({ args }: { args: Record<string, unknown> }) {
  const used = Number(args.usedTokens ?? 0);
  const budget = Number(args.budgetTokens ?? 0);
  const ratio = budget > 0 ? Math.min(1, used / budget) : 0;
  return (
    <div className="budget-block" data-testid="approval-budget">
      <div className="budget-meter">
        <span className="budget-fill" style={{ width: `${Math.round(ratio * 100)}%` }} />
      </div>
      <div className="budget-line">
        <span>{tr("已用 {0} / 预算 {1} token", [formatTokensCompact(used), formatTokensCompact(budget)])}</span>
        <span className="muted">
          {args.budgetScope === 'session' ? tr("会话预算") : tr("本回合预算")}
        </span>
      </div>
      <p className="hint" style={{ marginTop: 6 }}>
        {tr("预算只统计 token 数量，不读取你的问题与查询结果。选「继续本回合」后，同一档预算在本回合内不再重复询问。")}
      </p>
    </div>
  );
}

/**
 * 输入卡下方那行：左边是运行状态（轮次/步数/tok·s⁻¹ · 累计 token/缓存命中 · 上下文占比），
 * 右边固定挂一句风险提示。缺数据的格子直接不渲染——服务商不返回缓存统计时，
 * 宁可不显示也不报一个假的 0%。
 *
 * 这里只放「AI 可能出错，请核对」这类自保提示，不做任何「可审计/有保障」的承诺：
 * 保证类措辞等于替产品背书，出事时反而成为把柄；权限档位已经由左侧胶囊直接标明，
 * 不需要再用文字重复一遍。
 */
function ComposerStats({ live, session, contextWindow, pricing, showCost, sessionTokenBudget, turnTokenBudget, lastTurnUsage, lastCompaction, disclaimer }: ComposerStatsInput) {
  const running = live?.status === 'streaming' || live?.status === 'awaiting';
  // 运行中显示「会话累计 + 本轮」，结束后会话已刷新，直接用会话值，避免重复相加
  const turns = (session?.turns ?? 0) + (running ? 1 : 0);
  const steps = (session?.steps ?? 0) + (live?.steps ?? 0);
  const tokensIn = (session?.tokensIn ?? 0) + (running ? (live?.tokensIn ?? 0) : 0);
  const tokensOut = (session?.tokensOut ?? 0) + (running ? (live?.tokensOut ?? 0) : 0);
  const total = tokensIn + tokensOut;
  const cacheHit = (session?.cacheHitTokens ?? 0) + (running ? (live?.cacheHitTokens ?? 0) : 0);
  const cacheMiss = (session?.cacheMissTokens ?? 0) + (running ? (live?.cacheMissTokens ?? 0) : 0);
  const cacheTotal = cacheHit + cacheMiss;
  // 一次调用都没成功时（比如上游没连上、回合中止），token/上下文都是 0：
  // 这时候整格不显示，避免出现「0 步 0 tok」这种看着像数据坏了的读数。
  const hasUsage = total > 0;

  // 结束的回合用定格值，运行中的回合用已计时的模型耗时
  const durationMs = live ? live.modelDurationMs : 0;
  const rate = durationMs > 0 && live ? (live.tokensOut / durationMs) * 1000 : 0;
  // 上下文占用：运行中用最近一次调用的输入，结束后回落到会话里持久化的值
  const contextTokens = live?.contextTokens || (session?.contextTokens ?? 0);
  const contextRatio = contextWindow && contextWindow > 0 && contextTokens > 0 ? Math.min(1, contextTokens / contextWindow) : 0;
  // 没有真实占用时不显示这一格——一个空的 0% 只会误导人
  const showContext = Boolean(contextWindow && contextWindow > 0 && contextTokens > 0);
  // 圆环的悬浮提示：压过就顺带说清这次腾出多少、是条数还是预算先起效（C9）。
  const contextTitle = `${tr("上下文占用 {0} / {1} tokens", [contextTokens.toLocaleString(), (contextWindow ?? 0).toLocaleString()])}${lastCompaction ? `\n${compactionDetail(lastCompaction)}` : ''}`;
  const hasStats = Boolean(turns || steps || total);
  // 成本按「会话累计」算：单价是每百万 token 的比率，累计与单次口径一致，
  // 而用户关心的本来就是「这个会话花掉多少」。没单价 → undefined → 整格不渲染。
  const cost = showCost === false ? undefined : estimateTokenCost({ tokensIn, tokensOut, cacheHitTokens: cacheHit }, pricing);
  const costText = formatTokenCost(cost);
  // 本回合那一栏只在回合真的有量时出现：session 是「累计」，回合成本得用回合自己的量算。
  // 运行中取 live，收尾后取定格值——turn_usage 就是 live 的最终值，所以交接时读数不跳变；
  // 新回合一开始 live 又是 0，这一格自动消失，不会把上一回合的数字挂在新回合上。
  const turnUsage = running ? live : lastTurnUsage;
  const turnTotal = (turnUsage?.tokensIn ?? 0) + (turnUsage?.tokensOut ?? 0);
  const turnCost = showCost === false ? undefined : estimateTokenCost({ tokensIn: turnUsage?.tokensIn ?? 0, tokensOut: turnUsage?.tokensOut ?? 0, cacheHitTokens: turnUsage?.cacheHitTokens ?? 0 }, pricing);
  const turnCostText = turnTotal > 0 ? formatTokenCost(turnCost) : '';
  const budgetRatio = (sessionTokenBudget ?? 0) > 0 && total > 0 ? total / (sessionTokenBudget ?? 1) : 0;
  const showBudget = budgetRatio > 0;
  const turnBudgetRatio = (turnTokenBudget ?? 0) > 0 && turnTotal > 0 ? turnTotal / (turnTokenBudget ?? 1) : 0;
  const cacheRatio = cacheTotal > 0 ? cacheHit / cacheTotal : 0;
  const lowCacheHint = cacheTotal >= LOW_CACHE_HINT_MIN_TOKENS && cacheRatio < LOW_CACHE_HIT_RATIO;

  return (
    <div className="composer-stats" data-testid="composer-stats">
      {hasStats ? (
        <span className="stat-groups">
          <span className="stat-group" title={tr("会话累计对话轮次 · 累计模型步数")}>
            <Clock size={10} />
            <span className="stat">{turns}{tr(" 轮")}</span>
            {steps > 0 ? <span className="stat">{steps}{tr(" 步")}</span> : null}
            {rate > 0 ? <span className="stat">{rate >= 100 ? Math.round(rate) : rate.toFixed(1)} tok/s</span> : null}
          </span>
          {hasUsage ? (
            <>
              <span className="stat-sep" aria-hidden="true" />
              <span className="stat-group" title={tr("会话累计用量：输入 {0} · 输出 {1}", [tokensIn.toLocaleString(), tokensOut.toLocaleString()])}>
                <Database size={10} />
                <span className="stat">{formatTokensCompact(total)} tok</span>
                {cacheTotal > 0 ? (
                  <span
                    className="stat"
                    data-testid="composer-cache"
                    title={
                      cost?.cacheAtFullPrice
                        ? tr("命中 {0} · 未命中 {1}（{2} 输入）；未配置缓存读单价，成本按输入单价估算，实际更低。", [
                            cacheHit.toLocaleString(),
                            cacheMiss.toLocaleString(),
                            cacheTotal.toLocaleString(),
                          ])
                        : tr("命中 {0} · 未命中 {1}（{2} 输入）", [cacheHit.toLocaleString(), cacheMiss.toLocaleString(), cacheTotal.toLocaleString()])
                    }
                  >
                    {tr(" 缓存命中 ")}{((cacheHit / cacheTotal) * 100).toFixed(1)}%
                  </span>
                ) : null}
                {turnCostText ? (
                  <span className="stat stat-cost" data-testid="composer-turn-cost" title={tr("本回合预计成本：按模型档案里的单价估算，实际账单以服务商为准。")}>
                    {tr("本回合")} ≈{turnCostText}
                  </span>
                ) : null}
                {costText ? (
                  <span className="stat stat-cost" data-testid="composer-cost" title={tr("按模型档案里的单价估算的会话累计成本；实际账单以服务商为准。")}>
                    {tr("本会话")} ≈{costText}
                  </span>
                ) : null}
                {lowCacheHint ? (
                  <span
                    className="stat stat-hint"
                    data-testid="composer-cache-hint"
                    title={tr("命中率偏低：把稳定的口径、术语与常用 SQL 存成记忆或术语，前缀就能复用。")}
                  >
                    {tr("可复用上下文")}
                  </span>
                ) : null}
              </span>
            </>
          ) : null}
          {showBudget ? (
            <>
              <span className="stat-sep" aria-hidden="true" />
              <span
                className={`stat-group stat-budget ${budgetRatio >= 1 ? 'over' : ''}`}
                data-testid="composer-budget"
                title={tr("会话 token 预算：已用 {0} / 预算 {1}；超出后 Agent 会在下一个回合开始前暂停询问。", [
                  formatTokensCompact(total),
                  formatTokensCompact(sessionTokenBudget ?? 0),
                ])}
              >
                <Gauge size={10} />
                <span className="stat">
                  {tr("本会话")} {formatTokensCompact(total)}/{formatTokensCompact(sessionTokenBudget ?? 0)}
                </span>
              </span>
            </>
          ) : null}
          {turnBudgetRatio > 0 ? (
            <span
              className={`stat-group stat-budget ${turnBudgetRatio >= 1 ? 'over' : ''}`}
              data-testid="composer-turn-budget"
              title={tr("本回合 token 预算：已用 {0} / 预算 {1}；超出后 Agent 会在执行工具前暂停询问。", [
                formatTokensCompact(turnTotal),
                formatTokensCompact(turnTokenBudget ?? 0),
              ])}
            >
              <Gauge size={10} />
              <span className="stat">
                {tr("本回合")} {formatTokensCompact(turnTotal)}/{formatTokensCompact(turnTokenBudget ?? 0)}
              </span>
            </span>
          ) : null}
          {showContext && contextWindow ? (
            <>
              <span className="stat-sep" aria-hidden="true" />
              <span className="stat-group" title={contextTitle}>
                <span className="stat-ring" aria-hidden="true">
                  <svg viewBox="0 0 16 16" width="11" height="11">
                    <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.22" strokeWidth="2" />
                    <circle
                      cx="8"
                      cy="8"
                      r="6"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeDasharray={`${contextRatio * 37.7} 37.7`}
                      transform="rotate(-90 8 8)"
                    />
                  </svg>
                </span>
                <span className="stat">{(contextRatio * 100).toFixed(0)}%</span>
              </span>
            </>
          ) : null}
        </span>
      ) : null}
      <span className={`stat-note ${running ? 'active' : ''}`} data-testid="composer-disclaimer">
        <ShieldAlert size={9} />
        <span>{disclaimer}</span>
      </span>
    </div>
  );
}

function MiniTable({ data, max = 8 }: { data: { columns?: Array<{ name: string } | string>; rows?: unknown[][] }; max?: number }) {
  if (!data?.columns || !Array.isArray(data.rows)) return null;
  const names = data.columns.map((c) => (typeof c === 'string' ? c : c.name));
  const rows = data.rows.slice(0, max);
  return (
    <div style={{ overflowX: 'auto' }}>
      <table className="tool-table">
        <thead>
          <tr>{names.map((n) => <th key={n}>{n}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {row.map((v, j) => (
                <td key={j} title={formatCell(v).text}>{formatCell(v).text}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {data.rows.length > max ? <div className="muted" style={{ fontSize: 10, marginTop: 3 }}>{tr("… 共 ")}{data.rows.length}{tr(" 行")}</div> : null}
    </div>
  );
}

function ResultView({ result, onOpenEditor, chartHeight }: { result: ToolResult; onOpenEditor?: (sql: string) => void; chartHeight?: number }) {
  const data = result.data as Record<string, any> | undefined;
  const sql = typeof data?.sql === 'string' ? data.sql : undefined;
  const chart = data?.chart as ChartSpec | undefined;
  const connectionId = useApp((s) => s.activeConnectionId);
  const database = useApp((s) => s.agentDatabase);
  const notify = useApp((s) => s.notify);
  const detail = data?.columns && Array.isArray(data?.rows) ? data : undefined;
  const chartSql = typeof data?.chartSql === 'string' ? data.chartSql : chart?.sql;
  // render_chart / forecast_chart 的返回值里本来就同时带 chart 与明细，早期用 !chart 把明细挡掉了
  const [tab, setTab] = useState<'chart' | 'rows' | 'sql'>('chart');
  const tabs: Array<'chart' | 'rows' | 'sql'> = [];
  if (chart) {
    tabs.push('chart');
    if (detail) tabs.push('rows');
    if (chartSql) tabs.push('sql');
  }
  const active = tabs.includes(tab) ? tab : 'chart';
  const exportCsv = async () => {
    if (!connectionId || !chartSql) return;
    try {
      const res = await api.exportData({ connectionId, sql: chartSql, format: 'csv' });
      await deliverExport(res.file, tr("已导出 CSV"));
    } catch (err) {
      notify('error', tr("导出失败"), (err as Error)?.message ?? String(err));
    }
  };
  return (
    <div>
      {/* 带图表时摘要行由图表块自己的头部渲染，这里不重复 */}
      {!chart ? (
        <div className="tool-result-line">
          <span className={result.ok ? 'ok' : 'err'}>{result.ok ? '✓' : '✗'}</span>
          <span>{result.summary}</span>
          <span className="muted">· {formatDuration(result.meta.durationMs)}</span>
        </div>
      ) : null}
      {result.error ? (
        <div style={{ color: 'var(--danger)', marginTop: 6 }}>
          {result.error.message}
          {result.error.hint ? <div className="muted" style={{ marginTop: 3 }}>{result.error.hint}</div> : null}
        </div>
      ) : null}
      {sql ? (
        <div className="sql-block" style={{ marginTop: 7 }}>
          {sql}
          <span style={{ position: 'absolute', top: 4, right: 4 }}>
            <CopyButton text={sql} />
          </span>
        </div>
      ) : null}
      {sql && onOpenEditor ? (
        <button className="btn ghost small" style={{ marginTop: 4, paddingLeft: 0 }} onClick={() => onOpenEditor(sql)}>
          <ArrowUpRight size={11} /> {tr(" 打开到编辑器 ")}</button>
      ) : null}
      {chart ? (
        <div style={{ marginTop: 8 }}>
          {tabs.length > 1 ? (
            <div className="chart-result-tabs" data-testid="chart-tabs">
              {tabs.map((id) => (
                <button
                  key={id}
                  type="button"
                  className={`chart-result-tab${active === id ? ' active' : ''}`}
                  data-testid={`chart-tab-${id}`}
                  onClick={() => setTab(id)}
                >
                  {id === 'chart' ? tr("图表") : id === 'rows' ? tr("明细 {0}", [detail?.rows.length ?? 0]) : 'SQL'}
                </button>
              ))}
            </div>
          ) : null}
          {active === 'chart' ? (
            <ChartView
              chart={chart}
              onOpenEditor={onOpenEditor}
              height={chartHeight}
              enforceSuitability
              onExportCsv={chartSql && connectionId ? () => void exportCsv() : undefined}
              insightSource={chartSql && connectionId ? { connectionId, database: database || undefined, sql: chartSql, x: chart.xLabel, y: chart.yLabel } : undefined}
            />
          ) : null}
          {active === 'rows' && detail ? <MiniTable data={detail} max={50} /> : null}
          {active === 'sql' && chartSql ? (
            <div className="sql-block">
              {chartSql}
              <span style={{ position: 'absolute', top: 4, right: 4 }}><CopyButton text={chartSql} /></span>
            </div>
          ) : null}
        </div>
      ) : null}
      {!chart && data?.ddl ? <div className="sql-block" style={{ marginTop: 7 }}>{data.ddl}</div> : null}
      {!chart && detail ? (
        <div style={{ marginTop: 7 }}>
          <MiniTable data={detail} />
        </div>
      ) : null}
      {!chart && !data?.columns && data?.tables ? (
        <div style={{ marginTop: 6 }}>
          {(data.tables as Array<{ name: string; columns?: unknown[] }>).slice(0, 30).map((tbl) => (
            <div key={tbl.name} className="mono" style={{ fontSize: 10.5 }}>
              {tbl.name} {tbl.columns?.length ? <span className="muted">· {tbl.columns.length} cols</span> : null}
            </div>
          ))}
          {(data.tables as unknown[]).length > 30 ? <div className="muted">…</div> : null}
        </div>
      ) : null}
      {data?.memories ? (
        <div style={{ marginTop: 6 }}>
          {(data.memories as Array<{ title: string; content: string; kind: string }>).slice(0, 6).map((m, i) => (
            <div key={i} style={{ fontSize: 10.5, marginTop: 3 }}>
              <span style={{ color: 'var(--agent)' }}>[{m.kind}]</span> {m.title} — <span className="muted">{m.content}</span>
            </div>
          ))}
        </div>
      ) : null}
      {data?.path ? <div className="mono" style={{ marginTop: 6, fontSize: 10.5, overflowWrap: 'anywhere' }}>{data.path}</div> : null}
      {data?.backupPath ? <div className="mono" style={{ marginTop: 6, fontSize: 10.5, overflowWrap: 'anywhere' }}>backup: {data.backupPath}</div> : null}
      {Array.isArray(data?.findings) && data.findings.length ? (
        <div className="findings">
          {data.findings.slice(0, 8).map((finding: any, index: number) => (
            <div key={index} className="finding">
              <div className="finding-head">
                <span className={`badge ${finding.severity === 'high' ? 'destructive' : finding.severity === 'medium' ? 'write' : finding.severity === 'low' ? 'ddl' : 'read'}`}>
                  {String(finding.severity).toUpperCase()}
                </span>
                <strong>{finding.title}</strong>
                {finding.table ? <span className="mono muted">{finding.table}</span> : null}
              </div>
              <div className="finding-detail">{finding.detail}</div>
              {finding.suggestedSql ? (
                <div className="sql-block finding-sql">
                  {finding.suggestedSql}
                  <span style={{ position: 'absolute', top: 4, right: 4 }}><CopyButton text={finding.suggestedSql} /></span>
                </div>
              ) : null}
              {finding.suggestedSql && onOpenEditor ? (
                <button className="btn ghost small" onClick={() => onOpenEditor(finding.suggestedSql)}>
                  <ArrowUpRight size={11} /> {tr(" 打开到编辑器 ")}</button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      {!chart && Array.isArray(data?.columnStats) ? (
        <table className="tool-table stats-table">
          <thead>
            <tr><th>{tr("列")}</th><th>NULL</th><th>{tr("空串")}</th><th>{tr("不同值")}</th></tr>
          </thead>
          <tbody>
            {data.columnStats.slice(0, 12).map((stat: any) => (
              <tr key={stat.name}>
                <td>{stat.name}</td>
                <td>{stat.nulls} · {(Number(stat.nullRatio) * 100).toFixed(1)}%</td>
                <td>{stat.blanks ?? 0}</td>
                <td>{stat.distinct}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {data && !data.columns && !data.tables && !data.memories && !data.path && !data.ddl && !sql && !chart && !data.findings && !data.columnStats ? (
        <pre style={{ marginTop: 6, maxHeight: 160, overflow: 'auto' }}>{JSON.stringify(data, null, 2).slice(0, 2400)}</pre>
      ) : null}
    </div>
  );
}

function ToolCard({
  tool,
  args,
  risk,
  status,
  result,
  summary,
  live,
  onOpenEditor,
}: {
  tool: string;
  args: unknown;
  risk?: Risk;
  status: LiveTool['status'];
  result?: ToolResult;
  summary?: string;
  live?: boolean;
  onOpenEditor?: (sql: string) => void;
}) {
  const artifact = result?.data as Record<string, any> | undefined;
  const hasArtifact = Boolean(Array.isArray(artifact?.findings) && artifact.findings.length);
  const setSettingsOpen = useApp((s) => s.setSettingsOpen);
  const setMcpPathHint = useApp((s) => s.setMcpPathHint);
  const sendAgent = useApp((s) => s.sendAgent);
  const prefillAgent = useApp((s) => s.prefillAgent);
  const busy = useApp((s) => s.agentStarting || s.agentSessionSwitching || s.agentStopUnconfirmed || s.live?.status === 'streaming' || s.live?.status === 'awaiting');
  const needsMcpRoot = result?.error?.code === 'MCP_FS_NO_ROOTS' || result?.error?.code === 'MCP_PATH_DENIED';
  const mcpArgs = args && typeof args === 'object' ? ((args as Record<string, unknown>).arguments as Record<string, unknown> | undefined) : undefined;
  const requestedPath = typeof mcpArgs?.path === 'string' ? mcpArgs.path : undefined;
  const suggestedRoot = requestedPath ? requestedPath.replace(/[\\/][^\\/]*$/, '') || requestedPath : undefined;
  const [open, setOpen] = useState(status === 'error' || status === 'awaiting' || hasArtifact);
  useEffect(() => {
    if (hasArtifact) setOpen(true);
  }, [hasArtifact]);
  const sqlArg = args && typeof args === 'object' ? (args as Record<string, unknown>).sql : undefined;
  // C5：runtime 在可疑工具结果的 meta 上留了注入标记，随事件/落盘一起到达，回放同样可见。
  const injectionLabels = result?.meta?.injection?.labels;
  return (
    <div className={`tool-card status-${status}`} data-testid="tool-card">
      <div className="tool-head" onClick={() => setOpen((v) => !v)}>
        {statusIcon(status)}
        <span className="tool-name">{tool}</span>
        <span className="tool-summary">{localizeSummary(summary) ?? (typeof sqlArg === 'string' ? sqlArg.replace(/\s+/g, ' ').slice(0, 70) : '')}</span>
        {injectionLabels?.length ? (
          <span className="badge write" data-testid="tool-card-injection" title={tr("内容疑似包含提示注入指令，本回合后续写操作已改为逐次确认。")}>
            <ShieldAlert size={10} /> {tr("疑似注入")}
          </span>
        ) : null}
        <RiskBadge risk={risk} />
        {result ? <span className="muted" style={{ fontSize: 10 }}>{formatDuration(result.meta.durationMs)}</span> : null}
        {status === 'awaiting' ? <span className="badge write">{tr("等待授权")}</span> : null}
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </div>
      {open ? (
        <div className="tool-body">
          <div className="tool-section-label">{tr("参数")}</div>
          {typeof sqlArg === 'string' ? <pre>{String(sqlArg)}</pre> : <pre>{JSON.stringify(args, null, 2).slice(0, 4000)}</pre>}
          {result ? (
            <>
              <div className="tool-section-label">{tr("结果")}</div>
              <ResultView result={result} onOpenEditor={onOpenEditor} />
              {result.error ? (
                <div className="tool-failure-actions" data-testid="tool-failure-actions">
                  <div className="tool-failure-guide">{toolFailureGuidance(result.error)}</div>
                  {!busy ? (
                    <div className="tool-failure-buttons">
                      <button
                        type="button"
                        className="btn ghost small"
                        data-testid="tool-retry"
                        onClick={() => void sendAgent(buildToolRetryMessage(tool), undefined)}
                      >
                        <RefreshCw size={11} /> {tr(" 重跑 ")}
                      </button>
                      <button
                        type="button"
                        className="btn ghost small"
                        data-testid="tool-edit-rerun"
                        onClick={() => prefillAgent(buildToolEditRerunMessage(tool, args))}
                      >
                        <Pencil size={11} /> {tr(" 改参数重跑 ")}
                      </button>
                      <button
                        type="button"
                        className="btn ghost small"
                        data-testid="tool-skip"
                        onClick={() => void sendAgent(buildToolSkipMessage(tool), undefined)}
                      >
                        <CircleSlash size={11} /> {tr(" 跳过此步 ")}
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}
              {needsMcpRoot ? (
                <button
                  className="btn ghost small"
                  style={{ marginTop: 6, paddingLeft: 0 }}
                  onClick={() => {
                    setMcpPathHint(suggestedRoot);
                    setSettingsOpen(true, 'mcp');
                  }}
                >
                  <Plug size={11} /> {tr(" 配置允许目录 ")}</button>
              ) : null}
            </>
          ) : (
            <div className="tool-section-label">{live ? tr("执行中…") : tr("无结果")}</div>
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 回合结束后的一句实话 + 续跑入口。
 *
 * 这里存在的原因：`status === 'done'` 会把三件事说成一件——模型真说完了、回复被
 * 输出上限拦腰截断、工具步数跑到上限。后两种是「事没做完」，但过去界面一律显示
 * 「已完成」，用户只能看到计划还剩两项没打勾、也不知道为什么停。现在按 stop 分别说清，
 * 并给一个一键续跑（服务端同时留了续跑检查点，续跑不用从头再来）。
 */
function TurnStopNotice({ live, onContinue }: { live: LiveTurn; onContinue: () => void }) {
  const unfinished = live.status === 'aborted' ? live.abortCause === 'stalled' || live.abortCause === 'deadline' : isUnfinishedStop(live.stop);
  // 有 live.error 时不再另写一句：runtime 发的那条已经把原因和改法说清了，
  // 这里再补一行只是同一件事说两遍。
  const notice = live.error
    ? null
    : live.status === 'aborted' && live.abortCause === 'stalled'
      ? tr("模型连接无响应，本回合已停止。已完成的步骤都算数。")
      : live.status === 'aborted' && live.abortCause === 'deadline'
        ? tr("本回合到达时间预算被中止。已完成的步骤都算数，未开始的写入不会自动恢复。")
        : live.status === 'aborted' && isBudgetStopReason(live.abortReason)
          // 预算停止走的是审批通道：弹窗一关，界面就只剩「已中止」。
          // 这一句把「是你叫的停，不是模型断了」留在记录里，也免得用户以为是断线。
          ? localizeSummary(live.abortReason)
          : live.stop === 'max_steps'
        ? tr("已达到本次工具步数上限，剩下的步骤还没做。")
        : live.stop === 'empty_response' && !live.text.trim() && !live.tools.length
          ? tr("模型这一轮没有返回任何内容。")
          : null;
  if (!notice && !unfinished) return null;
  return (
    <div className="turn-notice" data-testid="turn-stop-notice" data-stop={live.stop ?? live.abortCause}>
      {notice ? <span className="turn-notice-text">{notice}</span> : null}
      {unfinished ? (
        <button className="btn small" onClick={onContinue} data-testid="turn-continue">
          {tr("继续")}
        </button>
      ) : null}
    </div>
  );
}

/**
 * 会话级「继续」入口：上一回合没做完、而且本地已经没有 live 在场时的唯一出路。
 *
 * 为什么不能只靠 TurnStopNotice：那个组件挂在 live 上，而 sendAgent 的 finally 会用
 * 服务端历史把 live 换掉——回合正常结束那一刻，提示就跟着一起消失了。而最需要它的
 * 两种情况恰好根本没有 live：关页面走掉的人回来时本地什么都没留下，重开会话只看得见
 * 持久化的消息。原因也不必在这里重复一遍：服务端那条续跑检查点已经作为一条正常消息
 * 渲染在上面，写明白了断在哪、还剩什么、下一步做什么。这里只补一个入口。
 */
function SessionResumeNotice({ onContinue }: { onContinue: () => void }) {
  return (
    <div className="turn-notice" data-testid="session-resume-notice">
      <span className="turn-notice-text">{tr("上一件事还没做完。")}</span>
      <button className="btn small" onClick={onContinue} data-testid="turn-continue">
        {tr("继续")}
      </button>
    </div>
  );
}

/**
 * 计划卡。`running` 决定未完成项要不要继续转圈：
 *
 * 未完成 ≠ 正在进行。回合早就结束了，计划里那项 `doing` 只是**没人结算它**——
 * 模型常常只在开头建一次计划、结束时也不再 update_plan。以前图标只看 status，
 * 于是任何一次停止（截断、跑满步数、报错、用户中止）之后，那颗点都会永远转下去，
 * 读起来像「还在跑」，而这正是「莫名其妙停了但界面说没停」的来源。
 * 现在只有回合真的在跑时才动画，停下来就是停下来。
 */
function PlanCard({ items, running = false }: { items: Array<{ id: string; text: string; status: string }>; running?: boolean }) {
  if (!items.length) return null;
  const done = items.filter((item) => item.status === 'done').length;
  return (
    <div className={`plan-card${running ? '' : ' settled'}`} data-testid="plan-card" data-running={running || undefined}>
      <div className="plan-title" data-testid="plan-progress">
        <Check size={11} /> {tr(" 计划 · ")}{done}/{items.length}
      </div>
      {items.map((item) => (
        <div key={item.id} className={`plan-item ${item.status}`}>
          <span className="plan-icon">{item.status === 'done' ? '✓' : ''}</span>
          <span>{item.text}</span>
        </div>
      ))}
    </div>
  );
}

function ToolEntryView({ call, onOpenEditor }: { call: TurnTool; onOpenEditor: (sql: string) => void }) {
  return (
    <ToolCard
      tool={call.tool}
      args={call.args}
      risk={call.risk}
      status={call.status}
      result={call.result}
      summary={call.summary}
      live={call.live}
      onOpenEditor={onOpenEditor}
    />
  );
}

/**
 * 按发生顺序渲染的一条时间线：这一步的思考、这一步说的话、它的工具卡，依次排开。
 *
 * 折叠的粒度是关键：**只折工具卡，正文与图表不折**。用户原话是「把执行步骤隐藏起来不主动展开，
 * 感觉偷偷摸摸就干完了」——被藏起来的应该是 SQL 和结果表格那类细节，而不是模型的解释。
 * 所以正文直接摊在流里，思考与工具各自是一个 can-fold 的块，位置仍在真实顺序上。
 *
 * 同一个 step 的条目再套一层 .turn-step：只靠相邻关系认「这句解释对应哪条 SQL」还是太费劲，
 * 一道左轨把一步的东西框在一起，扫一眼就知道哪几块是同一轮。
 */
function TurnTimeline({
  view,
  streaming,
  testId,
  running,
  fold = 'step',
  onOpenEditor,
  clarifyAnswer,
}: {
  view: TurnView;
  streaming?: boolean;
  testId?: string;
  running?: boolean;
  /** 正在跑的回合里点选口径（docs/28 C2）；历史回合不传，卡片自动变成只读回看。 */
  clarifyAnswer?: (clarificationId: string, answer: ClarificationAnswer) => void;
  /**
   * 工具卡怎么折：
   * - 'step'（默认）：同一步一套左轨，工具卡在那一步里就地折一段。
   * - 'none'：什么都不折，调用方自己负责外壳。旧数据（没有分段块）走这条——
   *   它排不出步，套轨只会多一层缩进；而且调用方已经把全部内容包进一个
   *   「执行过程」了，这里再折一次就是折叠套折叠。
   */
  fold?: 'step' | 'none';
  onOpenEditor: (sql: string) => void;
}) {
  const lastIndex = view.entries.length - 1;
  type StepNode = { key: string; step?: number; groups: TurnGroup[] };
  const nodes: StepNode[] = [];
  const open = (step?: number): StepNode => {
    const node: StepNode = { key: `step_${step ?? 'live'}_${nodes.length}`, ...(step === undefined ? {} : { step }), groups: [] };
    nodes.push(node);
    return node;
  };
  const grouped = fold === 'step';
  groupTools(view.entries).forEach((group) => {
    const step = group.kind === 'tools' || group.entry.kind === 'chart' || group.entry.kind === 'compaction' ? undefined : group.entry.step;
    if (step !== undefined && grouped) {
      // 同一步的思考与正文并到一块；换了步号就另起一段（正在生成的尾巴没有 step，
      // 也另起：它跟在上一步后面会被误读成那一步已经讲完了）。
      const tail = nodes.at(-1);
      (tail && tail.step === step ? tail : open(step)).groups.push(group);
      return;
    }
    // 工具与图表属于上面那一步：它们是那一步的模型调用发出来的。并进去，
    // 「我先按 status 分组」和它那条 SQL 才在一个框里——这正是「执行和解释对应不上」的反面。
    // 压缩账例外：它发生在两次模型调用之间，不属于任何一步；挂进上一步会被读成
    // 「那一步压掉了什么东西」，而它压的是更早的往返。
    const tail = nodes.at(-1);
    (grouped && tail && tail.step !== undefined && group.kind === 'entry' && group.entry.kind !== 'compaction' ? tail : open()).groups.push(group);
  });
  return (
    <>
      {nodes.map((node) =>
        grouped ? (
          <div className="turn-step" data-step={node.step} data-testid="turn-step" key={node.key}>
            <StepNodeView node={node} lastIndex={lastIndex} streaming={streaming} testId={testId} running={running} foldTools onOpenEditor={onOpenEditor} {...(clarifyAnswer ? { clarifyAnswer } : {})} />
          </div>
        ) : (
          <StepNodeView key={node.key} node={node} lastIndex={lastIndex} streaming={streaming} running={running} foldTools={false} onOpenEditor={onOpenEditor} {...(clarifyAnswer ? { clarifyAnswer } : {})} />
        ),
      )}
    </>
  );
}

/** 图表块：在产生它的那一格就地渲染，头部留一行工具出处，不折进执行过程。 */
function ChartBlock({ call, onOpenEditor }: { call: TurnTool; onOpenEditor: (sql: string) => void }) {
  const result = call.result;
  if (!result) return null;
  return (
    <div className="agent-chart" data-testid="agent-chart">
      <div className="tool-result-line agent-chart-head">
        <span className={result.ok ? 'ok' : 'err'}>{result.ok ? '✓' : '✗'}</span>
        <span className="chart-tool">{call.tool}</span>
        <span>{localizeSummary(result.summary)}</span>
        <span className="muted">· {formatDuration(result.meta.durationMs)}</span>
      </div>
      <ResultView result={result} chartHeight={CHART_BODY_HEIGHT} onOpenEditor={onOpenEditor} />
    </div>
  );
}

/**
 * 压缩账一行读数（docs/32 C10）。
 *
 * 折在 details 里：多数回合只想知道「压过」，点数才看压了哪几段、数据行还能不能取回。
 * 文案与详情都来自 lib/agentTimeline，与输入框上方圆环的悬浮提示同源，两边不会对不上。
 */
function CompactionLine({ stat }: { stat: AgentCompactionStat }) {
  return (
    <details className="turn-compaction" data-testid="turn-compaction">
      <summary><Database size={11} /> {compactionLabel(stat)}</summary>
      <div className="turn-compaction-detail">{compactionDetail(stat)}</div>
    </details>
  );
}

function StepNodeView({
  node,
  lastIndex,
  streaming,
  testId,
  running,
  foldTools,
  onOpenEditor,
  clarifyAnswer,
}: {
  node: { key: string; step?: number; groups: TurnGroup[] };
  lastIndex: number;
  streaming?: boolean;
  testId?: string;
  running?: boolean;
  foldTools: boolean;
  onOpenEditor: (sql: string) => void;
  clarifyAnswer?: (clarificationId: string, answer: ClarificationAnswer) => void;
}) {
  return (
    <>
      {node.groups.map((group) => {
        if (group.kind === 'tools') {
          const cards = group.calls.map((call) => <ToolEntryView key={call.callId} call={call} onOpenEditor={onOpenEditor} />);
          if (!foldTools) return <div className="turn-tools" key={`tools_${group.start}`}>{cards}</div>;
          return (
            <ExecutionSection key={`tools_${group.start}`} count={group.calls.length} running={running} testId={testId}>
              {cards}
            </ExecutionSection>
          );
        }
        const entry = group.entry;
        const isLast = group.index === lastIndex;
        if (entry.kind === 'chart') {
          // 旧数据外壳（fold='none'）把图表统一放在正文后面，这里不重复渲染
          return foldTools ? <ChartBlock key={entry.key} call={entry.call} onOpenEditor={onOpenEditor} /> : null;
        }
        if (entry.kind === 'clarify') {
          // 有澄清卡的回合一定是分段的（见 agentTimeline 的 stepped），因此总是走 foldTools
          // 这条：卡片要拿 onAnswer 才可点。fold='none' 那个外壳服务的是 C2 之前的旧数据。
          return (
            <ClarifyCard
              key={entry.key}
              clarification={entry.clarification}
              {...(entry.answer ? { answer: entry.answer } : {})}
              {...(clarifyAnswer && entry.live ? { interactive: true, onAnswer: (answer: ClarificationAnswer) => clarifyAnswer(entry.clarification.id, answer) } : {})}
            />
          );
        }
        if (entry.kind === 'compaction') {
          // 旧数据外壳（fold='none'）由 TurnBody 统一摆在执行过程之前，这里不重复渲染
          return foldTools ? <CompactionLine key={entry.key} stat={entry.stat} /> : null;
        }
        if (entry.kind === 'text') {
          return (
            <div className="prose step-text" key={entry.key} data-testid="step-text">
              <Markdown>{entry.text}</Markdown>
              {streaming && isLast ? <span className="typing-caret" /> : null}
            </div>
          );
        }
        return (
          <details className="thinking step-thinking" key={entry.key} data-testid="step-thinking" open={streaming && isLast ? true : undefined}>
            <summary><Brain size={11} /> {tr(" 思考过程")}</summary>
            <div className="thinking-body">{entry.text}</div>
          </details>
        );
      })}
    </>
  );
}

/**
 * 整条回合的外壳：计划卡不折（用户点名要随时看得见 AI 打算干什么），
 * 正文摊开、工具卡按位置折起来，图表在产生它的那一格就地渲染，图文穿插。
 * 旧数据（没有分段块）排不出顺序，退回原来的「工具一坨、文字一坨」形状，
 * 图表仍统一放在正文后面（那种数据里图文的相对位置本来就不可知）。
 */
function TurnBody({
  view,
  fallbackText,
  streaming,
  running,
  testId,
  clarifyAnswer,
  children,
}: {
  view: TurnView;
  fallbackText?: string;
  streaming?: boolean;
  running?: boolean;
  testId?: string;
  clarifyAnswer?: (clarificationId: string, answer: ClarificationAnswer) => void;
  children?: ReactNode;
}) {
  const openQuery = useApp((s) => s.openQuery);
  const onOpenEditor = (sql: string) => openQuery(undefined, sql);
  if (!view.stepped) {
    const foldedTools = view.entries.filter((entry) => entry.kind === 'tool').length;
    const compactions = view.entries.filter((entry) => entry.kind === 'compaction');
    const hasExecution = foldedTools > 0 || Boolean(view.legacyThinking) || Boolean(view.plan);
    return (
      <>
        {/* 压缩账排在最前：还原层的压缩发生在模型开工之前，本来就在第 1 步之前。
            这个外壳里 TurnTimeline 用 fold='none'，那条分支不画压缩行，得在这里补。 */}
        {compactions.map((entry) => <CompactionLine key={entry.key} stat={entry.stat} />)}
        {hasExecution ? (
          <ExecutionSection count={foldedTools} running={running} testId={testId}>
            {view.plan ? <PlanCard items={view.plan} running={running} /> : null}
            {view.legacyThinking ? (
              <details className="thinking" open={running && view.toolCount === 0 ? true : undefined}>
                <summary><Brain size={11} /> {tr(" 思考过程")}</summary>
                <div className="thinking-body">{view.legacyThinking}</div>
              </details>
            ) : null}
            <TurnTimeline view={view} streaming={streaming} fold="none" onOpenEditor={onOpenEditor} {...(clarifyAnswer ? { clarifyAnswer } : {})} />
          </ExecutionSection>
        ) : null}
        {fallbackText ? <Markdown>{fallbackText}</Markdown> : null}
        {view.entries.filter((entry) => entry.kind === 'chart').map((entry) => (
          <ChartBlock key={entry.key} call={entry.call} onOpenEditor={onOpenEditor} />
        ))}
        {children}
      </>
    );
  }
  return (
    <>
      {view.plan ? <PlanCard items={view.plan} running={running} /> : null}
      {/* 这里**不**渲染 view.legacyThinking，是有意的：
          - live 回合的 legacyThinking 是整回合累计的思考，分段块已经把它按步拆开了，
            再渲染一遍就是同一坨文字在时间线上面重复出现；
          - 落库消息里「没有 step 的 thinking」和「分段思考块」互斥（Bridge 只在
            没有分段思考块时才补那一坨，见 agentHost 的 finalBlocks），所以分段分支
            本来就不会带着它。 */}
      <TurnTimeline view={view} streaming={streaming} running={running} testId={testId} onOpenEditor={onOpenEditor} {...(clarifyAnswer ? { clarifyAnswer } : {})} />
      {children}
    </>
  );
}

/**
 * 执行过程单独折叠：步骤再多也不挤占结论，展开才看细节。
 * 运行中强制展开，结束后默认收起。
 */
function ExecutionSection({ count, running, testId, children }: { count: number; running?: boolean; testId?: string; children: ReactNode }) {
  return (
    <details className={`execution${running ? ' running' : ''}`} data-testid={testId} open={running ? true : undefined}>
      <summary>
        <ChevronRight size={11} className="execution-chevron" />
        {tr(" 执行过程 ")}{count ? <span className="muted">· {count}{tr(" 步")}</span> : null}
        {running ? <span className="muted">{tr("· 执行中…")}</span> : null}
      </summary>
      <div className="execution-body">{children}</div>
    </details>
  );
}

/** 附件图片要走带令牌的 fetch，这里把 object URL 的获取收敛到一个组件里。 */
function ChatImage({ attachmentId, size = 96 }: { attachmentId: string; size?: number }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let alive = true;
    attachmentObjectUrl(attachmentId)
      .then((value) => {
        if (alive) setUrl(value);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [attachmentId]);
  if (!url) return <span className="chat-image skeleton" style={{ width: size, height: size }} />;
  return <img className="chat-image" src={url} alt={attachmentId} style={{ maxWidth: size * 2, maxHeight: size * 2 }} loading="lazy" />;
}

function UserMessage({ text, images }: { text: string; images?: string[] }) {
  return (
    <div className="msg-user">
      <span className="prompt-mark">❯</span>
      <div className="bubble">
        {images?.length ? (
          <div className="chat-images">
            {images.map((id) => (
              <ChatImage key={id} attachmentId={id} />
            ))}
          </div>
        ) : null}
        {text}
      </div>
    </div>
  );
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] ?? ch));
}

function AnswerActions({ text, blocks, messageId }: { text: string; blocks?: AgentMessageBlock[]; messageId?: string }) {
  const notify = useApp((s) => s.notify);
  const activeConnectionId = useApp((s) => s.activeConnectionId);
  const agentDatabase = useApp((s) => s.agentDatabase);
  const agentSessionId = useApp((s) => s.agentSessionId);
  const schemas = useApp((s) => s.schemas);
  const [reportOpen, setReportOpen] = useState(false);
  const engine = useApp((s) => {
    const id = s.activeConnectionId;
    return id ? (s.connections.find((c) => c.id === id)?.engine ?? undefined) : undefined;
  });
  const rootRef = useRef<HTMLDivElement>(null);
  /** 导出文档用这一轮的用户提问做标题；找不到时才退回“AiDB 回答”。 */
  const findQuestion = (): string => {
    let node = rootRef.current?.closest('.msg-assistant')?.previousElementSibling ?? null;
    while (node) {
      if (node instanceof HTMLElement && node.classList.contains('msg-user')) {
        return (node.querySelector('.bubble')?.textContent ?? '').replace(/\s+/g, ' ').trim();
      }
      node = node.previousElementSibling;
    }
    return '';
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      notify('success', tr("已复制"), tr("回答内容已复制到剪贴板"));
    } catch (err: any) {
      notify('error', tr("复制失败"), err?.message ?? tr("剪贴板不可用"));
    }
  };
  const stampName = (extension: string) => {
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
    return `aidb-answer-${stamp}.${extension}`;
  };
  const buildHtml = () => {
    const root = rootRef.current?.closest('.msg-assistant') as HTMLElement | null;
    const content = root?.querySelector('.content');
    const question = findQuestion();
    const docTitle = question ? (question.length > 120 ? `${question.slice(0, 120)}…` : question) : tr("AiDB 回答");
    let body = '';
    if (content) {
      // 图表留在正文里的原位导出：图文穿插就是用户读到的顺序，不再抽到文末
      const clone = content.cloneNode(true) as HTMLElement;
      clone.querySelectorAll('.answer-actions, .turn-end, .execution-section, .risk-banner, .tool-card, details').forEach((node) => node.remove());
      body = clone.innerHTML;
    }
    const css = Array.from(document.styleSheets)
      .map((sheet) => {
        try {
          return Array.from(sheet.cssRules).map((rule) => rule.cssText).join('\n');
        } catch {
          return '';
        }
      })
      .join('\n');
    // 打印固定浅色主题：导出文档没有 html[data-theme]，不钉住就会沿用 :root 的深色令牌。
    // print-color-adjust: exact 是必须的——Chrome 打印默认丢弃背景色，饼图的 conic-gradient
    // 和图例色块都是背景，网页打印回退或旧主进程未开 printBackground 时会整块变白。
    return `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><title>${escapeHtml(docTitle)}</title><style>
${css}
html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
html,body{height:auto}
body{background:#fff;color:#111;font:14px/1.7 "Microsoft YaHei",Arial,sans-serif;margin:24px;padding:0}
article{max-width:960px;margin:0 auto}.agent-chart{margin:20px 0}.answer-actions{display:none}
.answer-question{font-size:18px;line-height:1.5;font-weight:650;color:#111;margin:0 0 18px;padding:0 0 12px;border-bottom:1px solid #dfe7e4}
@media print{body{background:#fff;color:#111;margin:0}.chart-card,.agent-chart{break-inside:avoid}}
</style></head><body><article>${question ? `<h1 class="answer-question">${escapeHtml(question)}</h1>` : ''}${body}</article></body></html>`;
  };
  const exportPdf = async () => {
    const html = buildHtml();
    if (desktopBridge?.exportPdf) {
      const result = await desktopBridge.exportPdf({ html, name: stampName('pdf'), ui: desktopDialogUi() });
      if (result.ok) notify('success', tr("已导出 PDF"), result.path);
      else if (!result.canceled) notify('error', tr("导出 PDF 失败"), result.error);
      return;
    }
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
    document.body.appendChild(frame);
    frame.srcdoc = html;
    frame.onload = () => {
      frame.contentWindow?.focus();
      frame.contentWindow?.print();
      setTimeout(() => frame.remove(), 1000);
    };
    notify('info', tr("打开打印对话框"), tr("选择“另存为 PDF”即可导出"));
  };
  /**
   * C4「把这道题加入评测集」：问题取本轮提问，参考答案取本轮最后跑通的只读 SQL。
   * 没有只读 SQL（纯解释型回答）时按钮不出现——空参考答案的题只能判「能否跑通」，
   * 对这类回答没有意义。
   */
  const readSql = (): string => {
    const source = blocks ?? [];
    const evidence = buildQueryEvidence({ blocks: source }, engine);
    const lastRead = [...evidence].reverse().find((row) => row.ok && row.kind === 'read');
    return lastRead?.sql ?? '';
  };
  const canAddToBench = Boolean(activeConnectionId) && engine !== undefined && engineMeta(engine).languages.includes('sql') && Boolean(readSql());
  const addToBench = async () => {
    const question = findQuestion();
    const sql = readSql();
    if (!question || !sql || !activeConnectionId) return;
    try {
      await api.benchAddQuestion({
        connectionId: activeConnectionId,
        ...(agentDatabase ? { database: agentDatabase } : {}),
        question,
        expectedSql: sql,
      });
      notify('success', tr("已加入评测集"), tr("可在 工具箱 → 业务上下文 → 准确率 查看"));
    } catch (err: any) {
      notify('error', tr("加入评测集失败"), err?.message);
    }
  };
  /**
   * C9「报告问题」：反馈的题干就是本轮提问，「本次 SQL」取这一轮最后一条数据查询
   * （含失败的那条——报「SQL 报错」时证据必须指向报错那条）。附带内容在前端就按
   * 入库算法脱敏一份，弹层里预览的与真正存下来的永远是同一份。
   */
  const feedbackEvidence = (): QueryEvidence[] => buildQueryEvidence({ blocks: blocks ?? [] }, engine);
  const feedbackPreview = (): FeedbackAttachment | null => {
    if (!activeConnectionId) return null;
    const rows = feedbackEvidence();
    const sql = turnSqlForFeedback(rows);
    if (!sql) return null;
    const last = [...rows].reverse().find((row) => row.sql.trim() === sql)!;
    return buildFeedbackAttachment({
      sql,
      tables: last.objects,
      rowCount: last.rowCount,
      durationMs: last.durationMs,
      schema: schemaSnippetFor(schemas, activeConnectionId, agentDatabase || undefined, last.objects),
    });
  };
  const canReport = Boolean(activeConnectionId) && engine !== undefined && engineMeta(engine).languages.includes('sql') && messageId !== undefined;
  const submitReport = async (input: { kind: AnswerFeedbackKind; note?: string; attach: boolean }) => {
    if (!activeConnectionId) return;
    const question = findQuestion();
    const preview = input.attach ? feedbackPreview() : null;
    try {
      await api.feedbackAdd({
        connectionId: activeConnectionId,
        ...(agentDatabase ? { database: agentDatabase } : {}),
        ...(agentSessionId ? { sessionId: agentSessionId } : {}),
        ...(messageId ? { messageId } : {}),
        question: question || text.slice(0, 200),
        kind: input.kind,
        ...(input.note ? { note: input.note } : {}),
        ...(preview ? { attach: true, attachment: preview } : {}),
      });
      setReportOpen(false);
      notify('success', tr("已记录这条反馈"), tr("可在 工具箱 → 业务上下文 → 准确率 → 待评测 转成评测题"));
    } catch (err: any) {
      notify('error', tr("反馈提交失败"), err?.message);
    }
  };
  return (
    <div className="answer-actions" ref={rootRef}>
      <button className="btn small" onClick={() => void copy()}><Copy size={11} /> {tr(" 复制")}</button>
      <button className="btn small" onClick={() => void exportPdf()}><Download size={11} /> {tr(" 导出 PDF")}</button>
      {canAddToBench ? (
        <button className="btn small" onClick={() => void addToBench()} data-testid="answer-add-bench">
          <Target size={11} /> {tr(" 加入评测集")}
        </button>
      ) : null}
      {canReport ? (
        <div className="fb-anchor">
          <button
            className="btn small"
            onClick={() => setReportOpen((v) => !v)}
            data-testid="answer-report-issue"
            title={tr("这条回答有问题？记一条本地反馈")}
          >
            <AlertTriangle size={11} /> {tr(" 报告问题")}
          </button>
          {reportOpen ? (
            <ReportIssuePopover
              question={findQuestion()}
              preview={feedbackPreview()}
              onSubmit={submitReport}
              onClose={() => setReportOpen(false)}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * C3 证据区：把这条助手回合跑过的数据查询列出来，每个数字都能点回 SQL 与结果。
 * 无数据查询的回合不渲染（「假装有证据」比没有更伤信任）；写操作没跑核对查询时
 * 在结束标记旁挂「未验证」徽标，悬浮解释。
 */
function EvidenceSection({ message, live }: { message?: AgentMessage; live?: LiveTurn }) {
  const openQuery = useApp((s) => s.openQuery);
  const engine = useApp((s) => {
    const id = s.activeConnectionId;
    return id ? (s.connections.find((c) => c.id === id)?.engine ?? undefined) : undefined;
  });
  const source = live ? liveToBlocks(live.tools) : message?.blocks;
  if (!source) return null;
  const evidence = buildQueryEvidence({ blocks: source }, engine);
  if (!evidence.length) return null;
  const unverified = hasUnverifiedWrite({ blocks: source }, engine);
  const verificationFailed = hasVerificationFailed({ blocks: source }, engine);
  const totalMs = evidence.reduce((sum, row) => sum + row.durationMs, 0);

  const openSql = (row: QueryEvidence) =>
    openQuery(row.connectionId, row.sql, row.objects[0] ?? tr("证据"), row.database);

  return (
    <details className="evidence" data-testid="agent-evidence">
      <summary>
        <Search size={11} />
        {tr(" 证据 ")}· {evidence.length}{tr(" 次查询 ")}· {formatDuration(totalMs)}
        {verificationFailed ? (
          <span className="evidence-unverified failed" title={tr("核对查询执行失败：结论可能不对，建议让 Agent 修正后重跑。")} data-testid="agent-evidence-verification-failed">
            {tr("验证未通过")}
          </span>
        ) : unverified ? (
          <span className="evidence-unverified" title={tr("建议让 Agent 再跑一次校验查询")} data-testid="agent-evidence-unverified">
            {tr("未验证")}
          </span>
        ) : null}
      </summary>
      <div className="evidence-list">
        {evidence.map((row, index) => (
          <div key={row.queryId} className={`evidence-row${row.ok ? '' : ' error'}`}>
            <span className="evidence-label">{`q${index + 1}`}</span>
            <code className="evidence-sql">{row.sql}</code>
            <span className="evidence-meta">
              {row.kind === 'write' || row.kind === 'destructive'
                ? tr("{0} 行已变更", [row.affected ?? row.rowCount])
                : tr("{0} 行", [row.rowCount])}
              {tr(" · ")}{formatDuration(row.durationMs)}
            </span>
            {row.verified ? (
              <span className="evidence-verified" title={row.verificationSql}>{tr("已核对")}</span>
            ) : row.verificationFailed ? (
              <span className="evidence-verified" style={{ color: 'var(--danger)' }} title={`${tr("核对查询失败")}: ${row.verificationSql ?? ''}`}>{tr("验证未通过")}</span>
            ) : null}
            <span className="evidence-actions">
              <button className="link-like" onClick={() => openSql(row)} data-testid={`agent-evidence-open-sql-${index}`}>{tr("打开 SQL")}</button>
            </span>
          </div>
        ))}
      </div>
    </details>
  );
}

/** 把 live 回合的工具记录适配成 blocks 形状，供 buildQueryEvidence 复用同一套提取逻辑。 */
function liveToBlocks(tools: LiveTool[]): AgentMessageBlock[] {
  return tools.flatMap((tool) => [
    { type: 'tool_call', callId: tool.callId, tool: tool.tool, args: tool.args, risk: tool.risk },
    ...(tool.result ? [{ type: 'tool_result' as const, callId: tool.callId, tool: tool.tool, result: tool.result }] : []),
  ]);
}

/** C1 审批影响面：影响行数 / 涉及对象 / 备份状态 / 可否回滚。无数据不渲染。 */
/**
 * `rowsSuppressed`：预演已经按同一条谓词数出准确行数时，这里就不再并列一个「整表 COUNT」——
 * 两个数字同屏只会让人猜哪个作数。
 */
function ImpactBlock({ impact, risk, rowsSuppressed }: { impact?: ApprovalImpact; risk?: Risk; rowsSuppressed?: boolean }) {
  if (!impact) return null;
  const hasRows = impact.estimatedRows !== undefined && !rowsSuppressed;
  const objects = impact.objects?.length ? impact.objects.join(', ') : undefined;
  const backupLabel = impact.backup
    ? impact.backup.status === 'created'
      ? tr("备份：已创建")
      : impact.backup.status === 'pending'
        ? tr("备份：生成中")
        : tr("备份：未启用")
    : undefined;
  if (!hasRows && !objects && !backupLabel && impact.reversible === undefined) return null;
  const reversible = impact.reversible;
  // 写/破坏性操作若没估出行数，明确写「无法预估」——不显示假数字，也不算有对象/备份就当没这回事。
  // 但「预演已数出准数」不是无法预估：这时整表估算被收掉，准数在下面的预演行里，别再补一句丧气话。
  const showUnestimable = !hasRows && !rowsSuppressed && (risk === 'write' || risk === 'destructive');
  return (
    <div className="approval-impact" data-testid="approval-impact">
      {showUnestimable ? (
        <div className="impact-line" data-testid="approval-impact-unestimable">{tr("预计影响行数无法预估")}</div>
      ) : hasRows ? (
        <div className="impact-line">
          {tr("表内约 ")}<strong>{impact.estimatedRows!.toLocaleString()}</strong>{tr(" 行")}
        </div>
      ) : null}
      {objects ? (
        <div className="impact-line" data-testid="approval-impact-objects">{tr("涉及对象：")}{objects}</div>
      ) : null}
      {backupLabel ? <div className="impact-line" data-testid="approval-impact-backup">{backupLabel}</div> : null}
      {reversible !== undefined ? (
        <div className="impact-line">
          {reversible ? tr("可从备份回滚") : tr("不可撤销")}
        </div>
      ) : null}
    </div>
  );
}

/**
 * G4 审批预演：DDL 结构 diff / DML 受影响行数与样例行。
 *
 * 默认收起，破坏性操作自动展开——预演是帮人多看一眼，不是把审批卡撑成一屏代码。
 * 数字一律带出处：`affected` 是按同一条谓词数出来的，`upperBound` 是拆不出谓词时的
 * 整表上限，两者不能混着写；预演失败只有 note，绝不显示 0 行。
 */
function PreviewBlock({ preview, risk }: { preview?: ApprovalPreview; risk?: Risk }) {
  if (!preview) return null;
  const rows = preview.rows ?? {};
  const affected = rows.affected !== undefined ? rows.affected.toLocaleString() : undefined;
  const upper = rows.upperBound !== undefined ? rows.upperBound.toLocaleString() : undefined;
  const destructive = risk === 'destructive';
  return (
    <details className="approval-preview" data-testid="approval-preview" open={destructive}>
      <summary data-testid="approval-preview-summary">
        {tr("预演")}
        {preview.kind === 'ddl' ? ` · ${tr("结构变更")}` : ''}
        {affected !== undefined ? ` · ${tr("影响 ")}${affected} ${tr(" 行")}` : ''}
        {upper !== undefined ? ` · ${tr("上限 ")}${upper} ${tr(" 行")}` : ''}
      </summary>
      <div className="approval-preview-body">
        {preview.notes?.length ? (
          <div className="approval-preview-note" data-testid="approval-preview-note">{preview.notes.map((note) => tr(note)).join(' · ')}</div>
        ) : null}
        {preview.diff?.length ? (
          <div className="preview-diff mono" data-testid="approval-preview-diff">
            {preview.diff.map((line, i) => (
              <div key={i} className={line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-del' : 'diff-same'}>{line}</div>
            ))}
          </div>
        ) : null}
        {preview.sample?.rows?.length ? (
          <table className="preview-sample" data-testid="approval-preview-sample">
            <thead>
              <tr>{(preview.sample.columns ?? []).map((column, i) => <th key={i}>{column}</th>)}</tr>
            </thead>
            <tbody>
              {preview.sample.rows.map((row, i) => (
                <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>
              ))}
            </tbody>
          </table>
        ) : null}
        {preview.sample?.rows?.length && rows.truncated ? (
          <div className="approval-preview-note">{tr("样例仅显示前 ")}{rows.sampled ?? preview.sample.rows.length}{tr(" 行")}</div>
        ) : null}
      </div>
    </details>
  );
}

/**
 * C2 口径澄清卡：渲染在对话流里问它的那一步，不弹遮罩、不发 toast。
 *
 * 为什么不做成审批那种模态：审批拦的是「要不要执行」，模态说得通；这里问的是
 * 「你这句人话指哪一列」，它是对话的一部分。遮罩会把上下文（刚说的分组、刚选的表）
 * 盖掉，而用户恰恰要靠那些上下文判断该选哪个候选。
 *
 * 答完不消失：回答里写着「口径：支付时间」，卡片留在这一步才知道这个口径是谁定的、
 * 定成了什么。取消同样留着（写明「未选定口径，按模型判断执行」），
 * 否则回看历史会以为系统自己猜的。
 */
function ClarifyCard({
  clarification,
  answer,
  interactive,
  onAnswer,
}: {
  clarification: Clarification;
  answer?: ClarificationAnswer;
  /** 只有正在跑的回合里、还没答过的卡才可点；历史回合一律只读回看。 */
  interactive?: boolean;
  onAnswer?: (answer: ClarificationAnswer) => void;
}) {
  const [picked, setPicked] = useState<string | undefined>();
  const [free, setFree] = useState('');
  const [remember, setRemember] = useState(false);
  const editable = !answer && Boolean(interactive && onAnswer);
  const chosen = answer?.kind === 'choice' ? clarification.options.find((option) => option.id === answer.optionId) : undefined;
  const answeredLabel = answer?.kind === 'choice' ? chosen?.label : answer?.kind === 'free_text' ? answer.text : undefined;
  const fromGlossary = answer?.kind !== 'cancel' && answer?.remember === true;
  const submit = (next: ClarificationAnswer) => {
    if (!editable) return;
    onAnswer?.(next);
  };
  return (
    <div className={`clarify-card${answer ? ' answered' : ''}`} data-testid="clarify-card" data-kind={clarification.kind}>
      <div className="clarify-head">
        <Target size={12} />
        <span className="clarify-term">{clarification.term}</span>
        <span className="clarify-question">{clarification.question}</span>
      </div>
      <div className="clarify-options">
        {clarification.options.map((option) => {
          const isPicked = picked === option.id;
          const isChosen = chosen?.id === option.id;
          return (
            <button
              type="button"
              key={option.id}
              className={`clarify-option${isPicked || isChosen ? ' picked' : ''}`}
              data-testid={`clarify-option-${option.id}`}
              disabled={!editable}
              onClick={() => {
                if (!editable) return;
                // 点一下即选定并提交：候选只有 2–3 个，再让人按一次「确认」是白多一次点击。
                setPicked(option.id);
                submit({ kind: 'choice', optionId: option.id, remember });
              }}
            >
              <span className="clarify-option-label">{option.label}</span>
              <span className="clarify-option-detail">{option.detail}</span>
              {option.sampleSql ? <code className="clarify-option-sql">{option.sampleSql}</code> : null}
            </button>
          );
        })}
      </div>
      {answer?.kind === 'free_text' ? (
        <div className="clarify-free-answered" data-testid="clarify-free">{tr("按你说的算：")}{answer.text}</div>
      ) : clarification.allowFreeText && editable ? (
        <div className="clarify-free-row">
          <input
            className="clarify-free"
            data-testid="clarify-free"
            value={free}
            placeholder={tr("都不是？直接说按什么算")}
            onChange={(e) => setFree(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && free.trim()) submit({ kind: 'free_text', text: free.trim(), remember });
            }}
          />
          <button
            type="button"
            className="btn"
            data-testid="clarify-submit"
            disabled={!free.trim()}
            onClick={() => submit({ kind: 'free_text', text: free.trim(), remember })}
          >
            {tr("按这个算")}
          </button>
        </div>
      ) : null}
      {editable ? (
        <div className="clarify-foot">
          <label className="clarify-remember">
            <input type="checkbox" data-testid="clarify-remember" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            {tr("记进术语词典（以后这个词都按它算）")}
          </label>
          <button type="button" className="btn ghost" data-testid="clarify-cancel" onClick={() => submit({ kind: 'cancel' })}>
            {tr("不选，按你的判断")}
          </button>
        </div>
      ) : answeredLabel ? (
        <div className="clarify-chosen" data-testid="clarify-chosen">
          {tr("口径：")}{answeredLabel} · {fromGlossary ? tr("来自术语词典") : tr("本会话内沿用")}
        </div>
      ) : answer?.kind === 'cancel' || !answer ? (
        // 没答上也留一句话：回合已结束（取消/超时都会让这张卡永远等不到答案），
        // 空白的卡片会让人以为系统偷偷替自己选了一个口径。
        <div className="clarify-chosen muted" data-testid="clarify-chosen">{tr("未选定口径，按模型判断执行")}</div>
      ) : null}
    </div>
  );
}

function AssistantShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="msg-assistant">
      <span className="avatar"><Sparkles size={11} /></span>
      <div className="content">{children}</div>
    </div>
  );
}

/**
 * 历史消息单独 memo：流式期间 store 每 50ms 因 live delta 更新一次，AgentPanel 跟着重渲染，
 * 但落库消息的对象引用不变——memo 浅比较 message 即可跳过整条历史消息的重渲染，
 * 也就不会反复 turnFromBlocks + 重解析 markdown。长对话流式时只有 live 那条在动。
 */
const PersistedMessage = memo(function PersistedMessage({ message }: { message: AgentMessage }) {
  if (message.role === 'user') {
    const images = message.blocks
      .map((block) => (block.type === 'image' ? block.attachmentId : undefined))
      .filter((id): id is string => Boolean(id));
    return <UserMessage text={message.content} images={images.length ? images : undefined} />;
  }
  const view = turnFromBlocks(message.blocks);
  return (
    <AssistantShell>
      {/* 分段消息不再另渲染 message.content：finalText 就是各步正文拼起来的那一份，
          时间线里已经按顺序说过一遍了，再贴一坨等于同一段话出现两次。
          旧数据没有分段块，TurnBody 只在那种情况下才用 fallbackText。 */}
      <TurnBody view={view} fallbackText={message.content} testId="execution-section">
        {message.content ? <AnswerActions text={message.content} blocks={message.blocks} messageId={message.id} /> : null}
        {view.toolCount ? (
          <div className="turn-end">
            {view.toolCount}{tr(" 次工具调用 ")}{message.tokens ? ` · ↓${message.tokens.toLocaleString()} tokens` : ''}
          </div>
        ) : null}
      </TurnBody>
    </AssistantShell>
  );
});

export function AgentPanel() {
  const t = useApp((s) => s.t);
  const agentOpen = useApp((s) => s.agentOpen);
  const fullscreen = useApp((s) => s.agentFullscreen);
  const messages = useApp((s) => s.agentMessages);
  const followUps = useApp((s) => s.agentFollowUps);
  const live = useApp((s) => s.live);
  const approval = useApp((s) => s.approval);
  const approvalQueue = useApp((s) => s.approvalQueue);
  const sessions = useApp((s) => s.sessions);
  const sessionsOpen = useApp((s) => s.sessionsOpen);
  const agentSessionId = useApp((s) => s.agentSessionId);
  // 「本回合」读数在回合收尾后仍要留一会儿：live 会被清掉，用量在 store 里按会话定格。
  const lastTurnUsage = useApp((s) => (s.agentLastTurnUsage?.sessionId === s.agentSessionId ? s.agentLastTurnUsage : undefined));
  const lastCompaction = useApp((s) => (s.agentLastCompaction && s.agentLastCompaction.sessionId === s.agentSessionId ? s.agentLastCompaction.stat : undefined));
  const sessionMeta = useApp((s) => s.agentSessionMeta);
  const sessionTitle = (title?: string) => (title === '新会话' ? tr(title) : title);
  const settings = useApp((s) => s.settings);
  const connections = useApp((s) => s.connections);
  const activeConnectionId = useApp((s) => s.activeConnectionId);
  const schemas = useApp((s) => activeConnectionId ? s.schemas[activeConnectionId] : undefined);
  const agentMode = useApp((s) => s.agentMode);
  const agentDatabase = useApp((s) => s.agentDatabase);
  // A1：首页（中心是 welcome 页签，或没有有效页签时退回欢迎页）已有单一主输入框 + 建议，
  // 右栏不再重复渲染猜你想问/能力卡，避免首屏两套入口打架；非首页保留原样。
  // 与 Workspace 的渲染条件保持一致：active?.kind==='welcome' || !active。
  const isHomeTab = useApp((s) => {
    const active = s.tabs.find((tab) => tab.id === s.activeTabId);
    return active?.kind === 'welcome' || !active;
  });
  const homeDatabase = useApp((s) => s.homeDatabase);
  const sessionsForScope = useApp((s) => s.sessionsForScope);
  const prefill = useApp((s) => s.agentPrefill);

  const setAgentOpen = useApp((s) => s.setAgentOpen);
  const setAgentFullscreen = useApp((s) => s.setAgentFullscreen);
  const setAgentMode = useApp((s) => s.setAgentMode);
  const setAgentDatabase = useApp((s) => s.setAgentDatabase);
  const setSessionsOpen = useApp((s) => s.setSessionsOpen);
  const newAgentSession = useApp((s) => s.newAgentSession);
  const loadAgentSession = useApp((s) => s.loadAgentSession);
  const deleteAgentSession = useApp((s) => s.deleteAgentSession);
  const sendAgent = useApp((s) => s.sendAgent);
  const abortAgent = useApp((s) => s.abortAgent);
  const resolveApproval = useApp((s) => s.resolveApproval);
  const openMemory = useApp((s) => s.openMemory);
  const clearPrefill = useApp((s) => s.clearPrefill);
  const setActiveConnection = useApp((s) => s.setActiveConnection);
  const openQuery = useApp((s) => s.openQuery);
  const saveSettings = useApp((s) => s.saveSettings);
  const setSettingsOpen = useApp((s) => s.setSettingsOpen);
  const notify = useApp((s) => s.notify);

  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  // §6.6 草稿历史（仅内存、本面板实例存活期间）：↑/↓ 像终端一样翻上一条输入。
  const draftHistoryRef = useRef<string[]>([]);
  const historyIndexRef = useRef(-1);
  const sendRequestRef = useRef<AbortController | undefined>(undefined);
  const sendOperationSeq = useRef(0);
  const [popover, setPopover] = useState<'none' | 'mention' | 'slash'>('none');
  const [slashIndex, setSlashIndex] = useState(0);
  const [mentionQuery, setMentionQuery] = useState('');
  const [suggestions, setSuggestions] = useState<QuestionSuggestion[]>([]);
  const [suggestBusy, setSuggestBusy] = useState(false);
  // 换一换的排除集：本视图展示过的 prompt 累积在这里，连接/库/会话变化时清空重来。
  const shownSuggestRef = useRef<Set<string>>(new Set());
  const [sessionQuery, setSessionQuery] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  /** 输入卡左下角的胶囊菜单：权限 / 「模型 · 推理档位」合并胶囊 / 更多 走同一个弹层。 */
  const [pillMenu, setPillMenu] = useState<'none' | 'permission' | 'model' | 'more'>('none');
  /** 合并胶囊里展开的子列表：模型列表或推理档位列表，两者不会同时打开。 */
  const [modelSub, setModelSub] = useState<'none' | 'model' | 'tier'>('none');
  /** 离线演示横幅：本地设置持久化「已关闭」，本机不再重复出现（A4）。 */
  const [offlineBannerDismissed, setOfflineBannerDismissed] = useState(() => {
    try {
      return localStorage.getItem('aidb.offlineBannerDismissed') === '1';
    } catch {
      return false;
    }
  });
  const dismissOfflineBanner = () => {
    setOfflineBannerDismissed(true);
    try {
      localStorage.setItem('aidb.offlineBannerDismissed', '1');
    } catch {
      /* 隐私模式写不进去也不影响使用 */
    }
  };
  const goConfigureModel = () => {
    setPillMenu('none');
    setSettingsOpen(true, 'agent');
  };
  const pillBarRef = useRef<HTMLDivElement>(null);
  const renameSession = useApp((s) => s.renameAgentSession);

  // §6.6 键盘基线：审批弹窗出现即聚焦「允许一次」，让用户直接回车批准。
  // 按 approvalId 去重：只在每条审批第一次出现时抢一次焦点，用户之后把焦点挪走
  // 就不再抢回（弹窗内切换审批除外——那是新的 approvalId，理应重新聚焦）。
  const allowOnceRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const focusedApprovalId = useRef<string | null>(null);
  useEffect(() => {
    const id = approval?.approvalId;
    // 按 id 记账：这条审批真正聚焦过一次就不再动它（用户之后挪走焦点不抢回）。
    if (!id || focusedApprovalId.current === id) return;
    // 面板收起时弹窗没渲染，ref 是空的；此刻记账会把这条审批的聚焦机会一次性
    // 烧掉——从 ApprovalNotice「查看」展开面板后就再也进不了键盘流。
    // agentOpen 进依赖，面板展开时补上这次聚焦。
    if (!allowOnceRef.current) return;
    // 焦点已在面板内 = 用户正在这里做事（最常见是光标停在输入框里），不抢。
    // 这也是 e2e 审批键盘流的前提：用例自己先 focus 输入框再敲回车批准，
    // 抢焦点会把那次按键送进弹窗；放行后它按自己的节奏 focus「允许一次」。
    if (panelRef.current?.contains(document.activeElement)) return;
    focusedApprovalId.current = id;
    allowOnceRef.current.focus();
  }, [approval?.approvalId, agentOpen]);

  // 点卡片外面或按 Esc 收起胶囊弹层；模型选择仍沿用原生的切换与设置跳转逻辑
  useEffect(() => {
    if (pillMenu === 'none') return;
    const close = () => {
      setPillMenu('none');
      setModelSub('none');
    };
    const onPointerDown = (event: MouseEvent) => {
      if (pillBarRef.current?.contains(event.target as Node)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [pillMenu]);

  // 满屏像视频全屏：Esc 退出；胶囊/弹层开着时 Esc 先关它们
  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && pillMenu === 'none' && popover === 'none') setAgentFullscreen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [fullscreen, pillMenu, popover, setAgentFullscreen]);

  const startRename = (id: string, title: string) => {
    setRenamingId(id);
    setRenameDraft(title);
  };
  const commitRename = async (id: string) => {
    const title = renameDraft.trim();
    setRenamingId(null);
    if (!title) {
      notify('warning', t('rename'), t('renameEmpty'));
      return;
    }
    await renameSession(id, title);
  };
  const [pending, setPending] = useState<StoredAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  /** 是否跟随最新输出；用户手动上滑后置为 false，滑回底部再恢复。 */
  const stickRef = useRef(true);
  const lastTopRef = useRef(0);
  const [showJump, setShowJump] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const activeConnection = connections.find((c) => c.id === activeConnectionId);
  const tables = useMemo(() => (schemas ?? []).flatMap((s) => s.tables), [schemas]);
  const slashOptions = useMemo<SlashOption[]>(() => {
    const query = input.trim().replace(/^\//, '').toLowerCase();
    const commands = COMMANDS.filter((command) => command.id !== 'ask')
      .filter((command) => !query || command.id.toLowerCase().startsWith(query) || command.aliases.some((alias) => alias.replace(/^\//, '').toLowerCase().startsWith(query)) || command.title.zh.includes(query))
      .map((command) => ({ key: `/${command.id}`, label: tr(command.title.zh), kind: 'command' as const, commandId: command.id }));
    const presets = SLASH
      .filter((item) => !query || item.key.replace(/^\//, '').toLowerCase().startsWith(query) || item.label.includes(query))
      .map((item) => ({ key: item.key, label: item.label, kind: 'preset' as const }));
    // 自定义命令（docs/33 G6）：选中后原样把 `/名字 参数` 发出去，
    // 由服务端解析并套用它的工具分组与权限收窄——本地不做任何替换，避免「菜单里看到的」和「实际执行的」两套口径。
    const userCommands = (settings.commands ?? [])
      .filter((command) => command.enabled !== false)
      .filter((command) => !query || command.id.toLowerCase().startsWith(query) || command.name.includes(query))
      .map((command) => ({ key: `/${command.id}`, label: command.description ? `${command.name} · ${command.description}` : command.name, kind: 'preset' as const }));
    return [...commands, ...presets, ...userCommands];
  }, [input, settings.commands]);
  const agentStarting = useApp((s) => s.agentStarting);
  const resolveClarification = useApp((s) => s.resolveClarification);
  const agentStopUnconfirmed = useApp((s) => s.agentStopUnconfirmed);
  const agentSessionSwitching = useApp((s) => s.agentSessionSwitching);
  const busy = agentStarting || live?.status === 'streaming' || live?.status === 'awaiting';
  const scopeLocked = busy || agentStopUnconfirmed || agentSessionSwitching;
  const profile = getModelProfile(settings.agent);
  /** 可下发的档位：value 为空的档位（如 off）与 Default 完全等价（都不带推理参数），不再重复列出。 */
  const tierLevels = profile?.reasoning
    ? [...new Set((profile.reasoningTiers ?? []).filter((tier) => tier.value?.trim()).map((tier) => tier.level))]
    : [];
  const canAttachImage = supportsInput(profile, 'image');
  const modelConfigs = settings.agent.modelConfigs ?? [];
  const modelOptions = useMemo(() => {
    const profiles = settings.agent.modelProfiles ?? {};
    const base = modelConfigs.flatMap((config) =>
      config.models.map((entry) => ({
        configId: config.id,
        model: entry.id,
        label: entry.name || entry.id,
        provider: config.name || config.baseUrl || config.id,
        // 离线演示模型：与真实模型分开展示（A4），避免共用同一套能力暗示
        offline: config.provider === 'local' || config.preset === 'local',
        // 选型标签（C7）：长上下文由窗口推导，另外两个要在档案里勾，不猜
        traits: modelTraits(profiles[entry.id]),
      })),
    );
    // 不同服务商可能有同名模型：只在重名时补上服务商，避免下拉里分不清。
    const counts = new Map<string, number>();
    for (const item of base) counts.set(item.label, (counts.get(item.label) ?? 0) + 1);
    const withProvider = base.map((item) => (counts.get(item.label)! > 1 ? { ...item, label: `${item.label} · ${item.provider}` } : item));
    // 云端模型在前，离线演示收尾（A4：配置云端后默认位置不占）
    return [...withProvider.filter((item) => !item.offline), ...withProvider.filter((item) => item.offline)];
  }, [modelConfigs, settings.agent.modelProfiles]);
  const activeModelIndex = modelOptions.findIndex(
    (item) => item.configId === (settings.agent.activeModelId ?? modelConfigs[0]?.id) && item.model === settings.agent.model,
  );
  const activeModelOffline = modelOptions[activeModelIndex]?.offline ?? (modelConfigs.length === 0 ? true : false);

  /** 切换当前模型：连接信息由 Bridge 物化，推理档位跟随时校验。 */
  const switchModel = (index: number) => {
    const target = modelOptions[index];
    if (!target) return;
    if (target.configId === settings.agent.activeModelId && target.model === settings.agent.model) return;
    const tiers = settings.agent.modelProfiles?.[target.model]?.reasoningTiers ?? [];
    const keepTier = settings.agent.reasoningTier && tiers.some((tier) => tier.level === settings.agent.reasoningTier);
    void saveSettings({
      ...settings,
      agent: {
        ...settings.agent,
        activeModelId: target.configId,
        model: target.model,
        reasoningTier: keepTier ? settings.agent.reasoningTier : undefined,
      },
    });
  };

  const uploadImages = async (files: File[]) => {
    const images = files.filter((file) => file.type.startsWith('image/')).slice(0, MAX_IMAGES - pending.length);
    if (!images.length) return;
    if (!canAttachImage) {
      notify('warning', tr("当前模型不支持图片"), tr("在 设置 → 模型能力 里勾选「图片」后再试。"));
      return;
    }
    setUploading(true);
    try {
      for (const file of images) {
        const base64 = await readAsBase64(file);
        if (!base64) continue;
        const { attachment } = await api.uploadAttachment({ mime: file.type, base64 });
        setPending((prev) => (prev.some((item) => item.id === attachment.id) ? prev : [...prev, attachment]));
      }
    } catch (err: any) {
      notify('error', tr("图片上传失败"), err?.message ?? String(err));
    } finally {
      setUploading(false);
    }
  };

  // 猜你想问：服务端用本地规则从已加载 schema 推导，不查库、不调模型，离线模式同样可用
  const suggestionsSupported = activeConnection ? engineMeta(activeConnection.engine).languages.includes('sql') : true;
  useEffect(() => {
    shownSuggestRef.current = new Set();
    if (!activeConnectionId || !suggestionsSupported) {
      setSuggestions([]);
      return;
    }
    let cancelled = false;
    api
      .suggest({ connectionId: activeConnectionId, database: agentDatabase || activeConnection?.database, limit: 6, locale: getI18nLocale(), sessionId: agentSessionId ?? undefined })
      .then((res) => {
        if (!cancelled) {
          setSuggestions(res.suggestions);
          for (const s of res.suggestions) shownSuggestRef.current.add(normalizeSuggestionPrompt(s.prompt));
        }
      })
      .catch(() => {
        if (!cancelled) setSuggestions([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeConnectionId, activeConnection?.database, agentDatabase, tables.length, suggestionsSupported, agentSessionId]);

  // 换一换：带上本视图已展示过的 prompt 去服务端排除；返回的全是看过的说明候选回绕了，排除集清零。
  const refreshSuggestions = async () => {
    if (!activeConnectionId || suggestBusy) return;
    setSuggestBusy(true);
    try {
      const res = await api.suggest({ connectionId: activeConnectionId, database: agentDatabase || activeConnection?.database, limit: 6, locale: getI18nLocale(), sessionId: agentSessionId ?? undefined, exclude: [...shownSuggestRef.current] });
      if (res.suggestions.length) {
        const keys = res.suggestions.map((s) => normalizeSuggestionPrompt(s.prompt));
        if (keys.every((k) => shownSuggestRef.current.has(k))) shownSuggestRef.current = new Set();
        for (const k of keys) shownSuggestRef.current.add(k);
        setSuggestions(res.suggestions);
      }
    } catch {
      /* 刷新失败保持原有推荐，不打断用户 */
    } finally {
      setSuggestBusy(false);
    }
  };

  useEffect(() => {
    if (prefill) {
      setInput(prefill);
      clearPrefill();
      setTimeout(() => textareaRef.current?.focus(), 30);
    }
  }, [prefill, clearPrefill]);

  // 内容长高时（流式输出、工具卡展开、图表渲染）只在跟随状态下贴底。
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (!stickRef.current) return;
      const scroller = scrollRef.current;
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!stickRef.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, live?.startedAt, live?.text, live?.thinking, live?.tools, live?.plan, live?.status, live?.memories, followUps.length]);

  // 新的一轮开始或切换会话时，无论此前停在哪里都回到最新输出。
  const lastTurnStart = useRef(0);
  useEffect(() => {
    if (!live || live.startedAt === lastTurnStart.current) return;
    lastTurnStart.current = live.startedAt;
    stickRef.current = true;
    setShowJump(false);
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [live?.startedAt]);

  useEffect(() => {
    stickRef.current = true;
    setShowJump(false);
    const frame = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el) return;
      el.scrollTop = el.scrollHeight;
      lastTopRef.current = el.scrollTop;
    });
    return () => cancelAnimationFrame(frame);
  }, [agentSessionId]);

  // docs/36 §4.3：回合结束对读屏用户完全不可见（正文在画布里悄悄不再长）。
  // 收尾时把最终正文写进一次性 sr-only live region；按 startedAt 记账保证一回合
  // 只播一次——收尾后面板还会因工具卡/用量条重渲染多次，不能每渲染都重念。
  const announcedTurn = useRef(0);
  const announceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [turnAnnouncement, setTurnAnnouncement] = useState('');
  useEffect(() => {
    if (!live) return;
    if (live.status !== 'done' && live.status !== 'error' && live.status !== 'aborted') return;
    if (!live.startedAt || announcedTurn.current === live.startedAt) return;
    announcedTurn.current = live.startedAt;
    // 播报截断到 400 字符：live region 播的是「说了什么」的开头结论，全文本动辄数千字，
    // 整段朗读会把读屏用户钉在原地；正文仍在画布里，可自行阅读。
    const body = live.text.trim().slice(0, 400);
    setTurnAnnouncement(body || tr('AI 助手本轮已结束'));
    // 一次性：播报窗口过后清空。清空定时器刻意不挂在 effect cleanup 上——live 在
    // 收尾后还会因用量等字段变化触发本 effect，cleanup 每次重跑会让清空一直顺延；
    // 清空不执行的话，收起面板再展开会把旧播报当新消息重念一遍。
    if (announceTimer.current) clearTimeout(announceTimer.current);
    // 8 秒 ≈ 400 字符的朗读上限：读屏语速约 3~5 字/秒，取中偏上限保证念得完。
    announceTimer.current = setTimeout(() => setTurnAnnouncement(''), 8_000);
  }, [live]);
  // 切换会话立即收回未播完的播报：旧回合不属于新会话，留着就是陈旧播报。
  useEffect(() => {
    setTurnAnnouncement('');
    if (announceTimer.current) clearTimeout(announceTimer.current);
  }, [agentSessionId]);

  const onTranscriptScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const top = el.scrollTop;
    const distance = el.scrollHeight - top - el.clientHeight;
    // 只有真正向上滚动（滚轮/拖滚动条/键盘）才停止跟随；
    // 程序化贴底和图表延后测量造成的滚动条位置变化不算。
    const scrolledUp = top < lastTopRef.current - 2;
    lastTopRef.current = top;
    if (scrolledUp) stickRef.current = false;
    else if (distance <= 48) stickRef.current = true;
    setShowJump((prev) => (distance <= 48 ? false : scrolledUp || distance > 120 ? true : prev));
  };

  const jumpToLatest = () => {
    stickRef.current = true;
    setShowJump(false);
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(140, textarea.scrollHeight)}px`;
  }, [input]);

  // 先按「当前连接的当前库」收窄，再按搜索词过滤。
  // 未绑定连接/库的历史会话在 sessionsForScope 里一律放行，不会被藏掉。
  const scopedSessions = useMemo(
    () => sessionsForScope(activeConnectionId, agentDatabase),
    [sessionsForScope, activeConnectionId, agentDatabase, sessions],
  );
  const filteredSessions = useMemo(() => {
    const query = sessionQuery.trim().toLowerCase();
    if (!query) return scopedSessions;
    return scopedSessions.filter((session) => session.title.toLowerCase().includes(query));
  }, [scopedSessions, sessionQuery]);

  if (!agentOpen) return null;

  // 与菜单里的选中项同一口径：activeModelId 缺省时按第一份配置算。
  const activeModelOption = modelOptions[activeModelIndex];
  // 离线演示模型不是真实 LLM：不给它显示配置里遗留的模型 ID（默认就是 claude-…），
  // 否则用户会以为数字出自那个模型（审计 P2-13）。
  const activeModelLabel = activeModelOffline
    ? tr("离线演示模型")
    : activeModelOption?.label ?? (settings.agent.provider === 'local' || settings.agent.preset === 'local' ? tr("离线演示模型") : settings.agent.model);
  /** 未单独选档位时显示 Default：不下发推理参数，用服务商自己的默认。 */
  const tierLabel = settings.agent.reasoningTier ?? 'Default';
  const modeLabel = MODE_OPTIONS.find((m) => m.value === agentMode);

  const stopAgent = () => {
    // 先中断组件自己的等待与创建 HTTP，再让 store 确认/中止服务端回合。
    // 即使底层 fetch 适配器不响应 AbortSignal，组件锁也会由 cancelled 分支立即释放。
    sendRequestRef.current?.abort();
    void abortAgent();
  };

  const sendDraft = async (value: string, images: string[], draftValue = value) => {
    if (!value || busy || sendingRef.current) return;
    sendingRef.current = true;
    const operation = ++sendOperationSeq.current;
    const controller = new AbortController();
    sendRequestRef.current = controller;
    let markAccepted!: () => void;
    const accepted = new Promise<void>((resolve) => { markAccepted = resolve; });
    const cancelled = new Promise<void>((resolve) => {
      if (controller.signal.aborted) resolve();
      else controller.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    setSending(true);
    try {
      await Promise.race([
        sendAgent(value, undefined, images, () => {
          if (operation !== sendOperationSeq.current) return;
          setInput((current) => (current === draftValue ? '' : current));
          setPending((current) => current.filter((item) => !images.includes(item.id)));
          setPopover('none');
          // 只记用户真正敲的东西：斜杠命令展开出的长 prompt 回翻毫无意义。
          const typed = draftValue.trim();
          if (typed && !typed.startsWith('/')) {
            const hist = draftHistoryRef.current;
            if (hist[hist.length - 1] !== typed) hist.push(typed);
            if (hist.length > 50) hist.shift(); // 50 条：够翻一整天，又不必为更久远的需求付内存
          }
          historyIndexRef.current = -1;
          markAccepted();
        }, controller.signal),
        accepted,
        cancelled,
      ]);
    } finally {
      // 旧操作迟到收尾不能把新操作的发送锁清掉。
      if (operation === sendOperationSeq.current) {
        sendRequestRef.current = undefined;
        sendingRef.current = false;
        setSending(false);
      }
    }
  };

  const send = () => {
    const value = input.trim();
    if (!value || busy || sending) return;
    const token = /^\/([a-zA-Z]+)(?:\s+([\s\S]*))?$/.exec(value);
    // /init 直接在当前会话执行；参数是可选的目录/文件路径，不弹命令表单。
    if (token && token[1].toLowerCase() === 'init') {
      void sendDraft(value, pending.map((item) => item.id), input);
      return;
    }
    const command = token
      ? COMMANDS.find((item) => item.id === token[1] || item.aliases.some((alias) => alias.replace(/^\//, '').toLowerCase() === token[1].toLowerCase()))
      : undefined;
    if (command) {
      // 所有命令都在 Agent 内联执行：命令只表达目的，参数由 Agent 从语义和上下文推断。
      if (command.id === 'report' && !token?.[2]?.trim()) {
        setInput('/report ');
        setPopover('none');
        notify('info', tr("/report 需要报告主题"), tr("例如：/report 总结一下三年来的订单增长情况"));
        textareaRef.current?.focus();
        return;
      }
      void sendDraft(value, pending.map((item) => item.id), input);
      return;
    }
    const preset = token ? SLASH.find((item) => item.key === `/${token[1]}`) : undefined;
    if (preset?.key === '/memory' || preset?.key === '/clear') {
      runSlash(preset.key);
      return;
    }
    let text = value;
    if (preset) {
      const base = typeof preset.prompt === 'function' ? preset.prompt(tables) : preset.prompt;
      const extra = token?.[2]?.trim();
      text = extra ? tr("{0}\n\n补充要求：{1}", [base, extra]) : base;
    }
    void sendDraft(text, pending.map((item) => item.id), input);
  };

  const onInput = (value: string) => {
    setInput(value);
    setSlashIndex(0);
    // 用户手工改过草稿，历史游标归位，下一次 ↑ 从最近一条重新翻。
    historyIndexRef.current = -1;
    const mention = value.match(/@([A-Za-z_][A-Za-z0-9_]*)?$/);
    if (mention) {
      setMentionQuery(mention[1] ?? '');
      setPopover('mention');
      return;
    }
    // 命令名可以含数字与连字符（`^[a-z][a-z0-9-]{1,23}$`），只认字母会让 `/e2e…` 这类
    // 自定义命令在打到数字之后就再也召不出菜单。
    if (/^\/[A-Za-z][A-Za-z0-9-]*$/.test(value) || value === '/') {
      setPopover('slash');
      return;
    }
    if (popover !== 'mention' && popover !== 'slash') setPopover('none');
    if (popover === 'mention' && !mention) setPopover('none');
    if (popover === 'slash' && !value.startsWith('/')) setPopover('none');
  };

  const insertMention = (name: string) => {
    setInput((prev) => prev.replace(/@([A-Za-z_][A-Za-z0-9_]*)?$/, `@${name} `));
    setPopover('none');
    textareaRef.current?.focus();
  };

  const runSlash = (key: string) => {
    if (key === '/memory') {
      openMemory();
      setInput('');
      setPopover('none');
      return;
    }
    if (key === '/clear') {
      const draft = input;
      setPopover('none');
      void newAgentSession().then((switched) => {
        if (switched) setInput((current) => (current === draft ? '' : current));
      });
      return;
    }
    if (SLASH.some((item) => item.key === key)) {
      setInput(`${key} `);
      setPopover('none');
      textareaRef.current?.focus();
    }
  };

  const selectSlash = (option: SlashOption) => {
    if (option.kind === 'command' && option.commandId) {
      // 只补全命令 token，让用户用一句话补充目的；不打开任何参数表单。
      setInput(`/${option.commandId} `);
      setPopover('none');
      textareaRef.current?.focus();
      return;
    }
    runSlash(option.key);
  };

  const renderPersisted = (message: (typeof messages)[number]) => {
    if (message.role === 'user') {
      const images = message.blocks
        .map((block) => (block.type === 'image' ? block.attachmentId : undefined))
        .filter((id): id is string => Boolean(id));
      return <UserMessage key={message.id} text={message.content} images={images.length ? images : undefined} />;
    }
    // 系统消息是宿主替用户记的一句账（目前只有预算叫停），不是模型说的话：
    // 不套回复外壳、不给复制/导出，否则一句状态说明长得像答案。
    if (message.role === 'system') {
      return (
        <div key={message.id} className="turn-notice" data-testid="transcript-system-notice">
          <span className="turn-notice-text">{localizeSummary(message.content)}</span>
        </div>
      );
    }
    const view = turnFromBlocks(message.blocks);
    return (
      <AssistantShell key={message.id}>
        {/* 分段消息不再另渲染 message.content：finalText 就是各步正文拼起来的那一份，
            时间线里已经按顺序说过一遍了，再贴一坨等于同一段话出现两次。
            旧数据没有分段块，TurnBody 只在那种情况下才用 fallbackText。 */}
        <TurnBody view={view} fallbackText={message.content} testId="execution-section">
          {message.content ? <AnswerActions text={message.content} blocks={message.blocks} messageId={message.id} /> : null}
          <EvidenceSection message={message} />
          {view.toolCount ? (
            <div className="turn-end">
              {view.toolCount}{tr(" 次工具调用 ")}{message.tokens ? ` · ↓${message.tokens.toLocaleString()} tokens` : ''}
            </div>
          ) : null}
        </TurnBody>
      </AssistantShell>
    );
  };

  return (
    <aside ref={panelRef} className={`agent-panel ${fullscreen ? 'fullscreen' : ''}`} data-testid="agent-panel">
      {/* docs/36 §4.3：AI 回合结束的最终正文对读屏用户的一次性播报（写入逻辑见 turnAnnouncement）。 */}
      <span className="sr-only" role="status" aria-live="polite" data-testid="agent-turn-live">{turnAnnouncement}</span>
      <div className="agent-head">
        <div className="agent-title">
          <span className="agent-dot">AI</span>
          <span>{tr("AI 助手")}</span>
        </div>
        <div className="spacer" />
        <button className="icon-btn" title={t('sessions')} onClick={() => setSessionsOpen(!sessionsOpen)} data-testid="agent-sessions">
          <History size={14} />
        </button>
        <button className="icon-btn" title={t('memory')} onClick={openMemory} data-testid="agent-memory">
          <Brain size={14} />
        </button>
        <button className="icon-btn" title={t('newSession')} onClick={() => void newAgentSession()} data-testid="agent-new-session">
          <MessageSquarePlus size={14} />
        </button>
        <button className="icon-btn" title={fullscreen ? tr('退出全屏') : tr('全屏')} aria-pressed={fullscreen} onClick={() => setAgentFullscreen(!fullscreen)} data-testid="agent-fullscreen">
          {fullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
        <button className="icon-btn" title={t('close')} onClick={() => setAgentOpen(false)}>
          <PanelRightClose size={14} />
        </button>
      </div>

      <div className="agent-sub">
        <Database size={11} />
        <Select
          className="mode-select"
          value={activeConnectionId ?? ''}
          onChange={(e) => setActiveConnection(e.target.value || undefined)}
          disabled={scopeLocked}
          title={scopeLocked ? tr("Agent 正在运行，请先停止") : t('connections')}
        >
          <Option value="">{tr("未选择连接")}</Option>
          {connections.map((c) => (
            <Option key={c.id} value={c.id}>{c.name}</Option>
          ))}
        </Select>
        <DatabaseSelect
          connectionId={activeConnectionId}
          value={agentDatabase}
          onChange={(db) => void setAgentDatabase(db)}
          disabled={scopeLocked}
          testId="agent-db"
          className="mode-select"
        />
        <span>·</span>
        <span>{sessionTitle(sessionMeta?.title) ?? tr("AI 助手")}</span>
      </div>

      {/* 首页与 Agent 已经解耦：两边库不一致时必须说清楚，否则用户会以为
          刚在首页点的「AI 体检」问的是首页那个库。 */}
      {homeDatabase && agentDatabase && homeDatabase !== agentDatabase ? (
        <div className="agent-scope-mismatch" data-testid="agent-scope-mismatch">
          {tr(" 首页在看 ")}<b>{homeDatabase}</b>{tr("，Agent 瞄准 ")}<b>{agentDatabase}</b>
          <button className="btn ghost small" disabled={scopeLocked} onClick={() => void setAgentDatabase(homeDatabase)}>
            {tr(" 对齐到 ")}{homeDatabase}
          </button>
        </div>
      ) : null}

      {/* 离线演示模型横幅（A4）：回答来自模板规则，不代表真实模型能力 */}
      {activeModelOffline && !offlineBannerDismissed ? (
        <div className="agent-offline-banner" data-testid="agent-offline-banner">
          <span style={{ flex: 1 }}>
            {tr(" 当前为离线演示，回答来自模板规则，不代表真实模型能力。 ")}
            <button className="link-like" onClick={goConfigureModel} data-testid="agent-offline-config">{tr(" 去配置模型 ")}</button>
          </span>
          <button className="icon-btn" title={tr("关闭")} aria-label={tr("关闭")} onClick={dismissOfflineBanner}>
            <X size={11} />
          </button>
        </div>
      ) : null}

      <div className="agent-transcript-wrap">
        <div className="agent-transcript" ref={scrollRef} onScroll={onTranscriptScroll} data-testid="agent-transcript">
          <div className="agent-transcript-inner" ref={contentRef}>
            {!messages.length && !live ? (
              <div className="agent-empty">
                <div className="hero"><Sparkles size={22} /></div>
                <h3>{tr("AI 助手")}</h3>
                <p>{t('emptyAgentHint')}</p>
                {suggestions.length && !isHomeTab ? (
                  <div className="suggest-block" data-testid="agent-suggestions">
                    <div className="plan-title suggest-head" style={{ padding: '0 2px' }}>
                      {tr("猜你想问")}
                      <div className="spacer" />
                      <button className="suggest-refresh" onClick={() => void refreshSuggestions()} disabled={suggestBusy} title={tr("换一换")} aria-label={tr("换一换")} data-testid="suggest-refresh">
                        <RefreshCw size={11} className={suggestBusy ? 'spin' : ''} />
                      </button>
                    </div>
                    <div className="suggest-list">
                      {suggestions.map((s) => {
                        const label = suggestionLabel(s.kind, /^zh/i.test(getI18nLocale()) ? 'zh' : 'en');
                        return (
                          <button key={s.id} className="suggest-chip" title={s.reason} onClick={() => setInput(s.prompt)} data-testid={`suggest-${s.kind}`}>
                            {s.kind === 'recent' ? <History size={10} /> : <Sparkles size={10} />}
                            <span className="truncate">{s.prompt}</span>
                            {/* 问题里已经写了「趋势」就不再重复挂同一个标签 */}
                            {s.prompt.includes(label) ? null : <em>{label}</em>}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
                {isHomeTab ? null : (
                <div className="cap-grid">
                  {[
                    { icon: <ShieldAlert size={13} />, label: tr("数据库体检"), prompt: tr("对当前数据库做一次体检：缺少主键、外键缺索引、重复索引与空表，并给出修复 SQL。") },
                    { icon: <Database size={13} />, label: tr("备份数据库"), prompt: tr("备份当前数据库。") },
                  ].map((cap) => (
                    <button key={cap.label} className="cap-card" onClick={() => setInput(cap.prompt)}>
                      {cap.icon}
                      {cap.label}
                    </button>
                  ))}
                </div>
                )}
                {scopedSessions.length ? (
                  <div style={{ marginTop: 18, textAlign: 'left' }}>
                    <div className="plan-title" style={{ padding: '0 2px' }}>{t('recent')}</div>
                    {scopedSessions.slice(0, 3).map((session) => (
                      <button key={session.id} className="recent-item" onClick={() => void loadAgentSession(session.id)}>
                        <TerminalSquare size={12} style={{ color: 'var(--agent)' }} />
                        <span className="truncate" style={{ flex: 1 }}>{sessionTitle(session.title)}</span>
                        <span className="muted" style={{ fontSize: 9.5 }}>{formatRelative(session.updatedAt)}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {messages.map(renderPersisted)}

            {live ? (
              <>
                <UserMessage text={live.userText} images={live.userImages} />
                <AssistantShell>
                  <TurnBody
                    view={turnFromLive(live)}
                    fallbackText={live.text}
                    streaming={busy}
                    running={busy}
                    testId="execution-section-live"
                    clarifyAnswer={(clarificationId, answer) => void resolveClarification(clarificationId, answer)}
                  >
                    {!busy ? <TurnStopNotice live={live} onContinue={() => void sendAgent(tr("继续"), undefined)} /> : null}
                    {live.error ? <div className="risk-banner">{live.error}</div> : null}
                    {agentStopUnconfirmed ? (
                      <div className="turn-notice" data-testid="agent-stop-retry">
                        <span className="turn-notice-text">{tr("服务端是否结束尚未确认，请重试停止后再切换会话或作用域。")}</span>
                        <button className="btn small" onClick={() => void abortAgent()}>{tr("重试停止")}</button>
                      </div>
                    ) : null}
                    {!busy && live.text ? <AnswerActions text={live.text} blocks={liveToBlocks(live.tools)} /> : null}
                    {!busy ? <EvidenceSection live={live} /> : null}
                    {live.memories.length ? (
                      <details className="memory-refs" data-testid="live-memories">
                        <summary>
                          <Brain size={10} /> {tr(" 参考 ")}{live.memories.length}{tr(" 条记忆 ")}</summary>
                        <div className="memory-refs-list">
                          {live.memories.map((m) => (
                            <span key={m.id} className="memory-pill"><Brain size={9} /> {m.title}</span>
                          ))}
                        </div>
                      </details>
                    ) : null}
                    {!busy ? (
                      <div className="turn-end">
                        {live.status === 'aborted'
                          ? live.abortCause === 'stalled'
                            ? t('stalled')
                            : live.abortCause === 'deadline'
                              ? t('stoppedUnfinished')
                              : t('aborted')
                          // done + 没做完，以及截断那类 error，都不能写「已完成/已失败」：
                          // 前者是计划还剩两项没打勾时最刺眼的一行字，后者会让人以为
                          // 执行出了错，而实际只差把话说完。
                          : isUnfinishedStop(live.stop)
                            ? t('stoppedUnfinished')
                            : live.status === 'error'
                              ? t('failed')
                              : t('completed')}{' '}
                        · {live.tools.length}{tr(" 次工具 · ")}{formatDuration(Date.now() - live.startedAt)}
                        {live.tokensIn || live.tokensOut ? ` · ↑${live.tokensIn} ↓${live.tokensOut}` : ''}
                      </div>
                    ) : null}
                  </TurnBody>
                </AssistantShell>
              </>
            ) : null}

            {!live && sessionMeta?.resume ? <SessionResumeNotice onContinue={() => void sendAgent(tr("继续"), undefined)} /> : null}

            {!busy && followUps.length ? (
              <div className="followups" data-testid="agent-followups">
                <div className="followups-label">{tr("继续问：")}</div>
                <div className="followups-list">
                  {followUps.map((s) => (
                    <button key={s.id} className="suggest-chip small" title={s.reason} onClick={() => setInput(s.prompt)}>
                      <span className="followup-text">{s.prompt}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </div>
        {showJump ? (
          <button type="button" className="scroll-bottom-btn" onClick={jumpToLatest} data-testid="agent-scroll-bottom" aria-label={tr("回到最新输出")}>
            <ArrowDown size={12} />
            {tr(" 回到底部 ")}</button>
        ) : null}
      </div>

      {live && (busy || live.status === 'done') ? <LiveActivity live={live} /> : null}

      {popover === 'mention' ? (
        <div className="popover mention-popover">
          {tables
            .filter((tbl) => tbl.name.toLowerCase().includes(mentionQuery.toLowerCase()))
            .slice(0, 8)
            .map((tbl) => (
              <button key={tbl.name} className="popover-item" onClick={() => insertMention(tbl.name)}>
                <Database size={12} />
                <span>{tbl.name}</span>
                <span className="k">{tbl.columns?.length ?? 0} cols</span>
              </button>
            ))}
          {!tables.length ? <div className="popover-item muted">{tr("当前连接没有可引用表")}</div> : null}
        </div>
      ) : null}
      {popover === 'slash' ? (
        <div className="popover mention-popover">
          {slashOptions.map((option, index) => (
            <button
              key={`${option.kind}:${option.key}`}
              className={`popover-item ${index === slashIndex ? 'active' : ''}`}
              onMouseEnter={() => setSlashIndex(index)}
              onClick={() => selectSlash(option)}
            >
              <TerminalSquare size={12} />
              <span>{option.key}</span>
              <span className="k">{option.label}</span>
            </button>
          ))}
          {!slashOptions.length ? <div className="popover-item muted">{tr("没有匹配的命令")}</div> : null}
          <div className="popover-hint">{tr("↑↓ 选择 · Tab 补全 · Enter 执行 · Esc 关闭")}</div>
        </div>
      ) : null}

      <div className="composer">
        <div
          className="composer-box"
          onDragOver={(e) => {
            if (canAttachImage) e.preventDefault();
          }}
          onDrop={(e) => {
            const files = Array.from(e.dataTransfer.files);
            if (!files.length) return;
            e.preventDefault();
            void uploadImages(files);
          }}
        >
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            placeholder={t('composerHint')}
            onChange={(e) => onInput(e.target.value)}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (!files.length) return;
              e.preventDefault();
              void uploadImages(files);
            }}
            onKeyDown={(e) => {
              // 无必填参数的命令：输入完整 token 后 Enter 直接执行，不再让菜单吞掉第一次回车。
              if (popover === 'slash' && e.key === 'Enter' && !e.shiftKey && /^\/(?:init|compare|diff|recon|fix)$/i.test(input.trim())) {
                e.preventDefault();
                setPopover('none');
                send();
                return;
              }
              if (popover === 'slash' && slashOptions.length) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSlashIndex((index) => (index + 1) % slashOptions.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSlashIndex((index) => (index - 1 + slashOptions.length) % slashOptions.length);
                  return;
                }
                if (e.key === 'Tab') {
                  e.preventDefault();
                  selectSlash(slashOptions[slashIndex] ?? slashOptions[0]);
                  return;
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  selectSlash(slashOptions[slashIndex] ?? slashOptions[0]);
                  return;
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                send();
              }
              if (e.key === 'Escape') {
                setPopover('none');
                historyIndexRef.current = -1; // 翻历史途中 Esc 回到「正在写新东西」
                return;
              }
              // §6.6：光标在首行才翻历史——否则多行草稿里把光标挪出首行会 Impossible。
              if (e.key === 'ArrowUp' && popover === 'none' && pillMenu === 'none' && e.currentTarget.selectionStart === 0) {
                const hist = draftHistoryRef.current;
                if (!hist.length) return;
                const next = historyIndexRef.current < 0 ? hist.length - 1 : Math.max(0, historyIndexRef.current - 1);
                historyIndexRef.current = next;
                setInput(hist[next]);
                requestAnimationFrame(() => {
                  const el = textareaRef.current;
                  if (el) { el.setSelectionRange(0, 0); }
                });
                e.preventDefault();
                return;
              }
              if (e.key === 'ArrowDown' && historyIndexRef.current >= 0 && e.currentTarget.selectionStart === e.currentTarget.value.length) {
                const hist = draftHistoryRef.current;
                const next = historyIndexRef.current + 1;
                if (next >= hist.length) {
                  historyIndexRef.current = -1;
                  setInput('');
                } else {
                  historyIndexRef.current = next;
                  setInput(hist[next]);
                }
                requestAnimationFrame(() => {
                  const el = textareaRef.current;
                  if (el) { el.setSelectionRange(el.value.length, el.value.length); }
                });
                e.preventDefault();
                return;
              }
            }}
            data-testid="agent-input"
          />
          {pending.length || uploading ? (
            <div className="composer-images" data-testid="composer-images">
              {pending.map((item) => (
                <span key={item.id} className="composer-image" title={`${item.mime} · ${formatBytes(item.bytes)}`}>
                  <ChatImage attachmentId={item.id} size={54} />
                  <button
                    className="icon-btn image-remove"
                    title={tr("移除这张图")}
                    onClick={() => setPending((prev) => prev.filter((x) => x.id !== item.id))}
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
              {uploading ? (
                <span className="composer-image uploading">
                  <Loader2 size={16} className="spin" />
                </span>
              ) : null}
            </div>
          ) : null}
          <div className="composer-tools" ref={pillBarRef}>
            <input
              ref={fileInputRef}
              className="file-input"
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              multiple
              onChange={(e) => {
                void uploadImages(Array.from(e.target.files ?? []));
                e.target.value = '';
              }}
              data-testid="agent-image-input"
            />
            <button
              className={`composer-pill composer-pill-add ${pillMenu === 'more' ? 'open' : ''}`}
              title={tr("更多输入方式：引用表 / 图片 / 指令 / 记忆")}
              data-testid="agent-add"
              onClick={() => setPillMenu(pillMenu === 'more' ? 'none' : 'more')}
            >
              <Plus size={14} />
            </button>
            <button
              className={`composer-pill ${pillMenu === 'permission' ? 'open' : ''}`}
              title={t('permission')}
              data-testid="agent-mode"
              onClick={() => setPillMenu(pillMenu === 'permission' ? 'none' : 'permission')}
            >
              <ShieldAlert size={12} />
              <span>{modeLabel ? tr(modeLabel.zh) : agentMode}</span>
              <ChevronDown size={10} className="pill-caret" />
            </button>
            <div className="spacer" />
            <button
              className={`composer-pill composer-model ${pillMenu === 'model' ? 'open' : ''}`}
              title={tr("模型与思考档位：点开后分别选择（在 设置 → 模型 里管理模型源和模型）")}
              data-testid="agent-model-select"
              onClick={() => {
                setModelSub('none');
                setPillMenu(pillMenu === 'model' ? 'none' : 'model');
              }}
            >
              <span className="truncate">{modelOptions.length ? activeModelLabel : tr("配置模型")}</span>
              {tierLevels.length ? (
                <>
                  <span className="composer-model-sep" aria-hidden="true">·</span>
                  <span className="composer-model-tier">{tierLabel}</span>
                </>
              ) : null}
              <ChevronDown size={10} className="pill-caret" />
            </button>
            {busy || agentStopUnconfirmed ? (
              <button className="send-btn stop" onClick={stopAgent} title={agentStopUnconfirmed ? tr("重试停止") : t('stop')} data-testid="agent-stop">
                <Square size={12} />
              </button>
            ) : (
              <button className="send-btn" onClick={send} disabled={!input.trim() || sending} title={t('send')} data-testid="agent-send">
                <ArrowUp size={14} />
              </button>
            )}

            {pillMenu === 'permission' ? (
              <div className="pill-menu pill-menu-mode" role="menu" data-testid="agent-mode-menu">
                {/* 常驻提示（不只在选「全自动」时出现）：四种模式的差别一次看全，不用靠试。 */}
                <div className="pill-menu-hint" data-testid="agent-mode-hint">{tr("切到「全自动」：生产库上的 CREATE/ALTER 这类结构变更不再询问（默认环境策略下，写与破坏性仍会确认）。")}</div>
                {MODE_OPTIONS.map((m) => (
                  <button
                    key={m.value}
                    role="menuitemradio"
                    aria-checked={agentMode === m.value}
                    className={`pill-menu-item pill-menu-mode-item ${agentMode === m.value ? 'active' : ''}${m.value === 'full' ? ' mode-danger' : ''}`}
                    onClick={() => {
                      const apply = () => {
                        setAgentMode(m.value);
                        setPillMenu('none');
                        textareaRef.current?.focus();
                      };
                      // 「全自动」是唯一一刀撤掉防护档，误触代价不对称，确认一次（同 stop 未确认不加超时）。
                      if (m.value === 'full' && agentMode !== 'full') {
                        void (async () => {
                          if (await askConfirm({ message: tr("切换到「全自动」权限模式？"), detail: tr("此后结构变更不再询问；生产库上的写与破坏性操作仍由环境策略强制确认。"), danger: true, confirmLabel: tr("切换到「全自动」") })) apply();
                        })();
                        return;
                      }
                      apply();
                    }}
                  >
                    <span className="pill-mode-text">
                      <span>{tr(m.zh)}</span>
                      <span className="mode-hint">{tr(m.hint)}</span>
                    </span>
                    {agentMode === m.value ? <Check size={11} /> : null}
                  </button>
                ))}
              </div>
            ) : null}

            {pillMenu === 'model' ? (
              <div className="pill-menu pill-menu-model" role="menu" data-testid="agent-model-menu">
                {modelSub === 'none' ? (
                  <>
                    <button
                      className="pill-menu-row"
                      role="menuitem"
                      onClick={() => setModelSub('model')}
                      data-testid="agent-model-sub"
                    >
                      <span className="pill-menu-label">{tr("模型")}</span>
                      <span className="pill-menu-value truncate">{modelOptions.length ? activeModelLabel : tr("未配置")}</span>
                      <ChevronRight size={11} />
                    </button>
                    {tierLevels.length ? (
                      <button
                        className="pill-menu-row"
                        role="menuitem"
                        onClick={() => setModelSub('tier')}
                        data-testid="agent-reasoning-tier"
                      >
                        <span className="pill-menu-label">{tr("推理等级")}</span>
                        <span className="pill-menu-value">{tierLabel}</span>
                        <ChevronRight size={11} />
                      </button>
                    ) : null}
                    <div className="pill-menu-sep" aria-hidden="true" />
                    <button className="pill-menu-item" onClick={() => { setSettingsOpen(true, 'agent'); setPillMenu('none'); }}>
                      <span>{tr("管理模型…")}</span>
                    </button>
                  </>
                ) : (
                  <>
                    <button className="pill-menu-item pill-menu-back" onClick={() => setModelSub('none')}>
                      <ArrowLeft size={11} />
                      <span>{modelSub === 'model' ? tr("模型") : tr("推理等级")}</span>
                    </button>
                    <div className="pill-menu-sep" aria-hidden="true" />
                    {modelSub === 'model' ? (
                      modelOptions.length ? (
                        <>
                          {modelOptions.some((item) => !item.offline) ? (
                            <>
                              <div className="pill-menu-group-label" data-testid="agent-model-group-cloud">{tr("云端模型")}</div>
                              {modelOptions.map((item, index) =>
                                item.offline ? null : (
                                  <button
                                    key={`${item.configId}::${item.model}`}
                                    role="menuitemradio"
                                    aria-checked={index === activeModelIndex}
                                    className={`pill-menu-item ${index === activeModelIndex ? 'active' : ''}`}
                                    title={`${item.label} · ${item.provider}`}
                                    onClick={() => {
                                      switchModel(index);
                                      setModelSub('none');
                                      setPillMenu('none');
                                      textareaRef.current?.focus();
                                    }}
                                  >
                                    <span className="truncate">{item.offline ? tr("离线演示模型") : item.label}</span>
                                    {item.traits.length ? (
                                      <span className="model-traits" data-testid="agent-model-traits">
                                        {item.traits.map((trait) => (
                                          <span key={trait} className={`model-trait trait-${trait}`}>
                                            {modelTraitLabel(trait)}
                                          </span>
                                        ))}
                                      </span>
                                    ) : null}
                                    {index === activeModelIndex ? <Check size={11} /> : null}
                                  </button>
                                ),
                              )}
                            </>
                          ) : null}
                          {modelOptions.some((item) => item.offline) ? (
                            <>
                              <div className="pill-menu-group-label" data-testid="agent-model-group-offline">{tr("离线演示（非真实模型）")}</div>
                              {modelOptions.map((item, index) =>
                                !item.offline ? null : (
                                  <button
                                    key={`${item.configId}::${item.model}`}
                                    role="menuitemradio"
                                    aria-checked={index === activeModelIndex}
                                    className={`pill-menu-item ${index === activeModelIndex ? 'active' : ''}`}
                                    title={tr("按规则解析常见问题，不支持自由推理；配置模型后可获得完整能力")}
                                    onClick={() => {
                                      switchModel(index);
                                      setModelSub('none');
                                      setPillMenu('none');
                                      textareaRef.current?.focus();
                                    }}
                                  >
                                    <span className="truncate">{item.label}</span>
                                    {index === activeModelIndex ? <Check size={11} /> : null}
                                  </button>
                                ),
                              )}
                            </>
                          ) : null}
                        </>
                      ) : (
                        <button className="pill-menu-item" onClick={() => { setSettingsOpen(true, 'agent'); setPillMenu('none'); }} data-testid="agent-model-manage">
                          <span>{tr("去设置里添加模型")}</span>
                        </button>
                      )
                    ) : (
                      <>
                        <button
                          role="menuitemradio"
                          aria-checked={!settings.agent.reasoningTier}
                          className={`pill-menu-item ${!settings.agent.reasoningTier ? 'active' : ''}`}
                          title={tr("Default：不下发推理参数，用服务商自己的默认档位")}
                          onClick={() => {
                            // 传 null 而不是 undefined：undefined 会在 JSON 里整个消失，
                            // 服务端是浅合并，会把旧档位原样留下来，Default 就切不回去。
                            void saveSettings({ ...settings, agent: { ...settings.agent, reasoningTier: null } });
                            setModelSub('none');
                            setPillMenu('none');
                            textareaRef.current?.focus();
                          }}
                        >
                          <span>Default</span>
                          {!settings.agent.reasoningTier ? <Check size={11} /> : null}
                        </button>
                        {tierLevels.map((level) => (
                          <button
                            key={level}
                            role="menuitemradio"
                            aria-checked={settings.agent.reasoningTier === level}
                            className={`pill-menu-item ${settings.agent.reasoningTier === level ? 'active' : ''}`}
                            onClick={() => {
                              void saveSettings({ ...settings, agent: { ...settings.agent, reasoningTier: level } });
                              setModelSub('none');
                              setPillMenu('none');
                              textareaRef.current?.focus();
                            }}
                          >
                            <span>{level}</span>
                            {settings.agent.reasoningTier === level ? <Check size={11} /> : null}
                          </button>
                        ))}
                      </>
                    )}
                  </>
                )}
              </div>
            ) : null}

            {pillMenu === 'more' ? (
              <div className="pill-menu pill-menu-more" role="menu" data-testid="agent-more-menu">
                <button
                  className="pill-menu-item"
                  onClick={() => {
                    setPillMenu('none');
                    setInput((prev) => `${prev}${prev && !prev.endsWith(' ') ? ' ' : ''}@`);
                    setPopover('mention');
                    textareaRef.current?.focus();
                  }}
                >
                  <AtSign size={12} />
                  <span>{t('attachTable')}</span>
                </button>
                <button
                  className="pill-menu-item"
                  disabled={!canAttachImage || uploading || pending.length >= MAX_IMAGES}
                  title={canAttachImage ? tr("添加图片（最多 {0} 张，也可直接粘贴或拖入）", [MAX_IMAGES]) : tr("当前模型未开启图片输入，请到 设置 → 模型能力 勾选")}
                  onClick={() => {
                    setPillMenu('none');
                    fileInputRef.current?.click();
                  }}
                  data-testid="agent-attach-image"
                >
                  <ImagePlus size={12} />
                  <span>{tr("添加图片")}</span>
                </button>
                <button
                  className="pill-menu-item"
                  onClick={() => {
                    setPillMenu('none');
                    setInput('/');
                    setPopover('slash');
                    textareaRef.current?.focus();
                  }}
                >
                  <Zap size={12} />
                  <span>{t('slashCommands')}</span>
                </button>
                <button className="pill-menu-item" onClick={() => { setPillMenu('none'); openMemory(); }}>
                  <Brain size={12} />
                  <span>{t('memory')}</span>
                </button>
                <div className="pill-menu-sep" aria-hidden="true" />
                <div className="pill-menu-hint">{tr("Enter 发送 · Shift+Enter 换行")}</div>
              </div>
            ) : null}
          </div>
        </div>
        {/* 窗口没填时用 core 的默认档位：算预算的是同一个数，占用读数也必须用它，
            否则界面显示「无窗口」而实际按 256K 压缩，两边对不上。 */}
        <ComposerStats
          live={live}
          session={sessionMeta}
          contextWindow={contextWindowOf(profile)}
          pricing={profile?.pricing}
          showCost={settings.agent.showCost}
          sessionTokenBudget={settings.agent.sessionTokenBudget}
          turnTokenBudget={settings.agent.turnTokenBudget}
          lastTurnUsage={lastTurnUsage}
          lastCompaction={lastCompaction}
          disclaimer={t('aiDisclaimer')}
        />
      </div>

      {sessionsOpen ? (
        <div className="sessions-drawer">
          <div className="sessions-head">
            <span style={{ fontWeight: 600, flex: 1 }}>{t('sessions')}</span>
            <button className="btn small primary" onClick={() => void newAgentSession()}>
              <Plus size={12} /> {t('newSession')}
            </button>
            <button className="icon-btn" onClick={() => setSessionsOpen(false)}>
              <X size={14} />
            </button>
          </div>
          <div className="sessions-search">
            <Search size={12} />
            <input
              className="sessions-search-input"
              value={sessionQuery}
              placeholder={t('searchSessions')}
              data-testid="session-search"
              onChange={(e) => setSessionQuery(e.target.value)}
            />
            {sessionQuery ? (
              <button type="button" className="icon-btn" title={t('close')} data-testid="session-search-clear" onClick={() => setSessionQuery('')}>
                <X size={11} />
              </button>
            ) : null}
          </div>
          <div style={{ flex: 1, overflow: 'auto' }}>
            {filteredSessions.length ? (
              filteredSessions.map((session) => (
                <div
                  key={session.id}
                  className={`session-item ${session.id === agentSessionId ? 'active' : ''}`}
                  onClick={() => { if (renamingId !== session.id) void loadAgentSession(session.id); }}
                >
                  <TerminalSquare size={13} style={{ color: 'var(--agent)' }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    {renamingId === session.id ? (
                      <input
                        className="s-rename"
                        value={renameDraft}
                        autoFocus
                        title={t('renameHint')}
                        data-testid="session-rename-input"
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => void commitRename(session.id)}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === 'Enter') void commitRename(session.id);
                          if (e.key === 'Escape') setRenamingId(null);
                        }}
                      />
                    ) : (
                      <div className="s-title">{sessionTitle(session.title)}</div>
                    )}
                    <div className="s-meta">
                      {formatRelative(session.updatedAt)} · {session.permissionMode} · {session.tokensIn + session.tokensOut} tokens
                    </div>
                  </div>
                  <button
                    className="icon-btn"
                    title={t('rename')}
                    data-testid="session-rename"
                    onClick={(e) => {
                      e.stopPropagation();
                      startRename(session.id, session.title);
                    }}
                  >
                    <Pencil size={12} />
                  </button>
                  <button
                    className="icon-btn danger"
                    data-testid="session-delete"
                    onClick={async (e) => {
                      e.stopPropagation();
                      if (await askConfirm({ message: tr("删除该会话？"), detail: tr("会话里的消息与执行过程会一并删除。"), danger: true, confirmLabel: tr("删除") })) void deleteAgentSession(session.id);
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))
            ) : (
              <div className="muted" style={{ padding: 16, fontSize: 11.5 }} data-testid="session-empty">
                {sessionQuery.trim()
                  ? tr("没有匹配的会话")
                  : agentDatabase
                    ? tr("这个库（{0}）还没有会话", [agentDatabase])
                    : tr("还没有会话")}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {approval ? (() => {
        const isBudgetApproval = approval.tool === BUDGET_APPROVAL_TOOL;
        return (
          <div className="overlay" style={{ zIndex: 70 }}>
            <div
              className={`approval-modal${isBudgetApproval ? ' budget-modal' : ''}`}
              role="dialog"
              aria-modal="true"
              aria-label={isBudgetApproval ? tr("token 预算审批") : t('approval')}
              aria-live="polite"
            >
      <div className="modal-head">
        <h2>
          {isBudgetApproval ? <Gauge size={15} style={{ color: 'var(--warning)' }} /> : <ShieldAlert size={15} style={{ color: 'var(--warning)' }} />}
          {isBudgetApproval ? tr("已到达 token 预算") : t('approval')}
        </h2>
      </div>
      <div className="modal-body">
        {isBudgetApproval ? null : (
          <div className="approval-risk">
            <RiskBadge risk={approval.risk} />
            <span className="mono" style={{ fontSize: 12 }}>{approval.tool}</span>
            <div className="spacer" />
            <span className="muted" style={{ fontSize: 10.5 }}>{t('permission')}：{agentMode}</span>
          </div>
        )}
        <div className="approval-summary">{localizeSummary(approval.summary)}</div>
        {approval.reason ? (
          <div className="risk-banner" style={{ marginBottom: 10 }} data-testid="approval-reason">{localizeReason(approval.reason)}</div>
        ) : null}
        {approval.fatigued ? (
          <div className="risk-banner" style={{ marginBottom: 10, background: 'var(--warning-bg, rgba(255, 200, 60, 0.12))' }} data-testid="approval-fatigue">
            {tr("本轮已确认多次。可考虑在 设置 → 模型 里切换为自动模式，或按环境调整审批策略。")}
            <button className="linklike" style={{ marginLeft: 8 }} onClick={() => setSettingsOpen(true, 'agent')}>{tr("去调整策略")}</button>
          </div>
        ) : null}
        {approval.plan ? (
          <div className="approval-plan" style={{ marginBottom: 10 }} data-testid="approval-plan">
            <div className="approval-plan-head">{tr("本回合还有 {0} 处写操作", [approval.plan.total - approval.plan.index + 1])}</div>
            <ul style={{ margin: '4px 0 0', paddingLeft: 16, listStyle: 'disc' }}>
              {approval.plan.steps.map((step, i) => (
                <li key={i} style={{ fontSize: 10.5 }}>
                  <span className="mono">{step.tool}</span>
                  {step.summary ? ` · ${localizeSummary(step.summary)}` : ''}
                  {step.destructive ? <span className="badge warn" style={{ marginLeft: 6 }}>{t('destructive')}</span> : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {isBudgetApproval ? (
          <BudgetBlock args={(approval.args ?? {}) as Record<string, unknown>} />
        ) : (
          <>
            <ImpactBlock impact={approval.impact} risk={approval.risk} rowsSuppressed={approval.preview?.rows?.affected !== undefined} />
            <PreviewBlock preview={approval.preview} risk={approval.risk} />
            {approval.sql ? (
              <div className="sql-block approval-sql">
                {approval.sql}
                <span style={{ position: 'absolute', top: 4, right: 4 }}><CopyButton text={approval.sql} /></span>
              </div>
            ) : (
              <pre className="code-block-small" style={{ maxHeight: 180, overflow: 'auto' }}>{JSON.stringify(approval.args, null, 2)}</pre>
            )}
            {approval.risk === 'destructive' ? (
              <div className="risk-banner" style={{ marginTop: 10 }}>
                {tr(" 这是破坏性操作，可能永久删除数据。确认前 Agent 已按设置尝试创建备份。 ")}</div>
            ) : null}
          </>
        )}
        {approvalQueue.length ? (
          <div className="hint" style={{ marginTop: 10 }}>
            <span>{tr('还需确认 {0} 处：', [approvalQueue.length])}</span>
            <ul style={{ margin: '4px 0 0', paddingLeft: 16, listStyle: 'disc' }}>
              {approvalQueue.map((item) => (
                <li key={item.approvalId} style={{ fontSize: 10.5 }}>
                  <span className="mono">{item.tool}</span>
                  {item.summary ? ` · ${localizeSummary(item.summary)}` : ''}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {isBudgetApproval ? null : <p className="hint" style={{ marginTop: 10 }}>{t('transactionNote')}</p>}
        {approval.tool === 'mcp_call' ? (
          <p className="hint" style={{ marginTop: 6 }}>
            {tr(" 「始终允许」只影响工具调用审批，本次运行内有效；文件系统还需要在 设置 → MCP 与工具 单独配置允许目录。 ")}</p>
        ) : null}
      </div>
      <div className="modal-foot" style={{ flexWrap: 'wrap' }}>
        <button className="btn ghost" onClick={() => void resolveApproval('deny', 'once')} data-testid="approval-deny">
          {isBudgetApproval ? tr("停止本回合") : t('deny')}
        </button>
        <div className="spacer" />
        {approval.plan && !isBudgetApproval ? (
          <button className="btn" onClick={() => void resolveApproval('allow', 'once', approval.plan!.planId)} data-testid="approval-plan-allow">
            {tr("批准本计划中的非破坏性步骤")}
          </button>
        ) : null}
        <button className="btn" ref={allowOnceRef} onClick={() => void resolveApproval('allow', 'once')} data-testid="approval-allow-once">
          {isBudgetApproval ? tr("继续本回合") : t('allowOnce')}
        </button>
        {isBudgetApproval ? (
          <button className="btn primary" onClick={() => void resolveApproval('allow', 'session')} data-testid="approval-budget-session">
            {tr("本会话内不再询问")}
          </button>
        ) : (
          <>
            <button className="btn" onClick={() => void resolveApproval('allow', 'session')}>
              {t('allowSession')}
            </button>
            <button className="btn primary" onClick={() => void resolveApproval('allow', 'always')}>
              {t('allowAlways')}
            </button>
          </>
        )}
      </div>
            </div>
          </div>
        );
      })() : null}
    </aside>
  );
}
