// 用法：node apps/desktop/electron/mcp-smoke.cjs "<exe路径>" [--run-as-node] [--cred <file>]
//   GUI launch（默认）      : spawn exe --mcp，校验打包态 stdout 是否只有 JSON-RPC
//   --run-as-node          : spawn exe <serve-entry.cjs> + ELECTRON_RUN_AS_NODE=1
//                            （Electron 回退形态：stdout 天然干净，用于隔离「server 本身」与「Chromium 噪声」）
//   --cred <file>          : 用临时凭据文件覆盖 AIDB_MCP_CREDENTIALS（不碰真实 userData 凭据）
//   --entry <file>         : 配合 --run-as-node，指定打包态入口（extraFiles 产物，asar 外）：
//                            <exe目录>/resources/electron/mcp/serve-entry.cjs
//                            （纯 Node 读不了 asar，不能指到 resources/app.asar/... 内部）
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { join, resolve } = require('node:path');
const exe = process.argv[2];
const runAsNode = process.argv.includes('--run-as-node');
const credFlag = process.argv.indexOf('--cred');
const credFile = credFlag > 0 ? process.argv[credFlag + 1] : null;
const entryFlag = process.argv.indexOf('--entry');
const entryFile = entryFlag > 0 ? process.argv[entryFlag + 1] : null;
if (!exe || exe.startsWith('--')) {
  console.error('usage: node mcp-smoke.cjs <exe> [--run-as-node] [--cred <file>] [--entry <file>]');
  process.exit(2);
}
const args = runAsNode ? [entryFile ? resolve(entryFile) : join(__dirname, 'mcp', 'serve-entry.cjs')] : ['--mcp'];
const env = { ...process.env };
if (runAsNode) env.ELECTRON_RUN_AS_NODE = '1';
if (credFile) env.AIDB_MCP_CREDENTIALS = resolve(credFile);
const child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
const rl = createInterface({ input: child.stdout });
const lines = [];
let stderr = '';
child.stderr.on('data', (c) => { stderr += c; });
const pending = new Map();
rl.on('line', (line) => {
  lines.push(line);
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
const call = (id, method, params) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error(`timeout ${method}`)), 10000);
  pending.set(id, (m) => { clearTimeout(t); res(m); });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
child.on('error', (err) => { console.error('SMOKE_FAIL spawn:', err.message); process.exit(1); });
(async () => {
  try {
    const init = await call(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
    if (init.result?.serverInfo?.name !== 'aidb-studio') throw new Error('bad serverInfo');
    const listed = await call(2, 'tools/list', {});
    const names = (listed.result?.tools ?? []).map((t) => t.name);
    if (!names.includes('list_connections')) throw new Error('missing list_connections');
    for (const l of lines) JSON.parse(l); // 每行必须是 JSON-RPC
    console.log('SMOKE_OK', runAsNode ? 'mode=run-as-node' : 'mode=gui', 'tools=', names.length, 'stderr_empty=', stderr.trim() === '');
    child.stdin.end();
  } catch (err) {
    console.error('SMOKE_FAIL', err.message, '\nSTDERR:', stderr.slice(0, 400));
    child.kill(); process.exit(1);
  }
})();
