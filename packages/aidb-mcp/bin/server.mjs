#!/usr/bin/env node
/**
 * AiDB MCP Server (stdio) — headless, reads the credential file written by `aidb-mcp pair`.
 * stdout carries ONLY line-delimited JSON-RPC; all diagnostics go to stderr.
 */
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { readCredentials } from './credentials.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

let base;
let token;
try {
  const credentials = readCredentials();
  base = (credentials.url || 'http://127.0.0.1:8787').replace(/\/+$/, '');
  token = credentials.token;
} catch (err) {
  // 只接受 pair 颁发的设备令牌；AIDB_TOKEN 是网关主令牌，绝不能作为降级凭据。
  process.stderr.write(`[aidb-mcp] ${err.message}；AIDB_TOKEN/AIDB_URL 环境变量不再受支持。\n`);
  process.exit(1);
}

const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
let tools;
const wantWrite = process.argv.includes('--allow-write');

async function loadTools() {
  if (tools) return tools;
  const response = await fetch(`${base}/api/agent/tools?for=mcp`, { headers });
  if (!response.ok) throw new Error(`GET /api/agent/tools failed: ${response.status}`);
  const body = await response.json();
  // 网关按凭据 scope 返回白名单（readonly 只读 / write 含受控写）。这里只做本地
  // 过滤帮助客户端看到与凭据能力匹配的工具：read/dynamic 永远列出，写工具只在
  // 显式 --allow-write 时列出（网关仍会在调用时逐条裁决）。
  tools = (body.tools ?? []).filter((tool) => {
    const risk = tool.risk ?? 'read';
    if (risk === 'read' || risk === 'dynamic') return true;
    return wantWrite;
  });
  return tools;
}

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  write({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

async function callTool(name, args) {
  const response = await fetch(`${base}/api/agent/tools/${encodeURIComponent(name)}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ args: args ?? {}, sessionId: 'mcp' }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = body?.error?.message ?? `HTTP ${response.status}`;
    return { isError: true, content: [{ type: 'text', text: message }] };
  }
  return { content: [{ type: 'text', text: JSON.stringify(body.result ?? body, null, 2) }] };
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    process.stderr.write('[aidb-mcp] invalid JSON-RPC line\n');
    return;
  }
  // JSON.parse('null'/'42'/字符串) 不抛错但返回非对象；访问 .id 会 TypeError 直接崩掉整个会话。
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.id === undefined) return;
  void (async () => {
    try {
      if (message.method === 'initialize') {
        reply(message.id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'aidb-studio', version: pkg.version },
        });
        return;
      }
      if (message.method === 'ping') {
        reply(message.id, {});
        return;
      }
      if (message.method === 'tools/list') {
        const list = await loadTools();
        reply(message.id, {
          tools: list.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
        });
        return;
      }
      if (message.method === 'tools/call') {
        const name = message.params?.name;
        if (typeof name !== 'string') {
          fail(message.id, -32602, 'tools/call requires params.name');
          return;
        }
        reply(message.id, await callTool(name, message.params?.arguments));
        return;
      }
      fail(message.id, -32601, `Method not found: ${message.method}`);
    } catch (err) {
      fail(message.id, -32603, String(err?.message ?? err));
    }
  })().catch((err) => {
    // 客户端断开后 write() 可能抛 EPIPE；不能让它变成未处理的 rejection 拖垮进程。
    process.stderr.write(`[aidb-mcp] request failed: ${String(err?.message ?? err)}\n`);
  });
});

process.on('unhandledRejection', (err) => {
  process.stderr.write(`[aidb-mcp] unhandled rejection: ${String(err?.message ?? err)}\n`);
});
input.on('close', () => process.exit(0));
