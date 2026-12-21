#!/usr/bin/env node
/**
 * 向 en.json / zh-CN.json 追加缺失键：按 codepoint 位置插入到正确行序，
 * 逐行保留原文件行内容（不重新序列化值），CRLF 保持，无尾部换行。
 * 幂等：键已存在即跳过。用法：node scripts/splice-i18n.cjs <file> "键=值" ...
 */
const fs = require('fs');
const path = require('path');

function keyOf(bodyLine) {
  const m = /^\s*"([^"]+)":/.exec(bodyLine);
  return m ? m[1] : undefined;
}

function spliceCatalog(raw, additions) {
  const sep = raw.includes('\r\n') ? '\r\n' : '\n';
  const hasDangling = raw.endsWith('\n') || raw.endsWith('\r');
  const bodyText = (raw.includes('\r\n') ? raw.replace(/\r\n/g, '\n') : raw);
  const lines = bodyText.split('\n');
  // 首行 '{'，末行 '}'（可能带尾部换行，先去掉空行）
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  if (lines[0].trim() !== '{' || lines[lines.length - 1].trim() !== '}') {
    throw new Error('unexpected file shape');
  }
  const body = lines.slice(1, -1);
  const existing = new Set(body.map(keyOf).filter(Boolean));
  const toAdd = [...additions.entries()].filter(([k]) => !existing.has(k));
  if (!toAdd.length) return { raw, added: 0 };
  const sorted = toAdd.map(([k, v]) => ({ key: k, line: `  "${k}": ${JSON.stringify(v)}` }));
  for (const item of sorted) {
    let lo = 0;
    let hi = body.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const k = keyOf(body[mid]);
      if (k === undefined || k < item.key) lo = mid + 1;
      else hi = mid;
    }
    body.splice(lo, 0, item.line);
  }
  // 除最后一行外每行以 ',' 结尾
  for (let i = 0; i < body.length - 1; i += 1) {
    if (!body[i].endsWith(',')) body[i] += ',';
  }
  body[body.length - 1] = body[body.length - 1].replace(/,$/, '');
  const joined = ['{', ...body, '}'].join(sep);
  const next = hasDangling ? joined + '\n' : joined;
  return { raw: next, added: sorted.length };
}

const files = [];
const additions = new Map();
for (const arg of process.argv.slice(2)) {
  const eq = arg.indexOf('=');
  if (eq > 0) additions.set(arg.slice(0, eq), arg.slice(eq + 1));
  else files.push(arg);
}
if (!files.length) {
  console.error('usage: node scripts/splice-i18n.cjs <locale.json> "键=值" ...');
  process.exit(1);
}
for (const file of files) {
  const abs = path.resolve(process.cwd(), file);
  if (!fs.existsSync(abs)) {
    console.error(`missing: ${file}`);
    continue;
  }
  const { raw, added } = spliceCatalog(fs.readFileSync(abs, 'utf8'), additions);
  fs.writeFileSync(abs, raw);
  console.log(`${file}: +${added} key(s)`);
}
