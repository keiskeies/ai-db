import { FETCH_RESULT_TOOL } from './result';
import { estimateMessageTokens } from './tokens';
import { HANDOFF_NOTE_MIN_BODY_TOKENS, foldedHandoffNote, handoffNoteHeaderTokens, handoffNoteTokenBudget } from './handoff';
import type { Engine } from '../types';
import type { ProviderMessage, ToolCall } from './types';

/**
 * 免 LLM 的机械压缩层。
 *
 * 这一层是**兜底档而不是终点**：交接式摘要失败时回落到这里，所以这里不许依赖模型调用。
 * 两条动作按代价从小到大：
 *
 *  1. **降级**：把要折叠的工具结果换成「结论 + 查过什么」的信封——保留 ok/summary/error
 *     与调用的工具名、SQL 等关键入参，删掉 data.rows。工具名与 SQL 是「这一步查过了」的证据，
 *     留着模型就不会重查。
 *  2. **整组删除**：降级仍不够时，才成组丢掉最早的「assistant(工具调用) + 其全部结果」。
 *
 * 「最老 = 最不值得留」在问数场景经常是反的：第 2 步定下的口径要到第 30 步才致命，
 * 用户纠偏的那几句、已执行的写操作都是最老但最致命的。所以有硬保留清单
 * （PROTECTED_TOOLS + 非只读调用），任何一层都不许动。
 */

/** 计划与记忆写入的往返必须活着：计划是后续步骤的依据，记忆写入是已发生的事实。 */
export const PROTECTED_TOOLS = new Set(['update_plan', 'memory_write']);

/**
 * 一次压缩至少要回收这个比例的占用才动手（照搬 OpenHands 的 `minimum_progress`）。
 *
 * 动手的代价不是「压一次」而是「整段提示词缓存作废」：归档说明插在头部第 2 位，
 * 前缀一改缓存全废。为省 3% 赔一次全量重算既慢又贵，还会把最早的历史提前吃光。
 */
export const MIN_COMPACT_PROGRESS = 0.1;

export interface CompactionCut {
  messages: ProviderMessage[];
  /** 净减少的消息条数。 */
  dropped: number;
  /** 被整组删掉的工具往返数。 */
  groups: number;
  /** 被降级（只留结论与入参、删掉正文）的结果条数。 */
  downgraded: number;
  freedTokens: number;
  /**
   * 压缩后窗口里第一条消息在**入参 `messages`** 里的下标——「从第几条开始还在」。
   *
   * 界面上「折叠了 3 段」只说了丢了多少，用户真正要问的是「最早那句口径还在不在」。
   * 有 keptFrom，前端才能写成「从第 7 条起的历史仍在」。
   */
  keptFrom: number;
  /**
   * 被折掉的正文是否还能取回：本次至少有一条被降级的结果留下了取回指针。
   *
   * 没有指针时，模型只能照 SQL 重查一遍——数据可能已经变了，重查出来的不是当时那套数。
   * 这一位就是「暂时没摊开」与「事实丢了」的分界（docs/32 C10 的 `recovered`）。
   */
  recovered: boolean;
  /**
   * 被折叠掉的原文（整组删的 + 降级前的版本），按原顺序。
   *
   * 这是第二层摘要的唯一素材来源：删掉之后消息里就没了，事后无从重建。
   * 宿主拿它做交接摘要（C3）与滚动会话摘要（C8），所以必须是被改之前的原样内容。
   */
  folded: ProviderMessage[];
  /**
   * 折进窗口那条交接说明在 `messages` 里的位置与它拿到的预算。
   *
   * 位置单独给：宿主侧的模型润色（C3 第二层）要把同一条说明换成模型写的正文，
   * 靠扫前缀找会认错——上一次压缩留下的说明还在窗口里。预算要给回去，
   * 否则润色版按自己的额度写，可能比机械版更长，把刚腾出的空间又吃回去。
   */
  note?: { index: number; budgetTokens: number };
}

export interface CompactOptions {
  /**
   * 该调用是否必须原样保留。风险等级只有调用方知道：runtime 手里是本回合 `resolveRisk`
   * 的判定，还原的历史只能按工具定义与 SQL 文本粗判（宿主侧传实现）。
   */
  protectedCall?: (call: ToolCall) => boolean;
  /**
   * 降级后写给模型的取回指引（C7）。只有确认 `fetch_result` 真的下发给模型时才传，
   * 否则模型会去调一个不存在的工具；不传时退回「重新查询」的旧指引。
   *
   * 传函数时按调用逐个判定：同一条结果是否取得回来取决于它有没有真落进结果记录，
   * 不是整回合的统一开关。
   */
  pointer?: string | ((callId: string) => string | undefined);
  /**
   * 整组删除后写给模型的说明。默认那句是给回合内中途压缩用的（模型正在任务中途，
   * 必须知道「前面的步骤真发生过、只是正文归档了」）。宿主跨回合还原时传自己的说法，
   * 返回 undefined 则不插说明。
   *
   * 不传时用 `foldedHandoffNote`：固定字段的机械交接说明（GOAL/CALIBER/WRITES…），
   * 内容由被折叠那段的原文里代码算得出来的事实拼成——不是「丢了 N 段」这种没有信息量的播报。
   */
  trimNote?: (info: { groups: number; downgraded: number }) => string | undefined;
  /** 当前连接的方言，供确定性事实判定写类语句。 */
  engine?: Engine;
  /**
   * 交接说明预算的覆写（宿主按目标线给）。缺省按本次回收量的一小段算，
   * 见 `handoffNoteTokenBudget`——说明不能反过来吃掉刚省出的空间。
   */
  noteBudgetTokens?: number;
}

/** 降级时保留的关键入参：够模型认出「这一步查的是什么」即可。 */
const ARG_KEYS = ['sql', 'command', 'query', 'body', 'pipeline', 'path', 'collection', 'table', 'key', 'index'] as const;
const ARG_VALUE_CHARS = 400;
/** 降级后仍留下的 summary 上限：结果摘要通常正是答案要引用的那一句。 */
const SUMMARY_CHARS = 600;
/** 单个结果降级后至少省出这么多才值得改写（否则保留原文，避免无意义的前缀变动）。 */
const MIN_DOWNGRADE_SAVING_CHARS = 200;

const DEFAULT_RECOVER = '需要完整数据请带 LIMIT/OFFSET 或更窄的 WHERE 重新查询。';

/** 容忍三种形态：完整信封、信封 + 尾部续跑说明、以及非 JSON 的纯文本正文。 */
function parseEnvelope(content: string): Record<string, unknown> | undefined {
  const text = content.trim();
  if (!text.startsWith('{')) return undefined;
  const parse = (slice: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(slice) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };
  const whole = parse(text);
  if (whole) return whole;
  // serializeForModel 会在 JSON 之后追加续跑说明，截到最后一个 } 再试一次。
  const last = text.lastIndexOf('}');
  return last > 0 ? parse(text.slice(0, last + 1)) : undefined;
}

function shortText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function keptArgs(call: ToolCall | undefined): Record<string, string | number | boolean> {
  const args: Record<string, string | number | boolean> = {};
  if (!call) return args;
  for (const key of ARG_KEYS) {
    const raw = call.args?.[key];
    if (typeof raw === 'string') {
      const text = shortText(raw, ARG_VALUE_CHARS);
      if (text) args[key] = text;
    } else if (typeof raw === 'number' || typeof raw === 'boolean') {
      args[key] = raw;
    }
  }
  return args;
}

/**
 * 把一条工具结果降级成「结论 + 查过什么」。省不出 MIN_DOWNGRADE_SAVING_CHARS 时返回
 * undefined——改写一条几乎没变的信封只会白白动前缀。
 */
export function downgradeToolContent(content: string, call: ToolCall | undefined, pointer?: string): string | undefined {
  const envelope = parseEnvelope(content);
  const args = keptArgs(call);
  const recover = pointer ?? DEFAULT_RECOVER;
  const shape: Record<string, unknown> = {
    ok: envelope ? envelope.ok !== false : true,
    meta: { downgraded: 'payload-omitted', truncated: true },
    tool: call?.name ?? envelope?.tool,
    ...(Object.keys(args).length ? { args } : {}),
    ...(call ? { resultRef: call.id } : {}),
    recover,
  };
  if (envelope) {
    shape.summary = shortText(envelope.summary, SUMMARY_CHARS) ?? `${call?.name ?? 'tool'} 已完成（结果正文已因上下文预算折叠）`;
    if (envelope.error) shape.error = envelope.error;
    const data = envelope.data as Record<string, unknown> | undefined;
    const rows = Array.isArray(data?.rows) ? (data?.rows as unknown[]) : undefined;
    if (rows) shape.rowsTotal = typeof data?.totalRows === 'number' ? data.totalRows : rows.length;
    // data 里除 rows 之外的小字段（列名、文件路径、计划条目）留着比删掉有用，且体积可控。
    if (data && !rows && JSON.stringify(data).length <= 400) shape.data = data;
  } else {
    const summary = shortText(content, SUMMARY_CHARS);
    if (!summary) return undefined;
    shape.summary = summary;
  }
  const built = JSON.stringify(shape);
  return built.length + MIN_DOWNGRADE_SAVING_CHARS < content.length ? built : undefined;
}

/** 「assistant(全部 toolCalls) + 其全部 tool 结果」是一个不可切分的组。 */
interface ToolGroup {
  /** 宿主 assistant 的下标；-1 表示这条 tool 没有宿主（还原历史里的残对）。 */
  host: number;
  start: number;
  end: number;
  calls: ToolCall[];
}

function groupsOf(messages: ProviderMessage[]): ToolGroup[] {
  const groups: ToolGroup[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'assistant' && message.toolCalls?.length) {
      let end = i;
      while (end + 1 < messages.length && messages[end + 1].role === 'tool') end++;
      groups.push({ host: i, start: i, end, calls: message.toolCalls });
      i = end;
      continue;
    }
    if (message.role === 'tool') groups.push({ host: -1, start: i, end: i, calls: [] });
  }
  return groups;
}

function survivorsOf(list: ProviderMessage[], origin: WeakMap<ProviderMessage, number>): { messages: ProviderMessage[]; positions: number[] } {
  const messages: ProviderMessage[] = [];
  const positions: number[] = [];
  let hosts = new Set<string>();
  for (const message of list) {
    if (message.role === 'assistant') {
      hosts = new Set((message.toolCalls ?? []).map((call) => call.id));
    } else if (message.role === 'tool') {
      if (!(message.toolCallId && hosts.delete(message.toolCallId))) continue;
    } else {
      hosts.clear();
    }
    const from = origin.get(message);
    if (from === undefined) continue;
    messages.push(message);
    positions.push(from);
  }
  return { messages, positions };
}

const totalTokens = (list: ProviderMessage[]): number => list.reduce((sum, m) => sum + estimateMessageTokens(m), 0);

/**
 * 长回合中途压缩（不依赖任何 summarizer，无额外 LLM 调用）。
 *
 * 切点只落在整组边界上：一步多工具调用时只删到第一条 tool，剩下的 tool 消息失去宿主，
 * 下一轮请求会被服务商以「tool 消息必须紧跟 tool_calls」直接 400。
 * 首尾 user（历史起点 + 当前提问）、硬保留清单里的往返、以及最近一组工具往返被保留。
 */
export function compactMessages(messages: ProviderMessage[], budget: number, opts: CompactOptions = {}): CompactionCut | undefined {
  const before = totalTokens(messages);
  if (before <= budget) return undefined;

  const out: ProviderMessage[] = messages.map((m) => ({ ...m }));
  // 原下标跟着对象身份走：第二层要 splice（下标会错位），极端分支还要重建数组，
  // 只有按对象身份记才不会把「哪条原文被折了」记串。降级是替换式的（`out[i] = next`），
  // 替换后要把身份补到新对象上，否则它会被当成「没见过的对象」而误判成已删除。
  const origin = new WeakMap<ProviderMessage, number>();
  out.forEach((message, i) => origin.set(message, i));
  const downgradedAt = new Set<number>();
  const isProtected = (call: ToolCall): boolean => PROTECTED_TOOLS.has(call.name) || Boolean(opts.protectedCall?.(call));
  let used = totalTokens(out);

  let downgraded = 0;
  // 本回合至少有一条降级结果留下了取回指针（docs/32 C7）。决定事件里的 `recovered`：
  // 有指针时「压掉了」等于「暂时没摊开」，没有指针时等于「只能重查一遍」。
  let anyPointer = false;
  // 第一层：从最老开始降级正文，降到达标为止。降级只改 tool 消息正文，组结构与顺序都不动，
  // 因此既不制造孤儿 tool，也不影响后面组的边界——一次遍历就够。
  for (const group of groupsOf(out)) {
    if (used <= budget) break;
    if (group.host < 0) continue;
    for (let i = group.start + 1; i <= group.end; i++) {
      const message = out[i];
      if (message.role !== 'tool') continue;
      const call = group.calls.find((item) => item.id === message.toolCallId);
      if (call && isProtected(call)) continue;
      const content = typeof message.content === 'string' ? message.content : '';
      // fetch_result 这条不指向自己：它的结果就是「按 id 取回的那份」，指针会让模型再取
      // 一次同样的内容，取回套取回。降级后退回默认的「带 LIMIT 重查」指引。
      const pointer = call?.name === FETCH_RESULT_TOOL
        ? undefined
        : typeof opts.pointer === 'function'
          ? call?.id && opts.pointer(call.id)
          : opts.pointer;
      const lighter = downgradeToolContent(content, call, pointer);
      if (!lighter) continue;
      const saved = estimateMessageTokens(message) - estimateMessageTokens({ ...message, content: lighter });
      if (saved <= 0) continue;
      const next = { ...message, content: lighter };
      const from = origin.get(message);
      if (from !== undefined) {
        origin.set(next, from);
        downgradedAt.add(from);
      }
      if (pointer) anyPointer = true;
      out[i] = next;
      used -= saved;
      downgraded++;
    }
  }

  // 第二层：仍超预算才整组删除。每次删完都要重算边界（下标会错位）。
  const droppedAt = new Set<number>();
  const forget = (from: number, to: number): void => {
    for (let i = from; i <= to; i++) {
      const originIndex = origin.get(out[i]);
      if (originIndex !== undefined) droppedAt.add(originIndex);
    }
  };
  let groupsCut = 0;
  let needNote = false;
  let guard = 0;
  while (used > budget && guard < 200) {
    guard++;
    const groups = groupsOf(out);
    const victim = groups.slice(0, -1).find((group) => group.host >= 0 && !group.calls.some(isProtected));
    if (victim) {
      forget(victim.start, victim.end);
      used -= totalTokens(out.slice(victim.start, victim.end + 1));
      out.splice(victim.start, victim.end - victim.start + 1);
      groupsCut++;
      continue;
    }
    // 没有可整组删除的组了：只删「不属于任何往返」的散装消息（纯文本 assistant）。
    // 不能碰往返里的消息——那正是只有一段往返时的坑：删掉 assistant 宿主，它的 tool 结果
    // 变孤儿被一起丢掉，等于把最近一段（往往也是唯一一段）连同刚查到的数据抹了，
    // 而报出去的账还不是整组边界（不变量 3）。删无可删就停手：发得出去比压下去更要紧，
    // 压不动由调用方按「未压缩」如实处理。
    const inGroup = new Set<number>();
    for (const group of groups) {
      if (group.host < 0) continue;
      for (let i = group.start; i <= group.end; i++) inGroup.add(i);
    }
    const lone = out.findIndex((message, i) => i > 0 && i < out.length - 1 && message.role !== 'user' && !inGroup.has(i));
    if (lone < 0) break;
    forget(lone, lone);
    used -= totalTokens([out[lone]]);
    out.splice(lone, 1);
  }

  if (groupsCut) {
    // 说明延后到折叠动作之后拼：它的内容来自「被整组删掉的那段原文」，那批消息要等
    // 位置表算完才拿得到。这里只记下要不要插。
    needNote = true;
  }

  // 存活表按「原文下标」出：splice 之后 `out` 的下标已经不是原下标，而摘要素材、keptFrom、
  // 报给前端的账都要对着入参下标说话，所以位置和消息一起出，避免两套下标空间互相比较。
  let alive = survivorsOf(out, origin);
  let kept = alive.messages;
  let keptPositions = alive.positions;
  if (totalTokens(kept) > budget) {
    // 极端：单条消息本身超预算（超宽单行，或提示词已把额度吃光）。留四类锚点——
    // 历史起点（第一条 user 及其前缀）、硬保留清单里的往返、最近一组工具往返、
    // **最后一条 user（当前这句提问）**。
    // 以前这里保的是「最后一条消息」：回合中途压缩时数组末尾是工具结果，于是当前提问
    // 连同它前面的往返一起被丢掉，模型收到的请求里根本没有要回答的问题（不变量 4）。
    // 硬保留的那些也要留：这一档常由「长写操作回合 + 小窗口」触发，把已执行的写摘掉
    // 等于让模型重跑一遍写操作，比请求难看严重得多。最近一组同理——那是回答当前提问
    // 唯一还没丢的数据，第二层本来也用 `groups.slice(0, -1)` 保着它，这里不能反过来。
    const anchors = new Set<number>();
    const firstUser = kept.findIndex((message) => message.role === 'user');
    if (firstUser >= 0) for (let i = 0; i <= firstUser; i++) anchors.add(i);
    const groups = groupsOf(kept);
    for (const group of groups) {
      if (group.host < 0) continue;
      if (!group.calls.some(isProtected) && group !== groups[groups.length - 1]) continue;
      for (let i = group.start; i <= group.end; i++) anchors.add(i);
    }
    const lastUser = kept.map((message) => message.role).lastIndexOf('user');
    if (lastUser >= 0) anchors.add(lastUser);
    const picked = [...anchors].sort((a, b) => a - b).map((index) => kept[index]);
    // 锚点是按下标挑的，可能把某一步的宿主与结果挑成一半：交给 survivorsOf 收尾，
    // 它顺手把位置表按原下标重建（picked 里的对象都还是 out 里的原对象，origin 认得）。
    alive = survivorsOf(picked, origin);
    kept = alive.messages;
    keptPositions = alive.positions;
    // 这一分支删掉的要照常记账：不记进 droppedAt，交接说明就拿不到那段原文（不变量 6
    // 要求素材在机械层已留好），而报出去的「折叠 N 段往返」也会少报。
    const survivors = new Set(keptPositions);
    for (const message of out) {
      const from = origin.get(message);
      if (from === undefined || survivors.has(from)) continue;
      if (droppedAt.has(from)) continue;
      droppedAt.add(from);
      if (message.role === 'assistant' && message.toolCalls?.length) groupsCut++;
    }
    needNote = true;
  }

  // 折叠掉的原文 = 整组删的那些 + 被降级那些的**改写前**版本。
  // 摘要是增强不是必需，所以素材必须在机械层就已经留好（不变量 6）。
  const foldedIndexes = [...new Set([...droppedAt, ...downgradedAt])].sort((a, b) => a - b);
  const keptSet = new Set(keptPositions);
  const folded: ProviderMessage[] = [];
  // 整组删掉的那些：窗口里再没有它们的痕迹，交接说明只写这一段。
  // 降级的不必重复——结论、SQL 与取回指针还留在原位。
  const gone: ProviderMessage[] = [];
  for (const index of foldedIndexes) {
    const original = messages[index];
    if (!original) continue;
    // `messages` 是原始数组（`out` 才是副本），所以这里拿到的天然是降级前的正文。
    folded.push(original);
    if (!keptSet.has(index)) gone.push(original);
  }

  const keptTokensBeforeNote = totalTokens(kept);
  const freedBeforeNote = Math.max(0, before - keptTokensBeforeNote);
  let noteSlot: { index: number; budgetTokens: number } | undefined;
  if (needNote) {
    // 说明是插进「已经压完」的序列里的，它自己那一份也得从预算线里出，所以额度按
    // 「压完还剩多少」限住：先扣这条消息的协议开销，再扣标题行（`foldedHandoffNote`
    // 把正文裁到「额度 − 标题」，标题不扣就等于说明比留给它的额度更贵）。
    // 裁完还要按真实成本复核一次：压不住就整条不插——「压完达标、加一句说明又超线」
    // 发出去照样被服务商拒，比少说一句严重得多。极端超预算那一档同理不给说明。
    const envelope = estimateMessageTokens({ role: 'user', content: '' });
    const headerTokens = handoffNoteHeaderTokens();
    const room = budget - keptTokensBeforeNote - envelope - headerTokens;
    const cap = opts.noteBudgetTokens ?? handoffNoteTokenBudget(freedBeforeNote);
    const noteBudget = Math.min(cap, headerTokens + Math.max(0, room));
    const candidate = opts.trimNote
      ? opts.trimNote({ groups: groupsCut, downgraded })
      : noteBudget >= headerTokens + HANDOFF_NOTE_MIN_BODY_TOKENS
        ? foldedHandoffNote(gone, { engine: opts.engine, budgetTokens: noteBudget })
        : '';
    const fits =
      !!candidate && keptTokensBeforeNote + estimateMessageTokens({ role: 'user', content: candidate }) <= budget;
    if (fits) {
      // 插在第一条 user 之后：那是历史起点，说明放在它后面读起来才是「在这些事之前先告诉你」。
      const firstKeptUser = kept.findIndex((message) => message.role === 'user');
      const at = firstKeptUser >= 0 ? firstKeptUser + 1 : 0;
      kept = [...kept.slice(0, at), { role: 'user', content: candidate }, ...kept.slice(at)];
      noteSlot = { index: at, budgetTokens: noteBudget };
    }
  }

  const after = totalTokens(kept);
  const freedTokens = Math.max(0, before - after);
  const changed = kept.length !== messages.length || downgraded > 0 || kept.some((m, i) => m.content !== messages[i]?.content);
  if (!changed) return undefined;
  // 「不值得压」判定：已经压进预算、但回收不到一成时撤回这次改写，保住前缀缓存。
  // 压完仍超预算时绝不撤回——那一档是「宁可难看也要发得出去」。
  if (after <= budget && freedTokens < before * MIN_COMPACT_PROGRESS) return undefined;
  return {
    messages: kept,
    dropped: messages.length - kept.length,
    groups: groupsCut,
    downgraded,
    freedTokens,
    // keptPositions 是「原文下标」表，且在建交接说明之前算完，所以它对着的就是入参下标。
    keptFrom: keptPositions.length ? keptPositions[0] : messages.length,
    recovered: anyPointer,
    folded,
    ...(noteSlot ? { note: noteSlot } : {}),
  };
}
