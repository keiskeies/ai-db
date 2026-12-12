const { createInterface } = require('node:readline');
const { readCredentials } = require('./credentials.cjs');

function run(options = {}) {
  // 版本号只在 asar 内（Electron 运行时）能解析到 ../../package.json；纯 Node 经 extraFiles
  // 从 resources/electron/mcp/ 拉起时该路径不存在（resources/ 下没有 package.json）。
  // 读不到就落 'unknown'，绝不能让 require 失败拖崩整个 stdio 会话。
  let pkg = { version: 'unknown' };
  try { pkg = require('../../package.json'); } catch { /* asar 外：用默认 unknown */ }
  let base, token;
  try {
    const credentials = readCredentials(options.dir);
    base = (credentials.url || 'http://127.0.0.1:28787').replace(/\/+$/, '');
    token = credentials.token;
  } catch (err) {
    process.stderr.write(`[aidb-mcp] ${err.message}\n`); // 绝不回退 AIDB_TOKEN
    process.exit(1);
  }
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  let tools;
  const wantWrite = options.allowWrite === true;
  async function loadTools() {
    if (tools) return tools;
    const response = await fetch(`${base}/api/agent/tools?for=mcp`, { headers });
    if (!response.ok) throw new Error(`GET /api/agent/tools failed: ${response.status}`);
    const body = await response.json();
    tools = (body.tools ?? []).filter((tool) => {
      const risk = tool.risk ?? 'read';
      if (risk === 'read' || risk === 'dynamic') return true;
      return wantWrite;
    });
    return tools;
  }
  const write = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
  const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
  async function callTool(name, args) {
    const response = await fetch(`${base}/api/agent/tools/${encodeURIComponent(name)}`, { method: 'POST', headers, body: JSON.stringify({ args: args ?? {}, sessionId: 'mcp' }) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) return { isError: true, content: [{ type: 'text', text: body?.error?.message ?? `HTTP ${response.status}` }] };
    return { content: [{ type: 'text', text: JSON.stringify(body.result ?? body, null, 2) }] };
  }
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let message;
    try { message = JSON.parse(text); } catch { process.stderr.write('[aidb-mcp] invalid JSON-RPC line\n'); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.id === undefined) return;
    void (async () => {
      try {
        if (message.method === 'initialize') { reply(message.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'aidb-studio', version: pkg.version } }); return; }
        if (message.method === 'ping') { reply(message.id, {}); return; }
        if (message.method === 'tools/list') { const list = await loadTools(); reply(message.id, { tools: list.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) }); return; }
        if (message.method === 'tools/call') { const name = message.params?.name; if (typeof name !== 'string') { fail(message.id, -32602, 'tools/call requires params.name'); return; } reply(message.id, await callTool(name, message.params?.arguments)); return; }
        fail(message.id, -32601, `Method not found: ${message.method}`);
      } catch (err) { fail(message.id, -32603, String(err?.message ?? err)); }
    })().catch((err) => process.stderr.write(`[aidb-mcp] request failed: ${String(err?.message ?? err)}\n`));
  });
  process.on('unhandledRejection', (err) => process.stderr.write(`[aidb-mcp] unhandled rejection: ${String(err?.message ?? err)}\n`));
  input.on('close', () => process.exit(0));
}

module.exports = { run };
