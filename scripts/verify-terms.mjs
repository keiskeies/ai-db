/**
 * 用户可见术语检查（docs/28 B7）。
 *
 * 规则表与 docs/29-glossary.md 一一对应：命中「禁止混用」列就失败。
 * 生成物（i18n 词库）不扫——那里面的中文键必然来自源码，源码这一关把住就够了。
 */
import fs from 'node:fs';

const RULES = [
  { term: 'AI 助手', forbidden: ['AI 数据库搭档', 'AI 伙伴', 'AI 搭档', 'AI 助理', 'AI Helper', 'AI Database Partner'] },
  { term: '离线演示模型', forbidden: ['Demo Reasoner', 'Local Reasoner', '内置离线推理'] },
  { term: '仪表板', forbidden: ['仪表盘', '看板'] },
  { term: '工具箱', forbidden: ['工具中心'] },
  { term: '权限模式', forbidden: ['授权模式'] },
  { term: '审批', forbidden: ['授权确认'] },
];

const SKIP_DIRS = new Set(['node_modules', 'dist', '.expo', 'build', 'i18n']);
const EXCLUDE = ['docs/29-glossary.md', 'docs/28-product-ux-optimization-plan.md'];

function walk(dir, acc = []) {
  for (const entry of fs.readdirSync(dir)) {
    const p = `${dir}/${entry}`;
    if (EXCLUDE.includes(p)) continue;
    const stat = fs.statSync(p);
    if (stat.isDirectory()) {
      if (SKIP_DIRS.has(entry)) continue;
      walk(p, acc);
    } else if (/\.(tsx?|jsx?|md)$/.test(entry) && !/\.d\.ts$/.test(entry)) {
      acc.push(p);
    }
  }
  return acc;
}

const files = [
  ...walk('apps/desktop/src'),
  ...walk('apps/mobile/src'),
  ...walk('scripts', []).filter((f) => f.endsWith('e2e.mjs')),
  ...(fs.existsSync('README.md') ? ['README.md'] : []),
  ...fs
    .readdirSync('docs')
    .filter((f) => f.endsWith('.md') && !EXCLUDE.includes(`docs/${f}`))
    .map((f) => `docs/${f}`),
];

const hits = [];
for (const file of files) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.includes('verify-terms-allow')) return;
    for (const rule of RULES) {
      for (const bad of rule.forbidden) {
        const at = line.toLowerCase().indexOf(bad.toLowerCase());
        if (at === -1) continue;
        hits.push(`${file}:${index + 1}: 用「${rule.term}」，不要写「${bad}」 — ${line.trim().slice(0, 100)}`);
      }
    }
  });
}

console.log(`terminology: ${files.length} files scanned, ${hits.length} violations`);
for (const hit of hits.slice(0, 40)) console.log('  ' + hit);
if (hits.length) {
  console.log('\nSee docs/29-glossary.md for the agreed wording.');
  process.exitCode = 1;
}
