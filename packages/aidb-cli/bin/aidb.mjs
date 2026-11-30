#!/usr/bin/env node
/**
 * AiDB CLI — 让 AiDB 进入脚本与 CI。
 * 配对后所有命令走只读凭据；写操作默认拒绝（服务端按 cli:readonly scope 强制）。
 */
import { readFileSync } from 'node:fs';
import { createClient, loadedClient, printResult } from './client.mjs';

const USAGE = `用法:
  aidb pair                                   一次性配对，写入本地只读凭据
  aidb connections [--json]                  列出连接（脱敏视图）
  aidb schema --connection <id> [--json]     输出表结构 JSON
  aidb query --connection <id> --sql "..." [--limit N] [--format json|table]
  aidb run --connection <id> --file report.sql [--limit N] [--format json|table]
  aidb export --connection <id> --table <t> [--format csv|json] [--limit N] [--output path]
  aidb workspace export --output file.json         导出工作区包（仅连接定义、仪表板、口径等；不含凭据）
  aidb workspace import --input file.json [--decisions k1=v1,k2=v2]  按差异决策导入（默认全部 merge）
  aidb workspace diff --input file.json           对比当前工作区与包内内容，输出差异
  aidb serve                                 启动无头网关（仅本机构建）
  aidb mcp                                   以 stdio 运行 MCP Server（复用 @aidb-studio/aidb-studio）

环境变量:
  AIDB_URL    网关地址（默认 http://127.0.0.1:8787）
  AIDB_TOKEN  主令牌（CI 里可注入；等价于主令牌权限，服务端裁决）

退出码: 0 成功 / 1 运行或网关错误 / 2 用法错误
`;

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function fail(message, exitCode = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(exitCode);
}

async function requireCredentials() {
  const url = arg('url', process.env.AIDB_URL);
  const token = arg('token', process.env.AIDB_TOKEN);
  return loadedClient({ url, token });
}

const sub = process.argv[2];

if (sub === 'pair') {
  const { runPair } = await import('./pair.mjs');
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (question) => new Promise((resolve) => rl.question(question, resolve));
  const result = await runPair({ ask });
  rl.close();
  if (!result.ok) process.exit(1);
} else if (sub === 'connections') {
  const client = await requireCredentials();
  try {
    const data = await client.api('/connections');
    printResult(data, hasFlag('--json') || !process.stdout.isTTY ? 'json' : 'table');
  } catch (err) {
    fail(String(err?.message ?? err), err?.exitCode ?? 1);
  }
} else if (sub === 'schema') {
  const connectionId = arg('connection', arg('connectionId'));
  if (!connectionId) fail('schema 需要 --connection <id>');
  const client = await requireCredentials();
  try {
    const database = arg('database', '');
    const path = `/connections/${encodeURIComponent(connectionId)}/schema${database ? `?database=${encodeURIComponent(database)}` : ''}`;
    const data = await client.api(path);
    printResult(data, 'json');
  } catch (err) {
    fail(String(err?.message ?? err), err?.exitCode ?? 1);
  }
} else if (sub === 'query' || sub === 'run') {
  const connectionId = arg('connection', arg('connectionId'));
  const sql = sub === 'query' ? arg('sql') : undefined;
  const file = sub === 'run' ? arg('file') : undefined;
  if (!connectionId) fail(`${sub} 需要 --connection <id>`);
  if (sub === 'query' && !sql) fail('query 需要 --sql "..."');
  if (sub === 'run' && !file) fail('run 需要 --file report.sql');
  const limit = arg('limit', '1000');
  const format = arg('format', process.stdout.isTTY ? 'table' : 'json');
  const client = await requireCredentials();
  const body = {
    connectionId,
    sql: sub === 'query' ? sql : readFileSync(file, 'utf8'),
    ...(arg('database') ? { database: arg('database') } : {}),
    limit: Number(limit) || 1000,
    allowMulti: hasFlag('allow-multi'),
  };
  try {
    const data = await client.api('/query', { method: 'POST', body });
    printResult(data, format);
  } catch (err) {
    fail(String(err?.message ?? err), err?.exitCode ?? 1);
  }
} else if (sub === 'export') {
  const connectionId = arg('connection', arg('connectionId'));
  const table = arg('table');
  const sql = arg('sql');
  const format = arg('format', 'csv');
  const output = arg('output');
  if (!connectionId) fail('export 需要 --connection <id>');
  if (!table && !sql) fail('export 需要 --table <t> 或 --sql "..."');
  const limit = arg('limit', '10000');
  const client = await requireCredentials();
  try {
    const data = await client.api('/export', {
      method: 'POST',
      body: {
        connectionId,
        ...(table ? { table } : { sql }),
        ...(arg('database') ? { database: arg('database') } : {}),
        format,
        limit: Number(limit) || 10000,
      },
    });
    if (output) {
      const download = data?.downloadUrl ?? `/api/export/file?path=${encodeURIComponent(data?.file?.path ?? '')}`;
      const response = await fetch(`${client.base}${download}`, { headers: client.headers });
      if (!response.ok) throw new Error(`下载导出文件失败：HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      const { writeFileSync } = await import('node:fs');
      writeFileSync(output, buffer);
      process.stdout.write(`已导出 ${output}（${buffer.length} 字节）\n`);
    } else {
      printResult(data, 'json');
    }
  } catch (err) {
    fail(String(err?.message ?? err), err?.exitCode ?? 1);
  }
} else if (sub === 'workspace') {
  const action = process.argv[3];
  const output = arg('output');
  const input = arg('input');
  const client = await requireCredentials();
  try {
    if (action === 'export') {
      if (!output) fail('workspace export 需要 --output file.json');
      const data = await client.api('/workspace/manifest');
      const { writeFileSync } = await import('node:fs');
      writeFileSync(output, JSON.stringify(data.manifest ?? data, null, 2) + '\n', 'utf8');
      process.stdout.write(`已导出工作区包到 ${output}\n`);
    } else if (action === 'diff') {
      if (!input) fail('workspace diff 需要 --input file.json');
      const manifest = JSON.parse(readFileSync(input, 'utf8'));
      const data = await client.api('/workspace/diff', { method: 'POST', body: { manifest } });
      printResult(data, 'json');
    } else if (action === 'import') {
      if (!input) fail('workspace import 需要 --input file.json');
      const manifest = JSON.parse(readFileSync(input, 'utf8'));
      const decisions = String(arg('decisions', '')).split(',').filter(Boolean).map((pair) => {
        const sep = pair.lastIndexOf('=');
        if (sep === -1) return null;
        const kindKey = pair.slice(0, sep);
        const choice = pair.slice(sep + 1);
        const idx = kindKey.lastIndexOf(':');
        if (idx === -1) return null;
        return { kind: kindKey.slice(0, idx), key: kindKey.slice(idx + 1), choice };
      }).filter(Boolean);
      const data = await client.api('/workspace/import', { method: 'POST', body: { manifest, decisions } });
      printResult(data, 'json');
      if (data.pendingConnections?.length) process.stderr.write(`提示：${data.pendingConnections.length} 个连接在本地缺失，请先导入连接\n`);
    } else {
      fail('workspace 需要子命令：export | import | diff', 2);
    }
  } catch (err) {
    fail(String(err?.message ?? err), err?.exitCode ?? 1);
  }
} else if (sub === 'serve') {
  fail('aidb serve 需要本机构建网关；当前版本请直接运行桌面端并打开 Bridge，或使用 `npm --workspace apps/gateway run build` 后调用网关入口。', 1);
} else if (sub === 'mcp') {
  fail('`aidb mcp` 复用 @aidb-studio/aidb-studio；请直接使用：npx -y @aidb-studio/aidb-studio', 1);
} else if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
  process.stdout.write(USAGE);
} else {
  process.stderr.write(USAGE);
  process.exit(2);
}
