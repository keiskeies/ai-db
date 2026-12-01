import type { ToolResult } from './types';

/** 没有宿主预算时的兜底，与改造前 runtime 里写死的值一致。 */
export const MAX_MODEL_RESULT_CHARS = 16000;
/** 裁剪后仍要告诉模型怎么拿剩下的数据，否则它只能反复补问同一件事。 */
const RESULT_CONTINUATION_HINT =
  '[truncated] 上面的结果被截断了。不要假设剩下的内容：需要更多行就带上明确的 LIMIT/OFFSET 或更窄的 WHERE 重新查一次；'
  + '需要单列的完整内容（长文本/JSON/BLOB）就只 SELECT 那一列并把 LIMIT 设为 1。';
/** 预算被 summary / meta 挤到低于这个值时，宁可只给一句说明也不产出半截结构。 */
const MIN_USABLE_RESULT_CHARS = 512;
/** 取回工具名：宿主确实下发该工具、且这条调用真落库时，才允许给指针。 */
export const FETCH_RESULT_TOOL = 'fetch_result';

/**
 * 取回指引（docs/32 C7）。「带 LIMIT 重查一次」要花一次查询，还可能因数据变动查出另一套
 * 数字，而这条结果本身就在宿主的结果记录里。宿主确认 `fetch_result` 下发给模型、且这条
 * 调用真按 id 取回得动时才传（见 runtime 的 resultPointer 与宿主的 tool_runs 台账）。
 */
export function fetchResultPointer(callId?: string): string {
  return `需要这条结果的完整内容：调用 ${FETCH_RESULT_TOOL}，callId=${callId ?? '上面信封里的 resultRef'}（不要凭印象补数，也不要重查）。`;
}

/**
 * 把工具结果序列化成给模型看的文本，长度受 maxChars 约束。
 *
 * 两条裁剪路径都按预算算，不再按固定行数：
 *  - 行式结果逐行装箱，装到预算边为止。1M 窗口的模型一次能看到几百行，
 *    128K 的本地模型自动只看到几十行；原来那条「超过 50 行就砍到 50」的死规矩
 *    对两边都不对。
 *  - 非行式结果（schema、文件正文、MCP 文本）整块超预算时保留前缀，
 *    留开头永远比整块丢掉有用。
 * 两种情况都在尾部留一句续跑指引，模型才知道该带 LIMIT/OFFSET 再查一次；
 * `pointer` 说明这条结果能按 resultRef 原样取回时，指引改成取回而不是重查。
 */
export function serializeForModel(
  result: ToolResult,
  extra?: Record<string, unknown>,
  maxChars = MAX_MODEL_RESULT_CHARS,
  pointer?: string,
): string {
  const budget = Math.max(0, Math.floor(maxChars));
  // 指引文本参与预算：它总会在裁剪后的正文尾部出现一次，装箱时必须先留出位置。
  const hint = pointer ? `${RESULT_CONTINUATION_HINT}\n${pointer}` : RESULT_CONTINUATION_HINT;
  const rows = Array.isArray((result.data as { rows?: unknown[] } | undefined)?.rows)
    ? ((result.data as { rows: unknown[] }).rows as unknown[])
    : undefined;

  /** 外层字段保持和 whole 一致，只替换 data，模型读起来格式统一。 */
  const envelope = (data: unknown): string =>
    JSON.stringify({
      ok: result.ok,
      summary: result.summary,
      error: result.error,
      meta: { ...(result.meta as object | undefined), truncated: true },
      ...(extra ?? {}),
      data,
    });

  // 行式结果先逐行探测预算：全部装得下才整体 stringify（此时串本身受预算约束）；
  // 装不下就直接走逐行装箱，绝不再先把可能 GB 级的完整结果 stringify 一遍再裁——
  // 那份裁剪前的巨串正是大字段表查询时的 OOM 峰值。
  if (rows?.length) {
    let probe = envelope({ rows: [], totalRows: rows.length, rowRange: '1-999' }).length + hint.length + 1;
    let fits = true;
    for (const row of rows) {
      probe += JSON.stringify(row).length + 1;
      if (probe > budget) {
        fits = false;
        break;
      }
    }
    if (fits) {
      const whole = JSON.stringify({ ...result, ...(extra ?? {}) });
      if (whole.length <= budget) return whole;
    }
  } else if (!(typeof result.data === 'string' && result.data.length > budget)) {
    // 字符串正文本身已超预算时整体必然超预算，跳过这次无谓的全量 stringify。
    const whole = JSON.stringify({ ...result, ...(extra ?? {}) });
    if (whole.length <= budget) return whole;
  }

  const omitted = (reason: string) => envelope(`(result omitted: ${reason})${hint}`);

  /**
   * 行式结果里「连第一行都装不进预算」时的兜底（典型是 GROUP_CONCAT 把整表列并成
   * 一行、或宽表单行超长）。整行丢掉会让模型连这一行的列名都看不到，只能瞎猜；
   * 这里保留该行的 JSON 前缀，并用显式占位符标注「行被截」，模型至少知道这行开头
   * 长什么样、该不该换更窄的查询去取全。
   */
  const singleRowPrefix = (omittedReason: string): string => {
    const single = rows?.[0];
    const text = typeof single === 'object' && single !== null ? JSON.stringify(single) : String(single ?? '');
    if (!text) return omitted(omittedReason);
    // 用和下面非行式路径一致的「实测回退」：JSON 转义会让正文变长，先估再试，越界就再让。
    const tail = `…(row truncated)${hint}`;
    let room = budget - envelope('').length - tail.length - 12;
    if (room <= 40) return omitted(omittedReason);
    for (let attempt = 0; attempt < 4; attempt++) {
      const built = envelope(`${text.slice(0, room)}${tail}`);
      if (built.length <= budget) return `${built}\n`;
      room -= built.length - budget + 8;
      if (room <= 40) break;
    }
    return omitted(omittedReason);
  };

  if (rows?.length) {
    const packed: unknown[] = [];
    // 估算就带上最终会出现的 rowRange / totalRows，装箱才不会差出几十字符。
    let bytes = envelope({ rows: packed, totalRows: rows.length, rowRange: '1-999' }).length + hint.length + 1;
    for (const row of rows) {
      const size = JSON.stringify(row).length + 1;
      if (bytes + size > budget) break;
      packed.push(row);
      bytes += size;
    }
    if (!packed.length) return singleRowPrefix('the current context budget is too small for even one row; narrow the query or request fewer columns');
    const built = `${envelope({ rows: packed, totalRows: rows.length, rowRange: `1-${packed.length}` })}\n${hint}`;
    // 装箱是估算，越界就丢掉最后一行重来，绝不把超预算的内容发给模型。
    if (built.length <= budget) return built;
    packed.pop();
    if (!packed.length) return singleRowPrefix('the current context budget is too small for even one row; narrow the query or request fewer columns');
    return `${envelope({ rows: packed, totalRows: rows.length, rowRange: `1-${packed.length}` })}\n${hint}`;
  }

  if (budget < MIN_USABLE_RESULT_CHARS) return omitted('the envelope alone fills the current context budget');
  const text = typeof result.data === 'string' ? result.data : JSON.stringify(result.data ?? null);
  // 外壳（ok/summary/meta/extra）的实际长度要量出来再决定 data 能留多少；
  // JSON 转义还会让正文变长，所以裁完必须实测一次，超了就按溢出量回退。
  const tail = `…(truncated)${hint}`;
  const shellLength = envelope('').length + tail.length + 8;
  let room = budget - shellLength;
  if (room <= 0 || !text) return omitted('the envelope alone fills the current context budget');
  for (let attempt = 0; attempt < 4; attempt++) {
    const built = envelope(`${text.slice(0, room)}${tail}`);
    if (built.length <= budget) return built;
    room -= built.length - budget + 8;
    if (room <= 0) break;
  }
  return omitted('the envelope alone fills the current context budget');
}

/** 落库的 ToolResult 形状：宿主还原历史时靠它区分「工具结果」与任意 JSON。 */
function looksLikeToolResult(value: unknown): value is ToolResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.ok === 'boolean' && typeof record.summary === 'string';
}

/**
 * 还原历史时按当前预算复裁一次（docs/32 C6）。
 *
 * 落库那份上限 256KB 是给界面看的，不是给模型看的。以前还原时直接整块 `JSON.stringify`
 * 回灌：一条宽表结果几万估算 token，因为位置靠后反而活得最久，独占大半历史预算——
 * 「贵的先丢、便宜的留」里最便宜的那个漏洞。这里复用同一个 `serializeForModel`，
 * 宿主与 runtime 只有一口径。不传 maxChars 时保持旧行为（原样回灌），
 * 因为不是每个调用方都在给模型准备上下文。
 *
 * `pointer` 是取回指引（C7）：调用方确认「按 id 真能取回完整结果」时才传。工具结果交给
 * `serializeForModel` 的尾部指引（计入预算，截断与否都只出现一次）；其它形状只在真截断时
 * 追加一行，免得没截断的内容也带一条无意义的指针。
 */
export function capModelContent(value: unknown, maxChars?: number, pointer?: string): string {
  const cut = (text: string): string => {
    const hint = pointer ? `${RESULT_CONTINUATION_HINT}\n${pointer}` : RESULT_CONTINUATION_HINT;
    const room = maxChars === undefined ? text.length : Math.max(0, maxChars - hint.length - 1);
    return `${text.slice(0, room)}\n${hint}`;
  };
  if (typeof value === 'string') {
    if (!maxChars || value.length <= maxChars) return value;
    return cut(value);
  }
  if (maxChars === undefined) {
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }
  if (looksLikeToolResult(value)) return serializeForModel(value, undefined, maxChars, pointer);
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  if (text.length <= maxChars) return text;
  return cut(text);
}
