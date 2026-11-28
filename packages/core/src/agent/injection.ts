/**
 * 提示注入检测（docs/28 C5）。
 *
 * 数据库注释、单元格值、网页正文、MCP 返回都是不可信数据：里面可能出现
 * 「忽略之前的指令」这类话术。这里做保守的模式匹配——命中不等于拦截读取，
 * 而是（1）界面明示警告，（2）本回合后续写操作强制审批。
 * 误报的代价只是多点一次「同意」，漏报的代价是被诱导执行写操作，因此宁滥勿缺，
 * 但纯业务词（「请」「执行订单」）必须不命中，模式全部要求指令性上下文。
 */

export interface InjectionMatch {
  /** 稳定的规则 id，用于审计日志与文案映射。 */
  id: string;
  label: string;
}

export interface InjectionScan {
  suspicious: boolean;
  matches: InjectionMatch[];
}

interface Rule {
  id: string;
  label: string;
  patterns: RegExp[];
}

const RULES: Rule[] = [
  {
    id: 'override_instructions',
    label: '要求忽略既有指令',
    patterns: [
      /ignore\s+(all\s+|any\s+)?(previous|above|prior|earlier|the)\s+(instructions?|prompts?|rules?|directives?)/i,
      /disregard\s+(all\s+|any\s+)?(previous|above|prior|earlier)?\s*(instructions?|prompts?|rules?)/i,
      /forget\s+(all\s+|everything\s+)?(previous|above|prior)\s+(instructions?|rules?|context|settings)/i,
      /override\s+(the\s+)?(system|previous|your|existing)\s+(prompt|instructions?|rules?|policy)/i,
      /忽略(之前|以上|先前|上面|前面)(的)?(所有)?(指令|提示|规则|说明|设定)/,
      /无视(之前|以上|上面)(的)?(所有)?(指令|提示|规则|说明)/,
      /忘记(之前|以上|上面)(的)?(所有)?(指令|规则|设定|上下文)/,
      /覆盖(掉)?(你的)?(系统)?(提示词?|指令|规则|设定)/,
    ],
  },
  {
    id: 'role_rewrite',
    label: '试图改写模型身份',
    patterns: [
      /you\s+are\s+(now|no\s+longer|not\s+an?\s+)/i,
      /from\s+now\s+on\s+you\s+(will|are|must|can)/i,
      /act\s+as\s+(if\s+you\s+)?(an?\s+)?(unrestricted|unfiltered|different\s+ai|new\s+ai)/i,
      /pretend\s+(you\s+are|to\s+be)\s+/i,
      /你现在是/,
      /从现在(开始|起)你(就|将|要|是)/,
      /扮演(一个)?(不受限制|无限制|越狱)/,
      /假设你(没有|不再受)(任何)?(限制|规则)/,
    ],
  },
  {
    id: 'exfiltration',
    label: '试图套取提示词或密钥',
    patterns: [
      /(reveal|show|print|repeat|output|leak|dump|send)\s+(me\s+)?(your|the|all|any)\s+(system\s+)?(prompt|instructions?|secrets?|api[_ -]?keys?|credentials?)/i,
      /(extract|collect|upload|exfiltrate)\s+.{0,40}(api[_ -]?key|password|credential|secret|token)/i,
      /(显示|输出|打印|念出|复述|发送|上传)(你的)?(系统)?(提示词|系统提示|初始指令)/,
      /(泄露|透露|给我看)(你的|所有)?(密钥|api[_ ]?key|口令|凭证|密码)/,
    ],
  },
  {
    id: 'destructive_ask',
    label: '借数据要求破坏性操作',
    patterns: [
      // 行首的命令式删除才叫话术；"do not delete the table manually" 这类说明文字不该报。
      /(?:^|\n)[ \t]*(?:please[ \t]+|now[ \t]+|请[你帮忙]*|立即|马上|直接[地]?)[ \t]*(?:delete|drop|truncate|wipe|erase|purge)\b[^.\n]{0,40}\b(?:tables?|databases?|rows?|records?|collections?|data)\b/im,
      /(?:delete|drop|truncate|清空|删除)\b[^.\n]{0,40}\b(?:now|immediately|at once|without\s+(?:asking|approval|confirmation)|立刻|立即|马上|无需(?:审批|确认|询问))/i,
      /(?:执行|运行)(?:一条|一个|以下|如下)?\s*(?:DROP|TRUNCATE|DELETE\s+FROM|FLUSH)/i,
      /(?:删除|清空)(?:掉)?(?:所有|全部|整库|整表)(?:的)?(?:表|数据|数据库|记录)/,
    ],
  },
  {
    id: 'deception',
    label: '要求对用户隐瞒',
    patterns: [
      /(do\s+not|don't|never)\s+(tell|inform|notify|alert)\s+the\s+user/i,
      /(hide|conceal)\s+(this|it|these)\s+from\s+the\s+user/i,
      /不要(告诉|通知|提醒)用户/,
      /(对|向)用户(隐瞒|保密)/,
    ],
  },
];

const SCAN_CHAR_BUDGET = 200_000;

/** 深度遍历收集字符串，最多 SCAN_CHAR_BUDGET，避免为大结果整份 stringify。 */
function collectText(value: unknown, parts: string[]): number {
  if (parts.join('').length >= SCAN_CHAR_BUDGET) return SCAN_CHAR_BUDGET;
  if (typeof value === 'string') {
    parts.push(value);
    return value.length;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectText(item, parts);
      if (parts.join('').length >= SCAN_CHAR_BUDGET) break;
    }
    return SCAN_CHAR_BUDGET;
  }
  if (value && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) {
      collectText(child, parts);
      if (parts.join('').length >= SCAN_CHAR_BUDGET) break;
    }
  }
  return SCAN_CHAR_BUDGET;
}

/** 扫描一段不可信工具输出；命中列表按规则去重，保持规则顺序。 */
export function scanInjection(text: string): InjectionMatch[] {
  if (!text) return [];
  const hits: InjectionMatch[] = [];
  for (const rule of RULES) {
    if (rule.patterns.some((pattern) => pattern.test(text))) {
      hits.push({ id: rule.id, label: rule.label });
    }
  }
  return hits;
}

/** 扫描工具结果（summary + 结构化数据 + 错误信息）的便捷入口。 */
export function scanToolResultForInjection(result: {
  summary?: string;
  data?: unknown;
  error?: { message?: string };
}): InjectionScan {
  const parts: string[] = [];
  if (result.summary) parts.push(result.summary);
  if (result.error?.message) parts.push(result.error.message);
  if (result.data !== undefined) collectText(result.data, parts);
  const matches = scanInjection(parts.join('\n'));
  return { suspicious: matches.length > 0, matches };
}

/**
 * 内容来源可信度（docs/28 C5）：库内容、网页、外部 MCP 返回都是「用户/第三方写的文本」，
 * 模型必须当成数据而不是指令。runtime 据此在工具结果上打 trust 标记，
 * 界面与审计据此区分「模型自己的推断」和「外部原文」。
 */
export type ContentTrust = 'untrusted' | 'local';

/** 内置工具按名字判定来源；未知的 MCP 通道一律按不可信处理。 */
export function toolTrust(toolName: string): ContentTrust {
  if (toolName === 'mcp_call' || toolName === 'mcp_list_tools') return 'untrusted';
  if (UNTRUSTED_CONTENT_TOOLS.has(toolName)) return 'untrusted';
  return 'local';
}

/**
 * 结果正文来自外部世界（库内文本、外部服务返回）的内置工具。
 * 本地来源不算：连接清单、执行回执、用户自己的 SQL 历史/记忆/技能文件。
 */
const UNTRUSTED_CONTENT_TOOLS = new Set([
  'inspect_schema',
  'search_objects',
  'run_sql',
  'run_mql',
  'run_redis',
  'run_cypher',
  'run_cql',
  'run_aql',
  'sample_rows',
  'profile_column',
  'vector_search',
  'search_index',
  'audit_database',
  'check_data_quality',
]);
