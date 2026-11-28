import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { createGateway } from '../src/server';
import { listenRandom } from './helpers';
import { lanAddresses } from '../src/routes/shared';

const TOKEN = 'pairing-lan-test-token';

// 通配绑定会广播 mDNS，单测不需要多播流量。
process.env.AIDB_MDNS = '0';

async function startGateway(host: string) {
  const home = mkdtempSync(join(tmpdir(), 'aidb-pairing-lan-'));
  for (const dir of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(home, dir), { recursive: true });
  const gateway = await createGateway({
    home,
    dbPath: join(home, 'aidb.db'),
    secret: 'pairing-lan-test-secret',
    token: TOKEN,
    demoDir: join(home, 'demo'),
    exportDir: join(home, 'exports'),
    importDir: join(home, 'imports'),
    backupDir: join(home, 'backups'),
    attachmentDir: join(home, 'attachments'),
    staticDir: join(home, 'static-missing'),
    port: 0,
    host,
    production: false,
  });
  // 反代单测靠 mDNS 关闭来避免多播；通配绑定会广播，这里统一关掉。
  process.env.AIDB_MDNS = '0';
  await listenRandom(gateway.server, host);
  const port = (gateway.server.address() as AddressInfo).port;
  const api = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
    });
    const body = (await response.json().catch(() => ({}))) as Record<string, any>;
    return { status: response.status, body };
  };
  return { home, gateway, api };
}

const lan = lanAddresses();
const wildcard = await startGateway('0.0.0.0');
const loopback = await startGateway('127.0.0.1');

after(async () => {
  delete process.env.AIDB_MDNS;
  await wildcard.gateway.close();
  await loopback.gateway.close();
  for (const instance of [wildcard, loopback]) {
    try {
      rmSync(instance.home, { recursive: true, force: true });
    } catch {
      /* Windows 句柄释放延迟 */
    }
  }
});

test('通配绑定时二维码给出局域网地址，不再照抄回环 Host', { skip: lan.length === 0 ? '本机没有非回环 IPv4' : false }, async () => {
  const started = await wildcard.api('/pair/start', { method: 'POST', headers: { host: '127.0.0.1' } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.ok(lan.includes(started.body.host), `host=${started.body.host} 应为局域网地址之一：${lan.join(', ')}`);
  assert.equal(started.body.url, `http://${started.body.host}:${started.body.port}`);
  const payload = JSON.parse(started.body.qrPayload);
  assert.equal(payload.host, started.body.host);
  assert.equal(payload.url, started.body.url);
});

test('回环绑定时配对地址仍是回环，不暴露局域网地址', async () => {
  const started = await loopback.api('/pair/start', { method: 'POST', headers: { host: '127.0.0.1' } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.host, '127.0.0.1');
  assert.match(String(started.body.url), /^http:\/\/127\.0\.0\.1:\d+$/);
});
