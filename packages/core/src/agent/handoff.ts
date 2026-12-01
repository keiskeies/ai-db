import { classifySql } from '../sql/classify';
import { estimateTokens } from './tokens';
import type { Engine } from '../types';
import type { ProviderMessage, ToolCall } from './types';

/**
 * 交接式摘要（C3 第二层 + C8 滚动会话摘要）的**表示层**。
 *
 * 这里没有模型调用：runtime 不能依赖服务商，宿主才有 provider。于是分工是
 * 「core 出规格与确定性事实，宿主做一次模型调用」。于是不变量 6 才落得实：
 * 摘要失败时回落的路径与第一层机械压缩字节一致——本模块压根不接触网络。
 *
 * 两条红线：
 *  - 提示词固定字段、不带版本号（理由见 HANDOFF_PROMPT_HEAD 的注释）；
 *  - 代码能算出来的事实（表名、SQL、计划、写操作）由代码拼，模型只补「结论/口径/弯路」，
 *    且模型那段的字段标题由代码强制写回。模型自由散文里「哪个数字属于哪个口径」最容易丢。
 */

/** 摘要自身也要花 token：给它的预算按目标行占用的一部分算。 */
export const HANDOFF_SHARE = 0.18;
export const HANDOFF_MIN_TOKENS = 600;
export const HANDOFF_MAX_TOKENS = 1800;

export function handoffTokenBudget(targetTokens: number): number {
  return Math.min(HANDOFF_MAX_TOKENS, Math.max(HANDOFF_MIN_TOKENS, Math.round(targetTokens * HANDOFF_SHARE)));
}

/** 滚动会话摘要进 system 的额度：比交接摘要小，它每回合都在，不能反过来挤掉 schema。 */
export const SESSION_SUMMARY_SHARE = 0.08;
export const SESSION_SUMMARY_MIN_TOKENS = 300;
export const SESSION_SUMMARY_MAX_TOKENS = 900;

export function sessionSummaryTokenBudget(targetTokens: number): number {
  return Math.min(SESSION_SUMMARY_MAX_TOKENS, Math.max(SESSION_SUMMARY_MIN_TOKENS, Math.round(targetTokens * SESSION_SUMMARY_SHARE)));
}

/**
 * 固定字段摘要提示词（docs/32 §C3-2 原文，字段清单硬编码）。
 *
 * 不写版本号、不随文案改动而变化：Anthropic 明确提醒「频繁变更压缩提示词会使已有摘要
 * 失效」。这跟缓存前缀是同一件事——改了定义，存量会话已有的摘要读法就变了。
 */
export const HANDOFF_PROMPT_HEAD = [
  'You are performing a CONTEXT CHECKPOINT COMPACTION. Write a handoff note for the',
  'LLM that will resume this database-analysis session; it must continue without',
  're-asking anything already settled here.',
  '',
  'Sections (use these exact headings, omit a section only if genuinely empty):',
  'GOAL      — what the user asked for, in their words.',
  'CALIBER   — every settled metric definition: numerator/denominator, filters,',
  '            time range, currency/tax basis. Quote the definition, do not paraphrase numbers.',
  'KEY FIGURES — each number with the SQL that produced it. Never state a number bare.',
  'WRITES    — every write/DDL already executed (tool + target). The next LLM must not repeat them.',
  'DEAD ENDS — approaches tried and rejected, with the reason.',
  'OPEN      — what remains, as explicit next steps.',
  '',
  'Rules:',
  '- Name tables, columns and connections explicitly. Never say "the table" or "the query".',
  '- Do NOT copy result rows or JSON into the note; a number belongs to KEY FIGURES with its SQL.',
  '- Do not open or close with narrative ("In this conversation", "Finally"). It is a mid-conversation checkpoint.',
  '- Keep under {budget} tokens. Prefer dropping DEAD ENDS prose over dropping any CALIBER or WRITES line.',
].join('\n');

/** 兜底要求：模型若漏了字段标题，代码补回去；多余段落丢掉。 */
const HANDOFF_HEADS = ['GOAL', 'CALIBER', 'KEY FIGURES', 'WRITES', 'DEAD ENDS', 'OPEN'] as const;

/** 模型还得到一条与机械兜底同构的骨架（事实部分已填好，只需补结论/口径/弯路）。 */
export function handoffSkeletonPrompt(facts: string): string {
  return `${HANDOFF_PROMPT_HEAD}\n\nThe deterministic facts are already listed below. Fill in each section from them; do not invent numbers.\n\n${facts}`;
}

function planItemsOf(call: ToolCall): Array<{ text: string; status: string }> {
  const items = Array.isArray(call.args?.items) ? (call.args?.items as unknown[]) : [];
  const out: Array<{ text: string; status: string }> = [];
  for (const raw of items) {
    const item = raw as Record<string, unknown> | undefined;
    const text = typeof item?.text === 'string' ? item.text.trim() : '';
    if (!text) continue;
    const status = item?.status === 'done' || item?.status === 'doing' ? item.status : 'todo';
    out.push({ text, status });
  }
  return out;
}

/** 从降级信封 / 原始信封的 data 里尽量读出 SQL：取不到就不谎称查过。 */
function sqlFromEnvelope(data: Record<string, unknown> | undefined): string {
  const args = data?.args as Record<string, unknown> | undefined;
  for (const source of [args, data]) {
    if (!source) continue;
    for (const key of ['sql', 'query', 'command']) {
      const raw = source[key];
      if (typeof raw === 'string' && raw.trim()) return raw.trim();
    }
  }
  return '';
}

interface Facts {
  tables: Set<string>;
  sqls: string[];
  writes: string[];
  deadEnds: string[];
  /** callId → 那次 update_plan 的计划条目，取最后一次。 */
  plans: Array<{ text: string; status: string }>;
}

function collectFacts(messages: ProviderMessage[], engine?: Engine): Facts {
  const facts: Facts = { tables: new Set(), sqls: [], writes: [], deadEnds: [], plans: [] };
  const addSql = (sql: string): void => {
    if (!sql) return;
    if (!facts.sqls.includes(sql)) facts.sqls.push(sql);
    const kind = classifySql(sql, engine).kind;
    if (kind === 'write' || kind === 'destructive' || kind === 'ddl') {
      if (!facts.writes.includes(sql)) facts.writes.push(sql);
    }
  };
  for (const message of messages) {
    if (message.role === 'assistant' && message.toolCalls?.length) {
      for (const call of message.toolCalls) {
        if (call.name === 'update_plan') {
          const items = planItemsOf(call);
          if (items.length) facts.plans = items;
          continue;
        }
        const argSql = typeof call.args?.sql === 'string' ? call.args.sql.trim() : '';
        if (argSql) {
          addSql(argSql);
          for (const table of sqlTables(argSql)) facts.tables.add(table);
        }
      }
      continue;
    }
    if (message.role !== 'tool') continue;
    const envelope = parseToolEnvelope(message.content);
    if (!envelope) continue;
    const sql = sqlFromEnvelope(envelope.data);
    if (sql) addSql(sql);
    if (envelope.ok === false) {
      const reason = typeof envelope.error === 'string' && envelope.error.trim()
        ? envelope.error
        : typeof envelope.summary === 'string' ? envelope.summary : '';
      const text = oneLine(reason, 200);
      if (text && !facts.deadEnds.includes(text)) facts.deadEnds.push(text);
    }
  }
  return facts;
}

function parseToolEnvelope(content: unknown): { ok?: boolean; summary?: unknown; error?: unknown; data?: Record<string, unknown> } | undefined {
  if (typeof content !== 'string' || !content.trim().startsWith('{')) return undefined;
  const parse = (slice: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(slice) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };
  const text = content.trim();
  const envelope = parse(text) ?? (() => {
    const last = text.lastIndexOf('}');
    return last > 0 ? parse(text.slice(0, last + 1)) : undefined;
  })();
  return envelope as ReturnType<typeof parseToolEnvelope>;
}

/** 跨语句类型抽目标表：extractTableRef 只认 FROM，写类语句会抽空。 */
function sqlTables(sql: string): string[] {
  const out = new Set<string>();
  const patterns: RegExp[] = [
    /\bFROM\s+(?:ONLY\s+)?([`"[\]\w.$:]+)/gi,
    /\bUPDATE\s+(?:ONLY\s+)?([`"[\]\w.$:]+)/gi,
    /\bINSERT\s+(?:INTO\s+)?(?:ONLY\s+)?([`"[\]\w.$:]+)/gi,
    /\bDELETE\s+FROM\s+(?:ONLY\s+)?([`"[\]\w.$:]+)/gi,
    /\bJOIN\s+([`"[\]\w.$:]+)/gi,
    /\bTRUNCATE\s+(?:TABLE\s+)?([`"[\]\w.$:]+)/gi,
    /\bALTER\s+TABLE\s+([`"[\]\w.$:]+)/gi,
  ];
  for (const re of patterns) {
    for (const match of sql.matchAll(re)) {
      const name = (match[1] ?? '').replace(/[`"\[\]]/g, '');
      if (name) out.add(name);
    }
  }
  return [...out];
}

function oneLine(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 代码拼出的确定性事实清单——兜底用，也是喂给模型的素材。 */
export function deterministicFacts(messages: ProviderMessage[], engine?: Engine): string {
  const facts = collectFacts(messages, engine);
  const lines: string[] = [];
  if (facts.tables.size) lines.push(`CALIBER:\n  - TABLES: ${[...facts.tables].slice(0, 24).join(', ')}`);
  if (facts.sqls.length) lines.push(`CALIBER:\n${facts.sqls.slice(0, 12).map((s) => `  - ${oneLine(s, 300)}`).join('\n')}`);
  if (facts.writes.length) lines.push(`WRITES:\n${facts.writes.slice(0, 8).map((s) => `  - ${oneLine(s, 300)}`).join('\n')}`);
  if (facts.deadEnds.length) lines.push(`DEAD ENDS:\n${facts.deadEnds.slice(0, 8).map((s) => `  - ${s}`).join('\n')}`);
  if (facts.plans.length) lines.push(`OPEN:\n${facts.plans.map((p) => `  - [${p.status}] ${oneLine(p.text, 160)}`).join('\n')}`);
  return collapseSections(lines.join('\n'));
}

/** 同一节可能被分几次写出，合并成一个标题，免得兜底文本自己长得乱七八糟。 */
function collapseSections(body: string): string {
  const map = new Map<string, string[]>();
  let current = '';
  for (const raw of body.split('\n')) {
    const head = sectionHead(raw);
    if (head) {
      current = head.name;
      if (head.rest) push(map, head.name, head.rest);
      continue;
    }
    if (current) push(map, current, raw.trim());
    else push(map, 'CALIBER', raw.trim());
  }
  return HANDOFF_HEADS.filter((name) => (map.get(name) ?? []).length)
    .map((name) => `${name}:\n${(map.get(name) ?? []).join('\n')}`)
    .join('\n');
}

/**
 * 行首的固定字段标题（模型写法与代码骨架都认）。
 * 认不出的（模型自由加了小节）不改写，交给上层丢段落。
 */
function sectionHead(line: string): { name: string; rest: string } | undefined {
  const match = line.match(/^\s*[*_#\s]*([A-Z][A-Z /]*[A-Z])\b[^\w]*[:：]?\s*(.*)$/);
  const label = (match?.[1] ?? '').trim();
  if (!label) return undefined;
  const name = HEAD_ALIASES[label];
  return name ? { name, rest: (match?.[2] ?? '').trim() } : undefined;
}

/** 模型与代码可能用的标题 → 六个固定字段。 */
const HEAD_ALIASES: Record<string, (typeof HANDOFF_HEADS)[number]> = {
  GOAL: 'GOAL',
  CALIBER: 'CALIBER',
  'KEY FIGURES': 'KEY FIGURES',
  WRITES: 'WRITES',
  'DEAD ENDS': 'DEAD ENDS',
  OPEN: 'OPEN',
  TABLES: 'CALIBER',
  QUERIES: 'CALIBER',
  SQL: 'CALIBER',
  PLAN: 'OPEN',
};

/** 模型正文 → 固定字段；漏标题就代码补，多余段落丢。 */
export function normalizeHandoffSections(modelText: string): string {
  const text = (modelText ?? '').trim();
  if (!text) return '';
  const sections = new Map<string, string[]>();
  let current = '';
  for (const raw of text.split('\n')) {
    const head = sectionHead(raw);
    if (head) {
      current = head.name;
      if (head.rest) push(sections, head.name, head.rest);
      continue;
    }
    const line = raw.trim();
    if (!line) continue;
    push(sections, current || 'GOAL', current ? `  - ${line}` : line);
  }
  return HANDOFF_HEADS.filter((name) => (sections.get(name) ?? []).length)
    .map((name) => `${name}:\n${(sections.get(name) ?? []).map((l) => (l.startsWith('  -') ? l : `  - ${l}`)).join('\n')}`)
    .join('\n');
}

function push(map: Map<string, string[]>, key: string, value: string): void {
  if (!value) return;
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
}

function bullets(lines: string[]): string[] {
  return lines.map((line) => line.replace(/^\s*-\s*/, '').trim()).filter(Boolean);
}

/** 按固定字段读入：认不出的段落归进 fallback（模型漏写标题时不至于整段丢）。 */
function parseSections(body: string, fallback: (typeof HANDOFF_HEADS)[number]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  let current: string = fallback;
  for (const raw of String(body ?? '').split('\n')) {
    const head = sectionHead(raw);
    if (head) {
      current = head.name;
      push(map, head.name, head.rest);
      continue;
    }
    if (raw.trim()) push(map, current, raw.trim());
  }
  return map;
}

function renderSections(map: Map<string, string[]>): string {
  return HANDOFF_HEADS.filter((name) => (map.get(name) ?? []).length)
    .map((name) => `${name}:\n${bullets(map.get(name) ?? []).map((line) => `  - ${line}`).join('\n')}`)
    .join('\n');
}

/**
 * 淘汰顺序：先丢可重新推断的散文，口径、数字、写操作留到最后。
 * 提示词里也是同一条要求（「宁可丢 DEAD ENDS 也不丢 CALIBER/WRITES 行」），
 * 代码这边必须同序，否则超预算时代码会替模型把它最该留的删了。
 */
const DROP_ORDER: Array<(typeof HANDOFF_HEADS)[number]> = ['DEAD ENDS', 'OPEN', 'GOAL', 'KEY FIGURES', 'CALIBER', 'WRITES'];

/** 这几节哪怕超预算也至少留一行：分别是目标、口径、已发生的写操作。 */
const MIN_KEEP: Record<string, number> = { GOAL: 1, CALIBER: 1, WRITES: 1 };

function fitSections(map: Map<string, string[]>, budgetTokens: number): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [name, lines] of map) out.set(name, [...lines]);
  let guard = 0;
  while (estimateTokens(renderSections(out)) > budgetTokens && guard++ < 400) {
    let dropped = false;
    for (const name of DROP_ORDER) {
      const list = out.get(name);
      if (!list?.length || list.length <= (MIN_KEEP[name] ?? 0)) continue;
      list.shift();
      if (!list.length) out.delete(name);
      dropped = true;
      break;
    }
    if (!dropped) break;
  }
  return out;
}

/**
 * 预算裁剪：按固定字段整行丢，永不丢 WRITES / CALIBER 的每一行。
 * 兜底截断必须保留字段与数字，不能退化成 `slice(-N)`。
 */
export function fitHandoffTokens(body: string, budgetTokens: number): string {
  if (estimateTokens(body) <= budgetTokens) return body;
  return renderSections(fitSections(parseSections(body, 'CALIBER'), budgetTokens));
}

/**
 * 机械兜底：固定字段 + 代码算出的事实，一个字段都不丢。
 * 与 compactMessages 的折叠动作叠起来才等于第一层的效果——这一条不做，
 * 「降级保 SQL」就白做了：摘要比降级更早把 SQL 丢掉。
 */
export function mechanicalHandoff(messages: ProviderMessage[], engine?: Engine): string {
  const facts = parseSections(deterministicFacts(messages, engine), 'CALIBER');
  const questions = messages
    .filter((m) => m.role === 'user' && typeof m.content === 'string' && !m.content.startsWith('[context trimmed]'))
    .map((m) => oneLine(String(m.content), 240))
    .filter(Boolean);
  const map = new Map<string, string[]>();
  map.set('GOAL', questions.length ? questions : ['（本段没有新的用户提问）']);
  for (const name of HANDOFF_HEADS) {
    const lines = facts.get(name);
    if (lines?.length) map.set(name, lines);
  }
  return renderSections(map);
}

export interface HandoffNote {
  text: string;
  /** 兜底说明：模型没参与时为 true，界面据此不说「已生成摘要」。 */
  mechanical: boolean;
  tokens: number;
}

/**
 * 统一出口：模型正文进来，代码负责字段标题、确定性事实与预算裁剪。
 * 没有 modelText（含 provider 为 local、调用失败、超时）就走机械兜底。
 */
export function buildHandoffNote(
  messages: ProviderMessage[],
  opts: { engine?: Engine; budgetTokens: number; modelText?: string },
): HandoffNote {
  const facts = deterministicFacts(messages, opts.engine);
  const fromModel = opts.modelText ? normalizeHandoffSections(opts.modelText) : '';
  const body = fromModel ? (facts ? `${fromModel}\n${facts}` : fromModel) : mechanicalHandoff(messages, opts.engine);
  const text = fitHandoffTokens(body, opts.budgetTokens);
  return { text, mechanical: !fromModel, tokens: estimateTokens(text) };
}

/**
 * C8 滚动会话摘要：按 token 预算留白，GOAL 不参与滚存淘汰。
 *
 * 原先的 `slice(-6000)` 在头部砍，正好吃掉最早那段——而最早那段往往是口径与用户纠偏。
 * 现在新条目并进对应节，超预算时按 DROP_ORDER 从最老的条目往下丢；旧格式的 `Q:/A:` 纯文本
 * 落进 GOAL，读得懂存量会话已有的摘要（存量摘要不能因为改了格式就作废）。
 */
export function rollSessionSummary(previous: string, added: string, budgetTokens: number): string {
  const map = parseSections(previous, 'GOAL');
  const fresh = normalizeHandoffSections(added) || added;
  for (const [name, lines] of parseSections(fresh, 'GOAL')) {
    const next = bullets(lines);
    const merged = [...(map.get(name) ?? [])];
    for (const line of next) if (!merged.includes(line)) merged.push(line);
    map.set(name, merged);
  }
  return renderSections(fitSections(map, budgetTokens));
}

/** 喂给摘要模型的素材：被折叠那一段的可读转写（工具调用 + 结论 + 用户轮）。 */
export function transcriptForSummary(messages: ProviderMessage[], maxChars: number): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      const text = typeof message.content === 'string' ? message.content : '';
      if (text.trim()) lines.push(`USER: ${oneLine(text, 500)}`);
    } else if (message.role === 'assistant') {
      const text = typeof message.content === 'string' ? message.content : '';
      if (text.trim()) lines.push(`ASSISTANT: ${oneLine(text, 500)}`);
      for (const call of message.toolCalls ?? []) {
        const sql = typeof call.args?.sql === 'string' ? oneLine(call.args.sql, 300) : '';
        lines.push(`TOOL ${call.name}${sql ? `: ${sql}` : ''}`);
      }
    } else if (message.role === 'tool') {
      const envelope = parseToolEnvelope(message.content);
      if (envelope) {
        const summary = typeof envelope.summary === 'string' ? oneLine(envelope.summary, 240) : '';
        lines.push(`RESULT${envelope.ok === false ? ' (failed)' : ''}${summary ? `: ${summary}` : ''}`);
      } else {
        const text = typeof message.content === 'string' ? message.content : '';
        if (text.trim()) lines.push(`RESULT: ${oneLine(text, 240)}`);
      }
    }
  }
  const body = lines.join('\n');
  return body.length > maxChars ? body.slice(-maxChars) : body;
}

/**
 * 折进窗口那条说明的标题。
 *
 * 模型与界面都按这个前缀认这段说明：界面据此在正文里不把它当答案正文，
 * `mechanicalHandoff` 据此不把上一轮的说明当成本轮的用户提问。
 */
export const HANDOFF_NOTE_PREFIX = '[context handoff]';

/** 说明正文前的引导句：机械兜底与模型润色版共用同一句，换正文时前缀不动。 */
const HANDOFF_NOTE_LEAD = '以下段落已因上下文预算折叠，口径与数字都在这儿，正文可按取回指针取回或重新查询：';

/**
 * 说明固定标题行（前缀 + 引导句）自身的开销。
 *
 * `compactMessages` 要按「这条说明值多少钱」预留窗口，所以这里把唯一口径交出去：
 * 正文按「额度 − 标题」裁，调用方则从预算线里先扣掉标题与消息开销，两头才不会各算一套。
 */
export const handoffNoteHeaderTokens = (): number => estimateTokens(`${HANDOFF_NOTE_PREFIX} ${HANDOFF_NOTE_LEAD}`);

/** 正文裁到多小就干脆不写：只剩一句标题等于告诉模型「前面没了，自己猜」。 */
export const HANDOFF_NOTE_MIN_BODY_TOKENS = 24;

/**
 * 说明自身的额度：按本次回收量的一小段算。
 *
 * 说明不能反过来把刚省出的空间吃掉，所以上限远低于交接摘要本身；
 * 但也不能小到只剩标题——那等于告诉模型「前面没了，自己猜」。
 */
export function handoffNoteTokenBudget(freedTokens: number): number {
  return Math.min(600, Math.max(120, Math.round(freedTokens * 0.35)));
}

/**
 * 机械交接说明：固定字段 + 代码算出的事实，写给**正在任务中途**的模型看。
 *
 * 与 `mechanicalHandoff` 的区别只有一条：这里 GOAL 为空时整节省掉（窗口里第一条 user
 * 还在，不必复述），而兜底摘要要给跨回合还原用，缺 GOAL 就等于丢了目标。
 */
export function foldedHandoffNote(folded: ProviderMessage[], opts: { engine?: Engine; budgetTokens: number }): string {
  const facts = parseSections(deterministicFacts(folded, opts.engine), 'CALIBER');
  const map = new Map<string, string[]>();
  const questions = folded
    .filter((m) => m.role === 'user' && typeof m.content === 'string' && !m.content.startsWith(HANDOFF_NOTE_PREFIX) && !m.content.startsWith('[context trimmed]'))
    .map((m) => oneLine(String(m.content), 240))
    .filter(Boolean);
  if (questions.length) map.set('GOAL', questions);
  for (const name of HANDOFF_HEADS) {
    if (name === 'GOAL') continue;
    const lines = facts.get(name);
    if (lines?.length) map.set(name, lines);
  }
  const head = `${HANDOFF_NOTE_PREFIX} ${HANDOFF_NOTE_LEAD}`;
  // 标题行自己也算钱：正文按「额度 − 标题」裁，否则整条说明会超出交给它的预算，
  // 省出来的空间被说明本身吃掉一部分。
  const body = renderSections(fitSections(map, Math.max(HANDOFF_NOTE_MIN_BODY_TOKENS, opts.budgetTokens - estimateTokens(head))));
  if (!body) return '';
  return `${head}\n${body}`;
}

/**
 * 用模型正文替换机械说明的正文，前缀与引导句保持机械版那一份。
 *
 * 说明插在窗口头部第 2 位，前缀一改整段提示词缓存作废；模型只替换正文，
 * 缓存前缀仍然由代码控制（理由同 C5）。裁剪仍走 `fitHandoffTokens`：
 * 超预算时代码丢 DEAD ENDS 散文，不丢 CALIBER/WRITES 行。
 *
 * `budgetTokens` 是**整条说明**的额度，与 `foldedHandoffNote` 同一口径：正文按
 * 「额度 − 标题」裁。两边必须一致，否则润色版会比它替换掉的机械版更贵——那一档
 * 本来已经压到预算线内，换成摘要反而又超线，等于摘要把请求弄挂了。
 */
export function polishHandoffNote(modelText: string, budgetTokens: number): string {
  const head = `${HANDOFF_NOTE_PREFIX} ${HANDOFF_NOTE_LEAD}`;
  const body = fitHandoffTokens(normalizeHandoffSections(modelText), Math.max(HANDOFF_NOTE_MIN_BODY_TOKENS, budgetTokens - estimateTokens(head)));
  if (!body) return '';
  return `${head}\n${body}`;
}

