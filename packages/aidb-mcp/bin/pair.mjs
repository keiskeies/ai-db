#!/usr/bin/env node
/** One-time pairing: exchange a 6-digit desktop code for a read-only device token. */
import { stdout as output } from 'node:process';
import { writeCredentials } from './credentials.mjs';

/**
 * 把用户输入与 claim 响应合成要落盘的凭据。
 * 只使用「用户刚输入且刚刚成功连通」的 URL，不采用响应里的 bridge.url：
 * 反代 / AIDB_PUBLIC_URL 场景下那是公网地址，本机 MCP server 未必可达。
 */
export function credentialsFromClaim(url, body) {
  if (typeof body?.token !== 'string' || !body.token) {
    throw new Error('配对响应缺少设备令牌，请确认 Bridge 版本后重试');
  }
  return {
    url,
    token: body.token,
    deviceId: body.device?.id ?? '',
    pairedAt: new Date().toISOString(),
    scope: body.device?.scope ?? 'mcp:readonly',
  };
}

export async function runPair(io = {}) {
  const ask = io.ask;
  const log = io.log ?? ((text) => output.write(text + '\n'));
  const write = io.writeCredentials ?? writeCredentials;
  const fetchImpl = io.fetch ?? fetch;
  const allowWrite = io.allowWrite === true;

  const pairingHint = allowWrite
    ? '输入 AiDB 桌面端 设置 → Bridge → MCP 客户端配对 显示的 6 位配对码（请先在桌面端勾选「允许写操作」）: '
    : '输入 AiDB 桌面端 设置 → Bridge → MCP 客户端配对 显示的 6 位配对码: ';
  const code = (await ask(pairingHint)).trim();
  if (!/^\d{6}$/.test(code)) {
    log('配对码必须是 6 位数字');
    return { ok: false };
  }
  const urlRaw = (await ask('Bridge 地址 [http://127.0.0.1:8787]: ')).trim();
  const url = (urlRaw || process.env.AIDB_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');

  let response;
  try {
    // 专用端点：与移动端配对隔离，scope 由服务端按「配对码里是否已由桌面端勾选 allowWrite」决定。
    // CLI 无法自行铸造写权限：桌面端未勾选时 claim 只会得到 mcp:readonly。
    response = await fetchImpl(`${url}/api/pair/mcp/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'MCP Client', platform: 'mcp-client' }),
    });
  } catch (err) {
    log(`无法连接 Bridge（${url}）：${err.message}`);
    return { ok: false };
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    log(`配对失败：${body?.error?.message ?? `HTTP ${response.status}`}`);
    return { ok: false };
  }
  let credentials;
  try {
    credentials = credentialsFromClaim(url, body);
  } catch (err) {
    log(err.message);
    return { ok: false };
  }
  if (allowWrite && credentials.scope !== 'mcp:write') {
    log('警告：该配对码未开启写权限（桌面端需勾选「允许写操作」后重新生成配对码）。本次写入只读凭据。');
  }
  const file = write(credentials);
  log(`配对成功，设备 MCP Client（${credentials.deviceId}）`);
  if (credentials.scope === 'mcp:write') {
    log('写模式已启用：可通过 aidb-mcp --allow-write 启动 server 使用写工具（prod/破坏性仍被网关拒绝）。');
  } else {
    log('当前为只读模式；如需写权限，请在桌面端勾选「允许写操作」后重新生成配对码并执行 pair --allow-write。');
  }
  log('如需撤销：AiDB 桌面端 设置 → 设备 → 吊销');
  log(`凭据已写入 ${file}`);
  return { ok: true, file, credentials };
}
