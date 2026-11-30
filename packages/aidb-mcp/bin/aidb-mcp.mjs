#!/usr/bin/env node
const sub = process.argv[2];
if (sub === 'pair') {
  // 通过参数显式告知 pair.mjs 它是 CLI 入口（dispatcher 下 argv[1] 不是它自己）。
  const { runPair } = await import('./pair.mjs');
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (question) => new Promise((resolve) => rl.question(question, resolve));
  const result = await runPair({ ask, allowWrite: process.argv.includes('--allow-write') });
  rl.close();
  if (!result.ok) process.exit(1);
} else if (!sub || sub === 'serve' || sub === 'server' || (sub ?? '').startsWith('--')) {
  // 无参数或 --allow-write 等标志位都是启动 MCP server（server.mjs 自己解析 argv）。
  await import('./server.mjs');
} else {
  process.stderr.write('用法: aidb-mcp [pair] [--allow-write]\n  (无参数)          以 stdio MCP Server 运行\n  pair              一次性配对，写入本地只读凭据\n  pair --allow-write 以可写模式配对（需桌面端勾选「允许写」）\n  --allow-write     以写模式启动 MCP Server（需凭据 scope 为 mcp:write，网关裁决）\n');
  process.exit(1);
}
