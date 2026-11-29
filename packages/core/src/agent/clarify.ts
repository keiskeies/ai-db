import type { ColumnInfo, Memory, TableInfo } from '../types';

/**
 * 歧义澄清的判定与事件契约。
 *
 * 这里只做一件事：在一句人话与一张表之间判断「这个词有没有可能被问错」，
 * 并把候选摊成人能选的选项。所有函数都是纯函数——检测不能依赖模型自觉，
 * 否则同一个问题今天问明天不问，e2e 也无从验证。
 */

/** 一个候选口径。column 是选了它之后 SQL 真正用的物理列。 */
export interface ClarifyOption {
  /** 稳定 id：`col:<table>.<column>`；术语词典候选用 `term:<memoryId>`。 */
  id: string;
  /** 界面口径名，如「支付金额」。 */
  label: string;
  /** 一句解释：这列/这条定义记的是什么。 */
  detail: string;
  /** 示例 SQL，让人一眼看出候选之间的差别；拿不到列时缺省（不给假 SQL）。 */
  sampleSql?: string;
  table?: string;
  column?: string;
  /**
   * 状态类候选真正选中的取值（「有效」= paid/shipped/delivered）。
   *
   * 只有 label 里的括号是给人看的，离线推理器要写 WHERE 必须有这份结构化取值；
   * 少了它，选了「有效」之后 planner 只能自己再猜一遍哪几个算有效。
   */
  values?: string[];
}

export interface Clarification {
  id: string;
  kind: 'metric' | 'time' | 'status';
  /**
   * 稳定去重键（`time:orders` / `metric:订单额` / `status:orders.status`）。
   *
   * 「问过没有」「是否已定口径」一律按它判，不能用 term：term 是从问题里抠出来的
   * 展示用语（「最近时间」），换个问法就对不上，等于同一张表每问一次就弹一次卡。
   */
  key: string;
  /** 有歧义的说法，如「订单额」。 */
  term: string;
  question: string;
  /** 2–3 个；超过 3 个等于没问。 */
  options: ClarifyOption[];
  allowFreeText: boolean;
}

export type ClarificationAnswer =
  | { kind: 'choice'; optionId: string; remember: boolean }
  | { kind: 'free_text'; text: string; remember: boolean }
  | { kind: 'cancel' };

/** 选定后进会话上下文的口径记录。 */
export interface CaliberNote {
  /** 与 Clarification.key 同义：会话内按它去重，换问法也认得出来。 */
  key: string;
  term: string;
  label: string;
  table?: string;
  column?: string;
  /**
   * 口径类别：决定 planner 钉哪个槽位。
   *
   * 少了它会串口径：词典里「订单额 = pay_cents」是一条 metric 定义，
   * 拿它去钉时间列就等于用金额列做时间分桶。旧数据没这个字段时按 metric 处理
   * （会话口径表的键前缀已带类别，读的时候补齐即可）。
   */
  kind?: 'metric' | 'time' | 'status';
  /** 状态类口径选中的取值（status 类才有）：WHERE status IN (…) 的真值来源。 */
  values?: string[];
  /** 从哪来的：本次选定 / 本会话早先选过 / 术语词典召回。界面据此标来源，不许含糊。 */
  source: 'turn' | 'session' | 'memory';
}

export interface ClarifyInput {
  question: string;
  table: TableInfo;
  /** 该表可用的列（已过业务别名与启用状态过滤）。 */
  columns: ColumnInfo[];
  glossary?: Memory[];
  /** 会话与词典里已定的口径：同名词不再重复问。 */
  known?: CaliberNote[];
  /** 已经问过的说法（含用户取消过的）——问过没答也不再追着问。 */
  asked?: string[];
  /** 状态列的取值样本；缺失时不触发 status 类澄清（没有取值就别猜业务含义）。 */
  statusValues?: Record<string, string[]>;
  locale?: 'zh' | 'en';
}

/** 时间列的中文名：只在库注释与业务别名都没有时用，避免界面把「paid_at」直接甩给用户。 */
const TIME_LABELS: Readonly<Record<string, string>> = {
  created_at: '下单时间',
  create_time: '下单时间',
  created_time: '下单时间',
  paid_at: '支付时间',
  pay_time: '支付时间',
  payment_time: '支付时间',
  shipped_at: '发货时间',
  ship_time: '发货时间',
  delivered_at: '送达时间',
  completed_at: '完成时间',
  finish_time: '完成时间',
  updated_at: '更新时间',
  refund_time: '退款时间',
  refunded_at: '退款时间',
};

/** 业务限定词 → 该词在这些取值下成立。用于「有效订单」这类需要业务解释的说法。 */
const STATUS_MEANINGS: Readonly<Record<string, RegExp>> = {
  有效: /^(paid|shipped|delivered|completed|success|ok|finished)$/i,
  正常: /^(paid|shipped|delivered|completed|active|open|success)$/i,
  成功: /^(paid|completed|success|succeeded|ok|delivered)$/i,
  完成: /^(completed|finished|delivered|closed_success|success)$/i,
  已完成: /^(completed|finished|delivered)$/i,
  成交: /^(paid|shipped|delivered|completed|success)$/i,
  活跃: /^(active|online|enabled|normal|visible)$/i,
  在售: /^(on_sale|on_sale_only|active|enabled|listed|available|published)$/i,
  已支付: /^(paid|paid_off|partial_paid|success)$/i,
  已发货: /^(shipped|in_transit|sent|partial_shipped)$/i,
  已退款: /^(refunded|refund|refunded_all|partial_refund)$/i,
};

/** 「已完成」这一窄口径：状态类澄清里窄候选的来源。 */
const STATUS_STRICT = /^(completed|finished|delivered|closed)$/i;

/**
 * 这句话里有没有需要业务解释的状态限定词。
 *
 * 单列为导出函数是给宿主用的：状态候选要先查一次真实取值（一次有界 SELECT），
 * 而这次查询只在「问题带限定词 + 表有状态列」时才值得发。没有这个前置判断，
 * 宿主要么每步都查库，要么漏掉整类 status 澄清。
 */
export function statusQualifierOf(question: string): string | undefined {
  const text = question?.trim();
  if (!text) return undefined;
  return Object.keys(STATUS_MEANINGS).find((word) => text.includes(word));
}

/** 时间意图：出现相对/绝对时间范围说法，才存在「按哪个时间列」的问题。 */
const TIME_INTENT = /(最近|近\s*\d+|过去|上一?个?月|上月|本月|上季|本季|今年|去年|前年|每周|每月|每天|每日|逐月|按[日月季年]|trend|last\s+\w+|this\s+(month|year|week)|monthly|daily)/i;

const TIME_COLUMN = /(_at$|_time$|_date$|^date$|^time$|timestamp|created|updated|paid|shipped|delivery|completed|refund)/i;
const CENTS_SUFFIX = /(_cents?|_fen)$/i;

const lower = (value: string): string => value.trim().toLowerCase();
const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 词边界匹配：paid_at 不该被「paid」之外的下划线邻居误命中。 */
function mentionsName(prompt: string, name: string): boolean {
  if (!name) return false;
  return new RegExp(`(^|[^a-z0-9_\\u4e00-\\u9fff])${escapeRegex(lower(name))}([^a-z0-9_\\u4e00-\\u9fff]|$)`, 'i').test(prompt);
}

/** paid_at → 支付时间；有注释用注释；都不像就退回列名，不编。 */
function columnLabel(column: ColumnInfo): string {
  const comment = column.comment?.trim();
  if (comment) return comment;
  return TIME_LABELS[lower(column.name)] ?? column.name;
}

function columnDetail(table: TableInfo, column: ColumnInfo): string {
  const comment = column.comment?.trim();
  if (comment) return `${table.name}.${column.name}：${comment}`;
  const unit = CENTS_SUFFIX.test(column.name) ? '，取值单位为分' : '';
  return `${table.name}.${column.name}（${column.type}）：库注释未说明业务含义${unit}`;
}

function sampleSql(table: TableInfo, column: ColumnInfo): string {
  const numeric = /(int|decimal|numeric|float|double|real|money|number)/i.test(column.type);
  const expr = numeric ? `SUM(${column.name})` : `COUNT(*)`;
  return `SELECT ${expr} FROM ${table.name}`;
}

/** 术语定义里能对上真实列时取出来——口径要落到列，光有一段解释没法写 SQL。 */
function columnInText(text: string, columns: ColumnInfo[]): ColumnInfo | undefined {
  const hit = columns.filter((column) => mentionsName(text, column.name));
  return hit.sort((a, b) => b.name.length - a.name.length)[0];
}

/** 术语词典里命中问题的词条（按 title 与同义词，取最长命中）。 */
function glossaryHits(question: string, glossary: Memory[]): Memory[] {
  const hits: Array<{ memory: Memory; length: number }> = [];
  for (const memory of glossary) {
    const terms = [memory.title, ...(memory.synonyms ?? [])].map((term) => term.trim()).filter(Boolean);
    const matched = terms.filter((term) => term.length >= 2 && question.includes(term));
    if (!matched.length) continue;
    hits.push({ memory, length: Math.max(...matched.map((term) => term.length)) });
  }
  return hits.sort((a, b) => b.length - a.length).map((hit) => hit.memory);
}

/** 名词短语：取问题里最长的那个命中词，作为澄清卡上显示的说法。 */
function questionTerm(question: string, candidates: string[]): string {
  const hit = candidates.filter((term) => term && question.includes(term)).sort((a, b) => b.length - a.length)[0];
  return hit ?? '';
}

function alreadySettled(term: string, known: CaliberNote[]): CaliberNote | undefined {
  if (!term) return undefined;
  return known.find((note) => note.term === term || (note.term.length >= 2 && term.includes(note.term)));
}

/**
 * 这一问还需不需要问出口。
 *
 * 判定只看稳定键：key 由表/列/名词拼出来，换个问法仍是同一个口径。
 * term 只作兜底——会话里手工写的口径没有 key，只能按说法认。
 */
function stillOpen(key: string, term: string, known: CaliberNote[], asked: Set<string>): boolean {
  if (asked.has(lower(key)) || asked.has(lower(term))) return false;
  if (known.some((note) => note.key && note.key === key)) return false;
  return !alreadySettled(term, known);
}

const dedupe = (items: ClarifyOption[]): ClarifyOption[] => {
  const seen = new Set<string>();
  return items.filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)));
};

/** 时间列候选：按语义顺序排（下单→支付→发货→完成→更新），界面顺序稳定可预期。 */
function timeCandidates(table: TableInfo, columns: ColumnInfo[]): ColumnInfo[] {
  const times = columns.filter((column) => TIME_COLUMN.test(lower(column.name)) && /(date|time|timestamp)/i.test(column.type));
  const order = Object.keys(TIME_LABELS);
  return times.sort((a, b) => {
    const ia = order.indexOf(lower(a.name));
    const ib = order.indexOf(lower(b.name));
    if (ia === ib) return a.name.localeCompare(b.name);
    if (ia < 0) return 1;
    if (ib < 0) return -1;
    return ia - ib;
  });
}

/**
 * 这句话有没有需要问出口的口径。返回 undefined 表示直接往下写 SQL。
 *
 * 顺序即优先级：指标口径 > 状态取值 > 时间列。一轮只问一个（调用方负责），
 * 因为连着弹三张卡等于把问数变成填表。
 */
export function detectAmbiguity(input: ClarifyInput): Clarification | undefined {
  const question = input.question.trim();
  if (!question || !input.table) return undefined;
  const known = input.known ?? [];
  const asked = new Set((input.asked ?? []).map(lower));
  const columns = input.columns ?? [];
  if (!columns.length) return undefined;
  const glossary = input.glossary ?? [];

  // 1) 指标名在术语词典里有多个定义：这正是「订单额 = 下单额 / 支付额 / 净额」的经典分歧。
  const hits = glossaryHits(question, glossary);
  const metricTerm = questionTerm(question, hits.map((memory) => memory.title).concat(hits.flatMap((memory) => memory.synonyms ?? [])));
  // 「度量口径已定」会顺手压掉时间提问：用户写了「订单额 = pay_cents」，
  // 时间口径自然跟着走支付时间；但压不掉状态取值那一问——「有效」跟金额口径无关。
  let measureSettled = false;
  if (metricTerm) {
    const sameTerm = hits.filter((memory) => {
      const terms = [memory.title, ...(memory.synonyms ?? [])];
      return terms.some((term) => term === metricTerm || metricTerm.includes(term));
    });
    if (sameTerm.length >= 2) {
      const options = dedupe(
        sameTerm.slice(0, 3).map((memory) => {
          const column = columnInText(memory.content, columns);
          // 同名两条定义是常态（两个人各写了一条「订单额」），标签必须落在列上才分得开；
          // 词典原文留给 detail，别在标签里塞一长串。
          const label = column ? columnLabel(column) : memory.title.trim() || '未命名口径';
          return {
            id: column ? `col:${input.table.name}.${column.name}` : `term:${memory.id}`,
            label,
            detail: memory.content.replace(/\s+/g, ' ').trim().slice(0, 120) || '词典未填写定义内容',
            ...(column ? { sampleSql: sampleSql(input.table, column), table: input.table.name, column: column.name } : {}),
          };
        }),
      );
      // 同名同义的两条定义（内容指向同一列）不是分歧，别拿它打扰用户。
      if (options.length >= 2) {
        const key = `metric:${metricTerm}`;
        if (!stillOpen(key, metricTerm, known, asked)) return undefined;
        return {
          id: '',
          kind: 'metric',
          key,
          term: metricTerm,
          question: `「${metricTerm}」按哪个口径算？`,
          options,
          allowFreeText: true,
        };
      }
      // 候选塌成一个（同义）或全是空候选（词典写得对不上任何列）时**不许**继续往下问：
      // 用户已经为这个名词写过定义，再拿一个时间口径的卡去问，等于没听见他写的话。
      return undefined;
    }
    // 只有一条定义：那就是既定口径，不必问；它还能顺带定下时间口径（见 time 分支）。
    if (sameTerm.length === 1 && columnInText(sameTerm[0].content, columns)) measureSettled = true;
  }

  // 2) 状态取值需要业务解释：「有效订单」到底算哪几个 status。
  const statusColumn = columns.find((column) => /^(status|state)$/.test(lower(column.name)) || /(status|state)$/.test(lower(column.name)));
  const qualifier = Object.keys(STATUS_MEANINGS).find((word) => question.includes(word));
  if (statusColumn && qualifier && !mentionsName(question, statusColumn.name)) {
    const values = input.statusValues?.[statusColumn.name] ?? [];
    const rule = STATUS_MEANINGS[qualifier];
    const matching = values.filter((value) => rule.test(value));
    const other = values.filter((value) => !rule.test(value));
    // 取值没取到就不猜业务含义；取值横跨两侧却连两个可用候选都给不出（词典解释与取值
    // 对不上）时也不许退去问时间口径——那等于把真正该解释的取值藏起来。
    if (matching.length && other.length) {
      // 「有效」的真分歧是范围宽窄：进行中算不算？窄口径就是那批「已经跑完」的取值。
      // 以前这里反过来按取值去词典里找词，找到的是「已支付」这种同样宽的说法，
      // 两侧取值一模一样，于是第二个候选永远出不来，整张卡也就永远不弹。
      const narrow = matching.filter((value) => STATUS_STRICT.test(value));
      const base: ClarifyOption = {
        id: `status:${input.table.name}.${statusColumn.name}.${qualifier}`,
        label: `${qualifier}（${matching.join('/')}）`,
        detail: `把 ${statusColumn.name} 记为 ${matching.join('、')} 的订单都算作「${qualifier}」，进行中的也算`,
        sampleSql: `SELECT COUNT(*) FROM ${input.table.name} WHERE ${statusColumn.name} IN (${matching.map((v) => `'${v}'`).join(', ')})`,
        table: input.table.name,
        column: statusColumn.name,
        values: matching,
      };
      const options: ClarifyOption[] = [base];
      if (narrow.length && narrow.length < matching.length) {
        options.push({
          id: `status:${input.table.name}.${statusColumn.name}.${qualifier}:strict`,
          label: `仅已完成（${narrow.join('/')}）`,
          detail: `只算 ${statusColumn.name} 为 ${narrow.join('、')} 的部分，进行中的不算`,
          sampleSql: `SELECT COUNT(*) FROM ${input.table.name} WHERE ${statusColumn.name} IN (${narrow.map((v) => `'${v}'`).join(', ')})`,
          table: input.table.name,
          column: statusColumn.name,
          values: narrow,
        });
      }
      const key = `status:${input.table.name}.${statusColumn.name}`;
      if (options.length >= 2 && stillOpen(key, qualifier, known, asked)) {
        return { id: '', kind: 'status', key, term: qualifier, question: `「${qualifier}」包含 ${statusColumn.name} 的哪些取值？`, options, allowFreeText: true };
      }
      return undefined;
    }
  }

  // 3) 时间列有多个候选，且问题没点名按哪个时间。
  if (TIME_INTENT.test(question) && !measureSettled) {
    const times = timeCandidates(input.table, columns);
    const named = times.filter((column) => mentionsName(question, column.name));
    const labelled = times.filter((column) => {
      const label = columnLabel(column);
      return label !== column.name && question.includes(label);
    });
    const term = question.match(TIME_INTENT)?.[0]?.trim() ?? '这段时间';
    if (times.length >= 2 && !named.length && !labelled.length) {
      const key = `time:${input.table.name}`;
      const options = dedupe(
        times.slice(0, 3).map((column) => ({
          id: `col:${input.table.name}.${column.name}`,
          label: columnLabel(column),
          detail: columnDetail(input.table, column),
          sampleSql: sampleSql(input.table, column),
          table: input.table.name,
          column: column.name,
        })),
      );
      if (options.length >= 2 && stillOpen(key, term, known, asked)) {
        return { id: '', kind: 'time', key, term, question: '按哪个时间口径统计？', options, allowFreeText: true };
      }
    }
  }

  return undefined;
}

/**
 * 用户答复 → 口径记录 + 给模型看的口径说明。
 *
 * 取消不改任何东西：那是「你别问，我信你」，不是失败，不能留错误状态。
 */
export function caliberFromAnswer(
  clarification: Clarification,
  answer: ClarificationAnswer,
  options: ClarifyOption[],
): CaliberNote | undefined {
  if (answer.kind === 'cancel') return undefined;
  if (answer.kind === 'free_text') {
    const text = answer.text.trim();
    if (!text) return undefined;
    return { key: clarification.key, term: clarification.term, label: text, kind: clarification.kind, source: 'turn' };
  }
  const option = options.find((item) => item.id === answer.optionId);
  if (!option) return undefined;
  return {
    key: clarification.key,
    term: clarification.term,
    label: option.label,
    kind: clarification.kind,
    table: option.table,
    column: option.column,
    ...(option.values?.length ? { values: option.values } : {}),
    source: 'turn',
  };
}

/**
 * 口径说明里的一条：`「订单额」= 支付金额（orders.pay_cents）`。
 * 状态类口径没有单一列可钉，能说的是它选了哪几个取值——把取值写出来，
 * 云端模型才会照抄这几个值写 WHERE，而不是又按「有效」自己发挥一遍。
 * 记进术语词典时也用它：这段要能被 calibersFromGlossary 机器读回列与取值。
 */
export function caliberWhere(note: CaliberNote): string {
  if (note.column) return `${note.table ? `${note.table}.` : ''}${note.column}${note.values?.length ? ` IN (${note.values.map((value) => `'${value}'`).join(', ')})` : ''}`;
  return note.label;
}

/** 给云端模型的口径说明；离线推理器走 caliberNotes 与术语展开，不读这段文案。 */
export function caliberInstruction(notes: CaliberNote[]): string {
  if (!notes.length) return '';
  const lines = notes.map((note) => `「${note.term}」= ${note.label}（${caliberWhere(note)}）`);
  return `口径已确认：${lines.join('；')}。SQL 与回答必须使用该口径，并在回答里注明「口径：${notes[notes.length - 1].label}」。`;
}

/**
 * 会话上下文的召回：词典里已登记的口径先于提问。
 *
 * 两条门槛：一，内容里能对上真实列——只有解释没有列，还不足以跳过澄清；
 * 二，同一个说法只能有一条定义——两条定义指向不同列正是需要问的那种分歧，
 * 把它们当成「已定口径」会把该问的问题静默猜掉。
 */
export function calibersFromGlossary(question: string, glossary: Memory[], columns: ColumnInfo[]): CaliberNote[] {
  const byTerm = new Map<string, Array<{ memory: Memory; column: ColumnInfo | undefined; values: string[] }>>();
  for (const memory of glossary) {
    const terms = [memory.title, ...(memory.synonyms ?? [])].map((term) => term.trim()).filter(Boolean);
    const hit = terms.filter((term) => term.length >= 2 && question.includes(term)).sort((a, b) => b.length - a.length)[0];
    if (!hit) continue;
    const list = byTerm.get(hit) ?? [];
    list.push({ memory, column: columnInText(memory.content, columns), values: valuesInText(memory.content) });
    byTerm.set(hit, list);
  }
  const out: CaliberNote[] = [];
  for (const [term, entries] of byTerm) {
    const resolved = entries.filter((entry) => entry.column);
    if (!resolved.length) continue;
    const distinct = new Set(resolved.map((entry) => `${entry.column!.name}`));
    if (distinct.size > 1) continue;
    const column = resolved[0].column!;
    const values = resolved.flatMap((entry) => entry.values);
    const kind = caliberKind(resolved[0].memory, column, values);
    out.push({
      key: `${kind}:${term}`,
      kind,
      term,
      label: columnLabel(column),
      table: undefined,
      column: column.name,
      ...(values.length ? { values } : {}),
      source: 'memory',
    });
  }
  return out;
}

/** 口径记进术语词典时写下的类别标签（kind 在词典里唯一机器可读的落点）。 */
const CALIBER_KIND_TAG = 'caliber-kind:';

/**
 * 词典条目 → 口径类别。
 *
 * 首选写入口径时打的标签；手写的术语条目没标签，只能按列与取值推断——
 * 推错的代价是钉错槽位，所以拿不准时按 metric（钉数值列，planner 只接受数值列）。
 */
function caliberKind(memory: Memory, column: ColumnInfo, values: string[]): CaliberNote['kind'] {
  const tagged = (memory.tags ?? []).find((tag) => tag.startsWith(CALIBER_KIND_TAG))?.slice(CALIBER_KIND_TAG.length);
  if (tagged === 'status' || tagged === 'time' || tagged === 'metric') return tagged;
  if (values.length) return 'status';
  if (TIME_COLUMN.test(lower(column.name)) && /(date|time|timestamp)/i.test(column.type)) return 'time';
  if (/^(status|state)$/.test(lower(column.name)) || /(status|state)$/.test(lower(column.name))) return 'status';
  return 'metric';
}

/** `status IN ('paid', 'shipped')` → 那批取值；手写条目没有 IN 写法时为空。 */
const GLOSSARY_VALUES_MAX = 24;

function valuesInText(text: string): string[] {
  const match = /\bin\s*\(([^)]*)\)/i.exec(text);
  if (!match) return [];
  return (match[1] ?? '')
    .split(',')
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean)
    .slice(0, GLOSSARY_VALUES_MAX);
}
