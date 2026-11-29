/**
 * 简单表格渲染：列对齐 + 分隔线。取值超过终端宽度按比例截断，避免脚本输出刷屏。
 */
export function renderTable(columns, rows, { maxWidth = 120 } = {}) {
  if (!columns.length) return '(空结果)';
  const header = columns.map(String);
  const lines = rows.map((row) => header.map((_, i) => formatCell(row[i])));
  const widths = header.map((name, i) => Math.max(name.length, ...lines.map((line) => (line[i] ? line[i].length : 0))));
  const total = widths.reduce((a, b) => a + b, 0) + widths.length * 3 + 1;
  const scale = total > maxWidth ? (maxWidth - widths.length * 3 - 1) / (total - widths.length * 3 - 1) : 1;
  const scaled = widths.map((w) => Math.max(4, Math.floor(w * scale)));
  const render = (cells) => '| ' + cells.map((cell, i) => String(cell).padEnd(scaled[i]).slice(0, scaled[i])).join(' | ') + ' |';
  const sep = '+' + scaled.map((w) => '-'.repeat(w + 2)).join('+') + '+';
  return [sep, render(header), sep, ...lines.map(render), sep].join('\n');
}

function formatCell(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}
