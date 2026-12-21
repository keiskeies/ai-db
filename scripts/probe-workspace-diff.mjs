// 诊断 E1：验证 /workspace/manifest + /workspace/diff 真实返回（带 demo 卡片/记忆的 wsManifest 会否被 diff 识别）
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const gatewayEntry = join(root, 'apps', 'gateway', 'dist', 'index.js');
const TOKEN = 'probe-token';
const home = mkdtempSync(join(tmpdir(), 'aidb-ws-probe-'));
const port = 8799;
const gatewayEnv = {
  ...process.env,
  NODE_OPTIONS: [process.env.NODE_OPTIONS, '--openssl-legacy-provider'].filter(Boolean).join(' '),
  AIDB_HOME: home,
  AIDB_HOST: '127.0.0.1',
  AIDB_PORT: String(port),
  AIDB_PUBLIC_URL: `http://127.0.0.1:${port + 1}`,
  AIDB_TOKEN: TOKEN,
  AIDB_SECRET: 'aidb-e2e-master-secret-2026-32bytes',
  AIDB_SECRET_CANARY: 'v2.4flrgnhv7ahzNYpo.dYoosrnsFvo67od1xCJWtw==.0cNT4kjKi264/DfUXlTuugnHFkeuyzOITMOKpCua5PPnbbUYbq8gx5l0AQ==',
  AIDB_STATIC_DIR: join(root, 'apps', 'desktop', 'dist'),
  NODE_ENV: 'production',
};
delete gatewayEnv.ELECTRON_RUN_AS_NODE;
const gateway = spawn(process.execPath, [gatewayEntry], { env: gatewayEnv, stdio: ['ignore', 'pipe', 'pipe'] });
const logs = [];
gateway.stdout.on('data', (d) => logs.push(String(d)));
gateway.stderr.on('data', (d) => logs.push(String(d)));
const bridge = `http://127.0.0.1:${port}`;

const waitHealth = async (path, timeout = 20000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(bridge + path, { headers: { authorization: `Bearer ${TOKEN}` } });
      if (res.ok) { const body = await res.json(); if (body?.ready || body?.ok) return; }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`bridge not ready ${path}: ${logs.join('').slice(-800)}`);
};

try {
  await waitHealth('/api/health');
  await waitHealth('/api/health/ready');
  const api = async (path, init = {}) => {
    const res = await fetch(`${bridge}/api${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) } });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    if (!res.ok) throw new Error(`api ${path} -> ${res.status}: ${text.slice(0, 200)}`);
    return { body, status: res.status };
  };

  const { body: m } = await api('/workspace/manifest');
  const manifest = m.manifest;
  console.log('manifest connections:', manifest.connections.map((c) => `${c.engine}:${c.name}=${c.key}`).join(' | '));
  console.log('manifest dashboards:', JSON.stringify(manifest.dashboards ?? []).slice(0, 300));
  console.log('manifest memories:', JSON.stringify(manifest.memories ?? []).slice(0, 200));
  const demoKey = manifest.connections.find((c) => c.engine === 'sqlite')?.key;

  const wsManifest = {
    ...manifest,
    dashboards: [...(manifest.dashboards ?? []), {
      connectionKey: demoKey,
      database: '',
      cards: [{ title: 'E1 工作区导入卡', sql: 'SELECT COUNT(*) AS n FROM orders', chartType: 'bar' }],
    }],
    memories: [...(manifest.memories ?? []), { scopeType: 'connection', scopeKey: demoKey, kind: 'glossary', title: 'E1口径', content: '工作区 e2e 口径' }],
  };
  const { body: diff } = await api('/workspace/diff', { method: 'POST', body: JSON.stringify({ manifest: wsManifest }) });
  console.log('diff items:');
  for (const item of diff.items) {
    console.log(`  ${item.kind} key=${JSON.stringify(item.key)} status=${item.status} incomingKeys=${Object.keys(item.incoming ?? {})} incomingTitle=${(item.incoming?.cards ?? [])[0]?.title ?? item.incoming?.title ?? item.incoming?.name ?? item.incoming?.content ?? ''}`);
  }
  console.log('pendingConnections:', diff.pendingConnections);
  const titleSeen = diff.items.some((i) => {
    const t = i.incoming?.cards?.[0]?.title ?? i.incoming?.title ?? i.incoming?.name;
    return t === 'E1 工作区导入卡';
  });
  console.log('E1 card title present in diff items?', titleSeen);
} finally {
  gateway.kill('SIGTERM');
  await once(gateway, 'exit').catch(() => {});
}
