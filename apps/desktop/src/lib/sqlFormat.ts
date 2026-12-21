// 格式化 SQL：token 级词法 + 排版（docs/36 §5.2 U-2 重写）。
//
// 旧实现（整段正则）的缺陷：\b关键字\b 无差别大写化会把字符串字面量与注释里的
// 同形单词也改写，且 \s+ 折叠会把下一行并进 -- 行注释。本模块先做一次词法扫描，
// 把字面量与注释切成不可触碰的 token，再在 token 流上排版。字面量与注释内部
// 逐字符原样保留，是修复的核心（test/sqlformat.test.ts 钉死）。
//
// 排版定稿（相对旧正则版的有意差异，均为旧版缺陷的修正）：
// 1) 字面量/注释内部的关键字不再大写、不再断行，内部空白不折叠；
// 2) 多字短语（LEFT JOIN / GROUP BY / UNION ALL …）两词同行、整组大写
//    （旧版会拆成 LEFT\nJOIN）；
// 3) select 作为子句关键字参与前置断行（UNION ALL 后的 SELECT 另起一行；
//    首个 token 永不断行）；
// 4) 比较运算符（= != <> < > <= >= ||）两侧紧连，不带源空格；
//    * + - / % 等非比较运算符按源空格保留（SELECT * 不会变成 SELECT*）；
// 5) 括号内逗号补一个空格（COUNT(a, b)），顶层逗号换行加两格缩进；
//    判定沿用旧版：逗号之后最先遇到的括号若是 ')' 则在括号内，不断行；
// 6) 行注释（--）之后强制换行，块注释原样；
// 7) 空/纯空白输入返回空串（旧版返回 '\n'）；
// 8) in 大写（旧版关键字表缺 in）；between/is/like 等仍未收录，保持小写；
// 9) 形如 foo$set 的标识符不再被部分大写（旧版 \b 把 $ 视作单词边界所致）。
//
// 词法范围：单引号字符串（'' 双写转义）、双引号标识符（"" 转义）、反引号与方括号
// 标识符（内部字符原样保留）、行注释 -- 到行尾、块注释 /* */ 原样保留；未闭合的
// 引号/注释吃到输入结束（编辑器中间态不抛错）。
// 不支持美元引用（$$ / $tag$ 风格）：此类方言的引号会被按普通标识符/运算符切分，
// 其中的关键字可能仍会被大写化；当前产品未提供相关引擎，如将来需要请扩展词法器。
//
// 复杂度：词法单遍 O(n)；排版对 token 常数次线性扫描。关键字判定走常量 Set，
// 不按调用构造正则。实测 5000 字符 SQL 为个位数毫秒。formatSql 不抛异常。

// 多字短语：命中时整组大写、两词同行；前后都有空白时在短语前断行。
const PHRASES = new Set([
  'union all', 'group by', 'order by',
  'left join', 'right join', 'inner join', 'outer join', 'cross join',
  'insert into', 'delete from', 'create table', 'alter table', 'drop table',
]);

// 需在其前方断行的子句关键字（首个 token 永不断行；短语的第二词不断行，
// 以免 LEFT JOIN 被拆成两行）。
const BREAK_WORDS = new Set([
  'select', 'from', 'where', 'having', 'limit', 'offset',
  'join', 'values', 'set', 'returning', 'union',
]);

// 仅大写、不参与断行判定的关键字（by/into/all/left 等只作为短语成分大写）。
const UPPER_WORDS = new Set([
  'select', 'from', 'where', 'having', 'limit', 'offset', 'union',
  'join', 'on', 'in', 'values', 'set', 'update', 'returning', 'with',
  'as', 'and', 'or', 'not', 'null', 'asc', 'desc',
  'count', 'sum', 'avg', 'min', 'max',
]);

// 两侧紧连的比较运算符；其余运算符（* + - / 等）按源空格保留，
// 以免 SELECT * 变 SELECT*、select -1 变 select-1。
const TIGHT_OPS = new Set(['=', '==', '!=', '<>', '<', '>', '<=', '>=', '||']);

interface Token {
  kind: 'str' | 'bare' | 'comment' | 'op' | 'num' | 'punct';
  /** 源文本原样（bare 命中大写规则时在渲染阶段转大写）。 */
  text: string;
  /** bare token 的小写形式，用于关键字/短语判定。 */
  lower?: string;
  /** token 前是否有源空白；等价于旧版正则里的 \s+ 前置条件。 */
  wsBefore: boolean;
}

function isWs(c: string | undefined): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';
}

function tokenize(input: string): Token[] {
  const out: Token[] = [];
  const n = input.length;
  let i = 0;
  while (i < n) {
    const c = input[i];
    if (isWs(c)) { i += 1; continue; }
    const wsBefore = i > 0 && isWs(input[i - 1]);
    // 单引号字符串：'' 为内嵌单引号；未闭合时吃到输入结束。
    if (c === '\'') {
      let j = i + 1;
      while (j < n) {
        if (input[j] === '\'') {
          if (j + 1 < n && input[j + 1] === '\'') { j += 2; continue; }
          j += 1;
          break;
        }
        j += 1;
      }
      out.push({ kind: 'str', text: input.slice(i, j), wsBefore });
      i = j;
      continue;
    }
    // 双引号标识符："" 为内嵌双引号；未闭合时吃到输入结束。
    if (c === '"') {
      let j = i + 1;
      while (j < n) {
        if (input[j] === '"') {
          if (j + 1 < n && input[j + 1] === '"') { j += 2; continue; }
          j += 1;
          break;
        }
        j += 1;
      }
      out.push({ kind: 'str', text: input.slice(i, j), wsBefore });
      i = j;
      continue;
    }
    // 行注释：-- 到行尾（不含换行本身）。
    if (c === '-' && input[i + 1] === '-') {
      let j = i + 2;
      while (j < n && input[j] !== '\n') j += 1;
      out.push({ kind: 'comment', text: input.slice(i, j), wsBefore });
      i = j;
      continue;
    }
    // 块注释：/* … */；未闭合时吃到输入结束。内部空白原样保留。
    if (c === '/' && input[i + 1] === '*') {
      let j = i + 2;
      while (j + 1 < n && !(input[j] === '*' && input[j + 1] === '/')) j += 1;
      j = Math.min(j + 2, n);
      out.push({ kind: 'comment', text: input.slice(i, j), wsBefore });
      i = j;
      continue;
    }
    // 反引号 / 方括号包裹的标识符：内部原样保留；未闭合时吃到输入结束。
    if (c === '`' || c === '[') {
      const closer = c === '`' ? '`' : ']';
      const j = input.indexOf(closer, i + 1);
      const end = j === -1 ? n : j + 1;
      out.push({ kind: 'str', text: input.slice(i, end), wsBefore });
      i = end;
      continue;
    }
    // 数字：前导数字或 .数字；后续字母数字/点并入（1.5、1e5、0x1F 照旧粘连）。
    if ((c >= '0' && c <= '9') || (c === '.' && (input[i + 1] ?? '') >= '0' && (input[i + 1] ?? '') <= '9')) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_.]/.test(input[j])) j += 1;
      out.push({ kind: 'num', text: input.slice(i, j), wsBefore });
      i = j;
      continue;
    }
    // 裸标识符：唯一可参与大写/断行判定的 token。
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(input[j])) j += 1;
      const text = input.slice(i, j);
      out.push({ kind: 'bare', text, lower: text.toLowerCase(), wsBefore });
      i = j;
      continue;
    }
    // 结构性标点单字符切分。
    if (c === ';' || c === '(' || c === ')' || c === ',' || c === '.') {
      out.push({ kind: 'punct', text: c, wsBefore });
      i += 1;
      continue;
    }
    // 其余为运算符：连续合并（<=、!=、|| 等），但遇空白、字母数字下划线、引号、
    // 括号、逗号、分号、点号或 -- 注释起点即断——保证 e||limit 中的 limit 仍是
    // 独立裸词（旧版 \b 词边界语义），也不会把 =1 并成一个 token。
    let j = i + 1;
    while (
      j < n &&
      !/[ \t\n\r\f\vA-Za-z0-9_'"`[/.();,]/.test(input[j]) &&
      !(input[j] === '-' && input[j + 1] === '-')
    ) j += 1;
    out.push({ kind: 'op', text: input.slice(i, j), wsBefore });
    i = j;
  }
  return out;
}

/** 格式化 SQL：字面量与注释逐字符保留；不抛异常；非空输出以换行结尾。 */
export function formatSql(input: string): string {
  const tokens = tokenize(input);
  const n = tokens.length;
  if (n === 0) return '';
  const lowerOf = (k: number) => tokens[k].lower ?? '';
  const isBare = (k: number) => tokens[k].kind === 'bare';
  const hasWsAfter = (k: number) => k + 1 < n && tokens[k + 1].wsBefore;

  // sep[k]：token k 之前渲染的分隔符。初值为源空白折叠（' ' 或 ''）。
  const sep: string[] = new Array(n);
  const upper: boolean[] = new Array(n).fill(false);
  for (let k = 0; k < n; k += 1) sep[k] = k === 0 ? '' : tokens[k].wsBefore ? ' ' : '';

  // 比较运算符两侧紧连。
  for (let k = 0; k < n; k += 1) {
    const tk = tokens[k];
    if (tk.kind !== 'op' || !TIGHT_OPS.has(tk.text)) continue;
    if (k > 0) sep[k] = '';
    if (k + 1 < n) sep[k + 1] = '';
  }

  // 短语断行 + 整组大写；短语第二词标记（禁止其独立断行拆词）。
  const phraseSecond: boolean[] = new Array(n).fill(false);
  for (let k = 0; k + 1 < n; k += 1) {
    if (!isBare(k) || !isBare(k + 1)) continue;
    if (!PHRASES.has(`${lowerOf(k)} ${lowerOf(k + 1)}`)) continue;
    if (tokens[k].wsBefore && hasWsAfter(k + 1)) {
      sep[k] = '\n';
      phraseSecond[k + 1] = true;
    }
    upper[k] = true;
    upper[k + 1] = true;
    k += 1;
  }

  // 子句关键字断行（短语第二词除外）。
  for (let k = 0; k < n; k += 1) {
    const tk = tokens[k];
    if (tk.kind !== 'bare' || phraseSecond[k]) continue;
    if (!BREAK_WORDS.has(tk.lower ?? '')) continue;
    if (!tk.wsBefore || !hasWsAfter(k)) continue;
    sep[k] = '\n';
  }

  // 单词大写。
  for (let k = 0; k < n; k += 1) {
    if (isBare(k) && UPPER_WORDS.has(lowerOf(k))) upper[k] = true;
  }

  // 行注释之后强制换行（旧版 \s+ 折叠会把下一行并进注释行，破坏语句）。
  for (let k = 0; k + 1 < n; k += 1) {
    const tk = tokens[k];
    if (tk.kind === 'comment' && tk.text.startsWith('--')) sep[k + 1] = '\n';
  }

  // 逗号：沿旧版判定——逗号之后最先遇到的括号若是 ')' 则在括号内，补单空格；
  // 否则（先遇 '(' 或不再有括号）视为顶层，断行加两格缩进。
  const commaBreak: boolean[] = new Array(n).fill(false);
  for (let k = 0; k < n; k += 1) {
    const tk = tokens[k];
    if (tk.kind !== 'punct' || tk.text !== ',') continue;
    let firstBracket: string | undefined;
    for (let m = k + 1; m < n; m += 1) {
      const p = tokens[m];
      if (p.kind === 'punct' && (p.text === '(' || p.text === ')')) { firstBracket = p.text; break; }
    }
    if (firstBracket === ')') {
      if (k + 1 < n && sep[k + 1] !== '\n') sep[k + 1] = ' ';
    } else {
      commaBreak[k] = true;
    }
  }

  // 渲染：断行逗号在文本后追加 '\n  ' 并吞掉下一 token 的分隔符。
  const parts: string[] = [];
  let absorb = false;
  for (let k = 0; k < n; k += 1) {
    const tk = tokens[k];
    if (k > 0 && !absorb) parts.push(sep[k]);
    absorb = false;
    parts.push(upper[k] ? tk.text.toUpperCase() : tk.text);
    if (commaBreak[k]) {
      parts.push('\n  ');
      absorb = true;
    }
  }
  let result = parts.join('');
  if (!result.endsWith('\n')) result += '\n';
  return result;
}
